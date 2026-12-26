import assert from "node:assert/strict";
import test from "node:test";
import { protocolSkip } from "./protocolAvailability.mjs";

globalThis.$environment = { "surge-version": "test" };
globalThis.$persistentStore = { read: () => null, write: () => true };
globalThis.$argument = { LogLevel: "OFF", Storage: "Argument" };

const [{ Response }, { default: ColorfulClouds }, { default: setENV }, { default: database }] = await Promise.all([
    import("../src/process/Response.mjs"),
    import("../src/class/ColorfulClouds.mjs"),
    import("../src/function/setENV.mjs"),
    import("../src/function/database.mjs"),
]);

// 第 83 轮微调：setENV 持久化检查仅看 Settings 键，Caches/Configs 键不禁用记忆化。
test("setENV memoization ignores persistent Caches and Configs keys but honors Settings key", () => {
    let reads = 0;
    const counted = new Proxy(database, {
        get(target, prop, receiver) {
            reads++;
            return Reflect.get(target, prop, receiver);
        },
        ownKeys(target) {
            reads++;
            return Reflect.ownKeys(target);
        },
        getOwnPropertyDescriptor(target, prop) {
            reads++;
            return Reflect.getOwnPropertyDescriptor(target, prop);
        },
    });
    globalThis.$argument = undefined;
    globalThis.$persistentStore = { read: () => null, write: () => true };
    const first = setENV("iRingo", "WeatherKit", counted);
    const firstReads = reads;
    assert.ok(firstReads > 0, `first call must read database, got ${firstReads}`);

    // 仅 Caches/Configs 键存在：仍命中快速路径，零读取 database。
    globalThis.$persistentStore = {
        read: key => (key === "iRingo" ? JSON.stringify({ WeatherKit: { Caches: { stale: true }, Configs: { stale: true } } }) : null),
        write: () => true,
    };
    const second = setENV("iRingo", "WeatherKit", counted);
    assert.equal(reads, firstReads, "Caches/Configs keys must not disable memoization");
    assert.deepEqual(second.Settings, first.Settings);
    assert.deepEqual(second.Caches, {});

    // Settings 键存在：绕过快速路径，重新解析。
    globalThis.$persistentStore = {
        read: key => (key === "iRingo" ? JSON.stringify({ WeatherKit: { Settings: { LogLevel: "DEBUG" } } }) : key === "@iRingo.WeatherKit.Settings" ? JSON.stringify({ LogLevel: "DEBUG" }) : null),
        write: () => true,
    };
    setENV("iRingo", "WeatherKit", counted);
    assert.ok(reads > firstReads, "Settings key must bypass the fast path");
    globalThis.$persistentStore = { read: () => null, write: () => true };
});

// 第 83 轮微调：restOfDayForecast 保持苹果原样，不注入供应商全天统计；
// 当日预报本体仍按供应商值合并。
test("forecastDaily keeps Apple restOfDayForecast untouched while merging provider day", async t => {
    const time = 1800000000;
    const metadata = { providerName: "Apple", latitude: 22.54, longitude: 114.06, readTime: time, temporarilyUnavailable: false };
    globalThis.$argument = {
        LogLevel: "OFF",
        Storage: "Argument",
        DataSets: ["forecastDaily"],
        Weather: { Provider: "ColorfulClouds", Replace: ["CN"] },
    };
    globalThis.$persistentStore = { read: () => null, write: () => true };
    globalThis.$httpClient = { get: () => assert.fail("unexpected real provider request") };
    t.mock.method(ColorfulClouds.prototype, "Daily", async () => ({
        metadata: { providerName: "彩云天气", temporarilyUnavailable: false },
        days: [{ forecastStart: time, conditionCode: "RAIN", temperatureMax: 30, temperatureMin: 22, precipitationChance: 80 }],
    }));
    const apple = {
        forecastDaily: {
            metadata,
            days: [
                {
                    forecastStart: time,
                    conditionCode: "CLEAR",
                    temperatureMax: 20,
                    restOfDayForecast: { forecastStart: time + 3600, forecastEnd: time + 86400, conditionCode: "CLEAR", temperatureMax: 20, precipitationChance: 0, cloudCover: 0.1 },
                },
            ],
        },
    };
    const request = {
        method: "GET",
        headers: { "User-Agent": "WeatherKit_Weather_macOS_Version_27.3" },
        url: "https://weatherkit.apple.com/api/v3/weather/zh-Hans/22.54/114.06?country=CN&dataSets=forecastDaily",
    };
    const response = { status: 200, headers: { "Content-Type": "application/json; charset=utf-8" }, body: JSON.stringify(apple) };
    const body = JSON.parse((await Response(request, response)).body);
    assert.equal(body.forecastDaily.days[0].conditionCode, "RAIN");
    assert.equal(body.forecastDaily.days[0].temperatureMax, 30);
    assert.deepEqual(body.forecastDaily.days[0].restOfDayForecast, {
        forecastStart: time + 3600,
        forecastEnd: time + 86400,
        conditionCode: "CLEAR",
        temperatureMax: 20,
        precipitationChance: 0,
        cloudCover: 0.1,
    });
});
