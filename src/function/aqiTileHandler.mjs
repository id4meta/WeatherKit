import HonoWorkerAdapter from "../class/HonoWorkerAdapter.mjs";
import { resolveCredentials } from "./credentials.mjs";
import { classifyTileMainlandQuick, crc32, decodeGrayscale16Png, rasterizeMainlandLandMask, renderAqiTilePng } from "./aqiTilePng.mjs";
import {
    AQI_GRID_LIMITS,
    claimPrebuiltSwrCooldown,
    fetchPrebuiltChinaAqiGrid,
    getGridL1,
    getGridMetaL1,
    isPrimaryQualitySource,
    peekGlobalGridMetaFromL2,
    readGlobalGridFromL2,
    resolvePrebuiltGridUrl,
    setGridL1,
    setGridMetaL1,
} from "./aqiTileGridStore.mjs";
import { isWorkersRuntime, matchCacheWithTimeout, putCacheWithTimeout, readCachedArrayBufferWithTimeout } from "./runtimeGuards.mjs";
import { sanitizeErrorMessage } from "./sanitizeLog.mjs";

// 惰性按需加载 78KB 网格构建器与 145KB 地形 DEM（仅在 30min 网格重建 / SWR 刷新时加载，
// 99.9% 的 L1/L2/304 瓦片命中与单瓦片渲染 MISS 零 DEM 解析开销）
let aqiTileGridModulePromise;
const loadAqiTileGridModule = () => (aqiTileGridModulePromise ??= import("./aqiTileGrid.mjs"));

const APPLE_MAP_ORIGIN = "https://weather-map2.apple.com/v1/mapOverlay/airQuality";
const APPLE_COMPOSITE_TIMEOUT_MS = 2000;

export const AQI_TILE_CACHE_TTL = {
    SOFT_SECONDS: 1800, // 30 min（与全局网格软 TTL 严格对齐，跨瓦片同步过期零拼缝）
    HARD_SECONDS: 3600, // 60 min
    DEGRADED_SOFT_SECONDS: 180, // 3 min
    DEGRADED_HARD_SECONDS: 300, // 5 min
    MAX_CLIENT_SECONDS: 300, // 客户端 max-age 上限 5 min，切换新纪元迅速同步
    MAX_L1_TILES: 64,
};

const HARD_TTL_MS = AQI_TILE_CACHE_TTL.HARD_SECONDS * 1000;
const DEGRADED_HARD_TTL_MS = AQI_TILE_CACHE_TTL.DEGRADED_HARD_SECONDS * 1000;

function isDegradedTileSource(source) {
    return Boolean(source && !isPrimaryQualitySource(source));
}

function entryHardTtlMs(entry) {
    return isDegradedTileSource(entry?.source) ? DEGRADED_HARD_TTL_MS : HARD_TTL_MS;
}

const tileL1 = new Map();
const tileInflight = new Map();

export function clearAqiTileL1Cache() {
    tileL1.clear();
    tileInflight.clear();
}

function tileL1Get(key, nowMs) {
    const entry = tileL1.get(key);
    if (!entry) return undefined;
    if (nowMs >= entry.cachedAt + entryHardTtlMs(entry)) {
        tileL1.delete(key);
        return undefined;
    }
    tileL1.delete(key);
    tileL1.set(key, entry);
    return entry;
}

function tileL1Set(key, entry) {
    const existing = tileL1.get(key);
    if (existing && existing.cachedAt > entry.cachedAt) return;
    if (existing) tileL1.delete(key);
    tileL1.set(key, entry);
    while (tileL1.size > AQI_TILE_CACHE_TTL.MAX_L1_TILES) {
        const oldest = tileL1.keys().next().value;
        if (oldest === undefined || oldest === key) break;
        tileL1.delete(oldest);
    }
}

// 瓦片缓存键强绑定全局网格纪元（gridEpoch = gridEntry.cachedAt），
// 数学保证同屏任意相邻瓦片必定采自完全同一帧全局网格，彻底杜绝新旧网格混拼导致的竖直/水平拼缝。
function tileCacheKey(gridEpoch, z, x, y, size) {
    return `https://cache.internal/weatherkit/aqi-tile/v7/${gridEpoch}/${z}/${x}/${y}?size=${size}&country=CN&colorFormat=agr`;
}

function buildEtag(gridEpoch, z, x, y, png, idatCrc) {
    const hash = typeof idatCrc === "number" ? (idatCrc >>> 0) : crc32(png);
    return `"wk-aqi7-${gridEpoch}-${z}-${x}-${y}-${hash.toString(16)}"`;
}

function hasAuthorizationHeader(reqHeaders) {
    if (!reqHeaders || typeof reqHeaders !== "object") return false;
    for (const [k, v] of Object.entries(reqHeaders)) {
        if (k.toLowerCase() === "authorization" && typeof v === "string" && v.trim().length > 0) return true;
    }
    return false;
}

function buildPngResponse(entry, { nowMs, gridEpoch, cacheStatus, ifNoneMatch, method = "GET" }) {
    const isHead = String(method).toUpperCase() === "HEAD";
    const isDegraded = isDegradedTileSource(entry.source);
    const softMs = isDegraded ? AQI_GRID_LIMITS.DEGRADED_SOFT_TTL_MS : AQI_GRID_LIMITS.SOFT_TTL_MS;
    const epochStart = Number.isFinite(gridEpoch) && gridEpoch > 0 ? gridEpoch : entry.cachedAt;
    const remainingSec = Math.max(30, Math.floor((epochStart + softMs - nowMs) / 1000));
    const sMaxAge = Math.min(isDegraded ? AQI_TILE_CACHE_TTL.DEGRADED_SOFT_SECONDS : AQI_TILE_CACHE_TTL.SOFT_SECONDS, remainingSec);
    const clientMaxAge = Math.min(isDegraded ? 60 : AQI_TILE_CACHE_TTL.MAX_CLIENT_SECONDS, sMaxAge);
    const expiresHeader = new Date(nowMs + clientMaxAge * 1000).toUTCString();

    if (ifNoneMatch && ifNoneMatch.includes(entry.etag)) {
        return new Response(null, {
            status: 304,
            headers: {
                ETag: entry.etag,
                "Cache-Control": `public, max-age=${clientMaxAge}, s-maxage=${sMaxAge}`,
                Expires: expiresHeader,
                "X-AQI-Tile-Cache": `${cacheStatus}-304`,
                "X-AQI-Grid-Epoch": String(epochStart),
            },
        });
    }
    const init = {
        status: 200,
        headers: {
            "Content-Type": "image/png",
            "Content-Length": String(entry.png.byteLength),
            "Cache-Control": `public, max-age=${clientMaxAge}, s-maxage=${sMaxAge}`,
            Expires: expiresHeader,
            ETag: entry.etag,
            "X-WeatherMap-Min-Value": entry.minAqi.toFixed(2),
            "X-WeatherMap-Max-Value": entry.maxAqi.toFixed(2),
            "X-AQI-Tile-Cache": cacheStatus,
            "X-AQI-Grid-Epoch": String(epochStart),
            ...(entry.source ? { "X-AQI-Grid-Source": entry.source } : {}),
            ...(entry.stationCount ? { "X-AQI-Station-Count": String(entry.stationCount) } : {}),
            ...(entry.borderComposite ? { "X-AQI-Border-Composite": entry.borderComposite } : {}),
        },
    };
    if (!isHead) init.encodeBody = "manual";
    return new Response(isHead ? null : entry.png, init);
}

async function passthroughAppleTile(url, reqHeaders, method = "GET") {
    const upstreamUrl = `${APPLE_MAP_ORIGIN}${url.search}`;
    const headers = HonoWorkerAdapter.normalizeRequestHeaders(reqHeaders);
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => { try { controller.abort(); } catch {} }, 6000) : undefined;
    try {
        const init = { method, headers };
        if (controller) init.signal = controller.signal;
        const upstream = await globalThis.fetch(upstreamUrl, init);
        const respHeaders = new Headers(upstream.headers);
        if (respHeaders.has("content-encoding")) {
            respHeaders.delete("content-encoding");
            respHeaders.delete("content-length");
        }
        respHeaders.delete("transfer-encoding");
        respHeaders.set("X-AQI-Tile-Cache", "PASSTHROUGH");
        const isNullBody = upstream.status === 204 || upstream.status === 304 || String(method).toUpperCase() === "HEAD";
        if (isNullBody) {
            try {
                upstream.body?.cancel?.().catch?.(() => {});
            } catch {}
        }
        return new Response(isNullBody ? null : upstream.body, {
            status: upstream.status,
            statusText: upstream.statusText,
            headers: respHeaders,
        });
    } catch (error) {
        if (error && typeof error === "object") error.__upstream = true;
        throw error;
    } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
}

/**
 * 跨境/沿海瓦片并发拉取 Apple 原厂 PNG 并解码，用于保留同瓦片内香港、澳门、台湾、日韩及东南亚原厂 AQI 图层。
 * 区分合法无数据（204/404，可安全写缓存）与瞬时故障（5xx/超时/解码失败，transientError=true 不写 1h 共享缓存以免毒化邻国图层）。
 */
async function fetchAppleOverlayPixels(url, reqHeaders, expectedSize) {
    if (!hasAuthorizationHeader(reqHeaders)) return { pixels: null, transientError: false };
    const upstreamUrl = `${APPLE_MAP_ORIGIN}${url.search}`;
    const headers = HonoWorkerAdapter.normalizeRequestHeaders(reqHeaders);
    delete headers["if-none-match"];
    delete headers["If-None-Match"];
    delete headers["if-modified-since"];
    delete headers["If-Modified-Since"];
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => { try { controller.abort(); } catch {} }, APPLE_COMPOSITE_TIMEOUT_MS) : undefined;
    try {
        const init = { method: "GET", headers };
        if (controller) init.signal = controller.signal;
        const resp = await globalThis.fetch(upstreamUrl, init);
        if (resp.status === 204 || resp.status === 404) {
            try { resp.body?.cancel?.().catch?.(() => {}); } catch {}
            return { pixels: null, transientError: false };
        }
        if (resp.status !== 200) {
            try { resp.body?.cancel?.().catch?.(() => {}); } catch {}
            return { pixels: null, transientError: true };
        }
        const buf = await resp.arrayBuffer();
        if (!buf || buf.byteLength < 33 || buf.byteLength > 2 * 1024 * 1024) return { pixels: null, transientError: true };
        const pixels = await decodeGrayscale16Png(new Uint8Array(buf), expectedSize);
        return { pixels, transientError: pixels === null };
    } catch {
        return { pixels: null, transientError: true };
    } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
}

async function readTileFromL2(cache, key, nowMs, ifNoneMatch = "") {
    if (!cache) return undefined;
    try {
        const cached = await matchCacheWithTimeout(cache, new Request(key, { method: "GET" }));
        if (!cached || cached.status !== 200) {
            try { cached?.body?.cancel?.().catch?.(() => {}); } catch {}
            return undefined;
        }
        const cachedAt = Number(cached.headers.get("X-Cached-At"));
        const source = cached.headers.get("X-AQI-Grid-Source") || "";
        const hardTtlMs = isDegradedTileSource(source) ? DEGRADED_HARD_TTL_MS : HARD_TTL_MS;
        if (!Number.isFinite(cachedAt) || nowMs >= cachedAt + hardTtlMs) {
            try { cached.body?.cancel?.().catch?.(() => {}); } catch {}
            return undefined;
        }
        const etag = cached.headers.get("ETag") || `"wk-aqi7-l2"`;
        // 304 零响应体短接：命中 ETag 时立即取消底层缓存流，不读取 PNG 字节，大幅降低冷 isolate CPU
        if (ifNoneMatch && ifNoneMatch.includes(etag)) {
            try { cached.body?.cancel?.().catch?.(() => {}); } catch {}
            return {
                notModified: true,
                etag,
                source,
                cachedAt,
            };
        }
        const buf = await readCachedArrayBufferWithTimeout(cached);
        if (!buf || buf.byteLength < 32) return undefined;
        const png = new Uint8Array(buf);
        const minAqi = Number(cached.headers.get("X-WeatherMap-Min-Value"));
        const maxAqi = Number(cached.headers.get("X-WeatherMap-Max-Value"));
        const stationCount = Number(cached.headers.get("X-AQI-Station-Count")) || 0;
        const borderComposite = cached.headers.get("X-AQI-Border-Composite") || "";
        return {
            png,
            minAqi: Number.isFinite(minAqi) ? minAqi : 0,
            maxAqi: Number.isFinite(maxAqi) ? maxAqi : 0,
            etag,
            source,
            stationCount,
            borderComposite,
            cachedAt,
        };
    } catch {
        return undefined;
    }
}

async function writeTileToL2(cache, key, entry) {
    if (!cache) return;
    const isDegraded = isDegradedTileSource(entry.source);
    const ttlSec = isDegraded ? AQI_TILE_CACHE_TTL.DEGRADED_HARD_SECONDS : AQI_TILE_CACHE_TTL.HARD_SECONDS;
    await putCacheWithTimeout(
        cache,
        new Request(key, { method: "GET" }),
        new Response(entry.png, {
            status: 200,
            headers: {
                "Content-Type": "image/png",
                "Cache-Control": `public, max-age=${ttlSec}`,
                ETag: entry.etag,
                "X-WeatherMap-Min-Value": entry.minAqi.toFixed(2),
                "X-WeatherMap-Max-Value": entry.maxAqi.toFixed(2),
                "X-AQI-Grid-Source": entry.source || "",
                "X-AQI-Station-Count": String(entry.stationCount || 0),
                ...(entry.borderComposite ? { "X-AQI-Border-Composite": entry.borderComposite } : {}),
                "X-Cached-At": String(entry.cachedAt),
            },
        }),
    );
}

/**
 * 解析并校验 Apple weather-map2 airQuality 查询参数。
 * @param {URL} url
 */
export function parseAirQualityTileParams(url) {
    const rawZ = url.searchParams.get("z");
    const rawX = url.searchParams.get("x");
    const rawY = url.searchParams.get("y");
    const z = rawZ !== null && /^\d+$/.test(rawZ) ? Number(rawZ) : NaN;
    const x = rawX !== null && /^\d+$/.test(rawX) ? Number(rawX) : NaN;
    const y = rawY !== null && /^\d+$/.test(rawY) ? Number(rawY) : NaN;
    if (!Number.isInteger(z) || z < 0 || z > 31) return null;
    const maxCoord = 2 ** z;
    if (!Number.isInteger(x) || x < 0 || x >= maxCoord) return null;
    if (!Number.isInteger(y) || y < 0 || y >= maxCoord) return null;
    const scale = url.searchParams.get("scale") === "1" ? 1 : 2;
    const country = (url.searchParams.get("country") || "").trim().toUpperCase();
    const colorFormat = (url.searchParams.get("colorFormat") || "agr").trim().toLowerCase();
    return { z, x, y, scale, size: scale === 1 ? 256 : 512, country, colorFormat };
}

/**
 * Apple 天气 airQuality 瓦片注入主处理器 V7：
 * - 零隔离态本地微调、瓦片键/ETag/Cache-Control 全链路强绑定全局网格纪元（gridEpoch），数学杜绝跨瓦片拼缝；
 * - L1/L2 命中路径跳过 512×512 光栅化与 PNG 编码（< 2 ms CPU），彻底消除 304 渲染与 503 exceededCpu。
 * @param {import("hono").Context} c
 * @param {{ cache?: Cache, now?: () => number, extraPoints?: Array<{ lat: number, lon: number, aqi: number }> }} [opts]
 * @returns {Promise<Response>}
 */
export async function handleAirQualityTileRequest(c, { cache = globalThis.caches?.default, now = Date.now, extraPoints } = {}) {
    const url = new URL(c.req.url);
    const params = parseAirQualityTileParams(url);
    if (!params) return c.text("Bad Request", 400);

    const reqHeaders = c.req.header();
    const method = c.req.method;
    const ifNoneMatch = c.req.header("if-none-match") || "";

    // 非 agr 格式：零成本直通 Apple 原厂瓦片；不按设备区域 country 拦截，
    // 以便非 CN 区域（如 US/HK/JP）设备浏览中国大陆地图时同样展示高精 AQI 瓦片，
    // 纯境外/公海/港澳台瓦片由下方 O(1) 几何预检（< 0.1 ms）零成本直通。
    if (params.colorFormat !== "agr") {
        return passthroughAppleTile(url, reqHeaders, method);
    }

    // 1. O(1) 轻量几何预检（< 0.1 ms）：纯境外/公海/港澳台零成本直通，绝不触发全局网格构建或 512×512 光栅化
    const quickClass = classifyTileMainlandQuick(params.z, params.x, params.y);
    if (quickClass === "empty") {
        return passthroughAppleTile(url, reqHeaders, method);
    }

    let waitUntil;
    try {
        const ctx = c.executionCtx;
        if (typeof ctx?.waitUntil === "function") {
            waitUntil = p => ctx.waitUntil(Promise.resolve(p).catch(err => console.warn("aqiTile waitUntil error:", sanitizeErrorMessage(err))));
        }
    } catch {}

    // 2. 先轻量解析当前统一全局网格纪元（gridEpoch）：
    //    - 热 isolate 直接读 L1（< 0.05 ms 零 I/O）；
    //    - 冷 isolate 命中 304 / HIT-L2 时仅读 L2 响应头获取 X-Cached-At，零 482KB 网格体传输、零 DEM 加载（< 1 ms CPU）；
    //    - 仅在网格不存在或需要渲染 MISS 时按需读 L2 零拷贝 Uint16Array 或动态加载 aqiTileGrid.mjs 重建。
    const credentials = resolveCredentials(undefined, c.env);
    const prebuiltGridUrl = resolvePrebuiltGridUrl(c.env);
    const hasExtraPoints = Array.isArray(extraPoints) && extraPoints.length > 0;
    const nowInit = now();
    let gridEntry = null;
    let gridMeta = null;

    const invokeFullGridResolver = async ({ skipInitialL2Read = false, allowWaitUntil = true, forceRebuild = false, swrBackground = false } = {}) => {
        const { getGlobalChinaAqiGrid } = await loadAqiTileGridModule();
        return getGlobalChinaAqiGrid({
            waqiToken: credentials.waqiToken,
            qweatherHost: credentials.qweatherHost,
            qweatherToken: credentials.qweatherToken,
            prebuiltGridUrl: forceRebuild && !swrBackground ? "" : prebuiltGridUrl,
            waitUntil: allowWaitUntil ? waitUntil : undefined,
            cache,
            now,
            extraPoints: hasExtraPoints ? extraPoints : [],
            skipInitialL2Read,
            forceRebuild,
            swrBackground,
        });
    };

    // SWR 后台刷新：禁止向内层传递 waitUntil（消除嵌套 waitUntil），优先走 1 子请求/<0.3ms 预构建远端网格。
    // Workers 生产运行时若已配置预构建源且本次回源暂不可达，不再在 waitUntil 内执行 30–80ms 重型 DEM/IDW 构建（会触发 Free Plan 10ms CPU 超限）。
    const triggerSwrRefresh = currentNow => {
        if (typeof waitUntil !== "function") return;
        waitUntil(
            (async () => {
                if (prebuiltGridUrl && !hasExtraPoints) {
                    if (!claimPrebuiltSwrCooldown(currentNow)) return;
                    const prebuilt = await fetchPrebuiltChinaAqiGrid({
                        url: prebuiltGridUrl,
                        cache,
                        waitUntil: undefined,
                        now,
                    });
                    if (prebuilt || isWorkersRuntime()) return;
                }
                await invokeFullGridResolver({
                    skipInitialL2Read: false,
                    allowWaitUntil: false,
                    forceRebuild: true,
                    swrBackground: true,
                });
            })().catch(() => {}),
        );
    };

    if (!hasExtraPoints) {
        const warmL1 = getGridL1();
        if (warmL1) {
            const isPrimary = isPrimaryQualitySource(warmL1.source);
            const hardMs = isPrimary ? AQI_GRID_LIMITS.HARD_TTL_MS : AQI_GRID_LIMITS.DEGRADED_HARD_TTL_MS;
            const softMs = isPrimary ? AQI_GRID_LIMITS.SOFT_TTL_MS : AQI_GRID_LIMITS.DEGRADED_SOFT_TTL_MS;
            if (nowInit < warmL1.cachedAt + hardMs) {
                gridEntry = warmL1;
                gridMeta = warmL1;
                if (nowInit >= warmL1.cachedAt + softMs) {
                    triggerSwrRefresh(nowInit);
                }
            }
        }
        if (!gridMeta) {
            const warmMeta = getGridMetaL1();
            if (warmMeta) {
                const isPrimary = isPrimaryQualitySource(warmMeta.source);
                const hardMs = isPrimary ? AQI_GRID_LIMITS.HARD_TTL_MS : AQI_GRID_LIMITS.DEGRADED_HARD_TTL_MS;
                const softMs = isPrimary ? AQI_GRID_LIMITS.SOFT_TTL_MS : AQI_GRID_LIMITS.DEGRADED_SOFT_TTL_MS;
                if (nowInit < warmMeta.cachedAt + hardMs && nowInit - (warmMeta.checkedAt || 0) < AQI_GRID_LIMITS.L2_UPGRADE_CHECK_INTERVAL_MS) {
                    gridMeta = warmMeta;
                    if (nowInit >= warmMeta.cachedAt + softMs) {
                        triggerSwrRefresh(nowInit);
                    }
                }
            }
        }
        if (!gridMeta && cache) {
            const peeked = await peekGlobalGridMetaFromL2(cache, nowInit);
            if (peeked) {
                gridMeta = { ...peeked, checkedAt: nowInit };
                setGridMetaL1(gridMeta);
                const softMs = isPrimaryQualitySource(peeked.source) ? AQI_GRID_LIMITS.SOFT_TTL_MS : AQI_GRID_LIMITS.DEGRADED_SOFT_TTL_MS;
                if (nowInit >= peeked.cachedAt + softMs) {
                    triggerSwrRefresh(nowInit);
                }
            }
        }
    }

    let freshlyBuiltGrid = false;
    if (!gridMeta && prebuiltGridUrl && !hasExtraPoints) {
        // 优先单次子请求拉取 GitHub Actions 预构建二进制网格（< 0.3 ms 零拷贝解码、零 DEM/IDW CPU）
        const prebuilt = await fetchPrebuiltChinaAqiGrid({
            url: prebuiltGridUrl,
            cache,
            waitUntil,
            now,
        });
        if (prebuilt) {
            gridEntry = prebuilt;
            gridMeta = prebuilt;
        }
    }
    if (!gridMeta) {
        // Workers 冷网格多瓦片同毫秒并发时，按瓦片坐标确定性微错峰（0..280ms）：
        // 0 号槽立即抢占 L2 构建锁完成单次构建，其余槽醒来直接复用 L2 网格，杜绝惊群触发 WAQI 429 并缩短冷瓦片等待。
        if (!hasExtraPoints && cache && isWorkersRuntime()) {
            const staggerSlot = ((params.x * 31 + params.y * 17) & 7);
            if (staggerSlot > 0) {
                await new Promise(resolve => setTimeout(resolve, staggerSlot * 40));
                const staggeredNow = now();
                const rePeeked = await peekGlobalGridMetaFromL2(cache, staggeredNow);
                if (rePeeked) {
                    gridMeta = { ...rePeeked, checkedAt: staggeredNow };
                    setGridMetaL1(gridMeta);
                }
            }
        }
        if (!gridMeta) {
            try {
                gridEntry = await invokeFullGridResolver({ skipInitialL2Read: !hasExtraPoints && Boolean(cache), allowWaitUntil: true });
                gridMeta = gridEntry;
                freshlyBuiltGrid = Boolean(gridEntry);
            } catch (error) {
                console.warn("aqiTile grid error, falling back to Apple:", sanitizeErrorMessage(error));
            }
        }
    }
    if (!gridMeta) {
        return passthroughAppleTile(url, reqHeaders, method);
    }

    const nowMs = now();
    // 瓦片缓存键与 ETag 绑定不可变的网格内容纪元 generatedAt（降级为 cachedAt），
    // 彻底消除预构建网格在 30..180min 窗口内每 5min SWR 复查推动 cachedAt 导致全量瓦片缓存雪崩失效的问题。
    const gridEpoch = Number.isFinite(gridMeta.generatedAt) && gridMeta.generatedAt > 0 ? gridMeta.generatedAt : gridMeta.cachedAt;
    const cacheKey = tileCacheKey(gridEpoch, params.z, params.x, params.y, params.size);

    // 3. 纪元绑定 L1 命中（< 0.3 ms CPU，零光栅化、零编码）
    const l1Hit = tileL1Get(cacheKey, nowMs);
    if (l1Hit) {
        return buildPngResponse(l1Hit, { nowMs, gridEpoch, cacheStatus: "HIT-L1", ifNoneMatch, method });
    }

    // 4. 纪元绑定 L2 Edge Cache 命中（< 1 ms 304 / < 2 ms 200，零网格体解码、零 DEM 加载）；
    // 若网格系本次请求全新构建，新纪元下不可能已有瓦片缓存，跳过无意义的 L2 match 省 1 次子请求与 RTT。
    if (!freshlyBuiltGrid) {
        const l2Hit = await readTileFromL2(cache, cacheKey, nowMs, ifNoneMatch);
        if (l2Hit) {
            if (l2Hit.notModified) {
                return buildPngResponse(l2Hit, { nowMs, gridEpoch, cacheStatus: "HIT-L2", ifNoneMatch, method });
            }
            tileL1Set(cacheKey, l2Hit);
            return buildPngResponse(l2Hit, { nowMs, gridEpoch, cacheStatus: "HIT-L2", ifNoneMatch, method });
        }
    }

    // 5. 瓦片未命中：先光栅化陆地掩码（不依赖网格）：
    // - 纯境外/海面空瓦片直接透传 Apple（零 482KB 网格读取）；
    // - 跨境瓦片将 Apple 原厂底图拉取与 L2 482KB 网格加载并行执行（省 80–250ms RTT）。
    const hasAppleAuth = hasAuthorizationHeader(reqHeaders);
    const preLandMask = rasterizeMainlandLandMask(params.z, params.x, params.y, params.size);
    if (preLandMask.mode === "empty") {
        return passthroughAppleTile(url, reqHeaders, method);
    }
    const effectiveBorder = preLandMask.mode === "mask";
    const applePixelsPromise = effectiveBorder && hasAppleAuth
        ? fetchAppleOverlayPixels(url, reqHeaders, params.size)
        : Promise.resolve({ pixels: null, transientError: false });

    if (!gridEntry) {
        const loadGrid = async () => {
            const l2Grid = await readGlobalGridFromL2(cache, now());
            if (l2Grid) {
                setGridL1(l2Grid);
                return l2Grid;
            }
            if (prebuiltGridUrl && !hasExtraPoints) {
                const prebuilt = await fetchPrebuiltChinaAqiGrid({
                    url: prebuiltGridUrl,
                    cache,
                    waitUntil,
                    now,
                });
                if (prebuilt) return prebuilt;
            }
            try {
                return await invokeFullGridResolver({ skipInitialL2Read: true, allowWaitUntil: true });
            } catch (error) {
                console.warn("aqiTile grid miss reload error, falling back to Apple:", sanitizeErrorMessage(error));
                return null;
            }
        };
        gridEntry = await loadGrid();
    }
    if (!gridEntry) {
        applePixelsPromise.catch(() => {});
        return passthroughAppleTile(url, reqHeaders, method);
    }

    // 6. 渲染与写回纪元绑定缓存（单飞行去重）
    const effectiveEpoch = Number.isFinite(gridEntry.generatedAt) && gridEntry.generatedAt > 0 ? gridEntry.generatedAt : gridEntry.cachedAt;
    const effectiveCacheKey = effectiveEpoch === gridEpoch ? cacheKey : tileCacheKey(effectiveEpoch, params.z, params.x, params.y, params.size);

    const generateAndStore = async () => {
        const appleResult = await applePixelsPromise;
        const applePixels = appleResult?.pixels ?? null;
        const appleTransientError = Boolean(appleResult?.transientError);

        const rendered = await renderAqiTilePng({
            z: params.z,
            x: params.x,
            y: params.y,
            size: params.size,
            gridValues: gridEntry.values,
            landMask: preLandMask,
            applePixels,
        });
        if (rendered.nonZeroPixels === 0) return null;
        const borderComposite = effectiveBorder ? (applePixels ? "apple" : "mainland-only") : "";
        const entry = {
            png: rendered.png,
            minAqi: rendered.minAqi,
            maxAqi: rendered.maxAqi,
            etag: buildEtag(effectiveEpoch, params.z, params.x, params.y, rendered.png, rendered.idatCrc),
            source: gridEntry.source,
            stationCount: gridEntry.stationCount || 0,
            borderComposite,
            cachedAt: gridEntry.cachedAt,
        };
        // 跨境瓦片仅在带 Apple 鉴权且未发生 Apple 瞬时 5xx/超时/解码异常时写共享缓存，
        // 既防无鉴权探针覆写邻国图层，也防 Apple 短暂超时把纯大陆结果毒化缓存 1 小时。
        const allowCacheWrite = !effectiveBorder || (hasAppleAuth && !appleTransientError);
        if (allowCacheWrite) {
            tileL1Set(effectiveCacheKey, entry);
            if (cache) {
                const putTask = writeTileToL2(cache, effectiveCacheKey, entry);
                if (typeof waitUntil === "function") {
                    try { waitUntil(putTask); } catch { await putTask; }
                } else {
                    await putTask;
                }
            }
        }
        return entry;
    };

    const generateWithSingleflight = () => {
        if (isWorkersRuntime()) return generateAndStore();
        const inflight = tileInflight.get(effectiveCacheKey);
        if (inflight) return inflight;
        const task = generateAndStore();
        tileInflight.set(effectiveCacheKey, task);
        task.then(
            () => { if (tileInflight.get(effectiveCacheKey) === task) tileInflight.delete(effectiveCacheKey); },
            () => { if (tileInflight.get(effectiveCacheKey) === task) tileInflight.delete(effectiveCacheKey); },
        );
        return task;
    };

    try {
        const fresh = await generateWithSingleflight();
        if (fresh?.empty) {
            return passthroughAppleTile(url, reqHeaders, method);
        }
        if (fresh) {
            return buildPngResponse(fresh, { nowMs: now(), gridEpoch: effectiveEpoch, cacheStatus: "MISS", ifNoneMatch, method });
        }
    } catch (error) {
        console.warn("aqiTile render error, falling back to Apple:", sanitizeErrorMessage(error));
    }

    return passthroughAppleTile(url, reqHeaders, method);
}

/**
 * 冷启动零感知 AQI 全局网格后台预热（由 /api/v3/weather/ 返回后在 waitUntil 触发）：
 * - L1 或 L2 网格已新鲜命中时直接短路返回（< 3 ms、零 DEM 解码、零上游请求）；
 * - 仅在冷缓存缺失或进入 SWR 窗口时后台预建全局网格（复用 L2 互斥锁防多城并发惊群），
 *   让 3–5 秒后 Apple 天气自动加载的小地图卡片直接命中 L2 秒出。
 * @param {{ env?: Record<string, any>, cache?: Cache, waitUntil?: (p: Promise<any>) => void, now?: () => number }} [opts]
 * @returns {Promise<"warm-l1" | "warm-l2" | "rebuilt" | "skipped">}
 */
export async function prewarmChinaAqiGridInBackground({ env, cache = globalThis.caches?.default, waitUntil, now = Date.now } = {}) {
    if (!cache) return "skipped";
    const prebuiltGridUrl = resolvePrebuiltGridUrl(env);
    const credentials = resolveCredentials(undefined, env);
    if (!prebuiltGridUrl && !credentials.waqiToken && !(credentials.qweatherHost && credentials.qweatherToken)) return "skipped";

    const nowMs = now();
    const warmL1 = getGridL1();
    if (warmL1) {
        const softMs = isPrimaryQualitySource(warmL1.source) ? AQI_GRID_LIMITS.SOFT_TTL_MS : AQI_GRID_LIMITS.DEGRADED_SOFT_TTL_MS;
        if (nowMs < warmL1.cachedAt + softMs) return "warm-l1";
    }
    const warmMeta = getGridMetaL1();
    if (warmMeta) {
        const softMs = isPrimaryQualitySource(warmMeta.source) ? AQI_GRID_LIMITS.SOFT_TTL_MS : AQI_GRID_LIMITS.DEGRADED_SOFT_TTL_MS;
        if (nowMs < warmMeta.cachedAt + softMs) return "warm-l2";
    }
    const peeked = await peekGlobalGridMetaFromL2(cache, nowMs);
    if (peeked) {
        setGridMetaL1({ ...peeked, checkedAt: nowMs });
        const softMs = isPrimaryQualitySource(peeked.source) ? AQI_GRID_LIMITS.SOFT_TTL_MS : AQI_GRID_LIMITS.DEGRADED_SOFT_TTL_MS;
        if (nowMs < peeked.cachedAt + softMs) return "warm-l2";
    }

    if (prebuiltGridUrl) {
        const prebuilt = await fetchPrebuiltChinaAqiGrid({
            url: prebuiltGridUrl,
            cache,
            waitUntil: undefined,
            now,
        });
        if (prebuilt) return "rebuilt";
    }

    const { getGlobalChinaAqiGrid } = await loadAqiTileGridModule();
    const rebuilt = await getGlobalChinaAqiGrid({
        waqiToken: credentials.waqiToken,
        qweatherHost: credentials.qweatherHost,
        qweatherToken: credentials.qweatherToken,
        prebuiltGridUrl: "",
        waitUntil: undefined,
        cache,
        now,
        skipInitialL2Read: !peeked,
        prewarmMode: true,
        forceRebuild: true,
    });
    return rebuilt ? "rebuilt" : "skipped";
}
