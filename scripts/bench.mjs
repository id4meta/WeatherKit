// 本地微基准：只测纯函数/记忆化路径，不发网络请求。
// 用法：node scripts/bench.mjs
globalThis.$environment = { "surge-version": "bench" };
globalThis.$persistentStore = { read: () => null, write: () => true };
globalThis.$argument = { LogLevel: "OFF" };

const [{ default: setENV }, { default: database }, { default: HonoWorkerAdapter }, { default: ForecastNextHour }, { default: WeatherAlerts }] = await Promise.all([
    import("../src/function/setENV.mjs"),
    import("../src/function/database.mjs"),
    import("../src/class/HonoWorkerAdapter.mjs"),
    import("../src/class/ForecastNextHour.mjs"),
    import("../src/class/WeatherAlerts.mjs"),
]);

function bench(name, iterations, fn) {
    for (let i = 0; i < Math.min(100, iterations); i++) fn(i);
    const start = performance.now();
    for (let i = 0; i < iterations; i++) fn(i);
    const elapsedMs = performance.now() - start;
    console.log(`${name}: ${((elapsedMs * 1000) / iterations).toFixed(2)} µs/op (${iterations} ops, ${elapsedMs.toFixed(1)} ms)`);
}

bench("setENV memoized", 20000, () => setENV("iRingo", "WeatherKit", database));

const routeURL = new URL("https://weatherkit.example.com/api/v3/weather/zh-CN/22.54/114.06?country=CN");
bench("HonoWorkerAdapter.routeRewrite", 20000, () => HonoWorkerAdapter.routeRewrite(routeURL, ""));

const base = 1800000000;
const benchMinutes = Array.from({ length: 120 }, (_, i) => ({
    startTime: base + i * 60,
    precipitationIntensity: i < 30 ? 0.5 : 0,
    perceivedPrecipitationIntensity: i < 30 ? 0.6 : 0,
    precipitationChance: i < 30 ? 80 : 0,
    condition: i < 30 ? "RAIN" : "CLEAR",
}));
bench("ForecastNextHour Minute", 2000, () => ForecastNextHour.Minute(structuredClone(benchMinutes), "未来半小时有雨"));
const benchSummaries = ForecastNextHour.Summary(structuredClone(benchMinutes), "v2");
bench("ForecastNextHour Summary", 2000, () => ForecastNextHour.Summary(structuredClone(benchMinutes), "v2"));
bench("ForecastNextHour Condition", 20000, () => ForecastNextHour.Condition(benchSummaries, "v2"));

const appleAlerts = [{ description: "深圳市气象台发布暴雨黄色预警信号", severity: "MODERATE" }];
const sourceAlerts = [{ description: "暴雨黄色预警", eventName: "暴雨", message: "预计降雨持续", severity: "MODERATE" }];
bench("WeatherAlerts.mergeAlerts", 20000, () => WeatherAlerts.mergeAlerts(structuredClone(appleAlerts), sourceAlerts));
