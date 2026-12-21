import assert from "node:assert/strict";
import test from "node:test";
import { InjectAirQuality } from "../src/process/Response.mjs";
import ColorfulClouds from "../src/class/ColorfulClouds.mjs";

// 叶城 37.883,77.414 彩云 realtime 实测 air_quality（数值整齐疑似默认值，字段非空）
const YECHENG_AQ = { pm25: 35, pm10: 50, o3: 100, so2: 20, no2: 40, co: 1, aqi: { chn: 50, usa: 45 }, description: { chn: "优", usa: "Good" } };
const Settings = {
    AirQuality: {
        Current: {
            Pollutants: { Provider: "ColorfulClouds", Units: { Replace: ["HJ6332012"], Mode: "Force_ugm3" } },
            Index: { Replace: ["HJ6332012"], Provider: "ColorfulCloudsCN", ForceCNPrimaryPollutants: true },
        },
        Comparison: { ReplaceWhenCurrentChange: false, Yesterday: { PollutantsProvider: "QWeather", IndexProvider: "ColorfulCloudsCN" } },
    },
};

async function run(original) {
    ColorfulClouds.clearL1Cache();
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.fetch = async () => new Response(JSON.stringify({
        status: "ok",
        result: {
            server_time: 1797760000,
            location: [77.414, 37.883],
            realtime: {
                status: "ok", skycon: "CLEAR_DAY", temperature: 5, humidity: 0.3,
                pressure: 100000, visibility: 10, wind: { direction: 90, speed: 3 },
                precipitation: { local: { intensity: 0 } }, air_quality: YECHENG_AQ,
            },
            alert: { status: "ok", content: [] },
        },
    }));
    globalThis.caches = undefined;
    try {
        const cc = new ColorfulClouds({ country: "CN", language: "zh-CN", latitude: "37.883", longitude: "77.414" }, "test-token");
        return await InjectAirQuality(original, Settings, {}, { colorfulClouds: cc, qWeather: {} });
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
}

test("original airQuality missing + valid Caiyun creates new injection", async () => {
    const result = await run(undefined);
    assert.equal(result.index, 50);
    assert.equal(result.categoryIndex, 1);
    assert.notEqual(result.metadata.temporarilyUnavailable, true);
    assert.ok(result.pollutants.some(p => p.pollutantType === "PM2_5" && p.amount === 35));
});

test("original empty shell temporarilyUnavailable cleared after injection (Yecheng)", async () => {
    const shell = { metadata: { providerName: "Apple", temporarilyUnavailable: true }, pollutants: [] };
    const result = await run(shell);
    assert.notEqual(result, shell);
    assert.equal(result.index, 50);
    // 调用方以 temporarilyUnavailable !== true 决定是否写入 patch；残留 true 会整包回落 max-age=60
    assert.equal(result.metadata.temporarilyUnavailable, false);
    assert.ok(result.pollutants.length > 0);
});

test("empty shell metadata not reused, injected metadata preferred", async () => {
    const shell = { metadata: { providerName: "Apple", temporarilyUnavailable: true, shellOnly: true, expireTime: "2000-01-01T00:00:00Z" }, pollutants: [] };
    const result = await run(shell);
    assert.equal(result.metadata.shellOnly, undefined);
    assert.notEqual(result.metadata.expireTime, "2000-01-01T00:00:00Z");
    assert.notEqual(result.metadata.providerName, "Apple");
    assert.equal(result.metadata.attributionUrl, "https://github.com/id4meta/WeatherKit");
    assert.equal(result.metadata.temporarilyUnavailable, false);
});

test("InjectPollutants passes explicit useUsa by index provider", async () => {
    for (const [provider, expected] of [["ColorfulCloudsCN", false], ["ColorfulCloudsUS", true]]) {
        const calls = [];
        const settings = structuredClone(Settings);
        settings.AirQuality.Current.Index.Provider = provider;
        const mock = {
            CurrentAirQuality: async (...args) => {
                calls.push(args);
                return {
                    metadata: { providerName: "彩云天气" },
                    index: 50, categoryIndex: 1, scale: "HJ6332012",
                    pollutants: [{ pollutantType: "PM2_5", amount: 35, unit: "µg/m³" }],
                };
            },
        };
        const shell = { metadata: { providerName: "Apple", temporarilyUnavailable: true }, pollutants: [], previousDayComparison: 1 };
        mock.YesterdayAirQuality = async () => ({ metadata: { providerName: "彩云天气" }, categoryIndex: 1 });
        await InjectAirQuality(shell, settings, {}, { colorfulClouds: mock, qWeather: {} });
        assert.ok(calls.length >= 1);
        assert.equal(calls[0][0], expected, `${provider} first CurrentAirQuality useUsa`);
    }
});
