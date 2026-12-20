import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import ColorfulClouds from "../src/class/ColorfulClouds.mjs";

beforeEach(() => ColorfulClouds.clearL1Cache());

function bodyWithAirQuality(airQuality) {
    return {
        status: "ok",
        result: {
            server_time: 1795415760,
            location: [77.42, 37.88],
            realtime: {
                status: "ok",
                cloudrate: 0.5,
                skycon: "CLEAR_DAY",
                humidity: 0.3,
                pressure: 100000,
                temperature: 5,
                apparent_temperature: 4,
                visibility: 10,
                wind: { direction: 90, speed: 3 },
                precipitation: { local: { intensity: 0 } },
                air_quality: airQuality,
            },
            alert: { status: "ok", content: [] },
        },
    };
}

async function run(airQuality, useUsa = false) {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.fetch = async () => new Response(JSON.stringify(bodyWithAirQuality(airQuality)));
    globalThis.caches = undefined;
    try {
        return await new ColorfulClouds({ country: "CN", language: "zh-CN", latitude: "37.88", longitude: "77.42" }, "test-token").CurrentAirQuality(useUsa, true);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
}

test("usa description empty but realtime aqi.chn valid reuses CN index", async () => {
    const result = await run({ description: { usa: "", chn: "" }, aqi: { usa: 0, chn: 88 }, pm25: 60, pm10: 90, obs_time: 1795415760 });
    assert.notEqual(result.metadata.temporarilyUnavailable, true);
    assert.equal(result.index, 88);
    assert.ok(result.categoryIndex > 0);
    assert.ok(result.pollutants.some(p => p.pollutantType === "PM2_5" && p.amount === 60));
});

test("usa description empty and pollutants call (useUsa default) still reuses CN", async () => {
    const result = await run({ description: { usa: "", chn: "" }, aqi: { usa: 0, chn: 42 }, pm25: 30, obs_time: 1795415760 }, true);
    assert.notEqual(result.metadata.temporarilyUnavailable, true);
    assert.equal(result.index, 42);
});

test("aqi.chn invalid but pm25 valid computes CN index from realtime pollutants", async () => {
    const result = await run({ description: { usa: "", chn: "" }, aqi: { usa: 0, chn: 0 }, pm25: 75, obs_time: 1795415760 });
    assert.notEqual(result.metadata.temporarilyUnavailable, true);
    assert.ok(Number.isFinite(result.index) && result.index > 0);
    assert.equal(result.primaryPollutant, "PM2_5");
});

test("no valid aqi.chn/pm25 safely falls back without fabricating zero", async () => {
    const result = await run({ description: { usa: "", chn: "" }, aqi: { usa: 0, chn: 0 }, pm25: -1, obs_time: 1795415760 });
    assert.equal(result.metadata.temporarilyUnavailable, true);
    assert.equal(result.index, undefined);
    assert.deepEqual(result.pollutants, []);
});

test("normal supported location path unchanged", async () => {
    const result = await run({ description: { usa: "Good", chn: "优" }, aqi: { usa: 35, chn: 35 }, pm25: 12, pm10: 20, obs_time: 1795415760 });
    assert.notEqual(result.metadata.temporarilyUnavailable, true);
    assert.equal(result.index, 35);
});
