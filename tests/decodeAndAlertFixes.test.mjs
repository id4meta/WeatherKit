import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

globalThis.$environment = { "surge-version": "test" };
globalThis.$persistentStore = { read: () => null, write: () => true };
globalThis.$argument = { LogLevel: "OFF", Storage: "database" };

const [{ default: WeatherAlerts }, { default: ForecastNextHour }, { default: AirQuality }, { Console }] = await Promise.all([
    import("../src/class/WeatherAlerts.mjs"),
    import("../src/class/ForecastNextHour.mjs"),
    import("../src/class/AirQuality.mjs"),
    import("@nsnanocat/util"),
]);
Console.logLevel = "OFF";

const buildAlert = (guidelines, severity = "moderate") =>
    WeatherAlerts.Build(
        {
            areaName: "测试区",
            source: "测试气象台",
            alerts: [
                {
                    description: "测试气象台发布暴雨黄色预警",
                    eventName: "暴雨黄色预警",
                    message: "正文。",
                    standard: "",
                    guidelines,
                    severity,
                    issuedTime: "2026-08-12T09:50:00.000Z",
                    reportedAt: "2026-08-12T09:50:00.000Z",
                },
            ],
        },
        { attributionUrl: "https://example.com", identifier: "test-101", language: "zh-CN", countryCode: "CN" },
    )[0];

// PERF-4：本地 @nsringo/weatherkit 为无 codec 桩，无法行为级往返富载荷；
// 以结构断言锁定「循环顶部缓存表实例 + 无残留逐字段 Table.items(i) 访问」，
// 并确认第 82 轮 unknown11–15 可选调用与 encode 数组空值保护未回退。
test("PERF-4 decode hot loops cache table instances, r82 guards intact", async () => {
    const source = await readFile(new URL("../src/class/WeatherKit2.mjs", import.meta.url), "utf8");
    const decodeSection = source.slice(source.indexOf("function decodeAirQuality"));
    assert.equal(/\b\w+Data\.\w+\([ijk]\)\./.test(decodeSection), false, "no residual per-field Table.items(i) access");
    assert.ok((decodeSection.match(/const item =/g) ?? []).length >= 16);
    assert.ok((decodeSection.match(/const precipItem =/g) ?? []).length >= 4);
    assert.match(decodeSection, /const articleItem =/);
    assert.match(decodeSection, /const parameterItem =/);
    assert.match(decodeSection, /const daytimeForecast = item\.daytimeForecast\(\);/);
    assert.match(decodeSection, /const overnightForecast = item\.overnightForecast\(\);/);
    assert.match(decodeSection, /const restOfDayForecast = item\.restOfDayForecast\(\);/);
    for (const field of ["unknown11", "unknown12", "unknown13", "unknown14", "unknown15"]) {
        assert.match(source, new RegExp(`${field}: data\\.${field}\\?\\.\\(\\)`));
    }
    assert.ok((source.match(/\?\? \[\]/g) ?? []).length >= 26, "encode array null guards intact");
});

// PERF-8：预规范化后多对多配对与 eventScore 门槛语义不变。
test("PERF-8 mergeAlerts pre-normalized matching keeps pairing and event gate", () => {
    const appleAlerts = [
        { areaId: "101", areaName: "某市", description: "暴雨红色预警", phenomenon: "Other", severity: "EXTREME" },
        { areaId: "101", areaName: "某市", description: "大风蓝色预警", phenomenon: "Other", severity: "MINOR" },
        { areaId: "101", areaName: "某市", description: "高温橙色预警", phenomenon: "Other", severity: "SEVERE" },
    ];
    const sourceAlerts = [
        { areaId: "101", areaName: "某市", description: "某市气象台发布高温橙色预警", eventName: "高温橙色预警", guidelines: [], severity: "severe", token: "heat" },
        { areaId: "101", areaName: "某市", description: "某市气象台发布暴雨红色预警", eventName: "暴雨红色预警", guidelines: [], severity: "extreme", token: "rain" },
        { areaId: "101", areaName: "某市", description: "某市气象台发布大风蓝色预警", eventName: "大风蓝色预警", guidelines: [], severity: "minor", token: "wind" },
    ];
    WeatherAlerts.mergeAlerts(appleAlerts, sourceAlerts);
    assert.deepEqual(
        appleAlerts.map(alert => alert.token),
        ["rain", "wind", "heat"],
    );

    // 同地区、无事件证据：地区分再高也不匹配（第 82 轮门槛）。
    const unmatched = [{ areaId: "101", areaName: "某市", description: "Other", phenomenon: "Other" }];
    WeatherAlerts.mergeAlerts(unmatched, [
        { areaId: "101", areaName: "某市", description: "某市气象台发布大风蓝色预警", eventName: "大风蓝色预警", guidelines: [], severity: "minor", token: "wind" },
    ]);
    assert.equal("token" in unmatched[0], false);
});

// 微调 #11：未传 stpConversionFactors 时浅拷贝；公共入口不原地污染输入。
test("AirQuality shallow-copies pollutants without stpConversionFactors", async () => {
    const source = await readFile(new URL("../src/class/AirQuality.mjs", import.meta.url), "utf8");
    assert.match(source, /stpConversionFactors \? AirQuality\.ConvertUnits\(pollutants, stpConversionFactors, scale\.pollutants\) : pollutants\.map\(p => \(\{\s*\.\.\.p\s*\}\)\)/);

    const pollutants = [{ pollutantType: "PM2_5", amount: 60, units: "MICROGRAMS_PER_CUBIC_METER" }];
    const result = AirQuality.Pollutants2AQI({ metadata: { providerName: "test" }, pollutants }, {}, { algorithm: "WAQI_InstantCast_CN" });
    assert.equal("index" in pollutants[0], false, "input pollutant not mutated");
    assert.notEqual(result.pollutants[0], pollutants[0]);
    assert.ok(result.index > 50);
});

// P2 顺手 #2：别/none 词边界收紧，真阳性不丢。
test("ResponseFromGuideline does not misfire on 特别/个别/nonetheless", () => {
    assert.deepEqual(buildAlert(["特别提醒：关注天气变化。"]).responses, ["monitor"]);
    assert.deepEqual(buildAlert(["个别地区请关注天气变化。"]).responses, ["monitor"]);
    assert.deepEqual(buildAlert(["别靠近河边。"]).responses, ["avoid"]);
    assert.deepEqual(buildAlert(["Nonetheless, conditions are improving."]).responses, ["monitor"]);
    assert.deepEqual(buildAlert(["No further action: none."]).responses, ["none"]);
    assert.deepEqual(buildAlert(["无需采取行动。"]).responses, ["none"]);
});

// 复核 #6：英文否定收紧，not only rain / rain will stop 不剥离。
test("PrecipitationType English negation tightening", () => {
    assert.equal(ForecastNextHour.PrecipitationType("Not only rain but also wind"), "RAIN");
    assert.equal(ForecastNextHour.PrecipitationType("Rain will stop in 20 minutes"), "RAIN");
    assert.equal(ForecastNextHour.PrecipitationType("Free of rain this afternoon"), "CLEAR");
    assert.equal(ForecastNextHour.PrecipitationType("Not expecting rain today"), "CLEAR");
    assert.equal(ForecastNextHour.PrecipitationType("No rain in the next two hours"), "CLEAR");
    assert.equal(ForecastNextHour.PrecipitationType("It won't snow today"), "CLEAR");
    assert.equal(ForecastNextHour.PrecipitationType("No more rain expected"), "CLEAR");
    assert.equal(ForecastNextHour.PrecipitationType("Never snow in this city"), "CLEAR");
});

// 复核 #8：amber/琥珀归 moderate（Build、importance、merge FlatBuffer 枚举）。
test("amber/琥珀 severity maps to moderate", () => {
    for (const severity of ["amber", "Amber", "琥珀"]) {
        const alert = buildAlert([], severity);
        assert.equal(alert.severity, "moderate", severity);
        assert.equal(alert.importance, "normal", severity);
    }
    const appleAlerts = [{ description: "暴雨", phenomenon: "Other", severity: "UNKNOWN" }];
    WeatherAlerts.mergeAlerts(appleAlerts, [{ description: "某台发布暴雨预警", eventName: "暴雨", guidelines: [], severity: "amber" }]);
    assert.equal(appleAlerts[0].severity, "MODERATE");
    assert.equal(appleAlerts[0].importance, "NORMAL");
});
