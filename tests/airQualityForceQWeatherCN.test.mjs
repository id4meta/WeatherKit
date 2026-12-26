import assert from "node:assert/strict";
import test from "node:test";
import { InjectAirQuality } from "../src/process/Response.mjs";

const Settings = {
    AirQuality: {
        Current: {
            Pollutants: { Provider: "QWeather", Units: { Replace: ["HJ6332012"], Mode: "Force_ugm3" } },
            Index: { Replace: ["HJ6332012"], Provider: "QWeather", ForceCNPrimaryPollutants: true },
        },
        Comparison: { ReplaceWhenCurrentChange: false, Yesterday: { PollutantsProvider: "QWeather", IndexProvider: "QWeather" } },
    },
};

const qweatherAQ = () => ({
    metadata: { providerName: "QWeather", temporarilyUnavailable: false, latitude: 23.13, longitude: 113.264, expireTime: "2026-12-26T09:00:00Z", readTime: "2026-12-26T08:00:00Z", reportedTime: "2026-12-26T08:00:00Z" },
    scale: "HJ6332012",
    index: 62,
    categoryIndex: 2,
    primaryPollutant: "PM2_5",
    isSignificant: true,
    pollutants: [{ pollutantType: "PM2_5", amount: 44, units: "µg/m³" }],
    previousDayComparison: "UNKNOWN",
});

async function run(original) {
    let calls = 0;
    const qWeather = { CurrentAirQuality: async () => { calls++; return qweatherAQ(); } };
    const result = await InjectAirQuality(original, Settings, {}, { country: "CN", qWeather, colorfulClouds: {} });
    return { result, calls };
}

test("CN force QWeather: Apple empty shell replaced by pure QWeather airQuality", async () => {
    const shell = { metadata: { providerName: "Apple", temporarilyUnavailable: true, shellOnly: true }, pollutants: [], previousDayComparison: "SAME" };
    const { result } = await run(shell);
    assert.equal(result.index, 62);
    assert.equal(result.categoryIndex, 2);
    assert.equal(result.scale, "HJ6332012");
    assert.equal(result.metadata.temporarilyUnavailable, false);
    assert.equal(result.metadata.shellOnly, undefined);
    assert.equal(result.isSignificant, true);
    assert.ok(result.pollutants.some(p => p.pollutantType === "PM2_5" && p.amount === 44));
});

test("CN force QWeather: Apple non-empty pollutants + unknown scale/residual fields replaced", async () => {
    const original = {
        metadata: { providerName: "Apple", temporarilyUnavailable: false, residualField: "x", providerLogo: "https://example.invalid/logo.png" },
        scale: "UNKNOWN_SCALE",
        index: 999,
        categoryIndex: 9,
        primaryPollutant: "O3",
        isSignificant: false,
        pollutants: [{ pollutantType: "O3", amount: 1, units: "ppb" }],
        previousDayComparison: "SAME",
        residualTopLevel: true,
    };
    const { result } = await run(original);
    assert.equal(result.index, 62);
    assert.equal(result.categoryIndex, 2);
    assert.equal(result.scale, "HJ6332012");
    assert.equal(result.primaryPollutant, "PM2_5");
    assert.equal(result.metadata.temporarilyUnavailable, false);
    assert.equal(result.metadata.residualField, undefined);
    assert.equal(result.metadata.providerLogo, undefined);
    assert.equal(result.residualTopLevel, undefined);
    assert.equal(result.isSignificant, true);
    assert.deepEqual(result.pollutants.map(p => p.pollutantType), ["PM2_5"]);
});
