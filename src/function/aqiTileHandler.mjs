import HonoWorkerAdapter from "../class/HonoWorkerAdapter.mjs";
import { resolveCredentials } from "./credentials.mjs";
import { crc32, decodeGrayscale16Png, rasterizeMainlandLandMask, renderAqiTilePng, tileBounds } from "./aqiTilePng.mjs";
import { getGlobalChinaAqiGrid, nudgeUserPinSnapshots } from "./aqiTileGrid.mjs";
import { getRegisteredAqiSnapshots, isWorkersRuntime, matchCacheWithTimeout, putCacheWithTimeout, readCachedArrayBufferWithTimeout } from "./runtimeGuards.mjs";
import { sanitizeErrorMessage } from "./sanitizeLog.mjs";

const APPLE_MAP_ORIGIN = "https://weather-map2.apple.com/v1/mapOverlay/airQuality";
const APPLE_COMPOSITE_TIMEOUT_MS = 2000;

export const AQI_TILE_CACHE_TTL = {
    SOFT_SECONDS: 1200, // 20 min
    HARD_SECONDS: 3600, // 60 min
    DEGRADED_SOFT_SECONDS: 60, // 1 min（降级瓦片极速自愈）
    DEGRADED_HARD_SECONDS: 120, // 2 min
    MAX_L1_TILES: 48,
};

const SOFT_TTL_MS = AQI_TILE_CACHE_TTL.SOFT_SECONDS * 1000;
const HARD_TTL_MS = AQI_TILE_CACHE_TTL.HARD_SECONDS * 1000;
const DEGRADED_SOFT_TTL_MS = AQI_TILE_CACHE_TTL.DEGRADED_SOFT_SECONDS * 1000;
const DEGRADED_HARD_TTL_MS = AQI_TILE_CACHE_TTL.DEGRADED_HARD_SECONDS * 1000;

function isDegradedTileSource(source) {
    return Boolean(source && source !== "cnemc" && source !== "waqi+qw");
}

function entrySoftTtlMs(entry) {
    return isDegradedTileSource(entry?.source) ? DEGRADED_SOFT_TTL_MS : SOFT_TTL_MS;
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

function tileCacheKey(z, x, y, size) {
    return `https://cache.internal/weatherkit/aqi-tile/v6c/${z}/${x}/${y}?size=${size}&country=CN&colorFormat=agr`;
}

function collectNearbyPins(pins, z, x, y) {
    if (!Array.isArray(pins) || pins.length === 0) return { nearby: [], sig: "" };
    const { west, east, south, north } = tileBounds(z, x, y);
    const padLat = 1.4;
    const padLon = 1.8;
    const nearby = [];
    for (let i = 0; i < pins.length; i++) {
        const p = pins[i];
        if (!p || !Number.isFinite(p.lat) || !Number.isFinite(p.lon) || !Number.isFinite(p.aqi)) continue;
        if (p.lat >= south - padLat && p.lat <= north + padLat && p.lon >= west - padLon && p.lon <= east + padLon) {
            nearby.push(p);
        }
    }
    if (nearby.length === 0) return { nearby, sig: "" };
    const sig = nearby
        .map(p => `${p.lat.toFixed(1)},${p.lon.toFixed(1)}:${Math.round(p.aqi)}`)
        .sort()
        .join("|");
    return { nearby, sig };
}

function buildEtag(z, x, y, png) {
    return `"wk-aqi6-${z}-${x}-${y}-${crc32(png).toString(16)}"`;
}

function hasAuthorizationHeader(reqHeaders) {
    if (!reqHeaders || typeof reqHeaders !== "object") return false;
    for (const [k, v] of Object.entries(reqHeaders)) {
        if (k.toLowerCase() === "authorization" && typeof v === "string" && v.trim().length > 0) return true;
    }
    return false;
}

function buildPngResponse(entry, { nowMs, cacheStatus, ifNoneMatch, method = "GET" }) {
    const isHead = String(method).toUpperCase() === "HEAD";
    const isDegraded = isDegradedTileSource(entry.source);
    const softSec = isDegraded ? AQI_TILE_CACHE_TTL.DEGRADED_SOFT_SECONDS : AQI_TILE_CACHE_TTL.SOFT_SECONDS;
    const ageSec = Math.max(0, Math.floor((nowMs - entry.cachedAt) / 1000));
    const sMaxAge = Math.min(softSec, Math.max(60, softSec - ageSec));
    const clientMaxAge = Math.min(isDegraded ? 180 : 600, sMaxAge);
    if (ifNoneMatch && ifNoneMatch.includes(entry.etag)) {
        return new Response(null, {
            status: 304,
            headers: {
                ETag: entry.etag,
                "Cache-Control": `public, max-age=${clientMaxAge}, s-maxage=${sMaxAge}`,
                "X-AQI-Tile-Cache": `${cacheStatus}-304`,
            },
        });
    }
    const init = {
        status: 200,
        headers: {
            "Content-Type": "image/png",
            "Content-Length": String(entry.png.byteLength),
            "Cache-Control": `public, max-age=${clientMaxAge}, s-maxage=${sMaxAge}`,
            ETag: entry.etag,
            "X-WeatherMap-Min-Value": entry.minAqi.toFixed(2),
            "X-WeatherMap-Max-Value": entry.maxAqi.toFixed(2),
            "X-AQI-Tile-Cache": cacheStatus,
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
    } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
}

/**
 * 跨境/沿海瓦片并发拉取 Apple 原厂 PNG 并解码，用于保留同瓦片内香港、澳门、台湾、日韩及东南亚原厂 AQI 图层。
 * 任何 204/4xx/超时/异常均静默返回 null，绝不阻塞或影响中国大陆主图渲染。
 */
async function fetchAppleOverlayPixels(url, reqHeaders, expectedSize) {
    if (!hasAuthorizationHeader(reqHeaders)) return null;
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
        if (resp.status !== 200) {
            try { resp.body?.cancel?.().catch?.(() => {}); } catch {}
            return null;
        }
        const buf = await resp.arrayBuffer();
        if (!buf || buf.byteLength < 33 || buf.byteLength > 2 * 1024 * 1024) return null;
        return await decodeGrayscale16Png(new Uint8Array(buf), expectedSize);
    } catch {
        return null;
    } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
}

async function readTileFromL2(cache, key, nowMs) {
    if (!cache) return undefined;
    try {
        const cached = await matchCacheWithTimeout(cache, new Request(key, { method: "GET" }));
        if (!cached || cached.status !== 200) return undefined;
        const cachedAt = Number(cached.headers.get("X-Cached-At"));
        const source = cached.headers.get("X-AQI-Grid-Source") || "";
        const hardTtlMs = isDegradedTileSource(source) ? DEGRADED_HARD_TTL_MS : HARD_TTL_MS;
        if (!Number.isFinite(cachedAt) || nowMs >= cachedAt + hardTtlMs) return undefined;
        const buf = await readCachedArrayBufferWithTimeout(cached);
        if (!buf || buf.byteLength < 32) return undefined;
        const png = new Uint8Array(buf);
        const minAqi = Number(cached.headers.get("X-WeatherMap-Min-Value"));
        const maxAqi = Number(cached.headers.get("X-WeatherMap-Max-Value"));
        const etag = cached.headers.get("ETag") || `"wk-aqi4-l2"`;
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
 * Apple 天气 airQuality 瓦片注入主处理器 V4：
 * - 纯境外/公海直接透传 Apple；纯内陆直接极速渲染；跨境/沿海并发拉取 Apple 原厂瓦片无缝合成港澳台与日韩邻国；
 * - 统一从全局 0.125° 多尺度归一化卷积网格双三次采样，数学保证跨瓦片零接缝。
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

    // 非 agr 格式或明确非 CN 区域：零成本直通 Apple 原厂瓦片
    if (params.colorFormat !== "agr" || (params.country && params.country !== "CN")) {
        return passthroughAppleTile(url, reqHeaders, method);
    }

    let waitUntil;
    try {
        const ctx = c.executionCtx;
        if (typeof ctx?.waitUntil === "function") {
            waitUntil = p => ctx.waitUntil(Promise.resolve(p).catch(err => console.warn("aqiTile waitUntil error:", sanitizeErrorMessage(err))));
        }
    } catch {}

    const cacheKey = tileCacheKey(params.z, params.x, params.y, params.size);
    const nowMs = now();
    const activeExtraPoints = Array.isArray(extraPoints) ? extraPoints : getRegisteredAqiSnapshots(nowMs);
    const { nearby: nearbyPins, sig: pinSig } = collectNearbyPins(activeExtraPoints, params.z, params.x, params.y);

    // 1. 先查 L1 内存瓦片缓存（若附近有最新用户卡片 AQI 且与缓存签名不一致，则实时叠加微调以确保地图与卡片数字同步）
    const l1Hit = tileL1Get(cacheKey, nowMs);
    const l1PinMatch = !pinSig || l1Hit?.pinSig === pinSig;
    if (l1Hit && l1PinMatch && nowMs < l1Hit.cachedAt + entrySoftTtlMs(l1Hit)) {
        return buildPngResponse(l1Hit, { nowMs, cacheStatus: "HIT-L1", ifNoneMatch, method });
    }

    // 2. 像素级蒙版判定：若不包含中国大陆陆地像素（不含港澳台/公海），直接透传 Apple 原厂
    const landMask = rasterizeMainlandLandMask(params.z, params.x, params.y, params.size);
    if (landMask.mode === "empty") {
        return passthroughAppleTile(url, reqHeaders, method);
    }

    const credentials = resolveCredentials(undefined, c.env);
    const isBorderTile = landMask.mode === "mask";
    const hasAppleAuth = hasAuthorizationHeader(reqHeaders);

    const generateAndStore = async () => {
        const [gridEntry, applePixels] = await Promise.all([
            getGlobalChinaAqiGrid({
                waqiToken: credentials.waqiToken,
                qweatherHost: credentials.qweatherHost,
                qweatherToken: credentials.qweatherToken,
                waitUntil,
                cache,
                now,
                extraPoints: activeExtraPoints,
            }),
            isBorderTile && hasAppleAuth
                ? fetchAppleOverlayPixels(url, reqHeaders, params.size)
                : Promise.resolve(null),
        ]);
        if (!gridEntry) return null;

        // 即使复用已有全局缓存网格，也实时叠加附近的用户卡片点微调（<0.5ms CPU，零上游子请求）
        const effectiveGridValues = nearbyPins.length > 0
            ? nudgeUserPinSnapshots(gridEntry.values, nearbyPins)
            : gridEntry.values;

        const rendered = await renderAqiTilePng({
            z: params.z,
            x: params.x,
            y: params.y,
            size: params.size,
            gridValues: effectiveGridValues,
            landMask,
            applePixels,
        });
        if (rendered.nonZeroPixels === 0) return null;
        const borderComposite = isBorderTile ? (applePixels ? "apple" : "mainland-only") : "";
        const entry = {
            png: rendered.png,
            minAqi: rendered.minAqi,
            maxAqi: rendered.maxAqi,
            etag: buildEtag(params.z, params.x, params.y, rendered.png),
            source: gridEntry.source,
            stationCount: gridEntry.stationCount || 0,
            borderComposite,
            pinSig,
            cachedAt: now(),
        };
        // 跨境瓦片仅在带 Apple 鉴权（真实客户端）时写共享缓存，防止无鉴权探针把合成好的港澳台/邻国缓存覆写为纯大陆
        const allowCacheWrite = !isBorderTile || hasAppleAuth;
        if (allowCacheWrite) {
            tileL1Set(cacheKey, entry);
            if (cache) {
                const putTask = writeTileToL2(cache, cacheKey, entry);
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
        const inflight = tileInflight.get(cacheKey);
        if (inflight) return inflight;
        const task = generateAndStore();
        tileInflight.set(cacheKey, task);
        task.then(
            () => { if (tileInflight.get(cacheKey) === task) tileInflight.delete(cacheKey); },
            () => { if (tileInflight.get(cacheKey) === task) tileInflight.delete(cacheKey); },
        );
        return task;
    };

    // L1 过期但未超硬 TTL：SWR 立即返回旧瓦片并后台刷新
    if (l1Hit && l1PinMatch && typeof waitUntil === "function") {
        waitUntil(generateWithSingleflight().catch(() => {}));
        return buildPngResponse(l1Hit, { nowMs, cacheStatus: "STALE-L1", ifNoneMatch, method });
    }

    // 3. L2 Edge Cache 命中（若附近无新用户卡片点，直接返回 L2）
    if (!pinSig) {
        const l2Hit = await readTileFromL2(cache, cacheKey, nowMs);
        if (l2Hit) {
            tileL1Set(cacheKey, l2Hit);
            if (nowMs < l2Hit.cachedAt + entrySoftTtlMs(l2Hit)) {
                return buildPngResponse(l2Hit, { nowMs, cacheStatus: "HIT-L2", ifNoneMatch, method });
            }
            if (typeof waitUntil === "function") {
                waitUntil(generateWithSingleflight().catch(() => {}));
                return buildPngResponse(l2Hit, { nowMs, cacheStatus: "STALE-L2", ifNoneMatch, method });
            }
        }
    }

    // 4. 缓存未命中：实时生成；若全部上游不可用则优雅降级透传 Apple 原厂瓦片
    try {
        const fresh = await generateWithSingleflight();
        if (fresh) {
            return buildPngResponse(fresh, { nowMs: now(), cacheStatus: "MISS", ifNoneMatch, method });
        }
    } catch (error) {
        console.warn("aqiTile render error, falling back to Apple:", sanitizeErrorMessage(error));
    }

    return passthroughAppleTile(url, reqHeaders, method);
}
