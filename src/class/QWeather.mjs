import { Lodash as _, Console, fetch } from "@nsnanocat/util";
import AirQuality from "../class/AirQuality.mjs";
import providerNameToLogo from "../function/providerNameToLogo.mjs";
import ForecastNextHour from "./ForecastNextHour.mjs";
import Weather from "./Weather.mjs";
import { sanitizeQWeatherHost } from "../function/credentials.mjs";
import { sanitizeErrorMessage } from "../function/sanitizeLog.mjs";
import { fetchWithTimeoutCompat, isWorkersRuntime, matchCacheWithTimeout, putCacheWithTimeout, readCachedJsonWithTimeout, readCachedTextWithTimeout } from "../function/runtimeGuards.mjs";

const parseCachedAt = value => {
    const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
    if (!Number.isFinite(n) || n <= 0) return NaN;
    const now = Date.now();
    if (n > now + 60_000) return NaN;
    return Math.min(n, now);
};

const TEXT_ENCODER = new TextEncoder();
// 有限数守卫：和风字段缺失/空串/"-" 时 parse 产出 NaN，不得覆盖苹果原厂字段。
const toFiniteNumber = value => {
    if (value === null || value === undefined || value === "") return undefined;
    const number = typeof value === "number" ? value : Number.parseFloat(value);
    return Number.isFinite(number) ? number : undefined;
};
const toFiniteInt = value => {
    if (value === null || value === undefined || value === "") return undefined;
    const number = typeof value === "number" ? Math.trunc(value) : Number.parseInt(value, 10);
    return Number.isFinite(number) ? number : undefined;
};
const clampFiniteInt = (value, min, max) => {
    const number = toFiniteInt(value);
    return number === undefined ? undefined : Math.min(max, Math.max(min, number));
};
const cloneCacheValue = value => {
    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        return value;
    }
};
const cloneAirQualityResult = result => {
    if (!result || typeof result !== "object") return result;
    return {
        ...result,
        metadata: result.metadata && typeof result.metadata === "object" ? { ...result.metadata } : result.metadata,
        pollutants: Array.isArray(result.pollutants) ? result.pollutants.map(item => (item && typeof item === "object" ? { ...item } : item)) : result.pollutants,
    };
};

// 预警页 L1 热缓存（模块级共享，轻量 LRU）：非空结果 180 秒、空结果 60 秒负缓存，
// 避免无匹配预警时重复拉取整页 HTML；与 Edge Cache L2 双写。
const MAX_ALERT_PAGE_L1 = 32;
const alertPageL1 = new Map();
// 跨请求 Singleflight：同缓存键并发抓页合并为一次在途任务，落定后移除。
const alertPageInflight = new Map();
const alertPageL1Get = key => {
    const entry = alertPageL1.get(key);
    if (!entry) return undefined;
    if (Date.now() >= entry.expiresAt) {
        alertPageL1.delete(key);
        return undefined;
    }
    alertPageL1.delete(key);
    alertPageL1.set(key, entry);
    // 返回副本，调用方改写不污染 180 秒缓存。
    return cloneCacheValue(entry.value);
};
const alertPageL1Set = (key, value, ttlMs) => {
    if (alertPageL1.has(key)) alertPageL1.delete(key);
    alertPageL1.set(key, { value: cloneCacheValue(value), expiresAt: Date.now() + ttlMs });
    while (alertPageL1.size > MAX_ALERT_PAGE_L1) {
        alertPageL1.delete(alertPageL1.keys().next().value);
    }
};

// 历史空气质量缓存：昨日数据按 (locationID, YYYYMMDD) 不变，L1 64 槽 LRU 与
// Edge Cache L2 双层，TTL 6 小时为工程设计值；L1 存 JSON 字符串，返回时逐次
// 解析为副本，调用方改写不污染缓存。失败结果不写入任一层。
const MAX_HISTORICAL_AIR_L1 = 64;
const HISTORICAL_AIR_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_BREAKER_ENTRIES = 32;
const setBoundedBreaker = (map, key, expiresAt) => {
    if (map.has(key)) map.delete(key);
    map.set(key, expiresAt);
    while (map.size > MAX_BREAKER_ENTRIES) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
    }
};
const HISTORICAL_AIR_BREAKER_TTL_MS = 10 * 60 * 1000;
const historicalAirL1 = new Map();
const historicalAirInflight = new Map();
const historicalAirBreaker = new Map();
const historicalAirL1Get = key => {
    const entry = historicalAirL1.get(key);
    if (!entry) return undefined;
    if (Date.now() >= entry.expiresAt) {
        historicalAirL1.delete(key);
        return undefined;
    }
    historicalAirL1.delete(key);
    historicalAirL1.set(key, entry);
    return entry.text;
};
const historicalAirL1Set = (key, text, expiresAt) => {
    if (historicalAirL1.has(key)) historicalAirL1.delete(key);
    historicalAirL1.set(key, { text, expiresAt });
    while (historicalAirL1.size > MAX_HISTORICAL_AIR_L1) {
        historicalAirL1.delete(historicalAirL1.keys().next().value);
    }
};
const isCacheableHistoricalAir = body => body?.code === "200" && Array.isArray(body.airHourly) && body.airHourly.length > 0;

// 当前空气质量跨请求缓存：L1 64 槽 LRU + Edge Cache L2，软 600 秒 / 硬 1800 秒 + SWR；
// L1 存 JSON 字符串返回时解析副本。失败结果不写入任一层。
const MAX_AIR_CURRENT_L1 = 64;
const AIR_CURRENT_SOFT_TTL_MS = 600 * 1000;
const AIR_CURRENT_HARD_TTL_MS = 1800 * 1000;
const airCurrentL1 = new Map();
const airCurrentInflight = new Map();
const airCurrentSwrInflight = new Set();
const airCurrentL1Get = key => {
    const entry = airCurrentL1.get(key);
    if (!entry) return undefined;
    if (Date.now() >= entry.hardExpiresAt) { airCurrentL1.delete(key); return undefined; }
    airCurrentL1.delete(key); airCurrentL1.set(key, entry);
    return entry;
};
const airCurrentL1Set = (key, text, cachedAt) => {
    const existing = airCurrentL1.get(key);
    if (existing && existing.cachedAt > cachedAt) return;
    if (existing) airCurrentL1.delete(key);
    airCurrentL1.set(key, {
        text,
        cachedAt,
        softExpiresAt: cachedAt + AIR_CURRENT_SOFT_TTL_MS,
        hardExpiresAt: cachedAt + AIR_CURRENT_HARD_TTL_MS,
    });
    while (airCurrentL1.size > MAX_AIR_CURRENT_L1) airCurrentL1.delete(airCurrentL1.keys().next().value);
};
const isCacheableAirCurrent = body => Boolean(body) && body.error === undefined && Array.isArray(body.pollutants) && body.pollutants.length > 0 && Array.isArray(body.indexes) && body.indexes.length > 0;
// 预警 API L1+L2 缓存：非空 180 秒，空结果 60 秒负缓存；失败结果不写入任一层。
const MAX_WEATHER_ALERT_L1 = 32;
const WEATHER_ALERT_TTL_MS = 180 * 1000;
const WEATHER_ALERT_EMPTY_TTL_MS = 60 * 1000;
const weatherAlertL1 = new Map();
const weatherAlertInflight = new Map();
const weatherAlertL1Get = key => {
    const entry = weatherAlertL1.get(key);
    if (!entry) return undefined;
    if (Date.now() >= entry.expiresAt) {
        weatherAlertL1.delete(key);
        return undefined;
    }
    weatherAlertL1.delete(key);
    weatherAlertL1.set(key, entry);
    return cloneCacheValue(entry.value);
};
const weatherAlertL1Set = (key, value, ttlMs) => {
    if (weatherAlertL1.has(key)) weatherAlertL1.delete(key);
    weatherAlertL1.set(key, { value: cloneCacheValue(value), expiresAt: Date.now() + ttlMs });
    while (weatherAlertL1.size > MAX_WEATHER_ALERT_L1) weatherAlertL1.delete(weatherAlertL1.keys().next().value);
};
// 429/403 风控熔断：模块级 L1 标记（按 endpoint 账号级），TTL 10 分钟内直接返回空、
// 不发上游请求，避免超额/欠费时持续触发和风风控；5xx 与超时不熔断、不缓存。
const AIR_CURRENT_BREAKER_TTL_MS = 10 * 60 * 1000;
const airCurrentBreaker = new Map();
// 熔断键含 token 短哈希（FNV-1a），多租户共享 endpoint 不串扰；不打印原 token。
const tokenShortHash = token => { let h = 0x811c9dc5; const str = String(token ?? ""); for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; } return h.toString(16).padStart(8, "0"); };

// 城市网格缓存：模块级 L1 与 Edge Cache L2 双层，30 天新鲜度；
// 同时维护按 0.01° 坐标桶分片的轻量 locationInfo L1+L2 缓存，让冷 isolate 重复坐标仅需 <0.2ms 跳过 500 KB 全量网格解析。
const LOCATIONS_GRID_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const LOCATIONS_GRID_CACHE_KEY = "https://cache.internal/qweather/locations-grid";
const MAX_LOCATION_INFO_L1 = 64;
const locationInfoL1 = new Map();
let locationsGridL1 = null;
let locationsGridInflight = null;
const isValidLocationsGridData = data => Boolean(data && typeof data.grid === "object" && data.grid !== null && Number.isFinite(Number(data.gridSize)) && Number(data.gridSize) > 0);
const isFreshLocationsGrid = entry => Boolean(isValidLocationsGridData(entry?.data) && entry.lastUpdated && entry.lastUpdated + LOCATIONS_GRID_TTL_MS > Date.now());
const locationInfoCacheKey = (lat, lon) => {
    const nLat = Number(lat);
    const nLon = Number(lon);
    if (!Number.isFinite(nLat) || !Number.isFinite(nLon)) return null;
    return `https://cache.internal/qweather/loc-id/${nLat.toFixed(2)},${nLon.toFixed(2)}`;
};
const locationInfoL1Get = key => {
    const entry = locationInfoL1.get(key);
    if (!entry) return undefined;
    if (Date.now() >= entry.expiresAt) { locationInfoL1.delete(key); return undefined; }
    locationInfoL1.delete(key);
    locationInfoL1.set(key, entry);
    return entry.value;
};
const locationInfoL1Set = (key, value) => {
    if (locationInfoL1.has(key)) locationInfoL1.delete(key);
    locationInfoL1.set(key, { value, expiresAt: Date.now() + LOCATIONS_GRID_TTL_MS });
    while (locationInfoL1.size > MAX_LOCATION_INFO_L1) locationInfoL1.delete(locationInfoL1.keys().next().value);
};
// 北京时间昨日日期（UTC+8），避免 UTC 运行时在北京时间凌晨错拉前天。
const formatCstYmd = ms => {
    const d = new Date(ms + 8 * 3600 * 1000);
    return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
};
const formatCstYesterdayYmd = (nowMs = Date.now()) => formatCstYmd(nowMs - 24 * 3600 * 1000);
const NEARBY_WARNING_PATTERN = /<div\b[^>]*\bclass=["'][^"']*\bc-city-warning-around\b/i;
const writeLocationsGridL2 = (entry, waitUntil, rawBodyText = undefined) => {
    const cache = globalThis.caches?.default;
    if (!cache) return;
    const task = Promise.resolve()
        .then(async () => {
            try {
                // 直接包裹原始响应字符串，免去 518 KB 对象的 JSON.stringify（省 ~3.7 ms CPU）并保持 { etag, lastUpdated, data } 结构兼容
                const payload = typeof rawBodyText === "string"
                    ? `{"etag":${JSON.stringify(entry.etag ?? null)},"lastUpdated":${entry.lastUpdated},"data":${rawBodyText}}`
                    : JSON.stringify(entry);
                const headers = {
                    "Content-Type": "application/json; charset=utf-8",
                    "Cache-Control": "public, max-age=2592000",
                    "X-Cached-At": String(entry.lastUpdated),
                };
                if (entry.etag) headers["X-Grid-ETag"] = String(entry.etag);
                await putCacheWithTimeout(
                    cache,
                    new Request(LOCATIONS_GRID_CACHE_KEY, { method: "GET" }),
                    new Response(payload, { headers }),
                );
            } catch {}
        })
        .catch(() => {});
    if (typeof waitUntil === "function") { try { waitUntil(task); } catch {} }
};

export default class QWeather {
    static #MaximumWeatherAlertPageSize = 2 * 1024 * 1024;

    static clearAlertPageL1Cache() {
        alertPageL1.clear();
    }

    static clearAirCurrentL1Cache() {
        airCurrentL1.clear();
        airCurrentBreaker.clear();
    }

    /**
     * 只读导出 isolate L1 内尚在硬 TTL 内的和风实时 AQI 坐标点（供 AQI 地图瓦片零成本复用用户卡片点位）。
     * @param {number} [nowMs]
     * @returns {Array<{ lat: number, lon: number, aqi: number }>}
     */
    static getFreshAirCurrentSnapshots(nowMs = Date.now()) {
        const points = [];
        for (const [key, entry] of airCurrentL1.entries()) {
            if (!entry || nowMs >= entry.hardExpiresAt || typeof entry.text !== "string") continue;
            const match = key.match(/\/(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/);
            if (!match) continue;
            const lat = Number(match[1]);
            const lon = Number(match[2]);
            if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
            try {
                const body = JSON.parse(entry.text);
                const indexes = Array.isArray(body?.indexes) ? body.indexes : [];
                const cnIdx = indexes.find(item => item?.code === "cn-mee" || item?.code === "cn-mee-1h");
                const aqi = Number(cnIdx?.aqi);
                if (Number.isFinite(aqi) && aqi >= 0 && aqi <= 500) {
                    points.push({ lat, lon, aqi });
                }
            } catch {}
        }
        return points;
    }

    static clearHistoricalAirCache() {
        // 只清 L1 条目：在途任务由其 finally 自行移除，清掉会失去 singleflight 去重。
        historicalAirL1.clear();
        historicalAirBreaker.clear();
    }

    static clearWeatherAlertCache() {
        weatherAlertL1.clear();
    }

    static clearLocationsGridCache() {
        locationsGridL1 = null;
        locationsGridInflight = null;
        locationInfoL1.clear();
    }

    constructor(parameters, token, host = "devapi.qweather.com", waitUntil) {
        this.Name = "QWeather";
        this.Version = "5.3.1";
        Console.log(`🟧 ${this.Name} v${this.Version}`);
        // Host 白名单：非法 Host 回退官方域名，防止凭据外泄至第三方域名。
        this.endpoint = `https://${sanitizeQWeatherHost(host)}`;
        const trimmedToken = typeof token === "string" ? token.trim() : token;
        this.headers = typeof trimmedToken === "string" && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(trimmedToken) ? { Authorization: `Bearer ${trimmedToken}` } : { "X-QW-Api-Key": token };
        this.breakerKey = `${this.endpoint}#${tokenShortHash(trimmedToken)}`;
        this.waitUntil = typeof waitUntil === "function" ? waitUntil : undefined;
        this.version = parameters.version;
        this.language =
            QWeather.#Config.Language[
                String(parameters.language ?? "")
                    .trim()
                    .toLowerCase()
            ] ?? (String(parameters.language ?? "").trim() ? parameters.language : QWeather.#Config.Language[""]);
        this.latitude = parameters.latitude;
        this.longitude = parameters.longitude;
        this.country = parameters.country;
        this.weatherKitLanguage = String(parameters.weatherKitLanguage ?? parameters.language ?? "").trim() || "zh-CN";
    }

    #airQualityCurrentInflight = null;

    static #Config = {
        Language: {
            "": "zh",
            en: "en",
            "en-au": "en",
            "en-ca": "en",
            "en-gb": "en",
            "en-us": "en",
            ja: "ja",
            "ja-jp": "ja",
            zh: "zh",
            "zh-cn": "zh-hans",
            "zh-sg": "zh-hans",
            "zh-hans": "zh-hans",
            "zh-hans-cn": "zh-hans",
            "zh-hant-hk": "zh-hant",
            "zh-hant-mo": "zh-hant",
            "zh-hant-tw": "zh-hant",
            "zh-hk": "zh-hant",
            "zh-mo": "zh-hant",
            "zh-tw": "zh-hant",
        },
        Pollutants: {
            co: "CO",
            no: "NO",
            no2: "NO2",
            so2: "SO2",
            o3: "OZONE",
            nox: "NOX",
            pm25: "PM2_5",
            pm2p5: "PM2_5",
            pm10: "PM10",
            other: "NOT_AVAILABLE",
            na: "NOT_AVAILABLE",
            undefined: "NOT_AVAILABLE",
            null: "NOT_AVAILABLE",
        },
        Units: {
            "μg/m3": "MICROGRAMS_PER_CUBIC_METER",
            "µg/m3": "MICROGRAMS_PER_CUBIC_METER",
            "μg/m³": "MICROGRAMS_PER_CUBIC_METER",
            "µg/m³": "MICROGRAMS_PER_CUBIC_METER",
            "ug/m3": "MICROGRAMS_PER_CUBIC_METER",
            "ug/m³": "MICROGRAMS_PER_CUBIC_METER",
            "mg/m3": "MILLIGRAMS_PER_CUBIC_METER",
            "mg/m³": "MILLIGRAMS_PER_CUBIC_METER",
            ppb: "PARTS_PER_BILLION",
            ppm: "PARTS_PER_MILLION",
        },
        WeatherAlert: {
            // QWeather 没有提供 CAP category，本表按官方事件名称映射；具体类别必须先于 Met 匹配。
            // QWeather does not provide CAP category; this table maps official event names, with specific categories matched before Met.
            EventCategories: [
                {
                    category: "Geo",
                    codes: [
                        [1013, 1013],
                        [1037, 1037],
                        [1241, 1251],
                        [1603, 1603],
                        [2032, 2032],
                        [2159, 2159],
                        [2163, 2163],
                        [2320, 2323],
                        [2348, 2348],
                        [2363, 2363],
                        [2373, 2373],
                        [2378, 2378],
                        [2399, 2400],
                        [3140, 3140],
                        [3144, 3144],
                    ],
                },
                {
                    category: "Safety",
                    codes: [
                        [1044, 1045],
                        [1218, 1218],
                        [2419, 2420],
                        [2713, 2713],
                    ],
                },
                { category: "Security", codes: [] },
                { category: "Rescue", codes: [] },
                {
                    category: "Fire",
                    codes: [
                        [1025, 1026],
                        [1041, 1041],
                        [1077, 1077],
                        [1084, 1084],
                        [1605, 1605],
                        [2005, 2005],
                        [2132, 2132],
                        [2158, 2158],
                        [2192, 2192],
                        [2207, 2207],
                        [2302, 2302],
                        [2349, 2349],
                        [2414, 2414],
                        [2743, 2743],
                        [3139, 3139],
                    ],
                },
                {
                    category: "Health",
                    codes: [
                        [1024, 1024],
                        [1042, 1042],
                        [1066, 1066],
                        [1068, 1069],
                        [1071, 1072],
                        [1082, 1082],
                        [1210, 1210],
                        [2851, 2851],
                    ],
                },
                {
                    category: "Env",
                    codes: [
                        [1029, 1029],
                        [1032, 1032],
                        [1067, 1067],
                        [1074, 1074],
                        [1217, 1217],
                        [1271, 1274],
                        [2202, 2202],
                        [2374, 2374],
                        [2389, 2389],
                        [2413, 2413],
                        [2527, 2527],
                    ],
                },
                {
                    category: "Transport",
                    codes: [
                        [1021, 1021],
                        [1046, 1046],
                        [1057, 1057],
                        [2077, 2078],
                        [2300, 2301],
                        [2328, 2328],
                        [2360, 2360],
                        [2375, 2376],
                        [2385, 2388],
                        [2415, 2415],
                        [2554, 2554],
                        [2722, 2723],
                        [2791, 2797],
                    ],
                },
                {
                    category: "Infra",
                    codes: [
                        [1081, 1081],
                        [1203, 1204],
                        [1216, 1216],
                        [1221, 1221],
                    ],
                },
                { category: "CBRNE", codes: [] },
                {
                    category: "Other",
                    codes: [
                        [2166, 2166],
                        [3106, 3106],
                        [3147, 3147],
                        [9999, 9999],
                    ],
                },
                {
                    category: "Met",
                    codes: [
                        [1001, 1089],
                        [1201, 1221],
                        [1241, 1251],
                        [1271, 1274],
                        [1601, 1610],
                        [1701, 1710],
                        [1801, 1805],
                        [2001, 2007],
                        [2029, 2033],
                        [2050, 2054],
                        [2070, 2085],
                        [2100, 2109],
                        [2111, 2111],
                        [2120, 2135],
                        [2150, 2150],
                        [2152, 2168],
                        [2190, 2193],
                        [2200, 2205],
                        [2207, 2221],
                        [2300, 2309],
                        [2311, 2328],
                        [2330, 2333],
                        [2341, 2341],
                        [2343, 2343],
                        [2345, 2346],
                        [2348, 2400],
                        [2409, 2409],
                        [2411, 2426],
                        [2501, 2502],
                        [2521, 2532],
                        [2550, 2554],
                        [2581, 2581],
                        [2601, 2620],
                        [2641, 2641],
                        [2713, 2713],
                        [2722, 2723],
                        [2743, 2743],
                        [2749, 2749],
                        [2751, 2753],
                        [2755, 2756],
                        [2791, 2797],
                        [2801, 2804],
                        [2839, 2853],
                        [2873, 2874],
                        [3101, 3107],
                        [3131, 3148],
                    ],
                },
            ],
        },
        Availability: {
            Minutely: ["CN", "HK", "MO"],
            AirQuality: ["AD", "BE", "BG", "CA", "CN", "HR", "CZ", "DK", "FI", "FR", "DE", "GI", "GR", "HK", "HU", "IE", "JP", "KR", "LV", "LT", "MO", "MT", "NL", "MK", "NO", "PL", "PT", "RO", "RS", "SG", "SK", "SI", "ES", "SE", "CH", "TW", "TH", "GB", "US"],
        },
    };

    static async GetLocationsGrid(qweatherCache, setCache, waitUntil) {
        if (isWorkersRuntime()) return QWeather.#GetLocationsGridOnce(qweatherCache, setCache, waitUntil);
        // Singleflight：冷启动并发只下载解析一次网格，后到者加入同一任务。
        if (locationsGridInflight) return locationsGridInflight;
        const task = QWeather.#GetLocationsGridOnce(qweatherCache, setCache, waitUntil);
        locationsGridInflight = task;
        try {
            return await task;
        } finally {
            if (locationsGridInflight === task) locationsGridInflight = null;
        }
    }

    static async #GetLocationsGridOnce(qweatherCache, setCache, waitUntil) {
        Console.info("☑️ GetLocationsGrid");
        // 候选旧条目取传入缓存、L1、L2 中更新时间最新者，供新鲜命中、协商与失败兜底共用。
        let locationsGrid = isValidLocationsGridData(qweatherCache?.locationsGrid?.data) ? qweatherCache.locationsGrid : null;
        if (isValidLocationsGridData(locationsGridL1?.data) && (!locationsGrid || (locationsGridL1.lastUpdated ?? 0) >= (locationsGrid.lastUpdated ?? 0))) locationsGrid = locationsGridL1;
        if (isFreshLocationsGrid(locationsGrid)) {
            Console.info("✅ GetLocationsGrid", "Cache found!");
            locationsGridL1 = locationsGrid;
            if (qweatherCache?.locationsGrid?.lastUpdated !== locationsGrid.lastUpdated) setCache?.({ ...qweatherCache, locationsGrid });
            return locationsGrid.data;
        }
        const cache = globalThis.caches?.default;
        if (cache) {
            try {
                const cached = await matchCacheWithTimeout(cache, new Request(LOCATIONS_GRID_CACHE_KEY, { method: "GET" }));
                if (cached) {
                    const headerCachedAt = parseCachedAt(cached.headers?.get?.("X-Cached-At"));
                    const headerEtag = cached.headers?.get?.("X-Grid-ETag") ?? undefined;
                    const rawText = await readCachedTextWithTimeout(cached, 1200);
                    const parsed = typeof rawText === "string" ? JSON.parse(rawText) : undefined;
                    // 兼容新 raw 裸网格格式与旧 { etag, lastUpdated, data } 封装格式
                    const normalized = isValidLocationsGridData(parsed?.data)
                        ? { etag: parsed.etag ?? headerEtag, lastUpdated: parseCachedAt(parsed.lastUpdated) || headerCachedAt, data: parsed.data }
                        : isValidLocationsGridData(parsed) && Number.isFinite(headerCachedAt)
                            ? { etag: headerEtag, lastUpdated: headerCachedAt, data: parsed }
                            : null;
                    if (normalized && normalized.lastUpdated && normalized.lastUpdated + LOCATIONS_GRID_TTL_MS > Date.now()) {
                        Console.info("✅ GetLocationsGrid", "Cache found!");
                        locationsGridL1 = normalized;
                        if (qweatherCache?.locationsGrid?.lastUpdated !== normalized.lastUpdated) setCache?.({ ...qweatherCache, locationsGrid: normalized });
                        return normalized.data;
                    }
                    if (normalized && (!locationsGrid || (normalized.lastUpdated ?? 0) > (locationsGrid.lastUpdated ?? 0))) locationsGrid = normalized;
                }
            } catch {}
        }
        Console.info("⚠️ GetLocationsGrid", "Cache not found or stale, fetching...");
        let response;
        try {
            response = await QWeather.#FetchWithTimeout(
                {
                    headers: locationsGrid?.etag ? { "If-None-Match": locationsGrid.etag } : undefined,
                    url: "https://raw.githubusercontent.com/NSRingo/QWeather-Location-Grid/refs/heads/main/data/qweather-china-city-list-grid.json",
                },
                2500,
            );
        } catch (error) {
            // 超时/断网时有有效旧网格直接降级，不让昨日对比整段失败。
            if (isValidLocationsGridData(locationsGrid?.data)) return locationsGrid.data;
            throw error;
        }
        const status = Number(response?.statusCode ?? response?.status);
        if (status === 304 && isValidLocationsGridData(locationsGrid?.data)) {
            Console.info("✅ GetLocationsGrid", "Cache not modified");
            const updated = { ...locationsGrid, lastUpdated: Date.now() };
            locationsGridL1 = updated;
            writeLocationsGridL2(updated, waitUntil);
            setCache?.({ ...qweatherCache, locationsGrid: updated });
            return locationsGrid.data;
        }
        if (response?.ok === false || (Number.isFinite(status) && (status < 200 || status >= 300))) {
            if (isValidLocationsGridData(locationsGrid?.data)) return locationsGrid.data;
            throw new Error(`GetLocationsGrid failed with status ${status}`);
        }
        let newLocationsGrid;
        try {
            newLocationsGrid = JSON.parse(response.body);
        } catch (error) {
            if (isValidLocationsGridData(locationsGrid?.data)) return locationsGrid.data;
            throw error;
        }
        if (!isValidLocationsGridData(newLocationsGrid)) {
            if (isValidLocationsGridData(locationsGrid?.data)) return locationsGrid.data;
            throw new Error("GetLocationsGrid returned invalid grid data");
        }
        const etag =
            typeof response?.headers?.get === "function"
                ? response.headers.get("etag")
                : Object.entries(response?.headers ?? {}).find(([key]) => key.toLowerCase() === "etag")?.[1];
        const entry = { etag, lastUpdated: Date.now(), data: newLocationsGrid };
        locationsGridL1 = entry;
        writeLocationsGridL2(entry, waitUntil, response.body);
        setCache?.({ ...qweatherCache, locationsGrid: entry });
        Console.info("✅ GetLocationsGrid");
        return newLocationsGrid;
    }

    /**
     * 按 0.01° 坐标桶优先命中轻量 L1/L2 locationInfo 缓存（< 0.2 ms CPU，跳过 518 KB 城市网格解析）；
     * 未命中时再拉取/解析 GetLocationsGrid 并回写坐标缓存。
     */
    static async ResolveLocationInfo(latitude, longitude, qweatherCache, setCache, waitUntil) {
        const key = locationInfoCacheKey(latitude, longitude);
        if (key) {
            const l1Hit = locationInfoL1Get(key);
            if (l1Hit !== undefined) return l1Hit;
            const cache = globalThis.caches?.default;
            if (cache) {
                try {
                    const cached = await matchCacheWithTimeout(cache, new Request(key, { method: "GET" }));
                    if (cached) {
                        const headerCachedAt = parseCachedAt(cached.headers?.get?.("X-Cached-At"));
                        const parsed = await readCachedJsonWithTimeout(cached);
                        if (parsed && typeof parsed === "object" && parsed.id && Number.isFinite(headerCachedAt) && headerCachedAt + LOCATIONS_GRID_TTL_MS > Date.now()) {
                            locationInfoL1Set(key, parsed);
                            return parsed;
                        }
                    }
                } catch {}
            }
        }
        const grid = await QWeather.GetLocationsGrid(qweatherCache, setCache, waitUntil);
        const info = QWeather.GetLocationInfo(grid, latitude, longitude);
        if (key && info && typeof info === "object" && info.id) {
            locationInfoL1Set(key, info);
            const cache = globalThis.caches?.default;
            if (cache) {
                const nowMs = Date.now();
                const putTask = putCacheWithTimeout(
                    cache,
                    new Request(key, { method: "GET" }),
                    new Response(JSON.stringify(info), {
                        headers: {
                            "Content-Type": "application/json; charset=utf-8",
                            "Cache-Control": "public, max-age=2592000",
                            "X-Cached-At": String(nowMs),
                        },
                    }),
                ).catch(() => {});
                if (typeof waitUntil === "function") { try { waitUntil(putTask); } catch {} }
            }
        }
        return info;
    }

    // Codes by Claude AI
    static GetLocationInfo(locationsGrid, latitude, longitude) {
        Console.info("☑️ GetLocationInfo");

        const { gridSize, grid } = locationsGrid;

        // Haversine距离计算
        const distance = (lat1, lng1, lat2, lng2) => {
            const R = 6371; // 地球半径(km)
            const dLat = ((lat2 - lat1) * Math.PI) / 180;
            const dLng = ((lng2 - lng1) * Math.PI) / 180;
            const a = Math.sin(dLat / 2) ** 2 + Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
            return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
        };

        const getNearbyGridKeys = (lat, lng, radius = 2) => {
            const centerX = Math.floor(lng / gridSize);
            const centerY = Math.floor(lat / gridSize);
            const keys = [];

            for (let dx = -radius; dx <= radius; dx++) {
                for (let dy = -radius; dy <= radius; dy++) {
                    keys.push(`${centerX + dx},${centerY + dy}`);
                }
            }

            return keys;
        };

        const findNearestFast = (lat, lng) => {
            const keys = getNearbyGridKeys(lat, lng, 2);
            let nearest = null;
            let minDist = Number.POSITIVE_INFINITY;

            for (const key of keys) {
                const locations = grid[key];
                if (!locations) continue;

                for (const loc of locations) {
                    const dist = distance(lat, lng, loc.latitude, loc.longitude);
                    if (dist < minDist) {
                        minDist = dist;
                        nearest = loc;
                    }
                }
            }

            return nearest;
        };

        const nearest = findNearestFast(latitude, longitude);
        Console.info("✅ GetLocationInfo");
        return nearest;
    }

    /**
     * 从 FlatBuffer 的 QWeather 预警页面链接中提取地区标识。
     * Extract the location identifier from a FlatBuffer QWeather severe-weather URL.
     * @param {string | null | undefined} value 预警页面链接 / Severe-weather URL.
     * @returns {string | undefined} 地区标识 / Location identifier.
     */
    static ParseWeatherAlertPageURL(value) {
        try {
            const url = new URL(value);
            if (url.protocol !== "https:" || url.hostname !== "www.qweather.com") return undefined;
            if (url.search !== "?from=AppleWeatherService" || url.hash) return undefined;
            const identifier = decodeURIComponent(url.pathname).match(/^\/{1,2}(?:en\/)?severe-weather\/([^/]+)\.html$/)?.[1];
            return identifier && identifier.length <= 64 && /^[a-z0-9'-]+$/i.test(identifier) ? identifier : undefined;
        } catch {
            return undefined;
        }
    }

    /**
     * 生成 QWeather 灾害预警页面链接。
     * Build a QWeather severe-weather page URL.
     * @param {string} identifier 地区标识 / Location identifier.
     * @param {string} language WeatherKit 语言 / WeatherKit language.
     * @param {boolean} includeAppleSource 是否附加 Apple 来源参数 / Whether to append the Apple source parameter.
     * @returns {URL} QWeather 页面链接 / QWeather page URL.
     */
    static BuildWeatherAlertPageURL(identifier, language = "zh-CN", includeAppleSource = true) {
        identifier = identifier?.trim();
        const url = new URL("https://www.qweather.com");
        url.pathname = language.toLowerCase().startsWith("en") ? `/en/severe-weather/${identifier}.html` : `/severe-weather/${identifier}.html`;
        if (includeAppleSource) url.searchParams.set("from", "AppleWeatherService");
        return url;
    }

    /**
     * 生成内部使用的 Apple 天气预警详情链接。
     * Build the internally rewritten Apple weather alert details URL.
     * @param {string} identifier 地区标识 / Location identifier.
     * @param {string} language WeatherKit 语言 / WeatherKit language.
     * @returns {string} Apple 预警详情链接 / Apple alert details URL.
     */
    static BuildAppleAlertDetailsURL(identifier, language = "zh-CN") {
        return `https://weatherkit.apple.com/alertDetails/index.html?ids=${encodeURIComponent(identifier)}&lang=${encodeURIComponent(language)}&party=qweather`;
    }

    /**
     * 从 QWeather HTML 提取原始预警来源记录。
     * Extract raw alert source records from QWeather HTML.
     * @param {string} html QWeather 页面 HTML / QWeather page HTML.
     * @returns {{alerts: Array<object>, areaName: string, source: string}} 提取后的来源集合 / Extracted source collection.
     */
    static ExtractWeatherAlertPage(html) {
        const sourceHtml = String(html ?? "");
        let city = QWeather.#FirstWeatherAlertPageMatch(sourceHtml, /<h1[^>]*class=["'][^"']*c-submenu__location[^"']*["'][^>]*>([\s\S]*?)<\/h1>/i);
        if (!city) {
            const titleText = QWeather.#FirstWeatherAlertPageMatch(sourceHtml, /<title>([\s\S]*?)<\/title>/i);
            city = titleText.replace(/\s*(?:severe weather warning|灾害预警|天气预警).*$/i, "").trim();
        }
        const administration = QWeather.#FirstWeatherAlertPageMatch(sourceHtml, /<span[^>]*class=["'][^"']*c-submenu__location-adm[^"']*["'][^>]*>([\s\S]*?)<\/span>/i);
        const dataSource = QWeather.#FirstWeatherAlertPageMatch(sourceHtml, /<a[^>]*class=["'][^"']*data-source__txt[^"']*["'][^>]*>([\s\S]*?)<\/a>/i)
            .replace(/^(?:预警数据来源|Warning data source)\s*[:：]\s*/i, "")
            .trim();
        // 长度/标记短路：无预警块标记时跳过整页正则扫描，alerts 必为空。
        const starts = !sourceHtml.includes("c-city-warning-events") ? [] : Array.from(sourceHtml.matchAll(/<div[^>]*class=["']([^"']*\bc-city-warning-events\b[^"']*)["'][^>]*>/gi), match => ({
            index: match.index,
            contentStart: match.index + match[0].length,
            className: match[1],
        }));
        const alerts = [];

        for (const [index, start] of starts.entries()) {
            let end = index + 1 < starts.length ? starts[index + 1].index : sourceHtml.length;
            const nearbyMatch = NEARBY_WARNING_PATTERN.exec(sourceHtml.slice(start.contentStart, end));
            if (nearbyMatch) end = start.contentStart + nearbyMatch.index;
            const block = sourceHtml.slice(start.contentStart, end);
            const description = QWeather.#FirstWeatherAlertPageMatch(block, /<h3[^>]*>([\s\S]*?)<\/h3>/i);
            const issueText = QWeather.#FirstWeatherAlertPageMatch(block, /<p[^>]*>\s*((?:Issue\s+date|发布\s*日期|發布\s*日期)\s*[:：][\s\S]*?)<\/p>/i)
                .replace(/^(?:Issue\s+date|发布\s*日期|發布\s*日期)\s*[:：]\s*/i, "")
                .trim();
            const message = QWeather.#FirstWeatherAlertPageMatch(block, /<p[^>]*class=["'][^"']*warning-events__txt[^"']*["'][^>]*>([\s\S]*?)<\/p>/i);
            const standardBlock = QWeather.#ExtractWeatherAlertPageDivBlock(block, "warning-explain");
            // 先切片到 </h4> 之后再匹配 <p>，避免整块二次方回溯。
            const standardHeadingEnd = standardBlock.toLowerCase().indexOf("</h4>");
            const standard = standardHeadingEnd === -1 ? "" : QWeather.#FirstWeatherAlertPageMatch(standardBlock.slice(standardHeadingEnd + 5), /<p[^>]*>([\s\S]*?)<\/p>/i);
            const guideBlock = QWeather.#ExtractWeatherAlertPageDivBlock(block, "warning-defense__txt");
            const guidelines = Array.from(guideBlock.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi), match =>
                QWeather.#DecodeWeatherAlertPageHTML(match[1])
                    .replace(/^\s*\d+[.、]\s*/, "")
                    .trim(),
            ).filter(Boolean);
            const normalizedIssueText = QWeather.#NormalizeWeatherAlertPageIssueText(issueText);
            const issueDate = new Date(normalizedIssueText);
            if ((!description && !message) || Number.isNaN(issueDate.getTime())) continue;
            const headline = description || message;
            const parsedHeadline = QWeather.#ParseWeatherAlertPageHeadline(headline);
            const source = parsedHeadline.source || dataSource || "QWeather";

            // 颜色优先严格匹配 className，仅 unknown 时回退标题文本，
            // 防止“解除红色变更为蓝色”被标题中的红色误判。
            // 港澳暴雨黑色为最高级，广东白色为最低级；繁体紅/黃/藍与简体同级。
            const className = String(start.className ?? "").toLowerCase();
            const descriptionText = String(description ?? "").toLowerCase();
            let severity = "unknown";
            switch (true) {
                case /warning--black\b/.test(className):
                    severity = "extreme";
                    break;
                case /warning--red\b/.test(className):
                    severity = "extreme";
                    break;
                case /warning--orange\b/.test(className):
                    severity = "severe";
                    break;
                case /warning--yellow\b/.test(className):
                    severity = "moderate";
                    break;
                case /warning--blue\b/.test(className):
                    severity = "minor";
                    break;
                case /warning--white\b/.test(className):
                    severity = "minor";
                    break;
                case /黑色|\bblack\b/.test(descriptionText):
                    severity = "extreme";
                    break;
                case /红色|紅色|\bred\b/.test(descriptionText):
                    severity = "extreme";
                    break;
                case /橙色|\borange\b/.test(descriptionText):
                    severity = "severe";
                    break;
                case /黄色|黃色|\byellow\b|\bamber\b|琥珀/.test(descriptionText):
                    severity = "moderate";
                    break;
                case /蓝色|藍色|\bblue\b/.test(descriptionText):
                    severity = "minor";
                    break;
                case /白色|\bwhite\b/.test(descriptionText):
                    severity = "minor";
                    break;
            }

            alerts.push({
                description: headline,
                ...(parsedHeadline.eventName ? { eventName: parsedHeadline.eventName } : {}),
                guidelines,
                issuedTime: issueDate.toISOString(),
                message,
                reportedAt: issueDate.toISOString(),
                severity,
                source,
                standard,
            });
        }

        // 网页版同样过滤纯解除通报（与 API 版 #IsPureCancellationAlert 同口径）。
        const activeAlerts = alerts.filter(alert => !QWeather.#IsPureCancellationAlert({ headline: alert.description, description: alert.message }));
        return {
            alerts: activeAlerts,
            areaName: city || administration,
            source: activeAlerts.find(alert => alert?.source)?.source || dataSource || "QWeather",
        };
    }

    static #FetchWithTimeout(request, timeoutMs = 4000) {
        return fetchWithTimeoutCompat(request, timeoutMs, fetch);
    }

    /**
     * 抓取并提取 QWeather 灾害预警页面。
     * Fetch and extract a QWeather severe-weather page.
     * @param {string} identifier 地区标识 / Location identifier.
     * @param {string} language WeatherKit 语言 / WeatherKit language.
     * @param {Record<string, string | string[] | undefined>} requestHeaders 原请求头 / Original request headers.
     * @param {Function} [waitUntil] Workers waitUntil，非阻塞写入边缘缓存 / Workers waitUntil for non-blocking edge-cache writes.
     * @returns {Promise<{alerts: Array<object>, areaName: string, source: string}>} 来源集合 / Source collection.
     */
    static async FetchWeatherAlertPage(identifier, language = "zh-CN", requestHeaders = {}, waitUntil) {
        language = String(language ?? "zh-CN").trim() || "zh-CN";
        const cleanId = String(identifier ?? "").trim();
        const sourceUrl = QWeather.BuildWeatherAlertPageURL(cleanId, language);
        const normalizedHeaders = Object.fromEntries(Object.entries(requestHeaders).map(([key, value]) => [key.toLowerCase(), value]));
        const sourceHeaders = {
            Accept: "text/html,application/xhtml+xml",
            "Accept-Language": normalizedHeaders["accept-language"] ?? language,
            Referer: "https://www.qweather.com/",
        };
        if (normalizedHeaders["user-agent"]) sourceHeaders["User-Agent"] = normalizedHeaders["user-agent"];

        // 实际 URL 只分 en/zh，缓存键语言归一化后跨入口共享。
        const cacheLang = language.toLowerCase().startsWith("en") ? "en" : "zh";
        const cacheKey = `https://cache.internal/qweather/alert-page/${encodeURIComponent(cleanId)}?lang=${cacheLang}`;
        const l1Hit = alertPageL1Get(cacheKey);
        if (l1Hit) {
            Console.info("✅ QWeather.FetchWeatherAlertPage", "Using L1 cache");
            return l1Hit;
        }
        if (isWorkersRuntime()) return QWeather.#FetchWeatherAlertPageOnce(cleanId, language, sourceUrl, sourceHeaders, cacheKey, waitUntil);
        // Singleflight：同键已有在途抓页则加入，不重复查 L2 与回源；
        // L2 命中、负缓存与 waitUntil 写缓存语义保留在 Once 内不变。
        const inflight = alertPageInflight.get(cacheKey);
        if (inflight) return cloneCacheValue(await inflight);
        const task = QWeather.#FetchWeatherAlertPageOnce(cleanId, language, sourceUrl, sourceHeaders, cacheKey, waitUntil);
        alertPageInflight.set(cacheKey, task);
        try {
            return await task;
        } finally {
            if (alertPageInflight.get(cacheKey) === task) alertPageInflight.delete(cacheKey);
        }
    }

    static async #FetchWeatherAlertPageOnce(identifier, language, sourceUrl, sourceHeaders, cacheKey, waitUntil) {
        const cache = globalThis.caches?.default;
        if (cache) {
            try {
                const cached = await matchCacheWithTimeout(cache, new Request(cacheKey, { method: "GET" }));
                if (cached) {
                    const parsed = await readCachedJsonWithTimeout(cached);
                    if (Array.isArray(parsed?.alerts)) {
                        // 按 L2 实际年龄回填 L1 剩余 TTL，防陈旧窗口翻倍；
                        // cachedAt 缺失/无效按已耗尽处理（剩余 0 不回填、仍返回本次命中）。
                        const ttlMs = (parsed.alerts.length > 0 ? 180 : 60) * 1000;
                        const cachedAt = Number(parsed?.cachedAt);
                        const remainingMs = Number.isFinite(cachedAt) && cachedAt > 0 ? ttlMs - Math.max(0, Date.now() - cachedAt) : 0;
                        delete parsed.cachedAt;
                        if (remainingMs > 0) alertPageL1Set(cacheKey, parsed, remainingMs);
                        Console.info("✅ QWeather.FetchWeatherAlertPage", "Using cache");
                        return parsed;
                    }
                }
            } catch {}
        }

        Console.info("☑️ QWeather.FetchWeatherAlertPage", `url: ${sourceUrl}`, `language: ${language}`);
        const sourceResponse = await QWeather.#FetchWithTimeout(
            {
                url: sourceUrl.toString(),
                headers: sourceHeaders,
                "auto-cookie": false,
            },
            4500,
        );
        const status = Number(sourceResponse.statusCode ?? sourceResponse.status);
        const headerEntries = Object.entries(sourceResponse.headers ?? {});
        const contentType = String(
            headerEntries.find(([key]) => key.toLowerCase() === "content-type")?.[1] ??
                (typeof sourceResponse.headers?.get === "function" ? sourceResponse.headers.get("content-type") : undefined) ??
                "",
        );
        Console.info("QWeather.FetchWeatherAlertPage", `status: ${status}`, `contentType: ${contentType || "undefined"}`);
        // 部分客户端运行时不提供 .ok：只有 ok 明确为 false 或状态码非 2xx 才判失败。
        if (sourceResponse.ok === false || (Number.isFinite(status) && (status < 200 || status >= 300))) {
            Console.warn("QWeather.FetchWeatherAlertPage", `upstreamStatus: ${status}`);
            return { alerts: [], areaName: "", source: "QWeather" };
        }
        if (!contentType.toLowerCase().includes("text/html")) {
            Console.warn("QWeather.FetchWeatherAlertPage", `unexpectedContentType: ${contentType || "undefined"}`);
            return { alerts: [], areaName: "", source: "QWeather" };
        }
        const contentLength = Number(
            headerEntries.find(([key]) => key.toLowerCase() === "content-length")?.[1] ??
                (typeof sourceResponse.headers?.get === "function" ? sourceResponse.headers.get("content-length") : undefined),
        );
        if (Number.isFinite(contentLength) && contentLength > QWeather.#MaximumWeatherAlertPageSize) {
            Console.warn("QWeather.FetchWeatherAlertPage", `contentLength too large: ${contentLength}`);
            return { alerts: [], areaName: "", source: "QWeather" };
        }
        const html = String(sourceResponse.body ?? "");
        if (html.length > QWeather.#MaximumWeatherAlertPageSize) throw new RangeError("QWeather alert page is too large");
        if (html.length * 4 > QWeather.#MaximumWeatherAlertPageSize) {
            const sourceSize = TEXT_ENCODER.encode(html).byteLength;
            if (Console.logLevel === "DEBUG" || Console.logLevel === "ALL") Console.debug("QWeather.FetchWeatherAlertPage", `bodyBytes: ${sourceSize}`);
            if (sourceSize > QWeather.#MaximumWeatherAlertPageSize) throw new RangeError("QWeather alert page is too large");
        }

        const extracted = QWeather.ExtractWeatherAlertPage(html);
        Console.info("✅ QWeather.FetchWeatherAlertPage", `alerts: ${extracted.alerts.length}`, `source: ${extracted.source}`);
        const areaId = identifier.match(/-(\d+)$/)?.[1];
        const result = {
            ...extracted,
            alerts: extracted.alerts.map(alert => ({
                ...alert,
                ...(areaId && !alert.areaId ? { areaId } : {}),
                ...(extracted.areaName && !alert.areaName ? { areaName: extracted.areaName } : {}),
            })),
        };
        // 空结果仅在页面带预警页结构标记时负缓存，无标记视作拦截页不写缓存。
        const hasPageStructure = html.includes("c-submenu__location") || html.includes("c-city-warning") || html.includes("data-source__txt");
        if (status === 200 && (result.alerts.length > 0 || hasPageStructure)) {
            // 非空结果缓存 180 秒，空结果 60 秒负缓存；L1 同步写入，L2 经 waitUntil 非阻塞写入。
            const hasAlerts = Array.isArray(result.alerts) && result.alerts.length > 0;
            const ttlSeconds = hasAlerts ? 180 : 60;
            alertPageL1Set(cacheKey, result, ttlSeconds * 1000);
            if (cache) {
                const putTask = async () => {
                    try {
                        const cacheResp = new Response(JSON.stringify({ ...result, cachedAt: Date.now() }), {
                            headers: {
                                "Content-Type": "application/json; charset=utf-8",
                                "Cache-Control": `public, max-age=${ttlSeconds}`,
                                "X-Cached-At": String(Date.now()),
                            },
                        });
                        await putCacheWithTimeout(cache, new Request(cacheKey, { method: "GET" }), cacheResp);
                    } catch {}
                };
                // 有 waitUntil 时延迟序列化到微任务，移出响应主链路；否则同步等待写完。
                if (typeof waitUntil === "function") { try { waitUntil(Promise.resolve().then(putTask)); } catch { await putTask(); } }
                else await putTask();
            }
        }
        return result;
    }

    async GeoAPI(path = "city/lookup") {
        Console.info("☑️ GeoAPI");
        const request = {
            url: `${this.endpoint}/geo/v2/${path}?location=${this.longitude},${this.latitude}`,
            headers: this.headers,
        };
        let metadata;
        try {
            const body = await QWeather.#FetchWithTimeout(request, 3500).then(response => JSON.parse(response?.body ?? "{}"));
            switch (body?.code) {
                case "200":
                    metadata = {
                        attributionUrl: body?.location?.[0]?.fxLink,
                        latitude: body?.location?.[0]?.lat,
                        longitude: body?.location?.[0]?.lon,
                        providerName: "和风天气",
                        locationID: body?.location?.[0]?.id,
                    };
                    break;
                default:
                    throw Error(body?.code);
            }
        } catch (error) {
            Console.error(`GeoAPI: ${sanitizeErrorMessage(error)}`);
        } finally {
            if (Console.logLevel === "DEBUG" || Console.logLevel === "ALL") Console.debug(`metadata: ${JSON.stringify(metadata, null, 2)}`);
            Console.info("✅ GeoAPI");
        }
        return metadata;
    }

    /**
     * 拉取 QWeather weatheralert/v1/current，并标准化为 WeatherAlerts.Build 可消费的来源结构。
     * Fetch QWeather weatheralert/v1/current and normalize it for WeatherAlerts.Build.
     * @returns {Promise<{metadata: object, detailsUrl: string, alerts: Array<object>, areaName: string, source: string}>} WeatherKit 顶级预警对象 / Top-level WeatherKit alert object.
     */
    async WeatherAlert() {
        Console.info("☑️ WeatherAlert");
        const failedWeatherAlerts = {
            metadata: {
                attributionUrl: "https://developer.qweather.com/attribution.html",
            },
            detailsUrl: `https://weatherkit.apple.com/alertDetails/index.html?ids=${this.latitude},${this.longitude}&lang=${encodeURIComponent(this.weatherKitLanguage)}&party=QWeather`,
            alerts: [],
            areaName: "",
            source: "国家预警信息发布中心",
        };
        const lat = Number(this.latitude), lon = Number(this.longitude);
        const latKey = Number.isFinite(lat) ? lat.toFixed(2) : this.latitude;
        const lonKey = Number.isFinite(lon) ? lon.toFixed(2) : this.longitude;
        const cacheKey = `https://cache.internal/qweather/weather-alert/${encodeURIComponent(this.endpoint)}/${latKey},${lonKey}?lang=${encodeURIComponent(this.language)}`;
        const l1Hit = weatherAlertL1Get(cacheKey);
        if (l1Hit) {
            Console.info("✅ WeatherAlert", "Using L1 cache");
            return { ...failedWeatherAlerts, ...l1Hit };
        }
        const fetchAlert = async () => {
            const cache = globalThis.caches?.default;
            if (cache) {
                try {
                    const cached = await matchCacheWithTimeout(cache, new Request(cacheKey, { method: "GET" }));
                    if (cached) {
                        const parsed = await readCachedJsonWithTimeout(cached);
                        if (Array.isArray(parsed?.alerts)) {
                            const ttlMs = parsed.alerts.length > 0 ? WEATHER_ALERT_TTL_MS : WEATHER_ALERT_EMPTY_TTL_MS;
                            const cachedAt = Number(parsed?.cachedAt);
                            const remainingMs = Number.isFinite(cachedAt) && cachedAt > 0 ? ttlMs - Math.max(0, Date.now() - cachedAt) : 0;
                            delete parsed.cachedAt;
                            if (remainingMs > 0) weatherAlertL1Set(cacheKey, parsed, remainingMs);
                            Console.info("✅ WeatherAlert", "Using L2 cache");
                            return parsed;
                        }
                    }
                } catch {}
            }
            const request = {
                url: `${this.endpoint}/weatheralert/v1/current/${this.latitude}/${this.longitude}?lang=${this.language}`,
                headers: {
                    ...this.headers,
                    Accept: "application/json",
                },
            };
            try {
                const response = await QWeather.#FetchWithTimeout(request, 3500);
                const status = Number(response?.statusCode ?? response?.status);
                if (response?.ok === false || (Number.isFinite(status) && (status < 200 || status >= 300))) {
                    Console.warn("WeatherAlert", `upstreamStatus: ${status}`);
                    return undefined;
                }
                const body = JSON.parse(response?.body ?? "{}");
                if (!body?.metadata || !Array.isArray(body?.alerts)) throw Error(JSON.stringify(body?.error ?? body?.code ?? body));
                const normalized = this.#CreateWeatherAlerts(body);
                const ttlMs = normalized.alerts.length > 0 ? WEATHER_ALERT_TTL_MS : WEATHER_ALERT_EMPTY_TTL_MS;
                weatherAlertL1Set(cacheKey, normalized, ttlMs);
                if (cache) {
                    const putTask = async () => {
                        const cachedAt = Date.now();
                        await putCacheWithTimeout(
                            cache,
                            new Request(cacheKey, { method: "GET" }),
                            new Response(JSON.stringify({ ...normalized, cachedAt }), {
                                headers: {
                                    "Content-Type": "application/json; charset=utf-8",
                                    "Cache-Control": `public, max-age=${ttlMs / 1000}`,
                                    "X-Cached-At": String(cachedAt),
                                },
                            }),
                        );
                    };
                    if (typeof this.waitUntil === "function") { try { this.waitUntil(Promise.resolve().then(putTask)); } catch { await putTask(); } }
                    else await putTask();
                }
                return normalized;
            } catch (error) {
                Console.error(`WeatherAlert: ${sanitizeErrorMessage(error)}`);
                return undefined;
            }
        };
        try {
            let normalized;
            if (isWorkersRuntime()) {
                normalized = await fetchAlert();
            } else {
                const inflight = weatherAlertInflight.get(cacheKey);
                if (inflight) {
                    normalized = cloneCacheValue(await inflight);
                } else {
                    const task = fetchAlert();
                    weatherAlertInflight.set(cacheKey, task);
                    try {
                        normalized = await task;
                    } finally {
                        if (weatherAlertInflight.get(cacheKey) === task) weatherAlertInflight.delete(cacheKey);
                    }
                }
            }
            if (normalized) return { ...failedWeatherAlerts, ...normalized };
        } finally {
            Console.info("✅ WeatherAlert");
        }
        return failedWeatherAlerts;
    }

    /**
     * 拉取 QWeather 灾害预警页面，并生成 WeatherKit 顶级预警对象。
     * Fetch a QWeather severe-weather page and build a top-level WeatherKit alert object.
     * @param {string | URL | null | undefined} url QWeather 预警页面链接 / QWeather severe-weather page URL.
     * @returns {Promise<object | undefined>} WeatherKit 顶级预警对象 / Top-level WeatherKit alert object.
     */
    async WeatherAlertWeb(url) {
        Console.info("☑️ WeatherAlertWeb");
        const identifier = QWeather.ParseWeatherAlertPageURL(url);
        if (!identifier) {
            Console.info("✅ WeatherAlertWeb", "Unsupported URL");
            return undefined;
        }
        const failedWeatherAlerts = {
            metadata: {
                attributionUrl: String(url),
            },
            detailsUrl: QWeather.BuildAppleAlertDetailsURL(identifier, this.weatherKitLanguage),
            alerts: [],
            areaName: "",
            source: "QWeather",
        };
        let weatherAlerts = failedWeatherAlerts;
        try {
            weatherAlerts = { ...failedWeatherAlerts, ...(await QWeather.FetchWeatherAlertPage(identifier, this.weatherKitLanguage, {}, this.waitUntil)) };
        } catch (error) {
            Console.error(`WeatherAlertWeb: ${sanitizeErrorMessage(error)}`);
        } finally {
            Console.info("✅ WeatherAlertWeb");
        }
        return weatherAlerts;
    }

    async WeatherNow() {
        Console.info("☑️ WeatherNow");
        const request = {
            url: `${this.endpoint}/v7/weather/now?location=${this.longitude},${this.latitude}`,
            headers: this.headers,
        };
        let currentWeather;
        try {
            const body = await QWeather.#FetchWithTimeout(request, 3500).then(response => JSON.parse(response?.body ?? "{}"));
            switch (body?.code) {
                case "200": {
                    const timeStamp = Math.trunc(Date.now() / 1000);
                    const rawPrecip = Number.parseFloat(body?.now?.precip);
                    const precipitationIntensity = Number.isFinite(rawPrecip) && rawPrecip >= 0 ? rawPrecip : 0;
                    const weatherCodeField = Weather.ConvertWeatherCodeField(body?.now?.text);
                    const precipitationPhase = ForecastNextHour.NormalizePrecipitationType(weatherCodeField?.conditionCode ?? body?.now?.text);
                    currentWeather = {
                        metadata: {
                            attributionUrl: body?.fxLink,
                            expireTime: timeStamp + 5 * 60,
                            language: "zh-CN", // `${this.language}-${this.country}`,
                            latitude: toFiniteNumber(this.latitude),
                            longitude: toFiniteNumber(this.longitude),
                            providerLogo: providerNameToLogo("和风天气", this.version),
                            providerName: "和风天气",
                            readTime: timeStamp,
                            reportedTime: Number.isFinite(new Date(body?.now?.pubTime).getTime()) ? Math.trunc(new Date(body?.now?.pubTime).getTime() / 1000) : undefined,
                            temporarilyUnavailable: false,
                            sourceType: "STATION",
                        },
                        cloudCover: toFiniteInt(body?.now?.cloud),
                        ...weatherCodeField,
                        humidity: toFiniteInt(body?.now?.humidity),
                        precipitationIntensity,
                        perceivedPrecipitationIntensity: ForecastNextHour.ConvertPrecipitationIntensity(precipitationIntensity, "mmph", precipitationPhase),
                        pressure: toFiniteNumber(body?.now?.pressure),
                        temperature: toFiniteNumber(body?.now?.temp),
                        temperatureApparent: toFiniteNumber(body?.now?.feelsLike),
                        temperatureDewPoint: toFiniteNumber(body?.now?.dew),
                        visibility: toFiniteNumber(body?.now?.vis) === undefined ? undefined : toFiniteNumber(body?.now?.vis) * 1000,
                        windDirection: toFiniteInt(body?.now?.wind360),
                        windSpeed: toFiniteNumber(body?.now?.windSpeed),
                    };
                    break;
                }
                case "204":
                case "400":
                case "401":
                case "402":
                case "403":
                case "404":
                case "429":
                case "500":
                case undefined:
                    throw Error(body?.code);
            }
        } catch (error) {
            Console.error(`WeatherNow: ${sanitizeErrorMessage(error)}`);
        } finally {
            //Console.debug(`currentWeather: ${JSON.stringify(currentWeather, null, 2)}`);
            Console.info("✅ WeatherNow");
        }
        return currentWeather;
    }

    async AirNow() {
        Console.info("☑️ AirNow");
        const request = {
            url: `${this.endpoint}/v7/air/now?location=${this.longitude},${this.latitude}`,
            headers: this.headers,
        };
        let airQuality;
        try {
            const body = await QWeather.#FetchWithTimeout(request, 3500).then(response => JSON.parse(response?.body ?? "{}"));
            switch (body?.code) {
                case "200": {
                    const timeStamp = Math.trunc(Date.now() / 1000);
                    airQuality = {
                        metadata: {
                            attributionUrl: body?.fxLink,
                            expireTime: timeStamp + 60 * 60,
                            language: "zh-CN", // `${this.language}-${this.country}`,
                            latitude: toFiniteNumber(this.latitude),
                            longitude: toFiniteNumber(this.longitude),
                            providerLogo: providerNameToLogo("和风天气", this.version),
                            providerName: "和风天气",
                            readTime: timeStamp,
                            reportedTime: Number.isFinite(new Date(body?.now?.pubTime).getTime()) ? Math.trunc(new Date(body?.now?.pubTime).getTime() / 1000) : undefined,
                            temporarilyUnavailable: false,
                            sourceType: "STATION",
                        },
                        categoryIndex: toFiniteInt(body?.now?.level),
                        index: toFiniteInt(body?.now?.aqi),
                        isSignificant: false,
                        pollutants: this.#CreatePollutantsV7(body?.now),
                        previousDayComparison: AirQuality.Config.CompareCategoryIndexes.UNKNOWN,
                        primaryPollutant: QWeather.#MapPollutantCode(body?.now?.primary),
                        scale: "HJ6332012",
                    };
                    if (!(Number.isFinite(airQuality.index) && airQuality.index >= 0 && Number.isFinite(airQuality.categoryIndex) && airQuality.categoryIndex > 0)) airQuality.metadata.temporarilyUnavailable = true;
                    // 方案 A：v7 回退为 HJ6332012，有效时固定 true（紧凑横幅）。
                    airQuality.isSignificant = airQuality.metadata.temporarilyUnavailable !== true;
                    if (body?.refer?.sources?.[0]) airQuality.metadata.providerName += `\n数据源: ${body?.refer?.sources?.[0]}`;
                    break;
                }
                case "204":
                case "400":
                case "401":
                case "402":
                case "403":
                case "404":
                case "429":
                case "500":
                case undefined:
                    throw Error(body?.code);
            }
        } catch (error) {
            Console.error(`AirNow: ${sanitizeErrorMessage(error)}`);
        } finally {
            //Console.debug(`airQuality: ${JSON.stringify(airQuality, null, 2)}`);
            Console.info("✅ AirNow");
        }
        return airQuality;
    }

    #TriggerAirCurrentSwr(cacheKey) {
        if (typeof this.waitUntil !== "function" || airCurrentSwrInflight.has(cacheKey)) return;
        airCurrentSwrInflight.add(cacheKey);
        try {
            this.waitUntil(
                this.#FetchAndStoreAirCurrent(cacheKey, { deferL2Write: false })
                    .catch(() => {})
                    .finally(() => airCurrentSwrInflight.delete(cacheKey)),
            );
        } catch {
            airCurrentSwrInflight.delete(cacheKey);
        }
    }

    async #AirQualityCurrent() {
        Console.info("☑️ AirQualityCurrent");
        const lat = Number(this.latitude), lon = Number(this.longitude);
        const cacheKey = `https://cache.internal/qweather/air-current/${encodeURIComponent(this.endpoint)}/${Number.isFinite(lat) ? lat.toFixed(2) : this.latitude},${Number.isFinite(lon) ? lon.toFixed(2) : this.longitude}`;
        const l1Entry = airCurrentL1Get(cacheKey);
        if (l1Entry !== undefined) {
            const nowMs = Date.now();
            if (nowMs < l1Entry.softExpiresAt) {
                Console.info("✅ AirQualityCurrent", "Using L1 cache");
                return { body: JSON.parse(l1Entry.text), expiresAt: l1Entry.softExpiresAt };
            }
            if (typeof this.waitUntil === "function") {
                Console.info("✅ AirQualityCurrent", "Using L1 SWR cache");
                this.#TriggerAirCurrentSwr(cacheKey);
                return { body: JSON.parse(l1Entry.text), expiresAt: Math.max(nowMs + 60_000, l1Entry.softExpiresAt) };
            }
            const refreshed = await this.#FetchAndStoreAirCurrent(cacheKey);
            if (refreshed !== undefined) return { body: JSON.parse(refreshed.text), expiresAt: refreshed.softExpiresAt };
            return { body: JSON.parse(l1Entry.text), expiresAt: Math.max(nowMs + 60_000, l1Entry.softExpiresAt) };
        }
        if (isWorkersRuntime()) {
            const result = await this.#AirQualityCurrentOnce(cacheKey);
            return result === undefined ? { body: {} } : { body: JSON.parse(result.text), expiresAt: result.expiresAt };
        }
        const inflight = airCurrentInflight.get(cacheKey);
        if (inflight) {
            const result = await inflight;
            return result === undefined ? { body: {} } : { body: JSON.parse(result.text), expiresAt: result.expiresAt };
        }
        const task = this.#AirQualityCurrentOnce(cacheKey);
        airCurrentInflight.set(cacheKey, task);
        try {
            const result = await task;
            return result === undefined ? { body: {} } : { body: JSON.parse(result.text), expiresAt: result.expiresAt };
        } finally {
            if (airCurrentInflight.get(cacheKey) === task) airCurrentInflight.delete(cacheKey);
        }
    }

    async #AirQualityCurrentOnce(cacheKey) {
        const breakerUntil = airCurrentBreaker.get(this.breakerKey);
        if (breakerUntil && Date.now() < breakerUntil) {
            Console.warn("AirQualityCurrent", "Circuit breaker open (429/403), skipping upstream");
            return undefined;
        }
        const cache = globalThis.caches?.default;
        if (cache) {
            try {
                const cached = await matchCacheWithTimeout(cache, new Request(cacheKey, { method: "GET" }));
                if (cached) {
                    const parsed = await readCachedJsonWithTimeout(cached);
                    const headerCachedAt = parseCachedAt(cached.headers?.get?.("X-Cached-At"));
                    const cachedAt = Number.isFinite(headerCachedAt) ? headerCachedAt : parseCachedAt(parsed?.cachedAt);
                    const nowMs = Date.now();
                    const softExpiresAt = cachedAt + AIR_CURRENT_SOFT_TTL_MS;
                    const hardExpiresAt = cachedAt + AIR_CURRENT_HARD_TTL_MS;
                    if (isCacheableAirCurrent(parsed?.body) && Number.isFinite(cachedAt) && cachedAt > 0 && nowMs < hardExpiresAt) {
                        const text = JSON.stringify(parsed.body);
                        airCurrentL1Set(cacheKey, text, cachedAt);
                        if (nowMs < softExpiresAt) {
                            Console.info("✅ AirQualityCurrent", "Using L2 cache");
                            return { text, expiresAt: softExpiresAt };
                        }
                        if (typeof this.waitUntil === "function") {
                            Console.info("✅ AirQualityCurrent", "Using L2 SWR cache");
                            this.#TriggerAirCurrentSwr(cacheKey);
                            return { text, expiresAt: Math.max(nowMs + 60_000, softExpiresAt) };
                        }
                        const refreshed = await this.#FetchAndStoreAirCurrent(cacheKey);
                        if (refreshed !== undefined) return { text: refreshed.text, expiresAt: refreshed.softExpiresAt };
                        return { text, expiresAt: Math.max(nowMs + 60_000, softExpiresAt) };
                    }
                }
            } catch {}
        }
        const fetched = await this.#FetchAndStoreAirCurrent(cacheKey);
        return fetched === undefined ? undefined : { text: fetched.text, expiresAt: fetched.softExpiresAt };
    }

    async #FetchAndStoreAirCurrent(cacheKey, { deferL2Write = true } = {}) {
        const breakerUntil = airCurrentBreaker.get(this.breakerKey);
        if (breakerUntil && Date.now() < breakerUntil) {
            Console.warn("AirQualityCurrent", "Circuit breaker open (429/403), skipping upstream");
            return undefined;
        }
        const cache = globalThis.caches?.default;
        const lat = Number(this.latitude), lon = Number(this.longitude);
        const request = {
            url: `${this.endpoint}/airquality/v1/current/${Number.isFinite(lat) ? lat.toFixed(2) : this.latitude}/${Number.isFinite(lon) ? lon.toFixed(2) : this.longitude}`,
            headers: this.headers,
        };
        try {
            const response = await QWeather.#FetchWithTimeout(request, 3500);
            const status = Number(response?.statusCode ?? response?.status);
            if (status === 429 || status === 403) {
                setBoundedBreaker(airCurrentBreaker, this.breakerKey, Date.now() + AIR_CURRENT_BREAKER_TTL_MS);
                Console.warn("AirQualityCurrent", `Upstream ${status}, circuit breaker open for 10 minutes`);
                return undefined;
            }
            if (response?.ok === false || (Number.isFinite(status) && (status < 200 || status >= 300))) {
                Console.warn("AirQualityCurrent", `Upstream ${status}, not cached`);
                return undefined;
            }
            const body = JSON.parse(response?.body ?? "{}");
            const bodyStatus = Number(body?.error?.status);
            if (bodyStatus === 429 || bodyStatus === 403) {
                setBoundedBreaker(airCurrentBreaker, this.breakerKey, Date.now() + AIR_CURRENT_BREAKER_TTL_MS);
                Console.warn("AirQualityCurrent", `Upstream ${bodyStatus}, circuit breaker open for 10 minutes`);
                return undefined;
            }
            if (body?.error !== undefined) throw Error(JSON.stringify(body?.error, null, 2));
            if (!isCacheableAirCurrent(body)) throw Error("pollutants/indexes empty or invalid, not cached");
            const cachedAt = Date.now();
            const text = JSON.stringify(body);
            airCurrentL1Set(cacheKey, text, cachedAt);
            if (cache) {
                const putTask = async () => {
                    await putCacheWithTimeout(
                        cache,
                        new Request(cacheKey, { method: "GET" }),
                        new Response(JSON.stringify({ cachedAt, body }), {
                            headers: {
                                "Content-Type": "application/json; charset=utf-8",
                                "Cache-Control": `public, max-age=${AIR_CURRENT_HARD_TTL_MS / 1000}`,
                                "X-Cached-At": String(cachedAt),
                            },
                        }),
                    );
                };
                if (deferL2Write && typeof this.waitUntil === "function") { try { this.waitUntil(Promise.resolve().then(putTask)); } catch { await putTask(); } }
                else await putTask();
            }
            return { text, cachedAt, softExpiresAt: cachedAt + AIR_CURRENT_SOFT_TTL_MS };
        } catch (error) {
            Console.error(`AirQualityCurrent: ${sanitizeErrorMessage(error)}`);
        } finally {
            Console.info("✅ AirQualityCurrent");
        }
        return undefined;
    }

    async Minutely() {
        Console.info("☑️ Minutely");
        // 判断可用性：当前数据源不支持这个国家/地区
        if (!QWeather.#Config.Availability.Minutely.includes(this.country)) {
            Console.warn("Minutely", `Unsupported country: ${this.country}`);
            return;
        }

        const request = {
            url: `${this.endpoint}/v7/minutely/5m?location=${this.longitude},${this.latitude}`,
            headers: this.headers,
        };
        let forecastNextHour;
        try {
            const body = await QWeather.#FetchWithTimeout(request, 3500).then(response => JSON.parse(response?.body ?? "{}"));
            switch (body?.code) {
                case "200": {
                    if (!Array.isArray(body?.minutely)) throw Error("minutely is not an array");
                    const timeStamp = Math.trunc(Date.now() / 1000);
                    const updateMs = new Date(body?.updateTime).getTime();
                    const reportedTime = Number.isFinite(updateMs) ? Math.trunc(updateMs / 1000) : timeStamp;
                    let minuteStemp = Number.isFinite(updateMs) ? Math.floor(updateMs / 60000) * 60 : Math.floor(timeStamp / 60) * 60;
                    forecastNextHour = {
                        metadata: {
                            attributionUrl: body?.fxLink,
                            expireTime: timeStamp + ForecastNextHour.ExpirationInterval,
                            language: "zh-CN", // `${this.language}-${this.country}`, // body?.lang,
                            latitude: toFiniteNumber(this.latitude),
                            longitude: toFiniteNumber(this.longitude),
                            providerLogo: providerNameToLogo("和风天气", this.version),
                            providerName: "和风天气",
                            readTime: timeStamp,
                            reportedTime,
                            temporarilyUnavailable: false,
                            sourceType: "MODELED",
                        },
                        condition: [],
                        forecastEnd: 0,
                        forecastStart: minuteStemp,
                        minutes: body.minutely
                            .map((minutely, index) => {
                                const minute = {
                                    perceivedPrecipitationIntensity: 0,
                                    precipitationChance: 0,
                                    precipitationIntensity: (toFiniteNumber(minutely?.precip) ?? 0) * 12,
                                    precipitationType: minutely?.type,
                                    startTime: Number.isFinite(new Date(minutely?.fxTime).getTime()) ? Math.trunc(new Date(minutely?.fxTime).getTime() / 1000) : minuteStemp + index * 300,
                                };
                                let minutes = [{ ...minute }, { ...minute }, { ...minute }, { ...minute }, { ...minute }];
                                minutes = minutes.map((minute, index) => {
                                    minute.startTime = minute.startTime + index * 60;
                                    return minute;
                                });
                                return minutes;
                            })
                            .flat(Number.POSITIVE_INFINITY),
                        summary: [],
                    };
                    forecastNextHour.minutes.length = Math.min(85, forecastNextHour.minutes.length);
                    // updateTime/fxTime 落后时裁掉已结束分钟再切片（与彩云一致）；
                    // 全部过期标记暂不可用，不凭过期分钟翻雨。
                    forecastNextHour.minutes = ForecastNextHour.TrimPastMinutes(forecastNextHour.minutes, timeStamp);
                    if (forecastNextHour.minutes.length === 0) forecastNextHour.metadata.temporarilyUnavailable = true;
                    // 以首个分钟的实际 startTime 锚定起止，避免 updateTime 与 fxTime 不对齐。
                    if (Number.isFinite(forecastNextHour.minutes[0]?.startTime)) forecastNextHour.forecastStart = forecastNextHour.minutes[0].startTime;
                    forecastNextHour.forecastEnd = forecastNextHour.forecastStart + 60 * forecastNextHour.minutes.length;
                    forecastNextHour.minutes = ForecastNextHour.SmoothMinutes(ForecastNextHour.Minute(forecastNextHour.minutes, body?.summary, "mmph"));
                    forecastNextHour.summary = ForecastNextHour.Summary(forecastNextHour.minutes, this.version);
                    forecastNextHour.condition = ForecastNextHour.Condition(forecastNextHour.summary, this.version);
                    // 苹果原厂动态两档有效期：summary 含有效降水（clear === false）时 120 秒（与降水期实况统一），
                    // 全程无降水时 300 秒；有效期不超过分钟预报本身的覆盖终点
                    //（短数据时收紧，空数据时不回拨过期时间）。
                    const hasPrecipitation = forecastNextHour.summary.some(item => item.clear === false);
                    forecastNextHour.metadata.expireTime = timeStamp + (hasPrecipitation ? ForecastNextHour.ExpirationInterval : ForecastNextHour.ClearExpirationInterval);
                    if (forecastNextHour.forecastEnd > timeStamp) forecastNextHour.metadata.expireTime = Math.min(forecastNextHour.metadata.expireTime, forecastNextHour.forecastEnd);
                    // 下限保护：短覆盖/全过期时 expireTime 至少 now+30s，防客户端风暴。
                    forecastNextHour.metadata.expireTime = Math.max(forecastNextHour.metadata.expireTime, timeStamp + 30);
                    break;
                }
                case "204":
                case "400":
                case "401":
                case "402":
                case "403":
                case "404":
                case "429":
                case "500":
                case undefined:
                    throw Error(body?.code);
            }
        } catch (error) {
            Console.error(`Minutely: ${sanitizeErrorMessage(error)}`);
        } finally {
            //Console.debug(`forecastNextHour: ${JSON.stringify(forecastNextHour, null, 2)}`);
            Console.info("✅ Minutely");
        }
        return forecastNextHour;
    }

    async Hourly(hours = 168) {
        Console.info("☑️ Hourly", `host: ${this.endpoint}`);
        const request = {
            url: `${this.endpoint}/v7/weather/${hours}h?location=${this.longitude},${this.latitude}`,
            headers: this.headers,
        };
        let forecastHourly;
        try {
            const body = await QWeather.#FetchWithTimeout(request, 3500).then(response => JSON.parse(response?.body ?? "{}"));
            switch (body?.code) {
                case "200": {
                    const timeStamp = Math.trunc(Date.now() / 1000);
                    forecastHourly = {
                        metadata: {
                            attributionUrl: body?.fxLink,
                            expireTime: timeStamp + 60 * 60,
                            language: "zh-CN", // `${this.language}-${this.country}`, // body?.lang,
                            latitude: toFiniteNumber(this.latitude),
                            longitude: toFiniteNumber(this.longitude),
                            providerLogo: providerNameToLogo("和风天气", this.version),
                            providerName: "和风天气",
                            readTime: timeStamp,
                            // WeatherKit metadata 的 uint 时间字段使用 Unix epoch 秒，不能写入 Date 的毫秒值。
                            reportedTime: Number.isFinite(new Date(body?.updateTime).getTime()) ? Math.trunc(new Date(body?.updateTime).getTime() / 1000) : timeStamp,
                            temporarilyUnavailable: false,
                            sourceType: "STATION",
                        },
                        hours: (Array.isArray(body?.hourly) ? body.hourly : []).map(hourly => {
                            return {
                                cloudCover: clampFiniteInt(hourly?.cloud, 0, 100),
                                // cloudCoverHighAltPct: 0, // Not given
                                // cloudCoverLowAltPct: 0, // Not given
                                // cloudCoverMidAltPct: 0, // Not given
                                ...Weather.ConvertWeatherCodeField(hourly?.text),
                                // daylight: false, // Not given
                                forecastStart: Number.isFinite(new Date(hourly?.fxTime).getTime()) ? Math.trunc(new Date(hourly?.fxTime).getTime() / 1000) : undefined,
                                humidity: clampFiniteInt(hourly?.humidity, 0, 100),
                                // perceivedPrecipitationIntensity: "", // Not given
                                precipitationAmount: toFiniteNumber(hourly?.precip),
                                precipitationChance: clampFiniteInt(hourly?.pop, 0, 100),
                                precipitationIntensity: toFiniteNumber(hourly?.precip),
                                // precipitationType: "", // Not given
                                pressure: toFiniteNumber(hourly?.pressure),
                                // pressureTrend: "", // Not given
                                // snowfallAmount: 0, // Not given
                                // snowfallIntensity: 0, // Not given
                                temperature: toFiniteNumber(hourly?.temp),
                                // temperatureApparent: 0, // Not given
                                temperatureDewPoint: toFiniteNumber(hourly?.dew),
                                // uvIndex: 0, // Not given
                                // visibility: 0, // Not given
                                windDirection: clampFiniteInt(hourly?.wind360, 0, 360),
                                // windGust: 0, // Not given
                                windSpeed: toFiniteNumber(hourly?.windSpeed),
                            };
                        }).filter(hour => Number.isFinite(hour.forecastStart)),
                    };
                    if (!Array.isArray(forecastHourly.hours) || forecastHourly.hours.length === 0) forecastHourly.metadata.temporarilyUnavailable = true;
                    break;
                }
                case "204":
                case "400":
                case "401":
                case "402":
                case "403":
                case "404":
                case "429":
                case "500":
                case undefined:
                    throw Error(body?.code);
            }
        } catch (error) {
            Console.error(`Hourly: ${sanitizeErrorMessage(error)}`);
        } finally {
            //Console.debug(`airQuality: ${JSON.stringify(forecastHourly, null, 2)}`);
            Console.info("✅ Hourly");
        }
        return forecastHourly;
    }

    async Daily(days = 10) {
        Console.info("☑️ Daily", `host: ${this.endpoint}`);
        const request = {
            url: `${this.endpoint}/v7/weather/${days}d?location=${this.longitude},${this.latitude}`,
            headers: this.headers,
        };
        let forecastDaily;
        try {
            const body = await QWeather.#FetchWithTimeout(request, 3500).then(response => JSON.parse(response?.body ?? "{}"));
            switch (body?.code) {
                case "200": {
                    const timeStamp = Math.trunc(Date.now() / 1000);
                    const reportedTime = new Date(body?.updateTime);
                    const metadata = {
                        attributionUrl: body?.fxLink,
                        expireTime: timeStamp + 60 * 60,
                        language: "zh-CN", // `${this.language}-${this.country}`, // body?.lang,
                        latitude: toFiniteNumber(this.latitude),
                        longitude: toFiniteNumber(this.longitude),
                        providerLogo: providerNameToLogo("和风天气", this.version),
                        providerName: "和风天气",
                        readTime: timeStamp,
                        // WeatherKit metadata 的 uint 时间字段使用 Unix epoch 秒，不能写入 Date 的毫秒值。
                        reportedTime: Number.isFinite(reportedTime.getTime()) ? Math.trunc(reportedTime.getTime() / 1000) : timeStamp,
                        temporarilyUnavailable: false,
                        sourceType: "STATION",
                    };
                    const offsetMatch = String(body?.updateTime ?? "").match(/([+-]\d{2}:\d{2}|Z)$/i);
                    const tzOffset = offsetMatch ? offsetMatch[1] : "+08:00";
                    forecastDaily = {
                        metadata: metadata,
                        days: (Array.isArray(body?.daily) ? body.daily : []).map(daily => {
                            const parsedMs = Date.parse(`${daily?.fxDate}T00:00:00${tzOffset}`);
                            const timeStamp = Number.isFinite(parsedMs) ? Math.trunc(parsedMs / 1000) : undefined;
                            return {
                                forecastStart: timeStamp,
                                forecastEnd: timeStamp === undefined ? undefined : timeStamp + 24 * 3600, // 24 hours
                                // conditionCode: Weather.ConvertWeatherCode(daily?.textDay), // Not given (用白天数据代替)
                                // humidity 用一整天的数据代替
                                // humidityMax: daily?.humidity, // Not Accurate
                                // humidityMin: daily?.humidity, // Not Accurate
                                maxUvIndex: clampFiniteInt(daily?.uvIndex, 0, Number.MAX_SAFE_INTEGER),
                                moonPhase: Weather.ConvertMoonPhase(daily?.moonPhase),
                                moonrise: this.#ConvertTimeStamp(daily?.fxDate, daily?.moonrise, tzOffset),
                                moonset: this.#ConvertTimeStamp(daily?.fxDate, daily?.moonset, tzOffset),
                                // QWeather does not provide WeatherKit's paired by-type totals.
                                // Keep Apple's scalar/by-type amount pair atomic during the merge.
                                // precipitationAmountByType: [], // Not given
                                // precipitationChance: 0, // Not given
                                // precipitationType: "", // Not given
                                // snowfallAmount: 0, // Not given
                                // solarMidnight: 0, // Not given
                                // solarNoon: 0, // Not given
                                sunrise: this.#ConvertTimeStamp(daily?.fxDate, daily?.sunrise, tzOffset),
                                // sunriseAstronomical: 0, // Not given
                                // sunriseCivil: 0, // Not given
                                // sunriseNautical: 0, // Not given
                                sunset: this.#ConvertTimeStamp(daily?.fxDate, daily?.sunset, tzOffset),
                                // sunsetAstronomical: 0, // Not given
                                // sunsetCivil: 0, // Not given
                                // sunsetNautical: 0, // Not given
                                temperatureMax: toFiniteNumber(daily?.tempMax),
                                // temperatureMaxTime: 0, // Not given
                                temperatureMin: toFiniteNumber(daily?.tempMin),
                                // temperatureMinTime: 0, // Not given
                                // visibilityMax: 0, // Not given
                                // visibilityMin: 0, // Not given
                                // windGustSpeedMax: 0, // Not given
                                windSpeedAvg: toFiniteNumber(daily?.windSpeedDay) === undefined || toFiniteNumber(daily?.windSpeedNight) === undefined ? undefined : (toFiniteNumber(daily?.windSpeedDay) * 7 + toFiniteNumber(daily?.windSpeedNight) * 17) / 24, // 加权平均：白天7小时，晚上17小时
                                // windSpeedMax: 0, // Not given
                                daytimeForecast: {
                                    forecastStart: timeStamp === undefined ? undefined : timeStamp + 7 * 3600, // 7 hours
                                    forecastEnd: timeStamp === undefined ? undefined : timeStamp + 7 * 3600 + 12 * 3600, // 7 + 12 hours
                                    // cloudCover: 0, // Not given
                                    // cloudCoverHighAltPct: 0, // Not given
                                    // cloudCoverLowAltPct: 0, // Not given
                                    // cloudCoverMidAltPct: 0, // Not given
                                    ...Weather.ConvertWeatherCodeField(daily?.textDay),
                                    // humidity 用一整天的数据代替
                                    // humidityMax: daily?.humidity, // Not Accurate
                                    // humidityMin: daily?.humidity, // Not Accurate
                                    // The daily total cannot be reused as a daytime-only accumulated amount.
                                    // precipitationAmountByType: [], // Not given
                                    // precipitationChance: 0, // Not given
                                    // precipitationType: "", // Not given
                                    // snowfallAmount: 0, // Not given
                                    // temperatureMax: 0, // Not given
                                    // temperatureMin: 0, // Not given
                                    // visibility 用一整天的数据代替
                                    // visibilityMax: 0, // Not given
                                    // visibilityMin: 0, // Not given
                                    windDirection: clampFiniteInt(daily?.wind360Day, 0, 360),
                                    // windGustSpeedMax: 0, // Not given
                                    windSpeed: toFiniteNumber(daily?.windSpeedDay),
                                    // windSpeedMax: 0, // Not given
                                },
                                overnightForecast: {
                                    forecastStart: timeStamp === undefined ? undefined : timeStamp + 19 * 3600, // 19 hours
                                    forecastEnd: timeStamp === undefined ? undefined : timeStamp + 19 * 3600 + 12 * 3600, // 19 + 12 hours
                                    // cloudCover: 0, // Not given
                                    // cloudCoverHighAltPct: 0, // Not given
                                    // cloudCoverLowAltPct: 0, // Not given
                                    // cloudCoverMidAltPct: 0, // Not given
                                    ...Weather.ConvertWeatherCodeField(daily?.textNight),
                                    // humidity 用一整天的数据代替
                                    // humidityMax: daily?.humidity, // Not Accurate
                                    // humidityMin: daily?.humidity, // Not Accurate
                                    // The daily total cannot be reused as an overnight-only accumulated amount.
                                    // precipitationAmountByType: [], // Not given
                                    // precipitationChance: 0, // Not given
                                    // precipitationType: "", // Not given
                                    // snowfallAmount: 0, // Not given
                                    // temperatureMax: 0, // Not given
                                    // temperatureMin: 0, // Not given
                                    // visibility 用一整天的数据代替
                                    // visibilityMax: 0, // Not given
                                    // visibilityMin: 0, // Not given
                                    windDirection: clampFiniteInt(daily?.wind360Night, 0, 360),
                                    // windGustSpeedMax: 0, // Not given
                                    windSpeed: toFiniteNumber(daily?.windSpeedNight),
                                    // windSpeedMax: 0, // Not given
                                },
                            };
                        }).filter(day => Number.isFinite(day.forecastStart)),
                    };
                    if (!Array.isArray(forecastDaily.days) || forecastDaily.days.length === 0) forecastDaily.metadata.temporarilyUnavailable = true;
                    break;
                }
                case "204":
                case "400":
                case "401":
                case "402":
                case "403":
                case "404":
                case "429":
                case "500":
                case undefined:
                    throw Error(body?.code);
            }
        } catch (error) {
            Console.error(`Daily: ${sanitizeErrorMessage(error)}`);
        } finally {
            //Console.debug(`airQuality: ${JSON.stringify(forecastDaily, null, 2)}`);
            Console.info("✅ Daily");
        }
        return forecastDaily;
    }

    async #HistoricalAir(locationID = "", date = formatCstYesterdayYmd()) {
        Console.info("☑️ HistoricalAir", `locationID: ${locationID}`, `date: ${date}`);
        const cacheKey = `https://cache.internal/qweather/historical-air/${encodeURIComponent(locationID)}/${encodeURIComponent(date)}`;
        const l1Text = historicalAirL1Get(cacheKey);
        if (l1Text !== undefined) {
            Console.info("✅ HistoricalAir", "Using L1 cache");
            return JSON.parse(l1Text);
        }
        if (isWorkersRuntime()) {
            const text = await this.#HistoricalAirOnce(locationID, date, cacheKey);
            return text === undefined ? {} : JSON.parse(text);
        }
        // Singleflight：同 (locationID, date) 并发合并为一次任务；任务只回传
        // JSON 字符串，各调用方解析为独立副本，失败时各得空对象且不缓存。
        const inflight = historicalAirInflight.get(cacheKey);
        if (inflight) {
            const text = await inflight;
            return text === undefined ? {} : JSON.parse(text);
        }
        const task = this.#HistoricalAirOnce(locationID, date, cacheKey);
        historicalAirInflight.set(cacheKey, task);
        try {
            const text = await task;
            return text === undefined ? {} : JSON.parse(text);
        } finally {
            if (historicalAirInflight.get(cacheKey) === task) historicalAirInflight.delete(cacheKey);
        }
    }

    async #HistoricalAirOnce(locationID, date, cacheKey) {
        const breakerUntil = historicalAirBreaker.get(this.breakerKey);
        if (breakerUntil && Date.now() < breakerUntil) {
            Console.warn("HistoricalAir", "Circuit breaker open (429/403), skipping upstream");
            return undefined;
        }
        const cache = globalThis.caches?.default;
        if (cache) {
            try {
                const cached = await matchCacheWithTimeout(cache, new Request(cacheKey, { method: "GET" }));
                if (cached) {
                    const parsed = await readCachedJsonWithTimeout(cached);
                    const cachedAt = parseCachedAt(parsed?.cachedAt);
                    const expiresAt = cachedAt + HISTORICAL_AIR_TTL_MS;
                    if (isCacheableHistoricalAir(parsed?.body) && Number.isFinite(expiresAt) && Date.now() < expiresAt) {
                        const text = JSON.stringify(parsed.body);
                        historicalAirL1Set(cacheKey, text, expiresAt);
                        Console.info("✅ HistoricalAir", "Using L2 cache");
                        return text;
                    }
                }
            } catch {}
        }
        const request = {
            url: `${this.endpoint}/v7/historical/air?location=${locationID}&date=${date}`,
            headers: this.headers,
        };
        try {
            const response = await QWeather.#FetchWithTimeout(request, 3500);
            const status = Number(response?.statusCode ?? response?.status);
            if (status === 403 || status === 429) {
                setBoundedBreaker(historicalAirBreaker, this.breakerKey, Date.now() + HISTORICAL_AIR_BREAKER_TTL_MS);
                Console.warn("HistoricalAir", `Upstream ${status}, circuit breaker open for 10 minutes`);
                return undefined;
            }
            if (response?.ok === false || (Number.isFinite(status) && (status < 200 || status >= 300))) {
                Console.warn("HistoricalAir", `Upstream ${status}, not cached`);
                return undefined;
            }
            const body = JSON.parse(response?.body ?? "{}");
            switch (body?.code) {
                case "200": {
                    // 无逐小时数据的 200 不缓存，避免把暂时缺数毒化 6 小时。
                    if (!isCacheableHistoricalAir(body)) return undefined;
                    const cachedAt = Date.now();
                    const text = JSON.stringify(body);
                    historicalAirL1Set(cacheKey, text, cachedAt + HISTORICAL_AIR_TTL_MS);
                    if (cache) {
                        const putTask = async () => {
                            await putCacheWithTimeout(
                                cache,
                                new Request(cacheKey, { method: "GET" }),
                                new Response(JSON.stringify({ cachedAt, body }), {
                                    headers: {
                                        "Content-Type": "application/json; charset=utf-8",
                                        "Cache-Control": `public, max-age=${HISTORICAL_AIR_TTL_MS / 1000}`,
                                    },
                                }),
                            );
                        };
                        if (typeof this.waitUntil === "function") {
                            try {
                                this.waitUntil(Promise.resolve().then(putTask));
                            } catch {
                                await putTask();
                            }
                        } else await putTask();
                    }
                    return text;
                }
                case "403":
                case "429":
                    setBoundedBreaker(historicalAirBreaker, this.breakerKey, Date.now() + HISTORICAL_AIR_BREAKER_TTL_MS);
                    Console.warn("HistoricalAir", `Upstream code ${body.code}, circuit breaker open for 10 minutes`);
                    return undefined;
                case "204":
                case "400":
                case "401":
                case "402":
                case "404":
                case "500":
                case undefined:
                    throw Error(body?.code);
            }
        } catch (error) {
            Console.error(`HistoricalAir: ${sanitizeErrorMessage(error)}`);
        } finally {
            Console.info("✅ HistoricalAir");
        }
        return undefined;
    }

    #CreateWeatherAlerts(body) {
        Console.info("☑️ CreateWeatherAlerts");
        const convertedAlerts = (Array.isArray(body?.alerts) ? body.alerts : []).map(alert => this.#CreateWeatherAlert(alert)).filter(Boolean);
        Console.info("✅ CreateWeatherAlerts");
        return {
            alerts: convertedAlerts,
            areaName: convertedAlerts.find(alert => alert?.areaName)?.areaName ?? "",
            source: convertedAlerts.find(alert => alert?.source)?.source || (Array.isArray(body?.metadata?.attributions) ? body.metadata.attributions : []).find(item => item && !/延迟|过时|disclaimer|delayed|outdated/i.test(item)) || "国家预警信息发布中心",
        };
    }

    /**
     * 将单条 QWeather 预警转成 Apple alertDetails JSON 的中间记录。
     * Convert one QWeather alert item to the intermediate record used by Apple alertDetails JSON.
     * @param {any} alert QWeather alerts[] 项；senderName 为签发者，areaName 为受影响区域，onsetTime 为事件开始时间，eventType.name 为本地化事件名，eventType.code 用于分类和 token。
     * QWeather alerts[] item; senderName is the issuer, areaName is the affected area, onsetTime is the event onset, eventType.name is the localized event name, and eventType.code supplies the category and token.
     * @returns {object | undefined} 标准化后的预警记录 / Normalized alert record.
     */
    static #IsPureCancellationAlert(alert) {
        const status = String(alert?.status ?? "").trim().toLowerCase();
        const headline = String(alert?.headline ?? "").trim();
        const description = String(alert?.description ?? "").trim();
        const text = `${headline} ${description}`;
        const keepActivePattern = /部分解除|解除部分|继续发布|繼續發布|仍维持|仍維持|继续生效|繼續生效|变更为|變更為|升级为|升級為|降级为|降級為|partially\s+(?:cancelled|canceled)|remains?\s+in\s+effect|continues?\s+in\s+effect/i;
        if (keepActivePattern.test(text)) return false;
        if (status === "cancel" || status === "cancelled" || status === "canceled") return true;
        if (/解除.{0,24}(?:预警|警报|預警|警報)/.test(headline)) return true;
        if (/\b(?:cancelled|canceled|cancellation)\b/i.test(headline)) return true;
        return false;
    }

    #CreateWeatherAlert(alert) {
        const issuedTime = this.#DateISOString(alert?.issuedTime || alert?.effectiveTime);
        if (!issuedTime) return undefined;
        if (QWeather.#IsPureCancellationAlert(alert)) return undefined;
        const effectiveTime = this.#DateISOString(alert?.effectiveTime) || issuedTime;
        const expireTime = this.#DateISOString(alert?.expiresTime || alert?.expireTime);
        const eventOnsetTime = this.#DateISOString(alert?.eventOnsetTime || alert?.onsetTime || alert?.effectiveTime) || effectiveTime;
        const eventEndTime = this.#DateISOString(alert?.eventEndTime || alert?.endTime || alert?.expiresTime || alert?.expireTime);
        const source = String(alert?.senderName ?? "").trim();
        const areaId = String(alert?.areaId ?? alert?.areaCode ?? "").trim();
        const areaName = String(alert?.areaName ?? "").trim();
        const token = String(alert?.token ?? alert?.eventType?.code ?? alert?.icon ?? "").trim();
        const eventCode = Number(alert?.eventType?.code);
        const eventName = String(alert?.eventType?.name ?? "").trim();
        return {
            ...(areaId ? { areaId } : {}),
            ...(areaName ? { areaName } : {}),
            certainty: alert?.certainty ?? "unknown",
            description: String(alert?.headline ?? "").trim(),
            effectiveTime,
            ...(eventEndTime ? { eventEndTime } : {}),
            eventOnsetTime,
            ...(expireTime ? { expireTime } : {}),
            guidelines: this.#SplitWeatherAlertGuidelines(alert?.instruction ?? alert?.instructions),
            identifier: alert?.id,
            ...(alert?.importance ? { importance: alert.importance } : {}),
            issuedTime,
            ...(eventName ? { eventName } : {}),
            message: (String(alert?.description ?? "").trim() || String(alert?.headline ?? "").trim()).replace(/^\p{Ll}/u, character => character.toUpperCase()),
            phenomenon: (QWeather.#Config.WeatherAlert.EventCategories.find(({ codes }) => codes.some(([start, end]) => eventCode >= start && eventCode <= end))?.category ?? eventName) || "Other",
            responses: Array.isArray(alert?.responseTypes) ? alert.responseTypes.map(response => String(response ?? "").trim()).filter(Boolean) : [],
            reportedAt: issuedTime,
            ...(alert?.significance ? { significance: alert.significance } : {}),
            ...(source ? { source } : {}),
            severity: alert?.severity ?? "unknown",
            standard: "",
            ...(token ? { token } : {}),
            urgency: alert?.urgency ?? "unknown",
        };
    }

    #Metadata(attributionUrl = `https://www.qweather.com/`, sourceType = "MODELED", temporarilyUnavailable = false) {
        const timeStamp = Math.trunc(Date.now() / 1000);
        return {
            longitude: toFiniteNumber(this.longitude),
            providerName: "和风天气",
            providerLogo: providerNameToLogo("和风天气", this.version),
            reportedTime: timeStamp,
            latitude: toFiniteNumber(this.latitude),
            expireTime: timeStamp + 60 * 60,
            language: this.weatherKitLanguage || "zh-CN",
            attributionUrl,
            temporarilyUnavailable,
            readTime: timeStamp,
            sourceType,
        };
    }

    /**
     * 创建 WeatherKit 格式污染物对象（airquality/v1/current 数据源）。
     * @link https://dev.qweather.com/docs/airquality/
     * @param {Array<{
     *   code: string,
     *   concentration: { value: number, unit: string },
     *   subIndexes?: Array<{ code: string, aqi: number }>
     * }>} pollutantsObj - 原始污染物数组。
     * @param {string} [scaleCode] - 目标指数口径 code（如 cn-mee / us-epa）。
     * @returns {Array<{
     *   pollutantType: string,
     *   amount: number,
     *   units: string,
     *   index?: number
     * }>} 转换后的污染物数组。
     */
    #CreatePollutants(pollutantsObj, scaleCode) {
        Console.info("☑️ CreatePollutants");
        if (Console.logLevel === "DEBUG" || Console.logLevel === "ALL") Console.debug(`pollutantsObj: ${JSON.stringify(pollutantsObj)}`);

        // TODO: what is ppmC? https://dev.qweather.com/docs/resource/air-info/#pollutants
        // 单位归一化：和风实测可能返回上标 ³、µ(U+00B5) 或 ASCII ug/ 变体，
        // 不归一化会使 #Config.Units 查找落空、污染物被 filter 滤空。
        const normalizeUnit = unit => typeof unit === "string"
            ? unit.trim().toLowerCase().replaceAll("³", "3").replaceAll("µ", "μ").replace(/ug\//i, "μg/")
            : unit;
        const rawPollutants = Array.isArray(pollutantsObj) ? pollutantsObj : [];
        const pollutants = rawPollutants
            .filter(pollutant => pollutant?.concentration && normalizeUnit(pollutant.concentration.unit) !== "ppmc")
            .map(({ code, concentration, subIndexes }) => {
                const unit = normalizeUnit(concentration.unit);
                const value = toFiniteNumber(concentration.value) ?? -1;
                const pollutantType = QWeather.#Config.Pollutants[code];
                const indexObj = (Array.isArray(subIndexes) ? subIndexes : []).find(subIndex => subIndex?.code === scaleCode);
                if (scaleCode && !indexObj) Console.warn("CreatePollutants", `No index for ${pollutantType} was found for required scale`);

                const friendlyUnits = AirQuality.Config.Units.Friendly;
                const { ugm3, mgm3, ppb, ppm } = AirQuality.Config.Units.WeatherKit;
                switch (unit) {
                    case friendlyUnits.MILLIGRAMS_PER_CUBIC_METER:
                        return { pollutantType, amount: AirQuality.ConvertUnit(value, mgm3, ugm3), units: ugm3, index: scaleCode ? (indexObj?.aqi ?? -1) : undefined };
                    case friendlyUnits.PARTS_PER_MILLION:
                        return { pollutantType, amount: AirQuality.ConvertUnit(value, ppm, ppb), units: ppb, index: scaleCode ? (indexObj?.aqi ?? -1) : undefined };
                    default:
                        return { pollutantType, amount: value, units: QWeather.#Config.Units[unit], index: scaleCode ? (indexObj?.aqi ?? -1) : undefined };
                }
            })
            // 过滤 nmhc 等未映射污染物，防止 undefined 进入 FlatBuffer 编码
            .filter(p => p.pollutantType && p.pollutantType !== "NOT_AVAILABLE" && p.units);

        if (pollutants.length === 0) {
            if (rawPollutants.length > 0) Console.warn("CreatePollutants", `pollutants filtered empty, raw units: ${JSON.stringify(rawPollutants.map(p => p?.concentration?.unit))}`);
            else Console.warn("CreatePollutants", "pollutantsObj empty or missing");
        }
        Console.info("✅ CreatePollutants");
        return pollutants;
    }

    static #MapPollutantCode(raw) {
        if (typeof raw !== "string" || !raw.trim()) return "NOT_AVAILABLE";
        const trimmed = raw.trim();
        if (QWeather.#Config.Pollutants[trimmed]) return QWeather.#Config.Pollutants[trimmed];
        const lower = trimmed.toLowerCase();
        if (QWeather.#Config.Pollutants[lower]) return QWeather.#Config.Pollutants[lower];
        const normalized = lower.replace(/\./g, "p").replace(/_/g, "");
        if (QWeather.#Config.Pollutants[normalized]) return QWeather.#Config.Pollutants[normalized];
        if (normalized === "pm25" || normalized === "pm2p5") return "PM2_5";
        return "NOT_AVAILABLE";
    }

    /**
     * 创建 WeatherKit 格式污染物对象（v7/air/now 与 historical/air 数据源）。
     * @link https://dev.qweather.com/docs/resource/unit/
     * @param {Object} pollutantsObj - v7 接口返回的污染物键值对象。
     * @returns {Array<{amount: number, pollutantType: string, units: string}>} 转换后的污染物数组。
     */
    #CreatePollutantsV7(pollutantsObj) {
        Console.info("☑️ CreatePollutantsV7");
        if (Console.logLevel === "DEBUG" || Console.logLevel === "ALL") Console.debug(`pollutantsObj: ${JSON.stringify(pollutantsObj)}`);

        const { mgm3, ugm3 } = AirQuality.Config.Units.WeatherKit;
        const pollutants = Object.entries(pollutantsObj && typeof pollutantsObj === "object" ? pollutantsObj : {})
            .map(([name, amount]) => {
                const parsedAmount = Number.parseFloat(amount);
                const safeAmount = Number.isFinite(parsedAmount) ? parsedAmount : -1;
                switch (name) {
                    case "co":
                        return {
                            amount: AirQuality.ConvertUnit(safeAmount, mgm3, ugm3),
                            pollutantType: QWeather.#Config.Pollutants[name],
                            units: ugm3,
                        };
                    case "no":
                    case "no2":
                    case "so2":
                    case "o3":
                    case "nox":
                    case "pm25":
                    case "pm2p5":
                    case "pm10":
                        return {
                            amount: safeAmount,
                            pollutantType: QWeather.#Config.Pollutants[name],
                            units: ugm3,
                        };
                    default:
                        return null;
                }
            })
            .filter(Boolean);

        Console.info("✅ CreatePollutantsV7");
        return pollutants;
    }

    #currentAirQualityCache = new Map();
    #yesterdayAirQualityPrefetch = null;

    prefetchAirQualityCurrent(forcePrimaryPollutant = true) {
        return this.CurrentAirQuality(forcePrimaryPollutant).catch(() => undefined);
    }

    /**
     * 在 Hono 入口与 Apple 回源并行预热城市网格与昨日空气质量（请求级实例内复用同一 Promise，
     * Workers 下跨请求零共享且同请求内绝不重复下载 500 KB 城市网格或重复请求 /v7/historical/air）。
     */
    prefetchYesterdayAirQuality(qweatherCache, setCache) {
        if (!this.#yesterdayAirQualityPrefetch) {
            this.#yesterdayAirQualityPrefetch = QWeather.ResolveLocationInfo(this.latitude, this.longitude, qweatherCache, setCache, this.waitUntil).then(locInfo => {
                return this.YesterdayAirQuality(locInfo);
            });
            this.#yesterdayAirQualityPrefetch.catch(() => {});
        }
        return this.#yesterdayAirQualityPrefetch;
    }

    getPrefetchedYesterdayAirQuality() {
        return this.#yesterdayAirQualityPrefetch;
    }

    async CurrentAirQuality(forcePrimaryPollutant = true) {
        const key = Boolean(forcePrimaryPollutant);
        if (!this.#currentAirQualityCache.has(key)) this.#currentAirQualityCache.set(key, this.#CurrentAirQualityOnce(forcePrimaryPollutant));
        const result = await this.#currentAirQualityCache.get(key);
        return cloneAirQualityResult(result);
    }

    async #CurrentAirQualityOnce(forcePrimaryPollutant = true) {
        // 判断可用性：当前数据源不支持这个国家/地区
        if (!QWeather.#Config.Availability.AirQuality.includes(this.country)) {
            Console.warn("CurrentAirQuality", `Unsupported country: ${this.country}`);
            return {
                metadata: this.#Metadata(`https://www.qweather.com/air/a/${this.latitude},${this.longitude}?from=AppleWeatherService`, undefined, true),
                pollutants: [],
                previousDayComparison: AirQuality.Config.CompareCategoryIndexes.UNKNOWN,
            };
        }

        const findSupportedIndex = indexes => {
            Console.info("☑️ findSupportedIndex");

            // 国内国标口径：优先 cn-mee，海外指数仅作无国标时的回退。
            const supportedCodes = ["cn-mee", "cn-mee-1h", "us-epa", "us-epa-nc", "eu-eea"];
            for (const code of supportedCodes) {
                const index = (Array.isArray(indexes) ? indexes : []).find(item => item?.code === code);
                if (index) {
                    Console.info("✅ indexCodeToScale", `index.code: ${index.code}`);
                    return index;
                }
            }

            return {};
        };

        const indexCodeToScale = code => {
            Console.info("☑️ indexCodeToScale", `code: ${code}`);

            const { HJ6332012, EPA_NowCast, EU_EAQI } = AirQuality.Config.Scales;
            switch (code) {
                // We don't need calcualtion so they are same
                case "cn-mee":
                case "cn-mee-1h":
                    Console.info("✅ indexCodeToScale", "HJ6332012");
                    return HJ6332012;
                case "us-epa":
                case "us-epa-nc":
                    Console.info("✅ indexCodeToScale", "EPA_NowCast");
                    return EPA_NowCast;
                case "eu-eea":
                    Console.info("✅ indexCodeToScale", "EU_EAQI");
                    return EU_EAQI;
                default:
                    Console.error("indexCodeToScale", "不支持的code");
                    return {};
            }
        };

        Console.info("☑️ CurrentAirQuality");
        const { body: airQualityCurrent, expiresAt: airCurrentExpiresAt } = await this.#AirQualityCurrent();
        if (!Array.isArray(airQualityCurrent.pollutants)) {
            Console.error("AirQuality", "Failed to get current air quality data.");
            return {
                metadata: this.#Metadata(
                    // TODO: &lang=zh
                    `https://www.qweather.com/air/a/${this.latitude},${this.longitude}?from=AppleWeatherService`,
                    undefined,
                    true,
                ),
                pollutants: [],
                previousDayComparison: AirQuality.Config.CompareCategoryIndexes.UNKNOWN,
            };
        }

        const supportedIndex = findSupportedIndex(airQualityCurrent.indexes);
        const scale = indexCodeToScale(supportedIndex?.code);

        const particularAirQuality = {
            metadata: this.#Metadata(
                // TODO: &lang=zh
                `https://www.qweather.com/air/a/${this.latitude},${this.longitude}?from=AppleWeatherService`,
            ),
            pollutants: this.#CreatePollutants(airQualityCurrent.pollutants, supportedIndex?.code),
            previousDayComparison: AirQuality.Config.CompareCategoryIndexes.UNKNOWN,
        };

        if (!supportedIndex?.code || !scale?.categories) {
            Console.error("AirQuality", "No supported index found", `airQualityCurrent.indexes[].code = ${JSON.stringify(Array.isArray(airQualityCurrent.indexes) ? airQualityCurrent.indexes.map(index => index?.code) : [])}`);
            return {
                ...particularAirQuality,
                metadata: { ...particularAirQuality.metadata, temporarilyUnavailable: true },
                index: -1,
                isSignificant: false,
                categoryIndex: -1,
                primaryPollutant: "NOT_AVAILABLE",
                scale: AirQuality.ToWeatherKitScale(AirQuality.Config.Scales.HJ6332012.weatherKitScale),
            };
        }

        const index = supportedIndex.aqi === null || supportedIndex.aqi === undefined || supportedIndex.aqi === "" ? NaN : Number(supportedIndex.aqi);
        const suppliedCategoryIndex = Number.parseInt(supportedIndex.level, 10);
        // QWeather 允许 level 为 null；此时按同一 scale 的区间回算，避免 NaN 编码成无效等级 0。
        const categoryIndex = Number.isFinite(suppliedCategoryIndex) && suppliedCategoryIndex > 0 ? suppliedCategoryIndex : AirQuality.CategoryIndex(index, scale.categories);
        const apiPrimaryPollutant = QWeather.#Config.Pollutants[supportedIndex.primaryPollutant?.code] || "NOT_AVAILABLE";
        Console.debug(`apiPrimaryPollutant: ${apiPrimaryPollutant}`);

        if (!forcePrimaryPollutant && apiPrimaryPollutant === "NOT_AVAILABLE") {
            Console.info("CurrentAirQuality", "Max index of pollutants is <= 50, primaryPollutant will be NOT_AVAILABLE.");
        }

        const airQuality = {
            metadata: this.#Metadata(
                // TODO: &lang=zh
                `https://www.qweather.com/air/a/${this.latitude},${this.longitude}?from=AppleWeatherService`,
            ),
            categoryIndex,
            index,
            // 方案 A：国内 HJ6332012 有效时固定 true（原厂紧凑横幅），海外 scale 按阈值。
            isSignificant: scale === AirQuality.Config.Scales.HJ6332012 ? Number.isFinite(index) && index >= 0 && categoryIndex > 0 : categoryIndex >= scale.categories.significantIndex,
            ...particularAirQuality,
            primaryPollutant: apiPrimaryPollutant,
            scale: AirQuality.ToWeatherKitScale(scale.weatherKitScale),
        };

        if (airQuality.primaryPollutant === "NOT_AVAILABLE") {
            const calculatedPrimaryPollutant = AirQuality.PrimaryPollutant(particularAirQuality.pollutants, scale.categories);
            const level1Upper = scale.categories?.ranges?.find(range => range.categoryIndex === 1)?.indexes?.[1] ?? 50;
            const isNotAvailable = !forcePrimaryPollutant && calculatedPrimaryPollutant.index <= level1Upper;
            if (isNotAvailable) {
                Console.info("CurrentAirQuality", `Max index of pollutants ${calculatedPrimaryPollutant.pollutantType} = ${calculatedPrimaryPollutant.index} is <= ${level1Upper}, primaryPollutant will be set to NOT_AVAILABLE.`);
            }
            if (!isNotAvailable) {
                if (calculatedPrimaryPollutant.pollutantType && calculatedPrimaryPollutant.pollutantType !== "NOT_AVAILABLE") {
                    airQuality.primaryPollutant = calculatedPrimaryPollutant.pollutantType;
                } else if (forcePrimaryPollutant && particularAirQuality.pollutants.length > 0 && scale === AirQuality.Config.Scales.HJ6332012) {
                    const fallbackCalc = AirQuality.Pollutants2AQI(
                        { pollutants: particularAirQuality.pollutants },
                        { AirQuality: { Current: { Index: { Provider: "Calculate", ForceCNPrimaryPollutants: true } } } },
                    );
                    if (fallbackCalc?.primaryPollutant && fallbackCalc.primaryPollutant !== "NOT_AVAILABLE") {
                        airQuality.primaryPollutant = fallbackCalc.primaryPollutant;
                    }
                }
            }
        }

        // AQI 为小时级观测，客户端 expireTime 保底至少 1800s（30 分钟），
        // 避免服务端 10 分钟 L1/L2 软缓存临期时把客户端有效期压至数秒导致地图定位气泡显示「--」或卡片消失。
        if (Number.isFinite(airCurrentExpiresAt)) {
            const minClientExpire = airQuality.metadata.readTime + 1800;
            airQuality.metadata.expireTime = Math.max(minClientExpire, Math.min(airQuality.metadata.expireTime, Math.trunc(airCurrentExpiresAt / 1000) + 1800));
        }
        if (!(Number.isFinite(airQuality.index) && airQuality.index >= 0 && Number.isFinite(airQuality.categoryIndex) && airQuality.categoryIndex > 0)) {
            airQuality.metadata = { ...airQuality.metadata, temporarilyUnavailable: true };
        }
        Console.info("✅ CurrentAirQuality");
        return airQuality;
    }

    async YesterdayAirQuality(locationInfo) {
        if (Console.logLevel === "INFO" || Console.logLevel === "DEBUG" || Console.logLevel === "ALL") Console.info("☑️ YesterdayAirQuality", `locationInfo ${JSON.stringify(locationInfo)}`);
        const failedAirQuality = {
            metadata: this.#Metadata(undefined, undefined, true),
            categoryIndex: -1,
            pollutants: [],
        };

        // 判断可用性：当前数据源不支持这个国家/地区
        if (!QWeather.#Config.Availability.AirQuality.includes(this.country)) {
            Console.warn("YesterdayAirQuality", `Unsupported country: ${this.country}`);
            return failedAirQuality;
        }

        // Some locationID at Hong Kong and Macau with length 9 is supported
        if (!locationInfo || locationInfo.iso === "TW" || String(locationInfo?.id ?? "").length !== 9) {
            Console.error("YesterdayAirQuality", "Unsupported location");
            return failedAirQuality;
        }

        const nowMs = Date.now();
        const historicalAir = await this.#HistoricalAir(locationInfo.id, formatCstYesterdayYmd(nowMs));
        if (!historicalAir.airHourly) {
            Console.error("YesterdayAirQuality", `Failed to get HistoricalAir(${locationInfo.id})`);
            return failedAirQuality;
        }

        const cnHour = new Date(nowMs + 8 * 3600 * 1000).getUTCHours();
        const yesterdayYmd = formatCstYesterdayYmd(nowMs);
        const airHourly = Array.isArray(historicalAir.airHourly) ? historicalAir.airHourly : [];
        let hourlyEntry = airHourly.find(item => {
            if (!item?.pubTime) return false;
            const ms = Date.parse(item.pubTime);
            if (!Number.isFinite(ms)) return false;
            return formatCstYmd(ms) === yesterdayYmd && new Date(ms + 8 * 3600 * 1000).getUTCHours() === cnHour;
        });
        if (!hourlyEntry && airHourly.length > cnHour && !airHourly.some(item => item?.pubTime)) {
            hourlyEntry = airHourly[cnHour];
        }
        if (!hourlyEntry) {
            Console.warn("YesterdayAirQuality", `No matching hourly record for CN hour ${cnHour}`);
            return failedAirQuality;
        }
        const categoryIndex = toFiniteInt(hourlyEntry.level);
        const index = toFiniteInt(hourlyEntry.aqi);
        if (!(Number.isFinite(index) && index >= 0 && Number.isFinite(categoryIndex) && categoryIndex > 0)) return failedAirQuality;
        const pollutants = this.#CreatePollutantsV7(hourlyEntry);
        Console.debug(`hour: ${cnHour}`, `index: ${index}`);

        if (Console.logLevel === "INFO" || Console.logLevel === "DEBUG" || Console.logLevel === "ALL") Console.info("✅ YesterdayAirQuality", `pollutants: ${JSON.stringify(pollutants)}`, `categoryIndex: ${categoryIndex}`);
        return {
            metadata: this.#Metadata(historicalAir.fxLink),
            categoryIndex,
            index,
            pollutants,
            primaryPollutant: QWeather.#MapPollutantCode(hourlyEntry.primary),
            scale: AirQuality.ToWeatherKitScale(AirQuality.Config.Scales.HJ6332012.weatherKitScale),
        };
    }

    #ConvertTimeStamp(fxDate, time, tzOffset = "+08:00") {
        if (!fxDate || !time) return undefined;
        const ms = Date.parse(`${fxDate}T${time}:00${tzOffset}`);
        return Number.isFinite(ms) ? Math.trunc(ms / 1000) : undefined;
    }

    #DateISOString(value) {
        if (!value) return "";
        const date = new Date(value);
        return Number.isNaN(date.getTime()) ? "" : date.toISOString();
    }

    #SplitWeatherAlertGuidelines(instruction) {
        return String(instruction ?? "")
            .split(/\r?\n/)
            .map(line => line.replace(/^\s*\d+[.、]\s*/, "").trim())
            .filter(Boolean);
    }

    /**
     * 解码 QWeather 灾害预警页面中的 HTML 文本。
     * Decode HTML text from a QWeather severe-weather page.
     * @param {string} value HTML 文本 / HTML text.
     * @returns {string} 纯文本 / Plain text.
     */
    // HTML 数字实体码点校验：非有限、越界或落在代理区时保留原始实体文本，避免 String.fromCodePoint 抛 RangeError。
    static #DecodeCodePoint(entity, codePoint) {
        if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return entity;
        return String.fromCodePoint(codePoint);
    }

    static #DecodeWeatherAlertPageHTML(value) {
        const namedEntities = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", deg: "°", mdash: "—", ndash: "–", ldquo: "“", rdquo: "”", hellip: "…", middot: "·" };
        // 单次扫描解码：数值实体与命名实体一并处理，&#38;lt; 不会被二次解码为 <。
        const decoded = String(value ?? "")
            .replace(/<br\s*\/?\s*>/gi, "\n")
            .replace(/<[^>]*>/g, "")
            .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, body) => {
                if (body.startsWith("#x") || body.startsWith("#X")) return QWeather.#DecodeCodePoint(entity, Number.parseInt(body.slice(2), 16));
                if (body.startsWith("#")) return QWeather.#DecodeCodePoint(entity, Number(body.slice(1)));
                return namedEntities[body.toLowerCase()] ?? entity;
            });
        return decoded
            .replace(/\r/g, "")
            .replace(/[ \t]+\n/g, "\n")
            .replace(/\n[ \t]+/g, "\n")
            .replace(/[ \t]{2,}/g, " ")
            .replace(/\n{3,}/g, "\n\n")
            .trim();
    }

    static #FirstWeatherAlertPageMatch(source, pattern, fallback = "") {
        const match = source.match(pattern);
        return match ? QWeather.#DecodeWeatherAlertPageHTML(match[1]) : fallback;
    }

    // 按 div 嵌套深度提取指定 class 的块内容，避免内层 </div> 截断标准/防御指南。
    static #ExtractWeatherAlertPageDivBlock(block, className) {
        const openingPattern = new RegExp(`<div[^>]*class=["'][^"']*${className}[^"']*["'][^>]*>`, "i");
        const opening = block.match(openingPattern);
        if (!opening) return "";
        const contentStart = opening.index + opening[0].length;
        const tagPattern = /<\/?div\b[^>]*>/gi;
        tagPattern.lastIndex = contentStart;
        let depth = 1;
        let tag;
        while ((tag = tagPattern.exec(block)) !== null) {
            depth += tag[0].startsWith("</") ? -1 : 1;
            if (depth === 0) return block.slice(contentStart, tag.index);
        }
        return block.slice(contentStart);
    }

    // 规范化发布日期：兼容多空格、斜杠/点分隔与无时区（默认 +08:00），其余形态原样交给 Date。
    static #NormalizeWeatherAlertPageIssueText(issueText) {
        const text = String(issueText ?? "").trim();
        if (!text) return text;
        const chinese = text.match(/^(\d{4})年(\d{1,2})月(\d{1,2})日(?:\s*(\d{1,2})[时時](\d{1,2})分(?:(\d{1,2})秒)?)?$/);
        if (chinese) {
            const [, year, month, day, hour = "0", minute = "0", second = "0"] = chinese;
            const pad = value => String(value).padStart(2, "0");
            return `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:${pad(second)}+08:00`;
        }
        const match = text.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2})(\.\d+)?)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i);
        if (!match) return text;
        const [, year, month, day, hour = "0", minute = "0", second = "0", fraction = "", zone] = match;
        const pad = value => String(value).padStart(2, "0");
        let offset = "+08:00";
        if (zone) offset = /^z$/i.test(zone) ? "Z" : `${zone.slice(0, 3)}:${zone.slice(-2)}`;
        return `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:${pad(second)}${fraction}${offset}`;
    }

    static #ParseWeatherAlertPageHeadline(description) {
        const title = String(description ?? "").trim();
        const chinese = title.match(/^(.+?)(?:继续|繼續)?(?:发布|更新|变更|發布|變更)\s*[:：]?\s*(.+)$/);
        if (chinese?.[1] && chinese?.[2]) {
            // 签发者后常跟发布时间戳（如“气象台2026年08月13日20时45分变更…”），剥离尾部时间。
            const source = chinese[1].trim().replace(/(?:\d{4}年)?\d{1,2}月\d{1,2}日(?:\d{1,2}[时時]\d{1,2}分)?$/, "").trim();
            return { eventName: chinese[2].trim(), source: source || chinese[1].trim() };
        }

        // 中段限长且不跨句，避免长标题无 by 时 [\s\S]* 回溯。
        const cap = title.match(/^(.+?)\s+issued\s+(?:[^.]{1,160}?\s+)?by\s+(.+)$/i);
        if (cap?.[1] && cap?.[2]) return { eventName: cap[1].trim(), source: cap[2].trim() };

        const issued = title.match(/^(.+?)\s+issued\b\s*[:：]?\s*(.+)$/i);
        if (issued?.[1] && issued?.[2]) {
            const context = issued[2].trim();
            const capContext = /^(?:for\b|\d{1,2}[/:.-]|\p{L}+\s+(?:\d{1,2}\b|at\b|until\b))/iu.test(context);
            return capContext ? { eventName: issued[1].trim(), source: "" } : { eventName: context, source: issued[1].trim() };
        }

        const issues = title.match(/^(.+?)\s+issues?\b\s*[:：]?\s*(.+)$/i);
        if (issues?.[1] && issues?.[2]) return { eventName: issues[2].trim(), source: issues[1].trim() };
        return { eventName: title, source: "" };
    }
}
