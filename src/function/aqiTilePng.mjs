import { getChinaMainlandHighResPolygons, pointInFlatRing } from "./chinaMainlandHighRes.mjs";
import { sampleGlobalAqiBicubic } from "./aqiTileGrid.mjs";

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    CRC_TABLE[n] = c >>> 0;
}

// 4x4 有序 Bayer 抖动矩阵（范围 [-0.46875, +0.46875]），因为 512/256 均为 4 的整数倍，天然跨瓦片无缝并消除 8-bit 色带圈纹
const BAYER_4X4 = new Float32Array([
    0, 8, 2, 10,
    12, 4, 14, 6,
    3, 11, 1, 9,
    15, 7, 13, 5,
]).map(v => (v + 0.5) / 16 - 0.5);

export function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
    const chunk = new Uint8Array(12 + data.length);
    const dv = new DataView(chunk.buffer);
    dv.setUint32(0, data.length, false);
    chunk[4] = type.charCodeAt(0);
    chunk[5] = type.charCodeAt(1);
    chunk[6] = type.charCodeAt(2);
    chunk[7] = type.charCodeAt(3);
    chunk.set(data, 8);
    dv.setUint32(8 + data.length, crc32(chunk.subarray(4, 8 + data.length)), false);
    return chunk;
}

async function deflateZlib(raw) {
    if (typeof CompressionStream !== "function") {
        throw new Error("CompressionStream is unavailable");
    }
    const cs = new CompressionStream("deflate");
    const writer = cs.writable.getWriter();
    const writePromise = writer.write(raw).then(() => writer.close());
    const reader = cs.readable.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        total += value.byteLength;
    }
    await writePromise;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of chunks) {
        out.set(part, offset);
        offset += part.byteLength;
    }
    return out;
}

/**
 * 将原始过滤扫描线封装为 16-bit 灰度 PNG（colorType=0, bitDepth=16, filter=0）。
 * @param {Uint8Array} rawScanlines - 长度必须为 height * (width * 2 + 1)
 * @param {number} width
 * @param {number} height
 * @returns {Promise<Uint8Array>}
 */
export async function encodeGrayscale16Png(rawScanlines, width, height) {
    const idatData = await deflateZlib(rawScanlines);
    const ihdr = new Uint8Array(13);
    const dv = new DataView(ihdr.buffer);
    dv.setUint32(0, width, false);
    dv.setUint32(4, height, false);
    ihdr[8] = 16; // bit depth
    ihdr[9] = 0; // grayscale
    ihdr[10] = 0; // deflate compression
    ihdr[11] = 0; // adaptive filter method 0
    ihdr[12] = 0; // non-interlaced

    const cIHDR = makePngChunk("IHDR", ihdr);
    const cIDAT = makePngChunk("IDAT", idatData);
    const cIEND = makePngChunk("IEND", new Uint8Array(0));

    const png = new Uint8Array(PNG_SIGNATURE.length + cIHDR.length + cIDAT.length + cIEND.length);
    let p = 0;
    png.set(PNG_SIGNATURE, p);
    p += PNG_SIGNATURE.length;
    png.set(cIHDR, p);
    p += cIHDR.length;
    png.set(cIDAT, p);
    p += cIDAT.length;
    png.set(cIEND, p);
    return png;
}

export function tileXToLon(x, z) {
    return (x / 2 ** z) * 360 - 180;
}

export function tileYToLat(y, z) {
    const n = Math.PI - (2 * Math.PI * y) / 2 ** z;
    return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}

export function tileBounds(z, x, y) {
    return {
        west: tileXToLon(x, z),
        east: tileXToLon(x + 1, z),
        north: tileYToLat(y, z),
        south: tileYToLat(y + 1, z),
    };
}

/**
 * 将 HJ 633-2012 AQI [0..500] 线性映射到 Apple colorFormat=agr 低字节 [0..255]。
 * @param {number} aqi
 * @returns {number}
 */
export function aqiToAgrValueByte(aqi) {
    if (!Number.isFinite(aqi) || aqi <= 0) return 0;
    if (aqi >= 500) return 255;
    return Math.round((aqi / 500) * 255);
}

/**
 * 高精度像素级（512x512 / 256x256）中国大陆陆地蒙版光栅化器：
 * - 纯瓦片外快速返回 mode="empty"（< 0.1ms）；
 * - 纯内陆瓦片（无任何边界线穿过瓦片矩形且中心在内）快速返回 mode="full"（< 0.1ms）；
 * - 海岸线/国界瓦片使用 2x 垂直子行 + 水平解析覆盖度计算 1.0px 锐利抗锯齿 Alpha（对齐 Apple 原厂北美/日本锐度，彻底消除 20px 棉絮毛边且跨瓦片无缝）。
 * @param {number} z
 * @param {number} x
 * @param {number} y
 * @param {number} [size=512]
 * @returns {{ mode: "empty" | "full" | "mask", alpha: Uint8Array | null, inside: number, bounds: { west: number, east: number, north: number, south: number } }}
 */
export function rasterizeMainlandLandMask(z, x, y, size = 512) {
    const bounds = tileBounds(z, x, y);
    const { west, east, south, north } = bounds;
    const polys = getChinaMainlandHighResPolygons();

    const activePolys = [];
    for (let p = 0; p < polys.length; p++) {
        const poly = polys[p];
        const [minLon, maxLon, minLat, maxLat] = poly[0];
        if (east < minLon || west > maxLon || north < minLat || south > maxLat) continue;
        activePolys.push(poly);
    }

    if (activePolys.length === 0) {
        return { mode: "empty", alpha: null, inside: 0, bounds };
    }

    // 收集与瓦片纬度范围相交的边，同时判定是否有任意边与瓦片矩形真正相交（无交点则可走纯内陆/纯外部 O(1) 快速路径）
    const edgeYMin = [];
    const edgeYMax = [];
    const edgeXAtMin = [];
    const edgeSlope = [];
    let anyEdgeTouchesTile = false;

    for (let p = 0; p < activePolys.length; p++) {
        const ring = activePolys[p][1];
        const n = ring.length;
        for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
            const x1 = ring[i];
            const y1 = ring[i + 1];
            const x2 = ring[j];
            const y2 = ring[j + 1];
            if (y1 === y2) continue;
            const loY = y1 < y2 ? y1 : y2;
            const hiY = y1 < y2 ? y2 : y1;
            if (hiY < south || loY > north) continue;
            const loX = x1 < x2 ? x1 : x2;
            const hiX = x1 < x2 ? x2 : x1;
            if (hiX >= west && loX <= east) {
                anyEdgeTouchesTile = true;
            }
            edgeYMin.push(loY);
            edgeYMax.push(hiY);
            if (y1 < y2) {
                edgeXAtMin.push(x1);
                edgeSlope.push((x2 - x1) / (y2 - y1));
            } else {
                edgeXAtMin.push(x2);
                edgeSlope.push((x1 - x2) / (y1 - y2));
            }
        }
    }

    if (!anyEdgeTouchesTile) {
        const cLon = (west + east) * 0.5;
        const cLat = (south + north) * 0.5;
        let insideCenter = false;
        for (let p = 0; p < activePolys.length; p++) {
            const [[minLon, maxLon, minLat, maxLat], ring] = activePolys[p];
            if (cLon < minLon || cLon > maxLon || cLat < minLat || cLat > maxLat) continue;
            if (pointInFlatRing(cLon, cLat, ring)) {
                insideCenter = true;
                break;
            }
        }
        if (insideCenter) {
            return { mode: "full", alpha: null, inside: size * size, bounds };
        }
        return { mode: "empty", alpha: null, inside: 0, bounds };
    }

    // 按纬度将有效边分入 64 个桶，每条扫描线仅访问极少量活跃边
    const numBuckets = 64;
    const buckets = Array.from({ length: numBuckets }, () => []);
    const latSpan = north - south;
    const invLatSpan = latSpan > 0 ? numBuckets / latSpan : 0;
    const eCount = edgeYMin.length;
    const eYMinArr = Float64Array.from(edgeYMin);
    const eYMaxArr = Float64Array.from(edgeYMax);
    const eXMinArr = Float64Array.from(edgeXAtMin);
    const eSlopeArr = Float64Array.from(edgeSlope);

    for (let e = 0; e < eCount; e++) {
        let b0 = Math.floor((eYMinArr[e] - south) * invLatSpan);
        let b1 = Math.floor((eYMaxArr[e] - south) * invLatSpan);
        if (b0 < 0) b0 = 0;
        if (b1 >= numBuckets) b1 = numBuckets - 1;
        for (let b = b0; b <= b1; b++) buckets[b].push(e);
    }

    const alpha = new Uint8Array(size * size);
    const rowAccum = new Float32Array(size);
    const xs = [];
    const pxPerDegLon = size / (east - west);
    const subOffsets = [0.25, 0.75];
    let inside = 0;

    for (let py = 0; py < size; py++) {
        rowAccum.fill(0);
        for (let s = 0; s < 2; s++) {
            const lat = tileYToLat(y + (py + subOffsets[s]) / size, z);
            let bi = Math.floor((lat - south) * invLatSpan);
            if (bi < 0) bi = 0;
            else if (bi >= numBuckets) bi = numBuckets - 1;
            const bucket = buckets[bi];
            const bLen = bucket.length;
            if (bLen === 0) continue;
            xs.length = 0;
            for (let i = 0; i < bLen; i++) {
                const e = bucket[i];
                const y0 = eYMinArr[e];
                const y1 = eYMaxArr[e];
                if (lat >= y0 && lat < y1) {
                    xs.push(eXMinArr[e] + (lat - y0) * eSlopeArr[e]);
                }
            }
            const xLen = xs.length;
            if (xLen < 2) continue;
            if (xLen > 2) xs.sort((a, b) => a - b);
            else if (xs[0] > xs[1]) {
                const tmp = xs[0];
                xs[0] = xs[1];
                xs[1] = tmp;
            }
            for (let k = 0; k + 1 < xLen; k += 2) {
                let fx0 = (xs[k] - west) * pxPerDegLon;
                let fx1 = (xs[k + 1] - west) * pxPerDegLon;
                if (fx1 <= 0 || fx0 >= size) continue;
                if (fx0 < 0) fx0 = 0;
                if (fx1 > size) fx1 = size;
                if (fx1 <= fx0) continue;
                const ix0 = Math.floor(fx0);
                const ix1 = Math.floor(fx1);
                if (ix0 === ix1) {
                    if (ix0 < size) rowAccum[ix0] += (fx1 - fx0) * 127.5;
                } else {
                    rowAccum[ix0] += (1 - (fx0 - ix0)) * 127.5;
                    const endFull = ix1 < size ? ix1 : size;
                    for (let px = ix0 + 1; px < endFull; px++) {
                        rowAccum[px] += 127.5;
                    }
                    if (ix1 < size) {
                        rowAccum[ix1] += (fx1 - ix1) * 127.5;
                    }
                }
            }
        }
        const rowOff = py * size;
        for (let px = 0; px < size; px++) {
            const v = rowAccum[px];
            if (v >= 0.5) {
                const a = v >= 254.5 ? 255 : (v + 0.5) | 0;
                alpha[rowOff + px] = a;
                inside++;
            }
        }
    }

    if (inside === 0) {
        return { mode: "empty", alpha: null, inside: 0, bounds };
    }
    return { mode: "mask", alpha, inside, bounds };
}

/**
 * 基于全局统一 1.5° 中国大陆 AQI 网格执行 Catmull-Rom 双三次采样、Bayer 4x4 消色带抖动与 512px 1px 锐利边界裁剪，
 * 编码为 Apple weather-map2 兼容的 16-bit 灰度 agr PNG。
 * @param {{ z: number, x: number, y: number, size?: number, gridValues: Float32Array, landMask?: ReturnType<typeof rasterizeMainlandLandMask> }} input
 * @returns {Promise<{ png: Uint8Array, minAqi: number, maxAqi: number, nonZeroPixels: number }>}
 */
// 陆地叠加不透明度上限（216/255 ≈ 85%）：保留清晰色彩的同时让底图高德道路、水系与地名更通透，避免厚重荧光油漆感
export const AQI_TILE_LAND_ALPHA = 216;

export async function renderAqiTilePng({ z, x, y, size = 512, gridValues, landMask }) {
    if (!gridValues || gridValues.length === 0) {
        throw new Error("Global AQI gridValues are required for rendering");
    }
    const maskInfo = landMask ?? rasterizeMainlandLandMask(z, x, y, size);
    const { mode, alpha, bounds } = maskInfo;
    if (mode === "empty") {
        throw new Error("Tile has no Mainland China land pixels");
    }

    // 在规则子网格上用 Catmull-Rom 双三次采样全局 0.15° 网格：z<=6 用 129×129 无混叠保留区县级城市纹理，z>=7 用 65×65（严格跨瓦片零接缝）
    const valGridSize = z <= 6 ? 129 : 65;
    const cells = valGridSize - 1;
    const step = 1 / cells;
    const dLon = (bounds.east - bounds.west) * step;
    const scaleToByte = 255 / 500;
    const valGrid = new Float32Array(valGridSize * valGridSize);

    for (let gy = 0; gy < valGridSize; gy++) {
        const lat = tileYToLat(y + gy * step, z);
        const rowOff = gy * valGridSize;
        for (let gx = 0; gx < valGridSize; gx++) {
            const lon = bounds.west + gx * dLon;
            valGrid[rowOff + gx] = sampleGlobalAqiBicubic(gridValues, lat, lon) * scaleToByte;
        }
    }

    const rowBytes = size * 2 + 1;
    const raw = new Uint8Array(size * rowBytes);
    const invScale = cells / size;
    const byteToAqi = 500 / 255;
    let minByte = 255;
    let maxByte = 0;
    let nonZeroPixels = 0;
    const isFull = mode === "full";

    for (let py = 0; py < size; py++) {
        const rowOff = py * rowBytes;
        raw[rowOff] = 0; // PNG Filter: None
        const fy = py * invScale;
        const gy0 = Math.min(cells - 1, fy | 0);
        const wy = fy - gy0;
        const wy0 = 1 - wy;
        const r0 = gy0 * valGridSize;
        const r1 = (gy0 + 1) * valGridSize;
        const bayerRow = (py & 3) << 2;
        const maskRowOff = py * size;

        for (let px = 0; px < size; px++) {
            const a = isFull ? 255 : alpha[maskRowOff + px];
            if (a === 0) continue;

            const fx = px * invScale;
            const gx0 = Math.min(cells - 1, fx | 0);
            const wx = fx - gx0;
            const wx0 = 1 - wx;
            const i00 = r0 + gx0;
            const i01 = r1 + gx0;
            const vFloat =
                (valGrid[i00] * wx0 + valGrid[i00 + 1] * wx) * wy0 +
                (valGrid[i01] * wx0 + valGrid[i01 + 1] * wx) * wy;

            if (vFloat < minByte) minByte = vFloat;
            if (vFloat > maxByte) maxByte = vFloat;

            const dithered = vFloat + BAYER_4X4[bayerRow | (px & 3)];
            const vByte = dithered >= 254.5 ? 255 : dithered <= 0 ? 0 : (dithered + 0.5) | 0;
            const p = rowOff + 1 + (px << 1);
            raw[p] = a === 255 ? AQI_TILE_LAND_ALPHA : ((a * AQI_TILE_LAND_ALPHA + 127) / 255) | 0;
            raw[p + 1] = vByte;
            nonZeroPixels++;
        }
    }

    const png = await encodeGrayscale16Png(raw, size, size);
    return {
        png,
        minAqi: nonZeroPixels > 0 ? Math.max(0, minByte * byteToAqi) : 0,
        maxAqi: nonZeroPixels > 0 ? Math.min(500, maxByte * byteToAqi) : 0,
        nonZeroPixels,
    };
}
