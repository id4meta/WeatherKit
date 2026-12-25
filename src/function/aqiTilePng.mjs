import { getChinaMainlandHighResPolygons, pointInFlatRing } from "./chinaMainlandHighRes.mjs";
import { sampleGlobalAqiBicubic } from "./aqiTileGridStore.mjs";

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    CRC_TABLE[n] = c >>> 0;
}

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

async function inflateZlib(compressed) {
    if (typeof DecompressionStream !== "function") {
        return null;
    }
    const ds = new DecompressionStream("deflate");
    const writer = ds.writable.getWriter();
    const writePromise = writer.write(compressed).then(() => writer.close());
    const reader = ds.readable.getReader();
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
 * 解码 Apple 原厂 16-bit 灰度 agr PNG（colorType=0, bitDepth=16，支持 PNG Filter 0..4）为扁平 [alpha, val, ...] 字节数组。
 * 用于跨境/沿海瓦片保留香港、澳门、台湾、日韩及东南亚原厂 AQI 图层；畸形/尺寸不符安全返回 null。
 * @param {Uint8Array} pngBytes
 * @param {number} expectedSize
 * @returns {Promise<Uint8Array | null>}
 */
export async function decodeGrayscale16Png(pngBytes, expectedSize) {
    if (!(pngBytes instanceof Uint8Array) || pngBytes.byteLength < 33) return null;
    for (let i = 0; i < 8; i++) {
        if (pngBytes[i] !== PNG_SIGNATURE[i]) return null;
    }
    const dv = new DataView(pngBytes.buffer, pngBytes.byteOffset, pngBytes.byteLength);
    let off = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = -1;
    const idatParts = [];
    let idatTotal = 0;

    while (off + 12 <= pngBytes.byteLength) {
        const len = dv.getUint32(off, false);
        if (off + 12 + len > pngBytes.byteLength) return null;
        const c0 = pngBytes[off + 4];
        const c1 = pngBytes[off + 5];
        const c2 = pngBytes[off + 6];
        const c3 = pngBytes[off + 7];
        const dataStart = off + 8;
        // IHDR
        if (c0 === 73 && c1 === 72 && c2 === 68 && c3 === 82) {
            if (len < 13) return null;
            width = dv.getUint32(dataStart, false);
            height = dv.getUint32(dataStart + 4, false);
            bitDepth = pngBytes[dataStart + 8];
            colorType = pngBytes[dataStart + 9];
            if (width !== expectedSize || height !== expectedSize || bitDepth !== 16 || colorType !== 0) {
                return null;
            }
        } else if (c0 === 73 && c1 === 68 && c2 === 65 && c3 === 84) {
            // IDAT
            idatParts.push(pngBytes.subarray(dataStart, dataStart + len));
            idatTotal += len;
        } else if (c0 === 73 && c1 === 69 && c2 === 78 && c3 === 68) {
            // IEND
            break;
        }
        off += 12 + len;
    }

    if (width !== expectedSize || height !== expectedSize || idatTotal === 0) return null;
    const compressed = idatParts.length === 1 ? idatParts[0] : new Uint8Array(idatTotal);
    if (idatParts.length > 1) {
        let p = 0;
        for (const part of idatParts) {
            compressed.set(part, p);
            p += part.byteLength;
        }
    }

    const raw = await inflateZlib(compressed);
    const stride = width * 2;
    const expectedRaw = height * (stride + 1);
    if (!raw || raw.byteLength < expectedRaw) return null;

    const pixels = new Uint8Array(height * stride);
    const bpp = 2;
    for (let y = 0; y < height; y++) {
        const srcRow = y * (stride + 1);
        const filter = raw[srcRow];
        const sOff = srcRow + 1;
        const dOff = y * stride;
        if (filter === 0) {
            pixels.set(raw.subarray(sOff, sOff + stride), dOff);
        } else if (filter === 1) {
            for (let x = 0; x < stride; x++) {
                const a = x >= bpp ? pixels[dOff + x - bpp] : 0;
                pixels[dOff + x] = (raw[sOff + x] + a) & 0xff;
            }
        } else if (filter === 2) {
            const pOff = dOff - stride;
            for (let x = 0; x < stride; x++) {
                const b = y > 0 ? pixels[pOff + x] : 0;
                pixels[dOff + x] = (raw[sOff + x] + b) & 0xff;
            }
        } else if (filter === 3) {
            const pOff = dOff - stride;
            for (let x = 0; x < stride; x++) {
                const a = x >= bpp ? pixels[dOff + x - bpp] : 0;
                const b = y > 0 ? pixels[pOff + x] : 0;
                pixels[dOff + x] = (raw[sOff + x] + ((a + b) >> 1)) & 0xff;
            }
        } else if (filter === 4) {
            const pOff = dOff - stride;
            for (let x = 0; x < stride; x++) {
                const a = x >= bpp ? pixels[dOff + x - bpp] : 0;
                const b = y > 0 ? pixels[pOff + x] : 0;
                const c = x >= bpp && y > 0 ? pixels[pOff + x - bpp] : 0;
                const p = a + b - c;
                const pa = Math.abs(p - a);
                const pb = Math.abs(p - b);
                const pc = Math.abs(p - c);
                const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
                pixels[dOff + x] = (raw[sOff + x] + pr) & 0xff;
            }
        } else {
            return null;
        }
    }
    return pixels;
}

/**
 * 将原始过滤扫描线封装为 16-bit 灰度 PNG（colorType=0, bitDepth=16, filter=0，与 Apple 原厂编码 100% 一致）。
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
 * 超轻量级 O(1) 瓦片分类预检（< 0.1 ms，不执行 512×512 像素光栅化）：
 * - "empty"：纯境外/公海/港澳台，直接透传 Apple（零网格拉取、零缓存读写）；
 * - "full"：纯中国大陆内陆瓦片，无需海岸线蒙版；
 * - "border"：边界/海岸线穿过瓦片，命中 L1/L2 缓存时跳过光栅化，仅 MISS 时光栅化 1px AA 蒙版。
 * @param {number} z
 * @param {number} x
 * @param {number} y
 * @returns {"empty" | "full" | "border"}
 */
export function classifyTileMainlandQuick(z, x, y) {
    const { west, east, south, north } = tileBounds(z, x, y);
    if (east < 72.0 || west > 137.0 || north < 17.5 || south > 55.0) return "empty";
    const polys = getChinaMainlandHighResPolygons();
    const activePolys = [];
    for (let p = 0; p < polys.length; p++) {
        const poly = polys[p];
        const [minLon, maxLon, minLat, maxLat] = poly[0];
        if (east < minLon || west > maxLon || north < minLat || south > maxLat) continue;
        activePolys.push(poly);
    }
    if (activePolys.length === 0) return "empty";

    for (let p = 0; p < activePolys.length; p++) {
        const ring = activePolys[p][1];
        const n = ring.length;
        for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
            const x1 = ring[i];
            const y1 = ring[i + 1];
            const x2 = ring[j];
            const y2 = ring[j + 1];
            const loY = y1 < y2 ? y1 : y2;
            const hiY = y1 < y2 ? y2 : y1;
            if (hiY < south || loY > north) continue;
            const loX = x1 < x2 ? x1 : x2;
            const hiX = x1 < x2 ? x2 : x1;
            if (hiX >= west && loX <= east) return "border";
        }
    }

    const cLon = (west + east) * 0.5;
    const cLat = (south + north) * 0.5;
    for (let p = 0; p < activePolys.length; p++) {
        const [[minLon, maxLon, minLat, maxLat], ring] = activePolys[p];
        if (cLon < minLon || cLon > maxLon || cLat < minLat || cLat > maxLat) continue;
        if (pointInFlatRing(cLon, cLat, ring)) return "full";
    }
    return "empty";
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
 * - 海岸线/国界瓦片使用 4x 垂直子行 + 水平解析覆盖度计算 1.0px 丝滑抗锯齿 Alpha（对齐 Apple 原厂锐度，跨瓦片无缝）。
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

    // 收集与瓦片纬度范围相交的边：
    // - 严格位于瓦片右侧（loX > east）的边永不影响瓦片内奇偶性，直接丢弃；
    // - 严格位于瓦片左侧（hiX < west）的边仅参与左侧奇偶异或，不计算交点 x、不排序（消除沿海瓦片对西半国 500+ 边重复排序）；
    // - 仅与 [west, east] 相交的边进入精细扫描线求交。
    const tileYMin = [];
    const tileYMax = [];
    const tileXAtMin = [];
    const tileSlope = [];
    const leftYMin = [];
    const leftYMax = [];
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
            if (loX > east) continue;
            const hiX = x1 < x2 ? x2 : x1;
            if (hiX < west) {
                leftYMin.push(loY);
                leftYMax.push(hiY);
                continue;
            }
            anyEdgeTouchesTile = true;
            tileYMin.push(loY);
            tileYMax.push(hiY);
            if (y1 < y2) {
                tileXAtMin.push(x1);
                tileSlope.push((x2 - x1) / (y2 - y1));
            } else {
                tileXAtMin.push(x2);
                tileSlope.push((x1 - x2) / (y1 - y2));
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

    // 按纬度将边分入 64 个桶，每条扫描线仅访问极少量活跃边
    const numBuckets = 64;
    const tileBuckets = Array.from({ length: numBuckets }, () => []);
    const leftBuckets = Array.from({ length: numBuckets }, () => []);
    const latSpan = north - south;
    const invLatSpan = latSpan > 0 ? numBuckets / latSpan : 0;

    const tCount = tileYMin.length;
    const tYMinArr = Float64Array.from(tileYMin);
    const tYMaxArr = Float64Array.from(tileYMax);
    const tXMinArr = Float64Array.from(tileXAtMin);
    const tSlopeArr = Float64Array.from(tileSlope);
    for (let e = 0; e < tCount; e++) {
        let b0 = Math.floor((tYMinArr[e] - south) * invLatSpan);
        let b1 = Math.floor((tYMaxArr[e] - south) * invLatSpan);
        if (b0 < 0) b0 = 0;
        if (b1 >= numBuckets) b1 = numBuckets - 1;
        for (let b = b0; b <= b1; b++) tileBuckets[b].push(e);
    }

    const lCount = leftYMin.length;
    const lYMinArr = Float64Array.from(leftYMin);
    const lYMaxArr = Float64Array.from(leftYMax);
    for (let e = 0; e < lCount; e++) {
        let b0 = Math.floor((lYMinArr[e] - south) * invLatSpan);
        let b1 = Math.floor((lYMaxArr[e] - south) * invLatSpan);
        if (b0 < 0) b0 = 0;
        if (b1 >= numBuckets) b1 = numBuckets - 1;
        for (let b = b0; b <= b1; b++) leftBuckets[b].push(e);
    }

    const alpha = new Uint8Array(size * size);
    const rowDiff = new Float32Array(size + 1);
    const rowFrac = new Float32Array(size);
    const xs = [];
    const pxPerDegLon = size / (east - west);
    const subOffsets = [0.125, 0.375, 0.625, 0.875];
    const subWeight = 63.75; // 255 / 4
    let inside = 0;

    const addSpan = (fx0, fx1) => {
        if (fx1 <= fx0) return;
        const ix0 = fx0 | 0;
        const ix1 = fx1 | 0;
        if (ix0 === ix1) {
            if (ix0 < size) rowFrac[ix0] += (fx1 - fx0) * subWeight;
        } else {
            rowFrac[ix0] += (1 - (fx0 - ix0)) * subWeight;
            const endFull = ix1 < size ? ix1 : size;
            if (ix0 + 1 < endFull) {
                rowDiff[ix0 + 1] += subWeight;
                rowDiff[endFull] -= subWeight;
            }
            if (ix1 < size) {
                rowFrac[ix1] += (fx1 - ix1) * subWeight;
            }
        }
    };

    for (let py = 0; py < size; py++) {
        let uniformFullCount = 0;
        let hasPartial = false;

        for (let s = 0; s < 4; s++) {
            const lat = tileYToLat(y + (py + subOffsets[s]) / size, z);
            let bi = Math.floor((lat - south) * invLatSpan);
            if (bi < 0) bi = 0;
            else if (bi >= numBuckets) bi = numBuckets - 1;

            let leftParity = 0;
            const lBucket = leftBuckets[bi];
            const lLen = lBucket.length;
            for (let i = 0; i < lLen; i++) {
                const e = lBucket[i];
                if (lat >= lYMinArr[e] && lat < lYMaxArr[e]) leftParity ^= 1;
            }

            const tBucket = tileBuckets[bi];
            const tLen = tBucket.length;
            xs.length = 0;
            for (let i = 0; i < tLen; i++) {
                const e = tBucket[i];
                const y0 = tYMinArr[e];
                const y1 = tYMaxArr[e];
                if (lat >= y0 && lat < y1) {
                    const ix = tXMinArr[e] + (lat - y0) * tSlopeArr[e];
                    if (ix <= west) leftParity ^= 1;
                    else if (ix < east) xs.push(ix);
                }
            }

            const xLen = xs.length;
            if (xLen === 0) {
                if (leftParity === 1) uniformFullCount++;
                continue;
            }

            if (!hasPartial) {
                rowDiff.fill(0);
                rowFrac.fill(0);
                hasPartial = true;
            }

            if (xLen > 2) xs.sort((a, b) => a - b);
            else if (xLen === 2 && xs[0] > xs[1]) {
                const tmp = xs[0];
                xs[0] = xs[1];
                xs[1] = tmp;
            }

            let idx = 0;
            if (leftParity === 1) {
                addSpan(0, (xs[0] - west) * pxPerDegLon);
                idx = 1;
            }
            for (; idx + 1 < xLen; idx += 2) {
                addSpan((xs[idx] - west) * pxPerDegLon, (xs[idx + 1] - west) * pxPerDegLon);
            }
            if (idx < xLen) {
                addSpan((xs[idx] - west) * pxPerDegLon, size);
            }
        }

        const rowOff = py * size;
        if (!hasPartial) {
            if (uniformFullCount === 4) {
                alpha.fill(255, rowOff, rowOff + size);
                inside += size;
            } else if (uniformFullCount > 0) {
                const a = (uniformFullCount * subWeight + 0.5) | 0;
                alpha.fill(a, rowOff, rowOff + size);
                inside += size;
            }
            continue;
        }

        let running = uniformFullCount * subWeight;
        for (let px = 0; px < size; px++) {
            running += rowDiff[px];
            const v = running + rowFrac[px];
            if (v >= 0.5) {
                alpha[rowOff + px] = v >= 254.5 ? 255 : (v + 0.5) | 0;
                inside++;
            }
        }
    }

    if (inside === 0) {
        return { mode: "empty", alpha: null, inside: 0, bounds };
    }
    return { mode: "mask", alpha, inside, bounds };
}

// 对齐 Apple 原厂瓦片陆地不透明度（实测原厂 CN_z4 / JP_z8 内陆像素 Alpha 全为 255，由 iOS 天气 Metal Shader 统一叠加半透明），
// 确保深港/珠澳/东北-韩国等跨境合成处零亮度断层。
export const AQI_TILE_LAND_ALPHA = 255;

/**
 * 基于全局统一 0.1° 中国大陆 AQI 网格执行像素中心对齐 Catmull-Rom 双三次采样、
 * 4x 海岸线抗锯齿裁剪，并在跨境瓦片无缝合成 Apple 原厂境外/港澳台像素，编码为 Apple weather-map2 16-bit 灰度 agr PNG。
 * @param {{ z: number, x: number, y: number, size?: number, gridValues: Float32Array | Uint16Array, landMask?: ReturnType<typeof rasterizeMainlandLandMask>, applePixels?: Uint8Array | null }} input
 * @returns {Promise<{ png: Uint8Array, minAqi: number, maxAqi: number, nonZeroPixels: number }>}
 */
export async function renderAqiTilePng({ z, x, y, size = 512, gridValues, landMask, applePixels = null }) {
    if (!gridValues || gridValues.length === 0) {
        throw new Error("Global AQI gridValues are required for rendering");
    }
    const maskInfo = landMask ?? rasterizeMainlandLandMask(z, x, y, size);
    const { mode, alpha, bounds } = maskInfo;
    if (mode === "empty") {
        throw new Error("Tile has no Mainland China land pixels");
    }

    // 匹配全局 0.1° 地形网格 Nyquist 频率的自适应双三次采样密度（全层级每 0.1° 网格均 ≥ 1.15 次采样，零细节损失且高缩放提速 4–15×）：
    // z<=4 (225 格): 257×257；z=5 (112 格): 129×129；z=6 (56 格): 65×65；z=7 (28 格): 33×33；z>=8 (≤14 格): 17×17
    const valGridSize = z <= 4 ? 257 : z === 5 ? 129 : z === 6 ? 65 : z === 7 ? 33 : 17;
    const cells = valGridSize - 1;
    const step = 1 / cells;
    const dLon = (bounds.east - bounds.west) * step;
    const scaleToByte = 255 / 500;
    const valGrid = new Float32Array(valGridSize * valGridSize);

    for (let gy = 0; gy < valGridSize; gy++) {
        const lat = tileYToLat(y + gy * step, z);
        if (lat < 17.0 || lat > 55.5) continue;
        const rowOff = gy * valGridSize;
        for (let gx = 0; gx < valGridSize; gx++) {
            const lon = bounds.west + gx * dLon;
            if (lon < 72.0 || lon > 137.0) continue;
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
    const hasApple = !isFull && applePixels instanceof Uint8Array && applePixels.byteLength === size * size * 2;

    // 预计算 X 方向插值索引与权重，并在每行先做一维 Y 插值到 rowBuf，消除 262,144 次重复索引计算
    const gxArr = new Int32Array(size);
    const wxArr = new Float32Array(size);
    const rowBuf = new Float32Array(valGridSize);
    for (let px = 0; px < size; px++) {
        const fx = (px + 0.5) * invScale;
        const g = fx >= cells ? cells - 1 : fx | 0;
        gxArr[px] = g;
        wxArr[px] = fx - g;
    }

    if (isFull) {
        for (let py = 0; py < size; py++) {
            const rowOff = py * rowBytes;
            raw[rowOff] = 0; // PNG Filter: None（对齐 Apple 原厂编码）
            const fy = (py + 0.5) * invScale;
            const gy0 = fy >= cells ? cells - 1 : fy | 0;
            const wy = fy - gy0;
            const wy0 = 1 - wy;
            const r0 = gy0 * valGridSize;
            const r1 = (gy0 + 1) * valGridSize;
            for (let gx = 0; gx < valGridSize; gx++) {
                rowBuf[gx] = valGrid[r0 + gx] * wy0 + valGrid[r1 + gx] * wy;
            }
            let p = rowOff + 1;
            for (let px = 0; px < size; px++) {
                const g = gxArr[px];
                const v0 = rowBuf[g];
                const vFloat = v0 + (rowBuf[g + 1] - v0) * wxArr[px];
                if (vFloat < minByte) minByte = vFloat;
                if (vFloat > maxByte) maxByte = vFloat;
                raw[p] = AQI_TILE_LAND_ALPHA;
                raw[p + 1] = vFloat >= 254.5 ? 255 : vFloat <= 0 ? 0 : (vFloat + 0.5) | 0;
                p += 2;
            }
        }
        nonZeroPixels = size * size;
    } else {
        for (let py = 0; py < size; py++) {
            const rowOff = py * rowBytes;
            raw[rowOff] = 0; // PNG Filter: None（对齐 Apple 原厂编码）
            const fy = (py + 0.5) * invScale;
            const gy0 = fy >= cells ? cells - 1 : fy | 0;
            const wy = fy - gy0;
            const wy0 = 1 - wy;
            const r0 = gy0 * valGridSize;
            const r1 = (gy0 + 1) * valGridSize;
            for (let gx = 0; gx < valGridSize; gx++) {
                rowBuf[gx] = valGrid[r0 + gx] * wy0 + valGrid[r1 + gx] * wy;
            }
            const maskRowOff = py * size;
            const appleRowOff = maskRowOff << 1;

            for (let px = 0; px < size; px++) {
                const a = alpha[maskRowOff + px];
                if (a === 0) {
                    if (hasApple) {
                        const ap = appleRowOff + (px << 1);
                        const appleA = applePixels[ap];
                        if (appleA > 0) {
                            const appleV = applePixels[ap + 1];
                            const p = rowOff + 1 + (px << 1);
                            raw[p] = appleA;
                            raw[p + 1] = appleV;
                            if (appleV < minByte) minByte = appleV;
                            if (appleV > maxByte) maxByte = appleV;
                            nonZeroPixels++;
                        }
                    }
                    continue;
                }

                const g = gxArr[px];
                const v0 = rowBuf[g];
                let vFloat = v0 + (rowBuf[g + 1] - v0) * wxArr[px];
                let outA = a === 255 ? AQI_TILE_LAND_ALPHA : ((a * AQI_TILE_LAND_ALPHA + 127) / 255) | 0;

                if (hasApple && a < 255) {
                    const ap = appleRowOff + (px << 1);
                    const appleA = applePixels[ap];
                    if (appleA > 0) {
                        const appleV = applePixels[ap + 1];
                        const t = a / 255;
                        vFloat = appleV * (1 - t) + vFloat * t;
                        outA = outA >= appleA ? outA : appleA;
                    }
                }

                if (vFloat < minByte) minByte = vFloat;
                if (vFloat > maxByte) maxByte = vFloat;

                // 对齐 Apple 原厂无抖动 16-bit 灰度 agr 编码（由 iOS Metal 硬件线性滤波平滑渲染，消除放大后的磨砂颗粒感）
                const vByte = vFloat >= 254.5 ? 255 : vFloat <= 0 ? 0 : (vFloat + 0.5) | 0;
                const p = rowOff + 1 + (px << 1);
                raw[p] = outA;
                raw[p + 1] = vByte;
                nonZeroPixels++;
            }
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
