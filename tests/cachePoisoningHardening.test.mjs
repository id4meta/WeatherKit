import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { protocolSkip } from "./protocolAvailability.mjs";

globalThis.$environment = { "surge-version": "test" };
globalThis.$persistentStore = { read: () => null, write: () => true };
globalThis.$argument = { LogLevel: "OFF", Storage: "Argument" };

const [{ default: ColorfulClouds }, { default: ForecastNextHour }, { default: QWeather }, responseModule, { Console }] = await Promise.all([
    import("../src/class/ColorfulClouds.mjs"),
    import("../src/class/ForecastNextHour.mjs"),
    import("../src/class/QWeather.mjs"),
    import("../src/process/Response.mjs"),
    import("@nsnanocat/util"),
]);

beforeEach(() => {
    ColorfulClouds.clearL1Cache();
    QWeather.clearAlertPageL1Cache();
    globalThis.$argument = { LogLevel: "OFF", Storage: "Argument" };
});

const newInstance = waitUntil => new ColorfulClouds({ country: "CN", language: "zh-CN", latitude: "22.54", longitude: "114.06" }, "test-token", waitUntil);

function createMockCache() {
    const store = new Map();
    const putCalls = [];
    let matchCalls = 0;
    return {
        store,
        putCalls,
        get matchCalls() {
            return matchCalls;
        },
        async match(request) {
            matchCalls++;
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
            putCalls.push({ url, cacheControl: headers["cache-control"] ?? "" });
        },
    };
}

const minutelyBody = (precipitation2h, serverTime = Math.floor(Date.now() / 1000)) => ({
    status: "ok",
    server_time: serverTime,
    location: [114.06, 22.54],
    result: {
        minutely: { status: "ok", description: "未来2小时有降水", precipitation_2h: precipitation2h, probability: [10, 10, 10, 10] },
    },
});

const realtimeBody = temperature => ({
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
        },
        alert: { status: "ok", content: [] },
    },
});

test("empty minutely core array retries and never enters L1/L2 cache", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    const mockCache = createMockCache();
    globalThis.caches = { default: mockCache };
    let fetchCalls = 0;
    globalThis.fetch = async () => {
        fetchCalls++;
        // 首次空数组应触发重试，第二次正常。
        return new Response(JSON.stringify(minutelyBody(fetchCalls === 1 ? [] : Array.from({ length: 120 }, () => 0.01))));
    };
    try {
        const result = await newInstance().Minutely();
        assert.ok(result?.minutes?.length > 0, "retry with non-empty array must succeed");
        assert.equal(fetchCalls, 2, "empty precipitation_2h must allow fetchMinutelyWithRetry to retry");

        // 持续空数组：不缓存，后续请求继续回源。
        ColorfulClouds.clearL1Cache();
        mockCache.store.clear();
        mockCache.putCalls.length = 0;
        fetchCalls = 0;
        globalThis.fetch = async () => {
            fetchCalls++;
            return new Response(JSON.stringify(minutelyBody([])));
        };
        assert.equal(await newInstance().Minutely(), undefined);
        const callsAfterFirst = fetchCalls;
        assert.ok(callsAfterFirst >= 1);
        assert.equal(mockCache.putCalls.length, 0, "empty core array must not be written to L2");
        assert.equal(await newInstance().Minutely(), undefined);
        assert.ok(fetchCalls > callsAfterFirst, "empty core array must not be served from L1/L2");
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("empty hourly skycon is not cached", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    const mockCache = createMockCache();
    globalThis.caches = { default: mockCache };
    let fetchCalls = 0;
    globalThis.fetch = async () => {
        fetchCalls++;
        return new Response(
            JSON.stringify({
                status: "ok",
                server_time: Math.floor(Date.now() / 1000),
                location: [114.06, 22.54],
                result: { hourly: { status: "ok", skycon: [] } },
            }),
        );
    };
    try {
        await newInstance().ForecastHourly(273);
        await newInstance().ForecastHourly(273);
        assert.equal(fetchCalls, 2, "empty hourly skycon must refetch instead of hitting cache");
        assert.equal(mockCache.putCalls.length, 0, "empty hourly skycon must not be written to L2");
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("soft-expired L2 minutely returns without waiting for inflight weather", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    const mockCache = createMockCache();
    globalThis.caches = { default: mockCache };
    const key = "https://cache.internal/caiyun/v2.6/minutely/114.06,22.54?lang=zh_CN";
    mockCache.store.set(key, {
        text: JSON.stringify(minutelyBody(Array.from({ length: 120 }, () => 0.01))),
        headers: { "cache-control": "public, max-age=120", "x-cached-at": String(Date.now() - 90 * 1000) },
    });
    const waitUntilCalls = [];
    const instance = newInstance(promise => waitUntilCalls.push(promise));
    let weatherFetchStarted = false;
    globalThis.fetch = async input => {
        const url = typeof input === "string" ? input : (input?.url ?? "");
        if (url.includes("/weather?")) {
            weatherFetchStarted = true;
            return new Promise(() => {});
        }
        return new Response(JSON.stringify(minutelyBody(Array.from({ length: 120 }, () => 0.02))));
    };
    try {
        const prefetch = instance.prefetchWeather({ needHourly: true, needMinutely: true });
        prefetch.catch(() => {});
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(weatherFetchStarted, true);
        const result = await Promise.race([
            instance.Minutely(),
            new Promise((_, reject) => setTimeout(() => reject(new Error("blocked by inflight weather")), 1000)),
        ]);
        assert.ok(result?.minutes?.length > 0, "SWR-window cache must serve immediately");
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("weatherPrefetchFailed shortened fetcher is not shared with concurrent normal request", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.caches = undefined;
    let realtimeCalls = 0;
    globalThis.fetch = async input => {
        const url = typeof input === "string" ? input : (input?.url ?? "");
        if (url.includes("/weather?")) return new Response(JSON.stringify({ status: "failed" }));
        if (url.includes("/realtime?")) {
            realtimeCalls++;
            await new Promise(resolve => setTimeout(resolve, 50));
            return new Response(JSON.stringify(realtimeBody(20)));
        }
        throw new Error(`unexpected fetch: ${url}`);
    };
    try {
        const failedInstance = newInstance();
        await failedInstance.prefetchWeather({ needHourly: true });
        const normalInstance = newInstance();
        const [a, b] = await Promise.all([failedInstance.CurrentWeather(), normalInstance.CurrentWeather()]);
        assert.equal(a.temperature, 20);
        assert.equal(b.temperature, 20);
        assert.equal(realtimeCalls, 2, "shortened-budget fetcher must not be joined by the normal request");
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("cache age deducts expireTime with 30s floor and past minutes are trimmed", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    const mockCache = createMockCache();
    globalThis.caches = { default: mockCache };
    const realtimeKey = "https://cache.internal/caiyun/v2.6/realtime/114.06,22.54?lang=zh_CN";
    mockCache.store.set(realtimeKey, {
        text: JSON.stringify(realtimeBody(20)),
        headers: { "cache-control": "public, max-age=300", "x-cached-at": String(Date.now() - 100 * 1000) },
    });
    globalThis.fetch = async () => {
        throw new Error("must not fetch");
    };
    try {
        const before = Math.floor(Date.now() / 1000);
        const current = await newInstance().CurrentWeather();
        const remaining = current.metadata.expireTime - before;
        assert.ok(remaining >= 190 && remaining <= 210, `300s interval minus 100s age expected ~200, got ${remaining}`);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }

    // TrimPastMinutes 单元语义 + Minutely server_time 落后 10 分钟裁剪。
    const nowSec = Math.floor(Date.now() / 1000);
    const trimmed = ForecastNextHour.TrimPastMinutes([{ startTime: nowSec - 120 }, { startTime: nowSec - 30 }, { startTime: nowSec + 60 }], nowSec);
    assert.deepEqual(
        trimmed.map(m => m.startTime),
        [nowSec - 30, nowSec + 60],
    );

    globalThis.caches = undefined;
    globalThis.fetch = async () => new Response(JSON.stringify(minutelyBody(Array.from({ length: 120 }, () => 0.5), nowSec - 600)));
    try {
        const result = await newInstance().Minutely();
        assert.ok(result.minutes.length < 85, "past minutes must be trimmed before Summary");
        assert.ok(result.minutes[0].startTime + 60 > nowSec, "first kept minute must not have ended");
        assert.equal(result.forecastStart, result.minutes[0].startTime);
        assert.ok(result.metadata.expireTime >= Math.floor(Date.now() / 1000) + 29, "expireTime floor is now+30");
        assert.ok(result.metadata.expireTime >= Math.floor(Date.now() / 1000) + 110, "server_time lag must not deduct expireTime beyond cache age");
        assert.ok(result.metadata.expireTime <= Math.floor(Date.now() / 1000) + 121, "expireTime stays within the 120s precipitation interval");
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("truncate helper treats empty-shell nextHour as missing and falls to hourly without currentWeather", () => {
    const { truncateCurrentWeatherForMissingNextHourFallback } = responseModule;
    const now = 1_800_000_000;
    const body = {
        forecastNextHour: { metadata: {} },
        forecastHourly: { metadata: { expireTime: now + 3600 } },
    };
    const patch = {};
    assert.equal(truncateCurrentWeatherForMissingNextHourFallback(body, ["forecastNextHour"], patch, now), true);
    assert.equal(body.forecastHourly.metadata.expireTime, now + 90);
    assert.equal(patch.forecastHourly, body.forecastHourly, "truncated body dataset must enter patch for re-encode");

    const withCurrent = {
        forecastNextHour: { metadata: { expireTime: "not-a-number" } },
        currentWeather: { metadata: { expireTime: now + 3600 } },
        forecastHourly: { metadata: { expireTime: now + 3600 } },
    };
    assert.equal(truncateCurrentWeatherForMissingNextHourFallback(withCurrent, ["forecastNextHour"], null, now), true);
    assert.equal(withCurrent.currentWeather.metadata.expireTime, now + 90);
    assert.equal(withCurrent.forecastHourly.metadata.expireTime, now + 3600, "currentWeather takes priority over hourly");
});

test("sync provider guard is fail-closed and FORMAT is normalized", async () => {
    const { syncCurrentConditionWithNextHour, Response } = responseModule;
    const currentWeather = { conditionCode: "CLEAR", metadata: { providerName: "", readTime: 1_800_000_000, expireTime: 1_800_003_600 } };
    const nextHour = {
        forecastStart: 1_800_000_000,
        forecastEnd: 1_800_003_600,
        minutes: [{ startTime: 1_800_000_000, precipitationIntensity: 1, perceivedPrecipitationIntensity: 1.5, condition: "RAIN" }],
        summary: [{ startTime: 1_800_000_000, clear: false, condition: "RAIN" }],
    };
    assert.equal(syncCurrentConditionWithNextHour(currentWeather, nextHour), false, "empty providerName must not sync");
    assert.equal(currentWeather.conditionCode, "CLEAR");

    const response = await Response(
        { url: "https://weatherkit.apple.com/api/v1/availability/22.54/114.06?country=CN" },
        { status: 200, headers: { "Content-Type": " Application/JSON ; charset=utf-8" }, body: JSON.stringify(["currentWeather"]) },
    );
    assert.ok(JSON.parse(response.body).includes("forecastNextHour"), "uppercase/padded Content-Type must still merge availability");
    assert.equal(response._availabilityMerged, true, "merged response must carry the cache mark");
    assert.equal(JSON.stringify(response).includes("_availabilityMerged"), false, "mark must not leak into serialization");
});

test("QWeather alert page L2 backfill uses remaining TTL only", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    const mockCache = createMockCache();
    globalThis.caches = { default: mockCache };
    const key = "https://cache.internal/qweather/alert-page/jianye-101190110?lang=zh";
    mockCache.store.set(key, {
        text: JSON.stringify({ alerts: [{ headline: "x" }], areaName: "建邺", source: "QWeather", cachedAt: Date.now() - 179_800 }),
        headers: { "cache-control": "public, max-age=180" },
    });
    globalThis.fetch = async () => {
        throw new Error("must not fetch");
    };
    try {
        const first = await QWeather.FetchWeatherAlertPage("jianye-101190110", "zh-CN", {});
        assert.equal(first.alerts.length, 1);
        assert.equal(first.cachedAt, undefined, "cachedAt must not leak to callers");
        const matchesAfterFirst = mockCache.matchCalls;
        await new Promise(resolve => setTimeout(resolve, 300));
        const second = await QWeather.FetchWeatherAlertPage("jianye-101190110", "zh-CN", {});
        assert.equal(second.alerts.length, 1);
        assert.ok(mockCache.matchCalls > matchesAfterFirst, "L1 backfill must expire with remaining TTL, not a fresh 180s");
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("setENV memoized fast path resets Console.logLevel", { skip: protocolSkip }, async () => {
    const [{ default: setENV }, { default: database }] = await Promise.all([import("../src/function/setENV.mjs"), import("../src/function/database.mjs")]);
    globalThis.$argument = {};
    const first = setENV("iRingo", "WeatherKit", database);
    Console.logLevel = "DEBUG";
    const second = setENV("iRingo", "WeatherKit", database);
    assert.equal(Console.logLevel, second.Settings.LogLevel, "fast path must restore default log level");
    assert.notEqual(Console.logLevel, "DEBUG");
    assert.deepEqual(second.Settings, first.Settings);
});

test("InjectAirQuality silent failure falls back instead of masquerading as replaced", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.caches = undefined;
    globalThis.fetch = async () => {
        throw new Error("down");
    };
    try {
        const now = Math.floor(Date.now() / 1000);
        const body = {
            airQuality: {
                metadata: { providerName: "Apple", expireTime: now + 3600, readTime: now },
                pollutants: [{ pollutantType: "PM2_5", amount: 10, units: "microgramsPerCubicMeter" }],
                index: 50,
                categoryIndex: 2,
                scale: "HJ6332012",
                previousDayComparison: 0,
            },
        };
        const response = await responseModule.Response(
            { url: "https://weatherkit.apple.com/api/v3/weather/zh-Hans/22.54/114.06?country=CN&dataSets=airQuality" },
            { status: 200, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
        );
        assert.equal(response.headers["X-WK-Fallback"], "apple-short-ttl", "no actual AQ injection must count as fallback");
        const parsed = JSON.parse(response.body);
        assert.ok(parsed.airQuality.metadata.expireTime <= now + 181, "fallback AQ expireTime must be truncated");
        assert.equal(parsed.airQuality.metadata.providerName, "Apple", "original AQ must be preserved verbatim");
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});
