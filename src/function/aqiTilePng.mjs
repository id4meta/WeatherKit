import { getChinaMainlandHighResPolygons, pointInFlatRing } from "./chinaMainlandHighRes.mjs";
import { AQI_GRID_SPEC, resolveGridSpecByLength } from "./aqiTileGridStore.mjs";

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    CRC_TABLE[n] = c >>> 0;
}

// 优先使用原生 node:zlib（Cloudflare Workers nodejs_compat 与 Node 均为 C++ 实现，level=1 + memLevel=9 耗时大幅降低，
// 并复用原生 zlib.crc32 加速 6×），无 node:zlib 时无缝回退 JS CRC32 与 Web CompressionStream。
let cachedNodeZlib = null;
let nodeZlibPromise;
const loadNodeZlib = () => {
    if (cachedNodeZlib) return Promise.resolve(cachedNodeZlib);
    return (nodeZlibPromise ??= import("node:zlib")
        .then(mod => {
            cachedNodeZlib = mod;
            return mod;
        })
        .catch(() => null));
};
// 预先启动异步加载，首帧渲染前即缓存同步引用
loadNodeZlib();

export function crc32(bytes) {
    if (typeof cachedNodeZlib?.crc32 === "function") {
        return cachedNodeZlib.crc32(bytes) >>> 0;
    }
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
    const crc = crc32(chunk.subarray(4, 8 + data.length));
    dv.setUint32(8 + data.length, crc, false);
    return chunk;
}

async function deflateZlib(raw) {
    const zlib = cachedNodeZlib ?? (await loadNodeZlib());
    if (typeof zlib?.deflateSync === "function") {
        const out = zlib.deflateSync(raw, { level: 1, memLevel: 9, chunkSize: 131072 });
        return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
    }
    if (typeof CompressionStream !== "function") {
        throw new Error("CompressionStream is unavailable");
    }
    const cs = new CompressionStream("deflate");
    const writer = cs.writable.getWriter();
    const writePromise = writer.write(raw).then(() => writer.close());
    writePromise.catch(() => {});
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

async function inflateZlib(compressed, maxBytes = 0) {
    const zlib = cachedNodeZlib ?? (await loadNodeZlib());
    if (typeof zlib?.inflateSync === "function") {
        try {
            const out = zlib.inflateSync(compressed, maxBytes > 0 ? { maxOutputLength: maxBytes } : undefined);
            return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
        } catch {
            return null;
        }
    }
    if (typeof DecompressionStream !== "function") {
        return null;
    }
    const ds = new DecompressionStream("deflate");
    const writer = ds.writable.getWriter();
    const writePromise = writer.write(compressed).then(() => writer.close());
    writePromise.catch(() => {});
    const reader = ds.readable.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (maxBytes > 0 && total > maxBytes) {
            try { await reader.cancel(); } catch {}
            return null;
        }
        chunks.push(value);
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
            const compressionMethod = pngBytes[dataStart + 10];
            const filterMethod = pngBytes[dataStart + 11];
            const interlaceMethod = pngBytes[dataStart + 12];
            if (
                width !== expectedSize ||
                height !== expectedSize ||
                bitDepth !== 16 ||
                colorType !== 0 ||
                compressionMethod !== 0 ||
                filterMethod !== 0 ||
                interlaceMethod !== 0
            ) {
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

    const stride = width * 2;
    const expectedRaw = height * (stride + 1);
    let raw;
    try {
        raw = await inflateZlib(compressed, expectedRaw + 65536);
    } catch {
        return null;
    }
    if (!raw || raw.byteLength < expectedRaw) return null;

    const pixels = new Uint8Array(height * stride);
    for (let y = 0; y < height; y++) {
        const srcRow = y * (stride + 1);
        const filter = raw[srcRow];
        const sOff = srcRow + 1;
        const dOff = y * stride;
        if (filter === 0) {
            pixels.set(raw.subarray(sOff, sOff + stride), dOff);
        } else if (filter === 1 || (filter === 4 && y === 0)) {
            pixels[dOff] = raw[sOff];
            pixels[dOff + 1] = raw[sOff + 1];
            for (let x = 2; x < stride; x++) {
                pixels[dOff + x] = (raw[sOff + x] + pixels[dOff + x - 2]) & 0xff;
            }
        } else if (filter === 2) {
            if (y === 0) {
                pixels.set(raw.subarray(sOff, sOff + stride), dOff);
            } else {
                const pOff = dOff - stride;
                for (let x = 0; x < stride; x++) {
                    pixels[dOff + x] = (raw[sOff + x] + pixels[pOff + x]) & 0xff;
                }
            }
        } else if (filter === 3) {
            if (y === 0) {
                pixels[dOff] = raw[sOff];
                pixels[dOff + 1] = raw[sOff + 1];
                for (let x = 2; x < stride; x++) {
                    pixels[dOff + x] = (raw[sOff + x] + (pixels[dOff + x - 2] >> 1)) & 0xff;
                }
            } else {
                const pOff = dOff - stride;
                pixels[dOff] = (raw[sOff] + (pixels[pOff] >> 1)) & 0xff;
                pixels[dOff + 1] = (raw[sOff + 1] + (pixels[pOff + 1] >> 1)) & 0xff;
                for (let x = 2; x < stride; x++) {
                    pixels[dOff + x] = (raw[sOff + x] + ((pixels[dOff + x - 2] + pixels[pOff + x]) >> 1)) & 0xff;
                }
            }
        } else if (filter === 4) {
            const pOff = dOff - stride;
            pixels[dOff] = (raw[sOff] + pixels[pOff]) & 0xff;
            pixels[dOff + 1] = (raw[sOff + 1] + pixels[pOff + 1]) & 0xff;
            for (let x = 2; x < stride; x++) {
                const a = pixels[dOff + x - 2];
                const b = pixels[pOff + x];
                const c = pixels[pOff + x - 2];
                const pa0 = b - c;
                const pb0 = a - c;
                const pc0 = pa0 + pb0;
                const pa = pa0 < 0 ? -pa0 : pa0;
                const pb = pb0 < 0 ? -pb0 : pb0;
                const pc = pc0 < 0 ? -pc0 : pc0;
                const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
                pixels[dOff + x] = (raw[sOff + x] + pr) & 0xff;
            }
        } else {
            return null;
        }
    }
    return pixels;
}

async function encodeGrayscale16PngWithCrc(rawScanlines, width, height) {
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
    const idatDv = new DataView(cIDAT.buffer, cIDAT.byteOffset, cIDAT.byteLength);
    const idatCrc = idatDv.getUint32(cIDAT.byteLength - 4, false);

    const png = new Uint8Array(PNG_SIGNATURE.length + cIHDR.length + cIDAT.length + cIEND.length);
    let p = 0;
    png.set(PNG_SIGNATURE, p); p += PNG_SIGNATURE.length;
    png.set(cIHDR, p); p += cIHDR.length;
    png.set(cIDAT, p); p += cIDAT.length;
    png.set(cIEND, p);
    return { png, idatCrc };
}

/**
 * 将原始过滤扫描线封装为 16-bit 灰度 PNG（colorType=0, bitDepth=16, filter=0，与 Apple 原厂编码 100% 一致）。
 * @param {Uint8Array} rawScanlines - 长度必须为 height * (width * 2 + 1)
 * @param {number} width
 * @param {number} height
 * @returns {Promise<Uint8Array>}
 */
export async function encodeGrayscale16Png(rawScanlines, width, height) {
    const { png } = await encodeGrayscale16PngWithCrc(rawScanlines, width, height);
    return png;
}

const RAD_TO_DEG = 180 / Math.PI;

export function tileXToLon(x, z) {
    return (x / 2 ** z) * 360 - 180;
}

export function tileYToLat(y, z) {
    const n = Math.PI - (2 * Math.PI * y) / 2 ** z;
    const e = Math.exp(n);
    return RAD_TO_DEG * Math.atan(0.5 * (e - 1 / e));
}

export function tileBounds(z, x, y) {
    return {
        west: tileXToLon(x, z),
        east: tileXToLon(x + 1, z),
        north: tileYToLat(y, z),
        south: tileYToLat(y + 1, z),
    };
}

// 惰性构建一次多边形 32 边分块包围盒索引（< 0.2ms，常驻 isolate），
// 使中高缩放瓦片（z>=5）O(1) 批量剪枝 95% 以上远离瓦片的国界/海岸线边。
const POLY_CHUNK_EDGES = 32;
let cachedPolyIndex = null;

function getIndexedPolygons() {
    if (cachedPolyIndex) return cachedPolyIndex;
    const polys = getChinaMainlandHighResPolygons();
    const indexed = new Array(polys.length);
    for (let p = 0; p < polys.length; p++) {
        const [bbox, ring] = polys[p];
        const edgeCount = ring.length >> 1;
        const numChunks = Math.ceil(edgeCount / POLY_CHUNK_EDGES);
        const chunkBbox = new Float64Array(numChunks * 4);
        for (let c = 0; c < numChunks; c++) {
            const eStart = c * POLY_CHUNK_EDGES;
            const eEnd = Math.min(edgeCount, eStart + POLY_CHUNK_EDGES);
            let minX = Number.POSITIVE_INFINITY;
            let maxX = Number.NEGATIVE_INFINITY;
            let minY = Number.POSITIVE_INFINITY;
            let maxY = Number.NEGATIVE_INFINITY;
            for (let e = eStart; e < eEnd; e++) {
                const i = e << 1;
                const j = i === 0 ? ring.length - 2 : i - 2;
                const x1 = ring[i];
                const y1 = ring[i + 1];
                const x2 = ring[j];
                const y2 = ring[j + 1];
                if (x1 < minX) minX = x1;
                if (x1 > maxX) maxX = x1;
                if (x2 < minX) minX = x2;
                if (x2 > maxX) maxX = x2;
                if (y1 < minY) minY = y1;
                if (y1 > maxY) maxY = y1;
                if (y2 < minY) minY = y2;
                if (y2 > maxY) maxY = y2;
            }
            const o = c << 2;
            chunkBbox[o] = minX;
            chunkBbox[o + 1] = maxX;
            chunkBbox[o + 2] = minY;
            chunkBbox[o + 3] = maxY;
        }
        indexed[p] = { bbox, ring, edgeCount, numChunks, chunkBbox };
    }
    cachedPolyIndex = indexed;
    return indexed;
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
    const polys = getIndexedPolygons();
    const activePolys = [];
    for (let p = 0; p < polys.length; p++) {
        const poly = polys[p];
        const [minLon, maxLon, minLat, maxLat] = poly.bbox;
        if (east < minLon || west > maxLon || north < minLat || south > maxLat) continue;
        activePolys.push(poly);
    }
    if (activePolys.length === 0) return "empty";

    for (let p = 0; p < activePolys.length; p++) {
        const { ring, edgeCount, numChunks, chunkBbox } = activePolys[p];
        for (let c = 0; c < numChunks; c++) {
            const o = c << 2;
            if (chunkBbox[o + 1] < west || chunkBbox[o] > east || chunkBbox[o + 3] < south || chunkBbox[o + 2] > north) continue;
            const eStart = c * POLY_CHUNK_EDGES;
            const eEnd = eStart + POLY_CHUNK_EDGES < edgeCount ? eStart + POLY_CHUNK_EDGES : edgeCount;
            for (let e = eStart; e < eEnd; e++) {
                const i = e << 1;
                const j = i === 0 ? ring.length - 2 : i - 2;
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
    }

    const cLon = (west + east) * 0.5;
    const cLat = (south + north) * 0.5;
    for (let p = 0; p < activePolys.length; p++) {
        const { bbox, ring } = activePolys[p];
        if (cLon < bbox[0] || cLon > bbox[1] || cLat < bbox[2] || cLat > bbox[3]) continue;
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
 * 高精度像素级（512x512 / 256x256）中国大陆陆地蒙版光栅化器（分块包围盒剪枝 + O(E) 行桶活动边表 + 左侧事件扫描）：
 * - 纯瓦片外快速返回 mode="empty"（< 0.1ms）；
 * - 纯内陆瓦片（无任何边界线穿过瓦片矩形且中心在内）快速返回 mode="full"（< 0.1ms）；
 * - 海岸线/国界瓦片使用 2x 垂直子行 + 水平解析覆盖度计算 1.0px 丝滑抗锯齿 Alpha（对齐 Apple 原厂锐度，跨瓦片无缝），
 *   同时输出每行陆地水平包络 [rowMinPx, rowMaxPx]，供渲染阶段零损耗跳过海面/境外网格单元。
 * @param {number} z
 * @param {number} x
 * @param {number} y
 * @param {number} [size=512]
 */
export function rasterizeMainlandLandMask(z, x, y, size = 512) {
    const bounds = tileBounds(z, x, y);
    const { west, east, south, north } = bounds;
    const polys = getIndexedPolygons();

    const activePolys = [];
    for (let p = 0; p < polys.length; p++) {
        const poly = polys[p];
        const [minLon, maxLon, minLat, maxLat] = poly.bbox;
        if (east < minLon || west > maxLon || north < minLat || south > maxLat) continue;
        activePolys.push(poly);
    }

    if (activePolys.length === 0) {
        return { mode: "empty", alpha: null, inside: 0, bounds, rowMinPx: null, rowMaxPx: null };
    }

    // 收集与瓦片纬度范围相交的边（经 32 边分块包围盒批量剪枝）：
    // - 严格位于瓦片右侧（loX > east）的边永不影响瓦片内奇偶性，直接丢弃；
    // - 严格位于瓦片左侧（hiX < west）的边仅在 loY/hiY 处翻转左侧奇偶，排序后按扫描线 O(1) 摊还推进；
    // - 与 [west, east] 相交的边直接按起始像素行挂入 O(E) 行桶活动边表，零比较排序。
    const tileYMin = [];
    const tileYMax = [];
    const tileXAtMin = [];
    const tileSlope = [];
    const leftEvents = [];
    let anyEdgeTouchesTile = false;

    for (let p = 0; p < activePolys.length; p++) {
        const { ring, edgeCount, numChunks, chunkBbox } = activePolys[p];
        for (let c = 0; c < numChunks; c++) {
            const o = c << 2;
            // 整块在瓦片纬度范围外或在瓦片东侧：一次跳过 32 条边
            if (chunkBbox[o + 3] < south || chunkBbox[o + 2] > north || chunkBbox[o] > east) continue;
            const chunkAllLeft = chunkBbox[o + 1] < west;
            const eStart = c * POLY_CHUNK_EDGES;
            const eEnd = eStart + POLY_CHUNK_EDGES < edgeCount ? eStart + POLY_CHUNK_EDGES : edgeCount;
            if (chunkAllLeft) {
                for (let e = eStart; e < eEnd; e++) {
                    const i = e << 1;
                    const j = i === 0 ? ring.length - 2 : i - 2;
                    const y1 = ring[i + 1];
                    const y2 = ring[j + 1];
                    if (y1 === y2) continue;
                    const loY = y1 < y2 ? y1 : y2;
                    const hiY = y1 < y2 ? y2 : y1;
                    if (hiY < south || loY > north) continue;
                    leftEvents.push(loY, hiY);
                }
            } else {
                for (let e = eStart; e < eEnd; e++) {
                    const i = e << 1;
                    const j = i === 0 ? ring.length - 2 : i - 2;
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
                        leftEvents.push(loY, hiY);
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
        }
    }

    if (!anyEdgeTouchesTile) {
        const cLon = (west + east) * 0.5;
        const cLat = (south + north) * 0.5;
        let insideCenter = false;
        for (let p = 0; p < activePolys.length; p++) {
            const { bbox, ring } = activePolys[p];
            if (cLon < bbox[0] || cLon > bbox[1] || cLat < bbox[2] || cLat > bbox[3]) continue;
            if (pointInFlatRing(cLon, cLat, ring)) {
                insideCenter = true;
                break;
            }
        }
        if (insideCenter) {
            return { mode: "full", alpha: null, inside: size * size, bounds, rowMinPx: null, rowMaxPx: null };
        }
        return { mode: "empty", alpha: null, inside: 0, bounds, rowMinPx: null, rowMaxPx: null };
    }

    // 左侧边事件排序（Float64Array 原生 C++ 升序排序，扫描线从北向南递减推进指针）
    const leftArr = Float64Array.from(leftEvents);
    leftArr.sort();
    let leftPtr = leftArr.length - 1;
    let baseLeftParity = 0;

    const alpha = new Uint8Array(size * size);
    const rowMinPx = new Int16Array(size);
    const rowMaxPx = new Int16Array(size);
    const rowDiff = new Float32Array(size + 1);
    const rowFrac = new Float32Array(size);
    const xs = new Float64Array(256);
    let xsBuf = xs;
    const pxPerDegLon = size / (east - west);
    const subWeight = 127.5; // 255 / 2（2x 垂直子行 + 水平解析覆盖）
    let inside = 0;

    // 像素边纬度递推（零循环内 Math.exp，每像素仅 1 次 Math.atan；同时作为精确行桶二分索引，省去每条边 Math.asinh/tan）
    const scale2z = 2 ** z;
    const scaleN = (2 * Math.PI) / (size * scale2z);
    const expStep = Math.exp(-scaleN);
    let expN = Math.exp(Math.PI - (2 * Math.PI * y) / scale2z);
    const rowLatTop = new Float64Array(size + 1);
    rowLatTop[0] = RAD_TO_DEG * Math.atan(0.5 * (expN - 1 / expN));
    for (let py = 1; py <= size; py++) {
        expN *= expStep;
        rowLatTop[py] = RAD_TO_DEG * Math.atan(0.5 * (expN - 1 / expN));
    }

    // O(E) 行桶链表：按每条边 hiY 二分定位精准像素行号（9 次比较，零三角函数，零比较排序）
    const tCount = tileYMin.length;
    const tYMinArr = Float64Array.from(tileYMin);
    const tYMaxArr = Float64Array.from(tileYMax);
    const tXMinArr = Float64Array.from(tileXAtMin);
    const tSlopeArr = Float64Array.from(tileSlope);
    const bucketHead = new Int32Array(size).fill(-1);
    const bucketNext = new Int32Array(tCount);
    for (let e = 0; e < tCount; e++) {
        const hiY = tYMaxArr[e];
        let pyStart = 0;
        if (hiY < north) {
            let lo = 0;
            let hi = size - 1;
            while (lo < hi) {
                const mid = (lo + hi) >> 1;
                if (rowLatTop[mid + 1] >= hiY) lo = mid + 1;
                else hi = mid;
            }
            pyStart = lo;
        }
        bucketNext[e] = bucketHead[pyStart];
        bucketHead[pyStart] = e;
    }

    const activeEdges = new Int32Array(tCount);
    let activeLen = 0;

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
        const latTop = rowLatTop[py];
        const latBot = rowLatTop[py + 1];
        const dLat = latBot - latTop; // negative
        const rowOff = py * size;

        // 将本行起始的新边并入活动边表
        for (let e = bucketHead[py]; e !== -1; e = bucketNext[e]) {
            activeEdges[activeLen++] = e;
        }

        // 整行零边快速通道：当前无活动边且本像素纬度区间无左侧边端点翻转
        if (activeLen === 0 && (leftPtr < 0 || leftArr[leftPtr] <= latBot)) {
            if (baseLeftParity === 1) {
                alpha.fill(255, rowOff, rowOff + size);
                inside += size;
                rowMinPx[py] = 0;
                rowMaxPx[py] = size - 1;
            } else {
                rowMinPx[py] = size;
                rowMaxPx[py] = -1;
            }
            continue;
        }

        let uniformFullCount = 0;
        let hasPartial = false;

        for (let s = 0; s < 2; s++) {
            const lat = latTop + dLat * (0.25 + s * 0.5);

            while (leftPtr >= 0 && leftArr[leftPtr] > lat) {
                baseLeftParity ^= 1;
                leftPtr--;
            }

            let leftParity = baseLeftParity;
            let xLen = 0;
            for (let i = 0; i < activeLen; i++) {
                const e = activeEdges[i];
                const y0 = tYMinArr[e];
                if (y0 > lat) {
                    activeEdges[i] = activeEdges[--activeLen];
                    i--;
                    continue;
                }
                if (tYMaxArr[e] <= lat) continue;
                const ix = tXMinArr[e] + (lat - y0) * tSlopeArr[e];
                if (ix <= west) leftParity ^= 1;
                else if (ix < east) {
                    if (xLen === xsBuf.length) {
                        const grown = new Float64Array(xsBuf.length * 2);
                        grown.set(xsBuf);
                        xsBuf = grown;
                    }
                    xsBuf[xLen++] = ix;
                }
            }

            if (xLen === 0) {
                if (leftParity === 1) uniformFullCount++;
                continue;
            }

            if (!hasPartial) {
                rowDiff.fill(0);
                rowFrac.fill(0);
                hasPartial = true;
            }

            // 小数组内联插入排序（典型 2..16 个交点，零回调开销）
            for (let i = 1; i < xLen; i++) {
                const key = xsBuf[i];
                let j = i - 1;
                while (j >= 0 && xsBuf[j] > key) {
                    xsBuf[j + 1] = xsBuf[j];
                    j--;
                }
                xsBuf[j + 1] = key;
            }

            let idx = 0;
            if (leftParity === 1) {
                addSpan(0, (xsBuf[0] - west) * pxPerDegLon);
                idx = 1;
            }
            for (; idx + 1 < xLen; idx += 2) {
                addSpan((xsBuf[idx] - west) * pxPerDegLon, (xsBuf[idx + 1] - west) * pxPerDegLon);
            }
            if (idx < xLen) {
                addSpan((xsBuf[idx] - west) * pxPerDegLon, size);
            }
        }

        if (!hasPartial) {
            if (uniformFullCount === 2) {
                alpha.fill(255, rowOff, rowOff + size);
                inside += size;
                rowMinPx[py] = 0;
                rowMaxPx[py] = size - 1;
            } else if (uniformFullCount > 0) {
                const a = (uniformFullCount * subWeight + 0.5) | 0;
                alpha.fill(a, rowOff, rowOff + size);
                inside += size;
                rowMinPx[py] = 0;
                rowMaxPx[py] = size - 1;
            } else {
                rowMinPx[py] = size;
                rowMaxPx[py] = -1;
            }
            continue;
        }

        let running = uniformFullCount * subWeight;
        let minP = size;
        let maxP = -1;
        for (let px = 0; px < size; px++) {
            running += rowDiff[px];
            const v = running + rowFrac[px];
            if (v >= 0.5) {
                alpha[rowOff + px] = v >= 254.5 ? 255 : (v + 0.5) | 0;
                if (minP === size) minP = px;
                maxP = px;
                inside++;
            }
        }
        rowMinPx[py] = minP;
        rowMaxPx[py] = maxP;
    }

    if (inside === 0) {
        return { mode: "empty", alpha: null, inside: 0, bounds, rowMinPx: null, rowMaxPx: null };
    }
    return { mode: "mask", alpha, inside, bounds, rowMinPx, rowMaxPx };
}

// 对齐 Apple 原厂瓦片陆地不透明度（实测原厂 CN_z4 / JP_z8 内陆像素 Alpha 全为 255，由 iOS 天气 Metal Shader 统一叠加半透明），
// 确保深港/珠澳/东北-韩国等跨境合成处零亮度断层。
export const AQI_TILE_LAND_ALPHA = 255;

const GRID_LAT_MIN = AQI_GRID_SPEC.LAT_MIN;
const GRID_LON_MIN = AQI_GRID_SPEC.LON_MIN;
const GRID_INV_STEP = 1 / AQI_GRID_SPEC.STEP;
const GRID_ROWS = AQI_GRID_SPEC.ROWS;
const GRID_COLS = AQI_GRID_SPEC.COLS;
const GRID_MAX_FR = GRID_ROWS - 1.0001;
const GRID_MAX_FC = GRID_COLS - 1.0001;

function copyAppleSpanStats(applePixels, raw, rowOff, appleRowOff, pxStart, pxEnd, stats) {
    if (pxStart >= pxEnd) return;
    const byteStart = appleRowOff + (pxStart << 1);
    const byteEnd = appleRowOff + (pxEnd << 1);
    raw.set(applePixels.subarray(byteStart, byteEnd), rowOff + 1 + (pxStart << 1));
    let minByte = stats.minByte;
    let maxByte = stats.maxByte;
    let nonZero = stats.nonZeroPixels;
    for (let ap = byteStart; ap < byteEnd; ap += 2) {
        if (applePixels[ap] !== 0) {
            const appleV = applePixels[ap + 1];
            if (appleV < minByte) minByte = appleV;
            if (appleV > maxByte) maxByte = appleV;
            nonZero++;
        }
    }
    stats.minByte = minByte;
    stats.maxByte = maxByte;
    stats.nonZeroPixels = nonZero;
}

function buildActiveValMask(isPowerDivisible, cells, valGridSize, pxPerCell, size, alpha, rowMinPx, rowMaxPx, gxArr, invScale) {
    const activeVal = new Uint8Array(valGridSize * valGridSize);
    if (isPowerDivisible && pxPerCell === 2) {
        for (let gy = 0; gy < cells; gy++) {
            const py0 = gy << 1;
            const py1 = py0 + 1;
            const mn0 = rowMinPx ? rowMinPx[py0] : 0;
            const mx0 = rowMaxPx ? rowMaxPx[py0] : size - 1;
            const mn1 = rowMinPx ? rowMinPx[py1] : 0;
            const mx1 = rowMaxPx ? rowMaxPx[py1] : size - 1;
            const rowBandMin = mn0 < mn1 ? mn0 : mn1;
            const rowBandMax = mx0 > mx1 ? mx0 : mx1;
            if (rowBandMin > rowBandMax) continue;
            const gxStart = rowBandMin >> 1;
            const gxEnd = rowBandMax >> 1;
            const vr0 = gy * valGridSize;
            const vr1 = vr0 + valGridSize;
            const off0 = py0 * size;
            const off1 = py1 * size;
            for (let gx = gxStart; gx <= gxEnd; gx++) {
                const px0 = gx << 1;
                if ((alpha[off0 + px0] | alpha[off0 + px0 + 1] | alpha[off1 + px0] | alpha[off1 + px0 + 1]) !== 0) {
                    activeVal[vr0 + gx] = 1;
                    activeVal[vr0 + gx + 1] = 1;
                    activeVal[vr1 + gx] = 1;
                    activeVal[vr1 + gx + 1] = 1;
                }
            }
        }
        return activeVal;
    }
    if (isPowerDivisible) {
        for (let gy = 0; gy < cells; gy++) {
            const py0 = gy * pxPerCell;
            const py1 = py0 + pxPerCell;
            let rowBandMin = size;
            let rowBandMax = -1;
            for (let py = py0; py < py1; py++) {
                const mn = rowMinPx ? rowMinPx[py] : 0;
                const mx = rowMaxPx ? rowMaxPx[py] : size - 1;
                if (mn < rowBandMin) rowBandMin = mn;
                if (mx > rowBandMax) rowBandMax = mx;
            }
            if (rowBandMin > rowBandMax) continue;
            const gxStart = (rowBandMin / pxPerCell) | 0;
            const gxEnd = (rowBandMax / pxPerCell) | 0;
            const vr0 = gy * valGridSize;
            const vr1 = vr0 + valGridSize;
            for (let gx = gxStart; gx <= gxEnd; gx++) {
                const px0 = gx * pxPerCell;
                const px1 = px0 + pxPerCell;
                let hit = false;
                for (let py = py0; py < py1 && !hit; py++) {
                    const off = py * size;
                    for (let px = px0; px < px1; px++) {
                        if (alpha[off + px] > 0) {
                            hit = true;
                            break;
                        }
                    }
                }
                if (hit) {
                    activeVal[vr0 + gx] = 1;
                    activeVal[vr0 + gx + 1] = 1;
                    activeVal[vr1 + gx] = 1;
                    activeVal[vr1 + gx + 1] = 1;
                }
            }
        }
        return activeVal;
    }
    for (let py = 0; py < size; py++) {
        const minP = rowMinPx ? rowMinPx[py] : 0;
        const maxP = rowMaxPx ? rowMaxPx[py] : size - 1;
        if (minP > maxP) continue;
        const fy = (py + 0.5) * invScale;
        const gy0 = fy >= cells ? cells - 1 : fy | 0;
        const vr0 = gy0 * valGridSize;
        const vr1 = vr0 + valGridSize;
        const maskRowOff = py * size;
        for (let px = minP; px <= maxP; px++) {
            if (alpha[maskRowOff + px] > 0) {
                const g = gxArr[px];
                activeVal[vr0 + g] = 1;
                activeVal[vr0 + g + 1] = 1;
                activeVal[vr1 + g] = 1;
                activeVal[vr1 + g + 1] = 1;
            }
        }
    }
    return activeVal;
}

function sampleDirectBilinearZ3({
    z, y, size, bounds, alpha, rowMinPx, rowMaxPx, hasApple, applePixels,
    gridValues, gridLatMin, gridLonMin, gridInvStep, gridRows, gridCols, gridMaxFr, gridMaxFc,
    unitScale, scaleToByte, raw,
}) {
    const dLonPx = (bounds.east - bounds.west) / size;
    const colC1 = new Int32Array(size);
    const colC2 = new Int32Array(size);
    const colW0 = new Float32Array(size);
    const colW1 = new Float32Array(size);
    for (let px = 0; px < size; px++) {
        const lon = bounds.west + (px + 0.5) * dLonPx;
        let fc = (lon - gridLonMin) * gridInvStep;
        if (fc < 0) fc = 0;
        else if (fc > gridMaxFc) fc = gridMaxFc;
        const c1 = fc | 0;
        const tc = fc - c1;
        colC1[px] = c1;
        colC2[px] = c1 + 1 < gridCols ? c1 + 1 : gridCols - 1;
        colW0[px] = 1 - tc;
        colW1[px] = tc;
    }

    const rowBytes = size * 2 + 1;
    const scale2z = 2 ** z;
    const pxScaleN = (2 * Math.PI) / (size * scale2z);
    const pxExpStep = Math.exp(-pxScaleN);
    let pxExpN = Math.exp(Math.PI - (2 * Math.PI * (y + 0.5 / size)) / scale2z);
    const stats = { minByte: 255, maxByte: 0, nonZeroPixels: 0 };
    const valueScale = unitScale * scaleToByte;

    for (let py = 0; py < size; py++) {
        const lat = RAD_TO_DEG * Math.atan(0.5 * (pxExpN - 1 / pxExpN));
        pxExpN *= pxExpStep;
        const minP = rowMinPx ? rowMinPx[py] : 0;
        const maxP = rowMaxPx ? rowMaxPx[py] : size - 1;
        const rowOff = py * rowBytes;
        const maskRowOff = py * size;
        const appleRowOff = maskRowOff << 1;

        if (minP > maxP) {
            if (hasApple) copyAppleSpanStats(applePixels, raw, rowOff, appleRowOff, 0, size, stats);
            continue;
        }
        if (hasApple) {
            if (minP > 0) copyAppleSpanStats(applePixels, raw, rowOff, appleRowOff, 0, minP, stats);
            if (maxP + 1 < size) copyAppleSpanStats(applePixels, raw, rowOff, appleRowOff, maxP + 1, size, stats);
        }

        let fr = (lat - gridLatMin) * gridInvStep;
        if (fr < 0) fr = 0;
        else if (fr > gridMaxFr) fr = gridMaxFr;
        const r1 = fr | 0;
        const tr = fr - r1;
        const tr0 = 1 - tr;
        const r1o = r1 * gridCols;
        const r2 = (r1 + 1 < gridRows ? r1 + 1 : gridRows - 1) * gridCols;

        let minByte = stats.minByte;
        let maxByte = stats.maxByte;
        let nonZero = stats.nonZeroPixels;

        for (let px = minP; px <= maxP; px++) {
            const a = alpha[maskRowOff + px];
            if (a === 0) {
                if (hasApple) {
                    const ap = appleRowOff + (px << 1);
                    const appleA = applePixels[ap];
                    if (appleA !== 0) {
                        const appleV = applePixels[ap + 1];
                        const p = rowOff + 1 + (px << 1);
                        raw[p] = appleA;
                        raw[p + 1] = appleV;
                        if (appleV < minByte) minByte = appleV;
                        if (appleV > maxByte) maxByte = appleV;
                        nonZero++;
                    }
                }
                continue;
            }

            const c1 = colC1[px];
            const c2 = colC2[px];
            const w0 = colW0[px];
            const w1 = colW1[px];
            const vTop = gridValues[r1o + c1] * w0 + gridValues[r1o + c2] * w1;
            const vBot = gridValues[r2 + c1] * w0 + gridValues[r2 + c2] * w1;
            let vFloat = (vTop * tr0 + vBot * tr) * valueScale;
            if (vFloat < 0) vFloat = 0;
            else if (vFloat > 255) vFloat = 255;

            let outA = a;
            if (hasApple && a < 255) {
                const ap = appleRowOff + (px << 1);
                const appleA = applePixels[ap];
                if (appleA !== 0) {
                    const appleV = applePixels[ap + 1];
                    const t = a * (1 / 255);
                    vFloat = appleV * (1 - t) + vFloat * t;
                    outA = a + appleA;
                    if (outA > 255) outA = 255;
                }
            }
            if (vFloat < minByte) minByte = vFloat;
            if (vFloat > maxByte) maxByte = vFloat;
            const p = rowOff + 1 + (px << 1);
            raw[p] = outA;
            raw[p + 1] = vFloat >= 254.5 ? 255 : (vFloat + 0.5) | 0;
            nonZero++;
        }
        stats.minByte = minByte;
        stats.maxByte = maxByte;
        stats.nonZeroPixels = nonZero;
    }
    return stats;
}

function sampleValGridBilinear({
    z, y, valGridSize, step, dLon, bounds, activeVal, valGrid,
    gridValues, gridLatMin, gridLonMin, gridInvStep, gridRows, gridCols, gridMaxFr, gridMaxFc,
    unitScale, scaleToByte,
}) {
    const colC1 = new Int32Array(valGridSize);
    const colC2 = new Int32Array(valGridSize);
    const colW0 = new Float32Array(valGridSize);
    const colW1 = new Float32Array(valGridSize);

    let firstValidGx = valGridSize;
    let lastValidGx = -1;
    for (let gx = 0; gx < valGridSize; gx++) {
        const lon = bounds.west + gx * dLon;
        if (lon < 72.0 || lon > 137.0) continue;
        if (firstValidGx === valGridSize) firstValidGx = gx;
        lastValidGx = gx;
        let fc = (lon - gridLonMin) * gridInvStep;
        if (fc < 0) fc = 0;
        else if (fc > gridMaxFc) fc = gridMaxFc;
        const c1 = fc | 0;
        const tc = fc - c1;
        colC1[gx] = c1;
        colC2[gx] = c1 + 1 < gridCols ? c1 + 1 : gridCols - 1;
        colW0[gx] = 1 - tc;
        colW1[gx] = tc;
    }

    let gridMinByte = 255;
    let gridMaxByte = 0;
    if (firstValidGx > lastValidGx) return { gridMinByte, gridMaxByte };

    const scale2z = 2 ** z;
    const vgScaleN = (2 * Math.PI * step) / scale2z;
    const vgExpStep = Math.exp(-vgScaleN);
    let vgExpN = Math.exp(Math.PI - (2 * Math.PI * y) / scale2z);
    const valueScale = unitScale * scaleToByte;

    for (let gy = 0; gy < valGridSize; gy++) {
        const lat = RAD_TO_DEG * Math.atan(0.5 * (vgExpN - 1 / vgExpN));
        vgExpN *= vgExpStep;
        if (lat < 17.0 || lat > 55.5) continue;

        const rowOff = gy * valGridSize;
        let fr = (lat - gridLatMin) * gridInvStep;
        if (fr < 0) fr = 0;
        else if (fr > gridMaxFr) fr = gridMaxFr;
        const r1 = fr | 0;
        const tr = fr - r1;
        const tr0 = 1 - tr;
        const r1o = r1 * gridCols;
        const r2 = (r1 + 1 < gridRows ? r1 + 1 : gridRows - 1) * gridCols;

        if (activeVal) {
            for (let gx = firstValidGx; gx <= lastValidGx; gx++) {
                if (activeVal[rowOff + gx] === 0) continue;
                const c1 = colC1[gx];
                const c2 = colC2[gx];
                const w0 = colW0[gx];
                const w1 = colW1[gx];
                const vTop = gridValues[r1o + c1] * w0 + gridValues[r1o + c2] * w1;
                const vBot = gridValues[r2 + c1] * w0 + gridValues[r2 + c2] * w1;
                let byteVal = (vTop * tr0 + vBot * tr) * valueScale;
                if (byteVal < 0) byteVal = 0;
                else if (byteVal > 255) byteVal = 255;
                valGrid[rowOff + gx] = byteVal;
                if (byteVal < gridMinByte) gridMinByte = byteVal;
                if (byteVal > gridMaxByte) gridMaxByte = byteVal;
            }
        } else {
            for (let gx = firstValidGx; gx <= lastValidGx; gx++) {
                const c1 = colC1[gx];
                const c2 = colC2[gx];
                const w0 = colW0[gx];
                const w1 = colW1[gx];
                const vTop = gridValues[r1o + c1] * w0 + gridValues[r1o + c2] * w1;
                const vBot = gridValues[r2 + c1] * w0 + gridValues[r2 + c2] * w1;
                let byteVal = (vTop * tr0 + vBot * tr) * valueScale;
                if (byteVal < 0) byteVal = 0;
                else if (byteVal > 255) byteVal = 255;
                valGrid[rowOff + gx] = byteVal;
                if (byteVal < gridMinByte) gridMinByte = byteVal;
                if (byteVal > gridMaxByte) gridMaxByte = byteVal;
            }
        }
    }
    return { gridMinByte, gridMaxByte };
}

function sampleValGridBicubic({
    z, y, valGridSize, step, dLon, bounds, activeVal, valGrid,
    gridValues, gridLatMin, gridLonMin, gridInvStep, gridRows, gridCols, gridMaxFr, gridMaxFc,
    unitScale, scaleToByte,
}) {
    const colC0 = new Int32Array(valGridSize);
    const colC1 = new Int32Array(valGridSize);
    const colC2 = new Int32Array(valGridSize);
    const colC3 = new Int32Array(valGridSize);
    const colW0 = new Float32Array(valGridSize);
    const colW1 = new Float32Array(valGridSize);
    const colW2 = new Float32Array(valGridSize);
    const colW3 = new Float32Array(valGridSize);

    let firstValidGx = valGridSize;
    let lastValidGx = -1;
    for (let gx = 0; gx < valGridSize; gx++) {
        const lon = bounds.west + gx * dLon;
        if (lon < 72.0 || lon > 137.0) continue;
        if (firstValidGx === valGridSize) firstValidGx = gx;
        lastValidGx = gx;

        let fc = (lon - gridLonMin) * gridInvStep;
        if (fc < 0) fc = 0;
        else if (fc > gridMaxFc) fc = gridMaxFc;
        const c1 = fc | 0;
        const tc = fc - c1;
        const tc2 = tc * tc;
        const tc3 = tc2 * tc;

        colC0[gx] = c1 > 0 ? c1 - 1 : 0;
        colC1[gx] = c1;
        colC2[gx] = c1 + 1 < gridCols ? c1 + 1 : gridCols - 1;
        colC3[gx] = c1 + 2 < gridCols ? c1 + 2 : gridCols - 1;
        colW0[gx] = -0.5 * tc + tc2 - 0.5 * tc3;
        colW1[gx] = 1 - 2.5 * tc2 + 1.5 * tc3;
        colW2[gx] = 0.5 * tc + 2 * tc2 - 1.5 * tc3;
        colW3[gx] = -0.5 * tc2 + 0.5 * tc3;
    }

    let gridMinByte = 255;
    let gridMaxByte = 0;
    if (firstValidGx > lastValidGx) return { gridMinByte, gridMaxByte };

    const scale2z = 2 ** z;
    const vgScaleN = (2 * Math.PI * step) / scale2z;
    const vgExpStep = Math.exp(-vgScaleN);
    let vgExpN = Math.exp(Math.PI - (2 * Math.PI * y) / scale2z);

    for (let gy = 0; gy < valGridSize; gy++) {
        const lat = RAD_TO_DEG * Math.atan(0.5 * (vgExpN - 1 / vgExpN));
        vgExpN *= vgExpStep;
        if (lat < 17.0 || lat > 55.5) continue;

        const rowOff = gy * valGridSize;
        let fr = (lat - gridLatMin) * gridInvStep;
        if (fr < 0) fr = 0;
        else if (fr > gridMaxFr) fr = gridMaxFr;
        const r1 = fr | 0;
        const tr = fr - r1;
        const tr2 = tr * tr;
        const tr3 = tr2 * tr;
        const v0w = -0.5 * tr + tr2 - 0.5 * tr3;
        const v1w = 1 - 2.5 * tr2 + 1.5 * tr3;
        const v2w = 0.5 * tr + 2 * tr2 - 1.5 * tr3;
        const v3w = -0.5 * tr2 + 0.5 * tr3;

        const r0 = (r1 > 0 ? r1 - 1 : 0) * gridCols;
        const r1o = r1 * gridCols;
        const r2 = (r1 + 1 < gridRows ? r1 + 1 : gridRows - 1) * gridCols;
        const r3 = (r1 + 2 < gridRows ? r1 + 2 : gridRows - 1) * gridCols;

        for (let gx = firstValidGx; gx <= lastValidGx; gx++) {
            if (activeVal && activeVal[rowOff + gx] === 0) continue;

            const c0 = colC0[gx];
            const c1 = colC1[gx];
            const c2 = colC2[gx];
            const c3 = colC3[gx];
            const w0 = colW0[gx];
            const w1 = colW1[gx];
            const w2 = colW2[gx];
            const w3 = colW3[gx];

            const g11 = gridValues[r1o + c1];
            const g12 = gridValues[r1o + c2];
            const g21 = gridValues[r2 + c1];
            const g22 = gridValues[r2 + c2];

            const q0 = gridValues[r0 + c0] * w0 + gridValues[r0 + c1] * w1 + gridValues[r0 + c2] * w2 + gridValues[r0 + c3] * w3;
            const q1 = gridValues[r1o + c0] * w0 + g11 * w1 + g12 * w2 + gridValues[r1o + c3] * w3;
            const q2 = gridValues[r2 + c0] * w0 + g21 * w1 + g22 * w2 + gridValues[r2 + c3] * w3;
            const q3 = gridValues[r3 + c0] * w0 + gridValues[r3 + c1] * w1 + gridValues[r3 + c2] * w2 + gridValues[r3 + c3] * w3;

            let rawVal = q0 * v0w + q1 * v1w + q2 * v2w + q3 * v3w;
            let lo = g11 < g12 ? g11 : g12;
            if (g21 < lo) lo = g21;
            if (g22 < lo) lo = g22;
            let hi = g11 > g12 ? g11 : g12;
            if (g21 > hi) hi = g21;
            if (g22 > hi) hi = g22;
            if (rawVal < lo) rawVal = lo;
            else if (rawVal > hi) rawVal = hi;

            let aqi = rawVal * unitScale;
            if (aqi < 0) aqi = 0;
            else if (aqi > 500) aqi = 500;
            else if (!(aqi >= 0)) aqi = 45;

            const byteVal = aqi * scaleToByte;
            valGrid[rowOff + gx] = byteVal;
            if (byteVal < gridMinByte) gridMinByte = byteVal;
            if (byteVal > gridMaxByte) gridMaxByte = byteVal;
        }
    }
    return { gridMinByte, gridMaxByte };
}

function fillFullDivisible(size, cells, valGridSize, pxPerCell, invScale, valGrid, rowBuf, raw, rowBytes) {
    if (pxPerCell === 2) {
        for (let py = 0; py < size; py++) {
            const fy = (py + 0.5) * invScale;
            const gy0 = fy | 0;
            const wy = fy - gy0;
            const wy0 = 1 - wy;
            const r0 = gy0 * valGridSize;
            const r1 = r0 + valGridSize;
            for (let gx = 0; gx < valGridSize; gx++) {
                rowBuf[gx] = valGrid[r0 + gx] * wy0 + valGrid[r1 + gx] * wy;
            }
            let p = py * rowBytes + 1;
            for (let g = 0; g < cells; g++) {
                const v0 = rowBuf[g];
                const d = rowBuf[g + 1] - v0;
                raw[p] = AQI_TILE_LAND_ALPHA;
                raw[p + 1] = (v0 + d * 0.25 + 0.5) | 0;
                raw[p + 2] = AQI_TILE_LAND_ALPHA;
                raw[p + 3] = (v0 + d * 0.75 + 0.5) | 0;
                p += 4;
            }
        }
        return;
    }
    const invPxPerCell = 1 / pxPerCell;
    const halfStep = 0.5 * invPxPerCell;
    for (let py = 0; py < size; py++) {
        const fy = (py + 0.5) * invScale;
        const gy0 = fy | 0;
        const wy = fy - gy0;
        const wy0 = 1 - wy;
        const r0 = gy0 * valGridSize;
        const r1 = r0 + valGridSize;
        for (let gx = 0; gx < valGridSize; gx++) {
            rowBuf[gx] = valGrid[r0 + gx] * wy0 + valGrid[r1 + gx] * wy;
        }
        let p = py * rowBytes + 1;
        for (let g = 0; g < cells; g++) {
            const v0 = rowBuf[g];
            const dv = (rowBuf[g + 1] - v0) * invPxPerCell;
            let v = v0 + (rowBuf[g + 1] - v0) * halfStep + 0.5;
            for (let k = 0; k < pxPerCell; k++) {
                raw[p] = AQI_TILE_LAND_ALPHA;
                raw[p + 1] = v | 0;
                v += dv;
                p += 2;
            }
        }
    }
}

function fillMaskMainlandDivisible(size, valGridSize, pxPerCell, invScale, valGrid, rowBuf, raw, rowBytes, alpha, rowMinPx, rowMaxPx) {
    if (pxPerCell === 2) {
        for (let py = 0; py < size; py++) {
            const minP = rowMinPx ? rowMinPx[py] : 0;
            const maxP = rowMaxPx ? rowMaxPx[py] : size - 1;
            if (minP > maxP) continue;
            const rowOff = py * rowBytes + 1;
            const fy = (py + 0.5) * invScale;
            const gy0 = fy | 0;
            const wy = fy - gy0;
            const wy0 = 1 - wy;
            const r0 = gy0 * valGridSize;
            const r1 = r0 + valGridSize;
            const gStart = minP >> 1;
            const gEnd = maxP >> 1;
            for (let gx = gStart; gx <= gEnd + 1; gx++) {
                rowBuf[gx] = valGrid[r0 + gx] * wy0 + valGrid[r1 + gx] * wy;
            }
            const maskRowOff = py * size;
            for (let g = gStart; g <= gEnd; g++) {
                const pxBase = g << 1;
                const a0 = alpha[maskRowOff + pxBase];
                const a1 = alpha[maskRowOff + pxBase + 1];
                if ((a0 | a1) === 0) continue;
                const v0 = rowBuf[g];
                const d = rowBuf[g + 1] - v0;
                const p = rowOff + (pxBase << 1);
                if (a0 !== 0) {
                    raw[p] = a0;
                    raw[p + 1] = (v0 + d * 0.25 + 0.5) | 0;
                }
                if (a1 !== 0) {
                    raw[p + 2] = a1;
                    raw[p + 3] = (v0 + d * 0.75 + 0.5) | 0;
                }
            }
        }
        return;
    }
    const invPxPerCell = 1 / pxPerCell;
    const halfStep = 0.5 * invPxPerCell;
    for (let py = 0; py < size; py++) {
        const minP = rowMinPx ? rowMinPx[py] : 0;
        const maxP = rowMaxPx ? rowMaxPx[py] : size - 1;
        if (minP > maxP) continue;
        const rowOff = py * rowBytes + 1;
        const fy = (py + 0.5) * invScale;
        const gy0 = fy | 0;
        const wy = fy - gy0;
        const wy0 = 1 - wy;
        const r0 = gy0 * valGridSize;
        const r1 = r0 + valGridSize;
        const gStart = (minP / pxPerCell) | 0;
        const gEnd = (maxP / pxPerCell) | 0;
        for (let gx = gStart; gx <= gEnd + 1; gx++) {
            rowBuf[gx] = valGrid[r0 + gx] * wy0 + valGrid[r1 + gx] * wy;
        }
        const maskRowOff = py * size;
        for (let g = gStart; g <= gEnd; g++) {
            const v0 = rowBuf[g];
            const dv = (rowBuf[g + 1] - v0) * invPxPerCell;
            let v = v0 + (rowBuf[g + 1] - v0) * halfStep + 0.5;
            const pxBase = g * pxPerCell;
            let p = rowOff + (pxBase << 1);
            for (let k = 0; k < pxPerCell; k++) {
                const a = alpha[maskRowOff + pxBase + k];
                if (a !== 0) {
                    raw[p] = a;
                    raw[p + 1] = v | 0;
                }
                v += dv;
                p += 2;
            }
        }
    }
}

function fillMaskAppleDivisible(size, valGridSize, pxPerCell, invScale, valGrid, rowBuf, raw, rowBytes, alpha, rowMinPx, rowMaxPx, applePixels) {
    const invPxPerCell = 1 / pxPerCell;
    const halfStep = 0.5 * invPxPerCell;
    const stats = { minByte: 255, maxByte: 0, nonZeroPixels: 0 };

    for (let py = 0; py < size; py++) {
        const rowOff = py * rowBytes;
        const maskRowOff = py * size;
        const appleRowOff = maskRowOff << 1;
        const minP = rowMinPx ? rowMinPx[py] : 0;
        const maxP = rowMaxPx ? rowMaxPx[py] : size - 1;

        if (minP > maxP) {
            copyAppleSpanStats(applePixels, raw, rowOff, appleRowOff, 0, size, stats);
            continue;
        }

        const gStart = (minP / pxPerCell) | 0;
        const gEnd = (maxP / pxPerCell) | 0;
        const leftPx = gStart * pxPerCell;
        const rightPx = (gEnd + 1) * pxPerCell;
        if (leftPx > 0) copyAppleSpanStats(applePixels, raw, rowOff, appleRowOff, 0, leftPx, stats);
        if (rightPx < size) copyAppleSpanStats(applePixels, raw, rowOff, appleRowOff, rightPx, size, stats);

        const fy = (py + 0.5) * invScale;
        const gy0 = fy | 0;
        const wy = fy - gy0;
        const wy0 = 1 - wy;
        const r0 = gy0 * valGridSize;
        const r1 = r0 + valGridSize;
        for (let gx = gStart; gx <= gEnd + 1; gx++) {
            rowBuf[gx] = valGrid[r0 + gx] * wy0 + valGrid[r1 + gx] * wy;
        }

        let minByte = stats.minByte;
        let maxByte = stats.maxByte;
        let nonZero = stats.nonZeroPixels;

        for (let g = gStart; g <= gEnd; g++) {
            const v0 = rowBuf[g];
            const dv = (rowBuf[g + 1] - v0) * invPxPerCell;
            let vFloat = v0 + (rowBuf[g + 1] - v0) * halfStep;
            const pxBase = g * pxPerCell;
            let p = rowOff + 1 + (pxBase << 1);
            let ap = appleRowOff + (pxBase << 1);
            for (let k = 0; k < pxPerCell; k++) {
                const a = alpha[maskRowOff + pxBase + k];
                if (a === 0) {
                    const appleA = applePixels[ap];
                    if (appleA !== 0) {
                        const appleV = applePixels[ap + 1];
                        raw[p] = appleA;
                        raw[p + 1] = appleV;
                        if (appleV < minByte) minByte = appleV;
                        if (appleV > maxByte) maxByte = appleV;
                        nonZero++;
                    }
                } else if (a === 255) {
                    if (vFloat < minByte) minByte = vFloat;
                    if (vFloat > maxByte) maxByte = vFloat;
                    raw[p] = 255;
                    raw[p + 1] = vFloat >= 254.5 ? 255 : vFloat <= 0 ? 0 : (vFloat + 0.5) | 0;
                    nonZero++;
                } else {
                    let outV = vFloat;
                    let outA = a;
                    const appleA = applePixels[ap];
                    if (appleA !== 0) {
                        const appleV = applePixels[ap + 1];
                        const t = a * (1 / 255);
                        outV = appleV * (1 - t) + outV * t;
                        outA = a + appleA;
                        if (outA > 255) outA = 255;
                    }
                    if (outV < minByte) minByte = outV;
                    if (outV > maxByte) maxByte = outV;
                    raw[p] = outA;
                    raw[p + 1] = outV >= 254.5 ? 255 : outV <= 0 ? 0 : (outV + 0.5) | 0;
                    nonZero++;
                }
                vFloat += dv;
                p += 2;
                ap += 2;
            }
        }
        stats.minByte = minByte;
        stats.maxByte = maxByte;
        stats.nonZeroPixels = nonZero;
    }
    return stats;
}

/**
 * 基于全局统一中国大陆 AQI 网格（自动适配 0.05° 751×1281 超清网与 0.1° 376×641 兜底网）执行高精度采样、
 * 海岸线抗锯齿裁剪，并在跨境瓦片无缝合成 Apple 原厂境外/港澳台像素，编码为 Apple weather-map2 16-bit 灰度 agr PNG。
 * - z<=3（全国视角）启用 1:1 逐陆地像素 4-tap 双线性直采（零 4× 降采样发虚，仅算约 20% 陆地像素）；
 * - z=4..5 采用 257 网格 4-tap 双线性采样（采样步长 ~4.4–8.8 km ≈ 0.05° 源网，提速 4.4× 且与双三次误差 < 0.28 AQI）；
 * - z>=6 保留 16-tap 局部单调限幅 Catmull-Rom 双三次采样，确保局部放大绝对零过冲零折痕并严守 Free Plan < 10 ms CPU。
 * @param {{ z: number, x: number, y: number, size?: number, gridValues: Float32Array | Uint16Array, landMask?: ReturnType<typeof rasterizeMainlandLandMask>, applePixels?: Uint8Array | null }} input
 * @returns {Promise<{ png: Uint8Array, idatCrc: number, minAqi: number, maxAqi: number, nonZeroPixels: number }>}
 */
export async function renderAqiTilePng({ z, x, y, size = 512, gridValues, landMask, applePixels = null }) {
    if (!gridValues || gridValues.length === 0) {
        throw new Error("Global AQI gridValues are required for rendering");
    }
    const maskInfo = landMask ?? rasterizeMainlandLandMask(z, x, y, size);
    const { mode, alpha, bounds, inside, rowMinPx, rowMaxPx } = maskInfo;
    if (mode === "empty") {
        throw new Error("Tile has no Mainland China land pixels");
    }

    const spec = resolveGridSpecByLength(gridValues.length) ?? AQI_GRID_SPEC;
    const gridLatMin = spec.LAT_MIN;
    const gridLonMin = spec.LON_MIN;
    const gridInvStep = 1 / spec.STEP;
    const gridRows = spec.ROWS;
    const gridCols = spec.COLS;
    const gridMaxFr = gridRows - 1.0001;
    const gridMaxFc = gridCols - 1.0001;

    const scaleToByte = 255 / 500;
    const byteToAqi = 500 / 255;
    const isU16 = gridValues instanceof Uint16Array;
    const unitScale = isU16 ? 0.1 : 1;
    const rowBytes = size * 2 + 1;
    const raw = new Uint8Array(size * rowBytes);
    const isFull = mode === "full";
    const hasApple = !isFull && applePixels instanceof Uint8Array && applePixels.byteLength === size * size * 2;
    let minByte = 255;
    let maxByte = 0;
    let nonZeroPixels = 0;

    if (z <= 3 && !isFull) {
        const stats = sampleDirectBilinearZ3({
            z, y, size, bounds, alpha, rowMinPx, rowMaxPx, hasApple, applePixels,
            gridValues, gridLatMin, gridLonMin, gridInvStep, gridRows, gridCols, gridMaxFr, gridMaxFc,
            unitScale, scaleToByte, raw,
        });
        const { png, idatCrc } = await encodeGrayscale16PngWithCrc(raw, size, size);
        return {
            png,
            idatCrc,
            minAqi: stats.nonZeroPixels > 0 ? Math.max(0, stats.minByte * byteToAqi) : 0,
            maxAqi: stats.nonZeroPixels > 0 ? Math.min(500, stats.maxByte * byteToAqi) : 0,
            nonZeroPixels: stats.nonZeroPixels,
        };
    }

    const targetCells = z <= 5 ? 256 : z === 6 ? 128 : z === 7 ? 64 : 32;
    const cells = Math.min(targetCells, size);
    const valGridSize = cells + 1;
    const step = 1 / cells;
    const dLon = (bounds.east - bounds.west) * step;
    const valGrid = new Float32Array(valGridSize * valGridSize);

    const invScale = cells / size;
    const isPowerDivisible = size % cells === 0;
    const pxPerCell = isPowerDivisible ? (size / cells) | 0 : 0;
    let gxArr = null;
    let wxArr = null;
    if (!isPowerDivisible) {
        gxArr = new Int32Array(size);
        wxArr = new Float32Array(size);
        for (let px = 0; px < size; px++) {
            const fx = (px + 0.5) * invScale;
            const g = fx >= cells ? cells - 1 : fx | 0;
            gxArr[px] = g;
            wxArr[px] = fx - g;
        }
    }

    // 提高稀疏裁剪阈值至 97%：覆盖 4/12/6（88.4%）等大面积陆地跨境瓦片，既省 ~12% 采样又防境外格泄漏到 X-WeatherMap-Min/Max-Value
    let activeVal = null;
    if (!isFull && inside < size * size * 0.97) {
        activeVal = buildActiveValMask(isPowerDivisible, cells, valGridSize, pxPerCell, size, alpha, rowMinPx, rowMaxPx, gxArr, invScale);
    }

    const samplerParams = {
        z, y, valGridSize, step, dLon, bounds, activeVal, valGrid,
        gridValues, gridLatMin, gridLonMin, gridInvStep, gridRows, gridCols, gridMaxFr, gridMaxFc,
        unitScale, scaleToByte,
    };
    const { gridMinByte, gridMaxByte } = z <= 5 ? sampleValGridBilinear(samplerParams) : sampleValGridBicubic(samplerParams);

    const rowBuf = new Float32Array(valGridSize);

    if (isFull && isPowerDivisible) {
        fillFullDivisible(size, cells, valGridSize, pxPerCell, invScale, valGrid, rowBuf, raw, rowBytes);
        minByte = gridMinByte;
        maxByte = gridMaxByte;
        nonZeroPixels = size * size;
    } else if (isFull) {
        for (let py = 0; py < size; py++) {
            const rowOff = py * rowBytes;
            const fy = (py + 0.5) * invScale;
            const gy0 = fy >= cells ? cells - 1 : fy | 0;
            const wy = fy - gy0;
            const wy0 = 1 - wy;
            const r0 = gy0 * valGridSize;
            const r1 = r0 + valGridSize;
            for (let gx = 0; gx < valGridSize; gx++) {
                rowBuf[gx] = valGrid[r0 + gx] * wy0 + valGrid[r1 + gx] * wy;
            }
            let p = rowOff + 1;
            for (let px = 0; px < size; px++) {
                const g = gxArr[px];
                const v0 = rowBuf[g];
                const vFloat = v0 + (rowBuf[g + 1] - v0) * wxArr[px];
                raw[p] = AQI_TILE_LAND_ALPHA;
                raw[p + 1] = (vFloat + 0.5) | 0;
                p += 2;
            }
        }
        minByte = gridMinByte;
        maxByte = gridMaxByte;
        nonZeroPixels = size * size;
    } else if (!hasApple && isPowerDivisible) {
        fillMaskMainlandDivisible(size, valGridSize, pxPerCell, invScale, valGrid, rowBuf, raw, rowBytes, alpha, rowMinPx, rowMaxPx);
        minByte = gridMinByte;
        maxByte = gridMaxByte;
        nonZeroPixels = inside;
    } else if (hasApple && isPowerDivisible) {
        const stats = fillMaskAppleDivisible(size, valGridSize, pxPerCell, invScale, valGrid, rowBuf, raw, rowBytes, alpha, rowMinPx, rowMaxPx, applePixels);
        minByte = stats.minByte;
        maxByte = stats.maxByte;
        nonZeroPixels = stats.nonZeroPixels;
    } else if (!hasApple) {
        for (let py = 0; py < size; py++) {
            const minP = rowMinPx ? rowMinPx[py] : 0;
            const maxP = rowMaxPx ? rowMaxPx[py] : size - 1;
            if (minP > maxP) continue;
            const rowOff = py * rowBytes;
            const fy = (py + 0.5) * invScale;
            const gy0 = fy >= cells ? cells - 1 : fy | 0;
            const wy = fy - gy0;
            const wy0 = 1 - wy;
            const r0 = gy0 * valGridSize;
            const r1 = r0 + valGridSize;
            const gStart = gxArr[minP];
            const gEnd = gxArr[maxP] + 1;
            for (let gx = gStart; gx <= gEnd; gx++) {
                rowBuf[gx] = valGrid[r0 + gx] * wy0 + valGrid[r1 + gx] * wy;
            }
            const maskRowOff = py * size;
            for (let px = minP; px <= maxP; px++) {
                const a = alpha[maskRowOff + px];
                if (a === 0) continue;
                const g = gxArr[px];
                const v0 = rowBuf[g];
                const vFloat = v0 + (rowBuf[g + 1] - v0) * wxArr[px];
                if (vFloat < minByte) minByte = vFloat;
                if (vFloat > maxByte) maxByte = vFloat;
                const p = rowOff + 1 + (px << 1);
                raw[p] = a;
                raw[p + 1] = (vFloat + 0.5) | 0;
                nonZeroPixels++;
            }
        }
    } else {
        for (let py = 0; py < size; py++) {
            const rowOff = py * rowBytes;
            const fy = (py + 0.5) * invScale;
            const gy0 = fy >= cells ? cells - 1 : fy | 0;
            const wy = fy - gy0;
            const wy0 = 1 - wy;
            const r0 = gy0 * valGridSize;
            const r1 = r0 + valGridSize;
            const minP = rowMinPx ? rowMinPx[py] : 0;
            const maxP = rowMaxPx ? rowMaxPx[py] : size - 1;
            if (minP <= maxP) {
                const gStart = gxArr[minP];
                const gEnd = gxArr[maxP] + 1;
                for (let gx = gStart; gx <= gEnd; gx++) {
                    rowBuf[gx] = valGrid[r0 + gx] * wy0 + valGrid[r1 + gx] * wy;
                }
            }
            const maskRowOff = py * size;
            const appleRowOff = maskRowOff << 1;

            for (let px = 0; px < size; px++) {
                const a = alpha[maskRowOff + px];
                if (a === 0) {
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
                    continue;
                }

                const g = gxArr[px];
                const v0 = rowBuf[g];
                let vFloat = v0 + (rowBuf[g + 1] - v0) * wxArr[px];
                let outA = a;

                if (a < 255) {
                    const ap = appleRowOff + (px << 1);
                    const appleA = applePixels[ap];
                    if (appleA > 0) {
                        const appleV = applePixels[ap + 1];
                        const t = a / 255;
                        vFloat = appleV * (1 - t) + vFloat * t;
                        outA = Math.min(255, outA + appleA);
                    }
                }

                if (vFloat < minByte) minByte = vFloat;
                if (vFloat > maxByte) maxByte = vFloat;

                const vByte = vFloat >= 254.5 ? 255 : vFloat <= 0 ? 0 : (vFloat + 0.5) | 0;
                const p = rowOff + 1 + (px << 1);
                raw[p] = outA;
                raw[p + 1] = vByte;
                nonZeroPixels++;
            }
        }
    }

    const { png, idatCrc } = await encodeGrayscale16PngWithCrc(raw, size, size);
    return {
        png,
        idatCrc,
        minAqi: nonZeroPixels > 0 ? Math.max(0, minByte * byteToAqi) : 0,
        maxAqi: nonZeroPixels > 0 ? Math.min(500, maxByte * byteToAqi) : 0,
        nonZeroPixels,
    };
}
