import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { beforeEach } from "node:test";

globalThis.$environment = { "surge-version": "test" };
globalThis.$persistentStore = { read: () => null, write: () => true };
globalThis.$argument = { LogLevel: "OFF", Storage: "Argument" };

const { default: ColorfulClouds } = await import("../src/class/ColorfulClouds.mjs");

beforeEach(() => ColorfulClouds.clearL1Cache());

const params = { country: "CN", language: "zh-CN", latitude: "22.54", longitude: "114.06" };
const newInstance = (waitUntil, coords = {}) => new ColorfulClouds({ ...params, ...coords }, "test-token", waitUntil);
const REALTIME_KEY = "https://cache.internal/caiyun/v2.6/realtime/114.06,22.54?lang=zh_CN";
const MINUTELY_KEY = "https://cache.internal/caiyun/v2.6/minutely/114.06,22.54?lang=zh_CN";

function realtimeBody(temperature = 20, { skycon = "CLEAR_DAY", intensity = 0 } = {}) {
    return {
        status: "ok",
        server_time: Math.floor(Date.now() / 1000),
        location: [114.06, 22.54],
        result: {
            realtime: {
                status: "ok",
                cloudrate: 0.5,
                skycon,
                humidity: 0.8,
                pressure: 100000,
                temperature,
                apparent_temperature: temperature - 1,
                visibility: 10,
                wind: { direction: 90, speed: 3 },
                precipitation: { local: { intensity } },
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

function createMockCache() {
    const store = new Map();
    return {
        store,
        async match(request) {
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
        },
    };
}

const seedL2 = (mockCache, key, body, ageSec) => {
    mockCache.store.set(key, {
        text: JSON.stringify(body),
        headers: { "cache-control": "public, max-age=120", "x-cached-at": String(Date.now() - ageSec * 1000) },
    });
};

test("realtime/minutely CACHE_TTL unified at soft 45 / hard 120", () => {
    const source = readFileSync(new URL("../src/class/ColorfulClouds.mjs", import.meta.url), "utf8");
    for (const name of ["REALTIME_SOFT", "MINUTELY_SOFT"]) assert.match(source, new RegExp(`${name}: 45,`));
    for (const name of ["REALTIME_HARD", "MINUTELY_HARD"]) assert.match(source, new RegExp(`${name}: 120,`));
});

test("entries past 120s hard TTL re-fetch synchronously for realtime and minutely", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    const mockCache = createMockCache();
    globalThis.caches = { default: mockCache };
    seedL2(mockCache, REALTIME_KEY, realtimeBody(10), 130);
    seedL2(mockCache, MINUTELY_KEY, minutelyBody(0), 130);
    let fetchCalls = 0;
    globalThis.fetch = async input => {
        fetchCalls++;
        const url = typeof input === "string" ? input : (input?.url ?? "");
        return new Response(JSON.stringify(url.includes("/minutely?") ? minutelyBody(0.5) : realtimeBody(20)));
    };
    try {
        const current = await newInstance().CurrentWeather();
        assert.equal(current.temperature, 20, "130s-old realtime must come from upstream, not SWR snapshot");
        const nextHour = await newInstance().Minutely();
        assert.ok(nextHour.minutes[0].precipitationIntensity > 0, "130s-old minutely must come from upstream");
        assert.equal(fetchCalls, 2);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("peekCachedNextHour falls back to L2, backfills L1 and triggers SWR in soft-hard window", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    const mockCache = createMockCache();
    globalThis.caches = { default: mockCache };
    seedL2(mockCache, "https://cache.internal/caiyun/v2.6/minutely/120.15,30.25?lang=zh_CN", minutelyBody(0.5), 60);
    let fetchCalls = 0;
    globalThis.fetch = async () => {
        fetchCalls++;
        return new Response(JSON.stringify(minutelyBody(0.5)));
    };
    const waitUntilTasks = [];
    try {
        const peeked = await newInstance(p => waitUntilTasks.push(p), { latitude: "30.25", longitude: "120.15" }).peekCachedNextHour();
        assert.ok(peeked?.minutes?.length > 0, "L2 snapshot must serve peek across isolates");
        assert.ok(fetchCalls <= 1, "only the background SWR fetch may start; peek returns the snapshot without awaiting it");
        await Promise.all(waitUntilTasks);
        assert.equal(fetchCalls, 1, "age 60s in 45-120 window triggers one background SWR refresh");

        // L1 回填证明：撤掉 L2 后新实例仍能窥视到快照。
        globalThis.caches = undefined;
        const again = await newInstance(undefined, { latitude: "30.25", longitude: "120.15" }).peekCachedNextHour();
        assert.ok(again?.minutes?.length > 0, "L2 hit must backfill L1");
        assert.equal(fetchCalls, 1);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("peekCachedNextHour ignores L2 entries past hard TTL or poisoned", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    const mockCache = createMockCache();
    globalThis.caches = { default: mockCache };
    let fetchCalls = 0;
    globalThis.fetch = async () => {
        fetchCalls++;
        return new Response(JSON.stringify(minutelyBody(0.5)));
    };
    try {
        seedL2(mockCache, "https://cache.internal/caiyun/v2.6/minutely/121.47,31.23?lang=zh_CN", minutelyBody(0.5), 130);
        assert.equal(await newInstance(undefined, { latitude: "31.23", longitude: "121.47" }).peekCachedNextHour(), undefined, "past 120s hard TTL must not serve");
        const poisoned = minutelyBody(0.5);
        poisoned.result.minutely.precipitation_2h = [];
        seedL2(mockCache, "https://cache.internal/caiyun/v2.6/minutely/121.47,31.23?lang=zh_CN", poisoned, 10);
        assert.equal(await newInstance(undefined, { latitude: "31.23", longitude: "121.47" }).peekCachedNextHour(), undefined, "empty core array must not serve");
        assert.equal(fetchCalls, 0, "peek never fetches upstream synchronously");
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("LIGHT_RAIN/LIGHT_SNOW with low intensity still get 120s currentWeather expire", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.caches = undefined;
    try {
        for (const [skycon, temperature, latitude] of [["LIGHT_RAIN", 20, "23.54"], ["LIGHT_SNOW", -1, "24.54"]]) {
            ColorfulClouds.clearL1Cache();
            globalThis.fetch = async () => new Response(JSON.stringify(realtimeBody(temperature, { skycon, intensity: 0.01 })));
            const result = await newInstance(undefined, { latitude }).CurrentWeather();
            assert.ok(result.conditionCode && !["CLEAR", "CLOUDY"].includes(result.conditionCode), `${skycon} keeps precipitation condition, got ${result.conditionCode}`);
            assert.equal(result.metadata.expireTime - result.metadata.readTime, 120, `${skycon} low intensity must not lock 300s`);
        }
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("minutely expireTime deducts cache age only, not server_time lag", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.caches = undefined;
    const laggedServerTime = Math.floor(Date.now() / 1000) - 75;
    globalThis.fetch = async () => new Response(JSON.stringify(minutelyBody(0.5, laggedServerTime)));
    try {
        const result = await newInstance(undefined, { latitude: "25.54" }).Minutely();
        assert.ok(result.minutes[0].startTime + 60 > Math.floor(Date.now() / 1000), "past minutes still trimmed by server_time");
        const remaining = result.metadata.expireTime - result.metadata.readTime;
        assert.ok(remaining >= 115 && remaining <= 120, `75s server lag must not press expire to ~45s, got ${remaining}`);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});
