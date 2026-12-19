import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";

globalThis.$environment = { "surge-version": "test" };
globalThis.$persistentStore = { read: () => null, write: () => true };

const [{ default: setENV }, { default: database }] = await Promise.all([import("../src/function/setENV.mjs"), import("../src/function/database.mjs")]);

beforeEach(() => {
    globalThis.$argument = {};
    globalThis.$persistentStore = { read: () => null, write: () => true };
});

test("setENV memoizes the default environment, Settings copied and Configs frozen by reference", () => {
    const first = setENV("iRingo", "WeatherKit", database);
    const second = setENV("iRingo", "WeatherKit", database);
    assert.deepEqual(first.Settings, second.Settings);
    assert.notEqual(first.Settings, second.Settings, "each call must get its own Settings shell");
    assert.notEqual(first.Caches, second.Caches, "each call must get a fresh Caches object");
    assert.deepEqual(first.Configs, second.Configs);
    assert.equal(first.Configs, second.Configs, "Configs returned by frozen reference");
    assert.ok(Object.isFrozen(first.Configs) && Object.isFrozen(first.Configs.DataSets), "Configs deeply frozen");
    first.Settings.LogLevel = "DEBUG";
    const third = setENV("iRingo", "WeatherKit", database);
    assert.notEqual(third.Settings.LogLevel, "DEBUG", "mutating one caller's Settings must not corrupt the memoized default");
});

test("setENV honors $argument overrides instead of memoizing", () => {
    globalThis.$argument = { LogLevel: "DEBUG" };
    const overridden = setENV("iRingo", "WeatherKit", database);
    assert.equal(overridden.Settings.LogLevel, "DEBUG");
    globalThis.$argument = {};
    const fallback = setENV("iRingo", "WeatherKit", database);
    assert.notEqual(fallback.Settings.LogLevel, "DEBUG", "clearing the override must restore the default");
});

test("setENV skips memoization when a persistent-store override exists", () => {
    globalThis.$persistentStore = { read: () => JSON.stringify({ WeatherKit: { Settings: { LogLevel: "DEBUG" } } }), write: () => true };
    const first = setENV("iRingo", "WeatherKit", database);
    const second = setENV("iRingo", "WeatherKit", database);
    assert.notEqual(first.Settings, second.Settings, "each call must re-parse when a persistent override may exist");
});

test("setENV fast path skips getStorage on repeated default calls and bypasses cache on different inputs", () => {
    let reads = 0;
    const counted = new Proxy(database, {
        get(target, prop, receiver) { reads++; return Reflect.get(target, prop, receiver); },
        ownKeys(target) { reads++; return Reflect.ownKeys(target); },
        getOwnPropertyDescriptor(target, prop) { reads++; return Reflect.getOwnPropertyDescriptor(target, prop); },
    });
    // 首次调用：与已缓存的 database 引用不同，未命中快速路径，必须读取 database。
    const first = setENV("iRingo", "WeatherKit", counted);
    const firstReads = reads;
    assert.ok(firstReads > 0, `first call must read database, got ${firstReads}`);
    // 第二次同参调用：命中快速路径，不再读取 database。
    const second = setENV("iRingo", "WeatherKit", counted);
    assert.equal(reads, firstReads, "second call must not read database");
    assert.deepEqual(second.Settings, first.Settings);
    assert.notEqual(second.Settings, first.Settings, "each call must get its own Settings shell");
    // 传入不同 database 引用：绕过缓存，重新解析；之后再用 counted 调用必须重新读取。
    const realDbCall = setENV("iRingo", "WeatherKit", database);
    assert.deepEqual(realDbCall.Settings, first.Settings);
    const beforeThird = reads;
    setENV("iRingo", "WeatherKit", counted);
    assert.ok(reads > beforeThird, "different database must evict the counted cache entry");
    // $argument 覆盖：绕过缓存，覆盖值生效。
    const beforeArgument = reads;
    globalThis.$argument = { LogLevel: "DEBUG" };
    const overridden = setENV("iRingo", "WeatherKit", counted);
    assert.equal(overridden.Settings.LogLevel, "DEBUG");
    assert.ok(reads > beforeArgument, "$argument override must bypass the fast path");
    globalThis.$argument = {};
    // Storage 覆盖：绕过缓存，重新解析。
    const beforeStore = reads;
    globalThis.$persistentStore = { read: () => JSON.stringify({ WeatherKit: { Settings: { LogLevel: "DEBUG" } } }), write: () => true };
    const stored = setENV("iRingo", "WeatherKit", counted);
    assert.equal(typeof stored.Settings, "object");
    assert.ok(reads > beforeStore, "persistent-store override must bypass the fast path");
    globalThis.$persistentStore = { read: () => null, write: () => true };
});

test("setENV fast path hits on production lowercase query string and bypasses on uppercase override key", () => {
    let reads = 0;
    const counted = new Proxy(database, {
        get(target, prop, receiver) { reads++; return Reflect.get(target, prop, receiver); },
        ownKeys(target) { reads++; return Reflect.ownKeys(target); },
        getOwnPropertyDescriptor(target, prop) { reads++; return Reflect.getOwnPropertyDescriptor(target, prop); },
    });
    // 首次调用：与已缓存的 database 引用不同，未命中快速路径，必须读取 database。
    const first = setENV("iRingo", "WeatherKit", counted);
    const firstReads = reads;
    assert.ok(firstReads > 0, `first call must read database, got ${firstReads}`);
    // 生产查询字符串（仅小写原生参数）：第二次同参调用命中快速路径，零读取 database。
    globalThis.$argument = "timezone=Asia/Shanghai&dataSets=airQuality,currentWeather&country=CN&relativeDailyStart=-1";
    const second = setENV("iRingo", "WeatherKit", counted);
    assert.equal(reads, firstReads, "second call with lowercase-only query string must not read database");
    assert.deepEqual(second.Settings, first.Settings);
    assert.notEqual(second.Settings, first.Settings, "each call must get its own Settings shell");
    // 查询字符串中出现大写覆盖键 LogLevel：绕过快速路径，重新读取 database。
    // 注：本地桩 getStorage 只合并对象形式 $argument，不解析字符串形式（真实 @nsnanocat/util 由 lib/argument.mjs 在 import 时经 qs.parse 归一化为对象），因此此处只断言绕过与重读，不断言覆盖值生效。
    const beforeOverride = reads;
    globalThis.$argument = "timezone=Asia/Shanghai&LogLevel=DEBUG";
    setENV("iRingo", "WeatherKit", counted);
    assert.ok(reads > beforeOverride, "uppercase override key must bypass the fast path");
    globalThis.$argument = {};
});
