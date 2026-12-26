import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { Console } from "@nsnanocat/util";
import setENV, { runWithLogLevelContext } from "../src/function/setENV.mjs";
import database from "../src/function/database.mjs";
import { matchCacheWithTimeout } from "../src/function/runtimeGuards.mjs";
import ColorfulClouds from "../src/class/ColorfulClouds.mjs";
import QWeather from "../src/class/QWeather.mjs";
import { aggregateHighlights } from "../src/class/Highlights.mjs";
import { InjectAirQuality } from "../src/process/Response.mjs";
import { protocolSkip } from "./protocolAvailability.mjs";

beforeEach(() => {
    ColorfulClouds.clearL1Cache();
    QWeather.clearAirCurrentL1Cache();
    QWeather.clearHistoricalAirCache();
    QWeather.clearWeatherAlertCache();
});

test("setENV WARN silences Console.info while keeping Console.warn and isolating DEBUG context", { skip: protocolSkip }, async () => {
    const logs = [];
    const origLog = console.log;
    console.log = (...args) => logs.push(args.join(" "));
    try {
        await runWithLogLevelContext(async () => {
            setENV("iRingo", "WeatherKit", database, { LogLevel: "WARN" });
            Console.info("should-be-silenced");
            Console.warn("should-appear-warn");
            Console.debug("should-be-silenced-debug");
        });
        assert.equal(logs.some(line => line.includes("should-be-silenced")), false);
        assert.equal(logs.some(line => line.includes("should-appear-warn")), true);
        assert.equal(logs.some(line => line.includes("should-be-silenced-debug")), false);

        logs.length = 0;
        await runWithLogLevelContext(async () => {
            setENV("iRingo", "WeatherKit", database, { LogLevel: "DEBUG" });
            Console.debug("isolated-debug-line");
        });
        assert.equal(logs.some(line => line.includes("isolated-debug-line")), true);

        logs.length = 0;
        await runWithLogLevelContext(async () => {
            setENV("iRingo", "WeatherKit", database, { LogLevel: "WARN" });
            Console.debug("must-not-leak-debug");
        });
        assert.equal(logs.some(line => line.includes("must-not-leak-debug")), false);
    } finally {
        console.log = origLog;
    }
});

test("prefetchWeather(00:00 CST) serves ForecastHourly(274, prev day 22:00 CST) with zero extra /hourly fetches", async () => {
    const origFetch = globalThis.fetch;
    const origCaches = globalThis.caches;
    globalThis.caches = undefined;
    const cstNow = new Date(Date.now() + 8 * 3600 * 1000);
    const dayStart = Math.floor(Date.UTC(cstNow.getUTCFullYear(), cstNow.getUTCMonth(), cstNow.getUTCDate() - 1) / 1000) - 8 * 3600;
    const appleStart = dayStart - 2 * 3600;
    const makeHourly = startSec => {
        const hours = Array.from({ length: 273 }, (_, i) => new Date((startSec + i * 3600) * 1000).toISOString());
        return {
            status: "ok",
            skycon: hours.map(datetime => ({ datetime, value: "CLEAR_DAY" })),
            temperature: hours.map(datetime => ({ datetime, value: 20 })),
            apparent_temperature: hours.map(datetime => ({ datetime, value: 20 })),
            humidity: hours.map(datetime => ({ datetime, value: 0.5 })),
            cloudrate: hours.map(datetime => ({ datetime, value: 0.1 })),
            precipitation: hours.map(datetime => ({ datetime, value: 0, probability: 0 })),
            pressure: hours.map(datetime => ({ datetime, value: 101300 })),
            visibility: hours.map(datetime => ({ datetime, value: 10 })),
            wind: hours.map(datetime => ({ datetime, speed: 2, direction: 90 })),
            air_quality: { aqi: hours.map(datetime => ({ datetime, value: { chn: 30, usa: 30 } })) },
        };
    };
    const weatherBody = {
        status: "ok",
        server_time: Math.floor(Date.now() / 1000),
        result: {
            realtime: { status: "ok", skycon: "CLEAR_DAY", temperature: 20, humidity: 0.5, cloudrate: 0.1, pressure: 101300, visibility: 10, wind: { speed: 2, direction: 90 }, precipitation: { local: { intensity: 0 } } },
            hourly: makeHourly(dayStart),
            daily: { status: "ok", skycon: Array.from({ length: 11 }, (_, i) => ({ date: new Date((dayStart + i * 86400) * 1000).toISOString(), value: "CLEAR_DAY" })) },
        },
    };
    let hourlyFetches = 0;
    globalThis.fetch = async url => {
        const href = String(url);
        if (href.includes("/hourly?")) hourlyFetches++;
        if (href.includes("/weather?")) return new Response(JSON.stringify(weatherBody), { headers: { "Content-Type": "application/json" } });
        return new Response(JSON.stringify(weatherBody), { headers: { "Content-Type": "application/json" } });
    };
    try {
        const cc = new ColorfulClouds({ country: "CN", language: "zh-CN", latitude: 28.23, longitude: 112.94, version: "v3" }, "test-token");
        await cc.prefetchWeather({ begin: dayStart, needHourly: true, needDaily: false, needRealtime: true });
        await cc.ForecastHourly(274, appleStart);
        assert.equal(hourlyFetches, 0, "ForecastHourly starting 2h before dayStart must reuse prefetched hourly cache");
    } finally {
        globalThis.fetch = origFetch;
        globalThis.caches = origCaches;
    }
});

test("matchCacheWithTimeout degrades cleanly to undefined when cache.match stalls", async () => {
    const started = Date.now();
    const res = await matchCacheWithTimeout({ match: () => new Promise(() => {}) }, new Request("https://cache.internal/test"), 50);
    assert.equal(res, undefined);
    assert.ok(Date.now() - started < 500);
});

test("InjectAirQuality keeps real-time QWeather AQ and metadata timestamps when InjectComparison stalls", async () => {
    const expireTime = Math.floor(Date.now() / 1000) + 600;
    const readTime = Math.floor(Date.now() / 1000);
    const reportedTime = readTime - 120;
    const origGetGrid = QWeather.GetLocationsGrid;
    QWeather.GetLocationsGrid = async () => new Promise(() => {});
    const settings = {
        DataSets: ["airQuality"],
        AirQuality: {
            Current: {
                Pollutants: { Provider: "QWeather", Units: { Replace: ["HJ6332012"], Mode: "Force_ugm3" } },
                Index: { Provider: "QWeather", Replace: ["HJ6332012"], ForceCNPrimaryPollutants: true },
            },
            Comparison: { ReplaceWhenCurrentChange: false, Yesterday: { PollutantsProvider: "QWeather", IndexProvider: "QWeather" } },
        },
    };
    const enviroments = {
        qWeather: {
            latitude: 28.23,
            longitude: 112.94,
            CurrentAirQuality: async () => ({
                metadata: { providerName: "和风天气", sourceType: "STATION", expireTime, readTime, reportedTime, temporarilyUnavailable: false },
                index: 55,
                categoryIndex: 2,
                scale: "HJ6332012",
                isSignificant: true,
                primaryPollutant: "PM2_5",
                pollutants: [{ pollutantType: "PM2_5", amount: 38, units: "MICROGRAMS_PER_CUBIC_METER" }],
                previousDayComparison: "UNKNOWN",
            }),
            YesterdayAirQuality: async () => new Promise(() => {}),
        },
    };
    const appleAQ = {
        metadata: { providerName: "Apple", sourceType: "STATION", expireTime: expireTime + 3600, temporarilyUnavailable: false },
        index: 40,
        categoryIndex: 1,
        scale: "HJ6332012",
        pollutants: [],
        previousDayComparison: "UNKNOWN",
    };
    try {
        const started = Date.now();
        const result = await InjectAirQuality(appleAQ, settings, {}, enviroments);
        const elapsed = Date.now() - started;
        assert.ok(elapsed < 1500, `InjectComparison must time out around 800ms, took ${elapsed}ms`);
        assert.equal(result.index, 55);
        assert.equal(result.metadata.providerName, "AeroMetric");
        assert.equal(result.metadata.expireTime, expireTime);
        assert.equal(result.metadata.readTime, readTime);
        assert.equal(result.metadata.reportedTime, reportedTime);
    } finally {
        QWeather.GetLocationsGrid = origGetGrid;
    }
});

test("HistoricalAir trips 10-minute circuit breaker on 403 and skips subsequent upstream calls", async () => {
    const origFetch = globalThis.fetch;
    const origCaches = globalThis.caches;
    globalThis.caches = undefined;
    let calls = 0;
    globalThis.fetch = async () => {
        calls++;
        return new Response("Forbidden", { status: 403 });
    };
    try {
        const qw = new QWeather({ country: "CN", language: "zh-CN", latitude: 28.23, longitude: 112.94, version: "v3" }, "test-token");
        await qw.YesterdayAirQuality({ id: "101250101", iso: "CN" });
        await qw.YesterdayAirQuality({ id: "101250101", iso: "CN" });
        assert.equal(calls, 1, "403 must open historicalAir circuit breaker");
    } finally {
        globalThis.fetch = origFetch;
        globalThis.caches = origCaches;
    }
});

test("WeatherAlert caches 2xx responses and skips caching on non-2xx", async () => {
    const origFetch = globalThis.fetch;
    const origCaches = globalThis.caches;
    globalThis.caches = undefined;
    let calls = 0;
    try {
        globalThis.fetch = async () => {
            calls++;
            return new Response("err", { status: 503 });
        };
        await new QWeather({ country: "CN", language: "zh-CN", latitude: 28.23, longitude: 112.94, version: "v3" }, "k").WeatherAlert();
        await new QWeather({ country: "CN", language: "zh-CN", latitude: 28.23, longitude: 112.94, version: "v3" }, "k").WeatherAlert();
        assert.equal(calls, 2, "non-2xx must not be cached");

        calls = 0;
        globalThis.fetch = async () => {
            calls++;
            return new Response(JSON.stringify({ metadata: { tag: "t" }, alerts: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
        };
        await new QWeather({ country: "CN", language: "zh-CN", latitude: 28.23, longitude: 112.94, version: "v3" }, "k").WeatherAlert();
        await new QWeather({ country: "CN", language: "zh-CN", latitude: 28.23, longitude: 112.94, version: "v3" }, "k").WeatherAlert();
        assert.equal(calls, 1, "2xx empty alerts must be negative-cached for 60s");
    } finally {
        globalThis.fetch = origFetch;
        globalThis.caches = origCaches;
    }
});

test("Highlights formats midnight as 00:00 and falls back on invalid timezone", () => {
    const midnightUtc = Date.UTC(2026, 11, 21, 16, 0, 0) / 1000; // 2026-12-22 00:00 Asia/Shanghai
    const hours = [{ forecastStart: midnightUtc, precipitationChance: 80, precipitationAmount: 2, conditionCode: "Rain" }];
    const items = aggregateHighlights(hours, { nowSec: midnightUtc - 3600, timeZone: "Invalid/Zone" });
    assert.equal(items.length, 1);
    assert.ok(items[0].summary.includes("00:00"), `midnight must format as 00:00, got ${items[0].summary}`);
    assert.equal(items[0].summary.includes("24:00"), false);
});

test("isWorkersRuntime skips cross-request airCurrentInflight sharing", async () => {
    const origFetch = globalThis.fetch;
    const origCaches = globalThis.caches;
    const origNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", { value: { userAgent: "Cloudflare-Workers" }, configurable: true });
    globalThis.caches = undefined;
    const okBody = { metadata: { tag: "t" }, indexes: [{ code: "cn-mee", aqi: 50 }], pollutants: [{ code: "pm25", concentration: { value: 35 } }] };
    let calls = 0;
    globalThis.fetch = async () => {
        calls++;
        await new Promise(resolve => setTimeout(resolve, 30));
        return new Response(JSON.stringify(okBody), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    try {
        const params = { country: "CN", language: "zh-CN", latitude: 28.23, longitude: 112.94, version: "v3" };
        await Promise.all([
            new QWeather(params, "k").CurrentAirQuality(),
            new QWeather(params, "k").CurrentAirQuality(),
        ]);
        assert.equal(calls, 2, "Workers runtime must not share cross-request inflight I/O promises");
    } finally {
        globalThis.fetch = origFetch;
        globalThis.caches = origCaches;
        if (origNavigatorDesc) Object.defineProperty(globalThis, "navigator", origNavigatorDesc);
        else delete globalThis.navigator;
    }
});
