import { getChinaMainlandHighResPolygons, isInHighResMainlandChina } from "./chinaMainlandHighRes.mjs";
import { sanitizeQWeatherHost } from "./credentials.mjs";
import { fetchWithTimeoutCompat, isWorkersRuntime, matchCacheWithTimeout, putCacheWithTimeout, readCachedArrayBufferWithTimeout, readCachedJsonWithTimeout } from "./runtimeGuards.mjs";
import { sanitizeErrorMessage } from "./sanitizeLog.mjs";

// V3 超清全局统一 0.25°（~25 km）中国大陆 AQI 规则网格（151×257 = 38,807 格，二进制缓存仅 77.6 KB）：
// - 配置 WAQI_TOKEN 时：4 象限并发 1 轮拉取全中国 1,000+ 生态环境部真实国控站（区县级精度），精确换算为国标 HJ 633-2012 并由和风实测站校准；
// - 未配置 WAQI_TOKEN 或 WAQI 异常时：自动降级为 Open-Meteo CAMS 物理底场 + 和风平滑比例同化（消除 CAMS 冬季偏高假紫斑），双源皆异常时退至纯和风全局场；
// - 全缩放 z=0..31 共用同一份全局 0.25° 2D 网格，数学保证跨瓦片绝对零接缝。
export const AQI_GRID_SPEC = {
    LAT_MIN: 17.5,
    LAT_MAX: 55.0,
    LON_MIN: 72.5,
    LON_MAX: 136.5,
    STEP: 0.25,
    ROWS: 151, // (55.0 - 17.5) / 0.25 + 1
    COLS: 257, // (136.5 - 72.5) / 0.25 + 1
};

// CAMS 降级粗网格参数（1.5°），插值升采样回全局 0.25° 网格统一渲染
const CAMS_COARSE_SPEC = {
    LAT_MIN: 17.5,
    LON_MIN: 72.5,
    STEP: 1.5,
    ROWS: 26,
    COLS: 44,
};

export const AQI_GRID_LIMITS = {
    SOFT_TTL_MS: 1800 * 1000, // 30 min
    HARD_TTL_MS: 3600 * 1000, // 60 min
    WAQI_TIMEOUT_MS: 5000,
    OPEN_METEO_BATCH_SIZE: 180,
    OPEN_METEO_TIMEOUT_MS: 4500,
    QWEATHER_TIMEOUT_MS: 2500,
    QWEATHER_CONCURRENCY: 6,
    BREAKER_TTL_MS: 10 * 60 * 1000,
    HOURLY_QW_SOFT_LIMIT: 120,
    ASSIMILATION_SIGMA_KM: 320,
    STATION_MAX_AGE_MS: 48 * 3600 * 1000,
};

const WAQI_MAP_BOUNDS_ENDPOINT = "https://api.waqi.info/v2/map/bounds/";
const OPEN_METEO_ENDPOINT = "https://air-quality-api.open-meteo.com/v1/air-quality";
const GLOBAL_GRID_CACHE_KEY = "https://cache.internal/weatherkit/aqi-grid/v3/cn-0p25-4";

// 4 象限覆盖中国全境（微重叠，按 uid 去重），规避单一大框在 WAQI 侧被聚类/限流截断，单次刷新仅需 4 个并发轻请求
const WAQI_CHINA_QUADRANTS = [
    "17.5,72.5,36.5,106.5", // 西南 + 青藏
    "17.5,105.0,36.5,126.0", // 华东 + 华中 + 华南
    "35.5,72.5,55.0,106.5", // 西北 + 新疆
    "35.5,105.0,55.0,136.5", // 华北 + 东北
];

// 16 个均匀覆盖中国大陆的和风 CN-MEE 校准站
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

// 中国 HJ 633-2012 空气质量分指数（IAQI）标准分段断点（浓度单位 µg/m³）
const HJ633_BREAKPOINTS = {
    pm2_5: [[0, 0], [35, 50], [75, 100], [115, 150], [150, 200], [250, 300], [350, 400], [500, 500]],
    pm10: [[0, 0], [50, 50], [150, 100], [250, 150], [350, 200], [420, 300], [500, 400], [600, 500]],
    no2: [[0, 0], [100, 50], [200, 100], [700, 150], [1200, 200], [2340, 300], [3090, 400], [3840, 500]],
    so2: [[0, 0], [150, 50], [500, 100], [650, 150], [800, 200]],
    o3: [[0, 0], [160, 50], [200, 100], [300, 150], [400, 200], [800, 300], [1000, 400], [1200, 500]],
    co: [[0, 0], [5000, 50], [10000, 100], [35000, 150], [60000, 200], [90000, 300], [120000, 400], [150000, 500]],
};

// US EPA PM2.5 分段断点（WAQI 地图默认采用 US EPA 标度：[µg/m³, US-AQI]）
const US_EPA_PM25_BREAKPOINTS = [
    [0, 0],
    [12.0, 50],
    [35.4, 100],
    [55.4, 150],
    [150.4, 200],
    [250.4, 300],
    [350.4, 400],
    [500.4, 500],
];

function piecewiseLinear(value, table, xCol = 0, yCol = 1) {
    if (!Number.isFinite(value) || value <= 0) return 0;
    for (let i = 1; i < table.length; i++) {
        if (value <= table[i][xCol]) {
            const x0 = table[i - 1][xCol];
            const y0 = table[i - 1][yCol];
            const x1 = table[i][xCol];
            const y1 = table[i][yCol];
            return y0 + ((value - x0) / (x1 - x0)) * (y1 - y0);
        }
    }
    return table[table.length - 1][yCol];
}

/**
 * 将 WAQI US EPA AQI [0..500] 按 PM2.5 浓度反演精确换算为中国国标 HJ 633-2012 AQI [0..500]。
 * 例如 US 50 -> CN 17，US 100 -> CN 50.5，US 150 -> CN 75.5，US 200 -> CN 200。
 * @param {number} usAqi
 * @returns {number}
 */
export function usAqiToCnAqi(usAqi) {
    if (!Number.isFinite(usAqi) || usAqi <= 0) return 0;
    const clamped = Math.min(500, usAqi);
    const pm25 = piecewiseLinear(clamped, US_EPA_PM25_BREAKPOINTS, 1, 0);
    return Math.min(500, Math.max(0, piecewiseLinear(pm25, HJ633_BREAKPOINTS.pm2_5, 0, 1)));
}

/**
 * 将 Open-Meteo CAMS 污染物浓度（µg/m³）换算为中国国标 HJ 633-2012 AQI [0..500]。
 * @param {{ pm2_5?: number, pm10?: number, nitrogen_dioxide?: number, sulphur_dioxide?: number, ozone?: number, carbon_monoxide?: number }} current
 * @returns {number}
 */
export function computeCnAqiFromPollutants(current) {
    if (!current || typeof current !== "object") return Number.NaN;
    const vals = [
        piecewiseLinear(Number(current.pm2_5), HJ633_BREAKPOINTS.pm2_5),
        piecewiseLinear(Number(current.pm10), HJ633_BREAKPOINTS.pm10),
        piecewiseLinear(Number(current.nitrogen_dioxide), HJ633_BREAKPOINTS.no2),
        piecewiseLinear(Number(current.sulphur_dioxide), HJ633_BREAKPOINTS.so2),
        piecewiseLinear(Number(current.ozone), HJ633_BREAKPOINTS.o3),
        piecewiseLinear(Number(current.carbon_monoxide), HJ633_BREAKPOINTS.co),
    ];
    let maxVal = -1;
    for (let i = 0; i < vals.length; i++) {
        if (Number.isFinite(vals[i]) && vals[i] > maxVal) maxVal = vals[i];
    }
    if (maxVal < 0) return Number.NaN;
    return Math.min(500, Math.max(0, maxVal));
}

// 惰性构建 1.5° CAMS 活动网格点（仅降级路径使用）
let activeCamsCellsCache = null;
export function getActiveChinaGridCells() {
    if (activeCamsCellsCache) return activeCamsCellsCache;
    const { LAT_MIN, LON_MIN, STEP, ROWS, COLS } = CAMS_COARSE_SPEC;
    const land = new Uint8Array(ROWS * COLS);
    for (let r = 0; r < ROWS; r++) {
        const lat = LAT_MIN + r * STEP;
        for (let c = 0; c < COLS; c++) {
            const lon = LON_MIN + c * STEP;
            if (isInHighResMainlandChina(lat, lon)) land[r * COLS + c] = 1;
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
            if (near) cells.push({ r, c, idx, lat: LAT_MIN + r * STEP, lon: LON_MIN + c * STEP });
        }
    }
    activeCamsCellsCache = cells;
    return cells;
}

// 惰性构建 0.25° 陆地掩码（151 行扫描线光栅化，仅 ~1.5ms；扩张 2 格供双三次采样）
let fineActiveMaskCache = null;
function getFineActiveMask() {
    if (fineActiveMaskCache) return fineActiveMaskCache;
    const { LAT_MIN, LON_MIN, STEP, ROWS, COLS } = AQI_GRID_SPEC;
    const polys = getChinaMainlandHighResPolygons();
    const land = new Uint8Array(ROWS * COLS);
    const xs = [];
    for (let r = 0; r < ROWS; r++) {
        const lat = LAT_MIN + r * STEP;
        xs.length = 0;
        for (let p = 0; p < polys.length; p++) {
            const [[, , minLat, maxLat], ring] = polys[p];
            if (lat < minLat || lat > maxLat) continue;
            const n = ring.length;
            for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
                const yi = ring[i + 1];
                const yj = ring[j + 1];
                if ((yi > lat) !== (yj > lat)) {
                    const xi = ring[i];
                    const xj = ring[j];
                    xs.push(((xj - xi) * (lat - yi)) / (yj - yi) + xi);
                }
            }
        }
        if (xs.length < 2) continue;
        xs.sort((a, b) => a - b);
        const rowOff = r * COLS;
        for (let k = 0; k + 1 < xs.length; k += 2) {
            const c0 = Math.max(0, Math.ceil((xs[k] - LON_MIN) / STEP));
            const c1 = Math.min(COLS - 1, Math.floor((xs[k + 1] - LON_MIN) / STEP));
            for (let c = c0; c <= c1; c++) land[rowOff + c] = 1;
        }
    }
    const active = new Uint8Array(ROWS * COLS);
    for (let r = 0; r < ROWS; r++) {
        for (let c = 0; c < COLS; c++) {
            if (land[r * COLS + c] !== 1) continue;
            const r0 = Math.max(0, r - 2);
            const r1 = Math.min(ROWS - 1, r + 2);
            const c0 = Math.max(0, c - 2);
            const c1 = Math.min(COLS - 1, c + 2);
            for (let nr = r0; nr <= r1; nr++) {
                const off = nr * COLS;
                for (let nc = c0; nc <= c1; nc++) active[off + nc] = 1;
            }
        }
    }
    fineActiveMaskCache = active;
    return active;
}

// L1 全局网格缓存、单点校准站缓存与熔断状态
let gridL1 = null;
let gridInflight = null;
const stationL1 = new Map();
const qwBreaker = new Map();
const waqiBreaker = new Map();
const hourlyQwTimestamps = [];

export function clearAqiGridCaches() {
    gridL1 = null;
    gridInflight = null;
    stationL1.clear();
    qwBreaker.clear();
    waqiBreaker.clear();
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
    if (l1 && nowMs < l1.cachedAt + AQI_GRID_LIMITS.HARD_TTL_MS) return l1.aqi;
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
        if (response?.ok === false || (Number.isFinite(status) && (status < 200 || status >= 300))) return undefined;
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

/**
 * 并发 4 象限拉取 WAQI 中国全境国控监测站并换算为中国国标 HJ 633-2012 AQI。
 * @param {{ waqiToken: string, now: () => number }} opts
 * @returns {Promise<Array<{ lat: number, lon: number, aqi: number }>>}
 */
export async function fetchWaqiChinaStations({ waqiToken, now = Date.now }) {
    const token = typeof waqiToken === "string" ? waqiToken.trim() : "";
    if (!token) return [];
    const breakerKey = `waqi#${tokenShortHash(token)}`;
    const nowMs = now();
    const breakerUntil = waqiBreaker.get(breakerKey);
    if (breakerUntil && nowMs < breakerUntil) return [];

    const byUid = new Map();
    let invalidKeyCount = 0;
    const diag = [];

    await Promise.all(
        WAQI_CHINA_QUADRANTS.map(async bounds => {
            const url = `${WAQI_MAP_BOUNDS_ENDPOINT}?latlng=${bounds}&networks=all&token=${encodeURIComponent(token)}`;
            try {
                const res = await fetchWithTimeoutCompat({ url }, AQI_GRID_LIMITS.WAQI_TIMEOUT_MS);
                const status = Number(res?.statusCode ?? res?.status);
                if (status === 429 || status === 401 || status === 403) {
                    invalidKeyCount++;
                    diag.push({ b: bounds, http: status });
                    return;
                }
                if (res?.ok === false || (Number.isFinite(status) && (status < 200 || status >= 300))) {
                    diag.push({ b: bounds, http: status });
                    return;
                }
                const parsed = JSON.parse(res?.body ?? "null");
                if (parsed?.status !== "ok") {
                    const errText = typeof parsed?.data === "string" ? parsed.data.slice(0, 48) : String(parsed?.status ?? "unknown");
                    if (typeof parsed?.data === "string" && /invalid|over|quota|limit/i.test(parsed.data)) {
                        invalidKeyCount++;
                    }
                    diag.push({ b: bounds, http: status, api: parsed?.status, err: errText });
                    return;
                }
                const list = Array.isArray(parsed.data) ? parsed.data : [];
                let kept = 0;
                let badAqi = 0;
                let stale = 0;
                let sampleTime = "";
                for (let i = 0; i < list.length; i++) {
                    const st = list[i];
                    if (!st || typeof st !== "object") continue;
                    const lat = Number(st.lat ?? st.station?.geo?.[0]);
                    const lon = Number(st.lon ?? st.station?.geo?.[1]);
                    const rawAqi = Number(st.aqi);
                    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(rawAqi) || rawAqi < 0 || rawAqi > 500) {
                        badAqi++;
                        continue;
                    }
                    if (lat < 16.5 || lat > 56.0 || lon < 71.5 || lon > 137.5) continue;
                    // 仅保留中国大陆境内监测站，避免印度/巴基斯坦/尼泊尔跨喜马拉雅山脉高污染站污染青藏高原底场
                    if (!isInHighResMainlandChina(lat, lon)) continue;
                    const rawTime = st.station?.time ?? st.time;
                    if (!sampleTime && typeof rawTime === "string") sampleTime = rawTime.slice(0, 32);
                    const stTime = rawTime ? Date.parse(rawTime) : Number.NaN;
                    if (Number.isFinite(stTime) && Math.abs(nowMs - stTime) > AQI_GRID_LIMITS.STATION_MAX_AGE_MS) {
                        stale++;
                        continue;
                    }
                    const uid = st.uid ?? `${lat.toFixed(3)},${lon.toFixed(3)}`;
                    if (!byUid.has(uid)) {
                        byUid.set(uid, { lat, lon, aqi: usAqiToCnAqi(rawAqi) });
                        kept++;
                    }
                }
                diag.push({ b: bounds, raw: list.length, kept, badAqi, stale, sampleTime });
            } catch (error) {
                diag.push({ b: bounds, catch: sanitizeErrorMessage(error).slice(0, 48) });
                console.warn("aqiGrid waqi quadrant error:", sanitizeErrorMessage(error));
            }
        }),
    );

    if (byUid.size < 40) {
        console.warn("aqiGrid waqi insufficient stations:", JSON.stringify({ tokenLen: token.length, total: byUid.size, invalidKeyCount, diag }));
    }

    if (invalidKeyCount > 0 && byUid.size === 0) {
        waqiBreaker.set(breakerKey, now() + AQI_GRID_LIMITS.BREAKER_TTL_MS);
        return [];
    }
    return [...byUid.values()];
}

/**
 * 使用 2° 空间哈希桶 + 局部高斯-IDW 将 1,000+ 监测站极速光栅化到 0.25°（151×257）全局超清网格（约 8~15ms CPU）。
 * 既保留地级市/区县级精细污染纹理，又通过单次轻平滑抑制个别异常传感器噪点。
 * @param {Array<{ lat: number, lon: number, aqi: number }>} stations
 * @returns {Float32Array}
 */
export function interpolateStationsToFineGrid(stations) {
    const { LAT_MIN, LON_MIN, STEP, ROWS, COLS } = AQI_GRID_SPEC;
    const activeMask = getFineActiveMask();
    const n = stations.length;
    const sLat = new Float64Array(n);
    const sLon = new Float64Array(n);
    const sAqi = new Float32Array(n);

    // 2.0° 空间哈希桶（仅用于加速精确圆形邻域查询，绝不引入桶边界截断）
    const B_STEP = 2.0;
    const B_ROWS = Math.ceil((AQI_GRID_SPEC.LAT_MAX - LAT_MIN + 2) / B_STEP) + 1;
    const B_COLS = Math.ceil((AQI_GRID_SPEC.LON_MAX - LON_MIN + 2) / B_STEP) + 1;
    const buckets = Array.from({ length: B_ROWS * B_COLS }, () => []);

    for (let i = 0; i < n; i++) {
        sLat[i] = stations[i].lat;
        sLon[i] = stations[i].lon;
        sAqi[i] = stations[i].aqi;
        const br = Math.min(B_ROWS - 1, Math.max(0, Math.floor((sLat[i] - LAT_MIN) / B_STEP)));
        const bc = Math.min(B_COLS - 1, Math.max(0, Math.floor((sLon[i] - LON_MIN) / B_STEP)));
        buckets[br * B_COLS + bc].push(i);
    }

    // 1. 先在 1.5° 粗网格上构建 C∞ 连续全局平滑底场（仅 ~538 格，~3ms），彻底消除青藏/新疆稀疏区跳变与方格边
    const coarseBg = new Float32Array(CAMS_COARSE_SPEC.ROWS * CAMS_COARSE_SPEC.COLS);
    coarseBg.fill(-1);
    const coarseCells = getActiveChinaGridCells();
    for (let k = 0; k < coarseCells.length; k++) {
        const cell = coarseCells[k];
        const kmPerDegLon = 111.32 * Math.cos((cell.lat * Math.PI) / 180);
        let gw = 0;
        let gv = 0;
        for (let si = 0; si < n; si++) {
            const dy = (cell.lat - sLat[si]) * 110.574;
            const dx = (cell.lon - sLon[si]) * kmPerDegLon;
            const d2 = dx * dx + dy * dy + 120 * 120;
            const w = 1 / (d2 * Math.sqrt(d2));
            gw += w;
            gv += w * sAqi[si];
        }
        coarseBg[cell.idx] = gw > 0 ? Math.min(500, Math.max(0, gv / gw)) : 35;
    }
    const bgFine = upsampleCoarseToFineGrid(dilateCoarseGrid(coarseBg, 4));

    // 2. 对每个 0.25° 陆地格执行严格圆形紧支撑（R = 220 km）高斯-IDW，并在半径末端平滑衰减归零、无缝衔接 bgFine
    const rawGrid = new Float32Array(ROWS * COLS);
    rawGrid.fill(-1);
    const R_LOCAL = 220;
    const R_LOCAL_SQ = R_LOCAL * R_LOCAL;
    const dLatDeg = R_LOCAL / 110.574;
    const eps2 = 10 * 10; // 10 km 核半径：区县级锐利分辨率，同时抑制单站毛刺
    const twoR2 = 2 * 65 * 65;
    const priorW = 1 / (260 * 260); // 仅在无近距站点的无人区平滑接管

    for (let r = 0; r < ROWS; r++) {
        const lat = LAT_MIN + r * STEP;
        const kmPerDegLon = 111.32 * Math.cos((lat * Math.PI) / 180);
        const dLonDeg = R_LOCAL / Math.max(40, kmPerDegLon);
        const br0 = Math.max(0, Math.floor((lat - dLatDeg - LAT_MIN) / B_STEP));
        const br1 = Math.min(B_ROWS - 1, Math.floor((lat + dLatDeg - LAT_MIN) / B_STEP));
        const rowOff = r * COLS;
        for (let c = 0; c < COLS; c++) {
            const idx = rowOff + c;
            if (activeMask[idx] !== 1) continue;
            const lon = LON_MIN + c * STEP;
            const bc0 = Math.max(0, Math.floor((lon - dLonDeg - LON_MIN) / B_STEP));
            const bc1 = Math.min(B_COLS - 1, Math.floor((lon + dLonDeg - LON_MIN) / B_STEP));

            let wSum = 0;
            let vSum = 0;
            for (let nbr = br0; nbr <= br1; nbr++) {
                const bRowOff = nbr * B_COLS;
                for (let nbc = bc0; nbc <= bc1; nbc++) {
                    const list = buckets[bRowOff + nbc];
                    for (let k = 0; k < list.length; k++) {
                        const si = list[k];
                        const dy = (lat - sLat[si]) * 110.574;
                        const dx = (lon - sLon[si]) * kmPerDegLon;
                        const d2 = dx * dx + dy * dy;
                        if (d2 >= R_LOCAL_SQ) continue;
                        const t = 1 - d2 / R_LOCAL_SQ;
                        const w = (t * t * Math.exp(-d2 / twoR2)) / (d2 + eps2);
                        wSum += w;
                        vSum += w * sAqi[si];
                    }
                }
            }
            rawGrid[idx] = Math.min(500, Math.max(0, (vSum + priorW * bgFine[idx]) / (wSum + priorW)));
        }
    }

    // 1 次轻度中心加权 3×3 平滑（中心权重 4，正交 1，对角 0.5）：保留 25 km 细纹理同时抹除单站异常跳点
    const smoothed = new Float32Array(rawGrid.length);
    smoothed.fill(-1);
    for (let r = 0; r < ROWS; r++) {
        const rowOff = r * COLS;
        for (let c = 0; c < COLS; c++) {
            const idx = rowOff + c;
            const center = rawGrid[idx];
            if (center < 0) continue;
            let sum = center * 4;
            let wSum = 4;
            for (let dr = -1; dr <= 1; dr++) {
                const nr = r + dr;
                if (nr < 0 || nr >= ROWS) continue;
                const nRow = nr * COLS;
                for (let dc = -1; dc <= 1; dc++) {
                    if (dr === 0 && dc === 0) continue;
                    const nc = c + dc;
                    if (nc < 0 || nc >= COLS) continue;
                    const nv = rawGrid[nRow + nc];
                    if (nv >= 0) {
                        const w = dr === 0 || dc === 0 ? 1 : 0.5;
                        sum += nv * w;
                        wSum += w;
                    }
                }
            }
            smoothed[idx] = sum / wSum;
        }
    }

    return dilateMissingFineCells(smoothed, 3);
}

function dilateMissingFineCells(grid, passes = 3) {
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
    let globalSum = 0;
    let globalCnt = 0;
    for (let i = 0; i < cur.length; i++) {
        if (cur[i] >= 0) {
            globalSum += cur[i];
            globalCnt++;
        }
    }
    const fallback = globalCnt > 0 ? globalSum / globalCnt : 45;
    for (let i = 0; i < cur.length; i++) {
        if (cur[i] < 0) cur[i] = fallback;
    }
    return cur;
}

function sampleCoarseBicubic(values, lat, lon) {
    const { LAT_MIN, LON_MIN, STEP, ROWS, COLS } = CAMS_COARSE_SPEC;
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
    return Math.min(500, Math.max(0, Number.isFinite(val) ? val : 45));
}

function dilateCoarseGrid(grid, passes = 4) {
    const { ROWS, COLS } = CAMS_COARSE_SPEC;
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
                            sum += v;
                            cnt++;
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
    let gs = 0;
    let gc = 0;
    for (let i = 0; i < cur.length; i++) if (cur[i] >= 0) { gs += cur[i]; gc++; }
    const fb = gc > 0 ? gs / gc : 45;
    for (let i = 0; i < cur.length; i++) if (cur[i] < 0) cur[i] = fb;
    return cur;
}

async function fetchOpenMeteoCamsCoarseGrid(activeCells) {
    const { ROWS, COLS } = CAMS_COARSE_SPEC;
    const grid = new Float32Array(ROWS * COLS);
    grid.fill(-1);
    const batchSize = AQI_GRID_LIMITS.OPEN_METEO_BATCH_SIZE;
    const batches = [];
    for (let i = 0; i < activeCells.length; i += batchSize) batches.push(activeCells.slice(i, i + batchSize));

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

/**
 * 使用平滑乘法比例场将和风 CN-MEE 实测站同化进底场（先压平全局/区域系统性高估，避免站点空档鼓出假紫斑）。
 * @param {Float32Array} fineGrid
 * @param {Array<{ lat: number, lon: number, aqi: number }>} stations
 * @param {number} [strength=0.65]
 * @returns {Float32Array}
 */
function assimilateWithSmoothRatio(fineGrid, stations, strength = 0.65) {
    if (!stations || stations.length === 0) return fineGrid;
    const { LAT_MIN, LON_MIN, STEP, ROWS, COLS } = AQI_GRID_SPEC;
    const ratios = [];
    for (const st of stations) {
        const base = sampleGlobalAqiBicubic(fineGrid, st.lat, st.lon);
        if (!Number.isFinite(base)) continue;
        const ratio = Math.min(2.0, Math.max(0.4, (st.aqi + 8) / (base + 8)));
        ratios.push({ lat: st.lat, lon: st.lon, ratio });
    }
    if (ratios.length === 0) return fineGrid;

    // 全局中位比例作为远场背景基准，避免远距离站点空档反弹偏高
    const sortedR = ratios.map(r => r.ratio).sort((a, b) => a - b);
    const bgRatio = sortedR[Math.floor(sortedR.length / 2)];
    const twoSigma2 = 2 * AQI_GRID_LIMITS.ASSIMILATION_SIGMA_KM * AQI_GRID_LIMITS.ASSIMILATION_SIGMA_KM;
    const activeMask = getFineActiveMask();
    const out = new Float32Array(fineGrid);

    for (let r = 0; r < ROWS; r++) {
        const lat = LAT_MIN + r * STEP;
        const kmPerDegLon = 111.32 * Math.cos((lat * Math.PI) / 180);
        const rowOff = r * COLS;
        for (let c = 0; c < COLS; c++) {
            const idx = rowOff + c;
            if (activeMask[idx] !== 1) continue;
            const lon = LON_MIN + c * STEP;
            let wSum = 0;
            let rSum = 0;
            for (let i = 0; i < ratios.length; i++) {
                const rs = ratios[i];
                const dy = (lat - rs.lat) * 110.574;
                const dx = (lon - rs.lon) * kmPerDegLon;
                const d2 = dx * dx + dy * dy;
                if (d2 > twoSigma2 * 5) continue;
                const w = Math.exp(-d2 / twoSigma2);
                wSum += w;
                rSum += w * rs.ratio;
            }
            const localRatio = (rSum + 0.4 * bgRatio) / (wSum + 0.4);
            const effRatio = 1 + (localRatio - 1) * strength;
            out[idx] = Math.min(500, Math.max(0, fineGrid[idx] * effRatio));
        }
    }
    return out;
}

function upsampleCoarseToFineGrid(coarseValues) {
    const { LAT_MIN, LON_MIN, STEP, ROWS, COLS } = AQI_GRID_SPEC;
    const fine = new Float32Array(ROWS * COLS);
    for (let r = 0; r < ROWS; r++) {
        const lat = LAT_MIN + r * STEP;
        const rowOff = r * COLS;
        for (let c = 0; c < COLS; c++) {
            fine[rowOff + c] = sampleCoarseBicubic(coarseValues, lat, LON_MIN + c * STEP);
        }
    }
    return fine;
}

/**
 * 在全局 0.25°（151×257）中国大陆 AQI 规则网格上执行 C1 连续 Catmull-Rom 双三次插值（跨瓦片绝对零接缝）。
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
    return Math.min(500, Math.max(0, Number.isFinite(val) ? val : 45));
}

function encodeFineGridBinary(values) {
    const packed = new Uint16Array(values.length);
    for (let i = 0; i < values.length; i++) {
        const v = Math.round(values[i] * 10);
        packed[i] = v < 0 ? 0 : v > 5000 ? 5000 : v;
    }
    return new Uint8Array(packed.buffer);
}

function decodeFineGridBinary(buf) {
    const expectedLen = AQI_GRID_SPEC.ROWS * AQI_GRID_SPEC.COLS;
    if (!buf || buf.byteLength !== expectedLen * 2) return null;
    const packed = new Uint16Array(buf);
    const values = new Float32Array(expectedLen);
    for (let i = 0; i < expectedLen; i++) {
        values[i] = Math.min(500, packed[i] * 0.1);
    }
    return values;
}

async function readGlobalGridFromL2(cache, nowMs) {
    if (!cache) return null;
    try {
        const cached = await matchCacheWithTimeout(cache, new Request(GLOBAL_GRID_CACHE_KEY, { method: "GET" }));
        if (!cached || cached.status !== 200) return null;
        const cachedAt = Number(cached.headers?.get?.("X-Cached-At"));
        if (!Number.isFinite(cachedAt) || nowMs >= cachedAt + AQI_GRID_LIMITS.HARD_TTL_MS) return null;
        const buf = await readCachedArrayBufferWithTimeout(cached);
        const values = decodeFineGridBinary(buf);
        if (!values) return null;
        return {
            values,
            cachedAt,
            source: cached.headers?.get?.("X-Grid-Source") || "waqi",
            stationCount: Number(cached.headers?.get?.("X-Station-Count")) || 0,
        };
    } catch {
        return null;
    }
}

async function writeGlobalGridToL2(cache, entry, waitUntil) {
    if (!cache) return;
    const bytes = encodeFineGridBinary(entry.values);
    const task = putCacheWithTimeout(
        cache,
        new Request(GLOBAL_GRID_CACHE_KEY, { method: "GET" }),
        new Response(bytes, {
            status: 200,
            headers: {
                "Content-Type": "application/octet-stream",
                "Cache-Control": `public, max-age=${AQI_GRID_LIMITS.HARD_TTL_MS / 1000}`,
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

/**
 * 获取中国大陆全局统一 0.25° 超清 AQI 网格：
 * 1) 优先 WAQI 4 象限 1,000+ 真实国控站 + 和风 CN-MEE 微调（0.25° 区县级细节）；
 * 2) 无 WAQI_TOKEN 或 WAQI 异常时自动降级 Open-Meteo CAMS + 和风平滑比例同化；
 * 3) 二进制 Uint16Array 存入 L1 + L2 Edge Cache（77.6 KB，零解析开销，全缩放零拼缝）。
 */
export async function getGlobalChinaAqiGrid({
    waqiToken,
    qweatherHost,
    qweatherToken,
    waitUntil,
    cache = globalThis.caches?.default,
    now = Date.now,
    extraPoints = [],
} = {}) {
    const nowMs = now();

    const buildFreshGrid = async () => {
        const hasWaqi = typeof waqiToken === "string" && waqiToken.trim().length > 0;
        const [waqiStations, qwStations] = await Promise.all([
            hasWaqi ? fetchWaqiChinaStations({ waqiToken, now }) : Promise.resolve([]),
            fetchQWeatherCalibrationPoints({ qweatherHost, qweatherToken, cache, waitUntil, now, extraPoints }),
        ]);

        let values = null;
        let source = "";
        let stationCount = 0;

        if (waqiStations.length >= 40) {
            const baseFine = interpolateStationsToFineGrid(waqiStations);
            // WAQI 本身是真实国控站，轻度同化（strength=0.45）与和风卡片对齐即可，保留完整区县纹理
            values = qwStations.length > 0 ? assimilateWithSmoothRatio(baseFine, qwStations, 0.45) : baseFine;
            source = qwStations.length > 0 ? "waqi+qw" : "waqi";
            stationCount = waqiStations.length;
        } else {
            // 降级：先复查 L2 是否有并发兄弟请求刚写好的高清网格
            const peerL2 = await readGlobalGridFromL2(cache, now());
            if (peerL2) {
                gridL1 = peerL2;
                return peerL2;
            }
            const activeCells = getActiveChinaGridCells();
            const camsRes = await fetchOpenMeteoCamsCoarseGrid(activeCells);
            if (camsRes.filled >= Math.floor(activeCells.length * 0.4)) {
                const coarseFilled = dilateCoarseGrid(camsRes.grid, 4);
                const fineCams = upsampleCoarseToFineGrid(coarseFilled);
                // CAMS 冬季高估较明显，使用较高比例校准强度（0.85）消除假紫斑
                values = qwStations.length > 0 ? assimilateWithSmoothRatio(fineCams, qwStations, 0.85) : fineCams;
                source = qwStations.length > 0 ? "cams+qw" : "cams";
                stationCount = camsRes.filled;
            } else if (qwStations.length > 0) {
                values = interpolateStationsToFineGrid(qwStations);
                source = "qw";
                stationCount = qwStations.length;
            }
        }

        if (!values) return null;
        const entry = { values, cachedAt: now(), source, stationCount };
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

    // 3. 实时构建全局 0.25° 超清网格
    return runBuild();
}
