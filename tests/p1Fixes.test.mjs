import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";

globalThis.$environment = { "surge-version": "test" };
globalThis.$persistentStore = { read: () => null, write: () => true };
globalThis.$argument = {};

const [{ default: ColorfulClouds }, { default: setENV, logLevelIsolationReady, runWithLogLevelContext }, { default: database }, { Console }] = await Promise.all([
    import("../src/class/ColorfulClouds.mjs"),
    import("../src/function/setENV.mjs"),
    import("../src/function/database.mjs"),
    import("@nsnanocat/util"),
]);

beforeEach(() => ColorfulClouds.clearL1Cache());
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const params = { country: "CN", language: "zh-CN", latitude: "22.54", longitude: "114.06" };

function weatherBody() {
    const firstTs = Math.floor(Date.now() / 3600000) * 3600;
    return {
        status: "ok",
        server_time: Math.floor(Date.now() / 1000),
        location: [114.06, 22.54],
        result: {
            realtime: {
                status: "ok", skycon: "CLEAR_DAY", humidity: 0.6, cloudrate: 0.5,
                precipitation: { local: { intensity: 0 } }, pressure: 101000,
                temperature: 22, apparent_temperature: 22, visibility: 10,
                wind: { direction: 90, speed: 3 },
                air_quality: { aqi: { chn: 35, usa: 35 }, pm25: 12, pm10: 20, o3: 40, so2: 5, no2: 10, co: 0.5, description: { chn: "优", usa: "Good" } },
            },
            alert: { status: "ok", content: [] },
            minutely: { status: "ok", description: "未来2小时无降水", precipitation_2h: Array.from({ length: 120 }, () => 0), probability: [0, 0, 0, 0] },
            hourly: { status: "ok", skycon: [{ value: "CLEAR_DAY", datetime: new Date(firstTs * 1000).toISOString() }] },
            daily: { status: "ok", skycon: [{ value: "CLEAR_DAY", date: "2026-12-20T00:00:00+08:00" }] },
        },
    };
}

test("inflightWeathers joiner inherits bundle cacheMeta age instead of ageSec 0", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.caches = undefined;
    let weatherCalls = 0;
    globalThis.fetch = async url => {
        if (String(url).includes("/weather?")) {
            weatherCalls += 1;
            await delay(1600);
            return new Response(JSON.stringify(weatherBody()), { headers: { "Content-Type": "application/json" } });
        }
        return new Response(JSON.stringify({ status: "ok" }), { headers: { "Content-Type": "application/json" } });
    };
    try {
        const a = new ColorfulClouds(params, "test-token", undefined);
        const b = new ColorfulClouds(params, "test-token", undefined);
        const opts = { needRealtime: true, needMinutely: true, needHourly: true, needDaily: true };
        const startedSec = Math.floor(Date.now() / 1000);
        await Promise.all([a.prefetchWeather(opts), b.prefetchWeather(opts)]);
        assert.equal(weatherCalls, 1);
        const current = await b.CurrentWeather();
        const expire = current?.metadata?.expireTime;
        assert.ok(Number.isFinite(expire), "currentWeather expireTime present");
        // 晴天实况满额 300s；bundle 回源耗时约 1.6s，ageSec 应扣减至少 1s，
        // 而非硬编码 0 把 expire 放大回填充时刻 + 300。
        assert.ok(expire <= startedSec + 300, `expire ${expire} must deduct bundle age (started ${startedSec})`);
        const nextHour = await b.Minutely();
        const nhExpire = nextHour?.metadata?.expireTime;
        assert.ok(Number.isFinite(nhExpire), "forecastNextHour expireTime present");
        assert.ok(nhExpire <= startedSec + 300, `nextHour expire ${nhExpire} must deduct bundle age`);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("Console.logLevel is isolated per request context via run()", async () => {
    assert.equal(await logLevelIsolationReady, true, "AsyncLocalStorage isolation installed");
    // 回归：Workers 的 AsyncLocalStorage.enterWith 未实现（生产每请求抛错），
    // 源码不得再调用 enterWith（Node 的 run 内部实现会调它，无法用 stub 模拟）。
    const { readFileSync } = await import("node:fs");
    for (const file of ["../src/function/setENV.mjs", "../src/Hono.js"]) {
        const source = readFileSync(new URL(file, import.meta.url), "utf8");
        assert.ok(!/\.enterWith\s*\(/.test(source), `${file} must not call enterWith`);
    }
    const run = level => runWithLogLevelContext(async () => {
        setENV("iRingo", "WeatherKit", database, { LogLevel: level });
        await delay(level === "DEBUG" ? 30 : 5);
        assert.equal(Console.logLevel, level);
        await delay(level === "DEBUG" ? 5 : 30);
        return Console.logLevel;
    });
    const [debug, warn] = await Promise.all([run("DEBUG"), run("WARN")]);
    assert.equal(debug, "DEBUG", "slow DEBUG request must not be overwritten by concurrent WARN");
    assert.equal(warn, "WARN");
    // 无覆盖请求恢复默认级别，不继承上一个请求的覆盖。
    await runWithLogLevelContext(async () => {
        setENV("iRingo", "WeatherKit", database, {});
        assert.notEqual(Console.logLevel, "DEBUG");
    });
});
