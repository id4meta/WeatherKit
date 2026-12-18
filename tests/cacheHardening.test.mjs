import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";

globalThis.$environment = { "surge-version": "test" };
globalThis.$persistentStore = { read: () => null, write: () => true };
globalThis.$argument = { LogLevel: "OFF", Storage: "Argument" };

const NativeResponse = globalThis.Response;
const [{ default: ColorfulClouds }, { default: QWeather }, { Response: ResponseHandler }, { Request }, { Request: RequestDev }, { default: WeatherKit2 }] = await Promise.all([
    import("../src/class/ColorfulClouds.mjs"),
    import("../src/class/QWeather.mjs"),
    import("../src/process/Response.mjs"),
    import("../src/process/Request.mjs"),
    import("../src/process/Request.dev.mjs"),
    import("../src/class/WeatherKit2.mjs"),
]);

function realtimeResponse(temperature) {
    return {
        status: "ok",
        result: {
            server_time: 1795415760,
            location: [114.06, 22.54],
            realtime: {
                status: "ok",
                cloudrate: 0.5,
                skycon: "CLEAR_DAY",
                humidity: 0.8,
                pressure: 100000,
                temperature,
                apparent_temperature: 19,
                visibility: 10,
                wind: { direction: 90, speed: 3 },
                precipitation: { local: { intensity: 0 } },
            },
            alert: { status: "ok", content: [] },
        },
    };
}

function createMockCache() {
    const store = new Map();
    const putCalls = [];
    return {
        store,
        putCalls,
        async match(request) {
            const url = typeof request === "string" ? request : request.url;
            const entry = store.get(url);
            if (!entry) return undefined;
            return new NativeResponse(entry.text, { headers: entry.headers });
        },
        async put(request, response) {
            const url = typeof request === "string" ? request : request.url;
            const text = await response.text();
            const headers = {};
            for (const [key, value] of response.headers.entries()) headers[key] = value;
            putCalls.push({ url, headers });
            store.set(url, { text, headers });
        },
    };
}

const flushTasks = async () => {
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
};

beforeEach(() => {
    ColorfulClouds.clearL1Cache();
    QWeather.clearAlertPageL1Cache();
    QWeather.clearLocationsGridCache();
    delete globalThis.$httpClient;
    globalThis.$argument = { LogLevel: "OFF", Storage: "Argument" };
    globalThis.$persistentStore = { read: () => null, write: () => true };
});

test("slow SWR refresh does not overwrite a newer L1 entry", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    const originalDateNow = Date.now;
    const mockCache = createMockCache();
    const cacheKey = "https://cache.internal/caiyun/v2.6/realtime/114.06,22.54?lang=zh_CN";
    let fakeNow = originalDateNow();
    Date.now = () => fakeNow;
    mockCache.store.set(cacheKey, {
        text: JSON.stringify(realtimeResponse(10)),
        headers: { "cache-control": "public, max-age=60", "x-cached-at": String(fakeNow - 35 * 1000) },
    });
    let fetchCalls = 0;
    let resolveSlowFetch;
    globalThis.fetch = () => {
        fetchCalls++;
        if (fetchCalls === 1) {
            return new Promise(resolve => {
                resolveSlowFetch = () => resolve(new NativeResponse(JSON.stringify(realtimeResponse(15))));
            });
        }
        return Promise.resolve(new NativeResponse(JSON.stringify(realtimeResponse(20))));
    };
    const waitUntilCalls = [];
    const waitUntil = promise => waitUntilCalls.push(promise);
    globalThis.caches = { default: mockCache };
    try {
        const stale = await new ColorfulClouds({ country: "CN", language: "zh-CN", latitude: "22.54", longitude: "114.06" }, "test-token", waitUntil).CurrentWeather();
        assert.equal(stale.temperature, 10, "soft-expired entry returns immediately");
        assert.equal(fetchCalls, 1, "background SWR fetch started");
        // 跨过硬过期后同步回源，写入更新的 L1 条目。
        fakeNow += 270 * 1000;
        const fresh = await new ColorfulClouds({ country: "CN", language: "zh-CN", latitude: "22.54", longitude: "114.06" }, "test-token", waitUntil).CurrentWeather();
        assert.equal(fresh.temperature, 20);
        assert.equal(fetchCalls, 2);
        resolveSlowFetch();
        await Promise.all(waitUntilCalls);
        const after = await new ColorfulClouds({ country: "CN", language: "zh-CN", latitude: "22.54", longitude: "114.06" }, "test-token", waitUntil).CurrentWeather();
        assert.equal(after.temperature, 20, "slow SWR result must not overwrite the newer entry");
        assert.equal(fetchCalls, 2, "newer entry is served from L1 without another fetch");
        assert.equal(JSON.parse(mockCache.store.get(cacheKey).text).result.realtime.temperature, 20, "L2 must also keep the newer body");
    } finally {
        Date.now = originalDateNow;
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("GetLocationsGrid reads ETag via headers.get and reuses module L1 on the second call", async () => {
    const originalCaches = globalThis.caches;
    const mockCache = createMockCache();
    globalThis.caches = { default: mockCache };
    const gridData = { gridSize: 0.5, grid: { "228,45": [{ id: "loc-1", latitude: 22.54, longitude: 114.06 }] } };
    let fetchCalls = 0;
    globalThis.$httpClient = {
        get: (request, callback) => {
            fetchCalls++;
            callback(null, { status: 200, headers: { get: name => (name.toLowerCase() === "etag" ? '"grid-etag"' : null) } }, JSON.stringify(gridData));
        },
    };
    try {
        let saved;
        const first = await QWeather.GetLocationsGrid(undefined, value => {
            saved = value;
        });
        assert.deepEqual(first, gridData);
        assert.equal(saved.locationsGrid.etag, '"grid-etag"');
        await flushTasks();
        assert.equal(mockCache.putCalls.length, 1, "successful fetch writes L2");
        assert.equal(mockCache.putCalls[0].url, "https://cache.internal/qweather/locations-grid");
        assert.ok(mockCache.putCalls[0].headers["cache-control"].includes("max-age=2592000"));
        assert.ok(mockCache.putCalls[0].headers["x-cached-at"], "L2 entry carries X-Cached-At");
        const second = await QWeather.GetLocationsGrid(undefined, () => {});
        assert.deepEqual(second, gridData);
        assert.equal(fetchCalls, 1, "second call is served from module L1 without fetching");
    } finally {
        delete globalThis.$httpClient;
        globalThis.caches = originalCaches;
    }
});

test("GetLocationsGrid sends If-None-Match and refreshes lastUpdated on 304", async () => {
    const originalCaches = globalThis.caches;
    const mockCache = createMockCache();
    globalThis.caches = { default: mockCache };
    const gridData = { gridSize: 0.5, grid: { "228,45": [{ id: "loc-1", latitude: 22.54, longitude: 114.06 }] } };
    const staleEntry = { etag: '"old-etag"', lastUpdated: Date.now() - 31 * 24 * 60 * 60 * 1000, data: gridData };
    let seenHeaders;
    globalThis.$httpClient = {
        get: (request, callback) => {
            seenHeaders = request.headers;
            callback(null, { status: 304, headers: {} }, "");
        },
    };
    try {
        let saved;
        const result = await QWeather.GetLocationsGrid({ locationsGrid: staleEntry }, value => {
            saved = value;
        });
        assert.deepEqual(result, gridData);
        assert.equal(seenHeaders["If-None-Match"], '"old-etag"');
        assert.ok(Date.now() - saved.locationsGrid.lastUpdated < 5000, "304 refreshes lastUpdated");
        await flushTasks();
        assert.equal(mockCache.putCalls.length, 1, "304 syncs the refreshed entry to L2");
        assert.equal(JSON.parse(mockCache.store.get("https://cache.internal/qweather/locations-grid").text).lastUpdated, saved.locationsGrid.lastUpdated);
    } finally {
        delete globalThis.$httpClient;
        globalThis.caches = originalCaches;
    }
});

test("GetLocationsGrid falls back to stale data on non-2xx and throws without any cache", async () => {
    const originalCaches = globalThis.caches;
    globalThis.caches = undefined;
    const gridData = { gridSize: 0.5, grid: { "228,45": [{ id: "loc-1", latitude: 22.54, longitude: 114.06 }] } };
    const staleEntry = { etag: '"old-etag"', lastUpdated: Date.now() - 31 * 24 * 60 * 60 * 1000, data: gridData };
    globalThis.$httpClient = {
        get: (request, callback) => callback(null, { status: 502, headers: {} }, "bad gateway"),
    };
    try {
        assert.deepEqual(await QWeather.GetLocationsGrid({ locationsGrid: staleEntry }, () => {}), gridData, "stale data is served on upstream failure");
        QWeather.clearLocationsGridCache();
        await assert.rejects(QWeather.GetLocationsGrid(undefined, () => {}), /failed with status 502/);
    } finally {
        delete globalThis.$httpClient;
        globalThis.caches = originalCaches;
    }
});

test("v2 response with empty filtered dataSets still tightens cache headers and clears bodyBytes", async t => {
    globalThis.$argument = { LogLevel: "OFF", Storage: "Argument", DataSets: [] };
    t.mock.method(WeatherKit2, "decode", () => ({}));
    t.mock.method(WeatherKit2, "encode", () => new Uint8Array([9]));
    const input = {
        status: 200,
        headers: {
            "Content-Type": "application/vnd.apple.flatbuffer",
            ETag: '"stale"',
            "Content-Length": "3",
            "Cache-Control": "public, max-age=600",
        },
        bodyBytes: new Uint8Array([1, 2, 3]),
    };
    const output = await ResponseHandler(
        {
            method: "GET",
            headers: { "User-Agent": "WeatherKit_Weather_macOS_Version_27.3" },
            url: "https://weatherkit.apple.com/api/v2/weather/zh-Hans/22.54/114.06?country=CN&dataSets=currentWeather",
        },
        input,
    );
    assert.deepEqual([...output.body], [9]);
    assert.equal(output.bodyBytes, undefined, "rewritten body must clear stale bodyBytes");
    assert.equal(output.headers["Cache-Control"], "no-store");
    assert.equal("ETag" in output.headers, false);
    assert.equal("Content-Length" in output.headers, false);
});

test("mixed-case conditional headers are stripped for CN weather requests", async () => {
    for (const handler of [Request, RequestDev]) {
        const request = {
            headers: { "IF-NONE-MATCH": '"etag-value"', "If-MoDiFiEd-SiNcE": "Wed, 01 Jan 2025 00:00:00 GMT", "User-Agent": "Weather/1.0" },
            method: "GET",
            url: "https://weatherkit.apple.com/api/v3/weather/zh-Hans-CN/22.5431/114.0579?country=CN&dataSets=currentWeather",
        };
        const result = await handler(request);
        assert.equal("IF-NONE-MATCH" in result.$request.headers, false);
        assert.equal("If-MoDiFiEd-SiNcE" in result.$request.headers, false);
        assert.equal(result.$request.headers["User-Agent"], "Weather/1.0");
    }
});

test("L2 entry without X-Cached-At triggers SWR instead of staying fresh", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    const mockCache = createMockCache();
    const cacheKey = "https://cache.internal/caiyun/v2.6/realtime/114.06,22.54?lang=zh_CN";
    mockCache.store.set(cacheKey, {
        text: JSON.stringify(realtimeResponse(10)),
        headers: { "cache-control": "public, max-age=60" },
    });
    let fetchCalls = 0;
    globalThis.fetch = async () => {
        fetchCalls++;
        return new NativeResponse(JSON.stringify(realtimeResponse(20)));
    };
    const waitUntilCalls = [];
    const waitUntil = promise => waitUntilCalls.push(promise);
    globalThis.caches = { default: mockCache };
    try {
        const stale = await new ColorfulClouds({ country: "CN", language: "zh-CN", latitude: "22.54", longitude: "114.06" }, "test-token", waitUntil).CurrentWeather();
        assert.equal(stale.temperature, 10, "entry without age header is served once as soft-expired");
        assert.ok(waitUntilCalls.length >= 1, "missing X-Cached-At must schedule an SWR refresh");
        await Promise.all(waitUntilCalls);
        assert.equal(fetchCalls, 1);
        const refreshed = await new ColorfulClouds({ country: "CN", language: "zh-CN", latitude: "22.54", longitude: "114.06" }, "test-token", waitUntil).CurrentWeather();
        assert.equal(refreshed.temperature, 20, "refreshed entry replaces the undated one");
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("alert page without structure markers is not negative-cached and identifier is trimmed", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    const mockCache = createMockCache();
    globalThis.caches = { default: mockCache };
    let fetchCalls = 0;
    const fetchedUrls = [];
    globalThis.fetch = async input => {
        fetchCalls++;
        fetchedUrls.push(typeof input === "string" ? input : input.url);
        return new NativeResponse("<html><head><title>verify</title></head><body>challenge</body></html>", { headers: { "Content-Type": "text/html; charset=utf-8" } });
    };
    try {
        const first = await QWeather.FetchWeatherAlertPage("  city-101  ", "zh-CN", {});
        assert.equal(first.alerts.length, 0);
        assert.ok(fetchedUrls[0].includes("/severe-weather/city-101.html"), `trimmed identifier builds the source URL, got ${fetchedUrls[0]}`);
        const second = await QWeather.FetchWeatherAlertPage("city-101", "zh-CN", {});
        assert.equal(second.alerts.length, 0);
        assert.equal(fetchCalls, 2, "marker-less empty page must not be negative-cached");
        assert.equal(mockCache.putCalls.length, 0, "marker-less empty page must not write L2");
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});
