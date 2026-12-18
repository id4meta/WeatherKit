import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import ColorfulClouds from "../src/class/ColorfulClouds.mjs";
import ForecastNextHour from "../src/class/ForecastNextHour.mjs";
import Weather from "../src/class/Weather.mjs";

const BASE_TIME = 1_700_000_000;

beforeEach(() => ColorfulClouds.clearL1Cache());

async function withFetch(body, run, init) {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => (typeof body === "string" ? new Response(body, init) : new Response(JSON.stringify(body), init));
    try {
        return await run();
    } finally {
        globalThis.fetch = originalFetch;
    }
}

function makeColorfulClouds() {
    return new ColorfulClouds({ country: "CN", language: "zh-CN", latitude: "22.54", longitude: "114.06" }, "test-token");
}

// ---------- P0-2 Weather.mergeForecast ----------

test("mergeForecast undefined 字段不覆盖苹果原版值（mutate 默认）", () => {
    const apple = [{ forecastStart: BASE_TIME, temperatureMax: 30, humidityMax: 80, daytimeForecast: { temperatureMax: 31, cloudCover: 40 } }];
    const provider = [{ forecastStart: BASE_TIME, temperatureMax: undefined, humidityMax: 75, daytimeForecast: { temperatureMax: undefined, cloudCover: 55 } }];
    const result = Weather.mergeForecast(apple, provider);
    assert.equal(result, apple);
    assert.equal(apple[0].temperatureMax, 30);
    assert.equal(apple[0].humidityMax, 75);
    assert.equal(apple[0].daytimeForecast.temperatureMax, 31);
    assert.equal(apple[0].daytimeForecast.cloudCover, 55);
});

test("mergeForecast undefined 字段不覆盖苹果原版值（mutate: false 且不改 to）", () => {
    const apple = [{ forecastStart: BASE_TIME, temperatureMax: 30, overnightForecast: { temperatureMin: 20 } }];
    const provider = [{ forecastStart: BASE_TIME, temperatureMax: undefined, temperatureMin: 18, overnightForecast: { temperatureMin: undefined } }];
    const result = Weather.mergeForecast(apple, provider, { mutate: false });
    assert.notEqual(result, apple);
    assert.equal(result[0].temperatureMax, 30);
    assert.equal(result[0].temperatureMin, 18);
    assert.equal(result[0].overnightForecast.temperatureMin, 20);
    assert.equal(apple[0].temperatureMin, undefined);
});

test("mergeForecast 不原地修改 source 及其嵌套 forecast", () => {
    const apple = [{ forecastStart: BASE_TIME, daytimeForecast: { temperatureMax: 31, cloudCover: 40 } }];
    const providerDaytime = { cloudCover: 55 };
    const provider = [{ forecastStart: BASE_TIME, daytimeForecast: providerDaytime }];
    Weather.mergeForecast(apple, provider);
    assert.equal(provider[0].daytimeForecast, providerDaytime);
    assert.deepEqual(providerDaytime, { cloudCover: 55 });
    assert.notEqual(apple[0].daytimeForecast, providerDaytime);
    assert.deepEqual(apple[0].daytimeForecast, { temperatureMax: 31, cloudCover: 55 });
});

test("mergeForecast 跳过 NaN forecastStart 的 source 项，后续仍能匹配", () => {
    const apple = [
        { forecastStart: BASE_TIME, temperatureMax: 30 },
        { forecastStart: BASE_TIME + 3600, temperatureMax: 29 },
    ];
    const provider = [
        { forecastStart: Number.NaN, temperatureMax: -99 },
        { forecastStart: BASE_TIME + 3600, temperatureMax: 28 },
    ];
    const result = Weather.mergeForecast(apple, provider, { mutate: false });
    assert.equal(result[0].temperatureMax, 30);
    assert.equal(result[1].temperatureMax, 28);
});

test("mergeForecast 对非数组入参不抛错", () => {
    assert.deepEqual(Weather.mergeForecast(undefined, undefined), []);
    assert.deepEqual(Weather.mergeForecast([{ forecastStart: BASE_TIME }], undefined, { mutate: false }), [{ forecastStart: BASE_TIME }]);
});

// ---------- P0-5(3) Severities 拆表 + padStart ----------

function realtimeAlertBody(content) {
    return {
        status: "ok",
        server_time: BASE_TIME,
        location: [22.54, 114.06],
        result: {
            realtime: { status: "ok", skycon: "CLEAR_DAY", temperature: 20 },
            alert: { status: "ok", content },
        },
    };
}

test("WeatherAlert 数值 code 204 不反转：暴雨红色为 extreme", async () => {
    const body = realtimeAlertBody([{ code: 204, title: "暴雨红色预警", description: "暴雨红色预警", pubtimestamp: BASE_TIME, alertId: "a1" }]);
    const result = await withFetch(body, () => makeColorfulClouds().WeatherAlert());
    assert.equal(result.alerts.length, 1);
    assert.equal(result.alerts[0].eventName, "暴雨");
    assert.equal(result.alerts[0].severity, "extreme");
    assert.equal(result.alerts[0].token, "204");
});

test("WeatherAlert 字符串 code 0201 仍为 minor，空 code 不产生 token", async () => {
    const body = realtimeAlertBody([
        { code: "0201", title: "暴雨蓝色预警", pubtimestamp: BASE_TIME, alertId: "a1" },
        { code: "", title: "无代码预警", pubtimestamp: BASE_TIME, alertId: "a2" },
    ]);
    const result = await withFetch(body, () => makeColorfulClouds().WeatherAlert());
    assert.equal(result.alerts[0].severity, "minor");
    assert.equal(result.alerts[1].severity, "unknown");
    assert.equal(result.alerts[1].token, undefined);
});

test("WeatherAlertV3CAP severity 数字键方向不变：1=extreme、4=minor", async () => {
    const body = {
        alerts: [
            { id: "c1", sent_time: BASE_TIME, severity: 1, headline: "Extreme" },
            { id: "c2", sent_time: BASE_TIME, severity: 4, headline: "Minor" },
        ],
    };
    const result = await withFetch(body, () => makeColorfulClouds().WeatherAlertV3CAP());
    assert.equal(result.alerts[0].severity, "extreme");
    assert.equal(result.alerts[1].severity, "minor");
});

// ---------- P1-7 PrecipitationType / ConvertPrecipitationIntensity ----------

test("PrecipitationType 英文大小写不敏感", () => {
    assert.equal(ForecastNextHour.PrecipitationType("Snow will start in 20 minutes"), "SNOW");
    assert.equal(ForecastNextHour.PrecipitationType("RAIN expected"), "RAIN");
    assert.equal(ForecastNextHour.PrecipitationType("Precipitation expected", { skycon: "MODERATE_SNOW", temperature: 1 }), "SNOW");
});

test("PrecipitationType 剥离英文否定短语", () => {
    assert.equal(ForecastNextHour.PrecipitationType("No rain in the next two hours"), "CLEAR");
    assert.equal(ForecastNextHour.PrecipitationType("It won't snow today"), "CLEAR");
    assert.equal(ForecastNextHour.PrecipitationType("No rain, but snow will start"), "SNOW");
    assert.equal(ForecastNextHour.PrecipitationType("No precipitation expected"), "CLEAR");
});

test("PrecipitationType 补 sleet/hail/drizzle/flurries 词表", () => {
    assert.equal(ForecastNextHour.PrecipitationType("Sleet expected"), "SLEET");
    assert.equal(ForecastNextHour.PrecipitationType("Hail warning"), "HAIL");
    assert.equal(ForecastNextHour.PrecipitationType("Light drizzle"), "RAIN");
    assert.equal(ForecastNextHour.PrecipitationType("Snow flurries"), "SNOW");
});

test("PrecipitationType 中文三级相态判定不回归", () => {
    assert.equal(ForecastNextHour.PrecipitationType("未来一小时有雨夹雪"), "SLEET");
    assert.equal(ForecastNextHour.PrecipitationType("未来两小时无降水"), "CLEAR");
    assert.equal(ForecastNextHour.PrecipitationType("未来2小时有降水", { skycon: "MODERATE_SNOW", temperature: 1.38 }), "SNOW");
    assert.equal(ForecastNextHour.PrecipitationType("未来2小时有降水", { skycon: "CLOUDY", temperature: 1.5 }), "SLEET");
    assert.equal(ForecastNextHour.PrecipitationType("未来两小时不会下雪，但有小雨"), "RAIN");
});

test("ConvertPrecipitationIntensity 防 NaN/负值/无穷大/未知 units", () => {
    assert.equal(ForecastNextHour.ConvertPrecipitationIntensity(Number.NaN, "mmph"), 0);
    assert.equal(ForecastNextHour.ConvertPrecipitationIntensity(-1, "mmph"), 0);
    assert.equal(ForecastNextHour.ConvertPrecipitationIntensity(Number.POSITIVE_INFINITY, "mmph"), 0);
    assert.equal(ForecastNextHour.ConvertPrecipitationIntensity(undefined, "mmph"), 0);
    assert.equal(ForecastNextHour.ConvertPrecipitationIntensity(0.08, "unknown-units"), ForecastNextHour.ConvertPrecipitationIntensity(0.08, "mmph"));
});

test("ConvertPrecipitationIntensity LIGHT 边界含下限", () => {
    assert.equal(ForecastNextHour.ConvertPrecipitationIntensity(0.031, "radar"), 0.1);
    assert.equal(ForecastNextHour.ConvertPrecipitationIntensity(0.01, "precipitation"), 0.1);
    assert.equal(ForecastNextHour.ConvertPrecipitationIntensity(0.08, "mmph"), 0.052);
    assert.equal(ForecastNextHour.ConvertPrecipitationIntensity(0.03, "radar"), 0);
});

// ---------- P1-8 Minutely / WeatherAlertV3CAP / #DateISOString ----------

function minutelyBody(minutely) {
    return {
        status: "ok",
        server_time: Math.floor(Date.now() / 1000),
        location: [22.54, 114.06],
        result: { minutely: { status: "ok", description: "未来一小时有雨", ...minutely } },
    };
}

test("Minutely precipitation_2h 非数组或为空时返回 undefined 不锁空数据", async () => {
    const bad = await withFetch(minutelyBody({ precipitation_2h: "not-an-array", probability: [0.8, 0.8, 0.8, 0.8] }), () => makeColorfulClouds().Minutely());
    assert.equal(bad, undefined);
    ColorfulClouds.clearL1Cache();
    const empty = await withFetch(minutelyBody({ precipitation_2h: [], probability: [0.8, 0.8, 0.8, 0.8] }), () => makeColorfulClouds().Minutely());
    assert.equal(empty, undefined);
});

test("Minutely 首次失败后轻量重试一次成功", async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => {
        calls += 1;
        if (calls === 1) throw new Error("transient");
        return new Response(JSON.stringify(minutelyBody({ precipitation_2h: Array.from({ length: 120 }, () => 0.5), probability: [80, 80, 80, 80] })));
    };
    try {
        const result = await makeColorfulClouds().Minutely();
        assert.equal(calls, 2);
        assert.ok(result.minutes.length > 0);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("Minutely 短 rawProbability 概率兜底 0，Summary 不产出 NaN", async () => {
    const body = minutelyBody({ precipitation_2h: Array.from({ length: 120 }, () => 0.5), probability: [80] });
    const result = await withFetch(body, () => makeColorfulClouds().Minutely());
    assert.equal(result.minutes[0].precipitationChance, 80);
    assert.equal(result.minutes[40].precipitationChance, 0);
    assert.ok(result.summary.length > 0);
    for (const summary of result.summary) {
        assert.ok(Number.isFinite(summary.precipitationChance), `precipitationChance: ${summary.precipitationChance}`);
    }
});

test("WeatherAlertV3CAP 上游 500 非 JSON 时先查状态码并返回空预警", async () => {
    const result = await withFetch("Internal Server Error", () => makeColorfulClouds().WeatherAlertV3CAP(), { status: 500 });
    assert.deepEqual(result.alerts, []);
});

test("#DateISOString 兼容 ISO 字符串与毫秒值（经 V3CAP sent_time）", async () => {
    const body = {
        alerts: [
            { id: "iso", sent_time: "2025-01-01T00:00:00.000Z", severity: 2, headline: "ISO" },
            { id: "ms", sent_time: 1735689600000, severity: 2, headline: "MS" },
            { id: "sec", sent_time: 1735689600, severity: 2, headline: "SEC" },
        ],
    };
    const result = await withFetch(body, () => makeColorfulClouds().WeatherAlertV3CAP());
    assert.equal(result.alerts.length, 3);
    for (const alert of result.alerts) assert.equal(alert.issuedTime, "2025-01-01T00:00:00.000Z");
});

test("#DateISOString 兼容毫秒 pubtimestamp（经 v2 WeatherAlert）", async () => {
    const body = realtimeAlertBody([{ code: "0204", title: "暴雨红色预警", pubtimestamp: BASE_TIME * 1000, alertId: "a1" }]);
    const result = await withFetch(body, () => makeColorfulClouds().WeatherAlert());
    assert.equal(result.alerts[0].issuedTime, new Date(BASE_TIME * 1000).toISOString());
    assert.equal(result.alerts[0].severity, "extreme");
});

// ---------- P0-5(3) 时间戳 |0 改 Math.trunc ----------

test("ForecastHourly 无效 datetime 的小时被过滤且标记不可用", async () => {
    const body = {
        status: "ok",
        server_time: BASE_TIME,
        location: [22.54, 114.06],
        result: {
            hourly: {
                status: "ok",
                skycon: [{ value: "CLEAR_DAY", datetime: "not-a-date" }],
                cloudrate: [],
                humidity: [],
                precipitation: [],
                pressure: [],
                temperature: [],
                apparent_temperature: [],
                visibility: [],
                wind: [],
            },
        },
    };
    const result = await withFetch(body, () => makeColorfulClouds().ForecastHourly(1));
    assert.equal(result.hours.length, 0);
    assert.equal(result.metadata.temporarilyUnavailable, true);
});
