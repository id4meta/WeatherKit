import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import QWeather from "../src/class/QWeather.mjs";
import { InjectAirQuality } from "../src/process/Response.mjs";

beforeEach(() => QWeather.clearAirCurrentL1Cache());

const params = { version: 3, language: "zh", latitude: 39.9042, longitude: 116.4074, country: "CN" };
const Settings = {
    AirQuality: {
        Current: {
            Pollutants: { Provider: "QWeather", Units: { Replace: ["HJ6332012"], Mode: "Force_ugm3" } },
            Index: { Replace: ["HJ6332012"], Provider: "QWeather", ForceCNPrimaryPollutants: true },
        },
        Comparison: { ReplaceWhenCurrentChange: false, Yesterday: { PollutantsProvider: "QWeather", IndexProvider: "ColorfulCloudsCN" } },
        Calculate: { Algorithm: "WAQI_InstantCast_CN", AllowOverRange: true },
    },
};
// cn-mee AQI 42（≤50，和风不给首要污染物），含未映射 nmhc
const cnMeeBody = {
    metadata: { tag: "t" },
    indexes: [{ code: "cn-mee", aqi: 42, level: "1", primaryPollutant: null }],
    pollutants: [
        { code: "pm25", concentration: { value: 30, unit: "μg/m3" }, subIndexes: [{ code: "cn-mee", aqi: 42 }] },
        { code: "pm10", concentration: { value: 40, unit: "μg/m3" }, subIndexes: [{ code: "cn-mee", aqi: 40 }] },
        { code: "nmhc", concentration: { value: 0.5, unit: "mg/m3" }, subIndexes: [] },
    ],
};
const caiyunOk = {
    metadata: { providerName: "彩云天气" }, index: 50, categoryIndex: 1, scale: "HJ6332012",
    pollutants: [{ pollutantType: "PM2_5", amount: 35, units: "MICROGRAMS_PER_CUBIC_METER" }],
};

async function withFetch(handler, fn) {
    const of = globalThis.fetch, oc = globalThis.caches;
    globalThis.caches = undefined;
    globalThis.fetch = handler;
    try { return await fn(); } finally { globalThis.fetch = of; globalThis.caches = oc; }
}

test("cn-mee normal: two-decimal path, nmhc filtered, primary recalculated at AQI<=50", async () => {
    const urls = [];
    await withFetch(async url => { urls.push(String(url)); return new Response(JSON.stringify(cnMeeBody)); }, async () => {
        const result = await new QWeather(params, "k").CurrentAirQuality(true);
        assert.match(urls[0], /\/airquality\/v1\/current\/39\.90\/116\.41$/);
        assert.equal(result.index, 42);
        assert.equal(result.primaryPollutant, "PM2_5");
        assert.ok(result.pollutants.every(p => p.pollutantType && p.units));
        assert.ok(!result.pollutants.some(p => p.pollutantType === undefined));
        assert.equal(result.pollutants.length, 2);
    });
});

for (const status of [429, 403]) {
    test(`QWeather ${status} opens breaker, falls back to ColorfulClouds, no repeat upstream`, async () => {
        let qwCalls = 0;
        await withFetch(async () => { qwCalls++; return new Response(JSON.stringify({ error: { status } }), { status }); }, async () => {
            const ccCalls = [];
            const colorfulClouds = { CurrentAirQuality: async (...args) => { ccCalls.push(args); return caiyunOk; } };
            const shell = { metadata: { providerName: "Apple", temporarilyUnavailable: true }, pollutants: [], previousDayComparison: 1 };
            const result = await InjectAirQuality(shell, Settings, {}, { qWeather: new QWeather(params, "k"), colorfulClouds });
            assert.equal(result.index, 50);
            assert.ok(ccCalls.length >= 1);
            assert.equal(ccCalls[0][0], false);
            const callsAfterFirst = qwCalls;
            // 熔断期内新实例也不打上游
            const again = await new QWeather(params, "k").CurrentAirQuality(true);
            assert.equal(qwCalls, callsAfterFirst);
            assert.equal(again.metadata.temporarilyUnavailable, true);
        });
    });
}

test("both providers fail: original reference preserved", async () => {
    await withFetch(async () => new Response(JSON.stringify({ error: { status: 500 } }), { status: 500 }), async () => {
        const failed = { metadata: { providerName: "彩云天气", temporarilyUnavailable: true }, pollutants: [] };
        const colorfulClouds = { CurrentAirQuality: async () => failed };
        const original = { metadata: { providerName: "Apple", temporarilyUnavailable: true }, pollutants: [], previousDayComparison: 1 };
        const result = await InjectAirQuality(original, Settings, {}, { qWeather: new QWeather(params, "k"), colorfulClouds });
        assert.equal(result, original);
    });
});
