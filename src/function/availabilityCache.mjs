import { isWorkersRuntime, matchCacheWithTimeout, putCacheWithTimeout, readCachedTextWithTimeout } from "./runtimeGuards.mjs";

// /api/v1/availability/ Workers 侧缓存：L1 isolate 内存 + L2 caches.default。
// 能力列表只随语言、国家与粗网格位置变化，不含用户数据；仅缓存合并后的
// 200 JSON 数组体，命中时重建响应头（不透传上游 set-cookie 等鉴权相关头），
// 访问控制中间件在 Hono 入口先行执行，缓存命中不绕过鉴权。
export const AVAILABILITY_CACHE_TTL = {
    SOFT_SECONDS: 3600,
    HARD_SECONDS: 21600,
};
const SOFT_TTL_MS = AVAILABILITY_CACHE_TTL.SOFT_SECONDS * 1000;
const HARD_TTL_MS = AVAILABILITY_CACHE_TTL.HARD_SECONDS * 1000;
const MAX_L1_ENTRIES = 128;

// L1 条目 { body, contentType, cachedAt }；命中删除重插做轻量 LRU。
const l1Cache = new Map();
// 同键在途回源 Singleflight：同步刷新与 SWR 后台刷新共用，去重并发回源。
const inflightFetches = new Map();

export function clearAvailabilityL1Cache() {
    l1Cache.clear();
}

// 缓存键：语言 + 国家 + 0.5 度经纬度粗网格 + 其余查询参数（country 已单列，
// 避免参数顺序/显式与 locale 推导两种写法产生重复键）。真机两段式路径无
// locale，language 缺失按空串入键（能力列表为语言无关的数据集名称数组）；
// 仅坐标缺失/非法时返回 null，调用方走原回源路径不缓存。country 优先用
// resolvedCountry（地理围栏纠偏结果）：国行设备带 ?country=CN 查香港/澳门
// 时不得与同 0.5 度网格内的深圳/珠海撞键；围栏无结果时回退 URL country。
export function availabilityCacheKey(url, parameters, resolvedCountry) {
    const latitude = parameters?.latitude;
    const longitude = parameters?.longitude;
    const language = parameters?.language || "";
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
    const country = (resolvedCountry || parameters?.country || "").toUpperCase();
    const latBucket = (Math.floor(latitude * 2) / 2).toFixed(1);
    const lonBucket = (Math.floor(longitude * 2) / 2).toFixed(1);
    const extraParams = [...url.searchParams.entries()]
        .filter(([name]) => name.toLowerCase() !== "country")
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([name, value]) => `${name}=${value}`)
        .join("&");
    return `v1|lang=${language.toLowerCase()}|country=${country}|lat=${latBucket}|lon=${lonBucket}|q=${extraParams}`;
}

const l2Request = key => new Request(`https://cache.internal/weatherkit/availability?k=${encodeURIComponent(key)}`, { method: "GET" });

function l1Get(key) {
    const entry = l1Cache.get(key);
    if (!entry) return undefined;
    l1Cache.delete(key);
    l1Cache.set(key, entry);
    return entry;
}

function l1Set(key, entry) {
    // 单调守卫：已有更新条目时不被慢刷新覆写。
    const existing = l1Cache.get(key);
    if (existing && existing.cachedAt > entry.cachedAt) return;
    if (existing) l1Cache.delete(key);
    l1Cache.set(key, entry);
    while (l1Cache.size > MAX_L1_ENTRIES) {
        const oldestKey = l1Cache.keys().next().value;
        if (oldestKey === undefined || oldestKey === key) break;
        l1Cache.delete(oldestKey);
    }
}

const headerValue = (headers, name) => {
    if (!headers || typeof headers !== "object") return undefined;
    for (const [key, value] of Object.entries(headers)) if (key.toLowerCase() === name) return value;
    return undefined;
};

// 仅合并后的 200 JSON 数组可缓存；带 set-cookie/www-authenticate 的响应
// 可能含鉴权差异，一律不缓存原样返回。requireMerged 时校验 Response 合并
// 打标 _availabilityMerged，防未合并 forecastNextHour 的大陆数组入缓存；
// L2 读回条目写入时已验标，读回不再要求标记。
// L2 读回轻量校验：写入时已验标+JSON.parse 全校验，读回只验字符串数组形态
// （能力列表恒为数据集名称字符串数组），省冗余 JSON.parse 分配；形态不符
// （毒化/截断）仍拒绝，不把坏体透传客户端。
const STRING_ARRAY_BODY = /^\s*\[(?:\s*"(?:[^"\\]|\\.)*"\s*(?:,\s*"(?:[^"\\]|\\.)*"\s*)*)?\]\s*$/;
function cacheableEntry(response, cachedAt, { requireMerged = true, lightweight = false } = {}) {
    if (requireMerged && response?._availabilityMerged !== true) return null;
    const status = response?.status ?? response?.statusCode ?? 200;
    if (status !== 200 || typeof response?.body !== "string") return null;
    if (headerValue(response.headers, "set-cookie") !== undefined) return null;
    if (headerValue(response.headers, "www-authenticate") !== undefined) return null;
    if (lightweight) {
        if (!STRING_ARRAY_BODY.test(response.body)) return null;
    } else {
        let parsed;
        try {
            parsed = JSON.parse(response.body);
        } catch {
            return null;
        }
        if (!Array.isArray(parsed)) return null;
    }
    return {
        body: response.body,
        contentType: headerValue(response.headers, "content-type") || "application/json; charset=utf-8",
        cachedAt,
    };
}

// 命中 max-age 按剩余软 TTL 动态计算（下限 60s、上限软 TTL），
// 避免陈旧条目被客户端再缓存满 3600s 叠加陈旧窗口。
const hitResponse = (entry, nowMs = Date.now()) => {
    const ageSec = Math.max(0, Math.floor((nowMs - entry.cachedAt) / 1000));
    const maxAge = Math.min(AVAILABILITY_CACHE_TTL.SOFT_SECONDS, Math.max(60, AVAILABILITY_CACHE_TTL.SOFT_SECONDS - ageSec));
    return {
        status: 200,
        statusCode: 200,
        headers: {
            "Content-Type": entry.contentType,
            "Cache-Control": `private, max-age=${maxAge}`,
        },
        body: entry.body,
    };
};

async function writeL2(cache, key, entry) {
    if (!cache) return;
    await putCacheWithTimeout(
        cache,
        l2Request(key),
        new Response(entry.body, {
            headers: {
                "Content-Type": entry.contentType,
                "Cache-Control": `public, max-age=${AVAILABILITY_CACHE_TTL.HARD_SECONDS}`,
                "X-Cached-At": String(entry.cachedAt),
            },
        }),
    );
}

// 严格解析 L2 年龄头：无效一律 NaN（调用方按软过期处理）；未来时钟钳制，
// 超前 60 秒以上视为无效，60 秒内钳到当前时刻（与 ColorfulClouds 一致）。
function parseCachedAt(headerVal, nowMs) {
    if (typeof headerVal !== "string" || !headerVal.trim()) return NaN;
    const n = Number(headerVal);
    if (!Number.isFinite(n) || n <= 0) return NaN;
    if (n > nowMs + 60_000) return NaN;
    return Math.min(n, nowMs);
}

/**
 * availability 缓存主入口。
 * fetcher: () => Promise<{status, headers, body}>，完成回源 Apple + 本地合并。
 * 软 TTL 内命中直接返回；软硬之间 SWR（有 waitUntil 后台刷新返回旧值，
 * 无 waitUntil 同步刷新、失败回退旧值）；超硬过期/未命中同步回源。
 * 失败与非 200 不缓存；无旧值时回源异常原样抛出交 Hono onError。
 */
export async function getAvailabilityWithCache({ key, fetcher, waitUntil, now = Date.now, cache = globalThis.caches?.default }) {
    const storeIfCacheable = async (response, startedAt) => {
        const entry = cacheableEntry(response, startedAt);
        if (entry) {
            l1Set(key, entry);
            const writeTask = writeL2(cache, key, entry);
            if (typeof waitUntil === "function") {
                try {
                    waitUntil(writeTask);
                } catch {
                    await writeTask;
                }
            } else {
                await writeTask;
            }
        }
        return entry;
    };
    const fetchAndStore = () => {
        if (!isWorkersRuntime()) {
            const inflight = inflightFetches.get(key);
            if (inflight) return inflight.then(result => ({ ...result, joined: true }));
        }
        const task = (async () => {
            const startedAt = now();
            const response = await fetcher();
            const entry = await storeIfCacheable(response, startedAt);
            return { response, entry, joined: false };
        })();
        if (!isWorkersRuntime()) {
            inflightFetches.set(key, task);
            task.then(
                () => {
                    if (inflightFetches.get(key) === task) inflightFetches.delete(key);
                },
                () => {
                    if (inflightFetches.get(key) === task) inflightFetches.delete(key);
                },
            );
        }
        return task;
    };

    const serveStaleWithSwr = async entry => {
        if (typeof waitUntil === "function") {
            const refresh = fetchAndStore().catch(() => {});
            try {
                waitUntil(refresh);
            } catch {}
            return hitResponse(entry, now());
        }
        // 无 executionCtx：降级同步刷新，失败/非 200 时回退硬 TTL 内的旧值。
        try {
            const { entry: freshEntry } = await fetchAndStore();
            if (freshEntry) return hitResponse(freshEntry, now());
            return hitResponse(entry, now());
        } catch {
            return hitResponse(entry, now());
        }
    };

    const nowMs = now();
    const l1Entry = l1Get(key);
    if (l1Entry) {
        const age = nowMs - l1Entry.cachedAt;
        if (age < SOFT_TTL_MS) return hitResponse(l1Entry, nowMs);
        if (age < HARD_TTL_MS) return serveStaleWithSwr(l1Entry);
        l1Cache.delete(key);
    }

    if (cache) {
        try {
            const cached = await matchCacheWithTimeout(cache, l2Request(key));
            if (cached) {
                const body = await readCachedTextWithTimeout(cached);
                if (typeof body !== "string") throw new Error("cache read timeout");
                const cachedAt = parseCachedAt(cached.headers?.get?.("X-Cached-At"), nowMs);
                // 年龄头缺失/无效按软过期处理并回拨时间，触发 SWR 而非永久新鲜。
                const age = Number.isFinite(cachedAt) ? Math.max(0, nowMs - cachedAt) : SOFT_TTL_MS;
                const effectiveCachedAt = Number.isFinite(cachedAt) ? cachedAt : nowMs - SOFT_TTL_MS;
                const entry = cacheableEntry(
                    { status: 200, headers: { "Content-Type": cached.headers?.get?.("Content-Type") || undefined }, body },
                    effectiveCachedAt,
                    { requireMerged: false, lightweight: true },
                );
                if (entry && age < HARD_TTL_MS) {
                    l1Set(key, entry);
                    if (age < SOFT_TTL_MS) return hitResponse(entry, now());
                    return serveStaleWithSwr(entry);
                }
            }
        } catch {}
    }

    const first = await fetchAndStore();
    // 搭车请求不复用首个请求的不可缓存失败响应（401/403/5xx/鉴权头等
    // entry===null）：自身独立执行 fetcher，避免单请求失败传染并发请求。
    if (first.joined && !first.entry) {
        const startedAt = now();
        const ownResponse = await fetcher();
        await storeIfCacheable(ownResponse, startedAt);
        return { ...ownResponse, headers: { ...(ownResponse?.headers ?? {}) } };
    }
    const { response } = first;
    // 未命中回源响应原样返回（浅拷贝防 Singleflight 共享对象被下游改写）。
    return { ...response, headers: { ...(response?.headers ?? {}) } };
}
