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
// 或克隆失败（如含函数值）时回退递归深拷贝（Map/Set/数组/普通对象）。
const cloneFallback = (value, seen = new WeakMap()) => {
    if (!value || typeof value !== "object") return value;
    if (seen.has(value)) return seen.get(value);
    if (value instanceof Map) {
        const copy = new Map();
        seen.set(value, copy);
        for (const [key, entry] of value) copy.set(cloneFallback(key, seen), cloneFallback(entry, seen));
        return copy;
    }
    if (value instanceof Set) {
        const copy = new Set();
        seen.set(value, copy);
        for (const entry of value) copy.add(cloneFallback(entry, seen));
        return copy;
    }
    if (Array.isArray(value)) {
        const copy = [];
        seen.set(value, copy);
        for (const entry of value) copy.push(cloneFallback(entry, seen));
        return copy;
    }
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return value;
    const copy = {};
    seen.set(value, copy);
    for (const [key, entry] of Object.entries(value)) copy[key] = cloneFallback(entry, seen);
    return copy;
};
const buildMemoizedReturn = cached => {
    if (typeof structuredClone === "function") {
        try {
            return { Settings: structuredClone(cached.Settings), Caches: {}, Configs: structuredClone(cached.Configs) };
        } catch {}
    }
    return { Settings: cloneFallback(cached.Settings), Caches: {}, Configs: cloneFallback(cached.Configs) };
};

// 云端入口传入的 $argument 来自不可信客户端查询参数/请求头：拒绝其覆盖 API.*
// 凭据与 Host（Surge 本地插件形态走 globalThis.$argument，不受此限）。
const sanitizeCloudArgument = argument => {
    if (typeof argument === "string") {
        return argument
            .split("&")
            .filter(part => {
                const key = part.split("=")[0];
                return key !== "API" && !key.startsWith("API.") && !key.startsWith("API[");
            })
            .join("&");
    }
    if (argument && typeof argument === "object") {
        if (!Object.hasOwn(argument, "API")) return argument;
        const copy = { ...argument };
        delete copy.API;
        return copy;
    }
    return argument;
};

export default function setENV(name, platforms, database, argumentOverride = undefined) {
    if (argumentOverride !== undefined) argumentOverride = sanitizeCloudArgument(argumentOverride);
    Console.info("☑️ Set Environment Variables");
    const platformsKey = Array.isArray(platforms) ? platforms.join(",") : String(platforms);
    const effectiveArgument = argumentOverride !== undefined ? argumentOverride : globalThis.$argument;
    const hasOverride = argumentOverrideKeys(effectiveArgument).length > 0;
    if (
        cachedDefaultEnv &&
        cachedDefaultEnv.name === name &&
        cachedDefaultEnv.platforms === platformsKey &&
        cachedDefaultEnv.database === database &&
        !hasOverride &&
        !hasPersistentOverride(name, platformsKey)
    ) {
        Console.info("✅ Set Environment Variables");
        return buildMemoizedReturn(cachedDefaultEnv);
    }
    const prevArgument = globalThis.$argument;
    const shouldSwapArgument = argumentOverride !== undefined && argumentOverride !== prevArgument;
    if (shouldSwapArgument) globalThis.$argument = argumentOverride;
    let env;
    try {
        // 传入深拷贝，避免 getStorage 合并覆盖时改写模块级共享 database 默认值跨请求污染。
        // structuredClone 维持既有口径；克隆失败时回退递归深拷贝。
        let databaseCopy;
        try {
            databaseCopy = typeof structuredClone === "function" ? structuredClone(database) : cloneFallback(database);
        } catch {
            databaseCopy = cloneFallback(database);
        }
        env = getStorage(name, platforms, databaseCopy);
    } finally {
        if (shouldSwapArgument) globalThis.$argument = prevArgument;
    }
    const { Settings, Caches, Configs } = env;
    if (Settings?.LogLevel) Console.logLevel = Settings.LogLevel;
    if (Console.logLevel === "INFO" || Console.logLevel === "DEBUG" || Console.logLevel === "ALL") Console.info(`typeof Settings: ${typeof Settings}`, `Settings: ${JSON.stringify(Settings, (key, value) => (key === "Token" ? "***" : value), 2)}`);
    string2array("DataSets");
    string2array("Weather.Replace");
    string2array("AirQuality.Current.Index.Replace");
    string2array("AirQuality.Current.Pollutants.Units.Replace");
    if (Configs.Locale) Configs.Locale = new Map(Configs.Locale);
    if (Configs.i18n) for (const type in Configs.i18n) Configs.i18n[type] = new Map(Configs.i18n[type]);
    Console.info("✅ Set Environment Variables");
    if (!hasOverride && !hasPersistentOverride(name, platformsKey)) {
        cachedDefaultEnv = { name, platforms: platformsKey, database, Settings, Configs };
        return buildMemoizedReturn(cachedDefaultEnv);
    }
    return { Settings, Caches, Configs };

    function string2array(path) {
        const setting = _.get(Settings, path);
        if (!Array.isArray(setting)) _.set(Settings, path, setting ? [setting] : []);
    }
}
