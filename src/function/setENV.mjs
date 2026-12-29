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
// Settings 每次深拷贝、Configs 深冻结按引用返回、全新的 Caches: {}，避免跨请求共享可变状态。
let cachedDefaultEnv = null;

// Console.logLevel 请求级隔离：Console 是模块单例，全局赋值会被并发请求串改
// （单次 LogLevel 覆盖污染同 isolate 其他请求）。Workers/Node 有
// AsyncLocalStorage 时把 logLevel 改为按异步上下文存取：Worker 入口用
// runWithLogLevelContext 以 storage.run({}, fn) 包裹整个请求处理链，后续
// Console.logLevel 读写（含 Response.mjs 的赋值与各模块的级别判断）只作用于
// 本请求链路。注意 Cloudflare Workers 官方不支持 enterWith()/disable()，
// 只支持 run()/getStore()，切勿改回 enterWith。Surge 等无 node:async_hooks
// 的环境动态 import 失败后保持原全局行为。
const LOG_LEVEL_RANK = {
    OFF: 0,
    ERROR: 1,
    WARN: 2,
    INFO: 3,
    DEBUG: 4,
    ALL: 5,
};
const LOG_LEVEL_BY_NUMBER = ["OFF", "ERROR", "WARN", "INFO", "DEBUG", "ALL"];
const normalizeLogLevel = value => {
    if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value < LOG_LEVEL_BY_NUMBER.length) {
        return LOG_LEVEL_BY_NUMBER[value];
    }
    if (typeof value !== "string") return "WARN";
    const upper = value.trim().toUpperCase();
    if (upper === "WARNING") return "WARN";
    return Object.hasOwn(LOG_LEVEL_RANK, upper) ? upper : "WARN";
};
const logLevelRank = value => LOG_LEVEL_RANK[normalizeLogLevel(value)] ?? LOG_LEVEL_RANK.WARN;

let logLevelFallback;
let logLevelStorage = null;
const wrapConsoleLevels = () => {
    const originalDebug = Console.debug.bind(Console);
    const originalInfo = Console.info.bind(Console);
    const originalWarn = Console.warn.bind(Console);
    const originalError = Console.error.bind(Console);
    const originalLog = Console.log.bind(Console);
    Console.debug = (...args) => {
        if (logLevelRank(Console.logLevel) >= LOG_LEVEL_RANK.DEBUG) return originalDebug(...args);
    };
    Console.info = (...args) => {
        if (logLevelRank(Console.logLevel) >= LOG_LEVEL_RANK.INFO) return originalInfo(...args);
    };
    Console.warn = (...args) => {
        if (logLevelRank(Console.logLevel) >= LOG_LEVEL_RANK.WARN) return originalWarn(...args);
    };
    Console.error = (...args) => {
        if (logLevelRank(Console.logLevel) >= LOG_LEVEL_RANK.ERROR) return originalError(...args);
    };
    // 保留构造函数版本 banner 的 Console.log 输出（仅 OFF 静默），避免破坏单测 spy。
    Console.log = (...args) => {
        if (logLevelRank(Console.logLevel) >= LOG_LEVEL_RANK.ERROR) return originalLog(...args);
    };
};
const logLevelIsolationReady = import("node:async_hooks")
    .then(({ AsyncLocalStorage }) => {
        const storage = new AsyncLocalStorage();
        // defineProperty 前捕获当前值，并解锁 @nsnanocat/util 原生私有 #level=3(INFO)，
        // 让真正的分级过滤由请求级 AsyncLocalStorage 控制。
        logLevelFallback = normalizeLogLevel(Console.logLevel);
        Console.logLevel = "ALL";
        Object.defineProperty(Console, "logLevel", {
            configurable: true,
            enumerable: true,
            get() {
                const store = storage.getStore();
                return store && "logLevel" in store ? store.logLevel : logLevelFallback;
            },
            set(value) {
                const normalized = normalizeLogLevel(value);
                const store = storage.getStore();
                if (store) store.logLevel = normalized;
                else logLevelFallback = normalized;
            },
        });
        wrapConsoleLevels();
        logLevelStorage = storage;
        return true;
    })
    .catch(() => false);
export { logLevelIsolationReady };
// Worker 入口最外层包裹：有 AsyncLocalStorage 时以新 store 运行整个请求链，
// 无则直通 fn（Surge 等环境保持原全局行为）。
export async function runWithLogLevelContext(fn) {
    await logLevelIsolationReady;
    return logLevelStorage ? logLevelStorage.run({ logLevel: "WARN" }, fn) : fn();
}


// 对象形式 $argument（单测/Surge）取全部键；字符串形式（路由传入 url.search.slice(1)）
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
const hasPersistentOverride = (name, platforms) =>
    (Array.isArray(platforms) ? platforms : [platforms]).some(platform => Storage.getItem(`@${name}.${platform}.Settings`) || globalThis.$persistentStore?.read?.(`@${name}.${platform}.Settings`));

// 记忆化返回：手写递归深拷贝 Settings/Configs（Map/Set/数组/普通对象/循环引用，
// 与 structuredClone 对纯数据等价且显著更快），避免嵌套对象跨请求共享可变引用；
// 全新 Caches: {}。非普通对象（Date 等）原样返回，克隆异常时回退 structuredClone。
const fastClone = (value, seen = new WeakMap()) => {
    if (!value || typeof value !== "object") return value;
    if (seen.has(value)) return seen.get(value);
    if (value instanceof Map) {
        const copy = new Map();
        seen.set(value, copy);
        for (const [key, entry] of value) copy.set(fastClone(key, seen), fastClone(entry, seen));
        return copy;
    }
    if (value instanceof Set) {
        const copy = new Set();
        seen.set(value, copy);
        for (const entry of value) copy.add(fastClone(entry, seen));
        return copy;
    }
    if (Array.isArray(value)) {
        const copy = [];
        seen.set(value, copy);
        for (const entry of value) copy.push(fastClone(entry, seen));
        return copy;
    }
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return value;
    const copy = {};
    seen.set(value, copy);
    for (const [key, entry] of Object.entries(value)) copy[key] = fastClone(entry, seen);
    return copy;
};
const cloneEnvPart = value => {
    try {
        return fastClone(value);
    } catch {
        return typeof structuredClone === "function" ? structuredClone(value) : value;
    }
};
// 只读 Configs 深冻结后按引用返回（下游仅读 Configs.DataSets 等，无原地修改），
// 省每请求深克隆（非 CN 透传亦然）；Settings 仍克隆隔离。Map 本体冻结后
// mutator 已封死。覆盖参数/持久化覆盖路径不走记忆化、
// 仍返回 databaseCopy 克隆出的可变 Configs。
const deepFreeze = (value, seen = new WeakSet()) => {
    if (!value || typeof value !== "object" || seen.has(value)) return value;
    seen.add(value);
    if (value instanceof Map || value instanceof Set) {
        for (const entry of value.values()) deepFreeze(entry, seen);
        // Object.freeze 挡不住 Map/Set 内部写入，封 mutator 保只读语义。
        const deny = () => { throw new TypeError("Configs is read-only"); };
        const mutators = value instanceof Map ? ["set", "delete", "clear"] : ["add", "delete", "clear"];
        for (const name of mutators) Object.defineProperty(value, name, { value: deny, writable: false, configurable: false });
    } else {
        for (const entry of Object.values(value)) deepFreeze(entry, seen);
    }
    return Object.freeze(value);
};
const buildMemoizedReturn = cached => ({ Settings: cloneEnvPart(cached.Settings), Caches: {}, Configs: cached.Configs });

// 云端入口传入的 $argument 来自不可信客户端查询参数/请求头：拒绝其覆盖 API.*
// 凭据与 Host（含百分号编码绕过，如 %41PI.QWeather.Host / API%2EQWeather%2EHost；Surge 本地插件形态走 globalThis.$argument，不受此限）。
const decodeCloudArgumentKey = rawKey => {
    try {
        return decodeURIComponent(rawKey);
    } catch {
        return rawKey;
    }
};
const isBlockedCloudArgumentKey = key => {
    const decoded = decodeCloudArgumentKey(key);
    return (
        decoded === "API" ||
        decoded.startsWith("API.") ||
        decoded.startsWith("API[") ||
        key === "API" ||
        key.startsWith("API.") ||
        key.startsWith("API[")
    );
};
const isUnsafeObjectKey = key => key === "__proto__" || key === "constructor" || key === "prototype";

const parseArgumentStringToObject = raw => {
    const out = {};
    for (const part of String(raw).split("&")) {
        if (!part) continue;
        const eq = part.indexOf("=");
        const rawKey = eq >= 0 ? part.slice(0, eq) : part;
        const rawVal = eq >= 0 ? part.slice(eq + 1) : "";
        if (!rawKey || isBlockedCloudArgumentKey(rawKey)) continue;
        const key = decodeCloudArgumentKey(rawKey);
        if (!key || isBlockedCloudArgumentKey(key)) continue;
        let val = rawVal;
        try {
            val = decodeURIComponent(rawVal.replace(/\+/g, " "));
        } catch {}
        if (val === "true") val = true;
        else if (val === "false") val = false;
        const segments = key.split(".");
        if (segments.some(seg => !seg || isUnsafeObjectKey(seg))) continue;
        let cursor = out;
        for (let i = 0; i < segments.length - 1; i++) {
            const seg = segments[i];
            if (!Object.prototype.hasOwnProperty.call(cursor, seg) || typeof cursor[seg] !== "object" || cursor[seg] === null) {
                cursor[seg] = {};
            }
            cursor = cursor[seg];
        }
        cursor[segments[segments.length - 1]] = val;
    }
    return out;
};

const sanitizeCloudArgument = argument => {
    if (typeof argument === "string") {
        return parseArgumentStringToObject(argument);
    }
    if (argument && typeof argument === "object") {
        const keys = Object.keys(argument);
        if (!keys.some(k => isBlockedCloudArgumentKey(k) || isUnsafeObjectKey(k))) return argument;
        const copy = { ...argument };
        for (const key of keys) if (isBlockedCloudArgumentKey(key) || isUnsafeObjectKey(key)) delete copy[key];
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
        !hasPersistentOverride(name, platforms)
    ) {
        // 重置日志级别防单次调试请求（LogLevel 覆盖）污染同 isolate 后续请求。
        Console.logLevel = cachedDefaultEnv.Settings?.LogLevel;
        Console.info("✅ Set Environment Variables");
        return buildMemoizedReturn(cachedDefaultEnv);
    }
    const prevArgument = globalThis.$argument;
    const targetArgument = argumentOverride !== undefined ? argumentOverride : prevArgument;
    const normalizedArgument = targetArgument == null ? {} : targetArgument;
    const shouldSwapArgument = normalizedArgument !== prevArgument;
    if (shouldSwapArgument) globalThis.$argument = normalizedArgument;
    let env;
    try {
        // 传入深拷贝，避免 getStorage 合并覆盖时改写模块级共享 database 默认值跨请求污染。
        const databaseCopy = cloneEnvPart(database);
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
    if (!hasOverride && !hasPersistentOverride(name, platforms)) {
        cachedDefaultEnv = { name, platforms: platformsKey, database, Settings, Configs: deepFreeze(Configs) };
        return buildMemoizedReturn(cachedDefaultEnv);
    }
    return { Settings, Caches, Configs };

    function string2array(path) {
        const setting = _.get(Settings, path);
        if (!Array.isArray(setting)) _.set(Settings, path, setting ? [setting] : []);
    }
}
