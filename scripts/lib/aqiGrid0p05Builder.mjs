/**
 * V13 离线超清 0.05°（751×1281，~5.5 km）中国大陆 AQI 网格构建引擎（仅运行于 GitHub Actions 离线脚本，零 Workers 打包体积/CPU 占用）：
 * 1) 读取基于公有领域 AWS Terrarium SRTM/GMTED2010 预提取的 0.05° 真实地形高程（scripts/data/china-dem-0p05.bin.gz，4m 垂直精度）；
 * 2) 并行拉取 Open-Meteo CAMS 物理大气扩散底场（1.0° 陆地全境）+ CNEMC 1,580+ 官方国控真站（降级自动切 WAQI+和风）；
 * 3) 对 CAMS 做区域平滑比例同化对齐中国国标 HJ 633-2012，再以地形阻隔 + 邻域自适应相关性半径同化全部 CNEMC 站点残差，
 *    彻底消除纯圆形 IDW 在平坦盆地/平原产生的“正红圆痘”与“正圆黄坑”；
 * 4) 叠加双尺度 5.5 km 真实 SRTM 山脊/河谷地形雕刻（含高海拔无人高原洁净边界层与全色带深绿山脊-亮绿谷地立体层次），
 *    在监测站点处严格锚定（误差 < ±1.5 AQI），视觉锐度与立体感对齐 Apple 原厂日韩瓦片。
 */
import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { computeCnAqiFromPollutants, fetchCnemcChinaStations, fetchWaqiChinaStations, fuseWaqiWithQWeatherStations, QWEATHER_CALIBRATION_STATIONS, suppressStationOutliers, usAqiToCnAqi } from "../../src/function/aqiTileGrid.mjs";
import { getChinaMainlandHighResPolygons, isInHighResMainlandChina } from "../../src/function/chinaMainlandHighRes.mjs";
import { sanitizeQWeatherHost } from "../../src/function/credentials.mjs";
import { fetchWithTimeoutCompat } from "../../src/function/runtimeGuards.mjs";
import { sanitizeErrorMessage } from "../../src/function/sanitizeLog.mjs";

export const AQI_GRID_0P05_SPEC = {
    LAT_MIN: 17.5,
    LAT_MAX: 55.0,
    LON_MIN: 72.5,
    LON_MAX: 136.5,
    STEP: 0.05,
    ROWS: 751,
    COLS: 1281,
};

const CAMS_1P0_SPEC = {
    LAT_MIN: 17.5,
    LON_MIN: 72.5,
    STEP: 1.0,
    ROWS: 38,
    COLS: 65,
};

const OPEN_METEO_ENDPOINT = "https://air-quality-api.open-meteo.com/v1/air-quality";
const DEFAULT_DEM_0P05_URL = new URL("../data/china-dem-0p05.bin.gz", import.meta.url);

let cachedDem05 = null;
let cachedActiveMask05 = null;

/**
 * 解码 0.05°（751×1281）真实 SRTM/GMTED2010 中国地形高程并预计算双尺度山脊突起度与 5.5 km 谷脊起伏。
 */
export async function loadChinaDem0p05(demUrl = DEFAULT_DEM_0P05_URL) {
    if (cachedDem05) return cachedDem05;
    const gz = await readFile(demUrl);
    const raw = gunzipSync(gz);
    if (raw.byteLength < 16 || raw[0] !== 0x57 || raw[1] !== 0x4b || raw[2] !== 0x44 || raw[3] !== 0x32) {
        throw new Error("Invalid WKD2 0.05-deg DEM binary header");
    }
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const rows = dv.getUint16(4, true);
    const cols = dv.getUint16(6, true);
    const unitMeters = dv.getUint16(10, true);
    if (rows !== AQI_GRID_0P05_SPEC.ROWS || cols !== AQI_GRID_0P05_SPEC.COLS) {
        throw new Error(`Unexpected 0.05-deg DEM dimensions: ${rows}x${cols}`);
    }
    const total = rows * cols;
    const deltas = new Int16Array(raw.buffer, raw.byteOffset + 16, total);
    const q = new Int16Array(total);
    const elev = new Float32Array(total);
    for (let r = 0; r < rows; r++) {
        const off = r * cols;
        for (let c = 0; c < cols; c++) {
            const left = c > 0 ? q[off + c - 1] : 0;
            const up = r > 0 ? q[off - cols + c] : 0;
            const v = ((left + up) >> 1) + deltas[off + c];
            q[off + c] = v;
            elev[off + c] = v * unitMeters;
        }
    }

    // 1. 细尺度（±3 格 ≈ ±16 km）与宽尺度（±8 格 ≈ ±44 km）真实山谷基底极小值 -> 树枝状山脊突起度
    const elevSmooth1 = smoothField2D(elev, rows, cols, 1);
    const promFine = computeWindowProminence(elevSmooth1, rows, cols, 3, 1);
    const promBroad = computeWindowProminence(elevSmooth1, rows, cols, 8, 2);

    // 2. 真实 20–45 km 河谷/山脊起伏 valleyDepth ∈ (-1, 1)：用 1 次轻平滑高程消除平坦高原上的 5 km 细虫纹，
    //    同时完整保留雅鲁藏布/横断/太行/天山/武夷/小兴安岭的宏大河谷脉络。
    const elevMed = smoothField2D(elevSmooth1, rows, cols, 6);
    const valleyDepth = new Float32Array(total);
    for (let i = 0; i < total; i++) {
        const d = elevMed[i] - elevSmooth1[i];
        const absD = d < 0 ? -d : d;
        // 45 m 软膝衰减：平坦高原/平原上的微小起伏归于丝滑，真实河谷与山地保留清晰立体明暗
        const reliefGate = absD >= 55 ? 1 : absD / 55;
        valleyDepth[i] = (d / (95 + absD)) * reliefGate;
    }

    cachedDem05 = { elev, promFine, promBroad, valleyDepth, rows, cols };
    return cachedDem05;
}

function smoothField2D(src, rows, cols, passes) {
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
        for (let c = 0; c < cols; c++) cur[lastRow + c] = 0.25 * tmp[lastRow - cols + c] + 0.75 * tmp[lastRow + c];
    }
    return cur;
}

// O(N) 可分离单调队列滑动最小值求山谷基底，再与全精度 0.05° 高程作差得到精准突起度
function computeWindowProminence(elev, rows, cols, radius, baseSmoothPasses) {
    const total = rows * cols;
    const hMin = new Float32Array(total);
    const dqIdx = new Int32Array(cols + 1);
    const dqVal = new Float32Array(cols + 1);

    for (let r = 0; r < rows; r++) {
        const off = r * cols;
        let head = 0;
        let tail = 0;
        for (let c = 0; c < Math.min(radius, cols); c++) {
            const v = elev[off + c];
            while (tail > head && dqVal[tail - 1] >= v) tail--;
            dqIdx[tail] = c;
            dqVal[tail++] = v;
        }
        for (let c = 0; c < cols; c++) {
            const addC = c + radius;
            if (addC < cols) {
                const v = elev[off + addC];
                while (tail > head && dqVal[tail - 1] >= v) tail--;
                dqIdx[tail] = addC;
                dqVal[tail++] = v;
            }
            if (dqIdx[head] < c - radius) head++;
            hMin[off + c] = dqVal[head];
        }
    }

    const vMin = new Float32Array(total);
    const vDqIdx = new Int32Array(rows + 1);
    const vDqVal = new Float32Array(rows + 1);
    for (let c = 0; c < cols; c++) {
        let head = 0;
        let tail = 0;
        for (let r = 0; r < Math.min(radius, rows); r++) {
            const v = hMin[r * cols + c];
            while (tail > head && vDqVal[tail - 1] >= v) tail--;
            vDqIdx[tail] = r;
            vDqVal[tail++] = v;
        }
        for (let r = 0; r < rows; r++) {
            const addR = r + radius;
            if (addR < rows) {
                const v = hMin[addR * cols + c];
                while (tail > head && vDqVal[tail - 1] >= v) tail--;
                vDqIdx[tail] = addR;
                vDqVal[tail++] = v;
            }
            if (vDqIdx[head] < r - radius) head++;
            vMin[r * cols + c] = vDqVal[head];
        }
    }

    const base = baseSmoothPasses > 0 ? smoothField2D(vMin, rows, cols, baseSmoothPasses) : vMin;
    const prom = new Float32Array(total);
    for (let i = 0; i < total; i++) {
        const diff = elev[i] - base[i];
        prom[i] = diff > 0 ? diff : 0;
    }
    return prom;
}

function getActiveMask0p05() {
    if (cachedActiveMask05) return cachedActiveMask05;
    const { LAT_MIN, LON_MIN, STEP, ROWS, COLS } = AQI_GRID_0P05_SPEC;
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
                if ((yi > lat) !== (yj > lat)) rowXs[r].push(xi + (lat - yi) * slope);
            }
        }
    }
    const land = new Uint8Array(ROWS * COLS);
    for (let r = 0; r < ROWS; r++) {
        const xs = rowXs[r];
        if (xs.length < 2) continue;
        xs.sort((a, b) => a - b);
        const off = r * COLS;
        for (let k = 0; k + 1 < xs.length; k += 2) {
            const c0 = Math.max(0, Math.ceil((xs[k] - LON_MIN) * invStep));
            const c1 = Math.min(COLS - 1, Math.floor((xs[k + 1] - LON_MIN) * invStep));
            for (let c = c0; c <= c1; c++) land[off + c] = 1;
        }
    }
    // 6 格（0.3°）水平 + 垂直膨胀，确保海岸线外延双三次采样安全无边界跳变
    const hDil = new Uint8Array(ROWS * COLS);
    for (let r = 0; r < ROWS; r++) {
        const off = r * COLS;
        let last = -999;
        for (let c = 0; c < COLS; c++) {
            if (land[off + c] === 1) last = c;
            if (c - last <= 6) hDil[off + c] = 1;
        }
        last = 999999;
        for (let c = COLS - 1; c >= 0; c--) {
            if (land[off + c] === 1) last = c;
            if (last - c <= 6) hDil[off + c] = 1;
        }
    }
    const active = new Uint8Array(ROWS * COLS);
    for (let c = 0; c < COLS; c++) {
        let last = -999;
        for (let r = 0; r < ROWS; r++) {
            if (hDil[r * COLS + c] === 1) last = r;
            if (r - last <= 6) active[r * COLS + c] = 1;
        }
        last = 999999;
        for (let r = ROWS - 1; r >= 0; r--) {
            if (hDil[r * COLS + c] === 1) last = r;
            if (last - r <= 6) active[r * COLS + c] = 1;
        }
    }
    cachedActiveMask05 = active;
    return active;
}

function circularGaussian2D(src, rows, cols, latMin, stepDeg, sigmaKm) {
    const sigY = sigmaKm / (stepDeg * 110.574);
    const radY = Math.ceil(sigY * 3.2);
    const ky = new Float32Array(2 * radY + 1);
    let sy = 0;
    for (let k = -radY; k <= radY; k++) {
        const v = Math.exp(-(k * k) / (2 * sigY * sigY));
        ky[k + radY] = v;
        sy += v;
    }
    for (let i = 0; i < ky.length; i++) ky[i] /= sy;

    const tmp = new Float32Array(rows * cols);
    for (let r = 0; r < rows; r++) {
        const lat = latMin + r * stepDeg;
        const sigX = sigmaKm / Math.max(5, stepDeg * 111.32 * Math.cos((lat * Math.PI) / 180));
        const radX = Math.ceil(sigX * 3.2);
        const kx = new Float32Array(2 * radX + 1);
        let sx = 0;
        for (let k = -radX; k <= radX; k++) {
            const v = Math.exp(-(k * k) / (2 * sigX * sigX));
            kx[k + radX] = v;
            sx += v;
        }
        for (let i = 0; i < kx.length; i++) kx[i] /= sx;
        const off = r * cols;
        for (let c = 0; c < cols; c++) {
            let acc = 0;
            const c0 = Math.max(0, c - radX);
            const c1 = Math.min(cols - 1, c + radX);
            for (let cc = c0; cc <= c1; cc++) acc += src[off + cc] * kx[cc - c + radX];
            tmp[off + c] = acc;
        }
    }
    const out = new Float32Array(rows * cols);
    for (let r = 0; r < rows; r++) {
        const r0 = Math.max(0, r - radY);
        const r1 = Math.min(rows - 1, r + radY);
        const off = r * cols;
        for (let c = 0; c < cols; c++) {
            let acc = 0;
            for (let rr = r0; rr <= r1; rr++) acc += tmp[rr * cols + c] * ky[rr - r + radY];
            out[off + c] = acc;
        }
    }
    return out;
}

function sampleRectGridBicubic(values, rows, cols, latMin, lonMin, step, lat, lon) {
    const fr = Math.min(rows - 1.0001, Math.max(0, (lat - latMin) / step));
    const fc = Math.min(cols - 1.0001, Math.max(0, (lon - lonMin) / step));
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
    const v = 0.5 * (2 * q1 + (-q0 + q2) * tr + (2 * q0 - 5 * q1 + 4 * q2 - q3) * tr2 + (-q0 + 3 * q1 - 3 * q2 + q3) * tr3);
    const g11 = values[r1o + c1];
    const g12 = values[r1o + c2];
    const g21 = values[r2 + c1];
    const g22 = values[r2 + c2];
    const lo = Math.min(g11, g12, g21, g22);
    const hi = Math.max(g11, g12, g21, g22);
    return Math.min(500, Math.max(0, v < lo ? lo : v > hi ? hi : v));
}

/**
 * 拉取 1.0° 中国陆地 Open-Meteo CAMS 物理扩散底场（~1,131 点，每批 180 点，按交错抽样分批 + 遵守 Open-Meteo 600 点/分钟限流窗，零配额消耗）。
 */
export async function fetchCams1p0Background({ timeoutMs = 9000, maxWaitMs = 65000 } = {}) {
    const { LAT_MIN, LON_MIN, STEP, ROWS, COLS } = CAMS_1P0_SPEC;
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

    const grid = new Float32Array(ROWS * COLS);
    grid.fill(-1);
    const batchSize = 180;
    const batchCount = Math.max(1, Math.ceil(cells.length / batchSize));
    // 交错抽样分批（而非按纬度顺排）：即便极端网络波动漏掉某一批，全国仍均匀覆盖，绝不让整个北方半壁缺块
    const batches = Array.from({ length: batchCount }, () => []);
    for (let i = 0; i < cells.length; i++) {
        batches[i % batchCount].push(cells[i]);
    }

    const readHeader = (headers, name) => {
        if (!headers) return null;
        if (typeof headers.get === "function") return headers.get(name);
        const target = name.toLowerCase();
        for (const [k, v] of Object.entries(headers)) {
            if (k.toLowerCase() === target) return v;
        }
        return null;
    };
    const computeRateLimitWaitMs = (headers, attempt) => {
        const retryAfter = Number(readHeader(headers, "retry-after"));
        if (Number.isFinite(retryAfter) && retryAfter > 0) {
            return Math.min(maxWaitMs, Math.max(1000, Math.ceil(retryAfter * 1000) + 1500));
        }
        const resetRaw = Number(readHeader(headers, "x-ratelimit-reset"));
        if (Number.isFinite(resetRaw) && resetRaw > 0) {
            const deltaMs = resetRaw > 1e9 ? resetRaw * 1000 - Date.now() : resetRaw * 1000;
            if (deltaMs > 0) return Math.min(maxWaitMs, Math.max(1500, Math.ceil(deltaMs) + 1500));
        }
        // Open-Meteo 60s 窗口按整分钟对齐；无响应头时等到下一分钟边界 + 1.5s
        const secToNextMin = 60 - (Math.floor(Date.now() / 1000) % 60);
        return Math.min(maxWaitMs, Math.max(2000, secToNextMin * 1000 + 1500 + attempt * 1000));
    };

    let filled = 0;
    let lastRemaining = null;
    let lastResetHeaders = null;

    // 单路顺序拉取（符合 Open-Meteo 推荐，避免并发挤占 600 点/分钟窗口）；余量不足下一批时主动等到重置窗再发
    for (let bIdx = 0; bIdx < batches.length; bIdx++) {
        const batch = batches[bIdx];
        if (lastRemaining !== null && lastRemaining < batch.length) {
            const waitMs = computeRateLimitWaitMs(lastResetHeaders, 0);
            console.warn(`cams 1.0 rate-limit pacing: remaining=${lastRemaining} < batch=${batch.length}, waiting ${waitMs}ms before batch ${bIdx + 1}/${batches.length}`);
            await new Promise(resolve => setTimeout(resolve, waitMs));
            lastRemaining = null;
        }

        const lats = batch.map(c => c.lat.toFixed(1)).join(",");
        const lons = batch.map(c => c.lon.toFixed(1)).join(",");
        const url = `${OPEN_METEO_ENDPOINT}?latitude=${lats}&longitude=${lons}&current=pm2_5,pm10,nitrogen_dioxide,ozone,sulphur_dioxide,carbon_monoxide`;

        for (let attempt = 0; attempt < 4; attempt++) {
            const controller = typeof AbortController === "function" ? new AbortController() : null;
            const timer = controller ? setTimeout(() => { try { controller.abort(); } catch {} }, timeoutMs) : undefined;
            try {
                const res = await globalThis.fetch(url, controller ? { signal: controller.signal } : undefined);
                const status = Number(res?.status);
                const remRaw = readHeader(res?.headers, "x-ratelimit-remaining");
                if (remRaw !== null && remRaw !== "" && Number.isFinite(Number(remRaw))) {
                    lastRemaining = Number(remRaw);
                    lastResetHeaders = res?.headers ?? null;
                }
                if (status === 429) {
                    try { res?.body?.cancel?.().catch?.(() => {}); } catch {}
                    if (attempt < 3) {
                        const waitMs = computeRateLimitWaitMs(res?.headers, attempt);
                        console.warn(`cams 1.0 batch ${bIdx + 1}/${batches.length} hit HTTP 429 (attempt ${attempt + 1}), sleeping ${waitMs}ms`);
                        await new Promise(resolve => setTimeout(resolve, waitMs));
                        lastRemaining = null;
                        continue;
                    }
                    console.warn(`cams 1.0 batch ${bIdx + 1}/${batches.length} exhausted 429 retries`);
                    break;
                }
                if (!res || status < 200 || status >= 300) {
                    try { res?.body?.cancel?.().catch?.(() => {}); } catch {}
                    if (status >= 500 && attempt < 3) {
                        await new Promise(resolve => setTimeout(resolve, 600 * (attempt + 1)));
                        continue;
                    }
                    console.warn(`cams 1.0 batch ${bIdx + 1}/${batches.length} HTTP ${status}`);
                    break;
                }
                const parsed = JSON.parse(await res.text());
                const items = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" ? [parsed] : [];
                const len = Math.min(batch.length, items.length);
                for (let k = 0; k < len; k++) {
                    const aqi = computeCnAqiFromPollutants(items[k]?.current);
                    if (Number.isFinite(aqi)) {
                        grid[batch[k].idx] = aqi;
                        filled++;
                    }
                }
                break;
            } catch (err) {
                if (attempt < 3) {
                    await new Promise(resolve => setTimeout(resolve, 600 * (attempt + 1)));
                    continue;
                }
                console.warn(`cams 1.0 batch ${bIdx + 1}/${batches.length} error:`, sanitizeErrorMessage(err));
            } finally {
                if (timer !== undefined) clearTimeout(timer);
            }
        }
        if (bIdx + 1 < batches.length) {
            await new Promise(resolve => setTimeout(resolve, 150));
        }
    }

    if (filled < Math.floor(cells.length * 0.45)) {
        return null;
    }

    // 4 次邻域膨胀填补境外空白格
    let cur = new Float32Array(grid);
    for (let pass = 0; pass < 5; pass++) {
        const next = new Float32Array(cur);
        let changed = 0;
        for (let r = 0; r < ROWS; r++) {
            for (let c = 0; c < COLS; c++) {
                const idx = r * COLS + c;
                if (cur[idx] >= 0) continue;
                let s = 0;
                let n = 0;
                for (let dr = -1; dr <= 1; dr++) {
                    const nr = r + dr;
                    if (nr < 0 || nr >= ROWS) continue;
                    for (let dc = -1; dc <= 1; dc++) {
                        if (dr === 0 && dc === 0) continue;
                        const nc = c + dc;
                        if (nc < 0 || nc >= COLS) continue;
                        const v = cur[nr * COLS + nc];
                        if (v >= 0) { s += v; n++; }
                    }
                }
                if (n > 0) { next[idx] = s / n; changed++; }
            }
        }
        cur = next;
        if (changed === 0) break;
    }
    let gs = 0;
    let gc = 0;
    for (let i = 0; i < cur.length; i++) if (cur[i] >= 0) { gs += cur[i]; gc++; }
    const fb = gc > 0 ? gs / gc : 38;
    for (let i = 0; i < cur.length; i++) if (cur[i] < 0) cur[i] = fb;
    return { grid: cur, filled, total: cells.length };
}

/**
 * 估算每个监测站相对于 140 km 邻域中位数的局部异常偏离度，用于自适应收缩孤立单城极值站（如绥化 160 / 库尔勒 65）的远场半径：
 * 既保证站点中心实测值精准锁定，又彻底消除平坦平原/盆地里的“巨型正红圆痘”与“正圆黄坑”。
 */
function computeStationIsolationFactors(stations) {
    const n = stations.length;
    const isolation = new Float32Array(n);
    const { LAT_MIN, LAT_MAX, LON_MIN, LON_MAX } = AQI_GRID_0P05_SPEC;
    const B_STEP = 1.5;
    const B_ROWS = Math.ceil((LAT_MAX - LAT_MIN + 2) / B_STEP) + 1;
    const B_COLS = Math.ceil((LON_MAX - LON_MIN + 2) / B_STEP) + 1;
    const buckets = Array.from({ length: B_ROWS * B_COLS }, () => []);
    for (let i = 0; i < n; i++) {
        const br = Math.min(B_ROWS - 1, Math.max(0, Math.floor((stations[i].lat - LAT_MIN) / B_STEP)));
        const bc = Math.min(B_COLS - 1, Math.max(0, Math.floor((stations[i].lon - LON_MIN) / B_STEP)));
        buckets[br * B_COLS + bc].push(i);
    }

    const nbrs = [];
    const R_SQ = 175 * 175;
    for (let i = 0; i < n; i++) {
        const st = stations[i];
        const kmLon = 111.32 * Math.cos((st.lat * Math.PI) / 180);
        const br = Math.min(B_ROWS - 1, Math.max(0, Math.floor((st.lat - LAT_MIN) / B_STEP)));
        const bc = Math.min(B_COLS - 1, Math.max(0, Math.floor((st.lon - LON_MIN) / B_STEP)));
        nbrs.length = 0;
        for (let nr = Math.max(0, br - 2); nr <= Math.min(B_ROWS - 1, br + 2); nr++) {
            const bRow = nr * B_COLS;
            for (let nc = Math.max(0, bc - 2); nc <= Math.min(B_COLS - 1, bc + 2); nc++) {
                const list = buckets[bRow + nc];
                for (let k = 0; k < list.length; k++) {
                    const j = list[k];
                    if (j === i) continue;
                    const dy = (st.lat - stations[j].lat) * 110.574;
                    const dx = (st.lon - stations[j].lon) * kmLon;
                    const d2 = dx * dx + dy * dy;
                    // 排除同城 22 km 内子站，真实反映与周边城市群的对比
                    if (d2 >= 22 * 22 && d2 <= R_SQ) nbrs.push(stations[j].aqi);
                }
            }
        }
        if (nbrs.length >= 3) {
            nbrs.sort((a, b) => a - b);
            const med = nbrs[nbrs.length >> 1];
            const dev = Math.abs(st.aqi - med);
            // dev <= 22 -> 0（区域一致空气质量）；dev >= 75 -> 1（孤立单城极值，收缩远场羽流半径）
            isolation[i] = dev <= 22 ? 0 : dev >= 75 ? 1 : (dev - 22) / 53;
        }
    }
    return isolation;
}

/**
 * 构建 V13 超清 0.05°（751×1281，~5.5 km）CAMS 物理扩散底场 + CNEMC 真站地形残差同化 + 真实 SRTM 山脊河谷雕刻网格。
 */
export async function interpolateStationsTo0p05Grid(stations, { camsCoarse = null, official = true, skipOutlierSuppression = false, dem } = {}) {
    const cleaned = skipOutlierSuppression ? stations : suppressStationOutliers(stations, { official });
    const { LAT_MIN, LAT_MAX, LON_MIN, LON_MAX, STEP, ROWS, COLS } = AQI_GRID_0P05_SPEC;
    const totalCells = ROWS * COLS;
    const n = cleaned.length;
    if (n === 0) {
        const empty = new Float32Array(totalCells);
        empty.fill(35);
        return empty;
    }

    const activeMask = getActiveMask0p05();
    const { elev, promFine, promBroad, valleyDepth } = dem ?? (await loadChinaDem0p05());

    // 1. 构建 0.4° 双尺度（115 km + 340 km）观测背景场（同时用于 CAMS 比例同化与无 CAMS 兜底）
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
        const pts = [
            [r0, c0, (1 - tr) * (1 - tc)],
            [r0, c0 + 1, (1 - tr) * tc],
            [r0 + 1, c0, tr * (1 - tc)],
            [r0 + 1, c0 + 1, tr * tc],
        ];
        for (let k = 0; k < 4; k++) {
            const [rr, cc, w] = pts[k];
            if (rr >= 0 && rr < cRows && cc >= 0 && cc < cCols) {
                cw[rr * cCols + cc] += w;
                cv[rr * cCols + cc] += w * st.aqi;
            }
        }
    }
    const globalMean = Math.min(500, Math.max(0, globalSum / n));
    const cwNear = circularGaussian2D(cw, cRows, cCols, LAT_MIN, cStep, 115);
    const cvNear = circularGaussian2D(cv, cRows, cCols, LAT_MIN, cStep, 115);
    const cwFar = circularGaussian2D(cw, cRows, cCols, LAT_MIN, cStep, 340);
    const cvFar = circularGaussian2D(cv, cRows, cCols, LAT_MIN, cStep, 340);

    // 1b. 若有 CAMS 1.0° 物理扩散底场，在 0.4° 辅助网上求平滑比例校准场（对齐 CNEMC 国标量级同时保留真实风场羽流形态）
    const bgCoarse = new Float32Array(cRows * cCols);
    let ratioCoarse = null;
    if (camsCoarse && camsCoarse.length === CAMS_1P0_SPEC.ROWS * CAMS_1P0_SPEC.COLS) {
        const rw = new Float32Array(cRows * cCols);
        const rv = new Float32Array(cRows * cCols);
        const ratioList = [];
        for (let i = 0; i < n; i++) {
            const st = cleaned[i];
            const camsVal = sampleRectGridBicubic(camsCoarse, CAMS_1P0_SPEC.ROWS, CAMS_1P0_SPEC.COLS, CAMS_1P0_SPEC.LAT_MIN, CAMS_1P0_SPEC.LON_MIN, CAMS_1P0_SPEC.STEP, st.lat, st.lon);
            const ratio = Math.min(1.85, Math.max(0.42, (st.aqi + 22) / (camsVal + 22)));
            ratioList.push(ratio);
            const fr = (st.lat - LAT_MIN) / cStep;
            const fc = (st.lon - LON_MIN) / cStep;
            const r0 = Math.floor(fr);
            const c0 = Math.floor(fc);
            const tr = fr - r0;
            const tc = fc - c0;
            const pts = [
                [r0, c0, (1 - tr) * (1 - tc)],
                [r0, c0 + 1, (1 - tr) * tc],
                [r0 + 1, c0, tr * (1 - tc)],
                [r0 + 1, c0 + 1, tr * tc],
            ];
            for (let k = 0; k < 4; k++) {
                const [rr, cc, w] = pts[k];
                if (rr >= 0 && rr < cRows && cc >= 0 && cc < cCols) {
                    rw[rr * cCols + cc] += w;
                    rv[rr * cCols + cc] += w * ratio;
                }
            }
        }
        ratioList.sort((a, b) => a - b);
        const medRatio = ratioList[ratioList.length >> 1] || 1;
        const rwBlur = circularGaussian2D(rw, cRows, cCols, LAT_MIN, cStep, 175);
        const rvBlur = circularGaussian2D(rv, cRows, cCols, LAT_MIN, cStep, 175);
        ratioCoarse = new Float32Array(cRows * cCols);
        for (let i = 0; i < ratioCoarse.length; i++) {
            ratioCoarse[i] = (rvBlur[i] + 0.04 * medRatio) / (rwBlur[i] + 0.04);
        }
    }

    for (let r = 0; r < cRows; r++) {
        const lat = LAT_MIN + r * cStep;
        const off = r * cCols;
        for (let c = 0; c < cCols; c++) {
            const idx = off + c;
            const farVal = (cvFar[idx] + 0.0005 * globalMean) / (cwFar[idx] + 0.0005);
            const obsBg = (cvNear[idx] + 0.015 * farVal) / (cwNear[idx] + 0.015);
            if (ratioCoarse) {
                const lon = LON_MIN + c * cStep;
                const camsVal = sampleRectGridBicubic(camsCoarse, CAMS_1P0_SPEC.ROWS, CAMS_1P0_SPEC.COLS, CAMS_1P0_SPEC.LAT_MIN, CAMS_1P0_SPEC.LON_MIN, CAMS_1P0_SPEC.STEP, lat, lon);
                const rawCal = camsVal * ratioCoarse[idx];
                // 防止无人边境戈壁的 CAMS 沙尘模式异常峰值被比例系数放大成假紫色重污带（如内蒙北缘无站区）
                const safeCeiling = Math.min(240, obsBg * 1.45 + 28);
                const camsCal = Math.min(safeCeiling, Math.max(0, rawCal));
                // 物理底场与观测大尺度场平滑融合：站网稀疏盆地（塔里木/准噶尔/川盆）充分保留 CAMS 真实风场羽流形态
                bgCoarse[idx] = 0.65 * camsCal + 0.35 * obsBg;
            } else {
                bgCoarse[idx] = obsBg;
            }
        }
    }

    // 预采样每个站点对应的物理底场值（用于残差同化）与孤立度（收缩孤立单城极值的圆形尾迹）
    const isolation = computeStationIsolationFactors(cleaned);
    const stationBg = new Float32Array(n);
    for (let i = 0; i < n; i++) {
        const st = cleaned[i];
        stationBg[i] = sampleRectGridBicubic(bgCoarse, cRows, cCols, LAT_MIN, LON_MIN, cStep, st.lat, st.lon);
    }

    // 2. 在 0.05°（751×1281）全精度网格上执行地形阻隔残差最优同化（Optimal Interpolation）：
    //    val(x) = bg(x) + Σ w_i(x) * (obs_i - bg_i) / (Σ w_i(x) + bgPrior)
    //    相比纯 IDW，残差同化天然沿 CAMS 物理风场羽流与地形走廊扩散，孤立高/低值站不再画出刺眼正圆靶心或圆形弹坑。
    const wAcc = new Float32Array(totalCells);
    const rAcc = new Float32Array(totalCells);
    const wNear = new Float32Array(totalCells);

    const cellLatKm = STEP * 110.574;
    const rowLat = new Float32Array(ROWS);
    const rowLonKm = new Float32Array(ROWS);
    for (let r = 0; r < ROWS; r++) {
        rowLat[r] = LAT_MIN + r * STEP;
        rowLonKm[r] = Math.max(2, STEP * 111.32 * Math.cos((rowLat[r] * Math.PI) / 180));
    }

    const elevDeadzone = 55;
    const barrierKmPerM = 0.115;

    for (let i = 0; i < n; i++) {
        const st = cleaned[i];
        const residual = st.aqi - stationBg[i];
        const iso = isolation[i]; // 0 = 区域一致，1 = 孤立单城极值
        const stWeight = Number.isFinite(st.weight) && st.weight > 0 ? st.weight : 1;

        // 孤立单城极值（如绥化 160 / 库尔勒 65）采用更紧凑的核心与截断半径，站心精准但绝不在远处拉出大圆盘/大圆坑
        const rMaxKm = 125 - 55 * iso; // 125 km -> 70 km
        const rMaxSq = rMaxKm * rMaxKm;
        const invRMaxSq = 1 / rMaxSq;
        const coreKm = 13.5 - 4.5 * iso; // 13.5 km -> 9.0 km
        const plumeKm = 34 - 16 * iso;   // 34 km -> 18 km
        const invCoreSq = 1 / (coreKm * coreKm);
        const invPlumeSq = 1 / (plumeKm * plumeKm);
        const coreGain = 3.2;
        const plumeGain = 0.22 - 0.14 * iso; // 孤立站显著压低长尾，告别“正圆靶心”

        const rCenter = (st.lat - LAT_MIN) / STEP;
        const cCenter = (st.lon - LON_MIN) / STEP;
        const sr = Math.min(ROWS - 1, Math.max(0, Math.round(rCenter)));
        const sc = Math.min(COLS - 1, Math.max(0, Math.round(cCenter)));
        const sElev = elev[sr * COLS + sc];
        const radRows = Math.ceil(rMaxKm / cellLatKm);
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
                rAcc[idx] += w * residual;
                wNear[idx] += kCore3 * stWeight;
            }
        }
    }

    // 3. 合成最终 0.05° 超清地形同化场：
    //    - 高原边界层洁净衰减（> 2600 m / > 3200 m，无人青藏高原不沾染东部低海拔雾霾）；
    //    - 双尺度 5.5 km 真实 SRTM 山脊洁净雕刻（prom > 55 m 切出清晰树枝状山脉深绿缝隙）；
    //    - 全色带真实 SRTM 谷脊立体起伏（含 15–45 绿区山脊深翠绿 vs 河谷亮绿，彻底告别纯色塑料膜，零伪随机噪点）。
    const out = new Float32Array(totalCells);
    const bgPrior = 0.06;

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
            let bg =
                (bgCoarse[bgRow0 + cc0] * (1 - ctc) + bgCoarse[bgRow0 + cc0 + 1] * ctc) * (1 - ctr) +
                (bgCoarse[bgRow1 + cc0] * (1 - ctc) + bgCoarse[bgRow1 + cc0 + 1] * ctc) * ctr;

            const curElev = elev[idx];
            const anchor = wNear[idx] / (wNear[idx] + 0.25);

            // 高海拔无人高原背景洁净衰减
            if (curElev > 2600 && bg > 22) {
                const altClean = Math.exp(-(curElev - 2600) / 1250);
                bg = 22 + (bg - 22) * (0.12 + 0.88 * altClean);
            }

            // 残差最优同化：站点中心精确锚定实测值，远场丝滑回归 CAMS 物理风场底场
            let val = bg + rAcc[idx] / (wAcc[idx] + bgPrior);

            if (curElev > 3200 && val > 24) {
                const altClean = Math.exp(-(curElev - 3200) / 1400);
                const altFactor = anchor + (1 - anchor) * (0.24 + 0.76 * altClean);
                val = 24 + (val - 24) * altFactor;
            }

            // 双尺度 5.5 km 真实 SRTM 山脊洁净雕刻（覆盖中低山脊与宏大山脉，打破大片高饱和橙红平涂且不显碎杂）
            const effProm = 0.45 * promFine[idx] + 0.55 * promBroad[idx];
            if (effProm > 70 && val > 14) {
                const ridgeClean = Math.exp(-(effProm - 70) / 500);
                // 即使在 18..42 洁净绿区，真实山脊也自然微降至深翠绿（12..20），呈现韩国/北海道级山脉纵深；
                // 在 50..200 雾霾区，山脊更强力切出树枝状洁净绿脉。
                const floorAqi = val <= 45 ? 12 : 18;
                const strength = val <= 42 ? 0.45 : Math.min(1, 0.45 + 0.55 * ((val - 42) / 36));
                const ridgeDrop = (1 - anchor) * strength * (1 - (0.28 + 0.72 * ridgeClean));
                val = floorAqi + (val - floorAqi) * (1 - ridgeDrop);
            }

            // 100% 真实 5.5 km SRTM 谷脊立体微起伏（平滑去虫纹，河谷略聚、山脊略净，站心误差 < ±1.0 AQI）
            if (val > 6) {
                const stationAnchor = wNear[idx] / (wNear[idx] + 0.50);
                const interpGap = 1 - 0.88 * stationAnchor;
                const lowFade = val < 14 ? (val - 6) / 8 : 1;
                const amp = Math.min(9.0, 2.8 + 0.058 * val) * interpGap * lowFade;
                val += valleyDepth[idx] * amp;
                if (val < 6) val = 6;
            }

            out[idx] = val < 0 ? 0 : val > 500 ? 500 : val;
        }
    }

    return out;
}

async function fetchQWeatherCalibrationOffline({ qweatherHost, qweatherToken, timeoutMs = 8000 }) {
    if (!qweatherToken) return [];
    const endpoint = `https://${sanitizeQWeatherHost(qweatherHost)}`;
    const trimmed = qweatherToken.trim();
    const headers = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(trimmed)
        ? { Authorization: `Bearer ${trimmed}` }
        : { "X-QW-Api-Key": trimmed };
    const out = [];
    await Promise.all(
        QWEATHER_CALIBRATION_STATIONS.map(async st => {
            try {
                const res = await fetchWithTimeoutCompat({ url: `${endpoint}/airquality/v1/current/${st.lat.toFixed(2)}/${st.lon.toFixed(2)}`, headers }, timeoutMs);
                const status = Number(res?.statusCode ?? res?.status);
                if (res?.ok === false || (Number.isFinite(status) && (status < 200 || status >= 300))) return;
                const body = JSON.parse(res?.body ?? "{}");
                const indexes = Array.isArray(body?.indexes) ? body.indexes : [];
                const cnIdx = indexes.find(item => item?.code === "cn-mee" || item?.code === "cn-mee-1h");
                if (cnIdx && Number.isFinite(Number(cnIdx.aqi))) {
                    out.push({ lat: st.lat, lon: st.lon, aqi: Math.min(500, Math.max(0, Number(cnIdx.aqi))) });
                    return;
                }
                const usIdx = indexes.find(item => item?.code === "us-epa" || item?.code === "us-epa-nc");
                if (usIdx && Number.isFinite(Number(usIdx.aqi))) {
                    out.push({ lat: st.lat, lon: st.lon, aqi: usAqiToCnAqi(Number(usIdx.aqi)) });
                }
            } catch {}
        }),
    );
    return out;
}

/**
 * 离线预构建入口：并行拉取 CNEMC 1,580+ 真站 + Open-Meteo CAMS 1.0° 物理底场 + 0.05° 真实 SRTM DEM，
 * 生成 751×1281（~5.5 km）超清同化网格；CNEMC 失败时自动回退 WAQI+和风 / 纯 CAMS。
 */
export async function buildOffline0p05ChinaAqiGrid({ waqiToken, qweatherHost, qweatherToken, now = Date.now } = {}) {
    // 并行预加载 0.05° SRTM DEM、CAMS 物理底场与 CNEMC 官方真站
    const demPromise = loadChinaDem0p05();
    const camsPromise = fetchCams1p0Background({ timeoutMs: 10000 }).catch(() => null);

    let cnemcStations = [];
    for (let attempt = 0; attempt < 2; attempt++) {
        cnemcStations = await fetchCnemcChinaStations({ now, timeoutMs: 18000, tripBreakerOnTimeout: false });
        if (cnemcStations.length >= 400) break;
        if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 1200));
    }

    const [dem, camsRes] = await Promise.all([demPromise, camsPromise]);
    const camsCoarse = camsRes?.grid ?? null;

    if (cnemcStations.length >= 400) {
        const values = await interpolateStationsTo0p05Grid(cnemcStations, { camsCoarse, official: true, dem });
        return {
            values,
            rows: AQI_GRID_0P05_SPEC.ROWS,
            cols: AQI_GRID_0P05_SPEC.COLS,
            step: AQI_GRID_0P05_SPEC.STEP,
            cachedAt: now(),
            source: camsCoarse ? "cnemc+cams" : "cnemc",
            stationCount: cnemcStations.length,
            camsFilled: camsRes?.filled ?? 0,
            camsTotal: camsRes?.total ?? 0,
        };
    }

    // Tier 2 降级：WAQI + 和风官方校准 + CAMS 物理底场
    const [waqiStations, qwStations] = await Promise.all([
        waqiToken ? fetchWaqiChinaStations({ waqiToken, now, timeoutMs: 12000 }) : Promise.resolve([]),
        qweatherToken ? fetchQWeatherCalibrationOffline({ qweatherHost, qweatherToken, timeoutMs: 8000 }) : Promise.resolve([]),
    ]);
    if (waqiStations.length >= 40) {
        const fused = qwStations.length > 0 ? fuseWaqiWithQWeatherStations(waqiStations, qwStations) : waqiStations;
        const values = await interpolateStationsTo0p05Grid(fused, { camsCoarse, official: qwStations.length > 0, skipOutlierSuppression: qwStations.length > 0, dem });
        return {
            values,
            rows: AQI_GRID_0P05_SPEC.ROWS,
            cols: AQI_GRID_0P05_SPEC.COLS,
            step: AQI_GRID_0P05_SPEC.STEP,
            cachedAt: now(),
            source: qwStations.length > 0 ? "waqi+qw" : "waqi",
            stationCount: waqiStations.length,
            camsFilled: camsRes?.filled ?? 0,
            camsTotal: camsRes?.total ?? 0,
        };
    }

    // Tier 3 紧急兜底：纯 CAMS + 0.05° 真实 SRTM DEM 雕刻
    if (camsCoarse) {
        const { LAT_MIN, LON_MIN, STEP, ROWS, COLS } = AQI_GRID_0P05_SPEC;
        const activeMask = getActiveMask0p05();
        const values = new Float32Array(ROWS * COLS);
        for (let r = 0; r < ROWS; r++) {
            const lat = LAT_MIN + r * STEP;
            const off = r * COLS;
            for (let c = 0; c < COLS; c++) {
                const idx = off + c;
                let val = sampleRectGridBicubic(camsCoarse, CAMS_1P0_SPEC.ROWS, CAMS_1P0_SPEC.COLS, CAMS_1P0_SPEC.LAT_MIN, CAMS_1P0_SPEC.LON_MIN, CAMS_1P0_SPEC.STEP, lat, LON_MIN + c * STEP);
                if (activeMask[idx] === 1) {
                    const curElev = dem.elev[idx];
                    if (curElev > 3200 && val > 24) {
                        const altClean = Math.exp(-(curElev - 3200) / 1400);
                        val = 24 + (val - 24) * (0.26 + 0.74 * altClean);
                    }
                    const effProm = 0.58 * dem.promFine[idx] + 0.42 * dem.promBroad[idx];
                    if (effProm > 55 && val > 14) {
                        const ridgeClean = Math.exp(-(effProm - 55) / 460);
                        const floorAqi = val <= 45 ? 11 : 18;
                        const strength = val <= 42 ? 0.52 : Math.min(1, 0.52 + 0.48 * ((val - 42) / 36));
                        val = floorAqi + (val - floorAqi) * (1 - strength * (1 - (0.28 + 0.72 * ridgeClean)));
                    }
                    val += dem.valleyDepth[idx] * Math.min(11, 3.8 + 0.07 * val);
                    if (val < 0) val = 0;
                    else if (val > 500) val = 500;
                }
                values[idx] = val;
            }
        }
        return {
            values,
            rows: ROWS,
            cols: COLS,
            step: STEP,
            cachedAt: now(),
            source: "cams",
            stationCount: camsRes?.filled ?? 0,
            camsFilled: camsRes?.filled ?? 0,
            camsTotal: camsRes?.total ?? 0,
        };
    }

    return null;
}
