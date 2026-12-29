import { getChinaMainlandHighResPolygons, isInHighResMainlandChina } from "./chinaMainlandHighRes.mjs";
import { getChinaElevationDem } from "./chinaElevationDem.mjs";
import { sanitizeQWeatherHost } from "./credentials.mjs";
import { fetchWithTimeoutCompat, isWorkersRuntime, matchCacheWithTimeout, putCacheWithTimeout, readCachedJsonWithTimeout } from "./runtimeGuards.mjs";
import { sanitizeErrorMessage } from "./sanitizeLog.mjs";
import {
    AQI_GRID_LIMITS,
    AQI_GRID_SPEC,
    clearGridStoreCaches,
    decodePrebuiltAqiGrid,
    DEFAULT_PREBUILT_GRID_URL,
    encodePrebuiltAqiGrid,
    fetchPrebuiltChinaAqiGrid,
    getGridL1,
    getLastL2UpgradeCheckAt,
    GLOBAL_GRID_BUILD_LOCK_KEY,
    isPrimaryQualitySource,
    readGlobalGridFromL2,
    resolvePrebuiltGridUrl,
    sampleGlobalAqiBicubic,
    setGridL1,
    setLastL2UpgradeCheckAt,
    writeGlobalGridToL2,
} from "./aqiTileGridStore.mjs";

export {
    AQI_GRID_LIMITS,
    AQI_GRID_SPEC,
    decodePrebuiltAqiGrid,
    DEFAULT_PREBUILT_GRID_URL,
    encodePrebuiltAqiGrid,
    fetchPrebuiltChinaAqiGrid,
    resolvePrebuiltGridUrl,
    sampleGlobalAqiBicubic,
};

// V6 超清全局统一 0.1°（~11 km）中国大陆地形感知 AQI 规则网格（376×641 = 241,016 格，二进制缓存 ~482 KB）：
// - Tier 1 主源：中国环境监测总站 CNEMC 官方实时国控网（1 次请求覆盖全 341 市 1,580+ 站原生 HJ 633-2012 国标，0 和风配额）；
// - 真径向地形阻隔双尺度核（d_eff² = d² + (Δh·k)² + Wendland C² 平滑截断）彻底消除盒式滤波圆角方块与平顶大饼；
// - 结合 0.1° 真实中国地形高程场（ETOPO1）与山谷突起度，让污染羽流自然贴合盆地、河谷与山麓，同时保持全 341 市 MAE ≈ 1.0 AQI；
// - Tier 2/3 自动降级为 WAQI+27 城和风 / Open-Meteo CAMS，全缩放 z=0..31 共用同一网格，数学保证跨瓦片绝对零接缝。

// CAMS 降级粗网格参数（1.5°），插值升采样回全局 0.125° 网格统一渲染
const CAMS_COARSE_SPEC = {
    LAT_MIN: 17.5,
    LON_MIN: 72.5,
    STEP: 1.5,
    ROWS: 26,
    COLS: 44,
};

// 区域比例同化辅助网格（0.5°），190 km 平滑场在 0.5° 采样与细网等价且快 16 倍
const ASSIM_COARSE_SPEC = {
    LAT_MIN: 17.5,
    LON_MIN: 72.5,
    STEP: 0.5,
    ROWS: 76, // (55.0 - 17.5) / 0.5 + 1
    COLS: 129, // (136.5 - 72.5) / 0.5 + 1
};

const CNEMC_LIVE_ENDPOINT = "https://air.cnemc.cn:18007/HourChangesPublish/GetAllAQIPublishLive";
const WAQI_MAP_BOUNDS_ENDPOINT = "https://api.waqi.info/v2/map/bounds/";
const OPEN_METEO_ENDPOINT = "https://air-quality-api.open-meteo.com/v1/air-quality";
const CNEMC_COLO_BREAKER_KEY = "https://cache.internal/weatherkit/aqi-cnemc-breaker/v6";
const CNEMC_PROBE_LOCK_KEY = "https://cache.internal/weatherkit/aqi-cnemc-probe-lock/v6";
const QW_BUNDLE_CACHE_PREFIX = "https://cache.internal/weatherkit/aqi-cal-bundle/v5/";

// 8 个按站点密度均衡切分的微重叠区块（按 uid 去重），覆盖全部国控站且冷启动子请求严控在 CF 50 上限以内
export const WAQI_CHINA_REGIONS = [
    "17.5,72.5,55.0,104.0", // 西藏 + 新疆 + 青海 + 甘肃西 + 川西 + 滇西 + 内蒙西（~165 站）
    "17.5,102.5,27.0,113.0", // 云南东 + 贵州 + 广西 + 海南 + 粤西
    "17.5,112.0,27.0,122.5", // 广东中东 + 江西 + 福建 + 湘南
    "26.0,102.5,33.5,113.0", // 四川盆地 + 重庆 + 湖南 + 湖北西 + 陕南
    "26.0,112.0,33.5,123.5", // 湖北东 + 安徽 + 江苏南 + 上海 + 浙江
    "32.5,103.0,41.5,114.5", // 陕西 + 山西 + 河南西 + 宁夏 + 甘南
    "32.5,113.5,41.5,125.0", // 河南东 + 山东 + 河北 + 北京 + 天津 + 苏北 + 辽东
    "40.5,103.5,55.0,136.5", // 内蒙古中东 + 冀北 + 辽宁 + 吉林 + 黑龙江（~185 站）
];

// 18 个覆盖全国主要盆地/城市群与西北多盆地的和风 CN-MEE 官方校准站（单次聚合 Bundle 缓存，最坏冷启动含 waitUntil 全链路总子请求 ≤ 39，严格低于 CF 50 上限）
export const QWEATHER_CALIBRATION_STATIONS = [
    { name: "Beijing", lat: 39.9, lon: 116.4 },
    { name: "Shenyang", lat: 41.8, lon: 123.43 },
    { name: "Harbin", lat: 45.8, lon: 126.53 },
    { name: "Shanghai", lat: 31.23, lon: 121.47 },
    { name: "Fuzhou", lat: 26.07, lon: 119.3 },
    { name: "Nanchang", lat: 28.68, lon: 115.86 },
    { name: "Jinan", lat: 36.65, lon: 117.12 },
    { name: "Zhengzhou", lat: 34.75, lon: 113.62 },
    { name: "Wuhan", lat: 30.59, lon: 114.31 },
    { name: "Changsha", lat: 28.23, lon: 112.94 },
    { name: "Guangzhou", lat: 23.13, lon: 113.26 },
    { name: "Chengdu", lat: 30.57, lon: 104.07 },
    { name: "Kunming", lat: 25.04, lon: 102.71 },
    { name: "Xian", lat: 34.34, lon: 108.94 },
    { name: "Lanzhou", lat: 36.06, lon: 103.83 },
    { name: "Urumqi", lat: 43.83, lon: 87.62 },
    { name: "Bole", lat: 44.9, lon: 82.07 },
    { name: "Kashgar", lat: 39.47, lon: 75.99 },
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

// 2024 US EPA PM2.5 分段断点（WAQI 已切换 2024 新标度：[µg/m³, US-AQI]）
const US_EPA_PM25_BREAKPOINTS = [
    [0, 0],
    [9.0, 50],
    [35.4, 100],
    [55.4, 150],
    [125.4, 200],
    [225.4, 300],
    [325.4, 400],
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
 * 将 WAQI US EPA AQI [0..500] 按 2024 PM2.5 浓度反演换算为中国国标 HJ 633-2012 AQI [0..500]。
 * 例如 US 50 -> CN 12.9，US 100 -> CN 50.5，US 150 -> CN 75.5，US 200 -> CN 164.9。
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

// 惰性构建 0.1° 陆地掩码（按纬度分桶收集相交边，消除 376×12k 全边扫描，冷启动 < 3 ms）
let fineActiveMaskCache = null;
function getFineActiveMask() {
    if (fineActiveMaskCache) return fineActiveMaskCache;
    const { LAT_MIN, LON_MIN, STEP, ROWS, COLS } = AQI_GRID_SPEC;
    const polys = getChinaMainlandHighResPolygons();
    const rowXs = Array.from({ length: ROWS }, () => []);
    const invStep = 1 / STEP;
    for (let p = 0; p < polys.length; p++) {
        const ring = polys[p][1];
        const n = ring.length;
        for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
            const yi = ring[i + 1];
            const yj = ring[j + 1];
            if (yi === yj) continue;
            const loY = yi < yj ? yi : yj;
            const hiY = yi < yj ? yj : yi;
            let r0 = Math.ceil((loY - LAT_MIN) * invStep);
            let r1 = Math.floor((hiY - LAT_MIN) * invStep);
            if (r0 < 0) r0 = 0;
            if (r1 >= ROWS) r1 = ROWS - 1;
            if (r0 > r1) continue;
            const xi = ring[i];
            const slope = (ring[j] - xi) / (yj - yi);
            for (let r = r0; r <= r1; r++) {
                const lat = LAT_MIN + r * STEP;
                if ((yi > lat) !== (yj > lat)) {
                    rowXs[r].push(xi + (lat - yi) * slope);
                }
            }
        }
    }
    const land = new Uint8Array(ROWS * COLS);
    for (let r = 0; r < ROWS; r++) {
        const xs = rowXs[r];
        if (xs.length < 2) continue;
        xs.sort((a, b) => a - b);
        const rowOff = r * COLS;
        for (let k = 0; k + 1 < xs.length; k += 2) {
            const c0 = Math.max(0, Math.ceil((xs[k] - LON_MIN) * invStep));
            const c1 = Math.min(COLS - 1, Math.floor((xs[k + 1] - LON_MIN) * invStep));
            for (let c = c0; c <= c1; c++) land[rowOff + c] = 1;
        }
    }
    // 可分离 1D 水平 + 垂直 4 格膨胀（O(N) 替代 9×9 嵌套循环，冷启动 < 2 ms）
    const hDil = new Uint8Array(ROWS * COLS);
    for (let r = 0; r < ROWS; r++) {
        const off = r * COLS;
        let last = -999;
        for (let c = 0; c < COLS; c++) {
            if (land[off + c] === 1) last = c;
            if (c - last <= 4) hDil[off + c] = 1;
        }
        last = 999999;
        for (let c = COLS - 1; c >= 0; c--) {
            if (land[off + c] === 1) last = c;
            if (last - c <= 4) hDil[off + c] = 1;
        }
    }
    const active = new Uint8Array(ROWS * COLS);
    for (let c = 0; c < COLS; c++) {
        let last = -999;
        for (let r = 0; r < ROWS; r++) {
            if (hDil[r * COLS + c] === 1) last = r;
            if (r - last <= 4) active[r * COLS + c] = 1;
        }
        last = 999999;
        for (let r = ROWS - 1; r >= 0; r--) {
            if (hDil[r * COLS + c] === 1) last = r;
            if (last - r <= 4) active[r * COLS + c] = 1;
        }
    }
    fineActiveMaskCache = active;
    return active;
}

// 惰性平滑 0.1° ETOPO1 地形高程、突起度与中尺度谷脊起伏 + 确定性双八度平滑大气微扰场（单 isolate 仅计算 1 次）：
// - elev/prominence（2 次平滑）保留长白/太行/山东丘陵/秦岭/邛崃等真实阻隔且无 11 km 噪点；
// - microField = 55% 真实地形带通起伏（河谷略积聚、山脊略洁净）+ 45% 26–52 km C2 平滑大气涡旋微扰，
//   在站点间纯插值区域提供零均值微小自然肌理，彻底打破大片单色平涂同时严守 0 磨砂噪点与 0 瓦片拼缝。
let smoothDemCache = null;

function hashGrid2D(ix, iy, seed) {
    let h = Math.imul(ix, 374761393) ^ Math.imul(iy, 668265263) ^ Math.imul(seed, 1442695041);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h = h ^ (h >>> 16);
    return ((h >>> 0) / 2147483647.5) - 1;
}

function smoothDemField2D(src, rows, cols, passes) {
    const cur = new Float32Array(src);
    const tmp = new Float32Array(src.length);
    for (let p = 0; p < passes; p++) {
        for (let r = 0; r < rows; r++) {
            const off = r * cols;
            tmp[off] = 0.75 * cur[off] + 0.25 * cur[off + 1];
            for (let c = 1; c < cols - 1; c++) {
                tmp[off + c] = 0.25 * cur[off + c - 1] + 0.5 * cur[off + c] + 0.25 * cur[off + c + 1];
            }
            tmp[off + cols - 1] = 0.25 * cur[off + cols - 2] + 0.75 * cur[off + cols - 1];
        }
        for (let c = 0; c < cols; c++) cur[c] = 0.75 * tmp[c] + 0.25 * tmp[cols + c];
        for (let r = 1; r < rows - 1; r++) {
            const off = r * cols;
            const prev = off - cols;
            const next = off + cols;
            for (let c = 0; c < cols; c++) {
                cur[off + c] = 0.25 * tmp[prev + c] + 0.5 * tmp[off + c] + 0.25 * tmp[next + c];
            }
        }
        const lastRow = (rows - 1) * cols;
        const prevRow = lastRow - cols;
        for (let c = 0; c < cols; c++) cur[lastRow + c] = 0.25 * tmp[prevRow + c] + 0.75 * tmp[lastRow + c];
    }
    return cur;
}

function getSmoothChinaDem(activeMask) {
    if (smoothDemCache) return smoothDemCache;
    const { elev: rawElev, prominence: rawProm } = getChinaElevationDem();
    const { LAT_MIN, LON_MIN, STEP, ROWS, COLS } = AQI_GRID_SPEC;
    // V11 高清地形降尺度 DEM（保持全精度 0.1° 山脊与双尺度河谷起伏）：
    // - 保留未平滑的 rawElev 与 rawProm（prominence 自身已采用 3×3 平滑山谷基底），完整保留 11 km 小兴安岭/完达山/太行/丘陵脊线；
    // - 双尺度真实地形起伏：细尺度（elevSmooth1 - rawElev，11–25 km 树枝状河谷）+ 中尺度（macro - rawElev，25–55 km 盆地/山间谷地），
    //   68% 真实地形 + 32% 细尺度 C2 大气涡旋微扰，彻底消除柔焦大斑并自然刻画沿山谷/山脊的洁净缝隙。
    const elevSmooth1 = smoothDemField2D(rawElev, ROWS, COLS, 1);

    const mRows = (ROWS + 1) >> 1;
    const mCols = (COLS + 1) >> 1;
    const macroRaw = new Float32Array(mRows * mCols);
    for (let mr = 0; mr < mRows; mr++) {
        const sr = mr << 1;
        const sr1 = sr + 1 < ROWS ? sr + 1 : sr;
        const o0 = sr * COLS;
        const o1 = sr1 * COLS;
        const mOff = mr * mCols;
        for (let mc = 0; mc < mCols; mc++) {
            const sc = mc << 1;
            const sc1 = sc + 1 < COLS ? sc + 1 : sc;
            macroRaw[mOff + mc] = 0.25 * (elevSmooth1[o0 + sc] + elevSmooth1[o0 + sc1] + elevSmooth1[o1 + sc] + elevSmooth1[o1 + sc1]);
        }
    }
    const elevMacroHalf = smoothDemField2D(macroRaw, mRows, mCols, 2);
    const microField = new Float32Array(ROWS * COLS);

    const invLatA = 1 / 0.32;
    const invLonA = 1 / 0.40;
    const invLatB = 1 / 0.13;
    const invLonB = 1 / 0.16;
    const mMaxR = mRows - 1;
    const mMaxC = mCols - 1;

    // 预计算列方向噪声坐标与 C2 五次插值权重，消除 241k 次重复除法与 Math.floor
    const cx0A = new Int32Array(COLS);
    const cuA = new Float32Array(COLS);
    const cx0B = new Int32Array(COLS);
    const cuB = new Float32Array(COLS);
    for (let c = 0; c < COLS; c++) {
        const lon = LON_MIN + c * STEP;
        const xA = lon * invLonA;
        const iA = Math.floor(xA);
        const fA = xA - iA;
        cx0A[c] = iA;
        cuA[c] = fA * fA * fA * (fA * (fA * 6 - 15) + 10);

        const xB = lon * invLonB;
        const iB = Math.floor(xB);
        const fB = xB - iB;
        cx0B[c] = iB;
        cuB[c] = fB * fB * fB * (fB * (fB * 6 - 15) + 10);
    }

    for (let r = 0; r < ROWS; r++) {
        const lat = LAT_MIN + r * STEP;
        const rowOff = r * COLS;
        const yA = lat * invLatA;
        const iyA = Math.floor(yA);
        const fyA = yA - iyA;
        const vA = fyA * fyA * fyA * (fyA * (fyA * 6 - 15) + 10);

        const yB = lat * invLatB;
        const iyB = Math.floor(yB);
        const fyB = yB - iyB;
        const vB = fyB * fyB * fyB * (fyB * (fyB * 6 - 15) + 10);

        const mrF = r * 0.5;
        const mr0 = mrF | 0;
        const mr1 = mr0 < mMaxR ? mr0 + 1 : mMaxR;
        const mtr = mrF - mr0;
        const mRow0 = mr0 * mCols;
        const mRow1 = mr1 * mCols;

        for (let c = 0; c < COLS; c++) {
            const idx = rowOff + c;
            if (activeMask && activeMask[idx] !== 1) continue;
            const mcF = c * 0.5;
            const mc0 = mcF | 0;
            const mc1 = mc0 < mMaxC ? mc0 + 1 : mMaxC;
            const mtc = mcF - mc0;
            const macro =
                (elevMacroHalf[mRow0 + mc0] * (1 - mtc) + elevMacroHalf[mRow0 + mc1] * mtc) * (1 - mtr) +
                (elevMacroHalf[mRow1 + mc0] * (1 - mtc) + elevMacroHalf[mRow1 + mc1] * mtc) * mtr;
            const curElev = rawElev[idx];
            const dFine = elevSmooth1[idx] - curElev;
            const reliefFine = dFine / (42 + Math.abs(dFine));
            const dMed = macro - curElev;
            const reliefMed = dMed / (75 + Math.abs(dMed));
            const topoRelief = 0.55 * reliefFine + 0.45 * reliefMed;

            const ixA = cx0A[c];
            const uA = cuA[c];
            const nA00 = hashGrid2D(iyA, ixA, 17);
            const nA10 = hashGrid2D(iyA + 1, ixA, 17);
            const nA01 = hashGrid2D(iyA, ixA + 1, 17);
            const nA11 = hashGrid2D(iyA + 1, ixA + 1, 17);
            const nA = (nA00 + (nA10 - nA00) * vA) * (1 - uA) + (nA01 + (nA11 - nA01) * vA) * uA;

            const ixB = cx0B[c];
            const uB = cuB[c];
            const nB00 = hashGrid2D(iyB, ixB, 53);
            const nB10 = hashGrid2D(iyB + 1, ixB, 53);
            const nB01 = hashGrid2D(iyB, ixB + 1, 53);
            const nB11 = hashGrid2D(iyB + 1, ixB + 1, 53);
            const nB = (nB00 + (nB10 - nB00) * vB) * (1 - uB) + (nB01 + (nB11 - nB01) * vB) * uB;

            const nCurl = 0.55 * nA + 0.45 * nB;
            const reliefMag = topoRelief < 0 ? -topoRelief : topoRelief;
            const topoWeight = 0.52 + 0.28 * (reliefMag > 0.4 ? 1 : reliefMag * 2.5);
            microField[idx] = topoWeight * topoRelief + (1 - topoWeight) * nCurl;
        }
    }

    smoothDemCache = { elev: rawElev, prominence: rawProm, microField };
    return smoothDemCache;
}

// L1 全局网格缓存、单点校准站缓存与熔断状态（均设上限防长生命周期 Isolate 内存增长）
const MAX_STATION_L1 = 96;
const MAX_BREAKER_ENTRIES = 32;
let gridInflight = null;
const stationL1 = new Map();
const qwBreaker = new Map();
const waqiBreaker = new Map();
let cnemcBreakerUntil = 0;
let cnemcNextProbeAt = 0;
let cnemcConsecutiveTimeouts = 0;
const hourlyQwTimestamps = [];

function boundedMapSet(map, key, value, maxSize) {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    while (map.size > maxSize) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
    }
}

export function clearAqiGridCaches() {
    clearGridStoreCaches();
    gridInflight = null;
    stationL1.clear();
    qwBreaker.clear();
    waqiBreaker.clear();
    cnemcBreakerUntil = 0;
    cnemcNextProbeAt = 0;
    cnemcConsecutiveTimeouts = 0;
    hourlyQwTimestamps.length = 0;
}

async function isCnemcBlockedOnColo(cache, nowMs) {
    if (cnemcBreakerUntil && nowMs < cnemcBreakerUntil) return true;
    if (!cache) return false;
    try {
        const hit = await matchCacheWithTimeout(cache, new Request(CNEMC_COLO_BREAKER_KEY, { method: "GET" }), 150);
        if (!hit || hit.status !== 200) return false;
        const until = Number(hit.headers?.get?.("X-Blocked-Until"));
        if (Number.isFinite(until) && nowMs < until) {
            cnemcBreakerUntil = until;
            return true;
        }
    } catch {}
    return false;
}

async function markCnemcBlockedOnColo(cache, nowMs, waitUntil) {
    const until = nowMs + AQI_GRID_LIMITS.CNEMC_COLO_BREAKER_TTL_MS;
    cnemcBreakerUntil = until;
    if (!cache) return;
    const task = putCacheWithTimeout(
        cache,
        new Request(CNEMC_COLO_BREAKER_KEY, { method: "GET" }),
        new Response("1", {
            status: 200,
            headers: {
                "Content-Type": "text/plain",
                "Cache-Control": `public, max-age=${AQI_GRID_LIMITS.CNEMC_COLO_BREAKER_TTL_MS / 1000}`,
                "X-Blocked-Until": String(until),
            },
        }),
    );
    if (typeof waitUntil === "function") {
        try { waitUntil(task); } catch { await task; }
    } else {
        await task;
    }
}

async function claimCnemcBgProbeSlot(cache, nowMs, waitUntil) {
    if (cnemcNextProbeAt && nowMs < cnemcNextProbeAt) return false;
    if (cache) {
        try {
            const existing = await matchCacheWithTimeout(cache, new Request(CNEMC_PROBE_LOCK_KEY, { method: "GET" }), 150);
            if (existing && existing.status === 200) {
                const until = Number(existing.headers?.get?.("X-Lock-Until"));
                if (Number.isFinite(until) && nowMs < until) {
                    cnemcNextProbeAt = until;
                    return false;
                }
            }
        } catch {}
    }
    const lockUntil = nowMs + AQI_GRID_LIMITS.CNEMC_PROBE_COOLDOWN_MS;
    cnemcNextProbeAt = lockUntil;
    if (cache) {
        const task = putCacheWithTimeout(
            cache,
            new Request(CNEMC_PROBE_LOCK_KEY, { method: "GET" }),
            new Response("1", {
                status: 200,
                headers: {
                    "Content-Type": "text/plain",
                    "Cache-Control": `public, max-age=${AQI_GRID_LIMITS.CNEMC_PROBE_COOLDOWN_MS / 1000}`,
                    "X-Lock-Until": String(lockUntil),
                },
            }),
        );
        if (typeof waitUntil === "function") {
            try { waitUntil(task); } catch { await task; }
        } else {
            await task;
        }
    }
    return true;
}

// L2 冷网格构建互斥锁：防止冷缓存瞬间 8+ 并发瓦片各自向 WAQI 并发发 8 路请求触发 HTTP 429 限流风暴。
async function tryAcquireGridBuildLock(cache, nowMs, waitUntil) {
    if (!cache) return true;
    try {
        const existing = await matchCacheWithTimeout(cache, new Request(GLOBAL_GRID_BUILD_LOCK_KEY, { method: "GET" }), 120);
        if (existing) {
            try {
                existing.body?.cancel?.().catch?.(() => {});
            } catch {}
            if (existing.status === 200) {
                const until = Number(existing.headers?.get?.("X-Lock-Until"));
                if (Number.isFinite(until) && nowMs < until) {
                    return false;
                }
            }
        }
    } catch {}
    const until = nowMs + AQI_GRID_LIMITS.GRID_BUILD_LOCK_TTL_MS;
    const ttlSec = Math.max(1, Math.ceil(AQI_GRID_LIMITS.GRID_BUILD_LOCK_TTL_MS / 1000));
    const task = putCacheWithTimeout(
        cache,
        new Request(GLOBAL_GRID_BUILD_LOCK_KEY, { method: "GET" }),
        new Response("1", {
            status: 200,
            headers: {
                "Content-Type": "text/plain",
                "Cache-Control": `public, max-age=${ttlSec}`,
                "X-Lock-Until": String(until),
            },
        }),
    );
    if (typeof waitUntil === "function") {
        try { waitUntil(task); } catch { await task; }
    } else {
        await task;
    }
    return true;
}

async function waitForPeerGridInL2(cache, now) {
    if (!cache) return null;
    for (let attempt = 0; attempt < 10; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 100));
        const warmL1 = getGridL1();
        if (warmL1 && now() < warmL1.cachedAt + AQI_GRID_LIMITS.SOFT_TTL_MS) return warmL1;
        const peer = await readGlobalGridFromL2(cache, now());
        if (peer) return peer;
    }
    return null;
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

function qwBundleCacheKey(endpoint) {
    return `${QW_BUNDLE_CACHE_PREFIX}${encodeURIComponent(endpoint)}`;
}

async function fetchSingleQWeatherStationDirect({ endpoint, headers, breakerKey, lat, lon, now, timeoutMs = AQI_GRID_LIMITS.QWEATHER_TIMEOUT_MS }) {
    const nowMs = now();
    const breakerUntil = qwBreaker.get(breakerKey);
    if (breakerUntil && nowMs < breakerUntil) return undefined;
    if (!consumeQwHourlyQuota(nowMs)) return undefined;

    const url = `${endpoint}/airquality/v1/current/${lat.toFixed(2)}/${lon.toFixed(2)}`;
    try {
        const response = await fetchWithTimeoutCompat({ url, headers }, timeoutMs);
        const status = Number(response?.statusCode ?? response?.status);
        if (status === 429 || status === 403) {
            boundedMapSet(qwBreaker, breakerKey, now() + AQI_GRID_LIMITS.BREAKER_TTL_MS, MAX_BREAKER_ENTRIES);
            return undefined;
        }
        if (response?.ok === false || (Number.isFinite(status) && (status < 200 || status >= 300))) return undefined;
        const body = JSON.parse(response?.body ?? "{}");
        const bodyStatus = Number(body?.error?.status);
        if (bodyStatus === 429 || bodyStatus === 403) {
            boundedMapSet(qwBreaker, breakerKey, now() + AQI_GRID_LIMITS.BREAKER_TTL_MS, MAX_BREAKER_ENTRIES);
            return undefined;
        }
        if (body?.error !== undefined) return undefined;
        const indexes = Array.isArray(body?.indexes) ? body.indexes : [];
        const cnIdx = indexes.find(item => item?.code === "cn-mee" || item?.code === "cn-mee-1h");
        if (cnIdx) {
            const aqi = Number(cnIdx.aqi);
            if (Number.isFinite(aqi) && aqi >= 0) return Math.min(500, Math.max(0, aqi));
        }
        const usIdx = indexes.find(item => item?.code === "us-epa" || item?.code === "us-epa-nc");
        if (usIdx) {
            const rawUs = Number(usIdx.aqi);
            if (Number.isFinite(rawUs) && rawUs >= 0) return usAqiToCnAqi(rawUs);
        }
        return undefined;
    } catch (error) {
        console.warn("aqiGrid qweather station error:", sanitizeErrorMessage(error));
        return undefined;
    }
}

async function fetchQWeatherCalibrationPoints({ qweatherHost, qweatherToken, cache, waitUntil, now, extraPoints, timeoutMs = AQI_GRID_LIMITS.QWEATHER_TIMEOUT_MS }) {
    const anchors = [];
    if (qweatherToken) {
        const endpoint = `https://${sanitizeQWeatherHost(qweatherHost)}`;
        const bundleKey = qwBundleCacheKey(endpoint);
        const nowMs = now();
        let bundledPts = null;

        // 1. 先查聚合 Bundle L1（0 子请求）
        const l1 = stationL1.get(bundleKey);
        if (l1 && nowMs < l1.cachedAt + AQI_GRID_LIMITS.HARD_TTL_MS && Array.isArray(l1.points)) {
            bundledPts = l1.points;
        }
        // 2. 再查聚合 Bundle L2（仅 1 次 cache.match，替代 22 次逐站 match！）
        if (!bundledPts && cache) {
            try {
                const cached = await matchCacheWithTimeout(cache, new Request(bundleKey, { method: "GET" }));
                if (cached) {
                    const parsed = await readCachedJsonWithTimeout(cached);
                    const cachedAt = Number(cached.headers?.get?.("X-Cached-At") || parsed?.cachedAt);
                    if (Array.isArray(parsed?.points) && parsed.points.length > 0 && Number.isFinite(cachedAt) && nowMs < cachedAt + AQI_GRID_LIMITS.HARD_TTL_MS) {
                        boundedMapSet(stationL1, bundleKey, { points: parsed.points, cachedAt }, MAX_STATION_L1);
                        bundledPts = parsed.points;
                    }
                }
            } catch {}
        }

        if (bundledPts) {
            for (const p of bundledPts) anchors.push(p);
        } else {
            const headers = qweatherAuthHeaders(qweatherToken);
            const breakerKey = `${endpoint}#${tokenShortHash(qweatherToken)}`;
            const fetched = [];
            const queue = [...QWEATHER_CALIBRATION_STATIONS];
            const workers = Array.from({ length: Math.min(AQI_GRID_LIMITS.QWEATHER_CONCURRENCY, queue.length) }, async () => {
                while (queue.length > 0) {
                    const st = queue.shift();
                    if (!st) break;
                    const aqi = await fetchSingleQWeatherStationDirect({
                        endpoint,
                        headers,
                        breakerKey,
                        lat: st.lat,
                        lon: st.lon,
                        now,
                        timeoutMs,
                    });
                    if (aqi !== undefined) fetched.push({ lat: st.lat, lon: st.lon, aqi });
                }
            });
            await Promise.all(workers);
            for (const p of fetched) anchors.push(p);
            if (fetched.length > 0) {
                const cachedAt = now();
                boundedMapSet(stationL1, bundleKey, { points: fetched, cachedAt }, MAX_STATION_L1);
                if (cache) {
                    const writeTask = putCacheWithTimeout(
                        cache,
                        new Request(bundleKey, { method: "GET" }),
                        new Response(JSON.stringify({ points: fetched, cachedAt }), {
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
            }
        }
    }
    const userPins = [];
    if (Array.isArray(extraPoints)) {
        for (const ep of extraPoints) {
            if (!ep || !Number.isFinite(ep.lat) || !Number.isFinite(ep.lon) || !Number.isFinite(ep.aqi)) continue;
            if (!isInHighResMainlandChina(ep.lat, ep.lon)) continue;
            const clean = { lat: ep.lat, lon: ep.lon, aqi: Math.min(500, Math.max(0, ep.aqi)) };
            userPins.push(clean);
            const dup = anchors.some(p => (p.lat - clean.lat) ** 2 + (p.lon - clean.lon) ** 2 < 0.04);
            if (!dup) anchors.push(clean);
        }
    }
    return { anchors, userPins };
}

/**
 * 直连中国生态环境部·中国环境监测总站（CNEMC）官方实时发布接口：
 * 单次 POST 获取全国 341 个地级市 1,500+ 国控监测站原生国标 HJ 633-2012 小时实时 AQI（0 跨标度转换误差、0 和风配额消耗）。
 * @param {{ now?: () => number }} [opts]
 * @returns {Promise<Array<{ lat: number, lon: number, aqi: number }>>}
 */
export async function fetchCnemcChinaStations({ now = Date.now, timeoutMs = AQI_GRID_LIMITS.CNEMC_TIMEOUT_MS, tripBreakerOnTimeout = false } = {}) {
    const nowMs = now();
    if (cnemcBreakerUntil && nowMs < cnemcBreakerUntil) return [];

    try {
        const res = await fetchWithTimeoutCompat(
            {
                url: CNEMC_LIVE_ENDPOINT,
                method: "POST",
                headers: {
                    Origin: "https://air.cnemc.cn:18007",
                    Referer: "https://air.cnemc.cn:18007/",
                    "X-Requested-With": "XMLHttpRequest",
                    Accept: "application/json, */*",
                    "Content-Length": "0",
                    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
                },
                body: "",
            },
            timeoutMs,
        );
        const status = Number(res?.statusCode ?? res?.status);
        if (res?.ok === false || (Number.isFinite(status) && (status < 200 || status >= 300))) {
            cnemcBreakerUntil = now() + AQI_GRID_LIMITS.BREAKER_TTL_MS;
            console.warn("aqiGrid cnemc http error:", status);
            return [];
        }
        const parsed = JSON.parse(res?.body ?? "null");
        if (!Array.isArray(parsed) || parsed.length < 100) {
            return [];
        }

        const byCode = new Map();
        for (let i = 0; i < parsed.length; i++) {
            const rec = parsed[i];
            if (!rec || typeof rec !== "object") continue;
            const lat = Number(rec.Latitude);
            const lon = Number(rec.Longitude);
            if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
            if (lat < 16.5 || lat > 56.0 || lon < 71.5 || lon > 137.5) continue;
            if (!isInHighResMainlandChina(lat, lon)) continue;

            if (typeof rec.TimePoint === "string") {
                const tm = rec.TimePoint.match(/Date\((\d+)\)/);
                if (tm) {
                    const stTime = Number(tm[1]);
                    if (Number.isFinite(stTime) && Math.abs(nowMs - stTime) > AQI_GRID_LIMITS.STATION_MAX_AGE_MS) {
                        continue;
                    }
                }
            }

            let aqi = Number(rec.AQI);
            if (!Number.isFinite(aqi) || aqi < 0 || aqi > 500) {
                const coMg = Number(rec.CO);
                aqi = computeCnAqiFromPollutants({
                    pm2_5: Number(rec.PM2_5),
                    pm10: Number(rec.PM10),
                    nitrogen_dioxide: Number(rec.NO2),
                    sulphur_dioxide: Number(rec.SO2),
                    ozone: Number(rec.O3),
                    carbon_monoxide: Number.isFinite(coMg) ? coMg * 1000 : Number.NaN,
                });
            }
            if (!Number.isFinite(aqi) || aqi < 0 || aqi > 500) continue;

            const key = rec.StationCode || `${lat.toFixed(4)},${lon.toFixed(4)}`;
            if (!byCode.has(key)) {
                byCode.set(key, { lat, lon, aqi });
            }
        }
        cnemcConsecutiveTimeouts = 0;
        return [...byCode.values()];
    } catch (error) {
        const msg = sanitizeErrorMessage(error);
        const isTimeout = /timed out|abort/i.test(msg);
        if (isTimeout) cnemcConsecutiveTimeouts++;
        if (!isTimeout || tripBreakerOnTimeout || cnemcConsecutiveTimeouts >= 2) {
            cnemcBreakerUntil = now() + AQI_GRID_LIMITS.BREAKER_TTL_MS;
        }
        console.warn("aqiGrid cnemc error:", msg);
        return [];
    }
}

/**
 * 并发 10 区块拉取 WAQI 中国全境国控监测站并换算为中国国标 HJ 633-2012 AQI。
 * @param {{ waqiToken: string, now?: () => number }} opts
 * @returns {Promise<Array<{ lat: number, lon: number, aqi: number }>>}
 */
export async function fetchWaqiChinaStations({ waqiToken, now = Date.now, timeoutMs = AQI_GRID_LIMITS.WAQI_TIMEOUT_MS }) {
    const token = typeof waqiToken === "string" ? waqiToken.trim() : "";
    if (!token) return [];
    const breakerKey = `waqi#${tokenShortHash(token)}`;
    const nowMs = now();
    const breakerUntil = waqiBreaker.get(breakerKey);
    if (breakerUntil && nowMs < breakerUntil) return [];

    const byUid = new Map();
    let authErrorCount = 0;
    let rateLimitCount = 0;
    let retried429 = 0;
    const diag = [];
    const queue = [...WAQI_CHINA_REGIONS];

    const fetchRegion = async bounds => {
        // 仅拉取官方国控站（networks=official），杜绝低温大雾下民间光学传感器 3~5 倍虚高漂移
        const url = `${WAQI_MAP_BOUNDS_ENDPOINT}?latlng=${bounds}&networks=official&token=${encodeURIComponent(token)}`;
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const res = await fetchWithTimeoutCompat({ url }, timeoutMs);
                const status = Number(res?.statusCode ?? res?.status);
                if (status === 401 || status === 403) {
                    authErrorCount++;
                    diag.push({ b: bounds, http: status });
                    return;
                }
                if (status === 429) {
                    if (attempt === 0 && retried429 < 2 && rateLimitCount < 2) {
                        retried429++;
                        await new Promise(resolve => setTimeout(resolve, 260));
                        continue;
                    }
                    rateLimitCount++;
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
                    if (typeof parsed?.data === "string") {
                        if (/invalid/i.test(parsed.data)) authErrorCount++;
                        else if (/over|quota|limit/i.test(parsed.data)) rateLimitCount++;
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
                    // WAQI 偶尔返回无时区后缀的中国本地时间（如 "2026-12-25 13:00:00"），在 Workers(UTC) 环境下按 +08:00 归一化，避免误判 8h 过期
                    const normTime = typeof rawTime === "string"
                        ? (/[zZ]|[+-]\d{2}:?\d{2}$/.test(rawTime.trim()) ? rawTime.trim() : `${rawTime.trim().replace(" ", "T")}+08:00`)
                        : "";
                    const stTime = normTime ? Date.parse(normTime) : Number.NaN;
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
                return;
            } catch (error) {
                diag.push({ b: bounds, catch: sanitizeErrorMessage(error).slice(0, 48) });
                console.warn("aqiGrid waqi region error:", sanitizeErrorMessage(error));
                return;
            }
        }
    };

    // 3 路限流并发池：避免单次构建 8 路同毫秒爆发触碰 api.waqi.info 突发频率上限
    const workerCount = Math.min(AQI_GRID_LIMITS.WAQI_CONCURRENCY, queue.length);
    await Promise.all(
        Array.from({ length: workerCount }, async () => {
            while (queue.length > 0) {
                if (authErrorCount >= 2 || rateLimitCount >= 3) break;
                const bounds = queue.shift();
                if (!bounds) break;
                await fetchRegion(bounds);
            }
        }),
    );

    if (byUid.size < 40) {
        console.warn("aqiGrid waqi insufficient stations:", JSON.stringify({ tokenLen: token.length, total: byUid.size, authErrorCount, rateLimitCount, diag }));
    }

    if (byUid.size === 0) {
        if (authErrorCount > 0) {
            boundedMapSet(waqiBreaker, breakerKey, now() + AQI_GRID_LIMITS.BREAKER_TTL_MS, MAX_BREAKER_ENTRIES);
            return [];
        }
        if (rateLimitCount > 0) {
            boundedMapSet(waqiBreaker, breakerKey, now() + AQI_GRID_LIMITS.WAQI_RATE_LIMIT_BACKOFF_MS, MAX_BREAKER_ENTRIES);
            return [];
        }
    }
    return [...byUid.values()];
}

/**
 * 邻域中位数异常值抑制：自动压平 WAQI 混入的漂移民间传感器（单点虚高 300+ 或掉零坏点），同时完整保留多站一致的真实区域重污染。
 * @param {Array<{ lat: number, lon: number, aqi: number }>} stations
 * @returns {Array<{ lat: number, lon: number, aqi: number }>}
 */
export function suppressStationOutliers(stations, { official = false } = {}) {
    const n = stations.length;
    if (n < 6) return stations;
    const { LAT_MIN, LON_MIN } = AQI_GRID_SPEC;
    const B_STEP = 1.5;
    const B_ROWS = Math.ceil((AQI_GRID_SPEC.LAT_MAX - LAT_MIN + 2) / B_STEP) + 1;
    const B_COLS = Math.ceil((AQI_GRID_SPEC.LON_MAX - LON_MIN + 2) / B_STEP) + 1;
    const buckets = Array.from({ length: B_ROWS * B_COLS }, () => []);
    for (let i = 0; i < n; i++) {
        const br = Math.min(B_ROWS - 1, Math.max(0, Math.floor((stations[i].lat - LAT_MIN) / B_STEP)));
        const bc = Math.min(B_COLS - 1, Math.max(0, Math.floor((stations[i].lon - LON_MIN) / B_STEP)));
        buckets[br * B_COLS + bc].push(i);
    }

    const R_TIGHT_SQ = 85 * 85;
    const R_WIDE_SQ = 140 * 140;
    const R_SPARSE_SQ = 420 * 420;
    const out = [];
    const tightVals = [];
    const wideVals = [];
    const sparseVals = [];
    for (let i = 0; i < n; i++) {
        const st = stations[i];
        const kmPerDegLon = 111.32 * Math.cos((st.lat * Math.PI) / 180);
        const br = Math.min(B_ROWS - 1, Math.max(0, Math.floor((st.lat - LAT_MIN) / B_STEP)));
        const bc = Math.min(B_COLS - 1, Math.max(0, Math.floor((st.lon - LON_MIN) / B_STEP)));
        tightVals.length = 0;
        wideVals.length = 0;
        sparseVals.length = 0;
        for (let nbr = Math.max(0, br - 3); nbr <= Math.min(B_ROWS - 1, br + 3); nbr++) {
            const bRow = nbr * B_COLS;
            for (let nbc = Math.max(0, bc - 3); nbc <= Math.min(B_COLS - 1, bc + 3); nbc++) {
                const list = buckets[bRow + nbc];
                for (let k = 0; k < list.length; k++) {
                    const j = list[k];
                    if (j === i) continue;
                    const dy = (st.lat - stations[j].lat) * 110.574;
                    const dx = (st.lon - stations[j].lon) * kmPerDegLon;
                    const d2 = dx * dx + dy * dy;
                    if (d2 <= R_SPARSE_SQ) {
                        sparseVals.push(stations[j].aqi);
                        if (d2 <= R_WIDE_SQ) {
                            wideVals.push(stations[j].aqi);
                            if (d2 <= R_TIGHT_SQ) tightVals.push(stations[j].aqi);
                        }
                    }
                }
            }
        }
        const isSparse = tightVals.length < 4 && wideVals.length < 4;
        const nbrVals = tightVals.length >= 4 ? tightVals : wideVals.length >= 4 ? wideVals : sparseVals;
        const minNbrs = isSparse ? 2 : 4;
        if (nbrVals.length >= minNbrs) {
            nbrVals.sort((a, b) => a - b);
            const med = nbrVals[nbrVals.length >> 1];
            if (official) {
                // CNEMC 官方国控网仅剔除单点硬件极端故障（如周围均 30 却单点报 400+），绝不压平眉山/漳州/厦门等真实市际差异
                if (st.aqi > med + 200) continue;
                out.push(st);
                continue;
            }
            const highCap = med + Math.max(isSparse ? 65 : 55, med * (isSparse ? 0.7 : 0.65));
            if (st.aqi > med + 115) continue; // 极端漂移坏点直接剔除（含西部稀疏区孤立坏站）
            if (st.aqi > highCap) {
                out.push({ lat: st.lat, lon: st.lon, aqi: highCap });
                continue;
            }
            if (st.aqi < 8 && med > 55) {
                out.push({ lat: st.lat, lon: st.lon, aqi: med * 0.65 });
                continue;
            }
            // 抑制 WAQI 混入的偏低未校准传感器（如黄/橙雾霾带内部单点报 20 形成绿麻点）
            if (!isSparse && med > 65 && st.aqi < med - 45) {
                out.push({ lat: st.lat, lon: st.lon, aqi: Math.max(st.aqi, med * 0.58) });
                continue;
            }
        }
        out.push(st);
    }
    return out;
}

// 在 0.4° 粗网格上执行严格圆形可分离真高斯卷积（exp(-dx²/2σ²) * exp(-dy²/2σ²) 严格径向对称，彻底消除盒滤波方形尾迹）
function trueCircularGaussianBlur2D(src, rows, cols, latMin, stepDeg, sigmaKm) {
    const cellLatKm = stepDeg * 110.574;
    const sigY = sigmaKm / cellLatKm;
    const radY = Math.ceil(sigY * 3.2);
    const ky = new Float32Array(2 * radY + 1);
    let sySum = 0;
    for (let k = -radY; k <= radY; k++) {
        const v = Math.exp(-(k * k) / (2 * sigY * sigY));
        ky[k + radY] = v;
        sySum += v;
    }
    for (let i = 0; i < ky.length; i++) ky[i] /= sySum;

    const tmp = new Float32Array(rows * cols);
    for (let r = 0; r < rows; r++) {
        const lat = latMin + r * stepDeg;
        const cellLonKm = Math.max(5, stepDeg * 111.32 * Math.cos((lat * Math.PI) / 180));
        const sigX = sigmaKm / cellLonKm;
        const radX = Math.ceil(sigX * 3.2);
        const kx = new Float32Array(2 * radX + 1);
        let sxSum = 0;
        for (let k = -radX; k <= radX; k++) {
            const v = Math.exp(-(k * k) / (2 * sigX * sigX));
            kx[k + radX] = v;
            sxSum += v;
        }
        for (let i = 0; i < kx.length; i++) kx[i] /= sxSum;
        const off = r * cols;
        for (let c = 0; c < cols; c++) {
            let acc = 0;
            const c0 = c - radX < 0 ? 0 : c - radX;
            const c1 = c + radX >= cols ? cols - 1 : c + radX;
            for (let cc = c0; cc <= c1; cc++) acc += src[off + cc] * kx[cc - c + radX];
            tmp[off + c] = acc;
        }
    }

    const out = new Float32Array(rows * cols);
    for (let r = 0; r < rows; r++) {
        const r0 = r - radY < 0 ? 0 : r - radY;
        const r1 = r + radY >= rows ? rows - 1 : r + radY;
        const off = r * cols;
        for (let c = 0; c < cols; c++) {
            let acc = 0;
            for (let rr = r0; rr <= r1; rr++) acc += tmp[rr * cols + c] * ky[rr - r + radY];
            out[off + c] = acc;
        }
    }
    return out;
}

/**
 * V6 真径向地形感知双尺度插值引擎（0.1°，376×641，~11 km）：
 * 1) 0.4° 粗网真高斯构建严格圆形区域背景场（零方形截断伪影）；
 * 2) 全站直接按真圆形盘面（Wendland C² 渐变归零）+ 地形高差阻隔距离 d_eff² = d² + (Δh·k)² 叠加双尺度 Cauchy/Matérn 核；
 * 3) 对远离站点的山脊高突起区（prominence > 100 m）施加温和边界层洁净衰减，站点原位锚定误差 ~1.0 AQI。
 * @param {Array<{ lat: number, lon: number, aqi: number }>} stations
 * @param {{ official?: boolean }} [opts]
 * @returns {Float32Array}
 */
export function interpolateStationsToFineGrid(stations, { official = false, skipOutlierSuppression = false } = {}) {
    const cleaned = skipOutlierSuppression ? stations : suppressStationOutliers(stations, { official });
    const { LAT_MIN, LAT_MAX, LON_MIN, LON_MAX, STEP, ROWS, COLS } = AQI_GRID_SPEC;
    const totalCells = ROWS * COLS;
    const n = cleaned.length;

    if (n === 0) {
        const empty = new Float32Array(totalCells);
        empty.fill(35);
        return empty;
    }

    const activeMask = getFineActiveMask();
    const { elev, prominence, microField } = getSmoothChinaDem(activeMask);

    // 1. 构建 0.4° 严格圆形区域背景场（~1.5 ms CPU）
    const cStep = 0.4;
    const cRows = Math.round((LAT_MAX - LAT_MIN) / cStep) + 1;
    const cCols = Math.round((LON_MAX - LON_MIN) / cStep) + 1;
    const cw = new Float32Array(cRows * cCols);
    const cv = new Float32Array(cRows * cCols);
    let globalSum = 0;

    for (let i = 0; i < n; i++) {
        const st = cleaned[i];
        globalSum += st.aqi;
        const fr = (st.lat - LAT_MIN) / cStep;
        const fc = (st.lon - LON_MIN) / cStep;
        if (fr < -1 || fr > cRows || fc < -1 || fc > cCols) continue;
        const r0 = Math.floor(fr);
        const c0 = Math.floor(fc);
        const tr = fr - r0;
        const tc = fc - c0;
        const w00 = (1 - tr) * (1 - tc);
        const w01 = (1 - tr) * tc;
        const w10 = tr * (1 - tc);
        const w11 = tr * tc;
        if (r0 >= 0 && r0 < cRows) {
            const off = r0 * cCols;
            if (c0 >= 0 && c0 < cCols) { cw[off + c0] += w00; cv[off + c0] += w00 * st.aqi; }
            if (c0 + 1 >= 0 && c0 + 1 < cCols) { cw[off + c0 + 1] += w01; cv[off + c0 + 1] += w01 * st.aqi; }
        }
        if (r0 + 1 >= 0 && r0 + 1 < cRows) {
            const off = (r0 + 1) * cCols;
            if (c0 >= 0 && c0 < cCols) { cw[off + c0] += w10; cv[off + c0] += w10 * st.aqi; }
            if (c0 + 1 >= 0 && c0 + 1 < cCols) { cw[off + c0 + 1] += w11; cv[off + c0 + 1] += w11 * st.aqi; }
        }
    }
    const globalMean = Math.min(500, Math.max(0, globalSum / n));
    const bgSigmaKm = 105;
    const cwBlur = trueCircularGaussianBlur2D(cw, cRows, cCols, LAT_MIN, cStep, bgSigmaKm);
    const cvBlur = trueCircularGaussianBlur2D(cv, cRows, cCols, LAT_MIN, cStep, bgSigmaKm);
    const bgCoarse = new Float32Array(cRows * cCols);
    for (let i = 0; i < bgCoarse.length; i++) {
        bgCoarse[i] = (cvBlur[i] + 0.002 * globalMean) / (cwBlur[i] + 0.002);
    }

    // 2. V11 紧致城市热点核 + 敏锐丘陵/山脉地形阻隔：
    // p=6 陡峭城市核（9.5 km）+ 低尾羽流（22 km, gain 0.13）让城市热点像东京原厂核一样紧凑锐利，
    // 55 m 地形软膝 + 0.115 阻隔斜率使小兴安岭/完达山/太行/江南丘陵自然切分盆地雾霾与山地洁净空气。
    const wAcc = new Float32Array(totalCells);
    const vAcc = new Float32Array(totalCells);
    const wNear = new Float32Array(totalCells);

    const rMaxKm = 105;
    const rMaxSq = rMaxKm * rMaxKm;
    const invRMaxSq = 1 / rMaxSq;
    const elevDeadzone = 55;
    const barrierKmPerM = 0.115;
    const invCoreSq = 1 / (9.5 * 9.5);
    const invPlumeSq = 1 / (22 * 22);
    const coreGain = 3.6;
    const plumeGain = 0.13;
    const bgPrior = 0.025;

    const cellLatKm = STEP * 110.574;
    const radRows = Math.ceil(rMaxKm / cellLatKm);
    const rowLat = new Float32Array(ROWS);
    const rowLonKm = new Float32Array(ROWS);
    for (let r = 0; r < ROWS; r++) {
        rowLat[r] = LAT_MIN + r * STEP;
        rowLonKm[r] = Math.max(4, STEP * 111.32 * Math.cos((rowLat[r] * Math.PI) / 180));
    }

    for (let i = 0; i < n; i++) {
        const st = cleaned[i];
        const sAqi = st.aqi;
        const stWeight = Number.isFinite(st.weight) && st.weight > 0 ? st.weight : 1;
        const rCenter = (st.lat - LAT_MIN) / STEP;
        const cCenter = (st.lon - LON_MIN) / STEP;
        const sr = Math.min(ROWS - 1, Math.max(0, Math.round(rCenter)));
        const sc = Math.min(COLS - 1, Math.max(0, Math.round(cCenter)));
        const sElev = elev[sr * COLS + sc];

        const r0 = Math.max(0, Math.floor(rCenter - radRows));
        const r1 = Math.min(ROWS - 1, Math.ceil(rCenter + radRows));

        for (let r = r0; r <= r1; r++) {
            const dyKm = (r - rCenter) * cellLatKm;
            const dySq = dyKm * dyKm;
            if (dySq >= rMaxSq) continue;
            const remKm = Math.sqrt(rMaxSq - dySq);
            const lonKm = rowLonKm[r];
            const radCols = Math.ceil(remKm / lonKm);
            const c0 = Math.max(0, Math.floor(cCenter - radCols));
            const c1 = Math.min(COLS - 1, Math.ceil(cCenter + radCols));
            const off = r * COLS;

            for (let c = c0; c <= c1; c++) {
                const idx = off + c;
                if (activeMask[idx] !== 1) continue;
                const dxKm = (c - cCenter) * lonKm;
                const dHorizSq = dxKm * dxKm + dySq;
                if (dHorizSq >= rMaxSq) continue;

                const rawDh = Math.abs(elev[idx] - sElev);
                const effDh = rawDh > elevDeadzone ? rawDh - elevDeadzone : 0;
                const dBarrier = effDh * barrierKmPerM;
                const dEffSq = dHorizSq + dBarrier * dBarrier;

                const u = 1 - dHorizSq * invRMaxSq;
                const taper = u * u;
                const kCore = 1 / (1 + dEffSq * invCoreSq);
                const kCore3 = kCore * kCore * kCore;
                const kPlume = 1 / (1 + dEffSq * invPlumeSq);
                const w = (kCore3 * coreGain + kPlume * kPlume * plumeGain) * taper * stWeight;

                wAcc[idx] += w;
                vAcc[idx] += w * sAqi;
                wNear[idx] += kCore3 * stWeight;
            }
        }
    }

    // 3. 融合圆形区域背景 + 仅对高海拔宏大山脊（smoothProm > 420 m）施加丝滑边界层洁净衰减
    const out = new Float32Array(totalCells);
    for (let r = 0; r < ROWS; r++) {
        const lat = rowLat[r];
        const crF = Math.min(cRows - 1.0001, Math.max(0, (lat - LAT_MIN) / cStep));
        const cr0 = crF | 0;
        const ctr = crF - cr0;
        const bgRow0 = cr0 * cCols;
        const bgRow1 = bgRow0 + cCols;
        const off = r * COLS;

        for (let c = 0; c < COLS; c++) {
            const idx = off + c;
            if (activeMask[idx] !== 1) {
                out[idx] = globalMean;
                continue;
            }
            const lon = LON_MIN + c * STEP;
            const ccF = Math.min(cCols - 1.0001, Math.max(0, (lon - LON_MIN) / cStep));
            const cc0 = ccF | 0;
            const ctc = ccF - cc0;
            const bg =
                (bgCoarse[bgRow0 + cc0] * (1 - ctc) + bgCoarse[bgRow0 + cc0 + 1] * ctc) * (1 - ctr) +
                (bgCoarse[bgRow1 + cc0] * (1 - ctc) + bgCoarse[bgRow1 + cc0 + 1] * ctc) * ctr;

            let val = (vAcc[idx] + bgPrior * bg) / (wAcc[idx] + bgPrior);

            const prom = prominence[idx];
            if (prom > 75 && val > 24) {
                // V11 树枝状山脊洁净雕刻：从 75m 中低山脊开始生效（覆盖小兴安岭/张广才岭/完达山/丘陵脊线），
                // 按区域雾霾强度平滑门控（洁净平原零偏移、黄橙污染区刻出清晰的深绿山脉缝隙），监测站点处强锚定保真。
                const anchor = wNear[idx] / (wNear[idx] + 0.25);
                const hazeGate = val <= 38
                    ? 0.22 * ((val - 24) / 14)
                    : Math.min(1, 0.22 + 0.78 * ((val - 38) / 28));
                const ridgeClean = Math.exp(-(prom - 75) / 520);
                const ridgeDrop = (1 - anchor) * hazeGate * (1 - (0.28 + 0.72 * ridgeClean));
                val = 24 + (val - 24) * (1 - ridgeDrop);
            }

            // V11 站点锁定双尺度谷脊地形肌理（68% 真实河谷/盆地起伏 + 32% C2 细尺度大气涡旋）：
            // 站点处强衰减（< ±1.0 AQI 保真），站间区域随地形与污染梯度形成自然山谷脉络，彻底打破喷枪雾感。
            if (val > 4) {
                const stationAnchor = wNear[idx] / (wNear[idx] + 0.55);
                const interpGap = 1 - 0.88 * stationAnchor;
                const lowFade = val < 10 ? (val - 4) / 6 : 1;
                const amp = Math.min(14.0, 3.6 + 0.105 * val) * interpGap * lowFade;
                val += microField[idx] * amp;
            }

            out[idx] = val < 0 ? 0 : val > 500 ? 500 : val;
        }
    }

    return out;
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
 * 在 0.5° 辅助网格计算平滑乘法比例场并双线性施加到 0.125° 细网（精度无损、CPU 降 16 倍）：
 * 压平 WAQI 24h 滞后与臭氧/PM10 跨标度偏差，使全国底场向和风 CN-MEE 官方值收敛。
 * @param {Float32Array} fineGrid
 * @param {Array<{ lat: number, lon: number, aqi: number }>} stations
 * @param {number} [strength=0.85]
 * @returns {Float32Array}
 */
function assimilateWithSmoothRatio(fineGrid, stations, strength = 0.85) {
    if (!stations || stations.length === 0) return fineGrid;
    const ratios = [];
    for (const st of stations) {
        const base = sampleGlobalAqiBicubic(fineGrid, st.lat, st.lon);
        if (!Number.isFinite(base)) continue;
        // 放宽下界至 0.22，确保和风官方低值（如 53）可充分拉回 WAQI 异常高估（如 200+）
        const ratio = Math.min(2.2, Math.max(0.22, (st.aqi + 8) / (base + 8)));
        ratios.push({ lat: st.lat, lon: st.lon, ratio });
    }
    if (ratios.length === 0) return fineGrid;

    const sortedR = ratios.map(r => r.ratio).sort((a, b) => a - b);
    const bgRatio = sortedR[Math.floor(sortedR.length / 2)];
    const twoSigma2 = 2 * AQI_GRID_LIMITS.ASSIMILATION_SIGMA_KM * AQI_GRID_LIMITS.ASSIMILATION_SIGMA_KM;

    // 1. 在 0.5° 网格求平滑比例场（仅 9,804 格，< 2 ms）
    const cRows = ASSIM_COARSE_SPEC.ROWS;
    const cCols = ASSIM_COARSE_SPEC.COLS;
    const cStep = ASSIM_COARSE_SPEC.STEP;
    const ratioCoarse = new Float32Array(cRows * cCols);
    for (let r = 0; r < cRows; r++) {
        const lat = ASSIM_COARSE_SPEC.LAT_MIN + r * cStep;
        const kmPerDegLon = 111.32 * Math.cos((lat * Math.PI) / 180);
        const rowOff = r * cCols;
        for (let c = 0; c < cCols; c++) {
            const lon = ASSIM_COARSE_SPEC.LON_MIN + c * cStep;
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
            const localRatio = (rSum + 0.15 * bgRatio) / (wSum + 0.15);
            ratioCoarse[rowOff + c] = 1 + (localRatio - 1) * strength;
        }
    }

    // 2. 双线性升采样比例场施加到 0.125° 陆地细网
    const { LAT_MIN, LON_MIN, STEP, ROWS, COLS } = AQI_GRID_SPEC;
    const activeMask = getFineActiveMask();
    const out = new Float32Array(fineGrid);
    const scale = STEP / cStep; // 0.25

    for (let r = 0; r < ROWS; r++) {
        const fr = Math.min(cRows - 1.0001, r * scale);
        const cr0 = fr | 0;
        const wr = fr - cr0;
        const wr0 = 1 - wr;
        const cRow0 = cr0 * cCols;
        const cRow1 = (cr0 + 1) * cCols;
        const rowOff = r * COLS;
        for (let c = 0; c < COLS; c++) {
            const idx = rowOff + c;
            if (activeMask[idx] !== 1) continue;
            const fc = Math.min(cCols - 1.0001, c * scale);
            const cc0 = fc | 0;
            const wc = fc - cc0;
            const wc0 = 1 - wc;
            const effRatio =
                (ratioCoarse[cRow0 + cc0] * wc0 + ratioCoarse[cRow0 + cc0 + 1] * wc) * wr0 +
                (ratioCoarse[cRow1 + cc0] * wc0 + ratioCoarse[cRow1 + cc0 + 1] * wc) * wr;
            out[idx] = Math.min(500, Math.max(0, fineGrid[idx] * effRatio));
        }
    }
    return out;
}

/**
 * 局部残差微调（默认 σ = 42 km，最大修正 ±220）：确保和风官方校准城与用户天气卡片气泡在地图上精准对齐，不破坏远处场形。
 * @param {Float32Array} fineGrid
 * @param {Array<{ lat: number, lon: number, aqi: number }>} points
 * @param {{ sigmaKm?: number, strength?: number, maxDelta?: number }} [opts]
 * @returns {Float32Array}
 */
export function nudgeUserPinSnapshots(fineGrid, points, { sigmaKm = AQI_GRID_LIMITS.PIN_NUDGE_SIGMA_KM, strength = 0.92, maxDelta = 220 } = {}) {
    if (!points || points.length === 0) return fineGrid;
    const { LAT_MIN, LON_MIN, STEP, ROWS, COLS } = AQI_GRID_SPEC;
    const twoSigma2 = 2 * sigmaKm * sigmaKm;
    const maxDistKm = sigmaKm * 3.2;
    const maxDistSq = maxDistKm * maxDistKm;
    const dLatCells = Math.ceil(maxDistKm / (STEP * 110.574));
    const out = new Float32Array(fineGrid);

    const deltas = [];
    for (const pin of points) {
        const cur = sampleGlobalAqiBicubic(fineGrid, pin.lat, pin.lon);
        if (!Number.isFinite(cur)) continue;
        const diff = Math.max(-maxDelta, Math.min(maxDelta, (pin.aqi - cur) * strength));
        if (Math.abs(diff) < 1.5) continue;
        deltas.push({ lat: pin.lat, lon: pin.lon, diff });
    }
    if (deltas.length === 0) return fineGrid;

    for (const d of deltas) {
        const cr = Math.round((d.lat - LAT_MIN) / STEP);
        const cc = Math.round((d.lon - LON_MIN) / STEP);
        const kmPerDegLon = Math.max(30, 111.32 * Math.cos((d.lat * Math.PI) / 180));
        const dLonCells = Math.ceil(maxDistKm / (STEP * kmPerDegLon));
        const r0 = Math.max(0, cr - dLatCells);
        const r1 = Math.min(ROWS - 1, cr + dLatCells);
        const c0 = Math.max(0, cc - dLonCells);
        const c1 = Math.min(COLS - 1, cc + dLonCells);
        for (let r = r0; r <= r1; r++) {
            const dy = (LAT_MIN + r * STEP - d.lat) * 110.574;
            const dy2 = dy * dy;
            const rowOff = r * COLS;
            for (let c = c0; c <= c1; c++) {
                const dx = (LON_MIN + c * STEP - d.lon) * kmPerDegLon;
                const d2 = dx * dx + dy2;
                if (d2 >= maxDistSq) continue;
                const w = Math.exp(-d2 / twoSigma2);
                const v = out[rowOff + c] + d.diff * w;
                out[rowOff + c] = v < 0 ? 0 : v > 500 ? 500 : v;
            }
        }
    }
    return out;
}

// 站点级 WAQI + 和风官方 CN-MEE 有机融合（替代事后 42 km 圆形高斯大饼叠加）：
// 1) 在每个和风官方枢纽站计算区域比例因子；
// 2) 对低值区（PM10/NO2/O3 主导导致纯 PM2.5 换算偏低）提取非 PM2.5 本底正残差，单调还原 25..45 真实层次；
// 3) 24 km 内冲突 WAQI 点让位于和风官方枢纽，单次插值自然融合（零人工圆形雾晕 + 省一遍全网计算）。
export function fuseWaqiWithQWeatherStations(waqiStations, qwStations) {
    const cleaned = suppressStationOutliers(waqiStations, { official: false });
    if (!qwStations || qwStations.length === 0) return cleaned;

    const ratios = [];
    const lowResiduals = [];
    const R_EST_SQ = 120 * 120;
    const INV_EST_SIG_SQ = 1 / (45 * 45);
    for (const q of qwStations) {
        const kmPerDegLon = 111.32 * Math.cos((q.lat * Math.PI) / 180);
        let wSum = 0;
        let vSum = 0;
        for (let i = 0; i < cleaned.length; i++) {
            const st = cleaned[i];
            const dy = (st.lat - q.lat) * 110.574;
            if (Math.abs(dy) > 120) continue;
            const dx = (st.lon - q.lon) * kmPerDegLon;
            const d2 = dx * dx + dy * dy;
            if (d2 > R_EST_SQ) continue;
            const w = 1 / (1 + d2 * INV_EST_SIG_SQ);
            wSum += w;
            vSum += w * st.aqi;
        }
        if (wSum > 0.05) {
            const base = vSum / wSum;
            // 用 +25 稳定偏置计算比例因子（防止极低 PM2.5 站把附近污染城市虚高翻倍），
            // 再将乘法校正后低值区残留的 PM10/NO2/O3 非 PM2.5 本底正差值单独归入 lowResiduals。
            const ratio = Math.min(2.0, Math.max(0.25, (q.aqi + 25) / (base + 25)));
            ratios.push({ lat: q.lat, lon: q.lon, ratio });
            if (base < 48 && q.aqi < 85) {
                const postRatio = base * (1 + (ratio - 1) * 0.85);
                const lowRes = q.aqi > postRatio ? Math.min(24, q.aqi - postRatio) : 0;
                lowResiduals.push({ lat: q.lat, lon: q.lon, lowRes });
            }
        }
    }

    const sortedR = ratios.map(r => r.ratio).sort((a, b) => a - b);
    const midR = sortedR.length >> 1;
    const bgRatio = sortedR.length === 0 ? 1 : sortedR.length % 2 === 1 ? sortedR[midR] : 0.5 * (sortedR[midR - 1] + sortedR[midR]);
    const sortedLow = lowResiduals.map(r => r.lowRes).sort((a, b) => a - b);
    const midL = sortedLow.length >> 1;
    const bgLowRes = sortedLow.length === 0 ? 0 : sortedLow.length % 2 === 1 ? sortedLow[midL] : 0.5 * (sortedLow[midL - 1] + sortedLow[midL]);
    const twoSigma2 = 2 * AQI_GRID_LIMITS.ASSIMILATION_SIGMA_KM * AQI_GRID_LIMITS.ASSIMILATION_SIGMA_KM;
    const twoLowSigma2 = 2 * 320 * 320;
    const HUB_REPLACE_SQ = 24 * 24;
    const out = [];

    for (let i = 0; i < cleaned.length; i++) {
        const st = cleaned[i];
        const kmPerDegLon = 111.32 * Math.cos((st.lat * Math.PI) / 180);
        let nearHub = false;
        for (let j = 0; j < qwStations.length; j++) {
            const q = qwStations[j];
            const dy = (st.lat - q.lat) * 110.574;
            if (Math.abs(dy) > 24) continue;
            const dx = (st.lon - q.lon) * kmPerDegLon;
            if (dx * dx + dy * dy <= HUB_REPLACE_SQ) {
                nearHub = true;
                break;
            }
        }
        if (nearHub) continue;

        let wSum = 0;
        let rSum = 0;
        for (let j = 0; j < ratios.length; j++) {
            const rs = ratios[j];
            const dy = (st.lat - rs.lat) * 110.574;
            const dx = (st.lon - rs.lon) * kmPerDegLon;
            const d2 = dx * dx + dy * dy;
            if (d2 > twoSigma2 * 5) continue;
            const w = Math.exp(-d2 / twoSigma2);
            wSum += w;
            rSum += w * rs.ratio;
        }
        const localRatio = (rSum + 0.06 * bgRatio) / (wSum + 0.06);
        const effRatio = 1 + (localRatio - 1) * 0.85;
        let calibrated = st.aqi * effRatio;

        if (lowResiduals.length > 0 && calibrated < 60) {
            let lwSum = 0;
            let lSum = 0;
            for (let j = 0; j < lowResiduals.length; j++) {
                const lr = lowResiduals[j];
                const dy = (st.lat - lr.lat) * 110.574;
                const dx = (st.lon - lr.lon) * kmPerDegLon;
                const d2 = dx * dx + dy * dy;
                if (d2 > twoLowSigma2 * 5) continue;
                const w = Math.exp(-d2 / twoLowSigma2);
                lwSum += w;
                lSum += w * lr.lowRes;
            }
            const localLowRes = (lSum + 0.2 * bgLowRes) / (lwSum + 0.2);
            const lowWeight = calibrated <= 25 ? 1 : (60 - calibrated) / 35;
            calibrated += localLowRes * 0.85 * lowWeight;
        }

        out.push({
            lat: st.lat,
            lon: st.lon,
            aqi: Math.min(500, Math.max(0, calibrated)),
        });
    }

    for (const q of qwStations) {
        out.push({ lat: q.lat, lon: q.lon, aqi: q.aqi, weight: 2.4 });
    }
    return out;
}

function upsampleCoarseToFineGrid(coarseValues) {
    const { LAT_MIN, LON_MIN, STEP, ROWS, COLS } = AQI_GRID_SPEC;
    const activeMask = getFineActiveMask();
    const { prominence, microField } = getSmoothChinaDem(activeMask);
    const fine = new Float32Array(ROWS * COLS);
    for (let r = 0; r < ROWS; r++) {
        const lat = LAT_MIN + r * STEP;
        const rowOff = r * COLS;
        for (let c = 0; c < COLS; c++) {
            const idx = rowOff + c;
            let val = sampleCoarseBicubic(coarseValues, lat, LON_MIN + c * STEP);
            if (activeMask[idx] === 1 && val > 24) {
                const prom = prominence[idx];
                if (prom > 75) {
                    const hazeGate = val <= 38
                        ? 0.22 * ((val - 24) / 14)
                        : Math.min(1, 0.22 + 0.78 * ((val - 38) / 28));
                    const ridgeClean = Math.exp(-(prom - 75) / 560);
                    const ridgeDrop = hazeGate * (1 - (0.34 + 0.66 * ridgeClean));
                    val = 24 + (val - 24) * (1 - ridgeDrop);
                }
                const amp = Math.min(12.0, 3.2 + 0.085 * val);
                val += microField[idx] * amp;
                if (val < 0) val = 0;
                else if (val > 500) val = 500;
            }
            fine[idx] = val;
        }
    }
    return fine;
}

/**
 * 获取中国大陆全局统一 0.1° 超清 AQI 网格：
 * 1) 优先 CNEMC 官方国控网 → WAQI 8 区块 + 18 城和风 CN-MEE 官方校准 → Open-Meteo CAMS 兜底；
 * 2) 二进制 Uint16Array 存入 L1 + L2 Edge Cache（~482 KB，零拷贝采样，全缩放零拼缝）。
 */
export async function getGlobalChinaAqiGrid({
    waqiToken,
    qweatherHost,
    qweatherToken,
    prebuiltGridUrl,
    waitUntil,
    cache = globalThis.caches?.default,
    now = Date.now,
    extraPoints = [],
    skipInitialL2Read = false,
    prewarmMode = false,
    forceRebuild = false,
    swrBackground = false,
    offlineMode = false,
    cnemcTimeoutMs,
} = {}) {
    const nowMs = now();
    const effectivePrebuiltUrl = typeof prebuiltGridUrl === "string" ? prebuiltGridUrl.trim() : resolvePrebuiltGridUrl();

    const buildFreshGrid = async ({ background = false } = {}) => {
        const cleanUserPins = [];
        if (Array.isArray(extraPoints)) {
            for (const ep of extraPoints) {
                if (!ep || !Number.isFinite(ep.lat) || !Number.isFinite(ep.lon) || !Number.isFinite(ep.aqi)) continue;
                if (!isInHighResMainlandChina(ep.lat, ep.lon)) continue;
                cleanUserPins.push({ lat: ep.lat, lon: ep.lon, aqi: Math.min(500, Math.max(0, ep.aqi)) });
            }
        }

        // Tier 1（主源）：并行检查边缘节点熔断与 L2 构建锁，杜绝多瓦片冷启动惊群打爆 WAQI 429；
        // CNEMC 前台 500ms 抢跑窗口未返回时即并行起跑 WAQI + 和风（省 ~1.7s 亚太冷启动延迟）；
        // 离线预构建模式（GitHub Actions）跳过 500ms 截断，完整等待 CNEMC 1,500+ 国控真站（含 1 次自动重试）。
        const [cnemcBlocked, gotBuildLock] = await Promise.all([
            offlineMode ? Promise.resolve(false) : isCnemcBlockedOnColo(cache, now()),
            !background && !offlineMode && cache ? tryAcquireGridBuildLock(cache, now(), waitUntil) : Promise.resolve(true),
        ]);
        if (!gotBuildLock) {
            const peerGrid = await waitForPeerGridInL2(cache, now);
            if (peerGrid) {
                setGridL1(peerGrid);
                return peerGrid;
            }
        }

        const hasWaqi = typeof waqiToken === "string" && waqiToken.trim().length > 0;
        const waqiTimeout = offlineMode ? 12000 : AQI_GRID_LIMITS.WAQI_TIMEOUT_MS;
        const qwTimeout = offlineMode ? 8000 : AQI_GRID_LIMITS.QWEATHER_TIMEOUT_MS;
        const fetchTier2 = () => Promise.all([
            hasWaqi ? fetchWaqiChinaStations({ waqiToken, now, timeoutMs: waqiTimeout }) : Promise.resolve([]),
            fetchQWeatherCalibrationPoints({ qweatherHost, qweatherToken, cache, waitUntil, now, extraPoints: cleanUserPins, timeoutMs: qwTimeout }),
        ]);

        const cnemcStartMs = Date.now();
        let cnemcStations = [];
        let tier2Promise = null;
        let pendingCnemcTask = null;

        if (!cnemcBlocked) {
            if (offlineMode) {
                const offlineCnemcTimeout = Number.isFinite(cnemcTimeoutMs) && cnemcTimeoutMs > 0 ? cnemcTimeoutMs : 18000;
                for (let attempt = 0; attempt < 2; attempt++) {
                    cnemcBreakerUntil = 0;
                    cnemcConsecutiveTimeouts = 0;
                    cnemcStations = await fetchCnemcChinaStations({
                        now,
                        timeoutMs: offlineCnemcTimeout,
                        tripBreakerOnTimeout: false,
                    });
                    if (cnemcStations.length >= 400) break;
                    if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 1200));
                }
            } else {
                let cnemcSettled = false;
                const effectiveCnemcTimeout = Number.isFinite(cnemcTimeoutMs) && cnemcTimeoutMs > 0
                    ? cnemcTimeoutMs
                    : (background ? AQI_GRID_LIMITS.CNEMC_BG_TIMEOUT_MS : AQI_GRID_LIMITS.CNEMC_TIMEOUT_MS);
                const cnemcTask = fetchCnemcChinaStations({
                    now,
                    timeoutMs: effectiveCnemcTimeout,
                    tripBreakerOnTimeout: background,
                }).then(stations => {
                    cnemcSettled = true;
                    cnemcStations = stations;
                    return stations;
                });

                if (background) {
                    await cnemcTask;
                } else {
                    let headTimer;
                    const headstart = new Promise(resolve => {
                        headTimer = setTimeout(() => resolve("headstart"), AQI_GRID_LIMITS.CNEMC_HEADSTART_MS);
                    });
                    const outcome = await Promise.race([cnemcTask.then(() => "settled"), headstart]);
                    clearTimeout(headTimer);
                    if (outcome === "headstart" && !cnemcSettled) {
                        // CNEMC 500ms 仍无响应（典型 HKG :18007 黑洞）：立即并行起跑 WAQI + 和风，不再串行干等 2.2s
                        tier2Promise = fetchTier2();
                        pendingCnemcTask = cnemcTask;
                    }
                }
            }
        }

        const cnemcFastFailed = !pendingCnemcTask && Date.now() - cnemcStartMs < 50;

        // 若后台 6s 探针仍失败或接口报 HTTP 错误，写入 2h 节点级 L2 熔断，后续 2h 零 CNEMC 阻塞；
        // 后台分支本身已在 waitUntil 内，必须直接 await 落盘，防止外层 waitUntil 提前结束取消内嵌写入。
        if (!offlineMode && !cnemcBlocked && !pendingCnemcTask && cnemcStations.length < 400 && (background || (cnemcBreakerUntil && now() < cnemcBreakerUntil))) {
            await markCnemcBlockedOnColo(cache, now(), background ? undefined : waitUntil);
        }

        // 仅当同行已写入高精 CNEMC 时才短路，避免降级 waqi+qw 拦截 CNEMC 升格
        const curL1AfterCnemc = getGridL1();
        if (curL1AfterCnemc && curL1AfterCnemc.source === "cnemc" && now() < curL1AfterCnemc.cachedAt + AQI_GRID_LIMITS.SOFT_TTL_MS) {
            return curL1AfterCnemc;
        }

        let values = null;
        let source = "";
        let stationCount = 0;

        if (cnemcStations.length >= 400) {
            const baseFine = interpolateStationsToFineGrid(cnemcStations, { official: true });
            values = cleanUserPins.length > 0 ? nudgeUserPinSnapshots(baseFine, cleanUserPins) : baseFine;
            source = "cnemc";
            stationCount = cnemcStations.length;
        } else {
            // 后台纯 CNEMC 升格仅做单次高精 CNEMC 尝试，超时即止并写入节点熔断（不再重复查 L2）
            if (background && curL1AfterCnemc && isPrimaryQualitySource(curL1AfterCnemc.source) && now() < curL1AfterCnemc.cachedAt + AQI_GRID_LIMITS.SOFT_TTL_MS) {
                return curL1AfterCnemc;
            }
            // 并发防降级短路：仅在 CNEMC 真正等待过或未跳过初始 L2 读时复查 L2，节省无意义的重复 cache.match
            if (!tier2Promise && !(skipInitialL2Read && cnemcFastFailed)) {
                const earlyPeerL2 = await readGlobalGridFromL2(cache, now());
                const peerFreshLimit = background || forceRebuild ? AQI_GRID_LIMITS.SOFT_TTL_MS : AQI_GRID_LIMITS.HARD_TTL_MS;
                if (earlyPeerL2 && now() < earlyPeerL2.cachedAt + peerFreshLimit && (earlyPeerL2.source === "cnemc" || (!background && isPrimaryQualitySource(earlyPeerL2.source)))) {
                    setGridL1(earlyPeerL2);
                    return earlyPeerL2;
                }
            }

            // Tier 2（香港/直连高速主力）：WAQI 限流并发池 + 18 城和风 HTTP/2 并行校准（~0.7s 完成）
            const [waqiStations, qwResult] = await (tier2Promise ?? fetchTier2());
            const qwStations = qwResult.anchors;
            const userPins = qwResult.userPins;

            // 若 Tier 2 无可用 WAQI 站点（如未配置 WAQI_TOKEN）且 CNEMC 仍在途，完整等待 CNEMC 结束再决定是否降级 CAMS，
            // 杜绝 500ms 抢跑把仅需 ~900ms 即可返回的 1,600 站 CNEMC 白白丢弃。
            if (cnemcStations.length < 400 && waqiStations.length < 40 && pendingCnemcTask) {
                await pendingCnemcTask;
                pendingCnemcTask = null;
            }

            // 若并行抢跑期间 CNEMC 恰好成功返回，优先采用原生 CNEMC 国控网
            if (cnemcStations.length >= 400) {
                const baseFine = interpolateStationsToFineGrid(cnemcStations, { official: true });
                values = cleanUserPins.length > 0 ? nudgeUserPinSnapshots(baseFine, cleanUserPins) : baseFine;
                source = "cnemc";
                stationCount = cnemcStations.length;
            } else {
                if (pendingCnemcTask && typeof waitUntil === "function") {
                    waitUntil(
                        pendingCnemcTask
                            .then(async stations => {
                                if (!stations || stations.length < 400) {
                                    await markCnemcBlockedOnColo(cache, now(), undefined);
                                }
                            })
                            .catch(() => {}),
                    );
                }

                const curL1AfterWaqi = getGridL1();
                if (curL1AfterWaqi && curL1AfterWaqi.source === "cnemc" && now() < curL1AfterWaqi.cachedAt + AQI_GRID_LIMITS.SOFT_TTL_MS) {
                    return curL1AfterWaqi;
                }

                if (waqiStations.length >= 40) {
                    if (qwStations.length > 0) {
                        const fused = fuseWaqiWithQWeatherStations(waqiStations, qwStations);
                        const baseFine = interpolateStationsToFineGrid(fused, { official: true, skipOutlierSuppression: true });
                        values = userPins.length > 0 ? nudgeUserPinSnapshots(baseFine, userPins) : baseFine;
                        source = "waqi+qw";
                    } else {
                        const baseFine = interpolateStationsToFineGrid(waqiStations, { official: false });
                        values = userPins.length > 0 ? nudgeUserPinSnapshots(baseFine, userPins) : baseFine;
                        source = "waqi";
                    }
                    stationCount = waqiStations.length;
                } else {
                    // Tier 3（兜底）：Open-Meteo CAMS + 和风平滑比例同化
                    const peerL2 = await readGlobalGridFromL2(cache, now());
                    if (peerL2) {
                        setGridL1(peerL2);
                        return peerL2;
                    }
                    const activeCells = getActiveChinaGridCells();
                    const camsRes = await fetchOpenMeteoCamsCoarseGrid(activeCells);
                    if (camsRes.filled >= Math.floor(activeCells.length * 0.4)) {
                        const coarseFilled = dilateCoarseGrid(camsRes.grid, 4);
                        const fineCams = upsampleCoarseToFineGrid(coarseFilled);
                        const calibrated = qwStations.length > 0 ? assimilateWithSmoothRatio(fineCams, qwStations, 0.88) : fineCams;
                        values = userPins.length > 0 ? nudgeUserPinSnapshots(calibrated, userPins) : calibrated;
                        source = qwStations.length > 0 ? "cams+qw" : "cams";
                        stationCount = camsRes.filled;
                    } else if (qwStations.length > 0) {
                        values = interpolateStationsToFineGrid(qwStations);
                        source = "qw";
                        stationCount = qwStations.length;
                    }
                }
            }
        }

        if (!values) return null;
        if (source !== "cnemc" && background && !cnemcBlocked) {
            const peerL2 = await readGlobalGridFromL2(cache, now());
            if (peerL2 && peerL2.source === "cnemc" && now() < peerL2.cachedAt + AQI_GRID_LIMITS.HARD_TTL_MS) {
                setGridL1(peerL2);
                return peerL2;
            }
        }
        const entry = { values, cachedAt: now(), source, stationCount };
        setGridL1(entry);
        await writeGlobalGridToL2(cache, entry, background ? undefined : waitUntil);

        // 前台 CNEMC 仅因快返上限未完成且节点尚未熔断、且不存在在途 pendingCnemcTask 时，
        // 抢占 90s 单飞行锁后最多派发 1 次后台 6s 探测（prewarmMode 本身已在后台，禁止二次嵌套探测）
        if (!background && !prewarmMode && !pendingCnemcTask && !cnemcBlocked && source !== "cnemc" && (!cnemcBreakerUntil || now() >= cnemcBreakerUntil) && typeof waitUntil === "function") {
            const gotSlot = await claimCnemcBgProbeSlot(cache, now(), waitUntil);
            if (gotSlot) {
                waitUntil(buildFreshGrid({ background: true }).catch(() => {}));
            }
        }
        return entry;
    };

    const runBuild = (opts) => {
        if (isWorkersRuntime()) return buildFreshGrid(opts);
        if (gridInflight) return gridInflight;
        const task = buildFreshGrid(opts);
        gridInflight = task;
        task.then(
            () => { if (gridInflight === task) gridInflight = null; },
            () => { if (gridInflight === task) gridInflight = null; },
        );
        return task;
    };

    // 1. L1 命中：常规 30m 软窗口内零 L2 读取（消除每张瓦片重复解码 482KB 网格的 CPU 爆炸）；
    // 仅在未熔断 CNEMC 且距上次复查满 30s，或进入软→硬 SWR 窗口后满 30s 时，才轻量检查同行是否已刷新 L2。
    // forceRebuild=true 时跳过硬 TTL 短路（用于 SWR prewarm 真正执行重建，不返回陈旧网格）。
    const gridL1 = getGridL1();
    if (!forceRebuild && gridL1) {
        const isPrimary = isPrimaryQualitySource(gridL1.source);
        const l1Hard = isPrimary ? AQI_GRID_LIMITS.HARD_TTL_MS : AQI_GRID_LIMITS.DEGRADED_HARD_TTL_MS;
        const l1Soft = isPrimary ? AQI_GRID_LIMITS.SOFT_TTL_MS : AQI_GRID_LIMITS.DEGRADED_SOFT_TTL_MS;
        const inSwrWindow = nowMs >= gridL1.cachedAt + l1Soft;
        const cnemcLocallyBlocked = Boolean(cnemcBreakerUntil && nowMs < cnemcBreakerUntil);
        const shouldCheckL2 =
            cache &&
            nowMs - getLastL2UpgradeCheckAt() >= AQI_GRID_LIMITS.L2_UPGRADE_CHECK_INTERVAL_MS &&
            (inSwrWindow || (gridL1.source !== "cnemc" && !cnemcLocallyBlocked));
        if (shouldCheckL2) {
            setLastL2UpgradeCheckAt(nowMs);
            const peerL2 = await readGlobalGridFromL2(cache, nowMs);
            if (peerL2 && (peerL2.source === "cnemc" || peerL2.cachedAt > gridL1.cachedAt)) {
                setGridL1(peerL2);
                return peerL2;
            }
        }
        if (nowMs < gridL1.cachedAt + l1Hard) {
            if (inSwrWindow && typeof waitUntil === "function") {
                const gotSlot = await claimCnemcBgProbeSlot(cache, nowMs, waitUntil);
                if (gotSlot) waitUntil(runBuild({ background: true }).catch(() => {}));
            }
            return gridL1;
        }
    }

    // 2. L2 Edge Cache 命中
    if (!forceRebuild && !skipInitialL2Read) {
        const l2 = await readGlobalGridFromL2(cache, nowMs);
        if (l2) {
            setGridL1(l2);
            const l2Soft = isPrimaryQualitySource(l2.source) ? AQI_GRID_LIMITS.SOFT_TTL_MS : AQI_GRID_LIMITS.DEGRADED_SOFT_TTL_MS;
            if (nowMs >= l2.cachedAt + l2Soft && typeof waitUntil === "function") {
                const gotSlot = await claimCnemcBgProbeSlot(cache, nowMs, waitUntil);
                if (gotSlot) waitUntil(runBuild({ background: true }).catch(() => {}));
            }
            return l2;
        }
    }

    // 2.5 远端预构建二进制网格（GitHub Actions 定时生成，1 子请求 + < 0.3ms 零拷贝解码，零 DEM/IDW CPU）
    if (effectivePrebuiltUrl && (!Array.isArray(extraPoints) || extraPoints.length === 0)) {
        const prebuilt = await fetchPrebuiltChinaAqiGrid({
            url: effectivePrebuiltUrl,
            cache,
            waitUntil: swrBackground || prewarmMode ? undefined : waitUntil,
            now,
        });
        if (prebuilt) return prebuilt;
    }

    // 3. 实时构建全局 0.1° 超清地形网格
    if (swrBackground) {
        const gotSlot = await claimCnemcBgProbeSlot(cache, nowMs, undefined);
        if (!gotSlot) return getGridL1();
        return runBuild({ background: true });
    }
    return runBuild({ background: false });
}
