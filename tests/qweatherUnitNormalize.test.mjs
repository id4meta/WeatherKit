import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import QWeather from "../src/class/QWeather.mjs";
import ColorfulClouds from "../src/class/ColorfulClouds.mjs";

beforeEach(() => QWeather.clearAirCurrentL1Cache());

const params = { version: 3, language: "zh", latitude: 39.9042, longitude: 116.4074, country: "CN" };

async function withFetch(handler, fn) {
    const of = globalThis.fetch, oc = globalThis.caches;
    globalThis.caches = undefined;
    globalThis.fetch = handler;
    try { return await fn(); } finally { globalThis.fetch = of; globalThis.caches = oc; }
}

// 和风实测单位变体：上标 ³、µ(U+00B5)、ASCII ug/、ppb/ppm/ppmC
const variantBody = {
    metadata: { tag: "t" },
    indexes: [{ code: "cn-mee", aqi: 42, level: "1", primaryPollutant: null }],
    pollutants: [
        { code: "pm25", concentration: { value: 30, unit: "μg/m³" }, subIndexes: [{ code: "cn-mee", aqi: 42 }] },
        { code: "pm10", concentration: { value: 40, unit: "µg/m³" }, subIndexes: [{ code: "cn-mee", aqi: 40 }] },
        { code: "co", concentration: { value: 0.8, unit: "mg/m³" }, subIndexes: [{ code: "cn-mee", aqi: 20 }] },
        { code: "no2", concentration: { value: 25, unit: "ug/m3" }, subIndexes: [{ code: "cn-mee", aqi: 13 }] },
        { code: "so2", concentration: { value: 5, unit: "ppb" }, subIndexes: [{ code: "cn-mee", aqi: 2 }] },
        { code: "o3", concentration: { value: 0.05, unit: "ppm" }, subIndexes: [{ code: "cn-mee", aqi: 25 }] },
        { code: "nmhc", concentration: { value: 0.5, unit: "ppmC" }, subIndexes: [] },
    ],
};

test("unit variants normalized: pollutants produced, CO mg/m³ converted to μg/m3", async () => {
    await withFetch(async () => new Response(JSON.stringify(variantBody)), async () => {
        const result = await new QWeather(params, "k").CurrentAirQuality(true);
        const byType = Object.fromEntries(result.pollutants.map(p => [p.pollutantType, p]));
        assert.deepEqual(Object.keys(byType).sort(), ["CO", "NO2", "OZONE", "PM10", "PM2_5", "SO2"]);
        assert.equal(byType.PM2_5.units, "MICROGRAMS_PER_CUBIC_METER");
        assert.equal(byType.PM2_5.amount, 30);
        assert.equal(byType.PM10.amount, 40);
        assert.equal(byType.NO2.amount, 25);
        // CO 0.8 mg/m³ → 800 μg/m3
        assert.equal(byType.CO.units, "MICROGRAMS_PER_CUBIC_METER");
        assert.equal(byType.CO.amount, 800);
        assert.equal(byType.SO2.units, "PARTS_PER_BILLION");
        // O3 0.05 ppm → 50 ppb
        assert.equal(byType.OZONE.units, "PARTS_PER_BILLION");
        assert.equal(byType.OZONE.amount, 50);
    });
});

test("cn-mee only: HJ6332012 primaryPollutant recalculated, isSignificant true", async () => {
    await withFetch(async () => new Response(JSON.stringify(variantBody)), async () => {
        const result = await new QWeather(params, "k").CurrentAirQuality(true);
        assert.equal(result.scale, "HJ6332012");
        assert.equal(result.index, 42);
        assert.equal(result.isSignificant, true);
        assert.equal(result.primaryPollutant, "PM2_5");
    });
});

test("ColorfulClouds YesterdayAirQuality aqi.chn=0 does not return categoryIndex 1", async () => {
    const ts = new Date(Math.floor((Date.now() - 864e5) / 3600000) * 3600000).toISOString();
    const body = {
        status: "ok", server_time: Math.trunc(Date.now() / 1000), location: [77.414, 37.883],
        result: { hourly: { status: "ok", skycon: [{ value: "CLEAR_DAY", datetime: ts }], air_quality: { aqi: [{ datetime: ts, value: { usa: 0, chn: 0 } }] } } },
    };
    await withFetch(async () => new Response(JSON.stringify(body)), async () => {
        const cc = new ColorfulClouds({ version: 3, language: "zh", latitude: 37.883, longitude: 77.414, country: "CN" }, "t");
        const result = await cc.YesterdayAirQuality(false);
        assert.notEqual(result.categoryIndex, 1);
        assert.equal(result.categoryIndex, -1);
        assert.equal(result.metadata.temporarilyUnavailable, true);
    });
});

test("same instance CurrentAirQuality(true) twice runs CreatePollutants once", async () => {
    let fetches = 0;
    await withFetch(async () => { fetches++; return new Response(JSON.stringify(variantBody)); }, async () => {
        const qw = new QWeather(params, "k");
        const lines = [];
        const orig = console.info;
        console.info = (...a) => lines.push(a.join(" "));
        try {
            const first = await qw.CurrentAirQuality(true);
            first.pollutants.length = 0; // 下游就地修改不污染缓存
            QWeather.clearAirCurrentL1Cache(); // 清跨请求缓存，排除 L1 掩盖重复解析
            const second = await qw.CurrentAirQuality(true);
            assert.equal(second.pollutants.length, 6);
            assert.equal(second.primaryPollutant, "PM2_5");
        } finally { console.info = orig; }
        assert.equal(fetches, 1);
        const creates = lines.filter(l => l.includes("☑️ CreatePollutants") && !l.includes("V7")).length;
        if (creates > 0) assert.equal(creates, 1);
    });
});
