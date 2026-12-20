import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import ColorfulClouds from "../src/class/ColorfulClouds.mjs";

beforeEach(() => ColorfulClouds.clearL1Cache());

function realtimeResponse(temperature = 20, intensity = 0) {
    return {
        status: "ok",
        result: {
            server_time: 1795415760,
            location: [114.06, 22.54],
            realtime: {
                status: "ok",
                cloudrate: 0.5,
                skycon: "LIGHT_RAIN",
                humidity: 0.8,
                pressure: 100000,
                temperature,
                apparent_temperature: 19,
                visibility: 10,
                wind: { direction: 90, speed: 3 },
                precipitation: { local: { intensity } },
            },
            alert: { status: "ok", content: [] },
        },
    };
}

function createMockCache() {
    const store = new Map();
    const putCalls = [];
    return {
        putCalls,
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
            putCalls.push({ url, cacheControl: headers["cache-control"] ?? "" });
            store.set(url, { text, headers });
        },
    };
}

function newInstance() {
    return new ColorfulClouds({ country: "CN", language: "zh-CN", latitude: "22.54", longitude: "114.06" }, "test-token");
}

test("Edge cache serves the second new instance with one upstream fetch", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    let fetchCalls = 0;
    globalThis.fetch = async () => {
        fetchCalls++;
        return new Response(JSON.stringify(realtimeResponse(20)));
    };
    const mockCache = createMockCache();
    globalThis.caches = { default: mockCache };
    try {
        const firstResult = await newInstance().CurrentWeather();
        const secondResult = await newInstance().CurrentWeather();
        assert.equal(fetchCalls, 1);
        assert.equal(firstResult.temperature, 20);
        assert.equal(secondResult.temperature, 20);
        assert.equal(mockCache.putCalls.length, 1);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("Edge cache key never contains the token and stores max-age=120", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.fetch = async () => new Response(JSON.stringify(realtimeResponse(20)));
    const mockCache = createMockCache();
    globalThis.caches = { default: mockCache };
    try {
        const result = await newInstance().CurrentWeather();
        assert.equal(result.temperature, 20);
        assert.equal(mockCache.putCalls.length, 1);
        assert.equal(mockCache.putCalls[0].url, "https://cache.internal/caiyun/v2.6/realtime/114.06,22.54?lang=zh_CN");
        assert.ok(!mockCache.putCalls[0].url.includes("test-token"), `cache key must not contain the token, got ${mockCache.putCalls[0].url}`);
        assert.ok(mockCache.putCalls[0].cacheControl.includes("max-age=120"), `Cache-Control must contain max-age=120, got ${mockCache.putCalls[0].cacheControl}`);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("Failed upstream responses are never written to the edge cache", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    let fetchCalls = 0;
    globalThis.fetch = async () => {
        fetchCalls++;
        return new Response(JSON.stringify({ status: "failed" }));
    };
    const mockCache = createMockCache();
    globalThis.caches = { default: mockCache };
    try {
        const result = await newInstance().CurrentWeather();
        assert.equal(fetchCalls, 1);
        assert.equal(mockCache.putCalls.length, 0);
        assert.equal(result.metadata.temporarilyUnavailable, true);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("Falls back to direct fetch when globalThis.caches is undefined", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    let fetchCalls = 0;
    globalThis.fetch = async () => {
        fetchCalls++;
        return new Response(JSON.stringify(realtimeResponse(20)));
    };
    globalThis.caches = undefined;
    try {
        const result = await newInstance().CurrentWeather();
        assert.equal(fetchCalls, 1);
        assert.equal(result.temperature, 20);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

function dailyResponse() {
    const days = [
        { skycon: "CLEAR_DAY", probability: 10, humidityMax: 0.9, humidityMin: 0.6, tempMax: 25, tempMin: 15, visibilityMax: 20, visibilityMin: 10, windAvg: 3, windMax: 6, cloudrate: 0.5 },
        { skycon: "LIGHT_RAIN", probability: 20, humidityMax: 0.8, humidityMin: 0.5, tempMax: 24, tempMin: 14, visibilityMax: 18, visibilityMin: 9, windAvg: 2, windMax: 5, cloudrate: 0.6 },
    ];
    const daytime = [
        { skycon: "CLEAR_DAY", probability: 10, tempMax: 25, tempMin: 18, direction: 90, speed: 3, speedMax: 6 },
        { skycon: "LIGHT_RAIN", probability: 20, tempMax: 24, tempMin: 17, direction: 80, speed: 2, speedMax: 5 },
    ];
    const overnight = [
        { skycon: "CLEAR_DAY", probability: 10, tempMax: 20, tempMin: 15, direction: 100, speed: 2, speedMax: 5 },
        { skycon: "LIGHT_RAIN", probability: 20, tempMax: 19, tempMin: 14, direction: 110, speed: 2, speedMax: 4 },
    ];
    return {
        status: "ok",
        result: {
            server_time: 1795415760,
            location: [114.06, 22.54],
            daily: {
                status: "ok",
                skycon: days.map((item, index) => ({ value: item.skycon, date: `2026-11-${24 + index}T00:00:00+08:00` })),
                skycon_08h_20h: daytime.map(item => ({ value: item.skycon })),
                skycon_20h_32h: overnight.map(item => ({ value: item.skycon })),
                precipitation: days.map(item => ({ probability: item.probability })),
                precipitation_08h_20h: daytime.map(item => ({ probability: item.probability })),
                precipitation_20h_32h: overnight.map(item => ({ probability: item.probability })),
                humidity: days.map(item => ({ max: item.humidityMax, min: item.humidityMin })),
                temperature: days.map(item => ({ max: item.tempMax, min: item.tempMin })),
                temperature_08h_20h: daytime.map(item => ({ max: item.tempMax, min: item.tempMin })),
                temperature_20h_32h: overnight.map(item => ({ max: item.tempMax, min: item.tempMin })),
                visibility: days.map(item => ({ max: item.visibilityMax, min: item.visibilityMin })),
                wind: days.map(item => ({ avg: { speed: item.windAvg }, max: { speed: item.windMax } })),
                wind_08h_20h: daytime.map(item => ({ avg: { direction: item.direction, speed: item.speed }, max: { speed: item.speedMax } })),
                wind_20h_32h: overnight.map(item => ({ avg: { direction: item.direction, speed: item.speed }, max: { speed: item.speedMax } })),
                cloudrate: days.map(item => ({ avg: item.cloudrate })),
            },
        },
    };
}

test("Daily with begin hits the edge cache with max-age=3600", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    let fetchCalls = 0;
    globalThis.fetch = async () => {
        fetchCalls++;
        return new Response(JSON.stringify(dailyResponse()));
    };
    const mockCache = createMockCache();
    globalThis.caches = { default: mockCache };
    try {
        const firstResult = await newInstance().Daily(11, 1795449600);
        const secondResult = await newInstance().Daily(11, 1795450200);
        assert.equal(fetchCalls, 1);
        assert.equal(firstResult.days.length, 2);
        assert.equal(secondResult.days.length, 2);
        assert.equal(mockCache.putCalls.length, 1);
        assert.equal(mockCache.putCalls[0].url, "https://cache.internal/caiyun/v2.6/daily/114.1,22.5?lang=zh_CN&steps=11&begin=1795449600");
        assert.ok(!mockCache.putCalls[0].url.includes("test-token"), `cache key must not contain the token, got ${mockCache.putCalls[0].url}`);
        assert.ok(mockCache.putCalls[0].cacheControl.includes("max-age=3600"), `Cache-Control must contain max-age=3600, got ${mockCache.putCalls[0].cacheControl}`);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

function hourlyResponse273() {
    const hours = Array.from({ length: 273 }, (_, i) => ({
        skycon: { value: "CLEAR_DAY", datetime: new Date((1795415760 + i * 3600) * 1000).toISOString() },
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
        result: {
            server_time: 1795415760,
            location: [114.06, 22.54],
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

test("ForecastHourly with begin and 273 steps uses max-age=1800", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.fetch = async () => new Response(JSON.stringify(hourlyResponse273()));
    const mockCache = createMockCache();
    globalThis.caches = { default: mockCache };
    try {
        const result = await newInstance().ForecastHourly(273, 1795449600);
        assert.equal(result.hours.length, 273);
        assert.equal(mockCache.putCalls.length, 1);
        assert.ok(mockCache.putCalls[0].cacheControl.includes("max-age=1800"), `Cache-Control must contain max-age=1800, got ${mockCache.putCalls[0].cacheControl}`);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

function yesterdayHourlyResponse() {
    return {
        status: "ok",
        result: {
            server_time: 1795415760,
            location: [114.06, 22.54],
            hourly: {
                status: "ok",
                skycon: [{ value: "CLEAR_DAY", datetime: new Date(Math.floor((Date.now() - 864e5) / 3600000) * 3600000).toISOString() }],
                air_quality: { aqi: [{ datetime: new Date(Math.floor((Date.now() - 864e5) / 3600000) * 3600000).toISOString(), value: { usa: 60, chn: 50 } }] },
            },
        },
    };
}

test("YesterdayAirQuality uses max-age=1800", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.fetch = async () => new Response(JSON.stringify(yesterdayHourlyResponse()));
    const mockCache = createMockCache();
    globalThis.caches = { default: mockCache };
    try {
        const result = await newInstance().YesterdayAirQuality();
        assert.equal(result.index, 60);
        assert.equal(mockCache.putCalls.length, 1);
        assert.ok(mockCache.putCalls[0].cacheControl.includes("max-age=1800"), `Cache-Control must contain max-age=1800, got ${mockCache.putCalls[0].cacheControl}`);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

function hourlyModule(firstTs, count) {
    const hours = Array.from({ length: count }, (_, i) => ({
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
        skycon: hours.map(hour => hour.skycon),
        cloudrate: hours.map(hour => hour.cloudrate),
        humidity: hours.map(hour => hour.humidity),
        precipitation: hours.map(hour => hour.precipitation),
        pressure: hours.map(hour => hour.pressure),
        temperature: hours.map(hour => hour.temperature),
        apparent_temperature: hours.map(hour => hour.apparent_temperature),
        visibility: hours.map(hour => hour.visibility),
        wind: hours.map(hour => hour.wind),
        air_quality: { aqi: hours.map((hour, index) => ({ datetime: hour.skycon.datetime, value: { usa: 100 + index, chn: 50 + index } })) },
    };
}

function dailyModule(firstDayIso, count) {
    const firstDay = new Date(firstDayIso).getTime();
    const days = Array.from({ length: count }, (_, i) => {
        const date = new Date(firstDay + i * 86400000).toISOString().slice(0, 10);
        return { date: `${date}T00:00:00+08:00`, skycon: "CLEAR_DAY", probability: 10, humidityMax: 0.9, humidityMin: 0.6, tempMax: 25, tempMin: 15, visibilityMax: 20, visibilityMin: 10, windAvg: 3, windMax: 6, cloudrate: 0.5 };
    });
    return {
        status: "ok",
        skycon: days.map(item => ({ value: item.skycon, date: item.date })),
        skycon_08h_20h: days.map(item => ({ value: item.skycon })),
        skycon_20h_32h: days.map(item => ({ value: item.skycon })),
        precipitation: days.map(item => ({ probability: item.probability })),
        precipitation_08h_20h: days.map(item => ({ probability: item.probability })),
        precipitation_20h_32h: days.map(item => ({ probability: item.probability })),
        humidity: days.map(item => ({ max: item.humidityMax, min: item.humidityMin })),
        temperature: days.map(item => ({ max: item.tempMax, min: item.tempMin })),
        temperature_08h_20h: days.map(item => ({ max: item.tempMax, min: item.tempMin })),
        temperature_20h_32h: days.map(item => ({ max: item.tempMax, min: item.tempMin })),
        visibility: days.map(item => ({ max: item.visibilityMax, min: item.visibilityMin })),
        wind: days.map(item => ({ avg: { speed: item.windAvg }, max: { speed: item.windMax } })),
        wind_08h_20h: days.map(item => ({ avg: { direction: 90, speed: item.windAvg }, max: { speed: item.windMax } })),
        wind_20h_32h: days.map(item => ({ avg: { direction: 100, speed: item.windAvg }, max: { speed: item.windMax } })),
        cloudrate: days.map(item => ({ avg: item.cloudrate })),
    };
}

function minutelyResponse() {
    return {
        status: "ok",
        result: {
            server_time: Math.floor(Date.now() / 1000),
            location: [114.06, 22.54],
            minutely: {
                status: "ok",
                description: "未来2小时有降水",
                precipitation_2h: Array.from({ length: 120 }, () => 0.01),
                probability: [10, 10, 10, 10],
            },
        },
    };
}

function weatherResponse(firstHourTs = 1795415760, firstDayIso = "2026-11-26T00:00:00+08:00") {
    return {
        status: "ok",
        server_time: Math.floor(Date.now() / 1000),
        location: [114.06, 22.54],
        result: {
            realtime: realtimeResponse(20).result.realtime,
            minutely: minutelyResponse().result.minutely,
            hourly: hourlyModule(firstHourTs, 273),
            daily: dailyModule(firstDayIso, 11),
            alert: { status: "ok", content: [] },
        },
    };
}

function createRoutingFetch(routes) {
    const calls = [];
    const fetch = async input => {
        const url = typeof input === "string" ? input : (input?.url ?? "");
        calls.push(url);
        for (const route of routes) {
            if (route.match(url)) return new Response(JSON.stringify(typeof route.body === "function" ? route.body(url) : route.body));
        }
        throw new Error(`unexpected fetch: ${url}`);
    };
    return { fetch, calls };
}

test("prefetchWeather cold hit backfills 4 memory caches and 4 edge caches with one fetch", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    const mockCache = createMockCache();
    globalThis.caches = { default: mockCache };
    const router = createRoutingFetch([{ match: url => url.includes("/weather?"), body: () => weatherResponse() }]);
    globalThis.fetch = router.fetch;
    try {
        const cc = newInstance();
        await cc.prefetchWeather({ begin: undefined, needRealtime: true, needMinutely: true, needHourly: true, needDaily: true });
        assert.equal(router.calls.length, 1);
        assert.ok(router.calls[0].includes("/weather?"), `expected a single /weather fetch, got ${router.calls[0]}`);
        assert.equal(mockCache.putCalls.length, 4);
        const byUrl = Object.fromEntries(mockCache.putCalls.map(call => [call.url, call.cacheControl]));
        assert.ok(byUrl["https://cache.internal/caiyun/v2.6/realtime/114.06,22.54?lang=zh_CN"]?.includes("max-age=120"), `realtime put: ${JSON.stringify(mockCache.putCalls)}`);
        assert.ok(byUrl["https://cache.internal/caiyun/v2.6/minutely/114.06,22.54?lang=zh_CN"]?.includes("max-age=120"), `minutely put: ${JSON.stringify(mockCache.putCalls)}`);
        assert.ok(byUrl["https://cache.internal/caiyun/v2.6/hourly/114.06,22.54?lang=zh_CN&steps=273"]?.includes("max-age=1800"), `hourly put: ${JSON.stringify(mockCache.putCalls)}`);
        assert.ok(byUrl["https://cache.internal/caiyun/v2.6/daily/114.1,22.5?lang=zh_CN&steps=11"]?.includes("max-age=3600"), `daily put: ${JSON.stringify(mockCache.putCalls)}`);
        const current = await cc.CurrentWeather();
        assert.equal(current.temperature, 20);
        const minutely = await cc.Minutely();
        assert.equal(minutely.minutes.length, 85);
        const hourly = await cc.ForecastHourly(273, 1795415760);
        assert.equal(hourly.hours.length, 273);
        const daily = await cc.Daily(11, 1795536000);
        assert.equal(daily.days.length, 11);
        assert.equal(router.calls.length, 1, `downstream must make zero extra requests, got ${router.calls.length}`);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("prefetchWeather semi-warm hit skips /weather and only refreshes realtime/minutely", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    const mockCache = createMockCache();
    globalThis.caches = { default: mockCache };
    const hourlyBody = { status: "ok", server_time: 1795415760, location: [114.06, 22.54], result: { hourly: hourlyModule(1795415760, 273) } };
    const dailyBody = { status: "ok", server_time: 1795415760, location: [114.06, 22.54], result: { daily: dailyModule("2026-11-26T00:00:00+08:00", 11) } };
    mockCache.store.set("https://cache.internal/caiyun/v2.6/hourly/114.06,22.54?lang=zh_CN&steps=273", { text: JSON.stringify(hourlyBody), headers: { "cache-control": "public, max-age=600" } });
    mockCache.store.set("https://cache.internal/caiyun/v2.6/daily/114.1,22.5?lang=zh_CN&steps=11", { text: JSON.stringify(dailyBody), headers: { "cache-control": "public, max-age=1200" } });
    const router = createRoutingFetch([
        { match: url => url.includes("/realtime?"), body: () => realtimeResponse(20) },
        { match: url => url.includes("/minutely?"), body: () => minutelyResponse() },
    ]);
    globalThis.fetch = router.fetch;
    try {
        const cc = newInstance();
        await cc.prefetchWeather({ begin: undefined, needRealtime: true, needMinutely: true, needHourly: true, needDaily: true });
        assert.equal(router.calls.filter(url => url.includes("/weather?")).length, 0, `must not fetch /weather, got ${router.calls.join(", ")}`);
        assert.equal(router.calls.length, 2, `only realtime and minutely may be fetched, got ${router.calls.join(", ")}`);
        const hourly = await cc.ForecastHourly(273, 1795415760);
        assert.equal(hourly.hours.length, 273);
        const daily = await cc.Daily(11, 1795536000);
        assert.equal(daily.days.length, 11);
        assert.equal(router.calls.length, 2, `downstream hourly/daily must reuse memory cache, got ${router.calls.length}`);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("ForecastHourly reuses yesterday-begin four-in-one cache and falls back out of window", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    const mockCache = createMockCache();
    globalThis.caches = { default: mockCache };
    const yesterdayBegin = 1795536000;
    const currentHour = 1795579200;
    const router = createRoutingFetch([
        { match: url => url.includes("/weather?"), body: () => weatherResponse(yesterdayBegin, "2026-11-25T00:00:00+08:00") },
        { match: url => url.includes("/hourly?"), body: () => hourlyResponse273() },
    ]);
    globalThis.fetch = router.fetch;
    try {
        const cc = newInstance();
        await cc.prefetchWeather({ begin: yesterdayBegin, needRealtime: false, needMinutely: false, needHourly: true, needDaily: true });
        assert.equal(router.calls.length, 1, `one /weather fetch expected, got ${router.calls.length}`);
        const reused = await cc.ForecastHourly(273, currentHour);
        assert.equal(reused.hours.length, 273);
        assert.equal(router.calls.length, 1, `ForecastHourly(273, currentHour) must reuse the cache, got ${router.calls.length}`);
        const fallback = await cc.ForecastHourly(273, yesterdayBegin - 3 * 86400);
        assert.equal(fallback.hours.length, 273);
        assert.equal(router.calls.length, 2, `out-of-window must fall back to independent /hourly, got ${router.calls.length}`);
        assert.ok(router.calls[1].includes("/hourly?"), `second fetch must be /hourly, got ${router.calls[1]}`);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("waitUntil makes edge-cache writes non-blocking", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.fetch = async () => new Response(JSON.stringify(realtimeResponse(20)));
    let releasePut;
    const putGate = new Promise(resolve => {
        releasePut = resolve;
    });
    const putCalls = [];
    const waitUntilCalls = [];
    globalThis.caches = {
        default: {
            async match() {
                return undefined;
            },
            async put(request, response) {
                await putGate;
                putCalls.push(typeof request === "string" ? request : request.url);
            },
        },
    };
    try {
        const cc = new ColorfulClouds({ country: "CN", language: "zh-CN", latitude: "22.54", longitude: "114.06" }, "test-token", promise => {
            waitUntilCalls.push(promise);
        });
        const raced = await Promise.race([
            cc.CurrentWeather().then(result => ({ done: true, result })),
            new Promise(resolve => setTimeout(() => resolve({ done: false }), 2000)),
        ]);
        assert.equal(raced.done, true, "CurrentWeather must return without waiting for the blocked cache put");
        assert.equal(raced.result.temperature, 20);
        assert.equal(waitUntilCalls.length, 1, "waitUntil must receive exactly one put promise");
        assert.equal(putCalls.length, 0, "cache put must still be pending when CurrentWeather returns");
        releasePut();
        await waitUntilCalls[0];
        assert.equal(putCalls.length, 1);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("3000ms light upstream timeout degrades to fail-closed", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.fetch = () => new Promise(() => {});
    globalThis.caches = undefined;
    try {
        const startedAt = Date.now();
        const result = await newInstance().CurrentWeather();
        const elapsedMs = Date.now() - startedAt;
        assert.ok(elapsedMs >= 2900, `must wait out the 3000ms light timeout, elapsed ${elapsedMs}ms`);
        assert.ok(elapsedMs < 15000, `must not hang past the timeout, elapsed ${elapsedMs}ms`);
        assert.equal(result.metadata.temporarilyUnavailable, true);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

function cstBounds(now = Date.now()) {
    const cst = new Date(now + 8 * 3600 * 1000);
    const yesterdayBegin = Math.floor(Date.UTC(cst.getUTCFullYear(), cst.getUTCMonth(), cst.getUTCDate() - 1) / 1000) - 8 * 3600;
    const currentHour = Math.floor((now + 8 * 3600 * 1000) / 3600000) * 3600 - 8 * 3600;
    const firstDayIso = `${new Date((yesterdayBegin + 8 * 3600) * 1000).toISOString().slice(0, 10)}T00:00:00+08:00`;
    const targetHourTs = Math.floor(Math.trunc((now - 864e5) / 1000) / 3600) * 3600;
    const targetIndex = (targetHourTs - yesterdayBegin) / 3600;
    return { yesterdayBegin, currentHour, firstDayIso, targetHourTs, targetIndex };
}

function realtimeAirQuality() {
    return {
        obs_time: 1795415760,
        aqi: { usa: 70, chn: 65 },
        description: { usa: "Moderate", chn: "良" },
        pm25: 40, pm10: 55, o3: 60, no2: 20, so2: 8, co: 0.8,
        pm25_iaqi_chn: 55, pm10_iaqi_chn: 50, o3_iaqi_chn: 40, no2_iaqi_chn: 25, so2_iaqi_chn: 10, co_iaqi_chn: 15,
    };
}

test("prefetchWeather cold race: un-awaited prefetch plus 6 concurrent calls make exactly one /weather fetch", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    const mockCache = createMockCache();
    globalThis.caches = { default: mockCache };
    const { yesterdayBegin, currentHour, firstDayIso, targetIndex } = cstBounds();
    const router = createRoutingFetch([{
        match: url => url.includes("/weather?"),
        body: () => {
            const body = weatherResponse(yesterdayBegin, firstDayIso);
            body.result.realtime.air_quality = realtimeAirQuality();
            return body;
        },
    }]);
    globalThis.fetch = router.fetch;
    try {
        const cc = newInstance();
        const prefetchPromise = cc.prefetchWeather({ begin: yesterdayBegin, needRealtime: true, needMinutely: true, needHourly: true, needDaily: true });
        const settled = await Promise.race([
            Promise.all([
                prefetchPromise,
                cc.CurrentWeather(),
                cc.CurrentAirQuality(false, true),
                cc.YesterdayAirQuality(true),
                cc.Minutely(),
                cc.ForecastHourly(273, currentHour),
                cc.Daily(11, yesterdayBegin),
            ]).then(results => ({ done: true, results })),
            new Promise(resolve => setTimeout(() => resolve({ done: false }), 5000)),
        ]);
        assert.equal(settled.done, true, "concurrent calls must settle (no deadlock)");
        const [, current, currentAq, yesterdayAq, minutely, hourly, daily] = settled.results;
        assert.equal(router.calls.length, 1, `exactly one fetch expected, got ${router.calls.length}: ${router.calls.join(", ")}`);
        assert.ok(router.calls[0].includes("/weather?"), `the only fetch must be /weather, got ${router.calls[0]}`);
        assert.equal(mockCache.putCalls.length, 4, `one /weather must backfill 4 edge caches, got ${JSON.stringify(mockCache.putCalls)}`);
        assert.equal(current.temperature, 20);
        assert.equal(currentAq.index, 65);
        assert.equal(yesterdayAq.index, 100 + targetIndex, `YesterdayAirQuality must take the 24h-ago hour value, got ${yesterdayAq.index}, expected ${100 + targetIndex}`);
        assert.equal(minutely.minutes.length, 85);
        assert.equal(hourly.hours.length, 273);
        assert.equal(daily.days.length, 11);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("prefetchWeather semi-warm race: un-awaited prefetch plus 6 concurrent calls fetch only realtime/minutely", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    const mockCache = createMockCache();
    globalThis.caches = { default: mockCache };
    const { yesterdayBegin, currentHour, firstDayIso, targetIndex } = cstBounds();
    const hourlyBody = { status: "ok", server_time: 1795415760, location: [114.06, 22.54], result: { hourly: hourlyModule(yesterdayBegin, 273) } };
    const dailyBody = { status: "ok", server_time: 1795415760, location: [114.06, 22.54], result: { daily: dailyModule(firstDayIso, 11) } };
    mockCache.store.set(`https://cache.internal/caiyun/v2.6/hourly/114.06,22.54?lang=zh_CN&steps=273&begin=${yesterdayBegin}`, { text: JSON.stringify(hourlyBody), headers: { "cache-control": "public, max-age=600" } });
    mockCache.store.set(`https://cache.internal/caiyun/v2.6/daily/114.1,22.5?lang=zh_CN&steps=11&begin=${yesterdayBegin}`, { text: JSON.stringify(dailyBody), headers: { "cache-control": "public, max-age=1200" } });
    const router = createRoutingFetch([
        {
            match: url => url.includes("/realtime?"),
            body: () => {
                const body = realtimeResponse(20);
                body.result.realtime.air_quality = realtimeAirQuality();
                return body;
            },
        },
        { match: url => url.includes("/minutely?"), body: () => minutelyResponse() },
    ]);
    globalThis.fetch = router.fetch;
    try {
        const cc = newInstance();
        const prefetchPromise = cc.prefetchWeather({ begin: yesterdayBegin, needRealtime: true, needMinutely: true, needHourly: true, needDaily: true });
        const settled = await Promise.race([
            Promise.all([
                prefetchPromise,
                cc.CurrentWeather(),
                cc.CurrentAirQuality(false, true),
                cc.YesterdayAirQuality(true),
                cc.Minutely(),
                cc.ForecastHourly(273, currentHour),
                cc.Daily(11, yesterdayBegin),
            ]).then(results => ({ done: true, results })),
            new Promise(resolve => setTimeout(() => resolve({ done: false }), 5000)),
        ]);
        assert.equal(settled.done, true, "concurrent calls must settle (no deadlock)");
        assert.equal(router.calls.length, 2, `only realtime and minutely may be fetched, got ${router.calls.join(", ")}`);
        assert.equal(router.calls.filter(url => url.includes("/weather?")).length, 0, `must not fetch /weather, got ${router.calls.join(", ")}`);
        assert.equal(router.calls.filter(url => url.includes("/hourly?")).length, 0, `must not fetch /hourly, got ${router.calls.join(", ")}`);
        assert.equal(router.calls.filter(url => url.includes("/daily?")).length, 0, `must not fetch /daily, got ${router.calls.join(", ")}`);
        const [, current, currentAq, yesterdayAq, minutely, hourly, daily] = settled.results;
        assert.equal(current.temperature, 20);
        assert.equal(currentAq.index, 65);
        assert.equal(yesterdayAq.index, 100 + targetIndex, `YesterdayAirQuality must take the 24h-ago hour value, got ${yesterdayAq.index}, expected ${100 + targetIndex}`);
        assert.equal(minutely.minutes.length, 85);
        assert.equal(hourly.hours.length, 273);
        assert.equal(daily.days.length, 11);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("CurrentAirQuality returns the temporarilyUnavailable fallback when air_quality is missing", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.fetch = async () => new Response(JSON.stringify(realtimeResponse(20)));
    globalThis.caches = undefined;
    try {
        const result = await newInstance().CurrentAirQuality(false, true);
        assert.equal(result.metadata.temporarilyUnavailable, true, "missing air_quality must degrade to the fallback");
        assert.deepEqual(result.pollutants, []);
        assert.equal(result.index, undefined, "fallback carries no index");
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("CurrentAirQuality returns the temporarilyUnavailable fallback when the usa description is empty", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    const body = realtimeResponse(20);
    body.result.realtime.air_quality = { description: { usa: "", chn: "" }, aqi: { usa: 0, chn: 0 }, pm25: -1, obs_time: 1795415760 };
    globalThis.fetch = async () => new Response(JSON.stringify(body));
    globalThis.caches = undefined;
    try {
        const result = await newInstance().CurrentAirQuality(false, true);
        assert.equal(result.metadata.temporarilyUnavailable, true, "empty usa description must degrade to the fallback");
        assert.deepEqual(result.pollutants, []);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("YesterdayAirQuality returns the temporarilyUnavailable fallback when aqi is empty", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    const body = { status: "ok", result: { server_time: 1795415760, location: [114.06, 22.54], hourly: { status: "ok", air_quality: { aqi: [] } } } };
    globalThis.fetch = async () => new Response(JSON.stringify(body));
    globalThis.caches = undefined;
    try {
        const result = await newInstance().YesterdayAirQuality();
        assert.equal(result.metadata.temporarilyUnavailable, true, "empty aqi must degrade to the fallback");
        assert.equal(result.categoryIndex, -1);
        assert.equal(result.index, undefined, "fallback carries no index");
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("CurrentWeather reads top-level server_time and falls back to result.server_time", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.caches = undefined;
    try {
        const topLevel = { ...realtimeResponse(20), server_time: 1795415000 };
        globalThis.fetch = async () => new Response(JSON.stringify(topLevel));
        const withTopLevel = await newInstance().CurrentWeather();
        assert.equal(withTopLevel.metadata.reportedTime, 1795415000, "top-level server_time must win over result.server_time");
        ColorfulClouds.clearL1Cache();
        globalThis.fetch = async () => new Response(JSON.stringify(realtimeResponse(20)));
        const fallback = await newInstance().CurrentWeather();
        assert.equal(fallback.metadata.reportedTime, 1795415760, "missing top-level server_time must fall back to result.server_time");
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("ForecastHourly reads top-level server_time", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.caches = undefined;
    const hourlyBody = { status: "ok", server_time: 1795415000, location: [114.06, 22.54], result: { hourly: hourlyModule(1795415760, 273) } };
    globalThis.fetch = async () => new Response(JSON.stringify(hourlyBody));
    try {
        const result = await newInstance().ForecastHourly(273, 1795415760);
        assert.equal(result.hours.length, 273);
        assert.equal(result.metadata.reportedTime, 1795415000, "top-level server_time must be used, not Date.now()");
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("YesterdayAirQuality reads top-level server_time", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.caches = undefined;
    const targetTs = Math.trunc((Date.now() - 864e5) / 1000);
    const targetHourTs = Math.floor(targetTs / 3600) * 3600;
    const hourlyBody = { status: "ok", server_time: 1795415000, location: [114.06, 22.54], result: { hourly: hourlyModule(targetHourTs, 1) } };
    globalThis.fetch = async () => new Response(JSON.stringify(hourlyBody));
    try {
        const result = await newInstance().YesterdayAirQuality();
        assert.equal(result.index, 100);
        assert.equal(result.metadata.reportedTime, 1795415000, "top-level server_time must be used, not Date.now()");
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("CurrentWeather windDirection is undefined for null or empty direction instead of 0", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.caches = undefined;
    try {
        for (const [direction, expected] of [[null, undefined], ["", undefined], [90, 90]]) {
            const body = realtimeResponse(20);
            body.result.realtime.wind.direction = direction;
            globalThis.fetch = async () => new Response(JSON.stringify(body));
            const result = await newInstance().CurrentWeather();
            assert.equal(result.windDirection, expected, `direction ${JSON.stringify(direction)} must map to ${expected}`);
            ColorfulClouds.clearL1Cache();
        }
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("Hourly with 1 step does not overwrite the cached 273h series", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.caches = undefined;
    const router = createRoutingFetch([
        { match: url => url.includes("hourlysteps=273&"), body: () => ({ status: "ok", server_time: 1795415760, location: [114.06, 22.54], result: { hourly: hourlyModule(1795415760, 273) } }) },
        { match: url => url.includes("hourlysteps=1&"), body: () => ({ status: "ok", server_time: 1795415760, location: [114.06, 22.54], result: { hourly: hourlyModule(1794998400, 1) } }) },
    ]);
    globalThis.fetch = router.fetch;
    try {
        const cc = newInstance();
        const first = await cc.ForecastHourly(273, 1795415760);
        assert.equal(first.hours.length, 273);
        assert.equal(router.calls.length, 1);
        const short = await cc.ForecastHourly(1, 1795000000);
        assert.equal(short.hours.length, 1);
        assert.equal(router.calls.length, 2);
        const second = await cc.ForecastHourly(273, 1795415760);
        assert.equal(second.hours.length, 273);
        assert.equal(router.calls.length, 2, "the 1h query must not overwrite the 273h cache");
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

// 第 67 轮：逐分钟通用「有降水」继承同点实况 skycon 相态。prefetchWeather 一次
// /weather 回填 realtime（MODERATE_SNOW、-1°C）与 minutely（通用描述）后，
// Minutely() 读实例缓存上下文判定为 SNOW，且不新增任何上游请求。
test("Minutely inherits snow phase from prefetched realtime skycon without extra fetches", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    const mockCache = createMockCache();
    globalThis.caches = { default: mockCache };
    const router = createRoutingFetch([
        {
            match: url => url.includes("/weather?"),
            body: () => {
                const body = weatherResponse();
                body.result.realtime.skycon = "MODERATE_SNOW";
                body.result.realtime.temperature = -1;
                body.result.minutely.description = "未来2小时有降水";
                body.result.minutely.precipitation_2h = Array.from({ length: 120 }, () => 0.5);
                body.result.minutely.probability = [60, 60, 60, 60];
                return body;
            },
        },
    ]);
    globalThis.fetch = router.fetch;
    try {
        const cc = newInstance();
        await cc.prefetchWeather({ begin: undefined, needRealtime: true, needMinutely: true, needHourly: true, needDaily: true });
        assert.equal(router.calls.length, 1, `one /weather fetch expected, got ${router.calls.length}`);
        const minutely = await cc.Minutely();
        assert.equal(router.calls.length, 1, `Minutely must not add upstream fetches, got ${router.calls.join(", ")}`);
        assert.equal(minutely.summary[0].clear, false);
        assert.equal(minutely.summary[0].condition, "SNOW", "generic precipitation wording must inherit the realtime snow phase");
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

// 第 68 轮：同实例先 CurrentWeather（MODERATE_SNOW、-1°C）填充实况缓存，
// 再 Minutely（通用「有降水」）继承雪相态；上下文读取不新增实况上游请求
//（总请求 = realtime 1 次 + minutely 1 次）。
test("Minutely inherits snow phase from same-instance CurrentWeather without extra realtime fetches", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.caches = undefined;
    const router = createRoutingFetch([
        {
            match: url => url.includes("/realtime?"),
            body: () => {
                const body = realtimeResponse(-1);
                body.result.realtime.skycon = "MODERATE_SNOW";
                return body;
            },
        },
        {
            match: url => url.includes("/minutely?"),
            body: () => {
                const body = minutelyResponse();
                body.result.minutely.description = "未来2小时有降水";
                body.result.minutely.precipitation_2h = Array.from({ length: 120 }, () => 0.5);
                body.result.minutely.probability = [60, 60, 60, 60];
                return body;
            },
        },
    ]);
    globalThis.fetch = router.fetch;
    try {
        const cc = newInstance();
        const current = await cc.CurrentWeather();
        assert.equal(current.temperature, -1);
        assert.equal(router.calls.length, 1);
        const minutely = await cc.Minutely();
        assert.equal(router.calls.length, 2, `only the minutely fetch may be added, got ${router.calls.join(", ")}`);
        assert.equal(router.calls.filter(url => url.includes("/realtime?")).length, 1, "context read must not refetch realtime");
        assert.equal(minutely.summary[0].clear, false);
        assert.equal(minutely.summary[0].condition, "SNOW", "generic precipitation wording must inherit the realtime snow phase");
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

// 第 81 轮：单实况自校准——skycon=CLOUDY 但 local.intensity=0.5 mm/h（perceived>=0.1）
// 时按干球温度补 conditionCode：10°C -> DRIZZLE，0°C -> FLURRIES。
test("CurrentWeather self-calibrates conditionCode from local intensity when skycon is dry", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.caches = undefined;
    try {
        for (const [temperature, expected] of [[10, "DRIZZLE"], [0, "FLURRIES"]]) {
            const body = realtimeResponse(temperature, 0.5);
            body.result.realtime.skycon = "CLOUDY";
            globalThis.fetch = async () => new Response(JSON.stringify(body));
            const result = await newInstance().CurrentWeather();
            assert.equal(result.conditionCode, expected, `temperature ${temperature} must self-calibrate to ${expected}`);
            assert.ok(result.perceivedPrecipitationIntensity >= 0.1);
            ColorfulClouds.clearL1Cache();
        }
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("CurrentWeather snow perceived uses caiyun scale, LIGHT_SNOW at tier boundary stays FLURRIES", async () => {
    const originalFetch = globalThis.fetch;
    const payload = realtimeResponse(-1, 3.4412);
    payload.result.realtime.skycon = "LIGHT_SNOW";
    globalThis.fetch = async () => new Response(JSON.stringify(payload));
    try {
        const result = await newInstance().CurrentWeather();
        assert.equal(result.perceivedPrecipitationIntensity, 1);
        assert.equal(result.conditionCode, "FLURRIES");
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("RealtimeDryGate downgrades light precip far from rain band, keeps near/local/unknown", async () => {
    const originalFetch = globalThis.fetch;
    const cases = [
        [{ skycon: "LIGHT_RAIN", cloudrate: 0.95, nearest: { status: "ok", distance: 31 } }, 0, "CLOUDY"],
        [{ skycon: "LIGHT_RAIN", cloudrate: 0.5, nearest: { status: "ok", distance: 31 } }, 0, "PARTLY_CLOUDY"],
        [{ skycon: "LIGHT_RAIN", cloudrate: 0.1, nearest: { status: "ok", distance: 31 } }, 0, "CLEAR"],
        [{ skycon: "LIGHT_RAIN", cloudrate: 0.95, nearest: { status: "ok", distance: 3.5 } }, 0, "DRIZZLE"],
        [{ skycon: "LIGHT_RAIN", cloudrate: 0.95, nearest: { status: "ok", distance: 15 } }, 0.05, "DRIZZLE"],
        [{ skycon: "LIGHT_RAIN", cloudrate: 0.95, nearest: undefined }, 0, "DRIZZLE"],
        [{ skycon: "LIGHT_SNOW", cloudrate: 0.95, nearest: { status: "ok", distance: 15 } }, 0, "FLURRIES"],
        [{ skycon: "LIGHT_SNOW", cloudrate: 0.95, nearest: { status: "ok", distance: 25 } }, 0, "CLOUDY"],
    ];
    try {
        for (const [patch, intensity, expected] of cases) {
            const payload = realtimeResponse(patch.skycon === "LIGHT_SNOW" ? -1 : 20, intensity);
            Object.assign(payload.result.realtime, patch);
            payload.result.realtime.precipitation.nearest = patch.nearest;
            globalThis.fetch = async () => new Response(JSON.stringify(payload));
            ColorfulClouds.clearL1Cache();
            const result = await newInstance().CurrentWeather();
            assert.equal(result.conditionCode, expected, JSON.stringify(patch));
            if (expected === "CLOUDY" || expected === "PARTLY_CLOUDY" || expected === "CLEAR") assert.equal(result.perceivedPrecipitationIntensity, 0);
        }
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("CurrentWeather expire tightens to 120s in precipitation and stays 300s when dry", async () => {
    const originalFetch = globalThis.fetch;
    try {
        globalThis.fetch = async () => new Response(JSON.stringify(realtimeResponse(20, 1)));
        const wet = await newInstance().CurrentWeather();
        assert.equal(wet.metadata.expireTime - wet.metadata.readTime, 120);
        ColorfulClouds.clearL1Cache();
        const dryPayload = realtimeResponse(20, 0);
        dryPayload.result.realtime.skycon = "CLOUDY";
        globalThis.fetch = async () => new Response(JSON.stringify(dryPayload));
        const dry = await newInstance().CurrentWeather();
        assert.equal(dry.metadata.expireTime - dry.metadata.readTime, 300);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("prefetchWeather failure circuit-breaks hourly and daily second fetch", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.caches = { default: createMockCache() };
    const router = createRoutingFetch([
        { match: url => url.includes("/weather?"), body: () => ({ status: "failed" }) },
        { match: url => url.includes("/hourly?"), body: () => hourlyResponse273() },
        { match: url => url.includes("/daily?"), body: () => ({ status: "ok", result: { daily: dailyModule("2026-11-26T00:00:00+08:00", 11) } }) },
    ]);
    globalThis.fetch = router.fetch;
    try {
        const cc = newInstance();
        await cc.prefetchWeather({ begin: undefined, needRealtime: false, needMinutely: false, needHourly: true, needDaily: true });
        assert.equal(await cc.Daily(11, 1795622400), undefined);
        const hourly = await cc.ForecastHourly(273, 1795415760);
        assert.equal(hourly?.hours?.length ?? 0, 0);
        assert.equal(router.calls.length, 1, `only /weather may be fetched, got ${router.calls.join(", ")}`);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("minutely retry only after fast failure, not after slow failure", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.caches = undefined;
    try {
        let calls = 0;
        globalThis.fetch = async () => {
            calls++;
            if (calls === 1) throw new Error("fast fail");
            return new Response(JSON.stringify(minutelyResponse()));
        };
        const fast = await newInstance().Minutely();
        assert.equal(calls, 2);
        assert.equal(fast.minutes.length, 85);
        ColorfulClouds.clearL1Cache();
        calls = 0;
        globalThis.fetch = async () => {
            calls++;
            await new Promise(resolve => setTimeout(resolve, 1600));
            throw new Error("slow fail");
        };
        const slow = await new ColorfulClouds({ country: "CN", language: "zh-CN", latitude: "23.54", longitude: "114.06" }, "test-token").Minutely();
        assert.equal(calls, 1);
        assert.equal(slow, undefined);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});
