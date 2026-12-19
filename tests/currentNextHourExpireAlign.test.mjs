import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";

globalThis.$environment = { "surge-version": "test" };
globalThis.$persistentStore = { read: () => null, write: () => true };
globalThis.$argument = { LogLevel: "OFF", Storage: "Argument" };

const { default: ColorfulClouds } = await import("../src/class/ColorfulClouds.mjs");
const { default: ForecastNextHour } = await import("../src/class/ForecastNextHour.mjs");
const { syncCurrentConditionWithNextHour, syncCurrentWithCachedNextHour } = await import("../src/process/Response.mjs");

const now = () => Math.floor(Date.now() / 1000);

function pair({ cwExpire, nhExpire, nhProvider = "彩云天气", forecastEnd, clear = true }) {
    const t = now();
    const cw = {
        conditionCode: "CLOUDY",
        precipitationIntensity: 0,
        perceivedPrecipitationIntensity: 0,
        metadata: { providerName: "彩云天气", readTime: t, expireTime: cwExpire },
    };
    const nh = {
        forecastStart: t - 60,
        forecastEnd: forecastEnd ?? t + 3600,
        minutes: [{ startTime: t - 60, precipitationIntensity: 0, perceivedPrecipitationIntensity: 0, condition: "CLEAR", summaryCondition: "CLEAR", clear: true }],
        summary: [{ startTime: t - 60, clear, condition: clear ? ["CLEAR"] : ["SNOW"], maxCondition: clear ? "CLEAR" : "SNOW" }],
        metadata: { providerName: nhProvider, readTime: t, expireTime: nhExpire },
    };
    return { cw, nh, t };
}

beforeEach(() => ColorfulClouds.clearL1Cache());

test("precipitation next-hour expiration is 120s, clear stays 300s", () => {
    assert.equal(ForecastNextHour.ExpirationInterval, 120);
    assert.equal(ForecastNextHour.ClearExpirationInterval, 300);
});

test("expireTime aligns both ways to the earlier value when cache ages differ", () => {
    const t = now();
    const { cw, nh } = pair({ cwExpire: t + 200, nhExpire: t + 140 });
    assert.equal(syncCurrentConditionWithNextHour(cw, nh), true);
    assert.equal(cw.metadata.expireTime, t + 140);
    assert.equal(nh.metadata.expireTime, t + 140);

    const second = pair({ cwExpire: t + 90, nhExpire: t + 200 });
    assert.equal(syncCurrentConditionWithNextHour(second.cw, second.nh), true);
    assert.equal(second.cw.metadata.expireTime, t + 90);
    assert.equal(second.nh.metadata.expireTime, t + 90);
});

test("alignment respects now+30 floor capped by forecastEnd", () => {
    const t = now();
    const { cw, nh } = pair({ cwExpire: t + 10, nhExpire: t + 20, forecastEnd: t + 15 });
    assert.equal(syncCurrentConditionWithNextHour(cw, nh), true);
    assert.equal(cw.metadata.expireTime, t + 15);
    assert.equal(nh.metadata.expireTime, t + 15);

    const floored = pair({ cwExpire: t + 5, nhExpire: t + 25 });
    assert.equal(syncCurrentConditionWithNextHour(floored.cw, floored.nh), true);
    assert.ok(floored.cw.metadata.expireTime >= t + 30);
    assert.equal(floored.cw.metadata.expireTime, floored.nh.metadata.expireTime);
});

test("apple passthrough next hour is not aligned", () => {
    const t = now();
    const { cw, nh } = pair({ cwExpire: t + 200, nhExpire: t + 140, nhProvider: "Apple Weather" });
    assert.equal(syncCurrentConditionWithNextHour(cw, nh), false);
    assert.equal(cw.metadata.expireTime, t + 200);
    assert.equal(nh.metadata.expireTime, t + 140);
});

test("currentWeather-only request is corrected from L1 snowy minutely snapshot without network", async () => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    const t = now();
    globalThis.fetch = async () => {
        fetchCalls++;
        return new Response(JSON.stringify({
                status: "ok",
                server_time: t,
                location: [114.06, 22.54],
                result: {
                    minutely: {
                        status: "ok",
                        description: "未来2小时有雪",
                        precipitation_2h: Array.from({ length: 120 }, () => 5),
                        probability: [0.9, 0.9, 0.9, 0.9],
                    },
                },
            }));
    };
    try {
        const params = { country: "CN", language: "zh-CN", latitude: 22.54, longitude: 114.06, version: "v2" };
        const first = new ColorfulClouds(params, "test-token");
        const built = await first.Minutely();
        assert.ok(built?.summary?.some(item => item.clear === false));
        const callsAfterPrime = fetchCalls;
        assert.ok(callsAfterPrime > 0);

        // 新实例同坐标：仅靠 L1 快照扶正，不再回源。
        const second = new ColorfulClouds(params, "test-token");
        for (const cloudy of ["CLOUDY", "OVERCAST"]) {
            const cw = {
                conditionCode: cloudy,
                precipitationIntensity: 0,
                perceivedPrecipitationIntensity: 0,
                metadata: { providerName: "彩云天气", readTime: t, expireTime: t + 300 },
            };
            assert.equal(await syncCurrentWithCachedNextHour(cw, second), true);
            assert.equal(cw.conditionCode, "SNOW");
            assert.ok(cw.precipitationIntensity > 0);
            assert.equal("forecastNextHour" in cw, false);
        }
        assert.equal(fetchCalls, callsAfterPrime, "peek must not hit network");

        // 无快照坐标：跳过不阻塞、不回源。
        const elsewhere = new ColorfulClouds({ ...params, latitude: 31.23, longitude: 121.47 }, "test-token");
        const cw = { conditionCode: "CLOUDY", metadata: { providerName: "彩云天气", readTime: t, expireTime: t + 300 } };
        assert.equal(await syncCurrentWithCachedNextHour(cw, elsewhere), false);
        assert.equal(cw.conditionCode, "CLOUDY");
        assert.equal(fetchCalls, callsAfterPrime);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

function startStopPair(rainInSec) {
    const t = now();
    const cw = {
        conditionCode: "CLOUDY",
        precipitationIntensity: 0,
        perceivedPrecipitationIntensity: 0,
        metadata: { providerName: "彩云天气", readTime: t, expireTime: t + 300 },
    };
    const nh = {
        forecastStart: t - 60,
        forecastEnd: t + 3600,
        minutes: [{ startTime: t - 60, precipitationIntensity: 0, perceivedPrecipitationIntensity: 0, condition: "CLEAR", summaryCondition: "CLEAR", clear: true }],
        summary: [
            { startTime: t - 60, endTime: t + rainInSec, clear: true, condition: ["CLEAR"], maxCondition: "CLEAR" },
            { startTime: t + rainInSec, endTime: t + rainInSec + 600, clear: false, condition: ["RAIN"], maxCondition: "RAIN" },
        ],
        metadata: { providerName: "彩云天气", readTime: t, expireTime: t + 300 },
    };
    return { cw, nh, t };
}

test("START_STOP rain in 60s: no early flip, both expires tighten to rain start", () => {
    const { cw, nh, t } = startStopPair(60);
    assert.equal(syncCurrentConditionWithNextHour(cw, nh), true);
    assert.equal(cw.conditionCode, "CLOUDY");
    assert.equal(cw.metadata.expireTime, t + 60);
    assert.equal(nh.metadata.expireTime, t + 60);
});

test("START_STOP rain in 10s: expire floor now+30 protects against refetch storm", () => {
    const { cw, nh, t } = startStopPair(10);
    assert.equal(syncCurrentConditionWithNextHour(cw, nh), true);
    assert.equal(cw.conditionCode, "CLOUDY");
    assert.ok(cw.metadata.expireTime >= t + 30);
    assert.equal(cw.metadata.expireTime, nh.metadata.expireTime);
});

test("rain in 10 minutes: expire stays expireBase+120", () => {
    const { cw, nh, t } = startStopPair(600);
    assert.equal(syncCurrentConditionWithNextHour(cw, nh), true);
    assert.equal(cw.conditionCode, "CLOUDY");
    assert.equal(cw.metadata.expireTime, t + 120);
    assert.equal(nh.metadata.expireTime, t + 120);
});
