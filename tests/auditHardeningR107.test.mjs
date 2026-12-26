import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { protocolSkip } from "./protocolAvailability.mjs";

globalThis.$environment = { "surge-version": "test" };
globalThis.$persistentStore = { read: () => null, write: () => true };
globalThis.$argument = { LogLevel: "OFF" };

const [{ default: ColorfulClouds }, { default: QWeather }, { default: WeatherAlerts }, { default: AirQuality }, { default: ForecastNextHour }, { syncCurrentConditionWithNextHour }, { default: setENV }, { default: database }, { default: app }, { checkAccess }] =
    await Promise.all([
        import("../src/class/ColorfulClouds.mjs"),
        import("../src/class/QWeather.mjs"),
        import("../src/class/WeatherAlerts.mjs"),
        import("../src/class/AirQuality.mjs"),
        import("../src/class/ForecastNextHour.mjs"),
        import("../src/process/Response.mjs"),
        import("../src/function/setENV.mjs"),
        import("../src/function/database.mjs"),
        import("../src/Hono.js"),
        import("../src/runtime/authMiddleware.mjs"),
    ]);

beforeEach(() => {
    ColorfulClouds.clearL1Cache();
    QWeather.clearAlertPageL1Cache();
    QWeather.clearHistoricalAirCache();
    globalThis.caches = undefined;
    globalThis.$argument = { LogLevel: "OFF" };
    globalThis.$persistentStore = { read: () => null, write: () => true };
});

test("withOutputVersion preserves mapped language and shares the prefetch circuit breaker", async () => {
    const originalFetch = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async input => {
        const url = typeof input === "string" ? input : input.url;
        calls.push(url);
        return new Response(JSON.stringify({ status: "failed" }), { headers: { "Content-Type": "application/json" } });
    };
    try {
        for (const [language, expected] of [["en-US", "en_US"], ["zh-Hant", "zh_TW"], ["en-GB", "en_GB"]]) {
            const cc = new ColorfulClouds({ country: "CN", language, latitude: "22.54", longitude: "114.06", version: "v3" }, "test-token");
            assert.equal(cc.language, expected);
            assert.equal(cc.withOutputVersion("v2").language, expected);
        }
        const cc = new ColorfulClouds({ country: "CN", language: "en-US", latitude: "22.54", longitude: "114.06", version: "v3" }, "test-token");
        const view = cc.withOutputVersion("v2");
        await cc.prefetchWeather({ needHourly: true, needDaily: true });
        const callsAfterPrefetch = calls.length;
        assert.equal(await view.Daily(11, 1795415760), undefined);
        assert.equal(calls.length, callsAfterPrefetch, "view must observe the shared circuit breaker and not refetch");
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("missing pollutant sentinel -1 is unavailable and HJ category covers over-range AQI", () => {
    const result = AirQuality.Pollutants2AQI(
        { metadata: { providerName: "test" }, pollutants: [{ pollutantType: "PM2_5", amount: -1, units: "MICROGRAMS_PER_CUBIC_METER" }] },
        {},
        { algorithm: "WAQI_InstantCast_CN" },
    );
    assert.equal(result.index, -1);
    assert.equal(result.categoryIndex, -1);
    assert.equal(result.metadata.temporarilyUnavailable, true);
    assert.equal(AirQuality.CategoryIndex(520, AirQuality.Config.Scales.HJ6332012.categories), 6);
    assert.equal(AirQuality.CategoryIndex(520, AirQuality.Config.Scales.HJ6332025_DRAFT.categories), 6);
});

test("mergeAlerts accepts millisecond and numeric-string expire times, rejects 9999 placeholders", () => {
    const base = { description: "暴雨预警", severity: "MODERATE", expireTime: "9999-12-31T23:59:59Z" };
    const ms = Date.UTC(2026, 11, 20, 0, 0, 0);
    const merged = WeatherAlerts.mergeAlerts([{ ...base }], [{ description: "暴雨预警", severity: "moderate", expireTime: ms }]);
    assert.equal(merged[0].expireTime, Math.trunc(ms / 1000));
    const mergedString = WeatherAlerts.mergeAlerts([{ ...base }], [{ description: "暴雨预警", severity: "moderate", expireTime: String(ms) }]);
    assert.equal(mergedString[0].expireTime, Math.trunc(ms / 1000));
    const placeholder = WeatherAlerts.mergeAlerts([{ ...base }], [{ description: "暴雨预警", severity: "moderate", expireTime: 253370764800000 }]);
    assert.equal(placeholder[0].expireTime, "9999-12-31T23:59:59Z");
});

test("sync falls back to next-hour readTime and does not flip before forecast start", () => {
    const readTime = Math.floor(Date.now() / 1000);
    const cw = { conditionCode: "CLOUDY", metadata: { providerName: "彩云天气", readTime: 0 } };
    const nh = {
        metadata: { readTime },
        forecastStart: readTime - 60,
        forecastEnd: readTime + 3600,
        minutes: [{ startTime: readTime - 60, precipitationIntensity: 0.5, perceivedPrecipitationIntensity: 0.5, condition: "RAIN" }],
        summary: [{ clear: false, condition: ["RAIN"], maxCondition: "RAIN", startTime: readTime - 60, endTime: readTime + 3600 }],
    };
    assert.equal(syncCurrentConditionWithNextHour(cw, nh), true);
    assert.equal(cw.conditionCode, "RAIN");

    const early = { conditionCode: "CLOUDY", metadata: { providerName: "彩云天气", readTime } };
    const future = { ...nh, forecastStart: readTime + 600, minutes: [{ startTime: readTime + 600, precipitationIntensity: 0.5, perceivedPrecipitationIntensity: 0.5, condition: "RAIN" }], summary: [] };
    syncCurrentConditionWithNextHour(early, future);
    assert.equal(early.conditionCode, "CLOUDY");
});

test("SmoothMinutes and WeatherCondition tolerate nullish input", () => {
    const minutes = [null, { clear: false, perceivedPrecipitationIntensity: 0.5 }, undefined];
    assert.equal(ForecastNextHour.SmoothMinutes(minutes), minutes);
    assert.equal(ForecastNextHour.WeatherCondition(undefined), "CLEAR");
});

test("QWeather Hourly filters invalid forecastStart and clamps percentages", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
        new Response(
            JSON.stringify({
                code: "200",
                updateTime: "2026-12-16T10:00+08:00",
                hourly: [
                    { fxTime: "invalid", cloud: "150", humidity: "-5", pop: "120", wind360: "720", text: "晴" },
                    { fxTime: "2026-12-16T11:00+08:00", cloud: "150", humidity: "-5", pop: "120", wind360: "720", text: "晴" },
                ],
            }),
            { headers: { "Content-Type": "application/json" } },
        );
    try {
        const provider = new QWeather({ country: "CN", language: "zh-CN", latitude: 22.54, longitude: 114.06, version: "v2" }, "test-token");
        const result = await provider.Hourly(2);
        assert.equal(result.hours.length, 1);
        assert.equal(result.hours[0].cloudCover, 100);
        assert.equal(result.hours[0].humidity, 0);
        assert.equal(result.hours[0].precipitationChance, 100);
        assert.equal(result.hours[0].windDirection, 360);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("QWeather YesterdayAirQuality requires the yesterday date, not only the hour", async () => {
    const originalFetch = globalThis.fetch;
    const pad = n => String(n).padStart(2, "0");
    const cnHour = new Date(Date.now() + 8 * 3600 * 1000).getUTCHours();
    const ymdOf = offsetDays => {
        const d = new Date(Date.now() + 8 * 3600 * 1000 + offsetDays * 24 * 3600 * 1000);
        return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
    };
    const body = {
        code: "200",
        fxLink: "https://www.qweather.com/",
        airHourly: [
            { pubTime: `${ymdOf(0)}T${pad(cnHour)}:00+08:00`, aqi: "99", level: "3", primary: "pm25", pm25: "80" },
            { pubTime: `${ymdOf(-1)}T${pad(cnHour)}:00+08:00`, aqi: "42", level: "2", primary: "pm25", pm25: "30" },
        ],
    };
    globalThis.fetch = async () => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
    try {
        const provider = new QWeather({ country: "CN", language: "zh-CN", latitude: 22.54, longitude: 114.06, version: "v2" }, "test-token");
        const result = await provider.YesterdayAirQuality({ id: "101280601", iso: "CN" });
        assert.equal(result.index, 42);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("setENV array platforms detect a single-platform persistent override", () => {
    let reads = 0;
    const counted = new Proxy(database, {
        get(target, prop, receiver) { reads++; return Reflect.get(target, prop, receiver); },
        ownKeys(target) { reads++; return Reflect.ownKeys(target); },
        getOwnPropertyDescriptor(target, prop) { reads++; return Reflect.getOwnPropertyDescriptor(target, prop); },
    });
    globalThis.$argument = {};
    globalThis.$persistentStore = {
        read: key => (key === "iRingo" ? JSON.stringify({ WeatherKit: { Settings: { LogLevel: "DEBUG" } } }) : key === "@iRingo.WeatherKit.Settings" ? JSON.stringify({ LogLevel: "DEBUG" }) : null),
        write: () => true,
    };
    setENV("iRingo", ["WeatherKit", "Default"], counted);
    const afterFirst = reads;
    setENV("iRingo", ["WeatherKit", "Default"], counted);
    assert.ok(reads > afterFirst, "persistent override must bypass memoization for array platforms");
});

test("setENV memoized copies are deeply isolated", () => {
    globalThis.$argument = {};
    const first = setENV("iRingo", "WeatherKit", database);
    first.Settings.Weather.Provider = "Mutated";
    first.Settings.DataSets.push("mutated");
    assert.throws(() => { first.Configs.DataSets.airQuality = "mutated"; }, TypeError, "Configs frozen by reference");
    const second = setENV("iRingo", "WeatherKit", database);
    assert.notEqual(second.Settings.Weather.Provider, "Mutated");
    assert.equal(second.Settings.DataSets.includes("mutated"), false);
    assert.notEqual(second.Configs.DataSets.airQuality, "mutated");
});

test("checkAccess runs full validation on every request", async () => {
    const headers = new Headers({ "user-agent": "Weather/1.0" });
    assert.equal(await checkAccess({ url: new URL("https://example.com/api/v3/weather/zh-CN/22.54/114.06"), method: "GET", headers, env: {} }), null);
    assert.equal((await checkAccess({ url: new URL("https://example.com/admin"), method: "GET", headers, env: {} })).status, 403);
});

test("upstream abort maps to 504 without leaking the cause", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
        const error = new Error("secret upstream detail");
        error.name = "AbortError";
        throw error;
    };
    try {
        const res = await app.request("https://weatherkit.test/api/v3/weather/zh-Hans/22.54/114.06?country=CN&dataSets=currentWeather", {
            headers: { "User-Agent": "Weather/1.0" },
        });
        assert.equal(res.status, 504);
        assert.equal((await res.text()).includes("secret"), false);
    } finally {
        globalThis.fetch = originalFetch;
    }
});
