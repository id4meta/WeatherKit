import assert from "node:assert/strict";
import test from "node:test";
import AirQuality from "../src/class/AirQuality.mjs";
import { InjectAirQuality } from "../src/process/Response.mjs";

const NOW_SEC = 1_798_500_000;

const baseSettings = (overrides = {}) => ({
    AirQuality: {
        Current: {
            Pollutants: {
                Provider: "QWeather",
                Units: { Replace: ["HJ6332012"], Mode: "Force_ugm3", ...overrides.units },
            },
            Index: { Replace: ["HJ6332012"], Provider: "QWeather", ForceCNPrimaryPollutants: true, ...overrides.index },
        },
        Comparison: {
            ReplaceWhenCurrentChange: false,
            Yesterday: { PollutantsProvider: "QWeather", IndexProvider: "QWeather" },
            ...overrides.comparison,
        },
    },
});

const qweatherAQ = (overrides = {}) => ({
    metadata: {
        providerName: "和风天气",
        sourceType: "STATION",
        temporarilyUnavailable: false,
        latitude: 23.13,
        longitude: 113.264,
        expireTime: NOW_SEC + 3600,
        readTime: NOW_SEC,
        reportedTime: NOW_SEC - 300,
        ...overrides.metadata,
    },
    scale: "HJ6332012",
    index: 62,
    categoryIndex: 2,
    primaryPollutant: "PM2_5",
    isSignificant: true,
    pollutants: [
        { pollutantType: "PM2_5", amount: 44, units: "MICROGRAMS_PER_CUBIC_METER" },
        { pollutantType: "OZONE", amount: 50, units: "PARTS_PER_BILLION" },
    ],
    previousDayComparison: "UNKNOWN",
    ...overrides,
});

async function run(original, { aqFactory = qweatherAQ, yesterday = null, settings = baseSettings() } = {}) {
    let currentCalls = 0;
    let yesterdayCalls = 0;
    const qWeather = {
        latitude: 23.13,
        longitude: 113.264,
        CurrentAirQuality: async () => {
            currentCalls++;
            return aqFactory();
        },
        getPrefetchedYesterdayAirQuality: yesterday
            ? () => {
                  yesterdayCalls++;
                  return Promise.resolve(yesterday);
              }
            : undefined,
    };
    const result = await InjectAirQuality(original, settings, {}, { country: "CN", qWeather, colorfulClouds: {} });
    return { result, currentCalls, yesterdayCalls };
}

test("CN force QWeather: Apple unavailable shell resets bogus SAME previousDayComparison and replaces with pure QWeather", async () => {
    const shell = {
        metadata: { providerName: "Apple", temporarilyUnavailable: true, shellOnly: true },
        pollutants: [],
        previousDayComparison: "SAME",
    };
    const yesterday = {
        metadata: { providerName: "和风天气", temporarilyUnavailable: false },
        categoryIndex: 1,
    };
    const { result, currentCalls, yesterdayCalls } = await run(shell, { yesterday });
    assert.ok(currentCalls >= 1, "QWeather CurrentAirQuality must be called");
    assert.equal(yesterdayCalls, 1, "unavailable Apple shell must reset bogus SAME and compute QWeather comparison");
    assert.equal(result.index, 62);
    assert.equal(result.categoryIndex, 2);
    assert.equal(result.scale, "HJ6332012");
    assert.equal(result.metadata.temporarilyUnavailable, false);
    assert.equal(result.metadata.providerName, "AeroMetric");
    assert.equal(result.metadata.shellOnly, undefined);
    assert.equal(result.isSignificant, true);
    assert.equal(result.previousDayComparison, "WORSE");
    assert.ok(result.pollutants.some(p => p.pollutantType === "PM2_5" && p.amount === 44 && p.units === "MICROGRAMS_PER_CUBIC_METER"));
});

test("CN force QWeather: Apple non-empty pollutants + mismatched scale resets previousDayComparison and strips residual fields", async () => {
    const original = {
        metadata: { providerName: "Apple", temporarilyUnavailable: false, residualField: "x", providerLogo: "https://example.invalid/logo.png" },
        scale: "EPA_NowCast.2",
        index: 99,
        categoryIndex: 3,
        primaryPollutant: "OZONE",
        isSignificant: false,
        pollutants: [{ pollutantType: "OZONE", amount: 1, units: "PARTS_PER_BILLION" }],
        previousDayComparison: "SAME",
        residualTopLevel: true,
    };
    const yesterday = {
        metadata: { providerName: "和风天气", temporarilyUnavailable: false },
        categoryIndex: 3,
    };
    const { result, currentCalls, yesterdayCalls } = await run(original, { yesterday });
    assert.ok(currentCalls >= 1);
    assert.equal(yesterdayCalls, 1, "scale mismatch must reset Apple previousDayComparison and run QWeather comparison");
    assert.equal(result.index, 62);
    assert.equal(result.categoryIndex, 2);
    assert.equal(result.scale, "HJ6332012");
    assert.equal(result.primaryPollutant, "PM2_5");
    assert.equal(result.metadata.temporarilyUnavailable, false);
    assert.equal(result.metadata.residualField, undefined);
    assert.equal(result.metadata.providerLogo, undefined);
    assert.equal(result.residualTopLevel, undefined);
    assert.equal(result.isSignificant, true);
    assert.equal(result.previousDayComparison, "BETTER");
});

test("CN force QWeather: pureQWeather runs ConvertPollutants for Force_ugm3 (ppb -> ug/m3) and Force_US_ppb", async () => {
    const original = {
        metadata: { providerName: "Apple", temporarilyUnavailable: false },
        scale: "HJ6332012",
        index: 50,
        categoryIndex: 1,
        pollutants: [],
        previousDayComparison: "SAME",
    };

    const { result: ugm3Result, currentCalls: calls1 } = await run(original, {
        settings: baseSettings({ units: { Replace: ["HJ6332012"], Mode: "Force_ugm3" } }),
    });
    assert.ok(calls1 >= 1);
    const o3Ugm3 = ugm3Result.pollutants.find(p => p.pollutantType === "OZONE");
    assert.ok(o3Ugm3, "OZONE pollutant must be present");
    assert.equal(o3Ugm3.units, "MICROGRAMS_PER_CUBIC_METER");
    const expectedO3 = 50 * AirQuality.Config.STP_ConversionFactors.US.OZONE;
    assert.ok(Math.abs(o3Ugm3.amount - expectedO3) < 0.01, `expected OZONE ~${expectedO3.toFixed(2)} ug/m3, got ${o3Ugm3.amount}`);
    // Matching scale + valid Apple metadata + ReplaceWhenCurrentChange=false keeps Apple SAME
    assert.equal(ugm3Result.previousDayComparison, "SAME");

    const { result: ppbResult, currentCalls: calls2 } = await run(original, {
        aqFactory: () =>
            qweatherAQ({
                pollutants: [{ pollutantType: "NO2", amount: 94.0236, units: "MICROGRAMS_PER_CUBIC_METER" }],
            }),
        settings: baseSettings({ units: { Replace: ["HJ6332012"], Mode: "Force_US_ppb" } }),
    });
    assert.ok(calls2 >= 1);
    const no2Ppb = ppbResult.pollutants.find(p => p.pollutantType === "NO2");
    assert.equal(no2Ppb.units, "PARTS_PER_BILLION");
    assert.ok(Math.abs(no2Ppb.amount - 50) < 0.05, `expected NO2 ~50 ppb, got ${no2Ppb.amount}`);
});

test("CN force QWeather: original === undefined builds complete pure QWeather AQ with comparison and converted pollutants", async () => {
    const yesterday = {
        metadata: { providerName: "和风天气", temporarilyUnavailable: false },
        categoryIndex: 2,
    };
    const { result, currentCalls, yesterdayCalls } = await run(undefined, { yesterday });
    assert.ok(currentCalls >= 1);
    assert.equal(yesterdayCalls, 1);
    assert.equal(result.index, 62);
    assert.equal(result.categoryIndex, 2);
    assert.equal(result.scale, "HJ6332012");
    assert.equal(result.metadata.temporarilyUnavailable, false);
    assert.equal(result.metadata.latitude, 23.13);
    assert.equal(result.metadata.longitude, 113.264);
    assert.equal(result.previousDayComparison, "SAME");
    const o3 = result.pollutants.find(p => p.pollutantType === "OZONE");
    assert.equal(o3.units, "MICROGRAMS_PER_CUBIC_METER");
});

test("CN force QWeather: QWeather failure falls back to valid Apple AQ and still computes comparison from Apple AQ", async () => {
    const appleValid = {
        metadata: { providerName: "Apple", sourceType: "STATION", temporarilyUnavailable: false, expireTime: NOW_SEC + 1800 },
        scale: "HJ6332012",
        index: 45,
        categoryIndex: 1,
        primaryPollutant: "PM2_5",
        isSignificant: false,
        pollutants: [{ pollutantType: "PM2_5", amount: 30, units: "MICROGRAMS_PER_CUBIC_METER" }],
        previousDayComparison: "UNKNOWN",
    };
    const yesterday = {
        metadata: { providerName: "和风天气", temporarilyUnavailable: false },
        categoryIndex: 2,
    };
    const { result, currentCalls, yesterdayCalls } = await run(appleValid, {
        aqFactory: () => ({ metadata: { providerName: "和风天气", temporarilyUnavailable: true } }),
        yesterday,
    });
    assert.ok(currentCalls >= 1);
    assert.equal(yesterdayCalls, 1, "fallback comparison must use valid Apple AQ scale/categoryIndex");
    assert.equal(result.index, 45);
    assert.equal(result.categoryIndex, 1);
    assert.equal(result.scale, "HJ6332012");
    assert.equal(result.previousDayComparison, "BETTER");
    assert.equal(result.metadata.temporarilyUnavailable, false);

    // When Apple already has a valid comparison and QWeather fails, returns original reference untouched
    const appleComplete = { ...appleValid, previousDayComparison: "SAME" };
    const { result: untouched, currentCalls: calls2 } = await run(appleComplete, {
        aqFactory: () => ({ metadata: { providerName: "和风天气", temporarilyUnavailable: true } }),
    });
    assert.ok(calls2 >= 1);
    assert.equal(untouched, appleComplete, "complete Apple AQ must stay referentially untouched when QWeather fails");
});

test("CN force QWeather: non-HJ6332012 pureQWeather does not unconditionally force isSignificant=true", async () => {
    const original = {
        metadata: { providerName: "Apple", temporarilyUnavailable: false },
        scale: "EPA_NowCast",
        index: 30,
        categoryIndex: 1,
        pollutants: [],
        previousDayComparison: "SAME",
    };
    const { result, currentCalls } = await run(original, {
        aqFactory: () =>
            qweatherAQ({
                scale: "EPA_NowCast",
                index: 35,
                categoryIndex: 1,
                isSignificant: false,
                pollutants: [{ pollutantType: "PM2_5", amount: 8, units: "MICROGRAMS_PER_CUBIC_METER" }],
            }),
    });
    assert.ok(currentCalls >= 1);
    assert.equal(result.scale, "EPA_NowCast");
    assert.equal(result.isSignificant, false, "non-HJ6332012 pureQWeather must preserve isSignificant=false");
});
