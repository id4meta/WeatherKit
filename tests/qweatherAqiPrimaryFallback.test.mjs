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

async function withFetch(handler, fn) {
    const of = globalThis.fetch, oc = globalThis.caches;
    globalThis.caches = undefined;
    globalThis.fetch = handler;
    try { return await fn(); } finally { globalThis.fetch = of; globalThis.caches = oc; }
}

test("cn-mee only: two-decimal path, nmhc filtered, EPA_NowCast calculated from pollutants", async () => {
    const urls = [];
    await withFetch(async url => { urls.push(String(url)); return new Response(JSON.stringify(cnMeeBody)); }, async () => {
        const result = await new QWeather(params, "k").CurrentAirQuality(true);
        assert.match(urls[0], /\/airquality\/v1\/current\/39\.90\/116\.41$/);
        // cn-mee 42 的污染物（PM2.5 30μg/m3）按美标 WAQI_InstantCast_US 算得 90
        assert.equal(result.index, 90);
        assert.equal(result.scale, "EPA_NowCast");
        assert.equal(result.categoryIndex, 2);
        assert.equal(result.isSignificant, false);
        assert.equal(result.primaryPollutant, "PM2_5");
        assert.ok(result.pollutants.every(p => p.pollutantType && p.units));
        assert.ok(!result.pollutants.some(p => p.pollutantType === undefined));
        assert.equal(result.pollutants.length, 2);
    });
});

for (const status of [429, 403]) {
    test(`QWeather ${status} opens breaker, keeps original reference, no ColorfulClouds fallback`, async () => {
        let qwCalls = 0;
        await withFetch(async () => { qwCalls++; return new Response(JSON.stringify({ error: { status } }), { status }); }, async () => {
            let ccCalls = 0;
            const colorfulClouds = { CurrentAirQuality: async () => { ccCalls++; throw new Error("must not fall back"); } };
            const shell = { metadata: { providerName: "Apple", temporarilyUnavailable: true }, pollutants: [], previousDayComparison: 1 };
            const result = await InjectAirQuality(shell, Settings, {}, { qWeather: new QWeather(params, "k"), colorfulClouds });
            assert.equal(result, shell);
            assert.equal(ccCalls, 0);
            const callsAfterFirst = qwCalls;
            // 熔断期内新实例也不打上游
            const again = await new QWeather(params, "k").CurrentAirQuality(true);
            assert.equal(qwCalls, callsAfterFirst);
            assert.equal(again.metadata.temporarilyUnavailable, true);
        });
    });
}

test("QWeather fails: original reference preserved, no ColorfulClouds fallback", async () => {
    await withFetch(async () => new Response(JSON.stringify({ error: { status: 500 } }), { status: 500 }), async () => {
        let ccCalls = 0;
        const colorfulClouds = { CurrentAirQuality: async () => { ccCalls++; throw new Error("must not fall back"); } };
        const original = { metadata: { providerName: "Apple", temporarilyUnavailable: true }, pollutants: [], previousDayComparison: 1 };
        const result = await InjectAirQuality(original, Settings, {}, { qWeather: new QWeather(params, "k"), colorfulClouds });
        assert.equal(result, original);
        assert.equal(ccCalls, 0);
    });
});

for (const status of [429, 403]) {
    test(`QWeather ${status} HTML error page still opens breaker`, async () => {
        let calls = 0;
        await withFetch(async () => { calls++; return new Response("<html>error</html>", { status, headers: { "Content-Type": "text/html" } }); }, async () => {
            const first = await new QWeather(params, "k").CurrentAirQuality(true);
            assert.equal(first.metadata.temporarilyUnavailable, true);
            await new QWeather(params, "k").CurrentAirQuality(true);
            assert.equal(calls, 1);
        });
    });
}

test("empty pollutants not cached, next request refetches", async () => {
    let calls = 0;
    await withFetch(async () => { calls++; return new Response(JSON.stringify(calls === 1 ? { indexes: cnMeeBody.indexes, pollutants: [] } : cnMeeBody)); }, async () => {
        const bad = await new QWeather(params, "k").CurrentAirQuality(true);
        assert.equal(bad.metadata.temporarilyUnavailable, true);
        const good = await new QWeather(params, "k").CurrentAirQuality(true);
        assert.equal(calls, 2);
        assert.equal(good.index, 90);
    });
});

test("uppercase units and string concentration parsed, ppmc filtered", async () => {
    const body = { metadata: { tag: "t" }, indexes: cnMeeBody.indexes, pollutants: [
        { code: "pm25", concentration: { value: "30", unit: "UG/M³" }, subIndexes: [{ code: "cn-mee", aqi: 42 }] },
        { code: "co", concentration: { value: "0.8", unit: "MG/M3" }, subIndexes: [{ code: "cn-mee", aqi: 20 }] },
        { code: "nmhc", concentration: { value: 1, unit: "PPMC" }, subIndexes: [] },
        { code: "other", concentration: { value: 1, unit: "ug/m3" }, subIndexes: [] },
    ]};
    await withFetch(async () => new Response(JSON.stringify(body)), async () => {
        const result = await new QWeather(params, "k").CurrentAirQuality(true);
        assert.equal(result.pollutants.length, 2);
        assert.equal(result.pollutants.find(p => p.pollutantType === "PM2_5").amount, 30);
        assert.equal(result.pollutants.find(p => p.pollutantType === "CO").amount, 800);
    });
});

test("ForceCNPrimaryPollutants false: InjectPollutants and InjectIndex share one parse", async () => {
    let calls = 0;
    const settings = structuredClone(Settings);
    settings.AirQuality.Current.Index.ForceCNPrimaryPollutants = false;
    await withFetch(async () => { calls++; return new Response(JSON.stringify(cnMeeBody)); }, async () => {
        const shell = { metadata: { providerName: "Apple", temporarilyUnavailable: true }, pollutants: [], previousDayComparison: 1 };
        const result = await InjectAirQuality(shell, settings, {}, { qWeather: new QWeather(params, "k"), colorfulClouds: { CurrentAirQuality: async () => { throw new Error("no"); } } });
        assert.equal(calls, 1);
        assert.equal(result.index, 90);
        assert.equal(result.scale, "EPA_NowCast");
    });
});

test("us-epa preferred over cn-mee when both returned", async () => {
    const body = { metadata: { tag: "t" }, indexes: [
        { code: "cn-mee", aqi: 42, level: "1", primaryPollutant: null },
        { code: "us-epa", aqi: 59, level: "2", primaryPollutant: { code: "pm25" } },
    ], pollutants: cnMeeBody.pollutants };
    await withFetch(async () => new Response(JSON.stringify(body)), async () => {
        const result = await new QWeather(params, "k").CurrentAirQuality(true);
        assert.equal(result.index, 59);
        assert.equal(result.scale, "EPA_NowCast");
        assert.equal(result.categoryIndex, 2);
        assert.equal(result.isSignificant, false);
        assert.equal(result.primaryPollutant, "PM2_5");
    });
});

test("us-epa AQI 194 isSignificant true (categoryIndex 4 >= 3)", async () => {
    const body = { metadata: { tag: "t" }, indexes: [
        { code: "us-epa-nc", aqi: 194, level: "4", primaryPollutant: { code: "pm25" } },
        { code: "cn-mee", aqi: 150, level: "3", primaryPollutant: { code: "pm25" } },
    ], pollutants: cnMeeBody.pollutants };
    await withFetch(async () => new Response(JSON.stringify(body)), async () => {
        const result = await new QWeather(params, "k").CurrentAirQuality(true);
        assert.equal(result.index, 194);
        assert.equal(result.scale, "EPA_NowCast");
        assert.equal(result.categoryIndex, 4);
        assert.equal(result.isSignificant, true);
    });
});

test("cn-mee only high pollutants: EPA AQI >=101 isSignificant true", async () => {
    const body = { metadata: { tag: "t" }, indexes: [{ code: "cn-mee", aqi: 120, level: "3", primaryPollutant: { code: "pm25" } }],
        pollutants: [{ code: "pm25", concentration: { value: 80, unit: "μg/m3" }, subIndexes: [{ code: "cn-mee", aqi: 120 }] }] };
    await withFetch(async () => new Response(JSON.stringify(body)), async () => {
        const result = await new QWeather(params, "k").CurrentAirQuality(true);
        assert.equal(result.scale, "EPA_NowCast");
        assert.ok(result.index >= 101, `index ${result.index}`);
        assert.equal(result.isSignificant, true);
    });
});

test("EPA current + ColorfulCloudsCN yesterday: comparison uses useUsa=true", async () => {
    const body = { metadata: { tag: "t" }, indexes: [{ code: "us-epa", aqi: 59, level: "2", primaryPollutant: { code: "pm25" } }], pollutants: cnMeeBody.pollutants };
    await withFetch(async () => new Response(JSON.stringify(body)), async () => {
        let yesterdayUseUsa;
        const colorfulClouds = {
            CurrentAirQuality: async () => { throw new Error("no current fallback"); },
            YesterdayAirQuality: async useUsa => {
                yesterdayUseUsa = useUsa;
                return { metadata: { providerName: "彩云天气" }, categoryIndex: 1, index: 40, scale: "EPA_NowCast", pollutants: [] };
            },
        };
        const shell = { metadata: { providerName: "Apple", temporarilyUnavailable: true }, pollutants: [], scale: "HJ6332012", previousDayComparison: "UNKNOWN" };
        const result = await InjectAirQuality(shell, Settings, {}, { qWeather: new QWeather(params, "k"), colorfulClouds });
        assert.equal(yesterdayUseUsa, true);
        assert.equal(result.scale, "EPA_NowCast");
        assert.equal(result.index, 59);
        assert.equal(result.previousDayComparison, "WORSE");
    });
});
