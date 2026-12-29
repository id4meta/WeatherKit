import { Lodash as _, Console, fetch } from "@nsnanocat/util";
import providerNameToLogo from "../function/providerNameToLogo.mjs";
import AirQuality from "./AirQuality.mjs";
import ForecastNextHour from "./ForecastNextHour.mjs";
import Weather from "./Weather.mjs";
import { formatCoordBucket, sanitizeErrorMessage } from "../function/sanitizeLog.mjs";
import { fetchWithTimeoutCompat, isWorkersRuntime, matchCacheWithTimeout, putCacheWithTimeout, readCachedJsonWithTimeout } from "../function/runtimeGuards.mjs";

const PRECIPITATION_SKYCON_SET = new Set(["LIGHT_RAIN", "MODERATE_RAIN", "HEAVY_RAIN", "STORM_RAIN", "LIGHT_SNOW", "MODERATE_SNOW", "HEAVY_SNOW", "STORM_SNOW"]);

const scaleFinite = (value, factor = 1, round = false, clamp = undefined) => {
    if (value === null || value === undefined || value === "") return undefined;
    const number = Number(value);
    if (!Number.isFinite(number)) return undefined;
    let scaled = number * factor;
    if (round) scaled = Math.round(scaled);
    if (clamp) scaled = Math.min(clamp.max, Math.max(clamp.min, scaled));
    return scaled;
};
const PERCENT_CLAMP = { min: 0, max: 100 };

// 缓存软硬双过期策略（秒）：软过期内直接命中，软硬之间返回旧值并后台 SWR 刷新，超硬过期同步回源。
// realtime/minutely 软硬统一（45/120）：消除同包跨时刻分裂，挂后台 2 分钟以上切回同步回源不返旧快照。
const CACHE_TTL = {
    REALTIME_SOFT: 45,
    REALTIME_HARD: 120,
    MINUTELY_SOFT: 45,
    MINUTELY_HARD: 120,
    HOURLY_SOFT: 600,
    HOURLY_HARD: 1800,
    DAILY_SOFT: 1200,
    DAILY_HARD: 3600,
};

// 上游分层超时（毫秒）：轻量单端点快速失败保秒开，聚合大包稍宽容防子请求雪崩。
const FETCH_TIMEOUT_MS = {
    LIGHT: 3000,
    AGGREGATE: 4500,
};

// Isolate 进程内 L1 内存热缓存（模块级共享）：key 与 L2 #BuildCacheKey(...) 一致，
// 存储 { body, cachedAt, softTtlMs, hardTtlMs }；命中时删除重插做轻量 LRU。
const MAX_L1_ENTRIES = 192;
const l1Cache = new Map();
let l1TotalWeight = 0;
const l1Delete = cacheKey => {
    const entry = l1Cache.get(cacheKey);
    if (!entry) return false;
    l1TotalWeight -= entry.weight ?? 1;
    return l1Cache.delete(cacheKey);
};
const swrInflight = new Set();
// 跨请求 Singleflight（模块级共享）：同缓存键的并发回源合并为一次在途任务，
// 后到请求直接加入同一 Promise；任务落定后由发起方 finally 移除。
const inflightFetches = new Map();
const inflightWeathers = new Map();
const l1Get = cacheKey => {
    const entry = l1Cache.get(cacheKey);
    if (!entry) return undefined;
    l1Cache.delete(cacheKey);
    l1Cache.set(cacheKey, entry);
    return entry;
};
// 只读新鲜条目：超硬过期返回 undefined 并删除，未过期做 LRU 触碰。
const l1GetFresh = cacheKey => {
    const entry = l1Cache.get(cacheKey);
    if (!entry) return undefined;
    if (Date.now() - entry.cachedAt >= entry.hardTtlMs) {
        l1Delete(cacheKey);
        return undefined;
    }
    l1Cache.delete(cacheKey);
    l1Cache.set(cacheKey, entry);
    return entry;
};
// 严格解析 L2 年龄头：非字符串、空串、非正数或非有限一律 NaN；
// 未来时钟钳制：超前 60 秒以上视为无效，60 秒内钳到当前时刻。
const parseCachedAt = headerVal => {
    if (typeof headerVal !== "string" || !headerVal.trim()) return NaN;
    const n = Number(headerVal);
    if (!Number.isFinite(n) || n <= 0) return NaN;
    const now = Date.now();
    if (n > now + 60_000) return NaN;
    return Math.min(n, now);
};
// begin 解析：null/undefined/空串/非有限一律 undefined，避免 Number("") 强转 0。
// 长周期逐小时 begin 归一到东八区当日零点：与预热 dailyStart 键一致，
// 独立逐小时请求不再按当前小时分片缓存；合并按 forecastStart 对齐跳过更早源项。
// 仅当 begin 落在昨日 21..23 时（即 dayStart + 86400 <= now + 1800，Apple dailyStart - 2h 偏移）才进位至今日零点，
// 防止夜间 21:00–23:59 CST 实时请求被误进位到次日零点而丢失当晚 2 小时数据。
const normalizeHourlyBegin = begin => {
    const dayStart = Math.floor((begin + 8 * 3600) / 86400) * 86400 - 8 * 3600;
    const nowSec = Math.floor(Date.now() / 1000);
    return begin - dayStart >= 21 * 3600 && dayStart + 86400 <= nowSec + 1800 ? dayStart + 86400 : dayStart;
};
const parseBegin = begin => {
    if (begin === undefined || begin === null || begin === "") return undefined;
    const n = Number(begin);
    return Number.isFinite(n) ? n : undefined;
};
// 空值安全数值：null/undefined/空串/非有限一律 NaN，避免误判 0。
const toFiniteNum = value => (value !== null && value !== undefined && value !== "" && Number.isFinite(Number(value)) ? Number(value) : NaN);
const finiteOrUndefined = value => {
    const number = toFiniteNum(value);
    return Number.isFinite(number) ? number : undefined;
};
// 核心数组非空校验：status ok 但核心数组为空的响应不得入 L1/L2，
// 否则空包在硬 TTL 内持续毒化缓存；realtime/alert 无核心数组不误伤。
const coreArrayOk = (body, subfield) => {
    const result = body?.result?.[subfield];
    // realtime 字段残缺（无温度/天况）的 status ok 体同样不得毒化缓存。
    if (subfield === "realtime") return Number.isFinite(toFiniteNum(result?.temperature)) && typeof result?.skycon === "string" && result.skycon.length > 0;
    if (subfield === "minutely") {
        if (!Array.isArray(result?.precipitation_2h) || result.precipitation_2h.length === 0) return false;
        // server_time 距今满 85 分钟时 2 小时序列已全部过期（末段亦过时），
        // 拒绝写入并在 L1/L2 读回时淘汰；缺失/非有限不误伤。
        const serverTime = toFiniteNum(body?.server_time ?? body?.result?.server_time);
        if (Number.isFinite(serverTime) && Math.trunc(Date.now() / 1000) - serverTime >= 85 * 60) return false;
        return true;
    }
    if (subfield === "hourly" || subfield === "daily") return Array.isArray(result?.skycon) && result.skycon.length > 0;
    return true;
};
const isCacheableBody = (body, subfield) => body?.status === "ok" && (!subfield || (body?.result?.[subfield]?.status === "ok" && coreArrayOk(body, subfield)));
// 步数校验：非有限或小于 1 时回退默认值。
const normalizeSteps = (steps, fallback) => {
    const n = Number(steps);
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
};
// L1 权重上限（工程设计值）：hourly/daily 大包权重 4，realtime/minutely 权重 1，
// 总权重与条目数均以 192 为上限，防止大包条目堆满 isolate 堆内存。
const l1WeightOf = cacheKey => (/\/caiyun\/v2\.6\/(?:hourly|daily|weather)\//.test(cacheKey) ? 4 : 1);
const l1Set = (cacheKey, body, softTtlMs, hardTtlMs, cachedAt = Date.now()) => {
    // 单调守卫：已有更新条目时不被旧结果覆写。
    const existing = l1Cache.get(cacheKey);
    if (existing && existing.cachedAt > cachedAt) return;
    if (existing) l1Delete(cacheKey);
    const weight = l1WeightOf(cacheKey);
    l1Cache.set(cacheKey, { body, cachedAt, softTtlMs, hardTtlMs, weight });
    l1TotalWeight += weight;
    // 过半权重时顺带淘汰已超硬过期的条目（按权重判定，大包占满时亦可达）。
    if (l1TotalWeight > MAX_L1_ENTRIES / 2) {
        const now = Date.now();
        for (const [key, entry] of l1Cache) {
            if (key !== cacheKey && now - entry.cachedAt >= entry.hardTtlMs) l1Delete(key);
        }
    }
    while (l1Cache.size > MAX_L1_ENTRIES || l1TotalWeight > MAX_L1_ENTRIES) {
        const oldestKey = l1Cache.keys().next().value;
        if (oldestKey === undefined || oldestKey === cacheKey) break;
        l1Delete(oldestKey);
    }
};

export default class ColorfulClouds {
    static clearL1Cache() {
        // 只清 L1 条目：swrInflight 由后台刷新完成时的 finally 自行移除，清掉它会让一次正在进行的刷新失去去重标记。
        l1Cache.clear();
        l1TotalWeight = 0;
    }

    constructor(parameters, token, waitUntil) {
        this.Name = "ColorfulClouds";
        this.Version = "4.3.0";
        Console.log(`🟧 ${this.Name} v${this.Version}`);
        this.endpoint = `https://api.caiyunapp.com/v2.6/${token}/${parameters.longitude},${parameters.latitude}`;
        this.headers = { Referer: "https://caiyunapp.com/" };
        this.token = token;
        this.waitUntil = typeof waitUntil === "function" ? waitUntil : undefined;
        this.version = parameters.version;
        this.language =
            ColorfulClouds.#Config.Language[
                String(parameters.language ?? "")
                    .trim()
                    .toLowerCase()
            ] ?? ColorfulClouds.#Config.Language[""];
        this.latitude = parameters.latitude;
        this.longitude = parameters.longitude;
        this.country = parameters.country;
        this.weatherKitLanguage = String(parameters.weatherKitLanguage ?? parameters.language ?? "").trim() || "zh-CN";
    }

    // 输出版本视图：共享同一实例的缓存/在途任务/诊断状态，仅 version 不同。
    // WK3 被动 JSON 分支需要 v2 标量形态时复用 v3 预热实例，不重复回源。
    withOutputVersion(version) {
        if (this.version === version) return this;
        const view = new ColorfulClouds(
            { latitude: this.latitude, longitude: this.longitude, language: this.language, country: this.country, version, weatherKitLanguage: this.weatherKitLanguage },
            this.token,
            this.waitUntil,
        );
        view.#state = this.#state;
        view.language = this.language;
        view.endpoint = this.endpoint;
        view.headers = this.headers;
        return view;
    }

    // 共享状态收拢为单对象：输出版本视图按引用共享，原始值字段（熔断标记等）
    // 在视图创建后更新亦同步可见，不绕过熔断重复回源。
    #state = {
        cache: { alert: {}, realtime: {}, minutely: {}, hourly: {}, daily: {} },
        inflight: {},
        inflightWeatherBegin: undefined,
        yesterdayInflight: undefined,
        yesterdayTargetHourTs: undefined,
        // 聚合预取实际发起且失败时置位，熔断重端点二次回源。
        weatherPrefetchFailed: false,
        // 缓存命中来源与年龄（供诊断日志读取，不参与编码输出）
        cacheMeta: {},
    };

    getCacheMeta(kind) {
        return this.#state.cacheMeta[kind];
    }

    static #Config = {
        Language: {
            "": "zh_CN",
            ja: "ja",
            "ja-jp": "ja",
            en: "en_US",
            "en-gb": "en_GB",
            "en-au": "en_US",
            "en-ca": "en_US",
            "en-us": "en_US",
            zh: "zh_CN",
            "zh-cn": "zh_CN",
            "zh-hans": "zh_CN",
            "zh-hans-cn": "zh_CN",
            "zh-sg": "zh_CN",
            "zh-hant": "zh_TW",
            "zh-hant-hk": "zh_TW",
            "zh-hant-mo": "zh_TW",
            "zh-hant-tw": "zh_TW",
            "zh-hk": "zh_TW",
            "zh-mo": "zh_TW",
            "zh-tw": "zh_TW",
        },
        Pollutants: {
            co: "CO",
            no: "NO",
            no2: "NO2",
            so2: "SO2",
            o3: "OZONE",
            nox: "NOX",
            pm25: "PM2_5",
            pm10: "PM10",
            other: "NOT_AVAILABLE",
        },
        WeatherAlert: {
            Events: {
                "01": "台风",
                "02": "暴雨",
                "03": "暴雪",
                "04": "寒潮",
                "05": "大风",
                "06": "沙尘暴",
                "07": "高温",
                "08": "干旱",
                "09": "雷电",
                10: "冰雹",
                11: "霜冻",
                12: "大雾",
                13: "霾",
                14: "道路结冰",
                15: "森林火险",
                16: "雷雨大风",
                17: "春季沙尘天气趋势预警",
                18: "沙尘",
            },
            // v2.6 字符串键与 v3 CAP 数字键方向相反，必须拆表：
            // 混表时数值 code 丢前导零（如 204）切出 "4" 会命中 CAP 的 minor，
            // 把红色最高级预警反转成蓝色最低级。
            SeveritiesV2: {
                "00": "unknown",
                "01": "minor",
                "02": "moderate",
                "03": "severe",
                "04": "extreme",
            },
            SeveritiesV3CAP: {
                1: "extreme",
                2: "severe",
                3: "moderate",
                4: "minor",
                5: "unknown",
            },
            Sources: {
                1: "US National Weather Service",
                2: "Environment and Climate Change Canada",
            },
            Certainties: {
                1: "observed",
                2: "likely",
                3: "possible",
                4: "unlikely",
                5: "unknown",
            },
            Urgencies: {
                1: "immediate",
                2: "expected",
                3: "future",
                4: "past",
                5: "unknown",
            },
            Categories: {
                1: "Geo",
                2: "Met",
                3: "Safety",
                4: "Security",
                5: "Rescue",
                6: "Fire",
                7: "Health",
                8: "Env",
                9: "Transport",
                10: "Infra",
                11: "CBRNE",
                12: "Other",
            },
        },
        Availability: {
            Minutely: [
                "CN",
            ],
            AirQuality: ["CN"],
        },
    };

    #BuildCacheKey(kind, extraQuery = "", coordPrecision = 2) {
        const coordKey = value => {
            const n = toFiniteNum(value);
            if (!Number.isFinite(n)) return String(value ?? "");
            const fixed = n.toFixed(coordPrecision);
            return /^-0(\.0+)?$/.test(fixed) ? fixed.slice(1) : fixed;
        };
        const lonKey = coordKey(this.longitude);
        const latKey = coordKey(this.latitude);
        const suffix = extraQuery ? `&${extraQuery}` : "";
        return `https://cache.internal/caiyun/v2.6/${kind}/${lonKey},${latKey}?lang=${encodeURIComponent(this.language)}${suffix}`;
    }

    #FetchWithTimeout(request, timeoutMs = FETCH_TIMEOUT_MS.LIGHT) {
        return fetchWithTimeoutCompat(request, timeoutMs, fetch);
    }

    #WriteEdgeCache(cacheKey, ttlSeconds, body, { defer = true, cachedAt } = {}) {
        const cache = globalThis.caches?.default;
        if (!cache || !cacheKey || !(ttlSeconds > 0)) return Promise.resolve();
        const run = async () => {
            try {
                const cacheResp = new Response(JSON.stringify(body), {
                    headers: {
                        "Content-Type": "application/json; charset=utf-8",
                        "Cache-Control": `public, max-age=${ttlSeconds}`,
                        "X-Cached-At": String(Number.isFinite(cachedAt) ? cachedAt : Date.now()),
                    },
                });
                await putCacheWithTimeout(cache, new Request(cacheKey, { method: "GET" }), cacheResp);
            } catch {}
        };
        if (defer && typeof this.waitUntil === "function") {
            // 延迟序列化：run() 直接调用会在当前调用栈同步 JSON.stringify 大包，
            // 推到微任务后执行，移出响应主链路。返回任务本身：需要涵盖写完成的
            // 调用方 await 它，主链路调用方不 await、靠 waitUntil 保活。
            // 已在 waitUntil 内部的调用方传 defer:false，避免二次注册抛错。
            const task = Promise.resolve().then(run);
            try {
                this.waitUntil(task);
            } catch {}
            return task;
        }
        return run();
    }

    #TriggerSwr(cacheKey, hardTtlSeconds, softTtlSeconds, fetcher, subfield) {
        if (typeof this.waitUntil !== "function") return;
        if (swrInflight.has(cacheKey)) return;
        swrInflight.add(cacheKey);
        const startedAt = Date.now();
        try {
            this.waitUntil((async () => {
                try {
                    const body = await fetcher();
                    // 慢刷新返回时若 L1 已有更新条目，放弃覆写 L1/L2。
                    if (l1Cache.get(cacheKey)?.cachedAt > startedAt) return;
                    if (isCacheableBody(body, subfield)) {
                        l1Set(cacheKey, body, softTtlSeconds * 1000, hardTtlSeconds * 1000, startedAt);
                        await this.#WriteEdgeCache(cacheKey, hardTtlSeconds, body, { defer: false, cachedAt: startedAt });
                    }
                } catch {} finally {
                    swrInflight.delete(cacheKey);
                }
            })());
        } catch {
            swrInflight.delete(cacheKey);
        }
    }

    async #FetchJsonWithEdgeCache(cacheKey, hardTtlSeconds, fetcher, subfield = "", softTtlSeconds = hardTtlSeconds, metaKind = "", { shared = true, skipL2Check = false } = {}) {
        // Singleflight：同键已有在途任务则加入，不重复查 L1/L2 与回源；
        // L1/L2 命中、SWR 与 waitUntil 写缓存语义全部保留在 Once 内不变。
        // shared=false（聚合预取已失败、缩短预算的请求）：可加入已有正常任务，
        // 但不把缩短预算的 fetcher 写入共享表传染并发正常请求。
        if (!isWorkersRuntime()) {
            const inflight = inflightFetches.get(cacheKey);
            if (inflight) {
                const body = await inflight;
                if (metaKind) {
                    // 合流等待的可能是 L2 SWR 旧快照：按 L1 条目真实 cachedAt
                    // 记录年龄，避免 ageSec 0 放大 expireTime；无条目（回源结果
                    // 不可缓存）时回退 0，此时本就是刚回源的新鲜结果。
                    const cachedAt = l1Cache.get(cacheKey)?.cachedAt;
                    const ageSec = Number.isFinite(cachedAt) ? Math.max(0, Math.round((Date.now() - cachedAt) / 1000)) : 0;
                    this.#state.cacheMeta[metaKind] = { source: "singleflight", ageSec };
                }
                return body;
            }
        }
        if (!shared || isWorkersRuntime()) return this.#FetchJsonWithEdgeCacheOnce(cacheKey, hardTtlSeconds, fetcher, subfield, softTtlSeconds, metaKind, skipL2Check);
        const task = this.#FetchJsonWithEdgeCacheOnce(cacheKey, hardTtlSeconds, fetcher, subfield, softTtlSeconds, metaKind, skipL2Check);
        inflightFetches.set(cacheKey, task);
        try {
            return await task;
        } finally {
            if (inflightFetches.get(cacheKey) === task) inflightFetches.delete(cacheKey);
        }
    }

    async #FetchJsonWithEdgeCacheOnce(cacheKey, hardTtlSeconds, fetcher, subfield = "", softTtlSeconds = hardTtlSeconds, metaKind = "", skipL2Check = false) {
        const isCacheable = body => isCacheableBody(body, subfield);
        const hardTtlMs = hardTtlSeconds * 1000;
        const softTtlMs = softTtlSeconds * 1000;
        const recordMeta = (source, cachedAtMs) => {
            if (!metaKind) return;
            this.#state.cacheMeta[metaKind] = {
                source,
                ageSec: Math.max(0, Math.round((Date.now() - cachedAtMs) / 1000)),
            };
        };
        // L1 内存命中：软过期内直接返回；软硬之间返回旧值并后台 SWR 刷新；超硬过期删除后回源。
        const l1Entry = l1Get(cacheKey);
        if (l1Entry && !isCacheable(l1Entry.body)) l1Delete(cacheKey);
        else if (l1Entry) {
            const age = Date.now() - l1Entry.cachedAt;
            if (age < l1Entry.softTtlMs) {
                recordMeta("l1", l1Entry.cachedAt);
                return l1Entry.body;
            }
            if (age < l1Entry.hardTtlMs && l1Entry.softTtlMs < l1Entry.hardTtlMs) {
                recordMeta("l1_swr", l1Entry.cachedAt);
                this.#TriggerSwr(cacheKey, hardTtlSeconds, softTtlSeconds, fetcher, subfield);
                return l1Entry.body;
            }
            l1Delete(cacheKey);
        }
        const cache = globalThis.caches?.default;
        if (!skipL2Check && cache && cacheKey && hardTtlSeconds > 0) {
            const cacheReq = new Request(cacheKey, { method: "GET" });
            try {
                const cached = await matchCacheWithTimeout(cache, cacheReq);
                if (cached) {
                    const parsed = await readCachedJsonWithTimeout(cached);
                    if (isCacheable(parsed)) {
                        const cachedAt = parseCachedAt(cached.headers?.get?.("X-Cached-At"));
                        // 年龄头缺失或无效时按软过期处理并回拨 L1 时间，触发 SWR 而非永久新鲜。
                        const age = Number.isFinite(cachedAt) ? Math.max(0, Date.now() - cachedAt) : softTtlMs;
                        const effectiveCachedAt = Number.isFinite(cachedAt) ? cachedAt : Date.now() - softTtlMs;
                        if (age < softTtlMs) {
                            l1Set(cacheKey, parsed, softTtlMs, hardTtlMs, effectiveCachedAt);
                            recordMeta("l2", effectiveCachedAt);
                            return parsed;
                        }
                        if (age < hardTtlMs && softTtlMs < hardTtlMs) {
                            l1Set(cacheKey, parsed, softTtlMs, hardTtlMs, effectiveCachedAt);
                            this.#TriggerSwr(cacheKey, hardTtlSeconds, softTtlSeconds, fetcher, subfield);
                            recordMeta("l2_swr", effectiveCachedAt);
                            return parsed;
                        }
                    }
                }
            } catch {}
        }

        const startedAt = Date.now();
        const body = await fetcher();
        if (isCacheable(body)) {
            const nowMs = Date.now();
            recordMeta("origin", nowMs);
            // 回源期间若已有更新条目写入，仍返回本次结果但不覆写 L1/L2。
            if (!(l1Cache.get(cacheKey)?.cachedAt > startedAt)) {
                l1Set(cacheKey, body, softTtlMs, hardTtlMs, startedAt);
                const writeTask = this.#WriteEdgeCache(cacheKey, hardTtlSeconds, body, { cachedAt: startedAt });
                if (typeof this.waitUntil !== "function") await writeTask;
            }
        }
        return body;
    }

    // 冷启动快查：L1（含 SWR 窗口）→ L2，未超 hardTtl 立即返回并后台刷新，
    // 不阻塞等待 inflight.weather 聚合包；毒化条目（核心数组空）删除后继续回源。
    async #TryCacheFast(kind, cacheKey, softTtlSeconds, hardTtlSeconds, swrFetcher, subfield) {
        const softTtlMs = softTtlSeconds * 1000;
        const hardTtlMs = hardTtlSeconds * 1000;
        const record = (source, cachedAt) => {
            this.#state.cacheMeta[kind] = { source, ageSec: Math.max(0, Math.round((Date.now() - cachedAt) / 1000)) };
        };
        const l1Entry = l1GetFresh(cacheKey);
        if (l1Entry) {
            if (!isCacheableBody(l1Entry.body, subfield)) l1Delete(cacheKey);
            else {
                const age = Date.now() - l1Entry.cachedAt;
                if (age >= softTtlMs) {
                    record("l1_swr", l1Entry.cachedAt);
                    this.#TriggerSwr(cacheKey, hardTtlSeconds, softTtlSeconds, swrFetcher, subfield);
                } else record("l1", l1Entry.cachedAt);
                return l1Entry.body;
            }
        }
        const cache = globalThis.caches?.default;
        if (cache) {
            try {
                const cached = await matchCacheWithTimeout(cache, new Request(cacheKey, { method: "GET" }));
                if (cached) {
                    const parsed = await readCachedJsonWithTimeout(cached);
                    if (isCacheableBody(parsed, subfield)) {
                        const cachedAt = parseCachedAt(cached.headers?.get?.("X-Cached-At"));
                        const age = Number.isFinite(cachedAt) ? Math.max(0, Date.now() - cachedAt) : softTtlMs;
                        const effectiveCachedAt = Number.isFinite(cachedAt) ? cachedAt : Date.now() - softTtlMs;
                        if (age < hardTtlMs) {
                            l1Set(cacheKey, parsed, softTtlMs, hardTtlMs, effectiveCachedAt);
                            if (age >= softTtlMs) {
                                record("l2_swr", effectiveCachedAt);
                                this.#TriggerSwr(cacheKey, hardTtlSeconds, softTtlSeconds, swrFetcher, subfield);
                            } else record("l2", effectiveCachedAt);
                            return parsed;
                        }
                    }
                }
            } catch {}
        }
        return null;
    }

    async #RealTime({ skipWeatherWait = false, skipL2Check = false } = {}) {
        Console.info("☑️ RealTime");

        if (this.#state.cache.realtime?.result?.realtime?.status === "ok") {
            Console.info("✅ RealTime", "Using cache");
            return this.#state.cache.realtime;
        }
        const realtimeRequest = {
            url: `${this.endpoint}/realtime?lang=${this.language}&unit=metric:v2&alert=true`,
            headers: this.headers,
        };
        const fastRealtime = (l1GetFresh(this.#BuildCacheKey("realtime", "", 2)) || (!skipL2Check && globalThis.caches?.default)) ? await this.#TryCacheFast(
            "realtime",
            this.#BuildCacheKey("realtime", "", 2),
            CACHE_TTL.REALTIME_SOFT,
            CACHE_TTL.REALTIME_HARD,
            () => this.#FetchWithTimeout(realtimeRequest, FETCH_TIMEOUT_MS.LIGHT).then(response => JSON.parse(response?.body ?? "{}")),
            "realtime",
        ) : null;
        if (fastRealtime) {
            this.#state.cache.realtime = fastRealtime;
            if (fastRealtime?.result?.alert?.status === "ok") this.#state.cache.alert = fastRealtime.result.alert;
            Console.info("✅ RealTime", "Using cache");
            return fastRealtime;
        }
        if (!skipWeatherWait && this.#state.inflight.weather) {
            try {
                await this.#state.inflight.weather;
            } catch {}
            if (this.#state.cache.realtime?.result?.realtime?.status === "ok") {
                Console.info("✅ RealTime", "Using cache");
                return this.#state.cache.realtime;
            }
        }
        if (this.#state.inflight.realtime) {
            Console.info("✅ RealTime", "Joining in-flight request");
            return this.#state.inflight.realtime;
        }

        const request = realtimeRequest;
        this.#state.inflight.realtime = (async () => {
            try {
                const body = await this.#FetchJsonWithEdgeCache(
                    this.#BuildCacheKey("realtime", "", 2),
                    CACHE_TTL.REALTIME_HARD,
                    () => this.#FetchWithTimeout(request, this.#state.weatherPrefetchFailed ? 1500 : FETCH_TIMEOUT_MS.LIGHT).then(response => JSON.parse(response?.body ?? "{}")),
                    "realtime",
                    CACHE_TTL.REALTIME_SOFT,
                    "realtime",
                    { shared: !this.#state.weatherPrefetchFailed, skipL2Check: true },
                );
                switch (body?.status) {
                    case "ok": {
                        switch (body?.result?.realtime?.status) {
                            case "ok": {
                                this.#state.cache.realtime = body;
                                break;
                            }
                            default:
                                throw Error(JSON.stringify({ status: body?.result?.realtime?.status, reason: body?.result?.realtime }));
                        }
                        switch (body?.result?.alert?.status) {
                            case "ok":
                                this.#state.cache.alert = body.result.alert;
                                break;
                            default:
                                break;
                        }
                        Console.info("✅ RealTime");
                        return body;
                    }
                    case "error":
                    case "failed":
                    case undefined:
                        throw Error(JSON.stringify(body ?? {}));
                }
            } catch (error) {
                Console.error(`RealTime: ${sanitizeErrorMessage(error)}`);
            } finally {
                delete this.#state.inflight.realtime;
                Console.info("✅ RealTime");
            }
            return {};
        })();
        return this.#state.inflight.realtime;
    }

    async #FetchMinutely({ skipWeatherWait = false, skipL2Check = false } = {}) {
        Console.info("☑️ FetchMinutely");

        if (isCacheableBody(this.#state.cache.minutely, "minutely")) {
            Console.info("✅ FetchMinutely", "Using cache");
            return this.#state.cache.minutely;
        }
        const minutelyRequest = {
            url: `${this.endpoint}/minutely?unit=metric:v2&lang=${this.language}`,
            headers: this.headers,
        };
        const fastMinutely = (l1GetFresh(this.#BuildCacheKey("minutely", "", 2)) || (!skipL2Check && globalThis.caches?.default)) ? await this.#TryCacheFast(
            "minutely",
            this.#BuildCacheKey("minutely", "", 2),
            CACHE_TTL.MINUTELY_SOFT,
            CACHE_TTL.MINUTELY_HARD,
            () => this.#FetchWithTimeout(minutelyRequest, FETCH_TIMEOUT_MS.LIGHT).then(response => JSON.parse(response?.body ?? "{}")),
            "minutely",
        ) : null;
        if (fastMinutely) {
            this.#state.cache.minutely = fastMinutely;
            Console.info("✅ FetchMinutely", "Using cache");
            return fastMinutely;
        }
        if (!skipWeatherWait && this.#state.inflight.weather) {
            try {
                await this.#state.inflight.weather;
            } catch {}
            if (isCacheableBody(this.#state.cache.minutely, "minutely")) {
                Console.info("✅ FetchMinutely", "Using cache");
                return this.#state.cache.minutely;
            }
        }
        if (this.#state.inflight.minutely) {
            Console.info("✅ FetchMinutely", "Joining in-flight request");
            return this.#state.inflight.minutely;
        }

        const request = minutelyRequest;
        this.#state.inflight.minutely = (async () => {
            try {
                const fetchMinutelyOnce = () => this.#FetchWithTimeout(request, this.#state.weatherPrefetchFailed ? 1500 : FETCH_TIMEOUT_MS.LIGHT).then(response => JSON.parse(response?.body ?? "{}"));
                // 轻量单次重试仅限快速失败：首次已耗时过半预算时不再叠加第二轮等待。
                const fetchMinutelyWithRetry = async () => {
                    const t0 = Date.now();
                    try {
                        const first = await fetchMinutelyOnce();
                        if (isCacheableBody(first, "minutely")) return first;
                    } catch {}
                    if (this.#state.weatherPrefetchFailed || Date.now() - t0 >= 1500) throw Error("minutely fetch failed without retry");
                    await new Promise(resolve => setTimeout(resolve, 150));
                    return fetchMinutelyOnce();
                };
                const body = await this.#FetchJsonWithEdgeCache(
                    this.#BuildCacheKey("minutely", "", 2),
                    CACHE_TTL.MINUTELY_HARD,
                    fetchMinutelyWithRetry,
                    "minutely",
                    CACHE_TTL.MINUTELY_SOFT,
                    "minutely",
                    { shared: !this.#state.weatherPrefetchFailed, skipL2Check: true },
                );
                switch (body?.status) {
                    case "ok": {
                        switch (body?.result?.minutely?.status) {
                            case "ok": {
                                this.#state.cache.minutely = body;
                                break;
                            }
                            case "error":
                            case "failed":
                            case undefined:
                                throw Error(JSON.stringify({ status: body?.result?.minutely?.status, reason: body?.result?.minutely }));
                        }
                        Console.info("✅ FetchMinutely");
                        return body;
                    }
                    case "error":
                    case "failed":
                    case undefined:
                        throw Error(JSON.stringify(body ?? {}));
                }
            } catch (error) {
                Console.error(`FetchMinutely: ${sanitizeErrorMessage(error)}`);
            } finally {
                delete this.#state.inflight.minutely;
                Console.info("✅ FetchMinutely");
            }
            return undefined;
        })();
        return this.#state.inflight.minutely;
    }

    prefetchRealTime() {
        return this.#RealTime().catch(() => ({}));
    }

    prefetchMinutely() {
        return this.#FetchMinutely().catch(() => undefined);
    }

    prefetchYesterdayAirQuality() {
        const targetTs = Math.trunc((Date.now() - 864e5) / 1000);
        const targetHourTs = Math.floor(targetTs / 3600) * 3600;
        // 同实例同目标小时只拉一次：跨整点才换目标，失败也不在同请求内重试。
        if (this.#state.yesterdayInflight && this.#state.yesterdayTargetHourTs === targetHourTs) return this.#state.yesterdayInflight;
        this.#state.yesterdayTargetHourTs = targetHourTs;
        this.#state.yesterdayInflight = this.#Hourly(1, targetTs).catch(() => ({}));
        return this.#state.yesterdayInflight;
    }

    #HourlyRequest(hourlysteps, begin) {
        const request = {
            url: `${this.endpoint}/hourly?hourlysteps=${hourlysteps}&unit=metric:v2&lang=${this.language}`,
            headers: this.headers,
        };
        if (begin) request.url += `&begin=${begin}`;
        return request;
    }

    #DailyRequest(dailysteps, begin) {
        const request = {
            url: `${this.endpoint}/daily?dailysteps=${dailysteps}&unit=metric:v2&lang=${this.language}`,
            headers: this.headers,
        };
        if (begin) request.url += `&begin=${begin}`;
        return request;
    }

    // prefetchWeather 预检：L1 → L2，年龄未超 hardTtlMs 即复用；软过期时触发后台 SWR 刷新。
    async #PrefetchKindCheck(kind, cacheKey, softTtlMs, hardTtlMs, swrFetcher) {
        // 命中即记录真实来源与年龄：预取复用路径下 #CacheAgeSec 不再回退 0
        // 放大 expireTime（后续快查/聚合填充会以更新口径覆盖）。
        const record = (source, cachedAt) => {
            this.#state.cacheMeta[kind] = { source, ageSec: Math.max(0, Math.round((Date.now() - cachedAt) / 1000)) };
        };
        const entry = l1Get(cacheKey);
        if (entry && !isCacheableBody(entry.body, kind)) l1Delete(cacheKey);
        else if (entry) {
            const age = Date.now() - entry.cachedAt;
            if (age < entry.hardTtlMs) {
                if (age >= entry.softTtlMs) {
                    record("l1_swr", entry.cachedAt);
                    this.#TriggerSwr(cacheKey, entry.hardTtlMs / 1000, entry.softTtlMs / 1000, swrFetcher, kind);
                } else record("l1", entry.cachedAt);
                return { body: entry.body, fresh: age < entry.softTtlMs };
            }
            l1Delete(cacheKey);
        }
        const cache = globalThis.caches?.default;
        if (cache) {
            try {
                const hit = await matchCacheWithTimeout(cache, new Request(cacheKey, { method: "GET" }));
                if (hit) {
                    const parsed = await readCachedJsonWithTimeout(hit);
                    if (isCacheableBody(parsed, kind)) {
                        const cachedAt = parseCachedAt(hit.headers?.get?.("X-Cached-At"));
                        // 年龄头缺失或无效时按软过期处理并回拨 L1 时间，触发 SWR 而非永久新鲜。
                        const age = Number.isFinite(cachedAt) ? Math.max(0, Date.now() - cachedAt) : softTtlMs;
                        const effectiveCachedAt = Number.isFinite(cachedAt) ? cachedAt : Date.now() - softTtlMs;
                        if (age < hardTtlMs) {
                            l1Set(cacheKey, parsed, softTtlMs, hardTtlMs, effectiveCachedAt);
                            if (age >= softTtlMs) {
                                record("l2_swr", effectiveCachedAt);
                                this.#TriggerSwr(cacheKey, hardTtlMs / 1000, softTtlMs / 1000, swrFetcher, kind);
                            } else record("l2", effectiveCachedAt);
                            return { body: parsed, fresh: age < softTtlMs };
                        }
                    }
                }
            } catch {}
        }
        return null;
    }

    #HourlyCacheHit(hourlysteps, begin) {
        const cached = this.#state.cache.hourly;
        if (cached?.status !== "ok" || cached?.result?.hourly?.status !== "ok") return false;
        const series = cached.result.hourly;
        const firstDatetime = series.skycon?.[0]?.datetime ?? series.temperature?.[0]?.datetime;
        const lastDatetime = series.skycon?.at(-1)?.datetime ?? series.temperature?.at(-1)?.datetime;
        const firstTs = firstDatetime ? Date.parse(firstDatetime) / 1000 : NaN;
        const lastTs = lastDatetime ? Date.parse(lastDatetime) / 1000 : NaN;
        if (!Number.isFinite(firstTs) || !Number.isFinite(lastTs)) return false;
        const beginNum = parseBegin(begin);
        const hasValidBegin = beginNum !== undefined;
        const steps = normalizeSteps(hourlysteps, 273);
        if (steps <= 24) {
            // 短查询目标小时必须被 [firstTs, lastTs] 严格覆盖，晚一小时不算命中。
            return hasValidBegin && Array.isArray(series.air_quality?.aqi) && firstTs <= beginNum && lastTs >= beginNum + (steps - 1) * 3600;
        }
        // 长周期保留 3 小时首段容差（覆盖苹果 forecastStart 提前 2 小时请求），尾部至少覆盖 200 小时。
        return (!hasValidBegin || (firstTs <= beginNum + 3 * 3600 && lastTs >= beginNum + (Math.min(steps, 200) - 1) * 3600)) && Array.isArray(series.skycon) && series.skycon.length >= 200;
    }

    #DailyCacheHit(dailysteps, begin) {
        const cached = this.#state.cache.daily;
        if (cached?.status !== "ok" || cached?.result?.daily?.status !== "ok") return false;
        const series = cached.result.daily;
        const firstDate = series.skycon?.[0]?.date;
        const firstDayTs = firstDate ? Date.parse(firstDate) / 1000 : NaN;
        if (!Number.isFinite(firstDayTs)) return false;
        const beginNum = parseBegin(begin);
        const hasValidBegin = beginNum !== undefined;
        return (!hasValidBegin || (firstDayTs > beginNum - 86400 && firstDayTs <= beginNum + 3600)) && Array.isArray(series.skycon) && series.skycon.length >= Math.min(normalizeSteps(dailysteps, 11), 10);
    }

    async prefetchWeather({ begin, needRealtime = false, needMinutely = false, needHourly = false, needDaily = false } = {}) {
        Console.info("☑️ prefetchWeather", `begin: ${begin}`);
        if (this.#state.inflight.weather) return this.#state.inflight.weather;
        const parsedBegin = parseBegin(begin);
        this.#state.inflightWeatherBegin = parsedBegin;
        const hasBegin = parsedBegin !== undefined;
        const beginHour = hasBegin ? Math.floor(parsedBegin / 3600) * 3600 : undefined;
        // 跨请求 Singleflight：同坐标/语言/begin 小时/需求标记的并发预热只回源一次 /weather。
        // /weather 始终拉全量，realtime/minutely 需求不入键；hourly/daily 入键，
        // 避免先到者的半量 bundle 让后到者缺产品；各实例再把 bundle 填充进私有 #cache。
        const weatherKey = this.#BuildCacheKey(
            "weather",
            `${beginHour !== undefined ? `steps=273&dsteps=11&begin=${beginHour}` : "steps=273&dsteps=11"}&h=${needHourly ? 1 : 0}&d=${needDaily ? 1 : 0}`,
            2,
        );
        let shared = isWorkersRuntime() ? undefined : inflightWeathers.get(weatherKey);
        if (!shared) {
            shared = this.#PrefetchWeatherOnce({ begin, beginHour, hasBegin, needHourly, needDaily, needRealtime, needMinutely });
            if (!isWorkersRuntime()) {
                inflightWeathers.set(weatherKey, shared);
                const cleanup = () => {
                    if (inflightWeathers.get(weatherKey) === shared) inflightWeathers.delete(weatherKey);
                };
                shared.then(cleanup, cleanup);
            }
        }
        this.#state.inflight.weather = (async () => {
            try {
                const bundle = await shared;
                this.#PopulateFromWeatherBundle(bundle);
                if (bundle?.semiWarm) {
                    if (needRealtime) this.#RealTime({ skipWeatherWait: true, skipL2Check: !bundle.realtimeHit }).catch(() => {});
                    if (needMinutely) this.#FetchMinutely({ skipWeatherWait: true, skipL2Check: !bundle.minutelyHit }).catch(() => {});
                }
                return bundle?.body;
            } catch (error) {
                Console.error(`prefetchWeather: ${sanitizeErrorMessage(error)}`);
                return undefined;
            } finally {
                delete this.#state.inflight.weather;
                this.#state.inflightWeatherBegin = undefined;
            }
        })();
        return this.#state.inflight.weather;
    }

    // 把共享 bundle 填充进本实例私有 #cache（切片对象与 L1 一样跨实例共享引用，只读使用）。
    #PopulateFromWeatherBundle(bundle) {
        if (!bundle) return;
        // 合流 bundle 透传切片真实 cachedAt：按填充时刻折算 ageSec，
        // 并发合流不再硬编码 0 放大 expireTime；缺失时回退 0（新鲜回源）。
        const bundleAgeSec = cachedAt => (Number.isFinite(cachedAt) ? Math.max(0, Math.round((Date.now() - cachedAt) / 1000)) : 0);
        this.#state.weatherPrefetchFailed = Boolean(bundle.weatherFailed);
        if (bundle.hourlyCached) this.#state.cache.hourly = bundle.hourlyCached;
        if (bundle.dailyCached) this.#state.cache.daily = bundle.dailyCached;
        const slices = bundle.slices;
        if (!slices) return;
        if (slices.realtime) {
            this.#state.cache.realtime = slices.realtime;
            if (slices.alert) this.#state.cache.alert = slices.alert;
            this.#state.cacheMeta.realtime = { source: "weather", ageSec: bundleAgeSec(bundle.slicesMeta?.realtime?.cachedAt) };
        }
        if (slices.minutely) {
            this.#state.cache.minutely = slices.minutely;
            this.#state.cacheMeta.minutely = { source: "weather", ageSec: bundleAgeSec(bundle.slicesMeta?.minutely?.cachedAt) };
        }
        if (slices.hourly) this.#state.cache.hourly = slices.hourly;
        if (slices.daily) this.#state.cache.daily = slices.daily;
    }

    async #PrefetchWeatherOnce({ begin, beginHour, hasBegin, needHourly, needDaily, needRealtime = false, needMinutely = false }) {
        let hourlyCached = null;
        let dailyCached = null;
        let weatherAttempted = false;
        try {
            let hourlyFresh = false;
            let dailyFresh = false;
            let realtimeHit = false;
            let minutelyHit = false;
            {
                // realtime/minutely 快查与 hourly/daily 同批并行：冷 isolate 暖 L2 时
                // 四路 L2 读取重叠，不再等聚合包后串行多付一个 L2 RTT；快查只暖 L1，
                // 后续 RealTime/FetchMinutely 快查直接命中 L1（半热路径亦然）。
                const checks = [];
                if (needRealtime) {
                    checks.push(
                        this.#PrefetchKindCheck("realtime", this.#BuildCacheKey("realtime", "", 2), CACHE_TTL.REALTIME_SOFT * 1000, CACHE_TTL.REALTIME_HARD * 1000, () => this.#FetchWithTimeout({ url: `${this.endpoint}/realtime?lang=${this.language}&unit=metric:v2&alert=true`, headers: this.headers }, FETCH_TIMEOUT_MS.LIGHT).then(response => JSON.parse(response?.body ?? "{}"))).then(hit => {
                            realtimeHit = Boolean(hit);
                        }),
                    );
                }
                if (needMinutely) {
                    checks.push(
                        this.#PrefetchKindCheck("minutely", this.#BuildCacheKey("minutely", "", 2), CACHE_TTL.MINUTELY_SOFT * 1000, CACHE_TTL.MINUTELY_HARD * 1000, () => this.#FetchWithTimeout({ url: `${this.endpoint}/minutely?unit=metric:v2&lang=${this.language}`, headers: this.headers }, FETCH_TIMEOUT_MS.LIGHT).then(response => JSON.parse(response?.body ?? "{}"))).then(hit => {
                            minutelyHit = Boolean(hit);
                        }),
                    );
                }
                if (needHourly) {
                    checks.push(
                        (async () => {
                            const hourlyBegin = beginHour !== undefined ? normalizeHourlyBegin(beginHour) : undefined;
                            const key = this.#BuildCacheKey("hourly", hourlyBegin !== undefined ? `steps=273&begin=${hourlyBegin}` : "steps=273", 2);
                            const hit = await this.#PrefetchKindCheck("hourly", key, CACHE_TTL.HOURLY_SOFT * 1000, CACHE_TTL.HOURLY_HARD * 1000, () => this.#FetchWithTimeout(this.#HourlyRequest(273, hourlyBegin), FETCH_TIMEOUT_MS.AGGREGATE).then(response => JSON.parse(response?.body ?? "{}")));
                            hourlyCached = hit?.body ?? null;
                            hourlyFresh = hit?.fresh === true;
                        })(),
                    );
                }
                if (needDaily) {
                    checks.push(
                        (async () => {
                            // daily begin 归一到东八区日界、坐标精度放宽 1 位：
                            // 同日同粗网格共享一份逐日缓存，键与 Daily() 一致。
                            const dailyBegin = beginHour !== undefined ? normalizeHourlyBegin(beginHour) : undefined;
                            const key = this.#BuildCacheKey("daily", dailyBegin !== undefined ? `steps=11&begin=${dailyBegin}` : "steps=11", 1);
                            const hit = await this.#PrefetchKindCheck("daily", key, CACHE_TTL.DAILY_SOFT * 1000, CACHE_TTL.DAILY_HARD * 1000, () => this.#FetchWithTimeout(this.#DailyRequest(11, dailyBegin), FETCH_TIMEOUT_MS.AGGREGATE).then(response => JSON.parse(response?.body ?? "{}")));
                            dailyCached = hit?.body ?? null;
                            dailyFresh = hit?.fresh === true;
                        })(),
                    );
                }
                if (checks.length > 0) await Promise.all(checks);
            }
            const needHourlyFetch = needHourly && !hourlyCached;
            const needDailyFetch = needDaily && !dailyCached;
            if (!needHourlyFetch && !needDailyFetch) {
                Console.info("✅ prefetchWeather", "semi-warm hit, skip /weather");
                return { hourlyCached, dailyCached, semiWarm: true, realtimeHit, minutelyHit };
            }
            const request = {
                url: `${this.endpoint}/weather?dailysteps=11&hourlysteps=273&unit=metric:v2&lang=${this.language}&alert=true${hasBegin ? `&begin=${begin}` : ""}`,
                headers: this.headers,
            };
            weatherAttempted = true;
            const startedAt = Date.now();
            const body = await this.#FetchWithTimeout(request, FETCH_TIMEOUT_MS.AGGREGATE).then(response => JSON.parse(response?.body ?? "{}"));
            if (body?.status !== "ok") return { hourlyCached, dailyCached, body, weatherFailed: true };
            const writeTasks = [];
            const slices = {};
            const slicesMeta = {};
            // 单调守卫：回源期间 L1 已有更新条目时保留更新条目作切片，不覆写 L1/L2。
            const applySlice = (cacheKey, slice, softTtlSeconds, hardTtlSeconds, skipEdgeWrite = false, metaKind = "") => {
                const existing = l1Cache.get(cacheKey);
                if (existing && existing.cachedAt > startedAt) {
                    if (metaKind) slicesMeta[metaKind] = { cachedAt: existing.cachedAt };
                    return existing.body;
                }
                if (metaKind) slicesMeta[metaKind] = { cachedAt: startedAt };
                l1Set(cacheKey, slice, softTtlSeconds * 1000, hardTtlSeconds * 1000, startedAt);
                // 原缓存仍在软 TTL 内有效时跳过重复 L2 写放大（L1 已更新为新切片，
                // L2 待软过期 SWR 自然刷新）。
                if (!skipEdgeWrite) writeTasks.push(this.#WriteEdgeCache(cacheKey, hardTtlSeconds, slice, { cachedAt: startedAt }));
                return slice;
            };
            const serverTime = body.server_time;
            const location = body.location;
            if (body?.result?.realtime?.status === "ok" && coreArrayOk(body, "realtime")) {
                slices.realtime = { status: "ok", server_time: serverTime, location, result: { realtime: body.result.realtime, alert: body.result.alert } };
                switch (body?.result?.alert?.status) {
                    case "ok":
                        slices.alert = body.result.alert;
                        break;
                }
                const realtimeKey = this.#BuildCacheKey("realtime", "", 2);
                slices.realtime = applySlice(realtimeKey, slices.realtime, CACHE_TTL.REALTIME_SOFT, CACHE_TTL.REALTIME_HARD, false, "realtime");
                if (slices.realtime?.result?.alert?.status === "ok") slices.alert = slices.realtime.result.alert;
            }
            if (body?.result?.minutely?.status === "ok" && coreArrayOk(body, "minutely")) {
                slices.minutely = { status: "ok", server_time: serverTime, location, result: { minutely: body.result.minutely } };
                const minutelyKey = this.#BuildCacheKey("minutely", "", 2);
                slices.minutely = applySlice(minutelyKey, slices.minutely, CACHE_TTL.MINUTELY_SOFT, CACHE_TTL.MINUTELY_HARD, false, "minutely");
            }
            if (body?.result?.hourly?.status === "ok" && coreArrayOk(body, "hourly")) {
                slices.hourly = { status: "ok", server_time: serverTime, location, result: { hourly: body.result.hourly } };
                const hourlyKey = this.#BuildCacheKey("hourly", beginHour !== undefined ? `steps=273&begin=${normalizeHourlyBegin(beginHour)}` : "steps=273", 2);
                slices.hourly = applySlice(hourlyKey, slices.hourly, CACHE_TTL.HOURLY_SOFT, CACHE_TTL.HOURLY_HARD, hourlyFresh);
            }
            if (body?.result?.daily?.status === "ok" && coreArrayOk(body, "daily")) {
                slices.daily = { status: "ok", server_time: serverTime, location, result: { daily: body.result.daily } };
                const dailyKey = this.#BuildCacheKey("daily", beginHour !== undefined ? `steps=11&begin=${normalizeHourlyBegin(beginHour)}` : "steps=11", 1);
                slices.daily = applySlice(dailyKey, slices.daily, CACHE_TTL.DAILY_SOFT, CACHE_TTL.DAILY_HARD, dailyFresh);
            }
            if (typeof this.waitUntil !== "function") await Promise.all(writeTasks);
            Console.info("✅ prefetchWeather");
            return { hourlyCached, dailyCached, body, slices, slicesMeta };
        } catch (error) {
            Console.error(`prefetchWeather: ${sanitizeErrorMessage(error)}`);
            return { hourlyCached, dailyCached, weatherFailed: weatherAttempted };
        }
    }
    async Minutely() {
        Console.info("☑️ Minutely");
        // 判断可用性：当前数据源不支持这个国家/地区
        if (!ColorfulClouds.#Config.Availability.Minutely.includes(this.country)) {
            Console.warn("Minutely", `Unsupported country: ${this.country}`);
            return;
        }
        let forecastNextHour;
        try {
            const body = await this.#FetchMinutely();
            switch (body?.status) {
                case "ok":
                    switch (body?.result?.minutely?.status) {
                        case "ok": {
                            if (!Array.isArray(body?.result?.minutely?.precipitation_2h) || body.result.minutely.precipitation_2h.length === 0) {
                                Console.warn("Minutely", "Empty or missing precipitation_2h");
                                break;
                            }
                            forecastNextHour = await this.#BuildForecastNextHour(body, true);
                            break;
                        }
                        case "error":
                        case "failed":
                        case undefined:
                            throw Error(JSON.stringify({ status: body?.result?.minutely?.status, reason: body?.result?.minutely }));
                    }
                    break;
                case "error":
                case "failed":
                case undefined:
                    throw Error(JSON.stringify(body ?? {}));
            }
        } catch (error) {
            forecastNextHour = undefined;
            Console.error(`Minutely: ${sanitizeErrorMessage(error)}`);
        } finally {
            Console.info("✅ Minutely");
        }
        return forecastNextHour;
    }

    // 窥视 minutely 快照并构造临时 forecastNextHour（单拉实况扶正用）：
    // 先读进程内 L1，未命中回退 L2（跨 isolate 漏扶正修复），校验核心数组
    // 非空且未超硬 TTL 后回填 L1；不回源上游、不等待在途请求，L2 读失败
    // 或毒化静默返回 undefined。坐标键与 #FetchMinutely 一致（2 位精度归一），
    // 构造不改写缓存 body，可重复调用。
    async peekCachedNextHour() {
        if (!ColorfulClouds.#Config.Availability.Minutely.includes(this.country)) return undefined;
        const cacheKey = this.#BuildCacheKey("minutely", "", 2);
        let body;
        let ageMs;
        let source;
        const entry = l1GetFresh(cacheKey);
        if (entry && isCacheableBody(entry.body, "minutely")) {
            body = entry.body;
            ageMs = Date.now() - entry.cachedAt;
            source = "l1";
        } else {
            if (entry) l1Delete(cacheKey);
            const cache = globalThis.caches?.default;
            if (!cache) return undefined;
            try {
                const cached = await matchCacheWithTimeout(cache, new Request(cacheKey, { method: "GET" }));
                if (!cached) return undefined;
                const parsed = await readCachedJsonWithTimeout(cached);
                if (!isCacheableBody(parsed, "minutely")) return undefined;
                const cachedAt = parseCachedAt(cached.headers?.get?.("X-Cached-At"));
                // 年龄头缺失/无效按软过期处理（与 #TryCacheFast 同口径），触发 SWR 而非永久新鲜。
                ageMs = Number.isFinite(cachedAt) ? Math.max(0, Date.now() - cachedAt) : CACHE_TTL.MINUTELY_SOFT * 1000;
                if (ageMs >= CACHE_TTL.MINUTELY_HARD * 1000) return undefined;
                const effectiveCachedAt = Number.isFinite(cachedAt) ? cachedAt : Date.now() - ageMs;
                l1Set(cacheKey, parsed, CACHE_TTL.MINUTELY_SOFT * 1000, CACHE_TTL.MINUTELY_HARD * 1000, effectiveCachedAt);
                body = parsed;
                source = "l2";
            } catch {
                return undefined;
            }
        }
        // 记录快照年龄供 #BuildForecastNextHour 扣减 expireTime，与实况口径对齐。
        this.#state.cacheMeta.minutely = { source, ageSec: Math.max(0, Math.round(ageMs / 1000)) };
        // 命中软硬窗口（45–120s）顺手后台 SWR 刷新下一次请求，不阻塞本次扶正；
        // #TriggerSwr 自带同键去重，不会重复触发失控。
        if (ageMs >= CACHE_TTL.MINUTELY_SOFT * 1000 && ageMs < CACHE_TTL.MINUTELY_HARD * 1000) {
            this.#TriggerSwr(cacheKey, CACHE_TTL.MINUTELY_HARD, CACHE_TTL.MINUTELY_SOFT, () => this.#FetchWithTimeout({ url: `${this.endpoint}/minutely?unit=metric:v2&lang=${this.language}`, headers: this.headers }, FETCH_TIMEOUT_MS.LIGHT).then(response => JSON.parse(response?.body ?? "{}")), "minutely");
        }
        try {
            return await this.#BuildForecastNextHour(body, false);
        } catch {
            return undefined;
        }
    }

    // 由彩云 minutely body 构造 forecastNextHour；waitForRealtime 仅 Minutely
    // 主路径开启（短等实况上下文定相态），窥视路径零等待。
    async #BuildForecastNextHour(body, waitForRealtime = false) {
        let forecastNextHour;
        const timeStamp = Math.trunc(Date.now() / 1000);
        const metadata = {
            attributionUrl: "https://developer.apple.com/weatherkit/data-source-attribution/",
            expireTime: timeStamp + ForecastNextHour.ExpirationInterval,
            language: "zh-CN", // `${this.language}-${this.country}`, // body?.lang,
            latitude: body?.location?.[0],
            longitude: body?.location?.[1],
            providerLogo: providerNameToLogo("彩云天气", this.version),
            providerName: "彩云天气",
            readTime: timeStamp,
            reportedTime: body?.server_time,
            temporarilyUnavailable: false,
            sourceType: "MODELED",
        };
        // 彩云 v2.6 minutely.probability 实测同时存在 0–1 小数（如 0.99）与 0–100 整数（如 10）两种口径：
        // 数组内若存在 > 1 的值则按 0–100 百分比直取，否则按 0–1 小数乘 100，并统一钳制在 [0, 100] 防 FlatBuffer uint8 溢出。
        const rawProbability = Array.isArray(body?.result?.minutely?.probability) ? body.result.minutely.probability : [];
        const isPercentScale = this.#IsPercentProbabilityScale(rawProbability);
        const normalizedProbability = rawProbability.map(probability => this.#NormalizeProbability(probability, isPercentScale));
        const serverTime = toFiniteNum(body?.server_time);
        const minuteStemp = Math.floor((Number.isFinite(serverTime) && serverTime > 0 ? serverTime : timeStamp) / 60) * 60;
        // precipitation_2h 非数组（对象/字符串等畸形上游）时按空数组处理，不抛错丢整包；
        // rawProbability 短于 4 段或元素缺失时概率兜底 0，避免 undefined 进入
        // Summary() 的 Math.max 产出 NaN。
        const precipitation2h = Array.isArray(body?.result?.minutely?.precipitation_2h) ? body.result.minutely.precipitation_2h : [];
        forecastNextHour = {
            metadata: metadata,
            condition: [],
            forecastEnd: 0,
            forecastStart: minuteStemp,
            minutes: precipitation2h.map((precipitationIntensity, index) => {
                const minute = {
                    perceivedPrecipitationIntensity: 0,
                    precipitationChance: 0,
                    precipitationIntensity: finiteOrUndefined(precipitationIntensity) ?? 0,
                    startTime: minuteStemp + 60 * index,
                };
                if (index < 30) minute.precipitationChance = normalizedProbability[0] ?? 0;
                else if (index < 60) minute.precipitationChance = normalizedProbability[1] ?? 0;
                else if (index < 90) minute.precipitationChance = normalizedProbability[2] ?? 0;
                else minute.precipitationChance = normalizedProbability[3] ?? 0;
                return minute;
            }),
            summary: [],
        };
        forecastNextHour.metadata.reportedTime = minuteStemp;
        forecastNextHour.minutes.length = Math.min(85, forecastNextHour.minutes.length);
        // 缓存/server_time 落后：裁掉已结束分钟；全部过期视为不可用走回落。
        forecastNextHour.minutes = ForecastNextHour.TrimPastMinutes(forecastNextHour.minutes, timeStamp);
        if (forecastNextHour.minutes.length === 0) {
            Console.warn("Minutely", "All minutes expired");
            return undefined;
        }
        forecastNextHour.forecastStart = forecastNextHour.minutes[0].startTime;
        // 同点实况上下文供逐分钟相态判定（通用「降水」继承 skycon、气温兜底）：
        // 只读实例缓存与 L1 热缓存，零额外网络请求；并发下读不到时字段为 undefined，走兜底链。
        let realtimeData = this.#state.cache.realtime?.result?.realtime ?? l1GetFresh(this.#BuildCacheKey("realtime", "", 2))?.body?.result?.realtime;
        const hasRawPrecip = precipitation2h.some(value => toFiniteNum(value) > 0);
        if (waitForRealtime && !realtimeData && this.#state.inflight.realtime && hasRawPrecip) {
            let waitTimer;
            try {
                await Promise.race([this.#state.inflight.realtime.catch(() => {}), new Promise(resolve => { waitTimer = setTimeout(resolve, 200); })]);
            } finally {
                clearTimeout(waitTimer);
            }
            realtimeData = this.#state.cache.realtime?.result?.realtime ?? l1GetFresh(this.#BuildCacheKey("realtime", "", 2))?.body?.result?.realtime;
        }
        const precipContext = { skycon: realtimeData?.skycon, temperature: realtimeData?.temperature };
        forecastNextHour.minutes = ForecastNextHour.SmoothMinutes(ForecastNextHour.Minute(forecastNextHour.minutes, body?.result?.minutely?.description, "caiyun_mmph", precipContext));
        forecastNextHour.summary = ForecastNextHour.Summary(forecastNextHour.minutes, this.version);

        const hasPrecipitation = forecastNextHour.summary.some(item => item.clear === false);

        forecastNextHour.forecastEnd = forecastNextHour.forecastStart + 60 * forecastNextHour.minutes.length;
        forecastNextHour.condition = ForecastNextHour.Condition(forecastNextHour.summary, this.version);
        // 苹果原厂动态两档有效期：summary 含有效降水（clear === false）时 120 秒（与降水期实况统一），
        // 全程无降水时 300 秒；有效期不超过分钟预报覆盖终点
        //（短数据时收紧，空数据时不回拨过期时间）。
        // expireTime 仅扣缓存年龄（与 CurrentWeather 扣 realtime 年龄对齐），不再叠加
        // server_time 滞后，避免雷达滞后 60–90s 把逐分钟单方面压到下限与实况错峰过期；
        // TrimPastMinutes 仍按 server_time 裁切已结束分钟（见上）。
        forecastNextHour.metadata.expireTime = timeStamp + this.#ExpireAfterAge(hasPrecipitation ? ForecastNextHour.ExpirationInterval : ForecastNextHour.ClearExpirationInterval, this.#CacheAgeSec("minutely"));
        if (forecastNextHour.forecastEnd > timeStamp) forecastNextHour.metadata.expireTime = Math.max(timeStamp + 30, Math.min(forecastNextHour.metadata.expireTime, forecastNextHour.forecastEnd));
        // 低温或实况/逐分钟相态冲突时打一行诊断日志（常温与晴天零日志，不含 Token），
        // 用于区分彩云快照振荡与苹果原版保留两类雨雪判读不一致。
        const firstSummary = forecastNextHour.summary[0];
        const firstSummaryCond = Array.isArray(firstSummary?.condition) ? firstSummary.condition[0] : firstSummary?.condition;
        const skyconCond = Weather.ConvertWeatherCode(precipContext.skycon);
        const skyconGroup = skyconCond && ["FLURRIES", "SNOW", "HEAVY_SNOW", "BLIZZARD"].includes(skyconCond) ? "SNOW" : skyconCond && ["DRIZZLE", "RAIN", "HEAVY_RAIN", "THUNDERSTORMS"].includes(skyconCond) ? "RAIN" : null;
        const minGroup = firstSummaryCond === "SNOW" || firstSummaryCond === "RAIN" ? firstSummaryCond : null;
        const temp = precipContext.temperature;
        if (hasPrecipitation && ((typeof temp === "number" && temp <= 4) || (skyconGroup && minGroup && skyconGroup !== minGroup))) {
            Console.warn(
                "MinutelyDiag",
                `coord=${formatCoordBucket(this.latitude, this.longitude)} temp=${temp ?? "na"} skycon=${precipContext.skycon ?? "na"} desc=${String(body?.result?.minutely?.description ?? "").slice(0, 40)} minType=${firstSummaryCond ?? "na"} maxCond=${firstSummary?.maxCondition ?? "na"} int0=${forecastNextHour.minutes[0]?.precipitationIntensity ?? 0} srvTime=${body?.server_time ?? 0}`,
            );
        }
        return forecastNextHour;
    }

    /**
     * 从彩云实况缓存读取 v2.6 预警，并标准化为 WeatherAlerts.mergeAlerts 可消费的来源结构。
     * Read Caiyun v2.6 alerts from the realtime cache and normalize them for WeatherAlerts.mergeAlerts.
     * @link https://docs.caiyunapp.com/weather-api/v2/v2.6/5-alert.html
     * @returns {Promise<{metadata: object, detailsUrl: string, alerts: Array<object>, areaName: string, source: string}>} WeatherKit 顶级预警对象 / Top-level WeatherKit alert object.
     */
    async WeatherAlert() {
        Console.info("☑️ WeatherAlert");
        const failedWeatherAlerts = {
            metadata: {
                attributionUrl: "https://developer.apple.com/weatherkit/data-source-attribution/",
            },
            detailsUrl: `https://weatherkit.apple.com/alertDetails/index.html?ids=${this.latitude},${this.longitude}&lang=${encodeURIComponent(this.weatherKitLanguage)}&party=ColorfulClouds`,
            alerts: [],
            areaName: "",
            source: "彩云天气",
        };
        let weatherAlerts = failedWeatherAlerts;
        try {
            await this.#RealTime();
            if (!Array.isArray(this.#state.cache.alert?.content)) throw Error(JSON.stringify(this.#state.cache.alert));
            weatherAlerts = { ...failedWeatherAlerts, ...this.#CreateWeatherAlerts(this.#state.cache.alert) };
        } catch (error) {
            Console.error(`WeatherAlert: ${sanitizeErrorMessage(error)}`);
        } finally {
            Console.info("✅ WeatherAlert");
        }
        return weatherAlerts;
    }

    /**
     * 拉取彩云 v3 CAP 预警，并标准化为 WeatherAlerts.mergeAlerts 可消费的来源结构。
     * Fetch Caiyun v3 CAP alerts and normalize them for WeatherAlerts.mergeAlerts.
     * @returns {Promise<{metadata: object, detailsUrl: string, alerts: Array<object>, areaName: string, source: string}>} WeatherKit 顶级预警对象 / Top-level WeatherKit alert object.
     */
    async WeatherAlertV3CAP() {
        Console.info("☑️ WeatherAlertV3CAP");
        const failedWeatherAlerts = {
            metadata: {
                attributionUrl: "https://developer.apple.com/weatherkit/data-source-attribution/",
            },
            detailsUrl: `https://weatherkit.apple.com/alertDetails/index.html?ids=${this.latitude},${this.longitude}&lang=${encodeURIComponent(this.weatherKitLanguage)}&party=ColorfulClouds`,
            alerts: [],
            areaName: "",
            source: "彩云天气",
        };
        const url = new URL("https://singer.caiyunhub.com/v3/cap_alert/location");
        url.searchParams.set("token", this.token);
        url.searchParams.set("longitude", this.longitude);
        url.searchParams.set("latitude", this.latitude);
        url.searchParams.set("language", this.language);
        const request = {
            url: url.toString(),
            headers: this.headers,
        };
        let weatherAlerts = failedWeatherAlerts;
        try {
            const response = await this.#FetchWithTimeout(request, FETCH_TIMEOUT_MS.LIGHT);
            // 先查状态码再 JSON.parse：上游错误页常为非 JSON，先解析会抛错掩盖真实状态码。
            const status = Number(response?.statusCode ?? response?.status);
            if (response?.ok === false || (Number.isFinite(status) && (status < 200 || status >= 300))) {
                Console.warn("WeatherAlertV3CAP", `upstreamStatus: ${response.statusCode ?? response.status}`);
                return failedWeatherAlerts;
            }
            const body = JSON.parse(response?.body ?? "{}");
            if (!Array.isArray(body?.alerts)) throw Error(JSON.stringify(body?.error ?? body?.reason ?? body?.code ?? body));
            weatherAlerts = { ...failedWeatherAlerts, ...this.#CreateWeatherAlertsV3CAP(body) };
        } catch (error) {
            Console.error(`WeatherAlertV3CAP: ${sanitizeErrorMessage(error)}`);
        } finally {
            Console.info("✅ WeatherAlertV3CAP");
        }
        return weatherAlerts;
    }

    async #Hourly(hourlysteps = 273, begin = undefined) {
        Console.info("☑️ Hourly", `hourlysteps: ${hourlysteps}`, `begin: ${begin}`);
        const requestedSteps = normalizeSteps(hourlysteps, 273);
        const parsedBegin = parseBegin(begin);
        const hasBegin = parsedBegin !== undefined;
        const isYesterdayQuery = hasBegin && requestedSteps <= 24;
        const effectiveBegin = hasBegin && !isYesterdayQuery ? normalizeHourlyBegin(parsedBegin) : begin;
        if (this.#HourlyCacheHit(requestedSteps, begin)) {
            Console.info("✅ Hourly", "Using cache");
            return this.#state.cache.hourly;
        }
        // 昨日短查询：四合一 begin 在目标时刻之后（生产 dailyStart 为当日）时永远不会命中其
        // 未来 273 小时缓存，跳过串行等待；begin 覆盖目标时刻时仍等待以复用缓存、避免多一次回源。
        const weatherCoversYesterday = isYesterdayQuery && this.#state.inflightWeatherBegin !== undefined && this.#state.inflightWeatherBegin <= Number(begin) + 3600;
        if ((!isYesterdayQuery || weatherCoversYesterday) && this.#state.inflight.weather) {
            try {
                await this.#state.inflight.weather;
            } catch {}
            if (this.#HourlyCacheHit(requestedSteps, begin)) {
                Console.info("✅ Hourly", "Using cache");
                return this.#state.cache.hourly;
            }
        }
        if (!isYesterdayQuery && this.#state.weatherPrefetchFailed) return {};
        const beginHour = hasBegin ? Math.floor(Number(effectiveBegin) / 3600) * 3600 : undefined;
        // 步数归一化：长周期统一按 273 步请求与缓存（与 prefetchWeather 的 steps=273 键一致），
        // 昨日短查询保持原步数；短查询不覆写全量 #cache.hourly 的守卫仍按 requestedSteps 判断。
        const fetchSteps = isYesterdayQuery ? requestedSteps : 273;
        const request = this.#HourlyRequest(fetchSteps, effectiveBegin);
        try {
            const fetchHourly = () => this.#FetchWithTimeout(request, FETCH_TIMEOUT_MS.AGGREGATE).then(response => JSON.parse(response?.body ?? "{}"));
            const extraQuery = beginHour !== undefined ? `steps=${fetchSteps}&begin=${beginHour}` : `steps=${fetchSteps}`;
            const hardTtlSeconds = CACHE_TTL.HOURLY_HARD;
            const softTtlSeconds = isYesterdayQuery ? CACHE_TTL.HOURLY_HARD : CACHE_TTL.HOURLY_SOFT;
            const cacheKey = this.#BuildCacheKey("hourly", extraQuery, 2);
            const body = await this.#FetchJsonWithEdgeCache(
                cacheKey,
                hardTtlSeconds,
                fetchHourly,
                "hourly",
                softTtlSeconds,
                "hourly",
            );
            switch (body?.status) {
                case "ok":
                    switch (body?.result?.hourly?.status) {
                        case "ok": {
                            if (requestedSteps > 24) this.#state.cache.hourly = body;
                            Console.info("✅ Hourly");
                            return body;
                        }
                        default:
                            throw Error(JSON.stringify({ status: body?.result?.hourly?.status, reason: body?.result?.hourly }));
                    }
                case "error":
                case "failed":
                case undefined:
                    throw Error(JSON.stringify(body ?? {}));
            }
        } catch (error) {
            Console.error(`Hourly: ${sanitizeErrorMessage(error)}`);
        } finally {
            //Console.debug(`airQuality: ${JSON.stringify(this.airQuality, null, 2)}`);
            Console.info("✅ Hourly");
        }
        return {};
    }

    #BuildDailyDays(body, dailysteps) {
        const isDayProbPercent = this.#IsPercentProbabilityScale(body?.result?.daily?.precipitation, item => item?.probability);
        const isDaytimeProbPercent = this.#IsPercentProbabilityScale(body?.result?.daily?.precipitation_08h_20h, item => item?.probability);
        const isOvernightProbPercent = this.#IsPercentProbabilityScale(body?.result?.daily?.precipitation_20h_32h, item => item?.probability);
        const dayCount = Math.min(dailysteps, Array.isArray(body?.result?.daily?.skycon) ? body.result.daily.skycon.length : 0);
        const days = [];
        for (let i = 0; i < dayCount; i++) {
            const timeStamp = Math.trunc(Date.parse(body?.result?.daily?.skycon?.[i]?.date) / 1000);
            if (!Number.isFinite(timeStamp) || timeStamp <= 0) continue;
            const rawDayProb = this.#NormalizeProbability(body?.result?.daily?.precipitation?.[i]?.probability, isDayProbPercent);
            const rawDaytimeProb = this.#NormalizeProbability(body?.result?.daily?.precipitation_08h_20h?.[i]?.probability, isDaytimeProbPercent);
            const rawOvernightProb = this.#NormalizeProbability(body?.result?.daily?.precipitation_20h_32h?.[i]?.probability, isOvernightProbPercent);
            const partMaxProb = Math.max(rawDaytimeProb ?? 0, rawOvernightProb ?? 0);
            let dayProb = rawDayProb;
            if ((dayProb === undefined || dayProb === 0) && partMaxProb > 0) dayProb = partMaxProb;
            const resolveDailyProb = (prob, skycon) => (prob === 0 && PRECIPITATION_SKYCON_SET.has(skycon) ? undefined : prob);
            const precipitationChance = resolveDailyProb(dayProb, body?.result?.daily?.skycon?.[i]?.value);
            const daytimePrecipitationChance = resolveDailyProb(rawDaytimeProb, body?.result?.daily?.skycon_08h_20h?.[i]?.value);
            const overnightPrecipitationChance = resolveDailyProb(rawOvernightProb, body?.result?.daily?.skycon_20h_32h?.[i]?.value);
            days.push({
                forecastStart: timeStamp,
                forecastEnd: timeStamp + 24 * 3600, // 24 hours
                ...Weather.ConvertWeatherCodeField(body?.result?.daily?.skycon?.[i]?.value),
                humidityMax: scaleFinite(body?.result?.daily?.humidity?.[i]?.max, 100, true, PERCENT_CLAMP),
                humidityMin: scaleFinite(body?.result?.daily?.humidity?.[i]?.min, 100, true, PERCENT_CLAMP),
                // maxUvIndex: Weather.ConvertDSWRF(body?.result?.daily?.dswrf?.[i]?.max), // ConvertDSWRF 转换不准确
                // moonPhase: "", // Not given
                // moonrise: body?.result?.daily?.astro?.[i].sunset.time, // Not given
                // moonset: body?.result?.daily?.astro?.[i].sunrise.time, // Not given
                // Caiyun `avg` is an average rate (mm/h), not WeatherKit's accumulated amount (mm).
                // Leave both amount fields absent so the merge keeps Apple's paired scalar/by-type totals.
                // precipitationAmountByType: [], // Not given
                precipitationChance,
                // precipitationType: "", // Not given
                // snowfallAmount: 0, // Not given
                // solarMidnight: 0, // Not given
                // solarNoon: 0, // Not given
                //sunrise: body?.result?.daily?.astro?.[i].sunrise.time, // 未转换
                // sunriseAstronomical: 0, // Not given
                // sunriseCivil: 0, // Not given
                // sunriseNautical: 0, // Not given
                //sunset: body?.result?.daily?.astro?.[i].sunset.time, // 未转换
                // sunsetAstronomical: 0, // Not given
                // sunsetCivil: 0, // Not given
                // sunsetNautical: 0, // Not given
                temperatureMax: finiteOrUndefined(body?.result?.daily?.temperature?.[i]?.max),
                // temperatureMaxTime: 0, // Not given
                temperatureMin: finiteOrUndefined(body?.result?.daily?.temperature?.[i]?.min),
                // temperatureMinTime: 0, // Not given
                visibilityMax: scaleFinite(body?.result?.daily?.visibility?.[i]?.max, 1000),
                visibilityMin: scaleFinite(body?.result?.daily?.visibility?.[i]?.min, 1000),
                // windGustSpeedMax: 0, // Not given
                windSpeedAvg: finiteOrUndefined(body?.result?.daily?.wind?.[i]?.avg?.speed),
                windSpeedMax: finiteOrUndefined(body?.result?.daily?.wind?.[i]?.max?.speed),
                daytimeForecast: {
                    forecastStart: timeStamp + 8 * 3600, // 8 hours
                    forecastEnd: timeStamp + 8 * 3600 + 12 * 3600, // 8 + 12 hours
                    cloudCover: scaleFinite(body?.result?.daily?.cloudrate?.[i]?.avg, 100, true, PERCENT_CLAMP),
                    // cloudCoverHighAltPct: 0, // Not given
                    // cloudCoverLowAltPct: 0, // Not given
                    // cloudCoverMidAltPct: 0, // Not given
                    ...Weather.ConvertWeatherCodeField(body?.result?.daily?.skycon_08h_20h?.[i]?.value),
                    // humidityMax: Math.round(body?.result?.daily?.humidity?.[i]?.max * 100), // Not given
                    // humidityMin: Math.round(body?.result?.daily?.humidity?.[i]?.min * 100), // Not given
                    // Caiyun `avg` is mm/h and cannot replace WeatherKit's accumulated precipitation total.
                    // precipitationAmountByType: [], // Not given
                    precipitationChance: daytimePrecipitationChance,
                    // precipitationType: "", // Not given
                    // snowfallAmount: 0, // Not given
                    temperatureMax: finiteOrUndefined(body?.result?.daily?.temperature_08h_20h?.[i]?.max),
                    temperatureMin: finiteOrUndefined(body?.result?.daily?.temperature_08h_20h?.[i]?.min),
                    // visibilityMax: body?.result?.daily?.visibility?.[i]?.max * 1000, // Not given
                    // visibilityMin: body?.result?.daily?.visibility?.[i]?.min * 1000, // Not given
                    windDirection: this.#RoundUInt(body?.result?.daily?.wind_08h_20h?.[i]?.avg?.direction, 0, 360),
                    // windGustSpeedMax: 0, // Not given
                    windSpeed: finiteOrUndefined(body?.result?.daily?.wind_08h_20h?.[i]?.avg?.speed),
                    windSpeedMax: finiteOrUndefined(body?.result?.daily?.wind_08h_20h?.[i]?.max?.speed),
                },
                overnightForecast: {
                    forecastStart: timeStamp + 20 * 3600, // 20 hours
                    forecastEnd: timeStamp + 20 * 3600 + 12 * 3600, // 20 + 12 hours
                    cloudCover: scaleFinite(body?.result?.daily?.cloudrate?.[i]?.avg, 100, true, PERCENT_CLAMP),
                    // cloudCoverHighAltPct: 0, // Not given
                    // cloudCoverLowAltPct: 0, // Not given
                    // cloudCoverMidAltPct: 0, // Not given
                    ...Weather.ConvertWeatherCodeField(body?.result?.daily?.skycon_20h_32h?.[i]?.value),
                    // humidityMax: Math.round(body?.result?.daily?.humidity?.[i]?.max * 100), // Not given
                    // humidityMin: Math.round(body?.result?.daily?.humidity?.[i]?.min * 100), // Not given
                    // Caiyun `avg` is mm/h and cannot replace WeatherKit's accumulated precipitation total.
                    // precipitationAmountByType: [], // Not given
                    precipitationChance: overnightPrecipitationChance,
                    // precipitationType: "", // Not given
                    // snowfallAmount: 0, // Not given
                    temperatureMax: finiteOrUndefined(body?.result?.daily?.temperature_20h_32h?.[i]?.max),
                    temperatureMin: finiteOrUndefined(body?.result?.daily?.temperature_20h_32h?.[i]?.min),
                    // visibilityMax: body?.result?.daily?.visibility?.[i]?.max * 1000, // Not given
                    // visibilityMin: body?.result?.daily?.visibility?.[i]?.min * 1000, // Not given
                    windDirection: this.#RoundUInt(body?.result?.daily?.wind_20h_32h?.[i]?.avg?.direction, 0, 360),
                    // windGustSpeedMax: 0, // Not given
                    windSpeed: finiteOrUndefined(body?.result?.daily?.wind_20h_32h?.[i]?.avg?.speed),
                    windSpeedMax: finiteOrUndefined(body?.result?.daily?.wind_20h_32h?.[i]?.max?.speed),
                },
            });
        }
        return days;
    }

    #DailyFromCache(dailysteps) {
        const cachedDaily = this.#state.cache.daily;
        const timeStamp = Math.trunc(Date.now() / 1000);
        const metadata = {
            attributionUrl: "https://developer.apple.com/weatherkit/data-source-attribution/",
            expireTime: timeStamp + this.#ExpireAfterAge(60 * 60, this.#CacheAgeSec("daily")),
            language: "zh-CN",
            latitude: cachedDaily?.location?.[0],
            longitude: cachedDaily?.location?.[1],
            providerLogo: providerNameToLogo("彩云天气", this.version),
            providerName: "彩云天气",
            readTime: timeStamp,
            reportedTime: cachedDaily?.server_time,
            temporarilyUnavailable: false,
            sourceType: "STATION",
        };
        const days = this.#BuildDailyDays(cachedDaily, dailysteps);
        if (days.length === 0) metadata.temporarilyUnavailable = true;
        return { metadata, days };
    }

    async Daily(dailysteps = 11, begin = undefined) {
        Console.info("☑️ Daily");
        const requestedSteps = normalizeSteps(dailysteps, 11);
        if (this.#DailyCacheHit(requestedSteps, begin)) {
            Console.info("✅ Daily", "Using cache");
            return this.#DailyFromCache(requestedSteps);
        }
        if (this.#state.inflight.weather) {
            try {
                await this.#state.inflight.weather;
            } catch {}
            if (this.#DailyCacheHit(requestedSteps, begin)) {
                Console.info("✅ Daily", "Using cache");
                return this.#DailyFromCache(requestedSteps);
            }
        }
        if (this.#state.weatherPrefetchFailed) return undefined;
        const hasBegin = parseBegin(begin) !== undefined;
        // begin 归一到东八区日界、坐标精度 1 位，与 prefetchWeather 键一致共享缓存。
        const beginHour = hasBegin ? normalizeHourlyBegin(Number(begin)) : undefined;
        // 步数归一化：统一按 11 步请求与缓存（与 prefetchWeather 的 steps=11 键一致），返回仍按 requestedSteps 裁剪。
        const fetchSteps = 11;
        const request = this.#DailyRequest(fetchSteps, beginHour);
        let forecastDaily;
        try {
            const fetchDaily = () => this.#FetchWithTimeout(request, FETCH_TIMEOUT_MS.AGGREGATE).then(response => JSON.parse(response?.body ?? "{}"));
            const extraQuery = beginHour !== undefined ? `steps=${fetchSteps}&begin=${beginHour}` : `steps=${fetchSteps}`;
            const cacheKey = this.#BuildCacheKey("daily", extraQuery, 1);
            const body = await this.#FetchJsonWithEdgeCache(
                cacheKey,
                CACHE_TTL.DAILY_HARD,
                fetchDaily,
                "daily",
                CACHE_TTL.DAILY_SOFT,
                "daily",
            );
            switch (body?.status) {
                case "ok":
                    switch (body?.result?.daily?.status) {
                        case "ok": {
                            this.#state.cache.daily = body;
                            const timeStamp = Math.trunc(Date.now() / 1000);
                            const metadata = {
                                attributionUrl: "https://developer.apple.com/weatherkit/data-source-attribution/",
                                expireTime: timeStamp + this.#ExpireAfterAge(60 * 60, this.#CacheAgeSec("daily")),
                                language: "zh-CN", // `${this.language}-${this.country}`,
                                latitude: body?.location?.[0],
                                longitude: body?.location?.[1],
                                providerLogo: providerNameToLogo("彩云天气", this.version),
                                providerName: "彩云天气",
                                readTime: timeStamp,
                                reportedTime: body?.server_time,
                                temporarilyUnavailable: false,
                                sourceType: "STATION",
                            };
                            forecastDaily = {
                                metadata: metadata,
                                days: this.#BuildDailyDays(body, requestedSteps),
                            };
                            if (forecastDaily.days.length === 0) forecastDaily.metadata.temporarilyUnavailable = true;
                            break;
                        }
                        default:
                            throw Error(JSON.stringify({ status: body?.result?.daily?.status, reason: body?.result?.daily }));
                    }
                    break;
                case "error":
                case "failed":
                case undefined:
                    throw Error(JSON.stringify(body ?? {}));
            }
        } catch (error) {
            Console.error(`Daily: ${sanitizeErrorMessage(error)}`);
        } finally {
            //Console.debug(`Daily: ${JSON.stringify(Daily, null, 2)}`);
            Console.info("✅ Daily");
        }
        return forecastDaily;
    }

    #IsPercentProbabilityScale(values = [], extractor = undefined) {
        if (!Array.isArray(values)) return false;
        for (let i = 0; i < values.length; i++) {
            const value = extractor ? extractor(values[i]) : values[i];
            if (value === null || value === undefined || value === "") continue;
            const num = Number(value);
            if (Number.isFinite(num) && num > 1) return true;
        }
        return false;
    }

    #NormalizeProbability(value, isPercentScale = false) {
        if (value === null || value === undefined || value === "") return undefined;
        const num = Number(value);
        if (!Number.isFinite(num)) return undefined;
        const scaled = isPercentScale ? num : num * 100;
        return Math.max(0, Math.min(100, Math.round(scaled)));
    }

    #RoundUInt(value, min = 0, max = 65535) {
        if (value === null || value === undefined || value === "") return undefined;
        const n = Number(value);
        if (!Number.isFinite(n)) return undefined;
        return Math.min(max, Math.max(min, Math.round(n)));
    }

    // 缓存年龄扣减：命中 L1/L2 的数据按实际已存在时长收短客户端有效期，
    // 下限 30 秒防 expireTime<=now 引发客户端重拉风暴。
    #CacheAgeSec(kind) {
        const age = Number(this.#state.cacheMeta[kind]?.ageSec);
        return Number.isFinite(age) && age > 0 ? age : 0;
    }

    #ExpireAfterAge(expireInterval, ageSec) {
        return Math.max(30, expireInterval - (Number.isFinite(ageSec) && ageSec > 0 ? ageSec : 0));
    }

    #Metadata(reportedTime, location = [this.latitude, this.longitude], temporarilyUnavailable = false, expireInterval = 60 * 60, ageSec = 0) {
        const timeStamp = Math.trunc(Date.now() / 1000);
        const [rawLatitude, rawLongitude] = Array.isArray(location) && location.length >= 2 ? location : [this.latitude, this.longitude];
        const latitude = finiteOrUndefined(rawLatitude) ?? finiteOrUndefined(this.latitude);
        const longitude = finiteOrUndefined(rawLongitude) ?? finiteOrUndefined(this.longitude);
        const reported = toFiniteNum(reportedTime);
        return {
            longitude,
            providerName: "彩云天气",
            reportedTime: Number.isFinite(reported) && reported > 0 ? reported : timeStamp,
            latitude,
            expireTime: timeStamp + this.#ExpireAfterAge(expireInterval, ageSec),
            attributionUrl: "https://developer.apple.com/weatherkit/data-source-attribution/",
            providerLogo: providerNameToLogo("彩云天气", this.version),
            temporarilyUnavailable,
            readTime: timeStamp,
            sourceType: "MODELED",
        };
    }

    /**
     * 创建 WeatherKit 格式的污染物对象
     * @link https://docs.caiyunapp.com/weather-api/v2/v2.6/1-realtime.html
     * @param {Object} pollutantsObj - 污染物对象
     * @param {String} [scale] - AQI 标准（如 HJ6332012）
     * @returns {Object} 修复后的污染物对象
     */
    #CreatePollutants(pollutantsObj = {}, scale = "") {
        Console.info("☑️ CreatePollutants");
        const { mgm3, ugm3 } = AirQuality.Config.Units.WeatherKit;
        const pollutants = Object.entries(pollutantsObj)
            .map(([name, amount]) => {
                switch (name) {
                    case "co":
                        return {
                            amount: AirQuality.ConvertUnit(finiteOrUndefined(amount) ?? -1, mgm3, ugm3),
                            pollutantType: ColorfulClouds.#Config.Pollutants[name],
                            units: ugm3,
                            index: scale === "HJ6332012" ? finiteOrUndefined(pollutantsObj.co_iaqi_chn) : undefined,
                        };
                    case "no":
                    case "no2":
                    case "so2":
                    case "o3":
                    case "nox":
                    case "pm25":
                    case "pm10":
                        return {
                            amount: finiteOrUndefined(amount) ?? -1,
                            pollutantType: ColorfulClouds.#Config.Pollutants[name],
                            units: ugm3,
                            index: scale === "HJ6332012" ? finiteOrUndefined(pollutantsObj[`${name}_iaqi_chn`]) : undefined,
                        };
                    default:
                        return null;
                }
            })
            .filter(Boolean);

        Console.info("✅ CreatePollutants");
        return pollutants;
    }

    /**
     * 获取当前空气质量并转换为 WeatherKit 风格结构。
     *
     * 逻辑概览：
     * 1) 校验国家/地区是否支持空气质量；
     * 2) 拉取 realtime 数据并做可用性检查；
     * 3) 构建通用空气质量基础结构（metadata/pollutants）；
     * 4) 按 useUsa 选择 US 或 CN 口径生成 index、categoryIndex 与 primaryPollutant。
     *
     * @param {boolean} [useUsa=true]
     * 是否使用美国 AQI 口径。
     * - true: 使用 `EPA_NowCast`（usa）；
     * - false: 使用 `HJ6332012`（chn）。
     *
     * @param {boolean} [forcePrimaryPollutant=true]
     * 在 CN 口径下是否强制展示主污染物。
     * - true: 始终展示计算得到的主污染物；
     * - false: 当主污染物 index <= 50 时返回 `NOT_AVAILABLE`。
     *
     * @returns {Promise<{
     *   metadata: any,
     *   pollutants: Array<{amount: number, pollutantType: string, units: string}>,
     *   previousDayComparison: string,
     *   categoryIndex?: number,
     *   index?: number,
     *   isSignificant?: boolean,
     *   primaryPollutant?: string,
     *   scale?: string
     * }>}
     * 成功时返回完整空气质量对象；不可用时返回 temporarilyUnavailable 的降级对象。
     */
    async CurrentAirQuality(useUsa = true, forcePrimaryPollutant = true) {
        Console.info("☑️ CurrentAirQuality");
        // 统一失败兜底对象，任一关键步骤失败时直接返回。
        const failedAirQuality = {
            metadata: this.#Metadata(undefined, undefined, true),
            pollutants: [],
            previousDayComparison: AirQuality.Config.CompareCategoryIndexes.UNKNOWN,
        };

        // 可用性判断：当前数据源不支持该国家/地区时直接返回兜底结果。
        if (!ColorfulClouds.#Config.Availability.AirQuality.includes(this.country)) {
            Console.warn("CurrentAirQuality", `Unsupported country: ${this.country}`);
            return failedAirQuality;
        }

        // 拉取实时数据（内部已带缓存）。
        const realtime = await this.#RealTime();

        // realtime 主体缺失，视为不可用。
        if (!realtime.result) {
            Console.error("CurrentAirQuality", "无法获取realtime数据");
            return failedAirQuality;
        }

        // 彩云在不支持位置时 usa 描述为空字符串；但偏远县域 realtime 仍可能带
        // 有效 aqi.chn / pm25，此时复用同一份已拉取数据走 CN 口径，不额外请求。
        // aqi.chn 须 > 0（0 与昨日接口同为不支持哨兵），pm25 须 > 0（-1 为缺失哨兵），
        // 两者皆无效才判定不支持，绝不编造 0 值。
        const airQualityData = realtime.result?.realtime?.air_quality;
        const chnIndex = finiteOrUndefined(airQualityData?.aqi?.chn);
        const pm25Amount = finiteOrUndefined(airQualityData?.pm25);
        const hasReusableCn = (Number.isFinite(chnIndex) && chnIndex > 0) || (Number.isFinite(pm25Amount) && pm25Amount > 0);
        const usaUnsupported = airQualityData?.description?.usa === "";
        if (!airQualityData || (usaUnsupported && !hasReusableCn)) {
            Console.error("CurrentAirQuality", `不支持的位置（realtime 无有效 aqi.chn/pm25，保持原厂状态）`);
            return failedAirQuality;
        }
        const reuseCn = usaUnsupported && hasReusableCn;
        if (reuseCn) Console.warn("CurrentAirQuality", `usa 描述为空，复用 realtime aqi.chn/pm25 走 CN 口径`);
        const effectiveUseUsa = useUsa && !reuseCn;

        // 构建与算法无关的基础空气质量结构。
        const particularAirQuality = {
            metadata: this.#Metadata(airQualityData.obs_time, realtime.location, false, 60 * 60, this.#CacheAgeSec("realtime")),
            pollutants: this.#CreatePollutants(airQualityData, effectiveUseUsa ? undefined : "HJ6332012"),
            previousDayComparison: AirQuality.Config.CompareCategoryIndexes.UNKNOWN,
        };

        // US 口径：直接使用 usa AQI，并按 EPA_NowCast 分类。
        if (effectiveUseUsa) {
            const scale = AirQuality.Config.Scales.EPA_NowCast;
            const index = airQualityData.aqi?.usa;
            const categoryIndex = AirQuality.CategoryIndex(index, scale.categories);

            const airQuality = {
                ...particularAirQuality,
                categoryIndex,
                index: finiteOrUndefined(index),
                isSignificant: categoryIndex >= scale.categories.significantIndex,
                primaryPollutant: "NOT_AVAILABLE",
                scale: AirQuality.ToWeatherKitScale(scale.weatherKitScale),
            };
            if (!(Number.isFinite(airQuality.index) && airQuality.index >= 0 && categoryIndex > 0)) airQuality.metadata = { ...airQuality.metadata, temporarilyUnavailable: true };
            Console.info("✅ CurrentAirQuality");
            return airQuality;
        } else {
            // CN 口径：使用 chn AQI，并基于分污染物 IAQI 判定主污染物。
            // chn 无效（缺失/0 哨兵）但 pm25 有效时，用现成 HJ633 算法由污染物推算，
            // 数据仍来自同一份 realtime，不编造数值。
            const scale = AirQuality.Config.Scales.HJ6332012;
            let index = chnIndex;
            let computedPrimaryPollutant;
            if (!(Number.isFinite(index) && index > 0) && Number.isFinite(pm25Amount) && pm25Amount > 0) {
                const computed = AirQuality.Pollutants2AQI(particularAirQuality, undefined, { algorithm: "WAQI_InstantCast_CN", forcePrimaryPollutant });
                if (Number.isFinite(computed?.index) && computed.index > 0) {
                    index = computed.index;
                    computedPrimaryPollutant = computed.primaryPollutant;
                    Console.warn("CurrentAirQuality", `aqi.chn 无效，由 realtime pm25 推算 CN AQI`);
                }
            }
            const categoryIndex = AirQuality.CategoryIndex(index, scale.categories);

            const primaryPollutant = AirQuality.PrimaryPollutant(particularAirQuality.pollutants, scale.categories);
            // 当不强制展示主污染物且整体空气质量较好（<=50）时，主污染物置为不可用。
            const isNotAvailable = !forcePrimaryPollutant && primaryPollutant.index <= 50;
            if (isNotAvailable) {
                Console.info("CurrentAirQuality", `Max index of pollutants ${primaryPollutant.pollutantType} = ${primaryPollutant.index} is <= 50, primaryPollutant will be set to NOT_AVAILABLE.`);
            }

            const airQuality = {
                ...particularAirQuality,
                categoryIndex,
                index: finiteOrUndefined(index),
                isSignificant: categoryIndex >= scale.categories.significantIndex,
                primaryPollutant: isNotAvailable ? "NOT_AVAILABLE" : primaryPollutant.pollutantType !== "NOT_AVAILABLE" ? primaryPollutant.pollutantType : (computedPrimaryPollutant ?? "NOT_AVAILABLE"),
                scale: AirQuality.ToWeatherKitScale(scale.weatherKitScale),
            };
            if (!(Number.isFinite(airQuality.index) && airQuality.index > 0 && categoryIndex > 0)) airQuality.metadata = { ...airQuality.metadata, temporarilyUnavailable: true };
            Console.info("✅ CurrentAirQuality");
            return airQuality;
        }
    }

    async CurrentWeather() {
        Console.info("☑️ CurrentWeather");
        const realtime = await this.#RealTime();
        if (!realtime.result) {
            Console.error("CurrentWeather", "无法获取realtime数据");
            return {
                metadata: this.#Metadata(undefined, undefined, true, 5 * 60),
            };
        }

        const rt = realtime.result.realtime;
        if (!rt) {
            Console.error("CurrentWeather", "Missing realtime payload");
            return {
                metadata: this.#Metadata(undefined, undefined, true, 5 * 60),
            };
        }
        const rawIntensity = toFiniteNum(rt.precipitation?.local?.intensity);
        let precipitationIntensity = Math.trunc((Number.isFinite(rawIntensity) ? rawIntensity : 0) * 1000000) / 1000000;
        const weatherCodeField = Weather.ConvertWeatherCodeField(rt.skycon);
        // 雷达距离保守假雨退回：仅轻度降水、本地雨强近零、雷达覆盖有效且最近降雨带
        // 距离足够远时按云量退回干态。距离阈值 10/20 km 与雨强阈值 0.03 为工程设计值。
        const nearestPrecip = rt.precipitation?.nearest;
        const nearestStatusOk = !nearestPrecip?.status || nearestPrecip.status === "ok";
        const nearestDistance = toFiniteNum(nearestPrecip?.distance);
        const hasValidNearest = Boolean(nearestPrecip && typeof nearestPrecip === "object" && nearestStatusOk && Number.isFinite(nearestDistance));
        const isLightPrecipSkycon = rt.skycon === "LIGHT_RAIN" || rt.skycon === "LIGHT_SNOW";
        const dryGateMinDist = rt.skycon === "LIGHT_SNOW" && toFiniteNum(rt.temperature) <= 0.5 ? 20 : 10;
        let dryGateDowngraded = false;
        if (isLightPrecipSkycon && precipitationIntensity < 0.03 && hasValidNearest && nearestDistance >= dryGateMinDist) {
            const rawCloud = toFiniteNum(rt.cloudrate);
            const fallbackCondition = !Number.isFinite(rawCloud) || rawCloud > 0.8 ? "CLOUDY" : rawCloud > 0.2 ? "PARTLY_CLOUDY" : "CLEAR";
            weatherCodeField.conditionCode = fallbackCondition;
            precipitationIntensity = 0;
            dryGateDowngraded = true;
            Console.warn("RealtimeDryGate", `coord=${formatCoordBucket(this.latitude, this.longitude)} skycon=${rt.skycon} -> ${fallbackCondition} loc=${rt.precipitation?.local?.intensity ?? 0} nearDist=${nearestDistance}km cloud=${rt.cloudrate ?? "na"} temp=${rt.temperature ?? "na"}`);
        }
        // 相态透传：skycon 已判降水时按其相态选曲线；skycon 无雨但有雨量时
        // 按干球温度双阈值定相态，与下方自校准 conditionCode 同口径，
        // 避免 perceived 用雨曲线、condition 却补成雪的槽内矛盾。
        const NO_RAIN_REALTIME = new Set(["CLEAR", "MOSTLY_CLEAR", "PARTLY_CLOUDY", "CLOUDY", "HAZE", "FOGGY", "WINDY"]);
        let precipitationPhase;
        if (weatherCodeField.conditionCode && !NO_RAIN_REALTIME.has(weatherCodeField.conditionCode)) {
            precipitationPhase = ForecastNextHour.NormalizePrecipitationType(weatherCodeField.conditionCode);
        } else {
            const phaseTemp = toFiniteNum(rt.temperature);
            precipitationPhase = Number.isFinite(phaseTemp) && phaseTemp <= 0.5 ? "SNOW" : Number.isFinite(phaseTemp) && phaseTemp <= 2.5 ? "SLEET" : "RAIN";
        }
        const perceivedIntensity = ForecastNextHour.ConvertPrecipitationIntensity(precipitationIntensity, "caiyun_mmph", precipitationPhase);
        // 单实况自校准：skycon 无雨（或未知省略）但实况自身雨强已达有效降水时，
        // 按干球温度补 conditionCode，避免带雨量却显示多云（单独刷新 currentWeather 无 sync 兜底）。
        // NO_RAIN_REALTIME 集合仅含 ConvertWeatherCode 实际产出的无雨枚举（MOSTLY_CLOUDY/BREEZY 非产出值，不列）。
        if ((!weatherCodeField.conditionCode || NO_RAIN_REALTIME.has(weatherCodeField.conditionCode)) && perceivedIntensity >= 0.1) {
            const temp = toFiniteNum(rt.temperature);
            if (Number.isFinite(temp) && temp <= 0.5) {
                weatherCodeField.conditionCode = perceivedIntensity > 2 ? "HEAVY_SNOW" : perceivedIntensity > 1 ? "SNOW" : "FLURRIES";
            } else if (Number.isFinite(temp) && temp <= 2.5) {
                weatherCodeField.conditionCode = "FREEZING_DRIZZLE";
            } else {
                weatherCodeField.conditionCode = perceivedIntensity > 2 ? "HEAVY_RAIN" : perceivedIntensity > 1 ? "RAIN" : "DRIZZLE";
            }
        }
        // 同相态单向档位升格：skycon 档位粗于实况雨强时（如 LIGHT_RAIN 覆盖
        // 0.08–3.44 mm/h），按自身 perceived 跨 1.0/2.0 分档升格，避免单刷
        // 实况时显示微雨而逐分钟柱已过线。只升不降，特殊天况不改写。
        if (precipitationPhase === "RAIN") {
            if (weatherCodeField.conditionCode === "DRIZZLE" && perceivedIntensity > 2) weatherCodeField.conditionCode = "HEAVY_RAIN";
            else if (weatherCodeField.conditionCode === "DRIZZLE" && perceivedIntensity > 1) weatherCodeField.conditionCode = "RAIN";
            else if (weatherCodeField.conditionCode === "RAIN" && perceivedIntensity > 2) weatherCodeField.conditionCode = "HEAVY_RAIN";
        } else if (precipitationPhase === "SNOW") {
            if (weatherCodeField.conditionCode === "FLURRIES" && perceivedIntensity > 2) weatherCodeField.conditionCode = "HEAVY_SNOW";
            else if (weatherCodeField.conditionCode === "FLURRIES" && perceivedIntensity > 1) weatherCodeField.conditionCode = "SNOW";
            else if (weatherCodeField.conditionCode === "SNOW" && perceivedIntensity > 2) weatherCodeField.conditionCode = "HEAVY_SNOW";
        }
        // 原始 skycon 与 server_time 供 CurrentSyncDiag 诊断日志读取，不污染返回对象
        this.#state.cacheMeta.lastRealtimeDiag = {
            skycon: rt.skycon ?? "",
            serverTime: realtime.server_time ?? realtime.result.server_time ?? 0,
            nearDist: hasValidNearest ? nearestDistance : -1,
            dryGate: dryGateDowngraded,
        };
        Console.info("✅ CurrentWeather");
        return {
            // 降水期收紧实况有效期至 120 秒（工程设计值），缓解客户端实况滞后；无降水维持 300 秒。
            // 最终 conditionCode 为降水类（不在无雨集合）时同样收紧，防 LIGHT_RAIN/LIGHT_SNOW
            // 低雨强（intensity < 0.08）被锁 300 秒不刷新。
            metadata: this.#Metadata(realtime.server_time ?? realtime.result.server_time, realtime.location, false, precipitationIntensity >= 0.08 || perceivedIntensity >= 0.1 || (weatherCodeField.conditionCode && !NO_RAIN_REALTIME.has(weatherCodeField.conditionCode)) ? 2 * 60 : 5 * 60, this.#CacheAgeSec("realtime")),
            cloudCover: scaleFinite(toFiniteNum(rt.cloudrate), 100, true, PERCENT_CLAMP),
            ...weatherCodeField,
            humidity: scaleFinite(rt.humidity, 100, true, PERCENT_CLAMP),
            // uvIndex: Weather.ConvertDSWRF(body?.result?.realtime?.dswrf), // ConvertDSWRF 转换不准确
            precipitationIntensity,
            perceivedPrecipitationIntensity: perceivedIntensity,
            pressure: scaleFinite(rt.pressure, 0.01),
            temperature: finiteOrUndefined(rt.temperature),
            temperatureApparent: finiteOrUndefined(rt.apparent_temperature),
            visibility: scaleFinite(rt.visibility, 1000),
            windDirection: this.#RoundUInt(rt.wind?.direction, 0, 360),
            windSpeed: finiteOrUndefined(rt.wind?.speed),
        };
    }

    async YesterdayAirQuality(useUsa = true) {
        Console.info("☑️ YesterdayAirQuality");

        const targetTs = Math.trunc((Date.now() - 864e5) / 1000);
        const targetHourTs = Math.floor(targetTs / 3600) * 3600;
        const yesterdayHourly = await this.#Hourly(1, targetTs);
        const scale = useUsa ? AirQuality.Config.Scales.EPA_NowCast : AirQuality.Config.Scales.HJ6332012;
        const particularAirQuality = {
            previousDayComparison: AirQuality.Config.CompareCategoryIndexes.UNKNOWN,
            pollutants: [],
            primaryPollutant: "NOT_AVAILABLE",
            scale: AirQuality.ToWeatherKitScale(scale.weatherKitScale),
        };

        if (!yesterdayHourly.result) {
            Console.error("YesterdayAirQuality", "无法获取hourly数据");
            return {
                ...particularAirQuality,
                categoryIndex: -1,
                metadata: this.#Metadata(undefined, undefined, true),
            };
        }

        const aqi = yesterdayHourly.result?.hourly?.air_quality?.aqi;
        // 只接受目标小时 ±1 小时内最近条目，无匹配返回不可用，不静默回退首条。
        const targetEntry = Array.isArray(aqi)
            ? aqi
                  .map(item => ({ item, ts: Date.parse(item?.datetime) / 1000 }))
                  .filter(({ ts }) => Number.isFinite(ts) && Math.abs(ts - targetHourTs) <= 3600)
                  .sort((a, b) => Math.abs(a.ts - targetHourTs) - Math.abs(b.ts - targetHourTs))[0]?.item
            : undefined;
        if (!targetEntry?.value) {
            Console.error("YesterdayAirQuality", "无法获取aqi数据");
            return {
                ...particularAirQuality,
                categoryIndex: -1,
                metadata: this.#Metadata(undefined, undefined, true),
            };
        }
        const { usa, chn } = targetEntry.value;
        if (usa === 0 && chn === 0) {
            Console.warn("YesterdayAirQuality", "usa和chn的AQI值都为0，不支持的位置？");
        }

        const index = finiteOrUndefined(useUsa ? usa : chn);
        // 昨日 AQI 非有限或 <=0（西部偏远坐标无数据时彩云返回 0）直接判无效，
        // 不送 CategoryIndex 映射成 1（优），使对比落回 UNKNOWN。
        if (!(Number.isFinite(index) && index > 0)) {
            return { ...particularAirQuality, categoryIndex: -1, metadata: this.#Metadata(undefined, undefined, true) };
        }
        const categoryIndex = AirQuality.CategoryIndex(index, scale.categories);
        if (!(categoryIndex > 0)) {
            return { ...particularAirQuality, categoryIndex: -1, metadata: this.#Metadata(undefined, undefined, true) };
        }
        const isSignificant = categoryIndex >= scale.categories.significantIndex;
        Console.debug(`index: ${index}`);

        Console.info("✅ YesterdayAirQuality", `categoryIndex: ${categoryIndex}`);
        return {
            ...particularAirQuality,
            index,
            categoryIndex,
            isSignificant,
            metadata: this.#Metadata(yesterdayHourly.server_time ?? yesterdayHourly.result.server_time, yesterdayHourly.location),
        };
    }

    async ForecastHourly(hourlysteps, begin) {
        Console.info("☑️ ForecastHourly");
        const hourly = await this.#Hourly(hourlysteps, begin);
        if (!hourly.result) {
            Console.error("ForecastHourly", "Failed to get hourly data");
            return {
                metadata: this.#Metadata(undefined, undefined, true),
            };
        }

        const h = hourly.result.hourly;
        const skyconList = Array.isArray(h?.skycon) ? h.skycon : [];
        const precipList = Array.isArray(h?.precipitation) ? h.precipitation : [];
        const isHourlyProbPercent = this.#IsPercentProbabilityScale(precipList, item => item?.probability);
        Console.info("✅ ForecastHourly");
        const metadata = this.#Metadata(hourly.server_time ?? hourly.result.server_time, hourly.location, false, 60 * 60, this.#CacheAgeSec("hourly"));
        const hours = Array.from({ length: skyconList.length }, (_, i) => ({
                cloudCover: scaleFinite(h.cloudrate?.[i]?.value, 100, true, PERCENT_CLAMP),
                // cloudCoverHighAltPct: 0, // Not given
                // cloudCoverLowAltPct: 0, // Not given
                // cloudCoverMidAltPct: 0, // Not given
                ...Weather.ConvertWeatherCodeField(skyconList[i]?.value),
                // daylight: false, // Not given
                forecastStart: Math.trunc(Date.parse(skyconList[i]?.datetime) / 1000),
                humidity: scaleFinite(h.humidity?.[i]?.value, 100, true, PERCENT_CLAMP),
                // perceivedPrecipitationIntensity: "", // Not given
                precipitationAmount: finiteOrUndefined(precipList[i]?.value),
                precipitationChance: this.#NormalizeProbability(precipList[i]?.probability, isHourlyProbPercent),
                // precipitationIntensity: 0, // Not given
                // precipitationType: "", // Not given
                pressure: scaleFinite(h.pressure?.[i]?.value, 0.01),
                // pressureTrend: "", // Not given
                // snowfallAmount: 0, // Not given
                // snowfallIntensity: 0, // Not given
                temperature: finiteOrUndefined(h.temperature?.[i]?.value),
                temperatureApparent: finiteOrUndefined(h.apparent_temperature?.[i]?.value),
                // temperatureDewPoint: 0, // Not given
                // uvIndex: 0, // Not given
                visibility: scaleFinite(h.visibility?.[i]?.value, 1000),
                windDirection: this.#RoundUInt(h.wind?.[i]?.direction, 0, 360),
                // windGust: 0, // Not given
                windSpeed: finiteOrUndefined(h.wind?.[i]?.speed),
            })).filter(hour => Number.isFinite(hour.forecastStart) && hour.forecastStart > 0);
        if (hours.length === 0) metadata.temporarilyUnavailable = true;
        return { metadata, hours };
    }

    // 纯解除通报过滤（与和风同口径）：标题/正文明确解除且不含部分解除等保留词时不下发。
    #IsPureCancellationText(headline, description) {
        const text = `${headline ?? ""} ${description ?? ""}`;
        if (/部分解除|解除部分|继续发布|繼續發布|仍维持|仍維持|继续生效|繼續生效|变更为|變更為|升级为|升級為|降级为|降級為/.test(text)) return false;
        return /解除.{0,24}(?:预警|警报|預警|警報)/.test(String(headline ?? ""));
    }

    #CreateWeatherAlerts(body) {
        Console.info("☑️ CreateWeatherAlerts");
        const convertedAlerts = (Array.isArray(body?.content) ? body.content : [])
            .map(alert => {
                const issuedTime = this.#DateISOString(alert?.pubtimestamp);
                if (!issuedTime) return undefined;
                if (this.#IsPureCancellationText(alert?.title, alert?.description)) return undefined;
                const code = String(alert?.code ?? "").trim();
                // 数值 code 会丢前导零（如 204），统一 padStart(4, "0") 后再切事件/严重度段；
                // token 仍用原始 code，空 code 不因补零变成 "0000"。
                const paddedCode = code.padStart(4, "0");
                const eventName = ColorfulClouds.#Config.WeatherAlert.Events[paddedCode.slice(0, 2)] ?? "";
                const source = String(alert?.source ?? "").trim();
                return {
                    ...(alert?.adcode ? { areaId: String(alert.adcode).trim() } : {}),
                    ...(alert?.location ? { areaName: String(alert.location).trim() } : {}),
                    certainty: "unknown",
                    description: String(alert?.title ?? "").trim(),
                    effectiveTime: issuedTime,
                    eventOnsetTime: issuedTime,
                    guidelines: [],
                    identifier: alert?.alertId,
                    issuedTime,
                    ...(eventName ? { eventName } : {}),
                    message: String(alert?.description ?? alert?.title ?? "").trim(),
                    phenomenon: eventName || "Other",
                    reportedAt: issuedTime,
                    severity: ColorfulClouds.#Config.WeatherAlert.SeveritiesV2[paddedCode.slice(2, 4)] || "unknown",
                    ...(source ? { source } : {}),
                    standard: "",
                    ...(code ? { token: code } : {}),
                    urgency: "unknown",
                };
            })
            .filter(Boolean);
        Console.info("✅ CreateWeatherAlerts");
        return {
            alerts: convertedAlerts,
            areaName: convertedAlerts.find(alert => alert?.areaName)?.areaName ?? "",
            source: convertedAlerts.find(alert => alert?.source)?.source || "彩云天气",
        };
    }

    #CreateWeatherAlertsV3CAP(body) {
        Console.info("☑️ CreateWeatherAlertsV3CAP");
        const convertedAlerts = (Array.isArray(body?.alerts) ? body.alerts : [])
            .map(alert => {
                const issuedTime = this.#DateISOString(alert?.sent_time);
                if (!issuedTime) return undefined;
                if (this.#IsPureCancellationText(alert?.headline, alert?.description)) return undefined;
                const effectiveTime = this.#DateISOString(alert?.effective_time) || issuedTime;
                const expireTime = this.#DateISOString(alert?.expires_time);
                const eventOnsetTime = this.#DateISOString(alert?.onset_time) || effectiveTime;
                const area = Array.isArray(alert?.areas) ? alert.areas.find(item => item) : undefined;
                const geocode = Array.isArray(area?.geocodes) ? area.geocodes.find(item => item?.value) : undefined;
                const source = String(alert?.sender_name ?? "").trim() || ColorfulClouds.#Config.WeatherAlert.Sources[Number(alert?.source)] || "";
                const eventName = String(alert?.event_name ?? "").trim();
                return {
                    ...(geocode?.value ? { areaId: String(geocode.value).trim() } : {}),
                    ...(area?.area_desc ? { areaName: String(area.area_desc).trim() } : {}),
                    certainty: ColorfulClouds.#Config.WeatherAlert.Certainties[Number(alert?.certainty)] || "unknown",
                    description: String(alert?.headline ?? "").trim(),
                    effectiveTime,
                    eventOnsetTime,
                    ...(expireTime ? { eventEndTime: expireTime, expireTime } : {}),
                    guidelines: this.#SplitWeatherAlertGuidelines(alert?.instruction),
                    identifier: alert?.id,
                    issuedTime,
                    ...(eventName ? { eventName } : {}),
                    message: String(alert?.description ?? alert?.headline ?? "").trim(),
                    phenomenon: (Array.isArray(alert?.categories) ? alert.categories : []).map(category => ColorfulClouds.#Config.WeatherAlert.Categories[Number(category)]).find(Boolean) || eventName || "Other",
                    reportedAt: issuedTime,
                    severity: ColorfulClouds.#Config.WeatherAlert.SeveritiesV3CAP[Number(alert?.severity)] || "unknown",
                    ...(source ? { source } : {}),
                    standard: "",
                    urgency: ColorfulClouds.#Config.WeatherAlert.Urgencies[Number(alert?.urgency)] || "unknown",
                };
            })
            .filter(Boolean);
        Console.info("✅ CreateWeatherAlertsV3CAP");
        return {
            alerts: convertedAlerts,
            areaName: convertedAlerts.find(alert => alert?.areaName)?.areaName ?? "",
            source: convertedAlerts.find(alert => alert?.source)?.source || "彩云天气",
        };
    }

    // 兼容三种入参形态：Unix 秒、>= 1e11 的毫秒值、ISO 日期字符串
    //（含数字字符串）；无法解析时返回空字符串，调用方据此丢弃或回退。
    #DateISOString(value) {
        if (typeof value === "string") {
            const trimmed = value.trim();
            if (!trimmed) return "";
            if (!/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
                const parsed = Date.parse(trimmed);
                return Number.isFinite(parsed) ? new Date(parsed).toISOString() : "";
            }
            value = trimmed;
        }
        const numeric = Number(value);
        if (!Number.isFinite(numeric) || numeric <= 0) return "";
        const date = new Date(numeric >= 1e11 ? numeric : numeric * 1000);
        return Number.isNaN(date.getTime()) ? "" : date.toISOString();
    }

    #SplitWeatherAlertGuidelines(instruction) {
        return String(instruction ?? "")
            .split(/\r?\n/)
            .map(line => line.replace(/^\s*\d+[.、]\s*/, "").trim())
            .filter(Boolean);
    }
}
