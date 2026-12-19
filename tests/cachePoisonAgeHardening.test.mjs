import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";

globalThis.$environment = { "surge-version": "test" };
globalThis.$persistentStore = { read: () => null, write: () => true };
globalThis.$argument = { LogLevel: "OFF", Storage: "Argument" };

const { default: ColorfulClouds } = await import("../src/class/ColorfulClouds.mjs");

beforeEach(() => ColorfulClouds.clearL1Cache());

const params = { country: "CN", language: "zh-CN", latitude: "22.54", longitude: "114.06" };
const newInstance = waitUntil => new ColorfulClouds(params, "test-token", waitUntil);
const REALTIME_KEY = "https://cache.internal/caiyun/v2.6/realtime/114.06,22.54?lang=zh_CN";
const MINUTELY_KEY = "https://cache.internal/caiyun/v2.6/minutely/114.06,22.54?lang=zh_CN";
const HOURLY_KEY = "https://cache.internal/caiyun/v2.6/hourly/114.06,22.54?lang=zh_CN&steps=273";

function realtimeBody(temperature = 20, overrides = {}) {
    return {
        status: "ok",
        server_time: Math.floor(Date.now() / 1000),
        location: [114.06, 22.54],
        result: {
            realtime: {
                status: "ok",
                cloudrate: 0.5,
                skycon: "CLEAR_DAY",
                humidity: 0.8,
                pressure: 100000,
                temperature,
                apparent_temperature: temperature - 1,
                visibility: 10,
                wind: { direction: 90, speed: 3 },
                precipitation: { local: { intensity: 0 } },
                ...overrides,
            },
            alert: { status: "ok", content: [] },
        },
    };
}

function minutelyBody(intensity = 0.5, serverTime = Math.floor(Date.now() / 1000)) {
    return {
        status: "ok",
        server_time: serverTime,
        location: [114.06, 22.54],
        result: {
            minutely: {
                status: "ok",
                description: "未来2小时有降水",
                precipitation_2h: Array.from({ length: 120 }, () => intensity),
                probability: [10, 10, 10, 10],
            },
        },
    };
}

function hourlyBody() {
    const firstTs = Math.floor(Date.now() / 3600000) * 3600;
    const hours = Array.from({ length: 273 }, (_, i) => ({
        skycon: { value: "CLEAR_DAY", datetime: new Date((firstTs + i * 3600) * 1000).toISOString() },
        cloudrate: { value: 0.5 },
        humidity: { value: 0.8 },
        precipitation: { value: 0, probability: 10 },
        pressure: { value: 100000 },
        temperature: { value: 20 },
        apparent_temperature: { value: 20 },
        visibility: { value: 10 },
        wind: { direction: 90, speed: 3 },
    }));
    return {
        status: "ok",
        server_time: Math.floor(Date.now() / 1000),
        location: [114.06, 22.54],
        result: {
            hourly: {
                status: "ok",
                skycon: hours.map(hour => hour.skycon),
                cloudrate: hours.map(hour => hour.cloudrate),
                humidity: hours.map(hour => hour.humidity),
                precipitation: hours.map(hour => hour.precipitation),
                pressure: hours.map(hour => hour.pressure),
                temperature: hours.map(hour => hour.temperature),
                apparent_temperature: hours.map(hour => hour.apparent_temperature),
                visibility: hours.map(hour => hour.visibility),
                wind: hours.map(hour => hour.wind),
            },
        },
    };
}

function createMockCache({ matchDelayMs = 0 } = {}) {
    const store = new Map();
    const putCalls = [];
    return {
        store,
        putCalls,
        async match(request) {
            if (matchDelayMs) await new Promise(resolve => setTimeout(resolve, matchDelayMs));
            const url = typeof request === "string" ? request : request.url;
            const entry = store.get(url);
            if (!entry) return undefined;
            return new Response(entry.text, { headers: entry.headers });
        },
        async put(request, response) {
            const url = typeof request === "string" ? request : request.url;
            const text = await response.text();
            const headers = {};
            for (const [key, value] of response.headers.entries()) headers[key] = value;
            store.set(url, { text, headers });
            putCalls.push({ url });
        },
    };
}

const seedL2 = (mockCache, key, body, ageSec) => {
    mockCache.store.set(key, {
        text: JSON.stringify(body),
        headers: { "cache-control": "public, max-age=1800", "x-cached-at": String(Date.now() - ageSec * 1000) },
    });
};

async function withEnv(mockCache, fetchImpl, run) {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.caches = { default: mockCache };
    globalThis.fetch = fetchImpl;
    try {
        return await run();
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
}

test("realtime body missing temperature/skycon is not cached and L2 poison is evicted on read", async () => {
    const mockCache = createMockCache();
    let fetchCalls = 0;
    await withEnv(mockCache, async () => {
        fetchCalls++;
        // 首次回源字段残缺，第二次正常。
        return new Response(JSON.stringify(fetchCalls === 1 ? realtimeBody(20, { temperature: undefined, skycon: "" }) : realtimeBody(21)));
    }, async () => {
        await newInstance().CurrentWeather().catch(() => undefined);
        assert.equal(mockCache.putCalls.length, 0, "residual realtime body must not be written to L2");
        const current = await newInstance().CurrentWeather();
        assert.equal(current.temperature, 21, "residual realtime body must not be served from L1");
        assert.equal(fetchCalls, 2);
    });

    // L2 已毒化条目读回淘汰：新坐标键同键，清空 L1 后应回源而非命中残缺体。
    ColorfulClouds.clearL1Cache();
    seedL2(mockCache, REALTIME_KEY, realtimeBody(9, { skycon: undefined }), 10);
    fetchCalls = 0;
    await withEnv(mockCache, async () => {
        fetchCalls++;
        return new Response(JSON.stringify(realtimeBody(22)));
    }, async () => {
        const current = await newInstance().CurrentWeather();
        assert.equal(current.temperature, 22, "poisoned L2 realtime must be evicted and refetched");
        assert.equal(fetchCalls, 1);
    });
});

test("minutely with server_time at least 85 minutes old is rejected; 84 minutes still usable", async () => {
    const mockCache = createMockCache();
    const nowSec = Math.floor(Date.now() / 1000);
    let fetchCalls = 0;
    await withEnv(mockCache, async () => {
        fetchCalls++;
        // 首次回源序列已全部过期，应触发重试拿新鲜序列。
        return new Response(JSON.stringify(fetchCalls === 1 ? minutelyBody(0.9, nowSec - 90 * 60) : minutelyBody(0.5)));
    }, async () => {
        const nextHour = await newInstance().Minutely();
        assert.ok(nextHour?.minutes?.length > 0);
        assert.equal(fetchCalls, 2, "stale server_time minutely must not be accepted as cacheable");
    });

    // L2 读回淘汰：缓存年龄新但 server_time 已过期，仍须回源。
    ColorfulClouds.clearL1Cache();
    seedL2(mockCache, MINUTELY_KEY, minutelyBody(0.9, nowSec - 85 * 60), 10);
    fetchCalls = 0;
    await withEnv(mockCache, async () => {
        fetchCalls++;
        return new Response(JSON.stringify(minutelyBody(0.5)));
    }, async () => {
        const nextHour = await newInstance().Minutely();
        assert.ok(nextHour?.minutes?.length > 0);
        assert.equal(fetchCalls, 1, "expired-sequence L2 minutely must be evicted and refetched");
    });

    // 边界内：84 分钟序列尾段仍有效，L2 命中不回源。
    ColorfulClouds.clearL1Cache();
    seedL2(mockCache, MINUTELY_KEY, minutelyBody(0.5, Math.floor(Date.now() / 1000) - 84 * 60), 10);
    fetchCalls = 0;
    await withEnv(mockCache, async () => {
        fetchCalls++;
        return new Response(JSON.stringify(minutelyBody(0.5)));
    }, async () => {
        const nextHour = await newInstance().Minutely();
        assert.ok(nextHour?.minutes?.length > 0, "84-minute-old sequence tail is still usable");
        assert.equal(fetchCalls, 0);
    });
});

test("singleflight joiner records real cache age instead of ageSec 0", async () => {
    const mockCache = createMockCache({ matchDelayMs: 50 });
    seedL2(mockCache, HOURLY_KEY, hourlyBody(), 1000);
    let fetchCalls = 0;
    await withEnv(mockCache, async () => {
        fetchCalls++;
        return new Response(JSON.stringify(hourlyBody()));
    }, async () => {
        const [first, second] = await Promise.all([newInstance().ForecastHourly(273), newInstance().ForecastHourly(273)]);
        const nowSec = Math.floor(Date.now() / 1000);
        for (const result of [first, second]) {
            assert.ok(result.hours.length > 0);
            // 3600 - 1000 ≈ 2600；ageSec 0 时会放大到约 3600。
            assert.ok(result.metadata.expireTime <= nowSec + 2650, `expire must deduct real age, got +${result.metadata.expireTime - nowSec}s`);
            assert.ok(result.metadata.expireTime >= nowSec + 2550, `expire deduction overshot, got +${result.metadata.expireTime - nowSec}s`);
        }
        assert.equal(fetchCalls, 0, "SWR snapshot served without upstream fetch (no waitUntil)");
    });
});

test("prefetch kind check records cacheMeta so hourly expire deducts real age", async () => {
    const mockCache = createMockCache();
    seedL2(mockCache, HOURLY_KEY, hourlyBody(), 1000);
    let fetchCalls = 0;
    await withEnv(mockCache, async () => {
        fetchCalls++;
        return new Response(JSON.stringify(hourlyBody()));
    }, async () => {
        const cc = newInstance();
        await cc.prefetchWeather({ needHourly: true });
        const result = await cc.ForecastHourly(273);
        const nowSec = Math.floor(Date.now() / 1000);
        assert.ok(result.hours.length > 0);
        assert.ok(result.metadata.expireTime <= nowSec + 2650, `prefetch reuse must deduct age, got +${result.metadata.expireTime - nowSec}s`);
        assert.ok(result.metadata.expireTime >= nowSec + 2550);
        assert.equal(fetchCalls, 0);
    });
});
