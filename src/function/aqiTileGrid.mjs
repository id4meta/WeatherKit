import { isInHighResMainlandChina } from "./chinaMainlandHighRes.mjs";
import { sanitizeQWeatherHost } from "./credentials.mjs";
import { fetchWithTimeoutCompat, isWorkersRuntime, matchCacheWithTimeout, putCacheWithTimeout, readCachedJsonWithTimeout } from "./runtimeGuards.mjs";
import { sanitizeErrorMessage } from "./sanitizeLog.mjs";

// 中国大陆统一 1.5° 全局规则网格（所有缩放 z=0..31 共用同一份 2D 网格场，数学保证跨瓦片零接缝）
export const AQI_GRID_SPEC = {
    LAT_MIN: 17.5,
    LAT_MAX: 55.0,
    LON_MIN: 72.5,
    LON_MAX: 136.0,
    STEP: 1.5,
    ROWS: 26, // 17.5 .. 55.0 (25 * 1.5 = 37.5)
    COLS: 44, // 72.5 .. 137.0 (43 * 1.5 = 64.5)
};

export const AQI_GRID_LIMITS = {
    SOFT_TTL_MS: 1800 * 1000, // 30 min
    HARD_TTL_MS: 3600 * 1000, // 60 min
    OPEN_METEO_BATCH_SIZE: 180,
    OPEN_METEO_TIMEOUT_MS: 4500,
    QWEATHER_TIMEOUT_MS: 2500,
    QWEATHER_CONCURRENCY: 6,
    BREAKER_TTL_MS: 10 * 60 * 1000,
    HOURLY_QW_SOFT_LIMIT: 120,
    ASSIMILATION_SIGMA_KM: 220,
    ASSIMILATION_MAX_DELTA: 120,
};

const OPEN_METEO_ENDPOINT = "https://air-quality-api.open-meteo.com/v1/air-quality";
const GLOBAL_GRID_CACHE_KEY = "https://cache.internal/weatherkit/aqi-grid/v2/cn-1p5";

// 16 个均匀覆盖中国大陆的 CN-MEE 校准站（用于对 CAMS 大气扩散物理底场做平滑地面偏差同化；Open-Meteo 异常时兼作兜底全局场）
export const QWEATHER_CALIBRATION_STATIONS = [
    { name: "Beijing", lat: 39.9, lon: 116.4 },
    { name: "Shenyang", lat: 41.8, lon: 123.43 },
    { name: "Harbin", lat: 45.8, lon: 126.53 },
    { name: "Shanghai", lat: 31.23, lon: 121.47 },
    { name: "Fuzhou", lat: 26.07, lon: 119.3 },
    { name: "Jinan", lat: 36.65, lon: 117.12 },
    { name: "Zhengzhou", lat: 34.75, lon: 113.62 },
    { name: "Wuhan", lat: 30.59, lon: 114.31 },
    { name: "Changsha", lat: 28.23, lon: 112.94 },
    { name: "Guangzhou", lat: 23.13, lon: 113.26 },
    { name: "Haikou", lat: 20.04, lon: 110.2 },
    { name: "Chengdu", lat: 30.57, lon: 104.07 },
    { name: "Kunming", lat: 25.04, lon: 102.71 },
    { name: "Lhasa", lat: 29.65, lon: 91.11 },
    { name: "Xian", lat: 34.34, lon: 108.94 },
    { name: "Urumqi", lat: 43.83, lon: 87.62 },
];

// 中国 HJ 633-2012 空气质量分指数（IAQI）标准分段断点（浓度单位均为 µg/m³）
const HJ633_BREAKPOINTS = {
    pm2_5: [[0, 0], [35, 50], [75, 100], [115, 150], [150, 200], [250, 300], [350, 400], [500, 500]],
    pm10: [[0, 0], [50, 50], [150, 100], [250, 150], [350, 200], [420, 300], [500, 400], [600, 500]],
    no2: [[0, 0], [100, 50], [200, 100], [700, 150], [1200, 200], [2340, 300], [3090, 400], [3840, 500]],
    so2: [[0, 0], [150, 50], [500, 100], [650, 150], [800, 200]],
    o3: [[0, 0], [160, 50], [200, 100], [300, 150], [400, 200], [800, 300], [1000, 400], [1200, 500]],
    co: [[0, 0], [5000, 50], [10000, 100], [35000, 150], [60000, 200], [90000, 300], [120000, 400], [150000, 500]],
};

function calcIaqi(value, table) {
    if (!Number.isFinite(value) || value <= 0) return 0;
    for (let i = 1; i < table.length; i++) {
        if (value <= table[i][0]) {
            const [c0, i0] = table[i - 1];
            const [c1, i1] = table[i];
            return i0 + ((value - c0) / (c1 - c0)) * (i1 - i0);
        }
    }
    return table[table.length - 1][1];
}

/**
 * 将 Open-Meteo CAMS 污染物浓度（µg/m³）换算为中国国标 HJ 633-2012 AQI [0..500]。
 * @param {{ pm2_5?: number, pm10?: number, nitrogen_dioxide?: number, sulphur_dioxide?: number, ozone?: number, carbon_monoxide?: number }} current
 * @returns {number}
 */
export function computeCnAqiFromPollutants(current) {
    if (!current || typeof current !== "object") return Number.NaN;
    const vals = [
        calcIaqi(Number(current.pm2_5), HJ633_BREAKPOINTS.pm2_5),
        calcIaqi(Number(current.pm10), HJ633_BREAKPOINTS.pm10),
        calcIaqi(Number(current.nitrogen_dioxide), HJ633_BREAKPOINTS.no2),
        calcIaqi(Number(current.sulphur_dioxide), HJ633_BREAKPOINTS.so2),
        calcIaqi(Number(current.ozone), HJ633_BREAKPOINTS.o3),
        calcIaqi(Number(current.carbon_monoxide), HJ633_BREAKPOINTS.co),
    ];
    let maxVal = -1;
    for (let i = 0; i < vals.length; i++) {
        if (Number.isFinite(vals[i]) && vals[i] > maxVal) maxVal = vals[i];
    }
    if (maxVal < 0) return Number.NaN;
    return Math.min(500, Math.max(0, maxVal));
}

// 惰性构建活动网格点列表（大陆陆地格点 + 四邻域 1 格缓冲圈，保证海岸线/国界双三次插值不缺失外侧样本）
let activeCellsCache = null;
export function getActiveChinaGridCells() {
    if (activeCellsCache) return activeCellsCache;
    const { LAT_MIN, LON_MIN, STEP, ROWS, COLS } = AQI_GRID_SPEC;
    const land = new Uint8Array(ROWS * COLS);
    for (let r = 0; r < ROWS; r++) {
        const lat = LAT_MIN + r * STEP;
        for (let c = 0; c < COLS; c++) {
            const lon = LON_MIN + c * STEP;
            if (isInHighResMainlandChina(lat, lon)) {
                land[r * COLS + c] = 1;
            }
        }
    }
    const cells = [];
    for (let r = 0; r < ROWS; r++) {
        for (let c = 0; c < COLS; c++) {
            const idx = r * COLS + c;
            const near =
                land[idx] === 1 ||
                (r > 0 && land[(r - 1) * COLS + c] === 1) ||
                (r + 1 < ROWS && land[(r + 1) * COLS + c] === 1) ||
                (c > 0 && land[r * COLS + c - 1] === 1) ||
                (c + 1 < COLS && land[r * COLS + c + 1] === 1);
            if (near) {
                cells.push({ r, c, idx, lat: LAT_MIN + r * STEP, lon: LON_MIN + c * STEP });
            }
        }
    }
    activeCellsCache = cells;
    return cells;
}

// L1 全局网格缓存、单点校准站缓存与熔断状态
let gridL1 = null;
let gridInflight = null;
const stationL1 = new Map();
const qwBreaker = new Map();
const hourlyQwTimestamps = [];

export function clearAqiGridCaches() {
    gridL1 = null;
    gridInflight = null;
    stationL1.clear();
    qwBreaker.clear();
    hourlyQwTimestamps.length = 0;
}

function tokenShortHash(token) {
    let h = 0x811c9dc5;
    const str = String(token ?? "");
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, "0");
}

function qweatherAuthHeaders(token) {
    const trimmed = typeof token === "string" ? token.trim() : "";
    return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(trimmed)
        ? { Authorization: `Bearer ${trimmed}` }
        : { "X-QW-Api-Key": trimmed };
}

function consumeQwHourlyQuota(nowMs) {
    const cutoff = nowMs - 3600 * 1000;
    while (hourlyQwTimestamps.length > 0 && hourlyQwTimestamps[0] < cutoff) {
        hourlyQwTimestamps.shift();
    }
    if (hourlyQwTimestamps.length >= AQI_GRID_LIMITS.HOURLY_QW_SOFT_LIMIT) return false;
    hourlyQwTimestamps.push(nowMs);
    return true;
}

function stationCacheKey(endpoint, lat, lon) {
    return `https://cache.internal/weatherkit/aqi-cal-station/v2/${encodeURIComponent(endpoint)}/${lat.toFixed(2)},${lon.toFixed(2)}`;
}

async function fetchSingleQWeatherStation({ endpoint, headers, breakerKey, lat, lon, cache, waitUntil, now }) {
    const nowMs = now();
    const key = stationCacheKey(endpoint, lat, lon);
    const l1 = stationL1.get(key);
    if (l1 && nowMs < l1.cachedAt + AQI_GRID_LIMITS.HARD_TTL_MS) {
        return l1.aqi;
    }
    if (cache) {
        try {
            const cached = await matchCacheWithTimeout(cache, new Request(key, { method: "GET" }));
            if (cached) {
                const parsed = await readCachedJsonWithTimeout(cached);
                const cachedAt = Number(cached.headers?.get?.("X-Cached-At") || parsed?.cachedAt);
                const aqi = Number(parsed?.aqi);
                if (Number.isFinite(aqi) && aqi >= 0 && Number.isFinite(cachedAt) && nowMs < cachedAt + AQI_GRID_LIMITS.HARD_TTL_MS) {
                    stationL1.set(key, { aqi, cachedAt });
                    return aqi;
                }
            }
        } catch {}
    }

    const breakerUntil = qwBreaker.get(breakerKey);
    if (breakerUntil && nowMs < breakerUntil) return undefined;
    if (!consumeQwHourlyQuota(nowMs)) return undefined;

    const url = `${endpoint}/airquality/v1/current/${lat.toFixed(2)}/${lon.toFixed(2)}`;
    try {
        const response = await fetchWithTimeoutCompat({ url, headers }, AQI_GRID_LIMITS.QWEATHER_TIMEOUT_MS);
        const status = Number(response?.statusCode ?? response?.status);
        if (status === 429 || status === 403) {
            qwBreaker.set(breakerKey, now() + AQI_GRID_LIMITS.BREAKER_TTL_MS);
            return undefined;
        }
        if (response?.ok === false || (Number.isFinite(status) && (status < 200 || status >= 300))) {
            return undefined;
        }
        const body = JSON.parse(response?.body ?? "{}");
        const bodyStatus = Number(body?.error?.status);
        if (bodyStatus === 429 || bodyStatus === 403) {
            qwBreaker.set(breakerKey, now() + AQI_GRID_LIMITS.BREAKER_TTL_MS);
            return undefined;
        }
        if (body?.error !== undefined) return undefined;
        const indexes = Array.isArray(body?.indexes) ? body.indexes : [];
        const cnIdx = indexes.find(item => item?.code === "cn-mee") ?? indexes[0];
        const aqi = Number(cnIdx?.aqi);
        if (!Number.isFinite(aqi) || aqi < 0) return undefined;
        const clamped = Math.min(500, Math.max(0, aqi));
        const cachedAt = now();
        stationL1.set(key, { aqi: clamped, cachedAt });
        if (cache) {
            const writeTask = putCacheWithTimeout(
                cache,
                new Request(key, { method: "GET" }),
                new Response(JSON.stringify({ aqi: clamped, cachedAt }), {
                    headers: {
                        "Content-Type": "application/json; charset=utf-8",
                        "Cache-Control": `public, max-age=${AQI_GRID_LIMITS.HARD_TTL_MS / 1000}`,
                        "X-Cached-At": String(cachedAt),
                    },
                }),
            );
            if (typeof waitUntil === "function") {
                try { waitUntil(writeTask); } catch { await writeTask; }
            } else {
                await writeTask;
            }
        }
        return clamped;
    } catch (error) {
        console.warn("aqiGrid qweather station error:", sanitizeErrorMessage(error));
        return undefined;
    }
}

async function fetchQWeatherCalibrationPoints({ qweatherHost, qweatherToken, cache, waitUntil, now, extraPoints }) {
    const pts = [];
    if (qweatherToken) {
        const endpoint = `https://${sanitizeQWeatherHost(qweatherHost)}`;
        const headers = qweatherAuthHeaders(qweatherToken);
        const breakerKey = `${endpoint}#${tokenShortHash(qweatherToken)}`;
        const queue = [...QWEATHER_CALIBRATION_STATIONS];
        const workers = Array.from({ length: Math.min(AQI_GRID_LIMITS.QWEATHER_CONCURRENCY, queue.length) }, async () => {
            while (queue.length > 0) {
                const st = queue.shift();
                if (!st) break;
                const aqi = await fetchSingleQWeatherStation({
                    endpoint,
                    headers,
                    breakerKey,
                    lat: st.lat,
                    lon: st.lon,
                    cache,
                    waitUntil,
                    now,
                });
                if (aqi !== undefined) pts.push({ lat: st.lat, lon: st.lon, aqi });
            }
        });
        await Promise.all(workers);
    }
    if (Array.isArray(extraPoints)) {
        for (const ep of extraPoints) {
            if (!ep || !Number.isFinite(ep.lat) || !Number.isFinite(ep.lon) || !Number.isFinite(ep.aqi)) continue;
            if (!isInHighResMainlandChina(ep.lat, ep.lon)) continue;
            const dup = pts.some(p => (p.lat - ep.lat) ** 2 + (p.lon - ep.lon) ** 2 < 0.04);
            if (!dup) pts.push({ lat: ep.lat, lon: ep.lon, aqi: Math.min(500, Math.max(0, ep.aqi)) });
        }
    }
    return pts;
}

async function fetchOpenMeteoCamsGrid(activeCells) {
    const { ROWS, COLS } = AQI_GRID_SPEC;
    const grid = new Float32Array(ROWS * COLS);
    grid.fill(-1);
    const batchSize = AQI_GRID_LIMITS.OPEN_METEO_BATCH_SIZE;
    const batches = [];
    for (let i = 0; i < activeCells.length; i += batchSize) {
        batches.push(activeCells.slice(i, i + batchSize));
    }

    let filled = 0;
    await Promise.all(
        batches.map(async batch => {
            const lats = batch.map(c => c.lat.toFixed(2)).join(",");
            const lons = batch.map(c => c.lon.toFixed(2)).join(",");
            const url = `${OPEN_METEO_ENDPOINT}?latitude=${lats}&longitude=${lons}&current=pm2_5,pm10,nitrogen_dioxide,ozone,sulphur_dioxide,carbon_monoxide`;
            try {
                const res = await fetchWithTimeoutCompat({ url }, AQI_GRID_LIMITS.OPEN_METEO_TIMEOUT_MS);
                const status = Number(res?.statusCode ?? res?.status);
                if (res?.ok === false || (Number.isFinite(status) && (status < 200 || status >= 300))) return;
                const parsed = JSON.parse(res?.body ?? "null");
                const items = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" ? [parsed] : [];
                const len = Math.min(batch.length, items.length);
                for (let k = 0; k < len; k++) {
                    const aqi = computeCnAqiFromPollutants(items[k]?.current);
                    if (Number.isFinite(aqi)) {
                        grid[batch[k].idx] = aqi;
                        filled++;
                    }
                }
            } catch (error) {
                console.warn("aqiGrid open-meteo batch error:", sanitizeErrorMessage(error));
            }
        }),
    );

    return { grid, filled };
}

function sampleGridBilinearRaw(grid, lat, lon) {
    const { LAT_MIN, LON_MIN, STEP, ROWS, COLS } = AQI_GRID_SPEC;
    const fr = Math.min(ROWS - 1.0001, Math.max(0, (lat - LAT_MIN) / STEP));
    const fc = Math.min(COLS - 1.0001, Math.max(0, (lon - LON_MIN) / STEP));
    const r0 = Math.floor(fr);
    const c0 = Math.floor(fc);
    const wr = fr - r0;
    const wc = fc - c0;
    const v00 = grid[r0 * COLS + c0];
    const v10 = grid[r0 * COLS + c0 + 1];
    const v01 = grid[(r0 + 1) * COLS + c0];
    const v11 = grid[(r0 + 1) * COLS + c0 + 1];
    let sum = 0;
    let wSum = 0;
    const add = (v, w) => {
        if (v >= 0) {
            sum += v * w;
            wSum += w;
        }
    };
    add(v00, (1 - wc) * (1 - wr));
    add(v10, wc * (1 - wr));
    add(v01, (1 - wc) * wr);
    add(v11, wc * wr);
    return wSum > 0 ? sum / wSum : Number.NaN;
}

/**
 * 迭代填补网格中的空洞/外围单元格（2~4 轮近邻均值扩散），确保所有海岸线和国界位置的 4x4 双三次采样模板严格有效。
 */
function dilateMissingGridCells(grid, passes = 4) {
    const { ROWS, COLS } = AQI_GRID_SPEC;
    let cur = new Float32Array(grid);
    for (let pass = 0; pass < passes; pass++) {
        const next = new Float32Array(cur);
        let changed = 0;
        for (let r = 0; r < ROWS; r++) {
            for (let c = 0; c < COLS; c++) {
                const idx = r * COLS + c;
                if (cur[idx] >= 0) continue;
                let sum = 0;
                let cnt = 0;
                for (let dr = -1; dr <= 1; dr++) {
                    const nr = r + dr;
                    if (nr < 0 || nr >= ROWS) continue;
                    for (let dc = -1; dc <= 1; dc++) {
                        if (dr === 0 && dc === 0) continue;
                        const nc = c + dc;
                        if (nc < 0 || nc >= COLS) continue;
                        const v = cur[nr * COLS + nc];
                        if (v >= 0) {
                            const w = dr === 0 || dc === 0 ? 1 : 0.7;
                            sum += v * w;
                            cnt += w;
                        }
                    }
                }
                if (cnt > 0) {
                    next[idx] = sum / cnt;
                    changed++;
                }
            }
        }
        cur = next;
        if (changed === 0) break;
    }
    // 兜底填充任何极端角落空洞为全场均值
    let globalSum = 0;
    let globalCnt = 0;
    for (let i = 0; i < cur.length; i++) {
        if (cur[i] >= 0) {
            globalSum += cur[i];
            globalCnt++;
        }
    }
    const fallback = globalCnt > 0 ? globalSum / globalCnt : 50;
    for (let i = 0; i < cur.length; i++) {
        if (cur[i] < 0) cur[i] = fallback;
    }
    return cur;
}

function assimilateQWeatherIntoCams(camsGrid, stations) {
    if (!stations || stations.length === 0) return camsGrid;
    const { LAT_MIN, LON_MIN, STEP, ROWS, COLS } = AQI_GRID_SPEC;
    const residuals = [];
    const maxDelta = AQI_GRID_LIMITS.ASSIMILATION_MAX_DELTA;
    for (const st of stations) {
        const base = sampleGridBilinearRaw(camsGrid, st.lat, st.lon);
        if (!Number.isFinite(base)) continue;
        const delta = Math.max(-maxDelta, Math.min(maxDelta, st.aqi - base));
        residuals.push({ lat: st.lat, lon: st.lon, delta });
    }
    if (residuals.length === 0) return camsGrid;

    const twoSigma2 = 2 * AQI_GRID_LIMITS.ASSIMILATION_SIGMA_KM * AQI_GRID_LIMITS.ASSIMILATION_SIGMA_KM;
    const out = new Float32Array(camsGrid.length);
    for (let r = 0; r < ROWS; r++) {
        const lat = LAT_MIN + r * STEP;
        const kmPerDegLon = 111.32 * Math.cos((lat * Math.PI) / 180);
        for (let c = 0; c < COLS; c++) {
            const idx = r * COLS + c;
            const base = camsGrid[idx];
            if (base < 0) {
                out[idx] = -1;
                continue;
            }
            const lon = LON_MIN + c * STEP;
            let wSum = 0;
            let dSum = 0;
            for (let i = 0; i < residuals.length; i++) {
                const rs = residuals[i];
                const dyKm = (lat - rs.lat) * 110.574;
                const dxKm = (lon - rs.lon) * kmPerDegLon;
                const d2 = dxKm * dxKm + dyKm * dyKm;
                if (d2 > twoSigma2 * 5) continue;
                const w = Math.exp(-d2 / twoSigma2);
                wSum += w;
                dSum += w * rs.delta;
            }
            // 正则项 0.35：近站点柔和校准至国标实测，远离站点自然回落至 CAMS 物理扩散场，不产生孤岛圈斑
            const corr = wSum > 0 ? dSum / (wSum + 0.35) : 0;
            out[idx] = Math.min(500, Math.max(0, base + corr));
        }
    }
    return out;
}

function buildFallbackGridFromStations(activeCells, stations) {
    const { ROWS, COLS } = AQI_GRID_SPEC;
    const grid = new Float32Array(ROWS * COLS);
    grid.fill(-1);
    const eps2 = 90 * 90;
    for (let i = 0; i < activeCells.length; i++) {
        const cell = activeCells[i];
        const kmPerDegLon = 111.32 * Math.cos((cell.lat * Math.PI) / 180);
        let wSum = 0;
        let vSum = 0;
        for (let s = 0; s < stations.length; s++) {
            const st = stations[s];
            const dyKm = (cell.lat - st.lat) * 110.574;
            const dxKm = (cell.lon - st.lon) * kmPerDegLon;
            const w = 1 / (dxKm * dxKm + dyKm * dyKm + eps2);
            wSum += w;
            vSum += w * st.aqi;
        }
        grid[cell.idx] = wSum > 0 ? Math.min(500, Math.max(0, vSum / wSum)) : stations[0].aqi;
    }
    return dilateMissingGridCells(grid, 4);
}

function serializeGrid(entry) {
    // 精度 0.1 AQI 整数数组（~1612 个小整数 ≈ 5 KB），解析 < 0.2ms
    const scaled = new Array(entry.values.length);
    for (let i = 0; i < entry.values.length; i++) {
        scaled[i] = Math.round(entry.values[i] * 10);
    }
    return JSON.stringify({
        v: 2,
        cachedAt: entry.cachedAt,
        source: entry.source,
        scaled,
    });
}

function deserializeGrid(parsed) {
    const expectedLen = AQI_GRID_SPEC.ROWS * AQI_GRID_SPEC.COLS;
    if (!parsed || parsed.v !== 2 || !Array.isArray(parsed.scaled) || parsed.scaled.length !== expectedLen) return null;
    const cachedAt = Number(parsed.cachedAt);
    if (!Number.isFinite(cachedAt)) return null;
    const values = new Float32Array(expectedLen);
    for (let i = 0; i < expectedLen; i++) {
        const n = Number(parsed.scaled[i]);
        values[i] = Number.isFinite(n) && n >= 0 ? Math.min(500, n * 0.1) : 50;
    }
    return {
        values,
        cachedAt,
        source: typeof parsed.source === "string" ? parsed.source : "cams",
    };
}

/**
 * 在全局 1.5° 中国大陆 AQI 规则网格上执行 C1 连续 Catmull-Rom 双三次插值（全局唯一网格，跨瓦片绝对零接缝）。
 * @param {Float32Array} values
 * @param {number} lat
 * @param {number} lon
 * @returns {number}
 */
export function sampleGlobalAqiBicubic(values, lat, lon) {
    const { LAT_MIN, LON_MIN, STEP, ROWS, COLS } = AQI_GRID_SPEC;
    const fr = Math.min(ROWS - 1.0001, Math.max(0, (lat - LAT_MIN) / STEP));
    const fc = Math.min(COLS - 1.0001, Math.max(0, (lon - LON_MIN) / STEP));
    const r1 = Math.floor(fr);
    const c1 = Math.floor(fc);
    const tr = fr - r1;
    const tc = fc - c1;

    const clampR = r => (r < 0 ? 0 : r >= ROWS ? ROWS - 1 : r);
    const clampC = c => (c < 0 ? 0 : c >= COLS ? COLS - 1 : c);

    const cubic = (p0, p1, p2, p3, t) => {
        const t2 = t * t;
        const t3 = t2 * t;
        return 0.5 * (2 * p1 + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (-p0 + 3 * p1 - 3 * p2 + p3) * t3);
    };

    const c0 = clampC(c1 - 1);
    const c2 = clampC(c1 + 1);
    const c3 = clampC(c1 + 2);

    const rowSample = r => {
        const off = clampR(r) * COLS;
        return cubic(values[off + c0], values[off + c1], values[off + c2], values[off + c3], tc);
    };

    const val = cubic(rowSample(r1 - 1), rowSample(r1), rowSample(r1 + 1), rowSample(r1 + 2), tr);
    return Math.min(500, Math.max(0, Number.isFinite(val) ? val : 50));
}

async function readGlobalGridFromL2(cache, nowMs) {
    if (!cache) return null;
    try {
        const cached = await matchCacheWithTimeout(cache, new Request(GLOBAL_GRID_CACHE_KEY, { method: "GET" }));
        if (!cached) return null;
        const parsed = await readCachedJsonWithTimeout(cached);
        const entry = deserializeGrid(parsed);
        if (!entry || nowMs >= entry.cachedAt + AQI_GRID_LIMITS.HARD_TTL_MS) return null;
        return entry;
    } catch {
        return null;
    }
}

async function writeGlobalGridToL2(cache, entry, waitUntil) {
    if (!cache) return;
    const task = putCacheWithTimeout(
        cache,
        new Request(GLOBAL_GRID_CACHE_KEY, { method: "GET" }),
        new Response(serializeGrid(entry), {
            headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Cache-Control": `public, max-age=${AQI_GRID_LIMITS.HARD_TTL_MS / 1000}`,
                "X-Cached-At": String(entry.cachedAt),
            },
        }),
    );
    if (typeof waitUntil === "function") {
        try { waitUntil(task); } catch { await task; }
    } else {
        await task;
    }
}

/**
 * 获取中国大陆全局统一 1.5° AQI 网格（Open-Meteo CAMS 物理底场 + 和风 CN-MEE 实测偏差同化，L1 + L2 SWR 缓存）。
 * @param {{ qweatherHost?: string, qweatherToken?: string, waitUntil?: Function, cache?: Cache, now?: () => number, extraPoints?: Array<{ lat: number, lon: number, aqi: number }> }} opts
 * @returns {Promise<{ values: Float32Array, cachedAt: number, source: string } | null>}
 */
export async function getGlobalChinaAqiGrid({
    qweatherHost,
    qweatherToken,
    waitUntil,
    cache = globalThis.caches?.default,
    now = Date.now,
    extraPoints = [],
} = {}) {
    const nowMs = now();

    const buildFreshGrid = async () => {
        const activeCells = getActiveChinaGridCells();
        const [camsRes, qwStations] = await Promise.all([
            fetchOpenMeteoCamsGrid(activeCells),
            fetchQWeatherCalibrationPoints({ qweatherHost, qweatherToken, cache, waitUntil, now, extraPoints }),
        ]);

        let values = null;
        let source = "";
        if (camsRes.filled >= Math.floor(activeCells.length * 0.4)) {
            const filledCams = dilateMissingGridCells(camsRes.grid, 4);
            if (qwStations.length > 0) {
                values = assimilateQWeatherIntoCams(filledCams, qwStations);
                source = "cams+qw";
            } else {
                values = filledCams;
                source = "cams";
            }
        } else {
            // 并发冷启动突发时，同 isolate 外的兄弟请求可能已将新鲜 cams+qw 全局网格写入 L2，优先复查避免跨瓦片源不一致
            const peerL2 = await readGlobalGridFromL2(cache, now());
            if (peerL2) {
                gridL1 = peerL2;
                return peerL2;
            }
            if (qwStations.length > 0) {
                values = buildFallbackGridFromStations(activeCells, qwStations);
                source = "qw";
            }
        }

        if (!values) return null;
        const entry = { values, cachedAt: now(), source };
        gridL1 = entry;
        await writeGlobalGridToL2(cache, entry, waitUntil);
        return entry;
    };

    const runBuild = () => {
        if (isWorkersRuntime()) return buildFreshGrid();
        if (gridInflight) return gridInflight;
        const task = buildFreshGrid();
        gridInflight = task;
        task.then(
            () => { if (gridInflight === task) gridInflight = null; },
            () => { if (gridInflight === task) gridInflight = null; },
        );
        return task;
    };

    // 1. L1 命中
    if (gridL1 && nowMs < gridL1.cachedAt + AQI_GRID_LIMITS.HARD_TTL_MS) {
        if (nowMs >= gridL1.cachedAt + AQI_GRID_LIMITS.SOFT_TTL_MS && typeof waitUntil === "function") {
            waitUntil(runBuild().catch(() => {}));
        }
        return gridL1;
    }

    // 2. L2 Edge Cache 命中
    const l2 = await readGlobalGridFromL2(cache, nowMs);
    if (l2) {
        gridL1 = l2;
        if (nowMs >= l2.cachedAt + AQI_GRID_LIMITS.SOFT_TTL_MS && typeof waitUntil === "function") {
            waitUntil(runBuild().catch(() => {}));
        }
        return l2;
    }

    // 3. 实时构建全局网格
    return runBuild();
}
