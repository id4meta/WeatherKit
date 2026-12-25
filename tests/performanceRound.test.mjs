import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

globalThis.$environment = { "surge-version": "test" };
globalThis.$persistentStore = { read: () => null, write: () => true };
globalThis.$argument = { LogLevel: "OFF", Storage: "Argument" };

const [{ clearAvailabilityL1Cache, getAvailabilityWithCache }, { syncCurrentConditionWithNextHour }, { default: ColorfulClouds }, { default: QWeather }] = await Promise.all([
    import("../src/function/availabilityCache.mjs"),
    import("../src/process/Response.mjs"),
    import("../src/class/ColorfulClouds.mjs"),
    import("../src/class/QWeather.mjs"),
]);

const okAvailability = () => ({
    _availabilityMerged: true,
    status: 200,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(["currentWeather", "forecastNextHour"]),
});

test("availability hit max-age follows remaining soft TTL with 60s floor", async () => {
    clearAvailabilityL1Cache();
    const t0 = 1_800_000_000_000;
    let fetches = 0;
    const fetcher = async () => { fetches++; return okAvailability(); };
    await getAvailabilityWithCache({ key: "perf-maxage", fetcher, now: () => t0, cache: null });
    const hit = await getAvailabilityWithCache({ key: "perf-maxage", fetcher, now: () => t0 + 1800_000, cache: null });
    assert.equal(hit.headers["Cache-Control"], "private, max-age=1800");
    assert.equal(fetches, 1);
    clearAvailabilityL1Cache();
});

test("availability L2 lightweight validation accepts string array and rejects poisoned body", async () => {
    clearAvailabilityL1Cache();
    const t0 = 1_800_000_000_000;
    const makeCache = body => ({
        async match() {
            return { headers: { get: name => (name === "X-Cached-At" ? String(t0) : "application/json") }, text: async () => body };
        },
        async put() {},
    });
    let fetches = 0;
    const fetcher = async () => { fetches++; return okAvailability(); };
    const hit = await getAvailabilityWithCache({ key: "perf-l2-ok", fetcher, now: () => t0 + 3500_000, cache: makeCache('["currentWeather","forecastNextHour"]') });
    assert.equal(fetches, 0);
    assert.equal(hit.headers["Cache-Control"], "private, max-age=100");
    clearAvailabilityL1Cache();
    const poisoned = await getAvailabilityWithCache({ key: "perf-l2-poison", fetcher, now: () => t0, cache: makeCache('["currentWeather",]') });
    assert.equal(fetches, 1, "poisoned L2 body must fall back to fetcher");
    assert.deepEqual(JSON.parse(poisoned.body), ["currentWeather", "forecastNextHour"]);
    clearAvailabilityL1Cache();
});

test("sync guard returns false when forecastEnd already passed in real time", () => {
    const now = Math.floor(Date.now() / 1000);
    const cw = { conditionCode: "CLOUDY", metadata: { providerName: "彩云天气", readTime: now - 3600, expireTime: now + 600 } };
    const nh = {
        metadata: { providerName: "彩云天气", readTime: now - 3600, expireTime: now + 300 },
        forecastStart: now - 3600,
        forecastEnd: now - 60,
        minutes: [{ startTime: now - 3600, precipitationIntensity: 0.5, perceivedPrecipitationIntensity: 0.5, condition: "RAIN" }],
        summary: [{ clear: false, condition: ["RAIN"], maxCondition: "RAIN", startTime: now - 3600, endTime: now - 60 }],
    };
    assert.equal(syncCurrentConditionWithNextHour(cw, nh), false);
    assert.equal(cw.metadata.expireTime, now + 600, "expired forecast must not rewrite expireTime");
    assert.equal(nh.metadata.expireTime, now + 300);
    assert.equal(cw.conditionCode, "CLOUDY");
});

test("QWeather Minutely trims past minutes and floors expireTime at now+30", async () => {
    const originalHttpClient = globalThis.$httpClient;
    const nowMs = Date.now();
    const iso = offsetMin => new Date(nowMs + offsetMin * 60000).toISOString();
    globalThis.$httpClient = {
        get(_request, callback) {
            callback(undefined, { headers: {}, status: 200 }, JSON.stringify({
                code: "200",
                fxLink: "https://www.qweather.com/",
                updateTime: iso(-12),
                summary: "未来一小时有小雨",
                minutely: [
                    { fxTime: iso(-10), precip: "0.2", type: "rain" },
                    { fxTime: iso(-5), precip: "0.2", type: "rain" },
                    { fxTime: iso(0), precip: "0.2", type: "rain" },
                ],
            }));
        },
    };
    try {
        const provider = new QWeather({ country: "CN", language: "zh-Hans", latitude: 22.54, longitude: 114.06, version: "v2" }, "token");
        const nextHour = await provider.Minutely();
        const now = Math.floor(Date.now() / 1000);
        assert.ok(nextHour.minutes.length > 0 && nextHour.minutes.length < 15, "past minutes trimmed");
        assert.ok(nextHour.minutes[0].startTime > now - 60, "first kept minute not ended");
        assert.ok(nextHour.metadata.expireTime >= now + 30, "expireTime floor now+30");
    } finally {
        globalThis.$httpClient = originalHttpClient;
    }
});

test("peekCachedNextHour triggers SWR refresh in soft-hard window without blocking", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    const originalNow = Date.now;
    let fetches = 0;
    const waitUntilTasks = [];
    globalThis.caches = undefined;
    globalThis.fetch = async () => {
        fetches++;
        return new Response(JSON.stringify({
            status: "ok",
            server_time: Math.floor(originalNow() / 1000),
            location: [120.15, 30.25],
            result: { minutely: { status: "ok", description: "未来2小时无降水", precipitation_2h: Array.from({ length: 120 }, () => 0), probability: [0, 0, 0, 0] } },
        }));
    };
    try {
        const cc = new ColorfulClouds({ country: "CN", language: "zh-CN", latitude: 30.25, longitude: 120.15 }, "token", p => waitUntilTasks.push(p));
        await cc.prefetchMinutely();
        assert.equal(fetches, 1);
        Date.now = () => originalNow() + 60_000;
        const peeked = await cc.peekCachedNextHour();
        assert.ok(peeked?.minutes?.length > 0, "peek returns snapshot");
        await Promise.all(waitUntilTasks);
        assert.equal(fetches, 2, "SWR background refresh fetched once");
    } finally {
        Date.now = originalNow;
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("Daily cache key uses UTC+8 day boundary and 1-digit coordinates", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    const putUrls = [];
    globalThis.caches = {
        default: {
            async match() { return undefined; },
            async put(request) { putUrls.push(request.url); },
        },
    };
    const skycon = Array.from({ length: 11 }, (_, i) => ({ date: new Date(Date.UTC(2026, 11, 19 + i)).toISOString(), value: "CLEAR_DAY" }));
    globalThis.fetch = async () => new Response(JSON.stringify({
        status: "ok",
        server_time: Math.floor(Date.now() / 1000),
        location: [114.06, 22.54],
        result: { daily: { status: "ok", skycon } },
    }));
    try {
        const cc = new ColorfulClouds({ country: "CN", language: "zh-CN", latitude: 22.54, longitude: 114.06 }, "token");
        const begin = Math.floor(Date.parse("2026-12-19T15:30:00+08:00") / 1000);
        await cc.Daily(11, begin);
        const dayBoundary = Math.floor(Date.parse("2026-12-19T00:00:00+08:00") / 1000);
        assert.ok(putUrls.some(url => url.includes(`/daily/114.1,22.5?`) && url.includes(`begin=${dayBoundary}`)), `daily key normalized, got ${putUrls.join(",")}`);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("Hono CN path starts upstream fetch and module imports in parallel", () => {
    const source = readFileSync(new URL("../src/Hono.js", import.meta.url), "utf8");
    const cnBranch = source.indexOf('country === "CN"');
    const upstreamStart = source.indexOf("upstreamPromise = fetchUpstreamWithTimeout($request)", cnBranch);
    const ccImport = source.indexOf('import("./class/ColorfulClouds.mjs")', cnBranch);
    const qwImport = source.indexOf('import("./class/QWeather.mjs")', cnBranch);
    assert.ok(cnBranch >= 0 && upstreamStart > cnBranch && ccImport > upstreamStart && qwImport > upstreamStart, "upstream fetch starts before awaiting QWeather/ColorfulClouds parallel imports");
    assert.ok(source.includes('responseModulePromise = import("./process/Response.mjs")'), "Response import started in parallel");
});
