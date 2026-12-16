import { Lodash as _, Console, Storage } from "@nsnanocat/util";
import getStorage from "@nsnanocat/util/getStorage.mjs";

/**
 * Set Environment Variables
 * @author VirgilClyne
 * @param {String} name - Persistent Store Key
 * @param {Array} platforms - Platform Names
 * @param {Object} database - Default DataBase
 * @return {Object} { Settings, Caches, Configs }
 */

// 模块级默认环境记忆化：无 $argument 覆盖且无持久存储覆盖时，复用首次解析的默认 Settings/Configs。
// 每次返回深拷贝与全新的 Caches: {}，避免跨请求共享可变状态。
let cachedDefaultEnv = null;

// 对象形式 $argument（单测/Surge）取全部键；字符串形式（Cloudflare Pages 路由传入 url.search.slice(1)）
// 与 HonoWorkerAdapter.buildArgument 同口径，仅将大写字母开头的键视为插件 Settings 覆盖（如 LogLevel、DataSets），
// 忽略苹果 WeatherKit 原生小写查询参数（timezone、dataSets、country 等），确保生产快速路径命中。
const argumentOverrideKeys = argument => {
    if (!argument) return [];
    if (typeof argument === "object") return Object.keys(argument);
    if (typeof argument === "string") {
        return argument
            .split("&")
            .map(part => part.split("=")[0])
            .filter(key => /^[A-Z]/.test(key));
    }
    return ["$argument"];
};

// 持久化覆盖检查（第 83 轮微调）：仅查 Settings 键。记忆化每次返回全新 Caches: {}，
// 真正影响 Settings/Configs 的只有 BoxJS 的 Settings 键与 $argument；Surge 写过
// Caches/Configs 不应永久禁用记忆化。Worker 无持久存储时为空，记忆化照常启用。
const hasPersistentOverride = (name, platforms) => Storage.getItem(`@${name}.${platforms}.Settings`);

// 记忆化返回：深拷贝 Settings/Configs（structuredClone 可克隆 Map，含 Locale/i18n），
// 避免嵌套对象跨请求共享可变引用；全新 Caches: {}。运行环境无 structuredClone
// 或克隆失败（如含函数值）时回退浅拷贝外壳 + Map 副本。
const buildMemoizedReturn = cached => {
    if (typeof structuredClone === "function") {
        try {
            return { Settings: structuredClone(cached.Settings), Caches: {}, Configs: structuredClone(cached.Configs) };
        } catch {}
    }
    const memoizedConfigs = { ...cached.Configs };
    if (memoizedConfigs.Locale) memoizedConfigs.Locale = new Map(memoizedConfigs.Locale);
    if (memoizedConfigs.i18n) {
        memoizedConfigs.i18n = { ...memoizedConfigs.i18n };
        for (const type in memoizedConfigs.i18n) memoizedConfigs.i18n[type] = new Map(memoizedConfigs.i18n[type]);
    }
    const memoizedSettings = { ...cached.Settings };
    for (const [key, value] of Object.entries(memoizedSettings)) {
        if (Array.isArray(value)) memoizedSettings[key] = value.slice();
        else if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) memoizedSettings[key] = { ...value };
    }
    return { Settings: memoizedSettings, Caches: {}, Configs: memoizedConfigs };
};

export default function setENV(name, platforms, database, argumentOverride = undefined) {
    Console.info("☑️ Set Environment Variables");
    const effectiveArgument = argumentOverride !== undefined ? argumentOverride : globalThis.$argument;
    const hasOverride = argumentOverrideKeys(effectiveArgument).length > 0;
    if (
        cachedDefaultEnv &&
        cachedDefaultEnv.name === name &&
        cachedDefaultEnv.platforms === platforms &&
        cachedDefaultEnv.database === database &&
        !hasOverride &&
        !hasPersistentOverride(name, platforms)
    ) {
        Console.info("✅ Set Environment Variables");
        return buildMemoizedReturn(cachedDefaultEnv);
    }
    const prevArgument = globalThis.$argument;
    const shouldSwapArgument = argumentOverride !== undefined && argumentOverride !== prevArgument;
    if (shouldSwapArgument) globalThis.$argument = argumentOverride;
    let env;
    try {
        env = getStorage(name, platforms, database);
    } finally {
        if (shouldSwapArgument) globalThis.$argument = prevArgument;
    }
    const { Settings, Caches, Configs } = env;
    if (Console.logLevel === "INFO" || Console.logLevel === "DEBUG" || Console.logLevel === "ALL") Console.info(`typeof Settings: ${typeof Settings}`, `Settings: ${JSON.stringify(Settings, null, 2)}`);
    string2array("DataSets");
    string2array("Weather.Replace");
    string2array("AirQuality.Current.Index.Replace");
    string2array("AirQuality.Current.Pollutants.Units.Replace");
    if (Configs.Locale) Configs.Locale = new Map(Configs.Locale);
    if (Configs.i18n) for (const type in Configs.i18n) Configs.i18n[type] = new Map(Configs.i18n[type]);
    Console.info("✅ Set Environment Variables");
    if (!hasOverride && !hasPersistentOverride(name, platforms)) {
        cachedDefaultEnv = { name, platforms, database, Settings, Configs };
        return buildMemoizedReturn(cachedDefaultEnv);
    }
    return { Settings, Caches, Configs };

    function string2array(path) {
        const setting = _.get(Settings, path);
        if (!Array.isArray(setting)) _.set(Settings, path, setting ? [setting] : []);
    }
}
