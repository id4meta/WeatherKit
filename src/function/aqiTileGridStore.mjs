import { isWorkersRuntime, matchCacheWithTimeout, putCacheWithTimeout, readCachedArrayBufferWithTimeout } from "./runtimeGuards.mjs";

// V8/V11 轻量网格存储、预构建二进制零拷贝解码器与双三次采样器（独立于 78KB 网格构建器与 145KB 地形 DEM）：
// - 99.9% 的瓦片缓存命中（L1/L2/304）、预构建网格拉取与瓦片渲染 MISS 均无需加载 aqiTileGrid.mjs 或 chinaElevationDem.mjs；
// - L2 与预构建二进制 Uint16Array 零拷贝视图直接供 Catmull-Rom 采样，零 241,016 单元转换循环与零 964KB 重复分配；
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

export const AQI_GRID_SPEC_0P05 = {
    LAT_MIN: 17.5,
    LAT_MAX: 55.0,
    LON_MIN: 72.5,
    LON_MAX: 136.5,
    STEP: 0.05,
    ROWS: 751, // (55.0 - 17.5) / 0.05 + 1
    COLS: 1281, // (136.5 - 72.5) / 0.05 + 1
};

const SUPPORTED_GRID_SPECS = [AQI_GRID_SPEC, AQI_GRID_SPEC_0P05];

export function resolveGridSpecByLength(length) {
    if (length === AQI_GRID_SPEC_0P05.ROWS * AQI_GRID_SPEC_0P05.COLS) return AQI_GRID_SPEC_0P05;
    if (length === AQI_GRID_SPEC.ROWS * AQI_GRID_SPEC.COLS) return AQI_GRID_SPEC;
    return null;
}

function resolveGridSpecByHeader(rows, cols, stepX1000) {
    for (const spec of SUPPORTED_GRID_SPECS) {
        if (rows === spec.ROWS && cols === spec.COLS && stepX1000 === Math.round(spec.STEP * 1000)) {
            return spec;
        }
    }
    return null;
}

export const DEFAULT_PREBUILT_GRID_URL = "https://raw.githubusercontent.com/id4meta/WeatherKit/aqi-grid-data/china-aqi-grid.bin";
export const PREBUILT_GRID_HEADER_BYTES = 32;
const PREBUILT_GRID_MAGIC = [0x57, 0x4b, 0x41, 0x51]; // "WKAQ"
const PREBUILT_GRID_VERSION = 1;
const PREBUILT_QUANT_SCALE = 10;
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

const PREBUILT_SOURCE_TO_CODE = {
    cnemc: 1,
    "waqi+qw": 2,
    waqi: 3,
    "cams+qw": 4,
    cams: 5,
    qw: 6,
    "cnemc+cams": 7,
};
const PREBUILT_CODE_TO_SOURCE = {
    1: "cnemc",
    2: "waqi+qw",
    3: "waqi",
    4: "cams+qw",
    5: "cams",
    6: "qw",
    7: "cnemc+cams",
};

export const AQI_GRID_LIMITS = {
    SOFT_TTL_MS: 1800 * 1000, // 30 min（CNEMC 与 WAQI+和风均为正式高质量源，避免香港节点每 3 分钟反复过期）
    HARD_TTL_MS: 3600 * 1000, // 60 min
    DEGRADED_SOFT_TTL_MS: 180 * 1000, // 3 min（仅限 CAMS/单源紧急降级快速自愈）
    DEGRADED_HARD_TTL_MS: 300 * 1000, // 5 min
    PREBUILT_TIMEOUT_MS: 5000, // GitHub Raw 预构建网格单次拉取超时（1.92 MB 非压缩二进制，留足跨区传输余量）
    PREBUILT_MAX_AGE_MS: 3 * 3600 * 1000, // 预构建网格超过 3h 视为陈旧，自动回退实时构建
    PREBUILT_STALE_RECHECK_MS: 5 * 60 * 1000, // 预构建网格处于 30..180min 窗口时，每 5min 复查一次远端更新
    PREBUILT_SWR_COOLDOWN_MS: 60 * 1000, // 预构建 SWR 后台刷新 60s 单飞行冷却
    CNEMC_TIMEOUT_MS: 2200, // 前台快返上限（确保冷启动 + WAQI 兜底总耗时 < 4s，杜绝 iOS 客户端取消）
    CNEMC_HEADSTART_MS: 500, // CNEMC 前台 500ms 抢跑窗口，超时未返即并行起跑 WAQI + 和风（省 ~1.7s）
    CNEMC_BG_TIMEOUT_MS: 6000, // 后台单次探针上限（稳落 waitUntil 预算内，超时可靠写入 2h 节点熔断）
    CNEMC_COLO_BREAKER_TTL_MS: 2 * 3600 * 1000, // 2h 按 Cloudflare 边缘节点独立熔断不可达的 :18007 端口（如 HKG）
    CNEMC_PROBE_COOLDOWN_MS: 90 * 1000, // 90s 单飞行探针冷却，防止多瓦片并发惊群探测 CNEMC
    GRID_BUILD_LOCK_TTL_MS: 6 * 1000, // 6s L2 冷网格构建锁，防止并发冷瓦片惊群打爆 WAQI 429
    L2_UPGRADE_CHECK_INTERVAL_MS: 30 * 1000, // 至少间隔 30s 才复查 L2 升格，避免热 L1 下每张瓦片重复解码网格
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

export const GLOBAL_GRID_CACHE_KEY = "https://cache.internal/weatherkit/aqi-grid/v7/cn-v13-0p05";
export const GLOBAL_GRID_BUILD_LOCK_KEY = "https://cache.internal/weatherkit/aqi-grid-lock/v1";

export function isPrimaryQualitySource(source) {
    return (
        source === "cnemc" ||
        source === "cnemc+cams" ||
        source === "waqi+qw" ||
        source === "prebuilt:cnemc" ||
        source === "prebuilt:cnemc+cams" ||
        source === "prebuilt:waqi+qw"
    );
}

let gridL1 = null;
let gridMetaL1 = null;
let lastL2UpgradeCheckAt = 0;
let lastPrebuiltSwrAt = 0;

export function getGridL1() {
    return gridL1;
}

export function setGridL1(entry) {
    gridL1 = entry;
    if (entry) {
        gridMetaL1 = {
            generatedAt: Number.isFinite(entry.generatedAt) && entry.generatedAt > 0 ? entry.generatedAt : entry.cachedAt,
            cachedAt: entry.cachedAt,
            source: entry.source,
            stationCount: entry.stationCount || 0,
            checkedAt: entry.cachedAt,
            etag: typeof entry.etag === "string" ? entry.etag : "",
            prebuiltUrl: typeof entry.prebuiltUrl === "string" ? entry.prebuiltUrl : "",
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

export function claimPrebuiltSwrCooldown(nowMs = Date.now()) {
    if (nowMs - lastPrebuiltSwrAt < AQI_GRID_LIMITS.PREBUILT_SWR_COOLDOWN_MS) return false;
    lastPrebuiltSwrAt = nowMs;
    return true;
}

export function clearGridStoreCaches() {
    gridL1 = null;
    gridMetaL1 = null;
    lastL2UpgradeCheckAt = 0;
    lastPrebuiltSwrAt = 0;
}

const EXPECTED_LAT_MIN_X10 = Math.round(AQI_GRID_SPEC.LAT_MIN * 10);
const EXPECTED_LON_MIN_X10 = Math.round(AQI_GRID_SPEC.LON_MIN * 10);

/**
 * 在全局中国大陆 AQI 规则网格（自动适配 0.1° 376×641 与 0.05° 751×1281）上执行零闭包分配 C1 连续 Catmull-Rom 双三次插值。
 * 同时支持 Float32Array（单位：AQI 0..500）与 L2/预构建零拷贝 Uint16Array（单位：0.1 AQI 0..5000）。
 * @param {Float32Array | Uint16Array} values
 * @param {number} lat
 * @param {number} lon
 * @returns {number}
 */
export function sampleGlobalAqiBicubic(values, lat, lon) {
    const spec = resolveGridSpecByLength(values?.length) ?? AQI_GRID_SPEC;
    const rows = spec.ROWS;
    const cols = spec.COLS;
    const invStep = 1 / spec.STEP;
    const maxR = rows - 1.0001;
    const maxC = cols - 1.0001;

    let fr = (lat - spec.LAT_MIN) * invStep;
    if (fr < 0) fr = 0;
    else if (fr > maxR) fr = maxR;
    let fc = (lon - spec.LON_MIN) * invStep;
    if (fc < 0) fc = 0;
    else if (fc > maxC) fc = maxC;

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
    const c2 = c1 + 1 < cols ? c1 + 1 : cols - 1;
    const c3 = c1 + 2 < cols ? c1 + 2 : cols - 1;

    const r0 = (r1 > 0 ? r1 - 1 : 0) * cols;
    const r1o = r1 * cols;
    const r2 = (r1 + 1 < rows ? r1 + 1 : rows - 1) * cols;
    const r3 = (r1 + 2 < rows ? r1 + 2 : rows - 1) * cols;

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
    if (!buf) return null;
    if ((buf.byteLength & 1) !== 0) return null;
    const spec = resolveGridSpecByLength(buf.byteLength >>> 1);
    if (!spec) return null;
    return new Uint16Array(buf);
}

/**
 * 将中国大陆 AQI 网格（支持 0.1° 376×641 = 482 KB 与 0.05° 751×1281 = 1.92 MB）编码为紧凑 WKAQ v1 二进制格式。
 * 32 字节对齐头保证小端运行时零拷贝 `new Uint16Array(buf, 32, cells)` 解码仅需 < 0.05 ms CPU。
 * @param {{ values: Float32Array | Uint16Array, generatedAt?: number, cachedAt?: number, source?: string, stationCount?: number }} entry
 * @returns {Uint8Array}
 */
export function encodePrebuiltAqiGrid(entry) {
    const values = entry?.values;
    const spec = resolveGridSpecByLength(values?.length);
    if (!values || !spec) {
        throw new RangeError(`Unsupported grid cell count: ${values?.length ?? 0}`);
    }
    const cellCount = spec.ROWS * spec.COLS;
    const generatedAt = Number(entry?.generatedAt ?? entry?.cachedAt ?? Date.now());
    if (!Number.isFinite(generatedAt) || generatedAt <= 0) {
        throw new RangeError("Invalid generatedAt timestamp");
    }
    const rawSource = String(entry?.source || "cnemc").replace(/^prebuilt:/, "");
    const sourceCode = PREBUILT_SOURCE_TO_CODE[rawSource] ?? 0;
    const stationCount = Math.min(65535, Math.max(0, Math.round(Number(entry?.stationCount) || 0)));

    const out = new Uint8Array(PREBUILT_GRID_HEADER_BYTES + cellCount * 2);
    const dv = new DataView(out.buffer);
    out[0] = PREBUILT_GRID_MAGIC[0];
    out[1] = PREBUILT_GRID_MAGIC[1];
    out[2] = PREBUILT_GRID_MAGIC[2];
    out[3] = PREBUILT_GRID_MAGIC[3];
    dv.setUint16(4, PREBUILT_GRID_VERSION, true);
    dv.setUint16(6, 0, true); // flags
    dv.setFloat64(8, generatedAt, true);
    dv.setUint16(16, spec.ROWS, true);
    dv.setUint16(18, spec.COLS, true);
    dv.setUint16(20, stationCount, true);
    out[22] = sourceCode;
    out[23] = PREBUILT_QUANT_SCALE;
    dv.setInt16(24, EXPECTED_LAT_MIN_X10, true);
    dv.setInt16(26, EXPECTED_LON_MIN_X10, true);
    dv.setUint16(28, Math.round(spec.STEP * 1000), true);
    dv.setUint16(30, 0, true); // reserved

    if (IS_LITTLE_ENDIAN) {
        const dst = new Uint16Array(out.buffer, PREBUILT_GRID_HEADER_BYTES, cellCount);
        if (values instanceof Uint16Array) {
            dst.set(values);
        } else {
            for (let i = 0; i < cellCount; i++) {
                const v = Math.round(values[i] * PREBUILT_QUANT_SCALE);
                dst[i] = v < 0 ? 0 : v > 5000 ? 5000 : v;
            }
        }
    } else {
        for (let i = 0; i < cellCount; i++) {
            const rawVal = values instanceof Uint16Array ? values[i] : Math.round(values[i] * PREBUILT_QUANT_SCALE);
            dv.setUint16(PREBUILT_GRID_HEADER_BYTES + i * 2, rawVal < 0 ? 0 : rawVal > 5000 ? 5000 : rawVal, true);
        }
    }
    return out;
}

/**
 * 零拷贝解码 WKAQ v1 预构建二进制 AQI 网格（同时兼容 0.1° 与 0.05° 超清网，< 0.05 ms CPU，畸形/版本不符安全返回 null）。
 * @param {ArrayBuffer | ArrayBufferView} input
 * @returns {{ values: Uint16Array, generatedAt: number, cachedAt: number, source: string, rawSource: string, stationCount: number, rows: number, cols: number, step: number } | null}
 */
export function decodePrebuiltAqiGrid(input) {
    let buffer;
    let byteOffset = 0;
    let byteLength = 0;
    if (input instanceof ArrayBuffer) {
        buffer = input;
        byteLength = input.byteLength;
    } else if (ArrayBuffer.isView(input)) {
        buffer = input.buffer;
        byteOffset = input.byteOffset;
        byteLength = input.byteLength;
    } else {
        return null;
    }
    if (byteLength < PREBUILT_GRID_HEADER_BYTES + 2) return null;

    const bytes = new Uint8Array(buffer, byteOffset, PREBUILT_GRID_HEADER_BYTES);
    if (
        bytes[0] !== PREBUILT_GRID_MAGIC[0] ||
        bytes[1] !== PREBUILT_GRID_MAGIC[1] ||
        bytes[2] !== PREBUILT_GRID_MAGIC[2] ||
        bytes[3] !== PREBUILT_GRID_MAGIC[3]
    ) {
        return null;
    }
    const dv = new DataView(buffer, byteOffset, byteLength);
    if (dv.getUint16(4, true) !== PREBUILT_GRID_VERSION) return null;
    if (dv.getUint16(6, true) !== 0) return null;
    const generatedAt = dv.getFloat64(8, true);
    if (!Number.isFinite(generatedAt) || generatedAt <= 0) return null;
    const rows = dv.getUint16(16, true);
    const cols = dv.getUint16(18, true);
    const stationCount = dv.getUint16(20, true);
    const sourceCode = bytes[22];
    if (bytes[23] !== PREBUILT_QUANT_SCALE) return null;
    if (dv.getInt16(24, true) !== EXPECTED_LAT_MIN_X10 || dv.getInt16(26, true) !== EXPECTED_LON_MIN_X10) {
        return null;
    }
    const stepX1000 = dv.getUint16(28, true);
    const spec = resolveGridSpecByHeader(rows, cols, stepX1000);
    if (!spec) return null;
    const cellCount = spec.ROWS * spec.COLS;
    if (byteLength !== PREBUILT_GRID_HEADER_BYTES + cellCount * 2) return null;

    let values;
    const payloadOffset = byteOffset + PREBUILT_GRID_HEADER_BYTES;
    if (IS_LITTLE_ENDIAN && (payloadOffset & 1) === 0) {
        values = new Uint16Array(buffer, payloadOffset, cellCount);
    } else {
        values = new Uint16Array(cellCount);
        for (let i = 0; i < cellCount; i++) {
            values[i] = dv.getUint16(PREBUILT_GRID_HEADER_BYTES + i * 2, true);
        }
    }

    const rawSource = PREBUILT_CODE_TO_SOURCE[sourceCode] || "unknown";
    return {
        values,
        generatedAt,
        cachedAt: generatedAt,
        source: `prebuilt:${rawSource}`,
        rawSource,
        stationCount,
        rows: spec.ROWS,
        cols: spec.COLS,
        step: spec.STEP,
    };
}

/**
 * 解析预构建远程 AQI 网格 URL：
 * - 显式配置 env.AQI_PREBUILT_GRID_URL 时优先使用（设为空串 / "off" / "false" 显式关闭）；
 * - Workers 生产运行时未配置时默认指向 GitHub orphan 分支 `aqi-grid-data` 预构建产物；
 * - 非 Workers 本地单测默认返回空串，避免干扰 mock CNEMC/WAQI/QWeather 夹具。
 * @param {Record<string, any>} [env]
 * @returns {string}
 */
export function resolvePrebuiltGridUrl(env) {
    const raw = env?.AQI_PREBUILT_GRID_URL ?? globalThis.process?.env?.AQI_PREBUILT_GRID_URL;
    if (typeof raw === "string") {
        const trimmed = raw.trim();
        if (!trimmed || /^(?:off|false|none|0)$/i.test(trimmed)) return "";
        return /^https:\/\//i.test(trimmed) ? trimmed : "";
    }
    return isWorkersRuntime() ? DEFAULT_PREBUILT_GRID_URL : "";
}

/**
 * 单次子请求拉取 GitHub Actions 预构建 AQI 网格并写入 L1 + L2（零 DEM/IDW 计算，< 0.3 ms CPU）。
 * 远端 404/非 200/超时/损坏/超过 3h 陈旧时安全返回 null，调用方无缝回退实时构建。
 * @param {{ url: string, cache?: Cache, waitUntil?: (p: Promise<any>) => void, now?: () => number, timeoutMs?: number }} opts
 */
export async function fetchPrebuiltChinaAqiGrid({
    url,
    cache,
    waitUntil,
    now = Date.now,
    timeoutMs = AQI_GRID_LIMITS.PREBUILT_TIMEOUT_MS,
} = {}) {
    if (typeof url !== "string" || !/^https:\/\//i.test(url)) return null;
    const nowMs0 = now();
    // 条件请求资格：同 URL、带 ETag、generatedAt 未超 3h 的现有网格（L1 优先，冷 isolate 查 L2 元信息）。
    let existingEtag = "";
    const l1 = gridL1;
    if (
        l1 && typeof l1.etag === "string" && l1.etag && l1.prebuiltUrl === url &&
        Number.isFinite(l1.generatedAt) && nowMs0 - l1.generatedAt <= AQI_GRID_LIMITS.PREBUILT_MAX_AGE_MS
    ) {
        existingEtag = l1.etag;
    } else if (cache && !l1) {
        const meta = await peekGlobalGridMetaFromL2(cache, nowMs0);
        if (
            meta && meta.etag && meta.prebuiltUrl === url &&
            Number.isFinite(meta.generatedAt) && nowMs0 - meta.generatedAt <= AQI_GRID_LIMITS.PREBUILT_MAX_AGE_MS
        ) {
            existingEtag = meta.etag;
        }
    }
    const attempt = async (etag) => {
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        const timeoutId = controller ? setTimeout(() => { try { controller.abort(); } catch {} }, timeoutMs) : undefined;
        try {
            const headers = { Accept: "application/octet-stream" };
            if (etag) headers["If-None-Match"] = etag;
            const init = { method: "GET", headers };
            if (controller) init.signal = controller.signal;
            const response = await globalThis.fetch(url, init);
            const nowMs = now();
            if (response && response.status === 304 && etag) {
                const responseEtag = response.headers?.get?.("ETag") || "";
                try { response.body?.cancel?.().catch?.(() => {}); } catch {}
                let existing = gridL1 && gridL1.prebuiltUrl === url ? gridL1 : null;
                if (!existing && cache) existing = await readGlobalGridFromL2(cache, nowMs);
                if (!existing) return attempt("");
                if (!Number.isFinite(existing.generatedAt) || nowMs - existing.generatedAt > AQI_GRID_LIMITS.PREBUILT_MAX_AGE_MS) {
                    return null;
                }
                const ageMs = nowMs - existing.generatedAt;
                const softMs = isPrimaryQualitySource(existing.source)
                    ? AQI_GRID_LIMITS.SOFT_TTL_MS
                    : AQI_GRID_LIMITS.DEGRADED_SOFT_TTL_MS;
                let cachedAt = existing.generatedAt;
                if (ageMs >= softMs) {
                    const recheckMs = Math.min(softMs, AQI_GRID_LIMITS.PREBUILT_STALE_RECHECK_MS);
                    const bucket = Math.floor(nowMs / recheckMs) * recheckMs;
                    cachedAt = bucket - softMs + recheckMs;
                }
                const entry = {
                    values: existing.values,
                    cachedAt,
                    generatedAt: existing.generatedAt,
                    source: existing.source,
                    stationCount: existing.stationCount || 0,
                    etag: responseEtag || etag,
                    prebuiltUrl: url,
                };
                setGridL1(entry);
                await writeGlobalGridToL2(cache, entry, waitUntil);
                return entry;
            }
            if (!response || response.status !== 200) {
                try { response?.body?.cancel?.().catch?.(() => {}); } catch {}
                return null;
            }
            const buf = await response.arrayBuffer();
            const decoded = decodePrebuiltAqiGrid(buf);
            if (!decoded) return null;
            const ageMs = nowMs - decoded.generatedAt;
            if (ageMs > AQI_GRID_LIMITS.PREBUILT_MAX_AGE_MS || decoded.generatedAt > nowMs + 10 * 60 * 1000) {
                return null;
            }
            const softMs = isPrimaryQualitySource(decoded.source)
                ? AQI_GRID_LIMITS.SOFT_TTL_MS
                : AQI_GRID_LIMITS.DEGRADED_SOFT_TTL_MS;
            let cachedAt = decoded.generatedAt;
            if (ageMs >= softMs) {
                // GitHub Actions cron 抖动导致产物在 30..180min 窗口时，按 5min 桶对齐纪元，
                // 既保证跨 isolate 拼缝一致，又避免每次瓦片请求反复回源 GitHub Raw。
                const recheckMs = Math.min(softMs, AQI_GRID_LIMITS.PREBUILT_STALE_RECHECK_MS);
                const bucket = Math.floor(nowMs / recheckMs) * recheckMs;
                cachedAt = bucket - softMs + recheckMs;
            }
            const entry = {
                values: decoded.values,
                cachedAt,
                generatedAt: decoded.generatedAt,
                source: decoded.source,
                stationCount: decoded.stationCount,
                etag: response.headers?.get?.("ETag") || "",
                prebuiltUrl: url,
            };
            setGridL1(entry);
            await writeGlobalGridToL2(cache, entry, waitUntil);
            return entry;
        } catch {
            return null;
        } finally {
            if (timeoutId !== undefined) clearTimeout(timeoutId);
        }
    };
    return attempt(existingEtag);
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
        const rawGenAt = Number(cached.headers?.get?.("X-Grid-Generated-At"));
        const generatedAt = Number.isFinite(rawGenAt) && rawGenAt > 0 ? rawGenAt : cachedAt;
        const source = cached.headers?.get?.("X-Grid-Source") || "waqi";
        const hardTtlMs = isPrimaryQualitySource(source) ? AQI_GRID_LIMITS.HARD_TTL_MS : AQI_GRID_LIMITS.DEGRADED_HARD_TTL_MS;
        if (!Number.isFinite(cachedAt) || nowMs >= cachedAt + hardTtlMs) return null;
        return {
            cachedAt,
            generatedAt,
            source,
            stationCount: Number(cached.headers?.get?.("X-Station-Count")) || 0,
            etag: cached.headers?.get?.("X-Prebuilt-ETag") || "",
            prebuiltUrl: cached.headers?.get?.("X-Prebuilt-Url") || "",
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
        const rawGenAt = Number(cached.headers?.get?.("X-Grid-Generated-At"));
        const generatedAt = Number.isFinite(rawGenAt) && rawGenAt > 0 ? rawGenAt : cachedAt;
        const source = cached.headers?.get?.("X-Grid-Source") || "waqi";
        const hardTtlMs = isPrimaryQualitySource(source) ? AQI_GRID_LIMITS.HARD_TTL_MS : AQI_GRID_LIMITS.DEGRADED_HARD_TTL_MS;
        if (!Number.isFinite(cachedAt) || nowMs >= cachedAt + hardTtlMs) {
            try { cached.body?.cancel?.().catch?.(() => {}); } catch {}
            return null;
        }
        const buf = await readCachedArrayBufferWithTimeout(cached, 1200);
        const values = decodeFineGridBinaryZeroCopy(buf);
        if (!values) return null;
        return {
            values,
            cachedAt,
            generatedAt,
            source,
            stationCount: Number(cached.headers?.get?.("X-Station-Count")) || 0,
            etag: cached.headers?.get?.("X-Prebuilt-ETag") || "",
            prebuiltUrl: cached.headers?.get?.("X-Prebuilt-Url") || "",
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
    const generatedAt = Number.isFinite(entry.generatedAt) && entry.generatedAt > 0 ? entry.generatedAt : entry.cachedAt;
    const task = putCacheWithTimeout(
        cache,
        new Request(GLOBAL_GRID_CACHE_KEY, { method: "GET" }),
        new Response(bytes, {
            status: 200,
            headers: {
                "Content-Type": "application/octet-stream",
                "Cache-Control": `public, max-age=${ttlSec}`,
                "X-Cached-At": String(entry.cachedAt),
                "X-Grid-Generated-At": String(generatedAt),
                "X-Grid-Source": entry.source,
                "X-Station-Count": String(entry.stationCount || 0),
                ...(entry.etag ? { "X-Prebuilt-ETag": String(entry.etag) } : {}),
                ...(entry.prebuiltUrl ? { "X-Prebuilt-Url": String(entry.prebuiltUrl) } : {}),
            },
        }),
    );
    if (typeof waitUntil === "function") {
        try { waitUntil(task); } catch { await task; }
    } else {
        await task;
    }
}
