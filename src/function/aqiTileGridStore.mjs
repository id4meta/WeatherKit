import { matchCacheWithTimeout, putCacheWithTimeout, readCachedArrayBufferWithTimeout } from "./runtimeGuards.mjs";

// V8 轻量网格存储与零拷贝双三次采样器（独立于 78KB 网格构建器与 145KB 地形 DEM）：
// - 99.9% 的瓦片缓存命中（L1/L2/304）与瓦片渲染 MISS 均无需加载 aqiTileGrid.mjs 或 chinaElevationDem.mjs；
// - L2 二进制 Uint16Array 零拷贝视图直接供 Catmull-Rom 采样，零 241,016 单元转换循环与零 964KB 重复分配；
// - 冷 isolate 命中 304 / HIT-L2 时仅读 L2 响应头获取 gridEpoch，彻底消除 482KB 网格体读取。
export const AQI_GRID_SPEC = {
    LAT_MIN: 17.5,
    LAT_MAX: 55.0,
    LON_MIN: 72.5,
    LON_MAX: 136.5,
    STEP: 0.1,
    ROWS: 376, // (55.0 - 17.5) / 0.1 + 1
    COLS: 641, // (136.5 - 72.5) / 0.1 + 1
};

export const AQI_GRID_LIMITS = {
    SOFT_TTL_MS: 1800 * 1000, // 30 min（CNEMC 与 WAQI+和风均为正式高质量源，避免香港节点每 3 分钟反复过期）
    HARD_TTL_MS: 3600 * 1000, // 60 min
    DEGRADED_SOFT_TTL_MS: 180 * 1000, // 3 min（仅限 CAMS/单源紧急降级快速自愈）
    DEGRADED_HARD_TTL_MS: 300 * 1000, // 5 min
    CNEMC_TIMEOUT_MS: 2200, // 前台快返上限（确保冷启动 + WAQI 兜底总耗时 < 4s，杜绝 iOS 客户端取消）
    CNEMC_HEADSTART_MS: 500, // CNEMC 前台 500ms 抢跑窗口，超时未返即并行起跑 WAQI + 和风（省 ~1.7s）
    CNEMC_BG_TIMEOUT_MS: 6000, // 后台单次探针上限（稳落 waitUntil 预算内，超时可靠写入 2h 节点熔断）
    CNEMC_COLO_BREAKER_TTL_MS: 2 * 3600 * 1000, // 2h 按 Cloudflare 边缘节点独立熔断不可达的 :18007 端口（如 HKG）
    CNEMC_PROBE_COOLDOWN_MS: 90 * 1000, // 90s 单飞行探针冷却，防止多瓦片并发惊群探测 CNEMC
    GRID_BUILD_LOCK_TTL_MS: 6 * 1000, // 6s L2 冷网格构建锁，防止并发冷瓦片惊群打爆 WAQI 429
    L2_UPGRADE_CHECK_INTERVAL_MS: 30 * 1000, // 至少间隔 30s 才复查 L2 升格，避免热 L1 下每张瓦片重复解码 482KB 网格
    WAQI_TIMEOUT_MS: 5000,
    WAQI_CONCURRENCY: 3, // 限 3 路并发池拉取 8 区块，避免瞬间突发并发触发 api.waqi.info HTTP 429
    WAQI_RATE_LIMIT_BACKOFF_MS: 45 * 1000, // 429 临时限流仅短退避 45s（区别于 401/403 密钥无效的 5 分钟熔断）
    OPEN_METEO_BATCH_SIZE: 180,
    OPEN_METEO_TIMEOUT_MS: 4500,
    QWEATHER_TIMEOUT_MS: 2500,
    QWEATHER_CONCURRENCY: 18, // 18 校准站同域名 HTTP/2 并行 1 轮 RTT 完成（替代 6 并发 3 轮串行）
    BREAKER_TTL_MS: 5 * 60 * 1000,
    HOURLY_QW_SOFT_LIMIT: 180,
    ASSIMILATION_SIGMA_KM: 190,
    PIN_NUDGE_SIGMA_KM: 42,
    STATION_MAX_AGE_MS: 6 * 3600 * 1000,
};

export const GLOBAL_GRID_CACHE_KEY = "https://cache.internal/weatherkit/aqi-grid/v7/cn-0p1-3";
export const GLOBAL_GRID_BUILD_LOCK_KEY = "https://cache.internal/weatherkit/aqi-grid-lock/v1";

export function isPrimaryQualitySource(source) {
    return source === "cnemc" || source === "waqi+qw";
}

let gridL1 = null;
let gridMetaL1 = null;
let lastL2UpgradeCheckAt = 0;

export function getGridL1() {
    return gridL1;
}

export function setGridL1(entry) {
    gridL1 = entry;
    if (entry) {
        gridMetaL1 = {
            cachedAt: entry.cachedAt,
            source: entry.source,
            stationCount: entry.stationCount || 0,
            checkedAt: entry.cachedAt,
        };
    }
}

export function getGridMetaL1() {
    return gridMetaL1;
}

export function setGridMetaL1(meta) {
    gridMetaL1 = meta;
}

export function getLastL2UpgradeCheckAt() {
    return lastL2UpgradeCheckAt;
}

export function setLastL2UpgradeCheckAt(ts) {
    lastL2UpgradeCheckAt = ts;
}

export function clearGridStoreCaches() {
    gridL1 = null;
    gridMetaL1 = null;
    lastL2UpgradeCheckAt = 0;
}

const INV_STEP = 1 / AQI_GRID_SPEC.STEP;
const MAX_R = AQI_GRID_SPEC.ROWS - 1.0001;
const MAX_C = AQI_GRID_SPEC.COLS - 1.0001;
const GRID_ROWS = AQI_GRID_SPEC.ROWS;
const GRID_COLS = AQI_GRID_SPEC.COLS;
const GRID_LAT_MIN = AQI_GRID_SPEC.LAT_MIN;
const GRID_LON_MIN = AQI_GRID_SPEC.LON_MIN;

/**
 * 在全局 0.1°（376×641）中国大陆 AQI 规则网格上执行零闭包分配 C1 连续 Catmull-Rom 双三次插值。
 * 同时支持 Float32Array（单位：AQI 0..500）与 L2 零拷贝 Uint16Array（单位：0.1 AQI 0..5000）。
 * @param {Float32Array | Uint16Array} values
 * @param {number} lat
 * @param {number} lon
 * @returns {number}
 */
export function sampleGlobalAqiBicubic(values, lat, lon) {
    let fr = (lat - GRID_LAT_MIN) * INV_STEP;
    if (fr < 0) fr = 0;
    else if (fr > MAX_R) fr = MAX_R;
    let fc = (lon - GRID_LON_MIN) * INV_STEP;
    if (fc < 0) fc = 0;
    else if (fc > MAX_C) fc = MAX_C;

    const r1 = fr | 0;
    const c1 = fc | 0;
    const tr = fr - r1;
    const tc = fc - c1;

    const tc2 = tc * tc;
    const tc3 = tc2 * tc;
    const w0 = -0.5 * tc + tc2 - 0.5 * tc3;
    const w1 = 1 - 2.5 * tc2 + 1.5 * tc3;
    const w2 = 0.5 * tc + 2 * tc2 - 1.5 * tc3;
    const w3 = -0.5 * tc2 + 0.5 * tc3;

    const c0 = c1 > 0 ? c1 - 1 : 0;
    const c2 = c1 + 1 < GRID_COLS ? c1 + 1 : GRID_COLS - 1;
    const c3 = c1 + 2 < GRID_COLS ? c1 + 2 : GRID_COLS - 1;

    const r0 = (r1 > 0 ? r1 - 1 : 0) * GRID_COLS;
    const r1o = r1 * GRID_COLS;
    const r2 = (r1 + 1 < GRID_ROWS ? r1 + 1 : GRID_ROWS - 1) * GRID_COLS;
    const r3 = (r1 + 2 < GRID_ROWS ? r1 + 2 : GRID_ROWS - 1) * GRID_COLS;

    const q0 = values[r0 + c0] * w0 + values[r0 + c1] * w1 + values[r0 + c2] * w2 + values[r0 + c3] * w3;
    const q1 = values[r1o + c0] * w0 + values[r1o + c1] * w1 + values[r1o + c2] * w2 + values[r1o + c3] * w3;
    const q2 = values[r2 + c0] * w0 + values[r2 + c1] * w1 + values[r2 + c2] * w2 + values[r2 + c3] * w3;
    const q3 = values[r3 + c0] * w0 + values[r3 + c1] * w1 + values[r3 + c2] * w2 + values[r3 + c3] * w3;

    const tr2 = tr * tr;
    const tr3 = tr2 * tr;
    let val = 0.5 * (2 * q1 + (-q0 + q2) * tr + (2 * q0 - 5 * q1 + 4 * q2 - q3) * tr2 + (-q0 + 3 * q1 - 3 * q2 + q3) * tr3);
    if (values instanceof Uint16Array) val *= 0.1;
    if (!Number.isFinite(val)) return 45;
    return val <= 0 ? 0 : val >= 500 ? 500 : val;
}

export function encodeFineGridBinary(values) {
    if (values instanceof Uint16Array) {
        return new Uint8Array(values.buffer, values.byteOffset, values.byteLength);
    }
    const packed = new Uint16Array(values.length);
    for (let i = 0; i < values.length; i++) {
        const v = Math.round(values[i] * 10);
        packed[i] = v < 0 ? 0 : v > 5000 ? 5000 : v;
    }
    return new Uint8Array(packed.buffer);
}

export function decodeFineGridBinaryZeroCopy(buf) {
    const expectedLen = GRID_ROWS * GRID_COLS;
    if (!buf || buf.byteLength !== expectedLen * 2) return null;
    return new Uint16Array(buf);
}

/**
 * 仅读取 L2 网格响应头解析纪元（cachedAt / source / stationCount），立即取消 482KB 响应体读取。
 * 使冷 isolate 的 304 / HIT-L2 瓦片请求达到 < 1 ms CPU、零 482KB 网格体传输与零解码开销。
 */
export async function peekGlobalGridMetaFromL2(cache, nowMs) {
    if (!cache) return null;
    try {
        const cached = await matchCacheWithTimeout(cache, new Request(GLOBAL_GRID_CACHE_KEY, { method: "GET" }));
        if (!cached) return null;
        try {
            cached.body?.cancel?.().catch?.(() => {});
        } catch {}
        if (cached.status !== 200) return null;
        const cachedAt = Number(cached.headers?.get?.("X-Cached-At"));
        const source = cached.headers?.get?.("X-Grid-Source") || "waqi";
        const hardTtlMs = isPrimaryQualitySource(source) ? AQI_GRID_LIMITS.HARD_TTL_MS : AQI_GRID_LIMITS.DEGRADED_HARD_TTL_MS;
        if (!Number.isFinite(cachedAt) || nowMs >= cachedAt + hardTtlMs) return null;
        return {
            cachedAt,
            source,
            stationCount: Number(cached.headers?.get?.("X-Station-Count")) || 0,
        };
    } catch {
        return null;
    }
}

export async function readGlobalGridFromL2(cache, nowMs) {
    if (!cache) return null;
    try {
        const cached = await matchCacheWithTimeout(cache, new Request(GLOBAL_GRID_CACHE_KEY, { method: "GET" }));
        if (!cached || cached.status !== 200) {
            try { cached?.body?.cancel?.().catch?.(() => {}); } catch {}
            return null;
        }
        const cachedAt = Number(cached.headers?.get?.("X-Cached-At"));
        const source = cached.headers?.get?.("X-Grid-Source") || "waqi";
        const hardTtlMs = isPrimaryQualitySource(source) ? AQI_GRID_LIMITS.HARD_TTL_MS : AQI_GRID_LIMITS.DEGRADED_HARD_TTL_MS;
        if (!Number.isFinite(cachedAt) || nowMs >= cachedAt + hardTtlMs) {
            try { cached.body?.cancel?.().catch?.(() => {}); } catch {}
            return null;
        }
        const buf = await readCachedArrayBufferWithTimeout(cached);
        const values = decodeFineGridBinaryZeroCopy(buf);
        if (!values) return null;
        return {
            values,
            cachedAt,
            source,
            stationCount: Number(cached.headers?.get?.("X-Station-Count")) || 0,
        };
    } catch {
        return null;
    }
}

export async function writeGlobalGridToL2(cache, entry, waitUntil) {
    if (!cache) return;
    const bytes = encodeFineGridBinary(entry.values);
    const ttlSec = isPrimaryQualitySource(entry.source)
        ? AQI_GRID_LIMITS.HARD_TTL_MS / 1000
        : AQI_GRID_LIMITS.DEGRADED_HARD_TTL_MS / 1000;
    const task = putCacheWithTimeout(
        cache,
        new Request(GLOBAL_GRID_CACHE_KEY, { method: "GET" }),
        new Response(bytes, {
            status: 200,
            headers: {
                "Content-Type": "application/octet-stream",
                "Cache-Control": `public, max-age=${ttlSec}`,
                "X-Cached-At": String(entry.cachedAt),
                "X-Grid-Source": entry.source,
                "X-Station-Count": String(entry.stationCount || 0),
            },
        }),
    );
    if (typeof waitUntil === "function") {
        try { waitUntil(task); } catch { await task; }
    } else {
        await task;
    }
}
