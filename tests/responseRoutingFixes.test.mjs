import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { protocolSkip } from "./protocolAvailability.mjs";

globalThis.$environment = { "surge-version": "test" };
globalThis.$persistentStore = { read: () => null, write: () => true };
globalThis.$argument = { LogLevel: "OFF", Storage: "Argument" };

const [{ Response }, { Request }, { Request: RequestDev }, { default: HonoWorkerAdapter }, { default: ColorfulClouds }, { default: QWeather }, { default: WeatherKit2 }, { default: WeatherKit3 }, { default: setENV }, { default: database }, { default: app }] =
    await Promise.all([
        import("../src/process/Response.mjs"),
        import("../src/process/Request.mjs"),
        import("../src/process/Request.dev.mjs"),
        import("../src/class/HonoWorkerAdapter.mjs"),
        import("../src/class/ColorfulClouds.mjs"),
        import("../src/class/QWeather.mjs"),
        import("../src/class/WeatherKit2.mjs"),
        import("../src/class/WeatherKit3.mjs"),
        import("../src/function/setENV.mjs"),
        import("../src/function/database.mjs"),
        import("../src/Hono.js"),
    ]);

const time = 1800000000;
const metadata = { providerName: "Apple", latitude: 22.54, longitude: 114.06, readTime: time, temporarilyUnavailable: false };

function jsonRequest(dataSets, country = "CN", coords = "22.54/114.06", version = "v3") {
    return {
        method: "GET",
        headers: { "User-Agent": "WeatherKit_Weather_macOS_Version_27.3" },
        url: `https://weatherkit.apple.com/api/${version}/weather/zh-Hans/${coords}?country=${country}&dataSets=${dataSets}`,
    };
}
function jsonResponse(body) {
    return { status: 200, headers: { "Content-Type": "application/json; charset=utf-8" }, body: JSON.stringify(body) };
}
function mockContext(method = "GET", acceptEncoding = "") {
    const headers = {};
    return {
        req: { method, header: name => (name.toLowerCase() === "accept-encoding" ? acceptEncoding : "") },
        header: (key, value) => {
            headers[key] = value;
        },
        status(code) {
            this._status = code;
        },
        body(body) {
            return { status: this._status, body, headers };
        },
    };
}

beforeEach(() => {
    globalThis.$argument = {
        LogLevel: "OFF",
        Storage: "Argument",
        DataSets: ["airQuality", "currentWeather", "forecastDaily", "forecastHourly", "forecastNextHour", "weatherAlerts"],
        Weather: { Provider: "ColorfulClouds", Replace: ["CN"] },
    };
    globalThis.$persistentStore = { read: () => null, write: () => true };
    globalThis.$httpClient = { get: () => assert.fail("unexpected real provider request") };
});

// P0-1: 非 CN 304 经 Response + writeResponse 返回 304 且 body null，零 500。
test("P0-1 non-CN 304 passes through Response and writeResponse with null body", async () => {
    const input = {
        status: 304,
        headers: { "Content-Type": "application/vnd.apple.flatbuffer", ETag: '"abc"' },
        body: new Uint8Array(),
        bodyBytes: new Uint8Array(),
    };
    const output = await Response(jsonRequest("currentWeather", "TW", "25.03/121.56"), input);
    assert.equal(output.status, 304);
    assert.equal(output.body, null);
    assert.equal(output.bodyBytes, undefined);
    const written = HonoWorkerAdapter.writeResponse(mockContext("GET", "gzip"), output);
    assert.equal(written.status, 304);
    assert.equal(written.body, null);
});

test("P0-1 non-200 JSON error and empty 304 JSON do not throw or get rewritten", async () => {
    const errorBody = JSON.stringify({ error: "upstream" });
    const errorInput = { status: 503, headers: { "Content-Type": "application/json" }, body: errorBody };
    const errorOutput = await Response(jsonRequest("currentWeather"), errorInput);
    assert.equal(errorOutput, errorInput);
    assert.equal(errorOutput.body, errorBody);

    const notModified = { status: 304, headers: { "Content-Type": "application/json" }, body: "" };
    const output = await Response(jsonRequest("currentWeather", "US", "37.77/-122.42"), notModified);
    assert.equal(output.status, 304);
    assert.equal(output.body, null);
});

test("P0-1 writeResponse nulls body for 101/204/205/304 and HEAD, skipping gzip", () => {
    for (const status of [101, 204, 205, 304]) {
        const written = HonoWorkerAdapter.writeResponse(mockContext("GET", "gzip"), { status, headers: {}, body: new Uint8Array(4096) });
        assert.equal(written.status, status);
        assert.equal(written.body, null, `status ${status} must have null body`);
    }
    const head = HonoWorkerAdapter.writeResponse(mockContext("HEAD", "gzip"), { status: 200, headers: {}, body: "x".repeat(4096) });
    assert.equal(head.status, 200);
    assert.equal(head.body, null, "HEAD must have null body");
});

// P0-5(2): v2 分支注入抛错/temporarilyUnavailable 时保留苹果原版，不整包 500。
test("P0-5 v2 injectors preserve Apple data on provider throw or temporarilyUnavailable", async t => {
    const appleBody = {
        currentWeather: { metadata, temperature: 20 },
        forecastDaily: { metadata, days: [{ forecastStart: time, temperatureMax: 20 }] },
        forecastHourly: { metadata, hours: [{ forecastStart: time, temperature: 20 }] },
        weatherAlerts: { metadata, alerts: [{ id: "alert-1", description: "Apple alert" }] },
    };
    let captured;
    t.mock.method(WeatherKit2, "decode", () => structuredClone(appleBody));
    t.mock.method(WeatherKit2, "encode", (byteBuffer, body) => {
        captured = body;
        return new Uint8Array([7, 7, 7]);
    });
    t.mock.method(ColorfulClouds.prototype, "CurrentWeather", async () => {
        throw new Error("offline");
    });
    const unavailable = { metadata: { providerName: "彩云天气", temporarilyUnavailable: true } };
    t.mock.method(ColorfulClouds.prototype, "Daily", async () => ({ ...unavailable, days: [] }));
    t.mock.method(ColorfulClouds.prototype, "ForecastHourly", async () => ({ ...unavailable, hours: [] }));
    t.mock.method(ColorfulClouds.prototype, "Minutely", async () => ({ ...unavailable, minutes: [], summary: [] }));
    globalThis.$argument.WeatherAlerts = { Provider: "QWeatherWeb" };
    t.mock.method(QWeather.prototype, "WeatherAlertWeb", async () => ({ metadata: { providerName: "和风天气", temporarilyUnavailable: true }, alerts: [] }));

    const input = { status: 200, headers: { "Content-Type": "application/vnd.apple.flatbuffer" }, bodyBytes: new Uint8Array([1, 2, 3]) };
    const output = await Response(jsonRequest("currentWeather,forecastDaily,forecastHourly,forecastNextHour,weatherAlerts", "CN", "22.54/114.06", "v2"), input);
    assert.deepEqual([...output.body], [7, 7, 7]);
    assert.equal(captured.currentWeather.temperature, 20, "throwing provider preserves currentWeather");
    assert.equal(captured.currentWeather.metadata.providerName, "Apple");
    assert.equal(captured.forecastDaily.days[0].temperatureMax, 20, "unavailable provider preserves forecastDaily");
    assert.equal(captured.forecastDaily.metadata.providerName, "Apple");
    assert.equal(captured.forecastHourly.hours[0].temperature, 20, "unavailable provider preserves forecastHourly");
    assert.equal(captured.forecastNextHour, undefined, "unavailable minutely does not fabricate forecastNextHour");
    assert.equal(captured.weatherAlerts.alerts[0].id, "alert-1", "unavailable alerts provider preserves Apple alerts");
    assert.equal(captured.weatherAlerts.metadata.providerName, "Apple");
});

// P0-5(1): qweatherComparison 在 IndexProvider=QWeather（未传 pollutantsToAirQuality）时不抛 TypeError，
// 且 CurrentAirQuality 不再错位收到 locationInfo。
test("P0-5 qweatherComparison without pollutantsToAirQuality computes comparison", async t => {
    globalThis.$argument.AirQuality = { Current: { Pollutants: { Provider: "ColorfulClouds" }, Index: { Provider: "ColorfulCloudsCN" } }, Comparison: { Yesterday: { IndexProvider: "QWeather" } } };
    const pollutants = [{ pollutantType: "PM2_5", amount: 35, units: "MICROGRAMS_PER_CUBIC_METER" }];
    let aqCalls = 0;
    t.mock.method(ColorfulClouds.prototype, "CurrentAirQuality", async () => {
        aqCalls++;
        if (aqCalls === 1) return { metadata: { providerName: "彩云天气", temporarilyUnavailable: false }, pollutants };
        return { metadata: { providerName: "彩云天气", temporarilyUnavailable: false }, index: 50, categoryIndex: 1, scale: "HJ6332012", pollutants };
    });
    t.mock.method(QWeather, "GetLocationsGrid", async () => ({}));
    t.mock.method(QWeather, "GetLocationInfo", () => ({ id: "loc-1" }));
    t.mock.method(QWeather.prototype, "YesterdayAirQuality", async locationInfo => {
        assert.equal(locationInfo.id, "loc-1", "YesterdayAirQuality still receives locationInfo");
        return { metadata: { providerName: "和风天气", temporarilyUnavailable: false }, categoryIndex: 2 };
    });
    let currentArgs;
    t.mock.method(QWeather.prototype, "CurrentAirQuality", async (...args) => {
        currentArgs = args;
        return { metadata: { providerName: "和风天气", temporarilyUnavailable: false }, categoryIndex: 1 };
    });

    const output = JSON.parse((await Response(jsonRequest("airQuality"), jsonResponse({}))).body);
    assert.equal(output.airQuality.index, 50);
    assert.notEqual(output.airQuality.previousDayComparison, "UNKNOWN");
    assert.ok(currentArgs === undefined || typeof currentArgs[0] === "boolean");
});

// P1-6: 苹果无 airQuality、污染物注入成功但指数失败时强制 temporarilyUnavailable。
test("P1-6 pollutant-only airQuality with failed index is marked temporarilyUnavailable", async t => {
    let captured;
    t.mock.method(WeatherKit2, "decode", () => ({}));
    t.mock.method(WeatherKit2, "encode", (byteBuffer, body) => {
        captured = body;
        return new Uint8Array([1]);
    });
    const pollutants = [{ pollutantType: "PM2_5", amount: 35, units: "MICROGRAMS_PER_CUBIC_METER" }];
    let aqCalls = 0;
    // AQI 主源为和风且无彩云回落：污染物成功、指数失败均由和风 mock 模拟
    t.mock.method(QWeather.prototype, "CurrentAirQuality", async () => {
        aqCalls++;
        if (aqCalls === 1) return { metadata: { providerName: "和风天气", temporarilyUnavailable: false }, pollutants };
        return { metadata: { providerName: "和风天气", temporarilyUnavailable: true } };
    });
    t.mock.method(QWeather, "GetLocationsGrid", async () => ({}));
    t.mock.method(QWeather, "GetLocationInfo", () => ({ id: "loc-1" }));
    t.mock.method(QWeather.prototype, "YesterdayAirQuality", async () => ({ metadata: { providerName: "和风天气", temporarilyUnavailable: true } }));
    t.mock.method(ColorfulClouds.prototype, "YesterdayAirQuality", async () => ({ metadata: { providerName: "彩云天气", temporarilyUnavailable: true } }));

    const input = { status: 200, headers: { "Content-Type": "application/vnd.apple.flatbuffer" }, bodyBytes: new Uint8Array([1, 2, 3]) };
    await Response(jsonRequest("airQuality", "CN", "22.54/114.06", "v2"), input);
    assert.equal(captured.airQuality.pollutants.length, 1, "injected pollutants are kept");
    assert.equal(captured.airQuality.metadata.temporarilyUnavailable, true, "missing index must not be marked available");
});

// P1-1: weatherChange/trendComparison 进入 sweep 清理（映射为 weatherChanges/historicalComparisons 根名）。
test("P1-1 weatherChange and trendComparison are swept for attribution cleanup", async t => {
    let rootNames;
    let patch;
    t.mock.method(WeatherKit3, "decodeWithReport", (byteBuffer, names) => {
        rootNames = names;
        return {
            json: {
                weatherChanges: { metadata: { providerName: "Apple", providerLogo: "https://example.com/logo.png", attributionUrl: "https://www.qweather.com/x" } },
                historicalComparisons: { metadata: { providerName: "Apple", providerLogo: "https://example.com/logo2.png" } },
            },
            failures: [],
        };
    });
    t.mock.method(WeatherKit3, "encode", (byteBuffer, data) => {
        patch = data;
        return new Uint8Array([9]);
    });
    const input = { status: 200, headers: { "Content-Type": "application/vnd.apple.flatbuffer" }, bodyBytes: new Uint8Array([1, 2, 3]) };
    const output = await Response(jsonRequest("weatherChange,trendComparison"), input);
    assert.deepEqual(rootNames, ["weatherChanges", "historicalComparisons"]);
    assert.equal(patch.weatherChanges.metadata.providerLogo, undefined);
    assert.equal(patch.weatherChanges.metadata.attributionUrl, "https://developer.apple.com/weatherkit/data-source-attribution/");
    assert.equal(patch.historicalComparisons.metadata.providerLogo, undefined);
    assert.deepEqual([...output.body], [9]);
    assert.equal(output.headers["Cache-Control"], "private, max-age=120");
});

// restOfDayForecast 保持苹果原样（裁决：不注入全天统计）；苹果 hours 为空时直接用第三方 hours。
test("restOfDayForecast keeps Apple values and empty hours use provider hours", async t => {
    t.mock.method(ColorfulClouds.prototype, "Daily", async () => ({
        metadata: { providerName: "彩云天气", temporarilyUnavailable: false },
        days: [{ forecastStart: time, conditionCode: "RAIN", temperatureMax: 30, temperatureMin: 22, precipitationChance: 80 }],
    }));
    t.mock.method(ColorfulClouds.prototype, "ForecastHourly", async () => ({
        metadata: { providerName: "彩云天气", temporarilyUnavailable: false },
        hours: [{ forecastStart: time, temperature: 29 }],
    }));
    const apple = {
        forecastDaily: {
            metadata,
            days: [
                {
                    forecastStart: time,
                    conditionCode: "CLEAR",
                    temperatureMax: 20,
                    restOfDayForecast: { forecastStart: time + 3600, forecastEnd: time + 86400, conditionCode: "CLEAR", temperatureMax: 20, precipitationChance: 0, cloudCover: 0.1 },
                },
            ],
        },
        forecastHourly: { metadata, hours: [] },
    };
    const body = JSON.parse((await Response(jsonRequest("forecastDaily,forecastHourly"), jsonResponse(apple))).body);
    const rest = body.forecastDaily.days[0].restOfDayForecast;
    assert.equal(rest.conditionCode, "CLEAR");
    assert.equal(rest.temperatureMax, 20);
    assert.equal(rest.precipitationChance, 0);
    assert.equal(rest.forecastStart, time + 3600, "Apple rest-of-day window is preserved");
    assert.equal(rest.forecastEnd, time + 86400);
    assert.equal(rest.cloudCover, 0.1, "fields the provider lacks keep Apple values");
    assert.equal(body.forecastHourly.hours.length, 1, "empty Apple hours fall back to provider hours");
    assert.equal(body.forecastHourly.hours[0].temperature, 29);
});

test("P1-3 empty Apple days fall back to provider days", async t => {
    t.mock.method(ColorfulClouds.prototype, "Daily", async () => ({
        metadata: { providerName: "彩云天气", temporarilyUnavailable: false },
        days: [{ forecastStart: time, conditionCode: "RAIN", temperatureMax: 30 }],
    }));
    const apple = { forecastDaily: { metadata, days: [] } };
    const body = JSON.parse((await Response(jsonRequest("forecastDaily"), jsonResponse(apple))).body);
    assert.equal(body.forecastDaily.days.length, 1);
    assert.equal(body.forecastDaily.days[0].temperatureMax, 30);
});

// P1-2 预热过滤的 need* 分流接线（Settings.DataSets/Replace 过滤在本地 getStorage 桩下
// 无法经 URL 字符串 $argument 注入，见汇报说明；此处验证默认设置下按数据集分流）。
test("P1-2 prewarm only fetches products the request actually injects", async t => {
    const prefetchWeather = t.mock.method(ColorfulClouds.prototype, "prefetchWeather", () => {});
    const prefetchRealTime = t.mock.method(ColorfulClouds.prototype, "prefetchRealTime", () => {});
    const prefetchMinutely = t.mock.method(ColorfulClouds.prototype, "prefetchMinutely", () => {});
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.caches = undefined;
    globalThis.$httpClient = undefined;
    globalThis.fetch = async () => new globalThis.Response(JSON.stringify({}), { headers: { "Content-Type": "application/json" } });
    try {
        let res = await app.request("https://weatherkit.test/api/v3/weather/zh-Hans/22.54/114.06?country=CN&dataSets=weatherAlerts", { headers: { "User-Agent": "Weather/1.0" } });
        assert.equal(res.status, 200);
        assert.equal(prefetchWeather.mock.callCount(), 0, "weatherAlerts-only must not prefetch weather");
        assert.equal(prefetchRealTime.mock.callCount(), 0, "weatherAlerts-only must not prefetch realtime");
        assert.equal(prefetchMinutely.mock.callCount(), 0, "weatherAlerts-only must not prefetch minutely");

        res = await app.request("https://weatherkit.test/api/v3/weather/zh-Hans/22.54/114.06?country=CN&dataSets=forecastDaily", { headers: { "User-Agent": "Weather/1.0" } });
        assert.equal(res.status, 200);
        assert.equal(prefetchWeather.mock.callCount(), 1);
        const options = prefetchWeather.mock.calls[0].arguments[0];
        assert.equal(options.needDaily, true);
        assert.equal(options.needHourly, false);
        assert.equal(options.needRealtime, false, "forecastDaily-only must not prefetch realtime");
        assert.equal(options.needMinutely, false, "forecastDaily-only must not prefetch minutely");
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

// P1-5: macOS gcc 兜底不得把已剥离的无效 country=CN 写回；正常 CN 坐标仍可补 country。
test("P1-5 macOS gcc fallback does not rewrite stripped invalid CN", async () => {
    globalThis.$argument = { LogLevel: "OFF" };
    globalThis.$persistentStore = {
        read: key => (key === "@iRingo.Location.Caches" ? JSON.stringify({ pep: { gcc: "CN" } }) : key === "iRingo" ? JSON.stringify({ Location: { Caches: { pep: { gcc: "CN" } } } }) : null),
        write: () => true,
    };
    const macHeaders = { "User-Agent": "WeatherKit_Weather_macOS_Version_27.3" };
    for (const requestFn of [Request, RequestDev]) {
        const ocean = await requestFn({
            method: "GET",
            headers: { ...macHeaders },
            url: "https://weatherkit.apple.com/api/v3/weather/zh-Hans/0/0?country=CN&dataSets=currentWeather",
        });
        assert.equal(new URL(ocean.$request.url).searchParams.get("country"), null, "stripped invalid CN must stay stripped");
        assert.equal(ocean.$request._wkContext.country, undefined);
    }
    const mainland = await Request({
        method: "GET",
        headers: { ...macHeaders },
        url: "https://weatherkit.apple.com/api/v3/weather/zh-Hans/22.54/114.06?dataSets=currentWeather",
    });
    assert.equal(new URL(mainland.$request.url).searchParams.get("country"), "CN", "valid CN coordinates still get gcc country");
});

// P1-4: 记忆化深拷贝隔离嵌套对象；持久化 Settings 键存在时禁用记忆化。
test("P1-4 setENV memoized copies isolate nested Settings and Configs", () => {
    globalThis.$argument = undefined;
    globalThis.$persistentStore = { read: () => null, write: () => true };
    const first = setENV("iRingo", "WeatherKit", database);
    first.Settings.Weather.Provider = "Mutated";
    first.Settings.DataSets.push("mutatedDataSet");
    assert.throws(() => { first.Configs.DataSets.airQuality = "mutated"; }, TypeError);
    if (first.Configs.Locale instanceof Map) assert.throws(() => first.Configs.Locale.set("mutated", true), TypeError);
    const second = setENV("iRingo", "WeatherKit", database);
    assert.equal(second.Settings.Weather.Provider, "ColorfulClouds", "nested Settings mutation must not corrupt the memo");
    assert.equal(second.Settings.DataSets.includes("mutatedDataSet"), false);
    assert.equal(second.Configs.DataSets.airQuality, "airQuality", "nested Configs mutation must not corrupt the memo");
    if (second.Configs.Locale instanceof Map) assert.equal(second.Configs.Locale.has("mutated"), false, "Map entries must be cloned");
    assert.notEqual(first.Settings.Weather, second.Settings.Weather);
});

test("P1-4 setENV skips memoization when persistent Settings key exists", () => {
    globalThis.$argument = undefined;
    globalThis.$persistentStore = { read: () => null, write: () => true };
    let reads = 0;
    const counted = new Proxy(database, {
        get(target, prop, receiver) {
            reads++;
            return Reflect.get(target, prop, receiver);
        },
        ownKeys(target) {
            reads++;
            return Reflect.ownKeys(target);
        },
        getOwnPropertyDescriptor(target, prop) {
            reads++;
            return Reflect.getOwnPropertyDescriptor(target, prop);
        },
    });
    setENV("iRingo", "WeatherKit", counted);
    const memoizedReads = reads;
    setENV("iRingo", "WeatherKit", counted);
    assert.equal(reads, memoizedReads, "default environment must hit the memo fast path");
    globalThis.$persistentStore = {
        read: key => (key === "iRingo" ? JSON.stringify({ WeatherKit: { Settings: { LogLevel: "DEBUG" } } }) : key === "@iRingo.WeatherKit.Settings" ? JSON.stringify({ LogLevel: "DEBUG" }) : null),
        write: () => true,
    };
    setENV("iRingo", "WeatherKit", counted);
    assert.ok(reads > memoizedReads, "persistent Settings override must bypass memoization");
});
