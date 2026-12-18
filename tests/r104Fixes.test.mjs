import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";

globalThis.$environment = { "surge-version": "test" };
globalThis.$persistentStore = { read: () => null, write: () => true };
globalThis.$argument = { LogLevel: "OFF", Storage: "Argument" };

const [
    { default: HonoWorkerAdapter },
    { default: ColorfulClouds },
    { default: QWeather },
    { default: ForecastNextHour },
    { default: AirQuality },
    { Response },
    { Request },
    { checkAccess },
] = await Promise.all([
    import("../src/class/HonoWorkerAdapter.mjs"),
    import("../src/class/ColorfulClouds.mjs"),
    import("../src/class/QWeather.mjs"),
    import("../src/class/ForecastNextHour.mjs"),
    import("../src/class/AirQuality.mjs"),
    import("../src/process/Response.mjs"),
    import("../src/process/Request.mjs"),
    import("../src/runtime/authMiddleware.mjs"),
]);

const metadata = { providerName: "Apple", latitude: 22.54, longitude: 114.06, readTime: 1800000000, temporarilyUnavailable: false };

beforeEach(() => {
    ColorfulClouds.clearL1Cache();
    QWeather.clearAlertPageL1Cache();
    QWeather.clearLocationsGridCache();
    QWeather.clearHistoricalAirCache();
    delete globalThis.$httpClient;
    globalThis.$argument = {
        LogLevel: "OFF",
        Storage: "Argument",
        DataSets: ["currentWeather"],
        Weather: { Provider: "ColorfulClouds", Replace: ["CN"] },
    };
});

test("routeRewrite maps custom-domain /api paths to Apple and rejects non-allowlisted hosts", () => {
    const api = HonoWorkerAdapter.routeRewrite(new URL("https://my-wk.pages.dev/api/v3/weather/zh-CN/22.54/114.06"), "api/v3/weather/zh-CN/22.54/114.06");
    assert.equal(api.hostname, "weatherkit.apple.com");
    assert.equal(api.pathname, "/api/v3/weather/zh-CN/22.54/114.06");
    const custom = HonoWorkerAdapter.routeRewrite(new URL("https://weather.example.com/api/v2/weather/zh-CN/22.54/114.06"), "api/v2/weather/zh-CN/22.54/114.06");
    assert.equal(custom.hostname, "weatherkit.apple.com");
    assert.throws(
        () => HonoWorkerAdapter.routeRewrite(new URL("https://my-wk.pages.dev/evil.com/steal"), "evil.com/steal"),
        error => error.status === 403,
        "non-allowlisted upstream host must be rejected, not self-looped",
    );
    const prefixed = HonoWorkerAdapter.routeRewrite(new URL("https://my-wk.pages.dev/weatherkit.apple.com/api/v1/weatherAlerts"), "weatherkit.apple.com/api/v1/weatherAlerts");
    assert.equal(prefixed.toString(), "https://weatherkit.apple.com/api/v1/weatherAlerts");
});

test("writeResponse prefers valid bodyBytes and honors gzip q=0", async () => {
    const headers = {};
    const c = {
        req: { method: "GET", header: () => "gzip;q=0" },
        header: (key, value) => { headers[key] = value; },
        status: () => {},
        body: body => body,
    };
    const bytes = new TextEncoder().encode("x".repeat(3000));
    const output = HonoWorkerAdapter.writeResponse(c, { status: 200, headers: { "Content-Type": "application/octet-stream", "X-Null": null }, body: "", bodyBytes: bytes });
    assert.equal(output, bytes, "empty body string must not shadow valid bodyBytes");
    assert.equal(headers["X-Null"], undefined);
});

test("v3 JSON injection works when only statusCode is provided", async t => {
    t.mock.method(ColorfulClouds.prototype, "CurrentWeather", async () => ({ metadata: { providerName: "彩云天气" }, temperature: 27, conditionCode: "CLEAR" }));
    const output = await Response(
        { url: "https://weatherkit.apple.com/api/v3/weather/zh-Hans/22.54/114.06?country=CN&dataSets=currentWeather", headers: {} },
        { statusCode: 200, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ currentWeather: { metadata, temperature: 20, conditionCode: "RAIN" } }) },
    );
    assert.equal(JSON.parse(output.body).currentWeather.temperature, 27);
});

test("HistoricalAir requests the Beijing yesterday date in the early Beijing morning", async () => {
    const originalFetch = globalThis.fetch;
    const originalNow = Date.now;
    let requestedUrl = "";
    // UTC 2026-01-02 18:00 = 北京时间 2026-01-03 02:00，昨日为 2026-01-02。
    Date.now = () => Date.UTC(2026, 0, 2, 18, 0, 0);
    globalThis.fetch = async input => {
        requestedUrl = typeof input === "string" ? input : (input?.url ?? "");
        return new globalThis.Response(JSON.stringify({
            code: "200",
            airHourly: [{ pubTime: "2026-01-02T02:00+08:00", level: "1", aqi: "10", primary: "pm2p5", pm2p5: "5" }],
        }), { headers: { "Content-Type": "application/json" } });
    };
    try {
        const qweather = new QWeather({ country: "CN", language: "zh-CN", latitude: 22.54, longitude: 114.06, version: "v2" }, "test-token");
        const result = await qweather.YesterdayAirQuality({ id: "101280601", iso: "CN" });
        assert.match(requestedUrl, /date=20260102/);
        assert.equal(result.index, 10);
    } finally {
        globalThis.fetch = originalFetch;
        Date.now = originalNow;
    }
});

test("L1 fresh realtime is not blocked by a slow /weather prefetch", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.caches = undefined;
    const realtime = {
        status: "ok",
        server_time: 1795415760,
        location: [114.06, 22.54],
        result: {
            realtime: { status: "ok", cloudrate: 0.5, skycon: "CLEAR_DAY", humidity: 0.8, pressure: 100000, temperature: 20, apparent_temperature: 19, visibility: 10, wind: { direction: 90, speed: 3 }, precipitation: { local: { intensity: 0 } } },
            alert: { status: "ok", content: [] },
        },
    };
    let weatherDelayed = false;
    globalThis.fetch = async input => {
        const url = typeof input === "string" ? input : (input?.url ?? "");
        if (url.includes("/weather?")) {
            weatherDelayed = true;
            await new Promise(resolve => setTimeout(resolve, 400));
            return new globalThis.Response(JSON.stringify({ status: "failed" }));
        }
        return new globalThis.Response(JSON.stringify(realtime));
    };
    try {
        const params = { country: "CN", language: "zh-CN", latitude: "22.54", longitude: "114.06" };
        assert.equal((await new ColorfulClouds(params, "test-token").CurrentWeather()).temperature, 20);
        const second = new ColorfulClouds(params, "test-token");
        const prefetch = second.prefetchWeather({ needHourly: true, needDaily: true, needRealtime: true });
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(weatherDelayed, true, "slow /weather must be in flight");
        const started = Date.now();
        const current = await second.CurrentWeather();
        assert.equal(current.temperature, 20);
        assert.ok(Date.now() - started < 300, "L1 hit must return before the slow /weather settles");
        await prefetch;
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("Condition merges adjacent multi-phase precipitation segments", () => {
    const base = 1800000000;
    const summaries = [
        { clear: false, maxCondition: "RAIN", startTime: base, endTime: base + 600, precipitationIntensity: 1 },
        { clear: false, maxCondition: "SLEET", startTime: base + 600, endTime: base + 1200, precipitationIntensity: 2 },
        { clear: false, maxCondition: "SNOW", startTime: base + 1200, endTime: 0, precipitationIntensity: 1 },
    ];
    const conditions = ForecastNextHour.Condition(summaries);
    assert.equal(conditions.length, 1);
    assert.equal(conditions[0].forecastToken, "CONSTANT");
    assert.equal(conditions[0].beginCondition, "SLEET");
});

test("inject budget does not collapse on _startedAt=0 and preserves on expiry", async t => {
    const makeRequest = startedAt => ({
        url: "https://weatherkit.apple.com/api/v3/weather/zh-Hans/22.54/114.06?country=CN&dataSets=currentWeather",
        headers: {},
        _startedAt: startedAt,
    });
    const makeResponse = () => ({
        status: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ currentWeather: { metadata, temperature: 20, conditionCode: "RAIN" } }),
    });
    t.mock.method(ColorfulClouds.prototype, "CurrentWeather", async () => {
        await new Promise(resolve => setTimeout(resolve, 1600));
        return { metadata: { providerName: "彩云天气" }, temperature: 27, conditionCode: "CLEAR" };
    });
    const fresh = await Response(makeRequest(0), makeResponse());
    assert.equal(JSON.parse(fresh.body).currentWeather.temperature, 27, "_startedAt=0 must not shrink the budget to the minimum window");
    const expired = await Response(makeRequest(Date.now() - 10000), makeResponse());
    assert.equal(JSON.parse(expired.body).currentWeather.temperature, 20, "expired budget preserves Apple data");
});

test("ExtractWeatherAlertPage prefers className color and parses Chinese issue dates", () => {
    const html = `<div class="c-city-warning-events warning--blue">
        <h3>某市气象台解除红色暴雨预警信号变更为蓝色</h3>
        <p>发布日期：2026年8月13日20时45分</p>
        <p class="warning-events__txt">暴雨蓝色预警生效中</p>
        <div class="warning-explain"><h4>标准</h4><p>蓝色标准文本</p></div>
        <div class="c-city-warning-around extra"><h3>周边城市红色预警</h3></div>
    </div>`;
    const extracted = QWeather.ExtractWeatherAlertPage(html);
    assert.equal(extracted.alerts.length, 1);
    assert.equal(extracted.alerts[0].severity, "minor");
    assert.equal(extracted.alerts[0].issuedTime, "2026-08-13T12:45:00.000Z");
    assert.equal(extracted.alerts[0].standard, "蓝色标准文本");
});

test("GetLocationsGrid singleflights concurrent cold loads and falls back to stale data on fetch failure", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.caches = undefined;
    const gridData = { gridSize: 0.1, grid: { "1,1": [] } };
    let calls = 0;
    globalThis.fetch = async () => {
        calls++;
        await new Promise(resolve => setTimeout(resolve, 30));
        return new globalThis.Response(JSON.stringify(gridData), { headers: { "Content-Type": "application/json", ETag: "v1" } });
    };
    try {
        const [first, second] = await Promise.all([QWeather.GetLocationsGrid(undefined, () => {}), QWeather.GetLocationsGrid(undefined, () => {})]);
        assert.deepEqual(first, gridData);
        assert.deepEqual(second, gridData);
        assert.equal(calls, 1);
        QWeather.clearLocationsGridCache();
        globalThis.fetch = async () => { throw new Error("network down"); };
        const stale = { lastUpdated: Date.now() - 31 * 24 * 3600 * 1000, data: gridData };
        assert.deepEqual(await QWeather.GetLocationsGrid({ locationsGrid: stale }, () => {}), gridData);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
        QWeather.clearLocationsGridCache();
    }
});

test("FetchWeatherAlertPage shares cache across zh language variants", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.caches = undefined;
    let calls = 0;
    globalThis.fetch = async () => {
        calls++;
        return new globalThis.Response(`<h1 class="c-submenu__location">某市</h1>`, { headers: { "Content-Type": "text/html; charset=utf-8" } });
    };
    try {
        await QWeather.FetchWeatherAlertPage("city-101", "zh-CN", {});
        await QWeather.FetchWeatherAlertPage("city-101", "zh-Hans-CN", {});
        assert.equal(calls, 1);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("PrimaryPollutant ignores -1 sentinels and ConvertUnits does not mutate skipped pollutants", () => {
    const categories = AirQuality.Config.Scales.HJ6332012.categories;
    const primary = AirQuality.PrimaryPollutant([
        { pollutantType: "CO", index: -1 },
        { pollutantType: "PM2_5", index: 80 },
    ], categories);
    assert.equal(primary.pollutantType, "PM2_5");
    const original = { pollutantType: "UNKNOWN", amount: 1, units: "MICROGRAMS_PER_CUBIC_METER" };
    const converted = AirQuality.ConvertUnits([original], {}, {});
    assert.notEqual(converted[0], original);
    assert.deepEqual(AirQuality.ConvertUnits(undefined, {}, {}), []);
});

test("Request leaves non-local scale conditional headers and version suffix untouched", async () => {
    const { $request, $response } = await Request({
        headers: { "If-None-Match": "\"abc\"" },
        method: "GET",
        url: "https://weatherkit.apple.com/api/v1/airQualityScale/zh-Hans-CN/CA.AQHI.2414",
    });
    assert.equal($response, undefined);
    assert.equal($request.headers["If-None-Match"], "\"abc\"");
    assert.equal(new URL($request.url).pathname, "/api/v1/airQualityScale/zh-Hans-CN/CA.AQHI.2414");
});

test("checkAccess accepts both alerts-page prefixes and hashed secret comparison", async () => {
    const makeContext = (path, headers = {}) => ({
        url: new URL(`https://example.com${path}`),
        method: "GET",
        headers: new Headers(headers),
        env: { PROXY_AUTH_SECRET: "secret-value" },
    });
    const onRequest = async ctx => (await checkAccess(ctx)) ?? new globalThis.Response("ok");
    const webviewHeaders = { "user-agent": "Mozilla/5.0 AppleWebKit/605", origin: "https://weatherkit.apple.com", "x-proxy-auth": "secret-value" };
    assert.equal((await onRequest(makeContext("/weatherkit.apple.com/api/v1/weatherAlerts", webviewHeaders))).status, 200);
    assert.equal((await onRequest(makeContext("/api/v1/weatherAlerts", { ...webviewHeaders, "x-proxy-auth": "wrong" }))).status, 403);
});

test("CurrentWeather null temperature does not turn rain into snow", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.caches = undefined;
    globalThis.fetch = async () => new globalThis.Response(JSON.stringify({
        status: "ok",
        server_time: 1795415760,
        location: [114.06, 22.54],
        result: {
            realtime: { status: "ok", cloudrate: null, skycon: "CLEAR_DAY", humidity: 0.8, pressure: 100000, temperature: null, apparent_temperature: null, visibility: 10, wind: { direction: 90, speed: 3 }, precipitation: { local: { intensity: 0.5 } } },
            alert: { status: "ok", content: [] },
        },
    }));
    try {
        const current = await new ColorfulClouds({ country: "CN", language: "zh-CN", latitude: "22.54", longitude: "114.06" }, "test-token").CurrentWeather();
        assert.equal(current.conditionCode, "DRIZZLE");
        assert.equal(current.cloudCover, undefined);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("prefetchYesterdayAirQuality dedupes within an instance and target hour", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.caches = undefined;
    let calls = 0;
    globalThis.fetch = async () => {
        calls++;
        return new globalThis.Response(JSON.stringify({
            status: "ok",
            server_time: 1795415760,
            location: [114.06, 22.54],
            result: { hourly: { status: "ok", skycon: [], air_quality: { aqi: [] } } },
        }));
    };
    try {
        const cc = new ColorfulClouds({ country: "CN", language: "zh-CN", latitude: "22.54", longitude: "114.06" }, "test-token");
        await Promise.all([cc.prefetchYesterdayAirQuality(), cc.prefetchYesterdayAirQuality()]);
        await cc.prefetchYesterdayAirQuality();
        assert.equal(calls, 1);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});
