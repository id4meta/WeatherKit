import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { beforeEach, test } from "node:test";
import { inflateSync } from "node:zlib";
import { getChinaElevationDem, sampleChinaElevationMeters } from "../src/function/chinaElevationDem.mjs";
import { getChinaMainlandHighResPolygons, isInHighResMainlandChina } from "../src/function/chinaMainlandHighRes.mjs";
import { isInMainlandChina, isInMainlandChinaLand } from "../src/function/mainlandChinaFence.mjs";
import {
    AQI_GRID_SPEC,
    clearAqiGridCaches,
    computeCnAqiFromPollutants,
    fetchWaqiChinaStations,
    fuseWaqiWithQWeatherStations,
    getActiveChinaGridCells,
    getGlobalChinaAqiGrid,
    interpolateStationsToFineGrid,
    QWEATHER_CALIBRATION_STATIONS,
    sampleGlobalAqiBicubic,
    suppressStationOutliers,
    usAqiToCnAqi,
    WAQI_CHINA_REGIONS,
} from "../src/function/aqiTileGrid.mjs";
import { AQI_TILE_LAND_ALPHA, aqiToAgrValueByte, crc32, decodeGrayscale16Png as decodeRuntimeGrayscale16Png, encodeGrayscale16Png, rasterizeMainlandLandMask, renderAqiTilePng, tileBounds } from "../src/function/aqiTilePng.mjs";
import {
    AQI_GRID_SPEC_0P05,
    decodePrebuiltAqiGrid,
    DEFAULT_PREBUILT_GRID_URL,
    encodePrebuiltAqiGrid,
    GLOBAL_GRID_BUILD_LOCK_KEY,
    GLOBAL_GRID_CACHE_KEY,
    clearGridStoreCaches,
    fetchPrebuiltChinaAqiGrid,
    getGridMetaL1,
    isPrimaryQualitySource,
    setGridL1,
} from "../src/function/aqiTileGridStore.mjs";
import { clearAqiTileL1Cache, handleAirQualityTileRequest, parseAirQualityTileParams, prewarmChinaAqiGridInBackground } from "../src/function/aqiTileHandler.mjs";
import { checkAccess } from "../src/runtime/authMiddleware.mjs";

function createMockCache() {
    const store = new Map();
    const putCalls = [];
    return {
        store,
        putCalls,
        async match(req) {
            const url = typeof req === "string" ? req : req.url;
            const entry = store.get(url);
            if (!entry) return undefined;
            return new Response(entry.body.slice(), { status: entry.status, headers: new Headers(entry.headers) });
        },
        async put(req, res) {
            const url = typeof req === "string" ? req : req.url;
            const buf = new Uint8Array(await res.arrayBuffer());
            const headers = {};
            for (const [k, v] of res.headers.entries()) headers[k] = v;
            store.set(url, { body: buf, status: res.status, headers });
            putCalls.push({ url, headers, byteLength: buf.byteLength });
        },
    };
}

function createMockHonoContext(urlString, { method = "GET", headers = {}, env = {}, waitUntilPromises } = {}) {
    const normalized = {};
    for (const [k, v] of Object.entries(headers)) normalized[k.toLowerCase()] = v;
    return {
        req: {
            url: urlString,
            method,
            header(name) {
                if (!name) return { ...headers };
                return normalized[name.toLowerCase()];
            },
        },
        env,
        executionCtx: waitUntilPromises
            ? {
                  waitUntil(p) {
                      waitUntilPromises.push(Promise.resolve(p));
                  },
              }
            : undefined,
        text(body, status = 200) {
            return new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
        },
    };
}

function decodeGrayscale16Png(bytes) {
    const sig = [137, 80, 78, 71, 13, 10, 26, 10];
    assert.deepEqual([...bytes.subarray(0, 8)], sig, "invalid PNG signature");
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 8;
    let ihdr = null;
    const idatParts = [];
    let sawIend = false;
    while (offset < bytes.byteLength) {
        const len = dv.getUint32(offset, false);
        const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
        const data = bytes.subarray(offset + 8, offset + 8 + len);
        const storedCrc = dv.getUint32(offset + 8 + len, false);
        const computedCrc = crc32(bytes.subarray(offset + 4, offset + 8 + len));
        assert.equal(storedCrc, computedCrc, `CRC32 mismatch on chunk ${type}`);
        if (type === "IHDR") {
            const idv = new DataView(data.buffer, data.byteOffset, data.byteLength);
            ihdr = {
                width: idv.getUint32(0, false),
                height: idv.getUint32(4, false),
                bitDepth: data[8],
                colorType: data[9],
                compression: data[10],
                filter: data[11],
                interlace: data[12],
            };
        } else if (type === "IDAT") {
            idatParts.push(data);
        } else if (type === "IEND") {
            sawIend = true;
        }
        offset += 12 + len;
    }
    assert.ok(ihdr, "missing IHDR");
    assert.equal(sawIend, true, "missing IEND");
    const totalIdat = idatParts.reduce((acc, p) => acc + p.byteLength, 0);
    const idat = new Uint8Array(totalIdat);
    let p = 0;
    for (const part of idatParts) {
        idat.set(part, p);
        p += part.byteLength;
    }
    const raw = new Uint8Array(inflateSync(idat));
    return { ihdr, raw };
}

function createSyntheticFineGrid() {
    const { LAT_MIN, LON_MIN, STEP, ROWS, COLS } = AQI_GRID_SPEC;
    const values = new Float32Array(ROWS * COLS);
    for (let r = 0; r < ROWS; r++) {
        const lat = LAT_MIN + r * STEP;
        for (let c = 0; c < COLS; c++) {
            const lon = LON_MIN + c * STEP;
            const v = 45 + 35 * Math.sin((lon - 95) * 0.25) * Math.cos((lat - 32) * 0.28) + Math.max(0, 70 - Math.hypot(lat - 39.9, lon - 116.4) * 18);
            values[r * COLS + c] = Math.min(500, Math.max(5, v));
        }
    }
    return values;
}

function buildMockWaqiStations(count = 1200) {
    const out = [];
    let uid = 1;
    // Dense realistic station lattice across Mainland China
    for (let lat = 19.5; lat <= 51.0 && out.length < count; lat += 0.75) {
        for (let lon = 76.0; lon <= 133.0 && out.length < count; lon += 0.9) {
            if (!isInHighResMainlandChina(lat, lon)) continue;
            // Beijing cluster high (US 175 -> CN ~130), Shanghai low (US 65 -> CN ~26)
            const nearBj = Math.hypot(lat - 39.9, lon - 116.4) < 0.8;
            const nearSh = Math.hypot(lat - 31.23, lon - 121.47) < 0.8;
            const usAqi = nearBj ? 175 : nearSh ? 65 : 110;
            out.push({ uid: uid++, lat, lon, aqi: String(usAqi), station: { name: `S${uid}`, time: "2026-12-25T07:00:00+08:00" } });
        }
    }
    return out;
}

beforeEach(() => {
    clearAqiGridCaches();
    clearAqiTileL1Cache();
});

test("chinaMainlandHighRes decodes cleanly and matches China POV Mainland while excluding HK/MO/TW/Kinmen/Matsu/ocean", () => {
    const polys = getChinaMainlandHighResPolygons();
    assert.ok(polys.length >= 50, "must include Mainland + Hainan + coastal islands");
    assert.equal(isInHighResMainlandChina(39.9042, 116.4074), true); // Beijing
    assert.equal(isInHighResMainlandChina(31.2304, 121.4737), true); // Shanghai
    assert.equal(isInHighResMainlandChina(20.04, 110.2), true); // Haikou
    assert.equal(isInHighResMainlandChina(31.6229, 121.3975), true); // Chongming
    assert.equal(isInHighResMainlandChina(30.0195, 122.1068), true); // Zhoushan
    assert.equal(isInHighResMainlandChina(27.8, 94.0), true); // Zangnan
    assert.equal(isInHighResMainlandChina(35.2, 79.2), true); // Aksai Chin
    assert.equal(isInHighResMainlandChina(22.2819, 114.1585), false); // Hong Kong
    assert.equal(isInHighResMainlandChina(22.1987, 113.5439), false); // Macau
    assert.equal(isInHighResMainlandChina(25.033, 121.5654), false); // Taipei
    assert.equal(isInHighResMainlandChina(24.44, 118.38), false); // Kinmen
    assert.equal(isInHighResMainlandChina(26.16, 119.95), false); // Matsu
    assert.equal(isInHighResMainlandChina(15.0, 114.0), false); // South China Sea
    assert.equal(isInMainlandChina(15.0, 114.0), true);
    assert.equal(isInMainlandChinaLand(15.0, 114.0), false);
});

test("aqiToAgrValueByte, usAqiToCnAqi, and computeCnAqiFromPollutants follow China HJ 633-2012", () => {
    assert.equal(aqiToAgrValueByte(-10), 0);
    assert.equal(aqiToAgrValueByte(0), 0);
    assert.equal(aqiToAgrValueByte(50), 26);
    assert.equal(aqiToAgrValueByte(250), 128);
    assert.equal(aqiToAgrValueByte(500), 255);
    assert.equal(aqiToAgrValueByte(650), 255);
    assert.equal(aqiToAgrValueByte(Number.NaN), 0);

    // 2024 US EPA PM2.5 -> China HJ 633-2012 PM2.5 exact checks
    assert.equal(usAqiToCnAqi(0), 0);
    assert.ok(Math.abs(usAqiToCnAqi(50) - 12.86) < 0.5);
    assert.ok(Math.abs(usAqiToCnAqi(100) - 50.5) < 0.5);
    assert.ok(Math.abs(usAqiToCnAqi(150) - 75.5) < 0.5);
    assert.ok(Math.abs(usAqiToCnAqi(200) - 164.86) < 1.0);
    assert.equal(Math.round(usAqiToCnAqi(500)), 500);

    // Spatial median outlier suppression drops broken 380+ sensor while preserving regional clusters
    const cluster = [
        { lat: 31.8, lon: 117.2, aqi: 380 }, // isolated spike
        { lat: 31.9, lon: 117.3, aqi: 62 },
        { lat: 31.7, lon: 117.1, aqi: 58 },
        { lat: 32.0, lon: 117.4, aqi: 65 },
        { lat: 31.6, lon: 117.0, aqi: 60 },
        { lat: 31.85, lon: 117.05, aqi: 64 },
    ];
    const cleaned = suppressStationOutliers(cluster);
    assert.equal(cleaned.length, 5, "extreme +115 outlier station must be dropped");
    assert.ok(cleaned.every(s => s.aqi < 100));

    assert.equal(Math.round(computeCnAqiFromPollutants({ pm2_5: 35, pm10: 20 })), 50);
    assert.equal(Math.round(computeCnAqiFromPollutants({ pm2_5: 75, pm10: 50 })), 100);
    assert.equal(Math.round(computeCnAqiFromPollutants({ pm2_5: 150, pm10: 50 })), 200);
    assert.equal(Math.round(computeCnAqiFromPollutants({ pm2_5: 10, pm10: 250 })), 150);
    assert.equal(Math.round(computeCnAqiFromPollutants({ pm2_5: 10, ozone: 200 })), 100);
});

test("rasterizeMainlandLandMask uses fast inland full mode, crisp 1px AA coastline, and empty passthrough", () => {
    const inland = rasterizeMainlandLandMask(13, 6745, 3103, 512);
    assert.equal(inland.mode, "full");
    assert.equal(inland.inside, 512 * 512);

    const coast = rasterizeMainlandLandMask(4, 12, 6, 512);
    assert.equal(coast.mode, "mask");
    assert.ok(coast.inside > 150000);
    let featheredRuns = 0;
    let featheredPixels = 0;
    for (let y = 0; y < 512; y++) {
        let run = 0;
        for (let x = 0; x < 512; x++) {
            const a = coast.alpha[y * 512 + x];
            if (a > 0 && a < 255) {
                run++;
                featheredPixels++;
            } else if (run > 0) {
                featheredRuns++;
                run = 0;
            }
        }
        if (run > 0) featheredRuns++;
    }
    const avgFeatherPx = featheredRuns > 0 ? featheredPixels / featheredRuns : 0;
    assert.ok(avgFeatherPx > 0.5 && avgFeatherPx <= 2.2, `coastline edge must stay razor-sharp (~1px), got avg ${avgFeatherPx.toFixed(2)}px`);

    assert.equal(rasterizeMainlandLandMask(4, 13, 4, 512).mode, "empty");
    assert.equal(rasterizeMainlandLandMask(6, 52, 29, 512).mode, "empty");
    const twBounds = tileBounds(8, 214, 109);
    assert.ok(twBounds.west > 120.5 && twBounds.east < 122.5);
    assert.equal(rasterizeMainlandLandMask(8, 214, 109, 512).mode, "empty");
});

test("renderAqiTilePng guarantees valid 16-bit PNG and mathematically seamless adjacent tiles at z=4 and z=13", async () => {
    const gridValues = createSyntheticFineGrid();
    const rowBytes = 512 * 2 + 1;

    const leftZ4 = await renderAqiTilePng({ z: 4, x: 12, y: 6, size: 512, gridValues });
    const rightZ4 = await renderAqiTilePng({ z: 4, x: 13, y: 6, size: 512, gridValues });
    const decL4 = decodeGrayscale16Png(leftZ4.png);
    const decR4 = decodeGrayscale16Png(rightZ4.png);
    assert.deepEqual(decL4.ihdr, { width: 512, height: 512, bitDepth: 16, colorType: 0, compression: 0, filter: 0, interlace: 0 });
    let comparedZ4 = 0;
    let maxValDiffZ4 = 0;
    for (let py = 0; py < 512; py++) {
        const lOff = py * rowBytes + 1 + 511 * 2;
        const rOff = py * rowBytes + 1 + 0 * 2;
        if (decL4.raw[lOff] === AQI_TILE_LAND_ALPHA && decR4.raw[rOff] === AQI_TILE_LAND_ALPHA) {
            comparedZ4++;
            maxValDiffZ4 = Math.max(maxValDiffZ4, Math.abs(decL4.raw[lOff + 1] - decR4.raw[rOff + 1]));
        }
    }
    assert.ok(comparedZ4 > 250);
    assert.ok(maxValDiffZ4 <= 2, `z=4 seam diff must be <= 2 bytes, got ${maxValDiffZ4}`);

    const leftZ13 = decodeGrayscale16Png((await renderAqiTilePng({ z: 13, x: 6744, y: 3103, size: 512, gridValues })).png).raw;
    const rightZ13 = decodeGrayscale16Png((await renderAqiTilePng({ z: 13, x: 6745, y: 3103, size: 512, gridValues })).png).raw;
    let maxValDiffZ13 = 0;
    for (let py = 0; py < 512; py++) {
        const lOff = py * rowBytes + 1 + 511 * 2;
        const rOff = py * rowBytes + 1 + 0 * 2;
        assert.equal(leftZ13[lOff], AQI_TILE_LAND_ALPHA);
        assert.equal(rightZ13[rOff], AQI_TILE_LAND_ALPHA);
        maxValDiffZ13 = Math.max(maxValDiffZ13, Math.abs(leftZ13[lOff + 1] - rightZ13[rOff + 1]));
    }
    assert.ok(maxValDiffZ13 <= 1, `z=13 seam diff must be <= 1 byte, got ${maxValDiffZ13}`);

    const res256 = await renderAqiTilePng({ z: 7, x: 105, y: 48, size: 256, gridValues });
    const dec256 = decodeGrayscale16Png(res256.png);
    assert.equal(dec256.ihdr.width, 256);
    assert.equal(dec256.ihdr.height, 256);
});

test("WAQI 10-region station ingestion + 0.125-deg multi-scale Gaussian gridding preserves city-scale detail & caches binary L2", async () => {
    const origFetch = globalThis.fetch;
    const cache = createMockCache();
    const nowMs = Date.parse("2026-12-25T07:30:00+08:00");
    const now = () => nowMs;
    const mockStations = buildMockWaqiStations(1200);
    let waqiCalls = 0;
    let omCalls = 0;
    let qwCalls = 0;

    globalThis.fetch = async url => {
        const href = String(url);
        if (href.startsWith("https://api.waqi.info/v2/map/bounds/")) {
            waqiCalls++;
            // Return subset matching quadrant + some offline/stale noise to verify filtering & uid dedup
            const [s, w, n, e] = new URL(href).searchParams.get("latlng").split(",").map(Number);
            const slice = mockStations.filter(st => st.lat >= s && st.lat <= n && st.lon >= w && st.lon <= e);
            slice.push(
                { uid: 999991, lat: 39.9, lon: 116.4, aqi: "-", station: { name: "Offline", time: "2026-12-25T07:00:00+08:00" } },
                { uid: 999992, lat: 39.9, lon: 116.4, aqi: "300", station: { name: "Stale", time: "2025-01-01T00:00:00Z" } },
                { uid: 999993, lat: 28.61, lon: 77.21, aqi: "420", station: { name: "Delhi-Foreign", time: "2026-12-25T07:00:00+08:00" } },
            );
            return new Response(JSON.stringify({ status: "ok", data: slice }), { status: 200 });
        }
        if (href.startsWith("https://air.cnemc.cn:18007/")) {
            return new Response("Unavailable", { status: 503 });
        }
        if (href.startsWith("https://air-quality-api.open-meteo.com/")) {
            omCalls++;
            return new Response("should not be called when WAQI succeeds", { status: 500 });
        }
        qwCalls++;
        const isBj = href.includes("/39.90/116.40");
        const isSh = href.includes("/31.23/121.47");
        return new Response(JSON.stringify({ indexes: [{ code: "cn-mee", aqi: isBj ? 135 : isSh ? 28 : 55 }] }), { status: 200 });
    };

    try {
        // 1. Direct station fetch + dedup + filter
        const fetched = await fetchWaqiChinaStations({ waqiToken: "test-waqi-tok", now });
        assert.equal(waqiCalls, WAQI_CHINA_REGIONS.length);
        assert.equal(fetched.length, mockStations.length, "overlapping regions must dedup cleanly and drop offline/stale stations");

        // 2. Multi-scale isotropic 0.1-deg gridding speed & spatial preservation
        // Pre-warm one-time DEM + active-mask lazy caches so CI timing measures steady-state gridding, not cold VM init
        interpolateStationsToFineGrid(fetched.slice(0, 8));
        const t0 = performance.now();
        const fine = interpolateStationsToFineGrid(fetched);
        const dt = performance.now() - t0;
        assert.equal(fine.length, AQI_GRID_SPEC.ROWS * AQI_GRID_SPEC.COLS);
        assert.ok(dt < 300, `0.1-deg gridding of ${fetched.length} stations must stay fast, took ${dt.toFixed(1)}ms`);
        const bjRaw = sampleGlobalAqiBicubic(fine, 39.9, 116.4);
        const shRaw = sampleGlobalAqiBicubic(fine, 31.23, 121.47);
        assert.ok(bjRaw > 90 && bjRaw < 140, `Beijing US 175 (2024 EPA) -> CN ~119, got ${bjRaw.toFixed(1)}`);
        assert.ok(shRaw > 15 && shRaw < 42, `Shanghai US 65 -> CN ~24, got ${shRaw.toFixed(1)}`);

        // 3. Full getGlobalChinaAqiGrid uses waqi+qw without touching Open-Meteo, writes ~482KB binary L2, and nudges explicit extraPoints
        waqiCalls = 0;
        const grid1 = await getGlobalChinaAqiGrid({
            waqiToken: "test-waqi-tok",
            qweatherHost: "devapi.qweather.com",
            qweatherToken: "qw-tok",
            extraPoints: [{ lat: 27.26, lon: 111.73, aqi: 84 }],
            cache,
            now,
        });
        assert.equal(grid1.source, "waqi+qw");
        assert.equal(grid1.stationCount, mockStations.length);
        assert.equal(waqiCalls, WAQI_CHINA_REGIONS.length);
        assert.equal(omCalls, 0, "Open-Meteo must not be called when WAQI succeeds");
        assert.equal(qwCalls, QWEATHER_CALIBRATION_STATIONS.length);
        const shaodongPin = sampleGlobalAqiBicubic(grid1.values, 27.26, 111.73);
        assert.ok(Math.abs(shaodongPin - 84) < 12, `user pin snapshot must pull map close to card AQI 84, got ${shaodongPin.toFixed(1)}`);
        const binPut = cache.putCalls.find(c => c.url.includes("/aqi-grid/v7/"));
        assert.equal(binPut.byteLength, AQI_GRID_SPEC.ROWS * AQI_GRID_SPEC.COLS * 2);

        // 4. Clear L1 -> binary L2 hit makes 0 upstream calls
        clearAqiGridCaches();
        const grid2 = await getGlobalChinaAqiGrid({
            waqiToken: "test-waqi-tok",
            qweatherHost: "devapi.qweather.com",
            qweatherToken: "qw-tok",
            cache,
            now,
        });
        assert.equal(grid2.source, "waqi+qw");
        assert.equal(grid2.stationCount, mockStations.length);
        assert.equal(waqiCalls, WAQI_CHINA_REGIONS.length);
        assert.ok(Math.abs(sampleGlobalAqiBicubic(grid2.values, 39.9, 116.4) - sampleGlobalAqiBicubic(grid1.values, 39.9, 116.4)) < 0.2);
    } finally {
        globalThis.fetch = origFetch;
    }
});

test("getGlobalChinaAqiGrid degrades gracefully when WAQI is unset/invalid and applies smooth ratio calibration to CAMS", async () => {
    const origFetch = globalThis.fetch;
    const cache = createMockCache();
    const now = () => 1_700_000_000_000;
    let omCalls = 0;

    globalThis.fetch = async url => {
        const href = String(url);
        if (href.startsWith("https://api.waqi.info/")) {
            return new Response(JSON.stringify({ status: "error", data: "Invalid key" }), { status: 200 });
        }
        if (href.startsWith("https://air.cnemc.cn:18007/")) {
            return new Response("Unavailable", { status: 503 });
        }
        if (href.startsWith("https://air-quality-api.open-meteo.com/")) {
            omCalls++;
            const count = new URL(href).searchParams.get("latitude").split(",").length;
            // CAMS overestimates PM2.5 = 135 -> CN-AQI ~178 across China
            return new Response(JSON.stringify(Array.from({ length: count }, () => ({ current: { pm2_5: 135 } }))), { status: 200 });
        }
        // QWeather ground truth is ~70 everywhere
        return new Response(JSON.stringify({ indexes: [{ code: "cn-mee", aqi: 70 }] }), { status: 200 });
    };

    try {
        const activeCount = getActiveChinaGridCells().length;
        const grid = await getGlobalChinaAqiGrid({
            waqiToken: "bad-key",
            qweatherHost: "devapi.qweather.com",
            qweatherToken: "qw-tok",
            cache,
            now,
        });
        assert.equal(grid.source, "cams+qw");
        assert.equal(omCalls, Math.ceil(activeCount / 180));
        // Ratio calibration must pull down even points between stations (e.g. Nanchang 28.68, 115.86) to ~75-95 instead of 178 purple spike!
        const nanchang = sampleGlobalAqiBicubic(grid.values, 28.68, 115.86);
        assert.ok(nanchang >= 65 && nanchang <= 105, `ratio calibration must suppress inter-station CAMS purple spike, got ${nanchang.toFixed(1)}`);

        // Open-Meteo also down -> pure QWeather fallback
        clearAqiGridCaches();
        globalThis.fetch = async url => {
            if (String(url).startsWith("https://air-quality-api.open-meteo.com/")) return new Response("503", { status: 503 });
            return new Response(JSON.stringify({ indexes: [{ code: "cn-mee", aqi: 68 }] }), { status: 200 });
        };
        const qwOnly = await getGlobalChinaAqiGrid({ qweatherHost: "devapi.qweather.com", qweatherToken: "qw-tok2", cache: createMockCache(), now });
        assert.equal(qwOnly.source, "qw");
        assert.ok(Math.abs(sampleGlobalAqiBicubic(qwOnly.values, 39.9, 116.4) - 68) < 2);
    } finally {
        globalThis.fetch = origFetch;
    }
});

test("checkAccess allows airQuality map tiles and strictly rejects precipitation radar layers & bad auth", async () => {
    const env = { PROXY_AUTH_SECRET: "unit-secret-xyz" };
    const goodHeaders = ua => new Headers({ "user-agent": ua, "x-proxy-auth": "unit-secret-xyz" });

    for (const ua of ["Weather_iOS_Version 26.0 (Build 23A100)", "geod/1.0", "MapKit/1.0", "CFNetwork/1496 Darwin/24.0"]) {
        assert.equal(
            await checkAccess({
                url: new URL("https://weatherkit.example.com/api/v1/mapOverlay/airQuality?x=12&y=6&z=4&scale=2&country=CN&colorFormat=agr"),
                method: "GET",
                headers: goodHeaders(ua),
                env,
            }),
            null,
            `expected ${ua} to be allowed`,
        );
    }

    const blockedPaths = [
        "/api/v1/mapOverlay/precipitationRadarMap?x=12&y=6&z=4",
        "/api/v1/mapOverlay/precipitationForecastByFrameTime?x=12&y=6&z=4",
        "/v1/mapOverlay/precipitationRadarMap?x=12&y=6&z=4",
        "/api/v1/mapOverlay/airQualityExtra?x=12&y=6&z=4",
        "/api/v1/mapOverlay/airQuality/subpath",
    ];
    for (const p of blockedPaths) {
        const res = await checkAccess({
            url: new URL(`https://weatherkit.example.com${p}`),
            method: "GET",
            headers: goodHeaders("Weather/1.0"),
            env,
        });
        assert.equal(res?.status, 403, `path ${p} must be rejected with 403`);
    }

    assert.equal(
        (
            await checkAccess({
                url: new URL("https://weatherkit.example.com/api/v1/mapOverlay/airQuality?x=12&y=6&z=4"),
                method: "GET",
                headers: new Headers({ "user-agent": "Weather/1.0", "x-proxy-auth": "wrong" }),
                env,
            })
        )?.status,
        403,
    );
    assert.equal(
        (
            await checkAccess({
                url: new URL("https://weatherkit.example.com/api/v1/mapOverlay/airQuality?x=12&y=6&z=4"),
                method: "GET",
                headers: goodHeaders("curl/8.7.1"),
                env,
            })
        )?.status,
        403,
    );
});

test("handleAirQualityTileRequest handles V3 WAQI render, L1/L2/304/HEAD, passthrough, and fallback cleanly", async () => {
    const origFetch = globalThis.fetch;
    const cache = createMockCache();
    const nowMs = Date.parse("2026-12-25T07:30:00+08:00");
    const now = () => nowMs;
    const mockStations = buildMockWaqiStations(800);
    const appleCalls = [];
    let upstreamCalls = 0;

    globalThis.fetch = async (url, init) => {
        const href = String(url);
        if (href.startsWith("https://weather-map2.apple.com/")) {
            appleCalls.push({ href, headers: init?.headers, method: init?.method });
            if (href.includes("x=13&y=4&z=4")) return new Response(null, { status: 204 });
            return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { "Content-Type": "image/png" } });
        }
        upstreamCalls++;
        if (href.startsWith("https://api.waqi.info/")) {
            return new Response(JSON.stringify({ status: "ok", data: mockStations }), { status: 200 });
        }
        return new Response(JSON.stringify({ indexes: [{ code: "cn-mee", aqi: 75 }] }), { status: 200 });
    };

    try {
        assert.equal(parseAirQualityTileParams(new URL("https://w.example/api/v1/mapOverlay/airQuality?x=100&y=0&z=4")), null);
        assert.equal((await handleAirQualityTileRequest(createMockHonoContext("https://w.example/api/v1/mapOverlay/airQuality?z=99&x=0&y=0"), { cache, now })).status, 400);

        const jpRes = await handleAirQualityTileRequest(
            createMockHonoContext("https://w.example/api/v1/mapOverlay/airQuality?x=220&y=103&z=8&scale=2&country=JP&colorFormat=agr", {
                headers: { "User-Agent": "Weather/1.0", "X-Proxy-Auth": "top-secret", "cf-connecting-ip": "1.2.3.4" },
                env: { WAQI_TOKEN: "waqi-tok", QWEATHER_TOKEN: "qw-tok", QWEATHER_HOST: "devapi.qweather.com" },
            }),
            { cache, now },
        );
        assert.equal(jpRes.status, 200);
        assert.equal(jpRes.headers.get("X-AQI-Tile-Cache"), "PASSTHROUGH");
        assert.equal(appleCalls.at(-1).headers["X-Proxy-Auth"], undefined);
        assert.equal(appleCalls.at(-1).headers["cf-connecting-ip"], undefined);
        assert.equal(upstreamCalls, 0);

        const oceanRes = await handleAirQualityTileRequest(
            createMockHonoContext("https://w.example/api/v1/mapOverlay/airQuality?x=13&y=4&z=4&scale=2&country=CN&colorFormat=agr", {
                headers: { "User-Agent": "Weather/1.0" },
                env: { WAQI_TOKEN: "waqi-tok", QWEATHER_TOKEN: "qw-tok", QWEATHER_HOST: "devapi.qweather.com" },
            }),
            { cache, now },
        );
        assert.equal(oceanRes.status, 204);
        assert.equal(oceanRes.headers.get("X-AQI-Tile-Cache"), "PASSTHROUGH");

        const cnUrl = "https://w.example/api/v1/mapOverlay/airQuality?x=6745&y=3103&z=13&scale=2&country=CN&colorFormat=agr";
        const cnEnv = { WAQI_TOKEN: "waqi-tok", QWEATHER_TOKEN: "qw-tok", QWEATHER_HOST: "devapi.qweather.com" };
        const bg = [];
        const missRes = await handleAirQualityTileRequest(createMockHonoContext(cnUrl, { env: cnEnv, waitUntilPromises: bg }), { cache, now });
        await Promise.all(bg);
        assert.equal(missRes.status, 200);
        assert.equal(missRes.headers.get("Content-Type"), "image/png");
        assert.equal(missRes.headers.get("Content-Encoding"), null);
        assert.equal(missRes.headers.get("X-AQI-Tile-Cache"), "MISS");
        assert.equal(missRes.headers.get("X-AQI-Grid-Source"), "waqi+qw");
        assert.equal(Number(missRes.headers.get("X-AQI-Station-Count")), mockStations.length);
        assert.ok(missRes.headers.get("Cache-Control")?.includes("max-age=300"));
        assert.equal(missRes.headers.get("X-AQI-Grid-Epoch"), String(nowMs));
        const etag = missRes.headers.get("ETag");
        assert.ok(etag?.startsWith(`"wk-aqi7-${nowMs}-13-6745-3103-`));
        const pngBytes = new Uint8Array(await missRes.arrayBuffer());
        assert.equal(decodeGrayscale16Png(pngBytes).ihdr.width, 512);
        const callsAfterFirst = upstreamCalls;

        const adjRes = await handleAirQualityTileRequest(
            createMockHonoContext("https://w.example/api/v1/mapOverlay/airQuality?x=6744&y=3103&z=13&scale=2&country=CN&colorFormat=agr", { env: cnEnv }),
            { cache, now },
        );
        assert.equal(adjRes.status, 200);
        assert.equal(upstreamCalls, callsAfterFirst);

        const hitL1 = await handleAirQualityTileRequest(createMockHonoContext(cnUrl, { env: cnEnv }), { cache, now });
        assert.equal(hitL1.headers.get("X-AQI-Tile-Cache"), "HIT-L1");

        const res304 = await handleAirQualityTileRequest(createMockHonoContext(cnUrl, { env: cnEnv, headers: { "If-None-Match": etag } }), { cache, now });
        assert.equal(res304.status, 304);

        const headRes = await handleAirQualityTileRequest(createMockHonoContext(cnUrl, { method: "HEAD", env: cnEnv }), { cache, now });
        assert.equal(headRes.status, 200);
        assert.equal(Number(headRes.headers.get("Content-Length")), pngBytes.byteLength);
        assert.equal((await headRes.arrayBuffer()).byteLength, 0);

        clearAqiTileL1Cache();
        const hitL2 = await handleAirQualityTileRequest(createMockHonoContext(cnUrl, { env: cnEnv }), { cache, now });
        assert.equal(hitL2.headers.get("X-AQI-Tile-Cache"), "HIT-L2");

        clearAqiTileL1Cache();
        clearAqiGridCaches();
        globalThis.fetch = async url => {
            if (String(url).startsWith("https://weather-map2.apple.com/")) {
                return new Response(new Uint8Array([9, 9]), { status: 200, headers: { "Content-Type": "image/png" } });
            }
            return new Response("Unavailable", { status: 503 });
        };
        const fallbackRes = await handleAirQualityTileRequest(createMockHonoContext(cnUrl, { env: cnEnv }), { cache: createMockCache(), now });
        assert.equal(fallbackRes.status, 200);
        assert.equal(fallbackRes.headers.get("X-AQI-Tile-Cache"), "PASSTHROUGH");
    } finally {
        globalThis.fetch = origFetch;
    }
});

test("decodeGrayscale16Png and border tile compositing preserve Apple HK/TW/JP/KR pixels while overlaying Mainland China", async () => {
    const gridValues = createSyntheticFineGrid();
    const size = 256;
    // Build a synthetic Apple 16-bit PNG with non-zero pixels across the entire tile (simulating HK/TW/JP/KR data)
    const appleRaw = new Uint8Array(size * (size * 2 + 1));
    for (let y = 0; y < size; y++) {
        const rowOff = y * (size * 2 + 1);
        appleRaw[rowOff] = 0;
        for (let x = 0; x < size; x++) {
            appleRaw[rowOff + 1 + x * 2] = 255;
            appleRaw[rowOff + 1 + x * 2 + 1] = 19; // Apple native AQI ~37
        }
    }
    const applePng = await encodeGrayscale16Png(appleRaw, size, size);
    const decodedApple = await decodeRuntimeGrayscale16Png(applePng, size);
    assert.ok(decodedApple instanceof Uint8Array);
    assert.equal(decodedApple.byteLength, size * size * 2);
    assert.equal(decodedApple[0], 255);
    assert.equal(decodedApple[1], 19);
    // Reject mismatched size or invalid bytes safely
    assert.equal(await decodeRuntimeGrayscale16Png(applePng, 512), null);
    assert.equal(await decodeRuntimeGrayscale16Png(new Uint8Array([1, 2, 3]), size), null);

    // Composite onto z=4 x=13 y=6 (contains Mainland East China + Taiwan + Korea + Japan + ocean)
    const mask = rasterizeMainlandLandMask(4, 13, 6, size);
    assert.equal(mask.mode, "mask");
    const composited = await renderAqiTilePng({ z: 4, x: 13, y: 6, size, gridValues, landMask: mask, applePixels: decodedApple });
    const decComp = decodeGrayscale16Png(composited.png);
    const rowBytes = size * 2 + 1;
    let preservedOutside = 0;
    let replacedInside = 0;
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const ma = mask.alpha[y * size + x];
            const p = y * rowBytes + 1 + x * 2;
            if (ma === 0) {
                assert.equal(decComp.raw[p], 255);
                assert.equal(decComp.raw[p + 1], 19);
                preservedOutside++;
            } else if (ma === 255) {
                assert.equal(decComp.raw[p], AQI_TILE_LAND_ALPHA);
                replacedInside++;
            }
        }
    }
    assert.ok(preservedOutside > 20000, "must preserve non-Mainland Apple pixels");
    assert.ok(replacedInside > 10000, "must render Mainland China pixels");

    // Verify handler fetches Apple overlay only for authenticated border requests and skips L2 write for unauthenticated probes
    const origFetch = globalThis.fetch;
    const cache = createMockCache();
    const now = () => Date.parse("2026-12-25T07:30:00+08:00");
    const mockStations = buildMockWaqiStations(500);
    let appleFetchCount = 0;
    globalThis.fetch = async url => {
        const href = String(url);
        if (href.startsWith("https://weather-map2.apple.com/")) {
            appleFetchCount++;
            return new Response(applePng, { status: 200, headers: { "Content-Type": "image/png" } });
        }
        if (href.startsWith("https://api.waqi.info/")) {
            return new Response(JSON.stringify({ status: "ok", data: mockStations }), { status: 200 });
        }
        return new Response(JSON.stringify({ indexes: [{ code: "cn-mee", aqi: 70 }] }), { status: 200 });
    };
    try {
        const borderUrl = "https://w.example/api/v1/mapOverlay/airQuality?x=13&y=6&z=4&scale=1&country=CN&colorFormat=agr";
        const env = { WAQI_TOKEN: "waqi-tok", QWEATHER_TOKEN: "qw-tok", QWEATHER_HOST: "devapi.qweather.com" };
        // Unauthenticated probe -> renders mainland-only and does NOT poison border tile cache
        const unauthRes = await handleAirQualityTileRequest(createMockHonoContext(borderUrl, { env }), { cache, now });
        assert.equal(unauthRes.status, 200);
        assert.equal(unauthRes.headers.get("X-AQI-Border-Composite"), "mainland-only");
        assert.equal(appleFetchCount, 0);
        assert.equal(cache.putCalls.some(c => c.url.includes("/aqi-tile/v7/")), false);

        // Authenticated client -> composites Apple tile & caches
        const authRes = await handleAirQualityTileRequest(
            createMockHonoContext(borderUrl, { env, headers: { Authorization: "Bearer apple-jwt" } }),
            { cache, now },
        );
        assert.equal(authRes.status, 200);
        assert.equal(authRes.headers.get("X-AQI-Border-Composite"), "apple");
        assert.equal(appleFetchCount, 1);
        assert.equal(cache.putCalls.some(c => c.url.includes("/aqi-tile/v7/")), true);
    } finally {
        globalThis.fetch = origFetch;
    }
});

test("CNEMC V5 primary source ingests native HJ 633-2012 stations in 1 subrequest with 0 QWeather calls and <2 AQI city fidelity", async () => {
    clearAqiGridCaches();
    clearAqiTileL1Cache();
    const origFetch = globalThis.fetch;
    const cache = createMockCache();
    const nowMs = Date.parse("2026-12-25T14:00:00+08:00");
    const now = () => nowMs;
    const mockCnemc = [];
    const probes = [
        [44.89, 82.07],
        [43.91, 81.33],
        [38.49, 106.23],
        [34.21, 117.28],
        [30.08, 103.85],
    ];
    for (let i = 0; i < 700; i++) {
        const lat = 24 + ((i * 73) % 180) * 0.1;
        const lon = 103 + ((i * 131) % 160) * 0.1;
        if (probes.some(([pl, pn]) => Math.abs(lat - pl) < 0.6 && Math.abs(lon - pn) < 0.6)) continue;
        mockCnemc.push({
            StationCode: `S${i}`,
            Latitude: String(lat.toFixed(4)),
            Longitude: String(lon.toFixed(4)),
            AQI: "45",
            TimePoint: `/Date(${nowMs - 3600 * 1000})/`,
        });
    }
    mockCnemc.push(
        { StationCode: "BOLE1", Latitude: "44.89", Longitude: "82.07", AQI: "52", TimePoint: `/Date(${nowMs - 3600 * 1000})/` },
        { StationCode: "YINING1", Latitude: "43.91", Longitude: "81.33", AQI: "142", TimePoint: `/Date(${nowMs - 3600 * 1000})/` },
        { StationCode: "YINCHUAN1", Latitude: "38.49", Longitude: "106.23", AQI: "75", TimePoint: `/Date(${nowMs - 3600 * 1000})/` },
        { StationCode: "XUZHOU1", Latitude: "34.21", Longitude: "117.28", AQI: "NA", PM10: "138", PM2_5: "30", TimePoint: `/Date(${nowMs - 3600 * 1000})/` },
        { StationCode: "MEISHAN1", Latitude: "30.08", Longitude: "103.85", AQI: "133", TimePoint: `/Date(${nowMs - 3600 * 1000})/` },
    );
    let cnemcCalls = 0;
    let waqiCalls = 0;
    let qwCalls = 0;
    globalThis.fetch = async url => {
        const href = String(url);
        if (href.startsWith("https://air.cnemc.cn:18007/")) {
            cnemcCalls++;
            return new Response(JSON.stringify(mockCnemc), { status: 200 });
        }
        if (href.startsWith("https://api.waqi.info/")) waqiCalls++;
        else qwCalls++;
        return new Response("should not be called when CNEMC succeeds", { status: 500 });
    };
    try {
        const grid = await getGlobalChinaAqiGrid({
            waqiToken: "waqi-tok",
            qweatherHost: "devapi.qweather.com",
            qweatherToken: "qw-tok",
            cache,
            now,
        });
        assert.equal(grid.source, "cnemc");
        assert.equal(cnemcCalls, 1);
        assert.equal(waqiCalls, 0);
        assert.equal(qwCalls, 0);
        assert.ok(grid.stationCount >= 400);
        assert.ok(Math.abs(sampleGlobalAqiBicubic(grid.values, 44.89, 82.07) - 52) < 8, "Bole must match native CNEMC 52");
        assert.ok(Math.abs(sampleGlobalAqiBicubic(grid.values, 38.49, 106.23) - 75) < 8, "Yinchuan PM10 must match native CNEMC 75");
        assert.ok(Math.abs(sampleGlobalAqiBicubic(grid.values, 34.21, 117.28) - 94) < 12, "Xuzhou NA-AQI fallback from PM10=138 must compute ~94");
        assert.ok(sampleGlobalAqiBicubic(grid.values, 30.08, 103.85) > 105, "Meishan 133 must NOT be crushed by outlier filter");
    } finally {
        globalThis.fetch = origFetch;
    }
});

test("sparse Xinjiang outlier suppression + official QWeather gap-filling aligns Bole (53) despite distant Yining spike", async () => {
    clearAqiGridCaches();
    clearAqiTileL1Cache();
    const origFetch = globalThis.fetch;
    const cache = createMockCache();
    const now = () => Date.parse("2026-12-25T07:30:00+08:00");
    // Build normal China stations + sparse NW Xinjiang stations where ONE broken station near Yining reports US 350,
    // Bole (44.90, 82.07) has NO fresh WAQI station (only a 12h stale one), while Karamay/Urumqi/Kuitun report clean air (~US 85 -> CN ~40)
    const mockStations = buildMockWaqiStations(120).filter(s => !(s.lat > 41 && s.lon < 90));
    mockStations.push(
        { uid: 800001, lat: 43.91, lon: 81.33, aqi: "350", station: { name: "Yining-Spike", time: "2026-12-25 07:00:00" } },
        { uid: 800002, lat: 45.58, lon: 84.89, aqi: "80", station: { name: "Karamay", time: "2026-12-25 07:00:00" } },
        { uid: 800003, lat: 44.43, lon: 84.90, aqi: "85", station: { name: "Kuitun", time: "2026-12-25T07:00:00+08:00" } },
        { uid: 800004, lat: 43.83, lon: 87.62, aqi: "95", station: { name: "Urumqi", time: "2026-12-25T07:00:00+08:00" } },
        { uid: 800005, lat: 44.90, lon: 82.07, aqi: "290", station: { name: "Bole-Stale-12h", time: "2026-12-24T19:00:00+08:00" } },
    );
    let sawOfficialParam = false;
    globalThis.fetch = async url => {
        const href = String(url);
        if (href.startsWith("https://api.waqi.info/v2/map/bounds/")) {
            if (href.includes("networks=official")) sawOfficialParam = true;
            return new Response(JSON.stringify({ status: "ok", data: mockStations }), { status: 200 });
        }
        return new Response(JSON.stringify({ indexes: [{ code: "cn-mee", aqi: 53 }] }), { status: 200 });
    };
    try {
        const grid = await getGlobalChinaAqiGrid({
            waqiToken: "waqi-tok",
            qweatherHost: "devapi.qweather.com",
            qweatherToken: "qw-tok",
            cache,
            now,
        });
        assert.equal(sawOfficialParam, true, "must request WAQI networks=official");
        assert.equal(grid.source, "waqi+qw", "fresh stations including naive +08:00 times must stay active");
        const boleVal = sampleGlobalAqiBicubic(grid.values, 44.873, 82.09);
        assert.ok(boleVal >= 35 && boleVal <= 70, `Bole must align near QWeather 53 (not 200+ spike), got ${boleVal.toFixed(1)}`);

        // Verify adjacent tiles around Shaoyang (z=8 x=206|207 y=107) stay mathematically seamless (<=1 byte diff)
        // and share epoch-locked L2 cache
        const env = { WAQI_TOKEN: "waqi-tok", QWEATHER_TOKEN: "qw-tok", QWEATHER_HOST: "devapi.qweather.com" };
        const resLeft = await handleAirQualityTileRequest(
            createMockHonoContext("https://w.example/api/v1/mapOverlay/airQuality?x=206&y=107&z=8&scale=2&country=CN&colorFormat=agr", { env }),
            { cache, now },
        );
        const resRight = await handleAirQualityTileRequest(
            createMockHonoContext("https://w.example/api/v1/mapOverlay/airQuality?x=207&y=107&z=8&scale=2&country=CN&colorFormat=agr", { env }),
            { cache, now },
        );
        assert.equal(resLeft.status, 200);
        assert.equal(resRight.status, 200);
        assert.equal(resLeft.headers.get("X-AQI-Grid-Epoch"), resRight.headers.get("X-AQI-Grid-Epoch"));
        const leftRaw = decodeGrayscale16Png(new Uint8Array(await resLeft.arrayBuffer())).raw;
        const rightRaw = decodeGrayscale16Png(new Uint8Array(await resRight.arrayBuffer())).raw;
        const rowBytes = 512 * 2 + 1;
        let maxSeamDiff = 0;
        for (let py = 0; py < 512; py++) {
            const lv = leftRaw[py * rowBytes + 1 + 511 * 2 + 1];
            const rv = rightRaw[py * rowBytes + 1 + 1];
            maxSeamDiff = Math.max(maxSeamDiff, Math.abs(lv - rv));
        }
        assert.ok(maxSeamDiff <= 1, `Shaoyang z=8 x=206|207 seam diff must be <= 1 byte, got ${maxSeamDiff}`);
        // Confirm warm L2 hit works even when isolate-local snapshot provider is non-empty (no pinSig L2 bypass!)
        clearAqiTileL1Cache();
        const rightL2 = await handleAirQualityTileRequest(
            createMockHonoContext("https://w.example/api/v1/mapOverlay/airQuality?x=207&y=107&z=8&scale=2&country=CN&colorFormat=agr", { env }),
            { cache, now },
        );
        assert.equal(rightL2.headers.get("X-AQI-Tile-Cache"), "HIT-L2");
    } finally {
        globalThis.fetch = origFetch;
    }
});

test("V7 worst-case cold border tile build stays strictly under Cloudflare 50 subrequest limit and avoids redundant L2 grid reads on warm L1", async () => {
    clearAqiGridCaches();
    clearAqiTileL1Cache();
    const cache = createMockCache();
    let matchCount = 0;
    let gridMatchCount = 0;
    const origMatch = cache.match.bind(cache);
    cache.match = async req => {
        matchCount++;
        const u = typeof req === "string" ? req : req.url;
        if (u.includes("/aqi-grid/v7/")) gridMatchCount++;
        return origMatch(req);
    };
    let fetchCount = 0;
    const nowMs = Date.parse("2026-12-25T07:30:00+08:00");
    const now = () => nowMs;
    const mockStations = buildMockWaqiStations(500);
    const origFetch = globalThis.fetch;
    globalThis.fetch = async url => {
        fetchCount++;
        const href = String(url);
        if (href.startsWith("https://air.cnemc.cn:18007/")) throw new Error("Upstream fetch timed out");
        if (href.startsWith("https://api.waqi.info/")) return new Response(JSON.stringify({ status: "ok", data: mockStations }), { status: 200 });
        if (href.startsWith("https://weather-map2.apple.com/")) return new Response(null, { status: 204 });
        return new Response(JSON.stringify({ indexes: [{ code: "cn-mee", aqi: 62 }] }), { status: 200 });
    };
    try {
        const env = { WAQI_TOKEN: "waqi-tok", QWEATHER_TOKEN: "qw-tok", QWEATHER_HOST: "devapi.qweather.com" };
        const bg = [];
        const res = await handleAirQualityTileRequest(
            createMockHonoContext("https://w.example/api/v1/mapOverlay/airQuality?x=13&y=6&z=4&scale=1&country=CN&colorFormat=agr", {
                env,
                headers: { Authorization: "Bearer apple-jwt" },
                waitUntilPromises: bg,
            }),
            { cache, now },
        );
        assert.equal(res.status, 200);
        await Promise.all(bg);
        const totalSubrequests = fetchCount + matchCount + cache.putCalls.length;
        assert.ok(totalSubrequests <= 42, `cold border tile total subrequests (including waitUntil!) must stay <= 42 (< CF 50), got ${totalSubrequests} (fetch=${fetchCount}, match=${matchCount}, put=${cache.putCalls.length})`);

        // Subsequent 10 tile requests on warm L1 must NOT re-read the 482KB global grid from L2!
        const gridMatchesBefore = gridMatchCount;
        for (let i = 0; i < 10; i++) {
            const hit = await handleAirQualityTileRequest(
                createMockHonoContext("https://w.example/api/v1/mapOverlay/airQuality?x=13&y=6&z=4&scale=1&country=CN&colorFormat=agr", {
                    env,
                    headers: { Authorization: "Bearer apple-jwt" },
                }),
                { cache, now },
            );
            assert.equal(hit.headers.get("X-AQI-Tile-Cache"), "HIT-L1");
        }
        assert.equal(gridMatchCount, gridMatchesBefore, "warm gridL1 must trigger 0 L2 grid reads during fresh window");
    } finally {
        globalThis.fetch = origFetch;
    }
});

test("Hono.js lazy-imports aqiTileHandler so weather requests never pay static DEM/tile startup cost", async () => {
    const honoSource = await readFile(new URL("../src/Hono.js", import.meta.url), "utf8");
    assert.equal(/^\s*import\s+.*aqiTileHandler/m.test(honoSource), false, "Hono.js must not statically import aqiTileHandler");
    assert.match(honoSource, /import\(["']\.\/function\/aqiTileHandler\.mjs["']\)/);
});

test("V6 China DEM terrain barrier separates basins from mountain ridges and removes Bayer dithering noise", async () => {
    const dem = getChinaElevationDem();
    assert.equal(dem.elev.length, AQI_GRID_SPEC.ROWS * AQI_GRID_SPEC.COLS);
    assert.ok(sampleChinaElevationMeters(29.65, 91.13) > 3500, "Lhasa plateau elevation must exceed 3500m");
    assert.ok(sampleChinaElevationMeters(39.9, 116.4) < 200, "Beijing plain elevation must stay below 200m");
    assert.ok(sampleChinaElevationMeters(30.67, 102.0) > 2000, "Western Sichuan mountains must exceed 2000m");

    // Uniform 75.5 AQI grid must render smooth identical bytes with ZERO 4x4 Bayer checkerboard oscillation
    const flatGrid = new Float32Array(AQI_GRID_SPEC.ROWS * AQI_GRID_SPEC.COLS).fill(75.5);
    const rendered = await renderAqiTilePng({ z: 6, x: 52, y: 25, size: 256, gridValues: flatGrid });
    const decoded = await decodeRuntimeGrayscale16Png(rendered.png, 256);
    assert.ok(decoded, "decoded PNG must be valid");
    const uniqueVals = new Set();
    for (let i = 0; i < decoded.length; i += 2) {
        if (decoded[i] === 255) uniqueVals.add(decoded[i + 1]);
    }
    assert.equal(uniqueVals.size, 1, `flat AQI interior must have 0 dithering variance, got ${[...uniqueVals]}`);

    // Basin station (Chengdu 500m, AQI 145) must stay locked while nearby unmonitored Qionglai mountain rim (30.8, 102.9, ~3300m) drops cleaner
    const stations = [
        { lat: 30.67, lon: 104.07, aqi: 145 },
        { lat: 30.55, lon: 104.12, aqi: 142 },
        { lat: 30.72, lon: 103.98, aqi: 148 },
        { lat: 29.65, lon: 91.13, aqi: 22 },
    ];
    const grid = interpolateStationsToFineGrid(stations, { official: true });
    const chengduAqi = sampleGlobalAqiBicubic(grid, 30.67, 104.07);
    const ridgeAqi = sampleGlobalAqiBicubic(grid, 30.8, 102.9);
    assert.ok(Math.abs(chengduAqi - 145) < 5, `Chengdu basin must lock near 145, got ${chengduAqi.toFixed(1)}`);
    assert.ok(ridgeAqi < chengduAqi - 25, `Qionglai mountain rim (${ridgeAqi.toFixed(1)}) must be significantly cleaner than basin (${chengduAqi.toFixed(1)})`);
});

test("V6.3 per-colo L2 CNEMC breaker stops repeated timeout storms across cold isolates", async () => {
    const cache = createMockCache();
    let nowMs = Date.parse("2026-12-25T15:20:00+08:00");
    const now = () => nowMs;
    let cnemcCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
        const href = String(url);
        if (href.startsWith("https://air.cnemc.cn:18007/")) {
            cnemcCalls++;
            throw new Error("Upstream fetch timed out");
        }
        if (href.startsWith("https://api.waqi.info/v2/map/bounds/")) {
            const data = [];
            for (let i = 0; i < 60; i++) {
                data.push({ uid: 60000 + i, lat: 24 + (i % 10) * 1.8, lon: 103 + Math.floor(i / 10) * 2.5, aqi: "85", station: { time: new Date(nowMs - 1800 * 1000).toISOString() } });
            }
            return new Response(JSON.stringify({ status: "ok", data }), { status: 200 });
        }
        return new Response(JSON.stringify({ indexes: [{ code: "cn-mee", aqi: 55 }] }), { status: 200 });
    };
    try {
        const bg = [];
        const g1 = await getGlobalChinaAqiGrid({
            waqiToken: "waqi-tok",
            qweatherHost: "devapi.qweather.com",
            qweatherToken: "qw-tok",
            waitUntil: p => bg.push(p),
            cache,
            now,
        });
        await Promise.all(bg);
        assert.equal(g1.source, "waqi+qw");
        assert.equal(cnemcCalls, 2, "only 1 foreground + 1 single background probe must run before tripping 2h L2 colo breaker");
        assert.equal(cache.putCalls.some(c => c.url.includes("/aqi-cnemc-breaker/v6")), true);

        // Simulate new isolate + grid expiry 65 min later -> L2 colo breaker skips CNEMC with 0 calls!
        clearAqiGridCaches();
        nowMs += 65 * 60 * 1000;
        const g2 = await getGlobalChinaAqiGrid({
            waqiToken: "waqi-tok",
            qweatherHost: "devapi.qweather.com",
            qweatherToken: "qw-tok",
            cache,
            now,
        });
        assert.equal(g2.source, "waqi+qw");
        assert.equal(cnemcCalls, 2, "per-colo L2 breaker must skip CNEMC completely (0 calls) for 2 hours");
    } finally {
        globalThis.fetch = origFetch;
    }
});

test("wrangler.jsonc preserves head_sampling_rate = 1 across observability, logs, and traces", async () => {
    const config = JSON.parse(await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
    assert.equal(config.observability?.head_sampling_rate, 1);
    assert.equal(config.observability?.logs?.head_sampling_rate, 1);
    assert.equal(config.observability?.traces?.head_sampling_rate, 1);
});

test("V8 cold-isolate 304/HIT-L2 skips DEM & 482KB grid body decoding and short-circuits PNG body reads", async () => {
    const handlerSource = await readFile(new URL("../src/function/aqiTileHandler.mjs", import.meta.url), "utf8");
    const pngSource = await readFile(new URL("../src/function/aqiTilePng.mjs", import.meta.url), "utf8");
    assert.equal(/^\s*import\s+.*aqiTileGrid\.mjs/m.test(handlerSource), false, "aqiTileHandler must lazy-import aqiTileGrid.mjs");
    assert.equal(/^\s*import\s+.*aqiTileGrid\.mjs/m.test(pngSource), false, "aqiTilePng must import lightweight aqiTileGridStore.mjs");
    assert.equal(/chinaElevationDem\.mjs/.test(handlerSource), false, "aqiTileHandler must never reference chinaElevationDem.mjs");

    clearAqiGridCaches();
    clearAqiTileL1Cache();
    const cache = createMockCache();
    const nowMs = Date.parse("2026-12-25T07:30:00+08:00");
    const now = () => nowMs;
    const mockStations = buildMockWaqiStations(300);
    const origFetch = globalThis.fetch;
    let fetchCount = 0;
    globalThis.fetch = async url => {
        fetchCount++;
        const href = String(url);
        if (href.startsWith("https://air.cnemc.cn:18007/")) throw new Error("timeout");
        if (href.startsWith("https://api.waqi.info/")) return new Response(JSON.stringify({ status: "ok", data: mockStations }), { status: 200 });
        return new Response(JSON.stringify({ indexes: [{ code: "cn-mee", aqi: 60 }] }), { status: 200 });
    };
    try {
        const env = { WAQI_TOKEN: "waqi-tok", QWEATHER_TOKEN: "qw-tok", QWEATHER_HOST: "devapi.qweather.com" };
        const reqUrl = "https://w.example/api/v1/mapOverlay/airQuality?x=828&y=429&z=10&scale=2&country=CN&colorFormat=agr";
        const miss = await handleAirQualityTileRequest(createMockHonoContext(reqUrl, { env }), { cache, now });
        assert.equal(miss.status, 200);
        const etag = miss.headers.get("ETag");
        assert.ok(etag);
        const fetchBeforeCold = fetchCount;

        // Simulate a brand-new cold isolate with empty L1 caches, tracking body reads on cached Responses
        clearAqiGridCaches();
        clearAqiTileL1Cache();
        let gridBodyReads = 0;
        let tileBodyReads = 0;
        const origMatch = cache.match.bind(cache);
        cache.match = async req => {
            const u = typeof req === "string" ? req : req.url;
            const res = await origMatch(req);
            if (!res) return undefined;
            const origAb = res.arrayBuffer.bind(res);
            res.arrayBuffer = async () => {
                if (u.includes("/aqi-grid/v7/")) gridBodyReads++;
                else if (u.includes("/aqi-tile/v7/")) tileBodyReads++;
                return origAb();
            };
            return res;
        };

        // 1. Cold-isolate 304 must read 0 bytes of grid body AND 0 bytes of PNG body!
        const hit304 = await handleAirQualityTileRequest(
            createMockHonoContext(reqUrl, { env, headers: { "if-none-match": etag } }),
            { cache, now },
        );
        assert.equal(hit304.status, 304);
        assert.equal(hit304.headers.get("X-AQI-Tile-Cache"), "HIT-L2-304");
        assert.equal(gridBodyReads, 0, "cold 304 must NOT read 482KB grid body from L2");
        assert.equal(tileBodyReads, 0, "cold 304 must NOT read PNG body from L2");

        // 2. Cold-isolate 200 HIT-L2 must still read 0 bytes of grid body!
        const hit200 = await handleAirQualityTileRequest(
            createMockHonoContext(reqUrl, { env }),
            { cache, now },
        );
        assert.equal(hit200.status, 200);
        assert.equal(hit200.headers.get("X-AQI-Tile-Cache"), "HIT-L2");
        assert.equal(gridBodyReads, 0, "cold HIT-L2 must NOT read 482KB grid body from L2");
        assert.equal(tileBodyReads, 1, "cold HIT-L2 reads PNG body exactly once");

        // 3. Cold-isolate tile MISS on warm L2 grid loads zero-copy Uint16Array once with 0 upstream fetches!
        const neighborUrl = "https://w.example/api/v1/mapOverlay/airQuality?x=828&y=430&z=10&scale=2&country=CN&colorFormat=agr";
        const neighborMiss = await handleAirQualityTileRequest(
            createMockHonoContext(neighborUrl, { env }),
            { cache, now },
        );
        assert.equal(neighborMiss.status, 200);
        assert.equal(neighborMiss.headers.get("X-AQI-Tile-Cache"), "MISS");
        assert.equal(gridBodyReads, 1, "cold tile MISS reads L2 grid binary once into L1");
        assert.equal(fetchCount, fetchBeforeCold, "cold tile MISS with warm L2 grid must make 0 upstream fetches");
    } finally {
        globalThis.fetch = origFetch;
    }
});

test("V9 low-AQI baseline calibration, tighter urban plume, and zero-mean organic micro-texture", async () => {
    // 1. Low-AQI non-PM2.5 baseline restoration in fuseWaqiWithQWeatherStations:
    // Clean NE WAQI stations (US 38..48 -> pure PM2.5 CN 9.8..12.4) calibrated against official QWeather Harbin CN-MEE = 36
    // must recover realistic 26..36 range while preserving strict monotonicity and leaving polluted Beijing untouched.
    const waqi = [
        { lat: 45.82, lon: 126.55, aqi: 11.5 }, // Harbin (near hub, replaced by QW)
        { lat: 46.58, lon: 125.05, aqi: 10.0 }, // Daqing (~140 km NW)
        { lat: 47.34, lon: 123.95, aqi: 11.8 }, // Qiqihar (~260 km NW)
        { lat: 46.80, lon: 130.32, aqi: 9.2 },  // Jiamusi (~305 km E)
        { lat: 44.55, lon: 129.63, aqi: 12.6 }, // Mudanjiang (~275 km SE)
        { lat: 39.92, lon: 116.42, aqi: 122.0 }, // Beijing hub
        { lat: 39.13, lon: 117.20, aqi: 118.0 }, // Tianjin (~110 km SE of Beijing)
    ];
    const qw = [
        { lat: 45.80, lon: 126.53, aqi: 36 },
        { lat: 39.90, lon: 116.40, aqi: 130 },
    ];
    const fused = fuseWaqiWithQWeatherStations(waqi, qw);
    const daqing = fused.find(s => Math.abs(s.lat - 46.58) < 0.05);
    const qiqihar = fused.find(s => Math.abs(s.lat - 47.34) < 0.05);
    const jiamusi = fused.find(s => Math.abs(s.lat - 46.80) < 0.05);
    const tianjin = fused.find(s => Math.abs(s.lat - 39.13) < 0.05);
    assert.ok(daqing && qiqihar && jiamusi && tianjin);
    assert.ok(daqing.aqi >= 26 && daqing.aqi <= 38, `Daqing must recover from crushed 10 toward ~31, got ${daqing.aqi.toFixed(1)}`);
    assert.ok(qiqihar.aqi > daqing.aqi, `Monotonicity must hold: Qiqihar (${qiqihar.aqi.toFixed(1)}) > Daqing (${daqing.aqi.toFixed(1)})`);
    assert.ok(jiamusi.aqi < daqing.aqi, `Monotonicity must hold: Jiamusi (${jiamusi.aqi.toFixed(1)}) < Daqing (${daqing.aqi.toFixed(1)})`);
    assert.ok(tianjin.aqi >= 120 && tianjin.aqi <= 136, `Polluted Tianjin must not be over-inflated by low-AQI residual, got ${tianjin.aqi.toFixed(1)}`);

    // 2. Organic micro-texture across sparse uniform-AQI Heilongjiang plain:
    // Must break dead-flat uniform color (std > 0.6) while remaining gentle (std < 3.5), zero-mean unbiased,
    // station-locked (< 2 AQI error at station), and seamlessly continuous across tile boundaries.
    const uniformNe = [
        { lat: 45.80, lon: 126.53, aqi: 34 },
        { lat: 47.35, lon: 123.95, aqi: 34 },
        { lat: 46.80, lon: 130.35, aqi: 34 },
        { lat: 49.20, lon: 127.50, aqi: 34 },
        { lat: 43.88, lon: 125.32, aqi: 34 },
    ];
    const grid = interpolateStationsToFineGrid(uniformNe, { official: true });
    const atHarbin = sampleGlobalAqiBicubic(grid, 45.80, 126.53);
    assert.ok(Math.abs(atHarbin - 34) < 1.8, `Station anchor must stay tightly locked near 34, got ${atHarbin.toFixed(2)}`);

    const samples = [];
    for (let lat = 45.2; lat <= 48.8; lat += 0.15) {
        for (let lon = 124.5; lon <= 129.5; lon += 0.2) {
            samples.push(sampleGlobalAqiBicubic(grid, lat, lon));
        }
    }
    const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
    const variance = samples.reduce((a, b) => a + (b - mean) * (b - mean), 0) / samples.length;
    const std = Math.sqrt(variance);
    const minVal = Math.min(...samples);
    const maxVal = Math.max(...samples);
    assert.ok(Math.abs(mean - 34) < 1.5, `Organic micro-texture must be near zero-mean around 34, got ${mean.toFixed(2)}`);
    assert.ok(std >= 0.6 && std <= 3.5, `Organic micro-texture std must be gentle [0.6, 3.5], got ${std.toFixed(2)}`);
    assert.ok(minVal >= 27 && maxVal <= 41, `Micro-texture must stay bounded [27, 41], got [${minVal.toFixed(1)}, ${maxVal.toFixed(1)}]`);

    // 3. Adjacent z=5 tiles covering the textured NE grid must stay mathematically seamless (<= 1 byte)
    const rowBytes = 512 * 2 + 1;
    const tLeft = decodeGrayscale16Png((await renderAqiTilePng({ z: 5, x: 26, y: 11, size: 512, gridValues: grid })).png).raw;
    const tRight = decodeGrayscale16Png((await renderAqiTilePng({ z: 5, x: 27, y: 11, size: 512, gridValues: grid })).png).raw;
    let maxSeamDiff = 0;
    let compared = 0;
    for (let py = 0; py < 512; py++) {
        const lOff = py * rowBytes + 1 + 511 * 2;
        const rOff = py * rowBytes + 1;
        if (tLeft[lOff] === AQI_TILE_LAND_ALPHA && tRight[rOff] === AQI_TILE_LAND_ALPHA) {
            compared++;
            maxSeamDiff = Math.max(maxSeamDiff, Math.abs(tLeft[lOff + 1] - tRight[rOff + 1]));
        }
    }
    assert.ok(compared > 100);
    assert.ok(maxSeamDiff <= 1, `V9 textured NE seam diff must be <= 1 byte, got ${maxSeamDiff}`);
});

test("V9.1 WAQI concurrency cap (<=3), transient 429 retry recovery, and L2 cold build lock", async () => {
    clearAqiGridCaches();
    clearAqiTileL1Cache();
    const origFetch = globalThis.fetch;
    const nowMs = Date.parse("2026-12-25T07:30:00+08:00");
    const now = () => nowMs;
    const mockStations = buildMockWaqiStations(180);

    // 1. Verify WAQI 8 regions respect WAQI_CONCURRENCY <= 3 and recover from transient 429 on first hit
    let inFlight = 0;
    let peakInFlight = 0;
    let hit429Once = false;
    globalThis.fetch = async url => {
        const href = String(url);
        if (href.startsWith("https://api.waqi.info/v2/map/bounds/")) {
            inFlight++;
            if (inFlight > peakInFlight) peakInFlight = inFlight;
            await new Promise(resolve => setTimeout(resolve, 15));
            inFlight--;
            if (!hit429Once) {
                hit429Once = true;
                return new Response("Too Many Requests", { status: 429 });
            }
            const [s, w, n, e] = new URL(href).searchParams.get("latlng").split(",").map(Number);
            const slice = mockStations.filter(st => st.lat >= s && st.lat <= n && st.lon >= w && st.lon <= e);
            return new Response(JSON.stringify({ status: "ok", data: slice }), { status: 200 });
        }
        return new Response("unexpected", { status: 500 });
    };
    try {
        const stations = await fetchWaqiChinaStations({ waqiToken: "v91-concurrency-tok", now });
        assert.ok(peakInFlight <= 3, `WAQI peak concurrency must be capped at <= 3, got ${peakInFlight}`);
        assert.equal(stations.length, mockStations.length, "transient 429 region must retry and recover all stations");
    } finally {
        globalThis.fetch = origFetch;
    }

    // 2. Verify L2 build lock prevents second cold request from hammering WAQI when peer holds the lock and publishes L2 grid
    clearAqiGridCaches();
    const cache = createMockCache();
    // Seed an active L2 build lock as if peer tile #0 just started building
    await cache.put(
        new Request(GLOBAL_GRID_BUILD_LOCK_KEY, { method: "GET" }),
        new Response("1", { status: 200, headers: { "X-Lock-Until": String(nowMs + 6000) } }),
    );
    // Simulate peer publishing the finished L2 binary grid 120ms later
    const peerGrid = createSyntheticFineGrid();
    const packed = new Uint16Array(peerGrid.length);
    for (let i = 0; i < peerGrid.length; i++) packed[i] = Math.round(peerGrid[i] * 10);
    setTimeout(() => {
        cache.put(
            new Request(GLOBAL_GRID_CACHE_KEY, { method: "GET" }),
            new Response(new Uint8Array(packed.buffer), {
                status: 200,
                headers: { "X-Cached-At": String(nowMs), "X-Grid-Source": "waqi+qw", "X-Station-Count": "950" },
            }),
        );
    }, 120);

    let upstreamCalls = 0;
    globalThis.fetch = async () => {
        upstreamCalls++;
        return new Response("should not be called while peer holds build lock", { status: 500 });
    };
    try {
        const reused = await getGlobalChinaAqiGrid({
            waqiToken: "v91-lock-tok",
            qweatherHost: "devapi.qweather.com",
            qweatherToken: "qw-tok",
            cache,
            now,
        });
        assert.equal(upstreamCalls, 0, "waiting tile must reuse peer L2 grid with 0 upstream WAQI/QW/CNEMC calls");
        assert.equal(reused.source, "waqi+qw");
        assert.equal(reused.stationCount, 950);
    } finally {
        globalThis.fetch = origFetch;
    }
});

test("V10 steep boundary contrast, domain-warped contours, and seamless high-zoom detail", async () => {
    // 1. Steep p=6 kernel holds high contrast across a 40 km boundary (110 vs 35) instead of 40 km blurry fog
    const pair = [
        { lat: 31.2, lon: 120.0, aqi: 110 },
        { lat: 31.2, lon: 120.42, aqi: 35 },
    ];
    const grid = interpolateStationsToFineGrid(pair, { official: true });
    const nearHigh = sampleGlobalAqiBicubic(grid, 31.2, 120.0 + 10 / 95); // 10 km from 110
    const nearLow = sampleGlobalAqiBicubic(grid, 31.2, 120.0 + 30 / 95);  // 10 km from 35
    assert.ok(nearHigh >= 98, `10km from 110 hotspot must stay crisp (>= 98), got ${nearHigh.toFixed(1)}`);
    assert.ok(nearLow <= 48, `10km from 35 clean station must stay crisp (<= 48), got ${nearLow.toFixed(1)}`);
    assert.ok(nearHigh - nearLow >= 55, `Sharp boundary contrast across middle 20km must be >= 55 AQI, got ${(nearHigh - nearLow).toFixed(1)}`);

    // 2. Adjacent z=6 tiles with V10 domain warping & 4-8 km organic filaments stay mathematically seamless (<= 2 bytes)
    const left = decodeGrayscale16Png((await renderAqiTilePng({ z: 6, x: 52, y: 26, size: 512, gridValues: grid })).png).raw;
    const right = decodeGrayscale16Png((await renderAqiTilePng({ z: 6, x: 53, y: 26, size: 512, gridValues: grid })).png).raw;
    const rowBytes = 512 * 2 + 1;
    let maxSeamDiff = 0;
    let compared = 0;
    for (let py = 0; py < 512; py++) {
        const lOff = py * rowBytes + 1 + 511 * 2;
        const rOff = py * rowBytes + 1;
        if (left[lOff] === AQI_TILE_LAND_ALPHA && right[rOff] === AQI_TILE_LAND_ALPHA) {
            compared++;
            maxSeamDiff = Math.max(maxSeamDiff, Math.abs(left[lOff + 1] - right[rOff + 1]));
        }
    }
    assert.ok(compared > 200);
    assert.ok(maxSeamDiff <= 2, `V10 domain-warped z=6 seam diff must be <= 2 bytes, got ${maxSeamDiff}`);
});

test("V10.1 cold-start prewarm skips warm L2/L1 with zero fetches and Hono parallelizes QWeather comparison", async () => {
    const cache = createMockCache();
    const nowMs = 1_798_500_000_000;
    const now = () => nowMs;
    const origFetch = globalThis.fetch;

    // 1. Pre-seed fresh L2 grid -> prewarm must short-circuit with 0 upstream calls
    const peerGrid = createSyntheticFineGrid();
    const packed = new Uint16Array(peerGrid.length);
    for (let i = 0; i < peerGrid.length; i++) packed[i] = Math.round(peerGrid[i] * 10);
    await cache.put(
        new Request(GLOBAL_GRID_CACHE_KEY, { method: "GET" }),
        new Response(new Uint8Array(packed.buffer), {
            status: 200,
            headers: { "X-Cached-At": String(nowMs - 60_000), "X-Grid-Source": "waqi+qw", "X-Station-Count": "1100" },
        }),
    );

    let fetchCount = 0;
    globalThis.fetch = async url => {
        fetchCount++;
        const href = String(url);
        if (href.includes("air.cnemc.cn")) {
            return new Response("blocked", { status: 503 });
        }
        if (href.includes("api.waqi.info")) {
            const data = [];
            for (let i = 0; i < 60; i++) {
                data.push({ uid: i + 1, lat: 24 + (i % 15), lon: 105 + (i % 12), aqi: String(60 + (i % 40)), station: { time: new Date(nowMs).toISOString() } });
            }
            return new Response(JSON.stringify({ status: "ok", data }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (href.includes("qweather")) {
            return new Response(JSON.stringify({ indexes: [{ code: "cn-mee", aqi: 42 }] }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response("unexpected", { status: 500 });
    };
    try {
        const warmL2Status = await prewarmChinaAqiGridInBackground({
            env: { WAQI_TOKEN: "tok", QWEATHER_HOST: "devapi.qweather.com", QWEATHER_TOKEN: "qw" },
            cache,
            now,
        });
        assert.equal(warmL2Status, "warm-l2");
        assert.equal(fetchCount, 0, "fresh L2 grid must short-circuit prewarm with 0 upstream calls");

        // 2. Cold L2 cache -> prewarm builds grid once, subsequent call hits warm-l1 with 0 fetches
        clearAqiGridCaches();
        const coldCache = createMockCache();
        const builtStatus = await prewarmChinaAqiGridInBackground({
            env: { WAQI_TOKEN: "tok", QWEATHER_HOST: "devapi.qweather.com", QWEATHER_TOKEN: "qw" },
            cache: coldCache,
            now,
        });
        assert.equal(builtStatus, "rebuilt");
        const callsAfterBuild = fetchCount;
        assert.ok(callsAfterBuild > 0);

        const warmL1Status = await prewarmChinaAqiGridInBackground({
            env: { WAQI_TOKEN: "tok", QWEATHER_HOST: "devapi.qweather.com", QWEATHER_TOKEN: "qw" },
            cache: coldCache,
            now,
        });
        assert.equal(warmL1Status, "warm-l1");
        assert.equal(fetchCount, callsAfterBuild, "warm L1 grid must short-circuit prewarm with 0 extra fetches");
    } finally {
        globalThis.fetch = origFetch;
    }

    // 3. Source-level contracts for Hono +0ms QWeather comparison prefetch & Response reuse
    const [honoSrc, respSrc, respDevSrc, qwSrc] = await Promise.all([
        readFile(new URL("../src/Hono.js", import.meta.url), "utf8"),
        readFile(new URL("../src/process/Response.mjs", import.meta.url), "utf8"),
        readFile(new URL("../src/process/Response.dev.mjs", import.meta.url), "utf8"),
        readFile(new URL("../src/class/QWeather.mjs", import.meta.url), "utf8"),
    ]);
    assert.ok(honoSrc.includes("qw.prefetchYesterdayAirQuality()"), "Hono must prefetch QWeather locations grid + yesterday AQ in parallel with Apple");
    assert.ok(!honoSrc.includes("ReplaceWhenCurrentChange === true"), "Hono CN airQuality prefetch must not stall behind ReplaceWhenCurrentChange=false");
    assert.equal(honoSrc.includes("prewarmChinaAqiGridInBackground"), false, "Hono /api/v3/weather/ must NOT invoke prewarmChinaAqiGridInBackground to stay within CF Workers Free Plan 50 subrequest / 10ms CPU limits");
    assert.ok(respSrc.includes("getPrefetchedYesterdayAirQuality") && respDevSrc.includes("getPrefetchedYesterdayAirQuality"), "Response & Response.dev must reuse Hono per-request yesterday AQ prefetch");
    assert.ok(qwSrc.includes("prefetchYesterdayAirQuality(") && qwSrc.includes("getPrefetchedYesterdayAirQuality()"));
});

test("Audit hardening: PNG IHDR interlace/zlib guards, prewarm GET+200 gate, MatchEnum Workers guard, and Response.dev sync", async () => {
    // 1. Reject interlaced / invalid compression / invalid filter / corrupt zlib PNG safely without unhandledRejection
    const size = 4;
    const rawScanlines = new Uint8Array(size * (size * 2 + 1));
    const validPng = await encodeGrayscale16Png(rawScanlines, size, size);
    const decodedValid = await decodeRuntimeGrayscale16Png(validPng, size);
    assert.ok(decodedValid instanceof Uint8Array && decodedValid.byteLength === size * size * 2);

    // Mutate IHDR interlaceMethod (offset 8 sig + 8 chunk hdr + 12 = 28) to Adam7 (1)
    const interlacedPng = validPng.slice();
    interlacedPng[28] = 1;
    assert.equal(await decodeRuntimeGrayscale16Png(interlacedPng, size), null, "interlaced Adam7 PNG must be rejected");

    // Mutate IHDR compressionMethod (offset 26) and filterMethod (offset 27)
    const badCompPng = validPng.slice();
    badCompPng[26] = 1;
    assert.equal(await decodeRuntimeGrayscale16Png(badCompPng, size), null, "non-zero compressionMethod must be rejected");

    const badFilterPng = validPng.slice();
    badFilterPng[27] = 1;
    assert.equal(await decodeRuntimeGrayscale16Png(badFilterPng, size), null, "non-zero filterMethod must be rejected");

    // Corrupt IDAT payload (after 8 sig + 25 IHDR chunk + 8 IDAT hdr = offset 41)
    const corruptZlibPng = validPng.slice();
    if (corruptZlibPng.length > 46) {
        corruptZlibPng[41] ^= 0xff;
        corruptZlibPng[42] ^= 0xff;
    }
    assert.equal(await decodeRuntimeGrayscale16Png(corruptZlibPng, size), null, "corrupt zlib stream must return null cleanly");

    // 2. Source contracts for Hono prewarm gate, aqiTileGrid duplicate-probe guard, MatchEnum Workers guard, QWeather CN-MEE strict filter & Response.dev sync
    const [honoSrc, handlerSrc, gridSrc, respSrc, respDevSrc, matchEnumSrc, qwSrc] = await Promise.all([
        readFile(new URL("../src/Hono.js", import.meta.url), "utf8"),
        readFile(new URL("../src/function/aqiTileHandler.mjs", import.meta.url), "utf8"),
        readFile(new URL("../src/function/aqiTileGrid.mjs", import.meta.url), "utf8"),
        readFile(new URL("../src/process/Response.mjs", import.meta.url), "utf8"),
        readFile(new URL("../src/process/Response.dev.mjs", import.meta.url), "utf8"),
        readFile(new URL("../src/class/MatchEnum.mjs", import.meta.url), "utf8"),
        readFile(new URL("../src/class/QWeather.mjs", import.meta.url), "utf8"),
    ]);
    assert.equal(honoSrc.includes("prewarmChinaAqiGridInBackground"), false, "Hono must not trigger AQI grid prewarm inside /api/v3/weather/ waitUntil");
    assert.ok(handlerSrc.includes("prewarmMode: true") && handlerSrc.includes("waitUntil: undefined") && handlerSrc.includes("forceRebuild: true"), "prewarmChinaAqiGridInBackground must run in prewarmMode with forceRebuild and without nested waitUntil");
    assert.ok(gridSrc.includes("!prewarmMode && !pendingCnemcTask"), "aqiTileGrid must not spawn duplicate background CNEMC probe when pendingCnemcTask is active or in prewarmMode");
    assert.ok(respSrc.includes("!isWorkersRuntime() && (Settings?.LogLevel === \"DEBUG\" || Settings?.LogLevel === \"ALL\")"), "Response must disable MatchEnum in Workers runtime");
    assert.equal(respDevSrc, respSrc, "Response.dev.mjs must stay byte-identical with Response.mjs");
    assert.ok(!matchEnumSrc.includes("this.request.headers.Accept =") && matchEnumSrc.includes('typeof $notification !== "undefined"'), "MatchEnum must not mutate request headers or crash without $notification");
    assert.ok(qwSrc.includes('item?.code === "cn-mee" || item?.code === "cn-mee-1h"') && !qwSrc.includes('?? indexes[0]'), "QWeather snapshot export must strictly require CN-MEE scale");
});

test("D1 prebuilt WKAQ binary encode/decode is zero-copy, sub-0.3ms, and rejects corrupted headers", () => {
    const gridValues = createSyntheticFineGrid();
    const generatedAt = 1_798_500_000_000;
    const bin = encodePrebuiltAqiGrid({ values: gridValues, generatedAt, source: "cnemc", stationCount: 1580 });
    assert.equal(bin.byteLength, 32 + AQI_GRID_SPEC.ROWS * AQI_GRID_SPEC.COLS * 2);

    // Warm up JIT then verify decode latency < 0.3 ms
    for (let i = 0; i < 20; i++) decodePrebuiltAqiGrid(bin.buffer);
    const t0 = performance.now();
    let decoded;
    for (let i = 0; i < 100; i++) decoded = decodePrebuiltAqiGrid(bin.buffer);
    const avgMs = (performance.now() - t0) / 100;
    assert.ok(avgMs < 0.3, `decodePrebuiltAqiGrid must be < 0.3ms, got ${avgMs.toFixed(4)}ms`);
    assert.ok(decoded.values instanceof Uint16Array);
    assert.equal(decoded.values.buffer, bin.buffer, "little-endian decode must be zero-copy");
    assert.equal(decoded.generatedAt, generatedAt);
    assert.equal(decoded.source, "prebuilt:cnemc");
    assert.equal(decoded.rawSource, "cnemc");
    assert.equal(decoded.stationCount, 1580);
    assert.ok(Math.abs(sampleGlobalAqiBicubic(decoded.values, 39.9, 116.4) - sampleGlobalAqiBicubic(gridValues, 39.9, 116.4)) < 0.15);

    // Reject corrupted magic, version, flags, truncated size, or bad dimensions
    const badMagic = bin.slice();
    badMagic[0] = 0x00;
    assert.equal(decodePrebuiltAqiGrid(badMagic), null);
    const badVersion = bin.slice();
    badVersion[4] = 2;
    assert.equal(decodePrebuiltAqiGrid(badVersion), null);
    const badFlags = bin.slice();
    badFlags[6] = 1;
    assert.equal(decodePrebuiltAqiGrid(badFlags), null);
    assert.equal(decodePrebuiltAqiGrid(bin.subarray(0, 100)), null);
    assert.equal(decodePrebuiltAqiGrid(null), null);
});

test("D1 prebuilt remote grid fetches in 1 subrequest, populates L1/L2, defaults in Workers, and falls back on 404/stale", async () => {
    const origFetch = globalThis.fetch;
    const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const nowMs = Date.parse("2026-12-25T07:30:00+08:00");
    const now = () => nowMs;
    const gridValues = createSyntheticFineGrid();
    const freshBin = encodePrebuiltAqiGrid({ values: gridValues, generatedAt: nowMs - 5 * 60_000, source: "cnemc", stationCount: 1620 });
    const mockStations = buildMockWaqiStations(300);

    let prebuiltCalls = 0;
    let liveCalls = 0;
    globalThis.fetch = async url => {
        const href = String(url);
        if (href === DEFAULT_PREBUILT_GRID_URL || href === "https://example.invalid/china-aqi-grid.bin") {
            prebuiltCalls++;
            return new Response(freshBin.slice(), { status: 200, headers: { "Content-Type": "application/octet-stream" } });
        }
        liveCalls++;
        if (href.startsWith("https://air.cnemc.cn:18007/")) return new Response("503", { status: 503 });
        if (href.startsWith("https://api.waqi.info/")) return new Response(JSON.stringify({ status: "ok", data: mockStations }), { status: 200 });
        return new Response(JSON.stringify({ indexes: [{ code: "cn-mee", aqi: 58 }] }), { status: 200 });
    };

    try {
        // 1. Explicit AQI_PREBUILT_GRID_URL fetches in 1 subrequest with 0 live CNEMC/WAQI/QW calls
        const cache = createMockCache();
        const res = await handleAirQualityTileRequest(
            createMockHonoContext("https://w.example/api/v1/mapOverlay/airQuality?x=6745&y=3103&z=13&scale=2&country=CN&colorFormat=agr", {
                env: { AQI_PREBUILT_GRID_URL: "https://example.invalid/china-aqi-grid.bin", WAQI_TOKEN: "tok" },
            }),
            { cache, now },
        );
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("X-AQI-Grid-Source"), "prebuilt:cnemc");
        assert.equal(res.headers.get("X-AQI-Station-Count"), "1620");
        assert.equal(prebuiltCalls, 1);
        assert.equal(liveCalls, 0);

        // 2. Workers runtime defaults to DEFAULT_PREBUILT_GRID_URL automatically
        clearAqiGridCaches();
        clearAqiTileL1Cache();
        Object.defineProperty(globalThis, "navigator", { value: { userAgent: "Cloudflare-Workers" }, configurable: true });
        const workersRes = await handleAirQualityTileRequest(
            createMockHonoContext("https://w.example/api/v1/mapOverlay/airQuality?x=6745&y=3103&z=13&scale=2&country=CN&colorFormat=agr", {
                env: { WAQI_TOKEN: "tok" },
            }),
            { cache: createMockCache(), now },
        );
        assert.equal(workersRes.status, 200);
        assert.equal(workersRes.headers.get("X-AQI-Grid-Source"), "prebuilt:cnemc");
        assert.equal(prebuiltCalls, 2);
        assert.equal(liveCalls, 0);

        // 3. Stale (>3h) or 404 prebuilt grid falls back seamlessly to live WAQI+QWeather build
        clearAqiGridCaches();
        clearAqiTileL1Cache();
        const staleBin = encodePrebuiltAqiGrid({ values: gridValues, generatedAt: nowMs - 4 * 3600_000, source: "cnemc", stationCount: 1620 });
        globalThis.fetch = async url => {
            const href = String(url);
            if (href === DEFAULT_PREBUILT_GRID_URL) {
                prebuiltCalls++;
                return new Response(staleBin.slice(), { status: 200 });
            }
            liveCalls++;
            if (href.startsWith("https://air.cnemc.cn:18007/")) return new Response("503", { status: 503 });
            if (href.startsWith("https://api.waqi.info/")) return new Response(JSON.stringify({ status: "ok", data: mockStations }), { status: 200 });
            return new Response(JSON.stringify({ indexes: [{ code: "cn-mee", aqi: 58 }] }), { status: 200 });
        };
        const fallbackRes = await handleAirQualityTileRequest(
            createMockHonoContext("https://w.example/api/v1/mapOverlay/airQuality?x=6745&y=3103&z=13&scale=2&country=CN&colorFormat=agr", {
                env: { WAQI_TOKEN: "tok", QWEATHER_TOKEN: "qw", QWEATHER_HOST: "devapi.qweather.com" },
            }),
            { cache: createMockCache(), now },
        );
        assert.equal(fallbackRes.status, 200);
        assert.equal(fallbackRes.headers.get("X-AQI-Grid-Source"), "waqi+qw");
        assert.ok(liveCalls > 0, "stale prebuilt grid must fall back to live build");
    } finally {
        globalThis.fetch = origFetch;
        if (origNavDesc) Object.defineProperty(globalThis, "navigator", origNavDesc);
        else delete globalThis.navigator;
    }
});

test("D6 non-CN device region (country=US) renders Mainland China tiles and passes through foreign tiles", async () => {
    const origFetch = globalThis.fetch;
    const nowMs = Date.parse("2026-12-29T02:00:00Z");
    const now = () => nowMs;
    const freshBin = encodePrebuiltAqiGrid({ values: createSyntheticFineGrid(), generatedAt: nowMs - 60_000, source: "cnemc", stationCount: 1500 });
    let applePassthroughCalls = 0;

    globalThis.fetch = async url => {
        const href = String(url);
        if (href === "https://example.invalid/china-aqi-grid.bin") {
            return new Response(freshBin.slice(), { status: 200 });
        }
        if (href.startsWith("https://weather-map2.apple.com/")) {
            applePassthroughCalls++;
            return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { "Content-Type": "image/png" } });
        }
        return new Response("unexpected", { status: 500 });
    };

    try {
        const cache = createMockCache();
        const env = { AQI_PREBUILT_GRID_URL: "https://example.invalid/china-aqi-grid.bin" };
        // country=US viewing Beijing Mainland China tile -> rendered locally (not passthrough!)
        const usMainlandRes = await handleAirQualityTileRequest(
            createMockHonoContext("https://w.example/api/v1/mapOverlay/airQuality?x=6745&y=3103&z=13&scale=2&country=US&colorFormat=agr", { env }),
            { cache, now },
        );
        assert.equal(usMainlandRes.status, 200);
        assert.equal(usMainlandRes.headers.get("X-AQI-Tile-Cache"), "MISS");
        assert.equal(usMainlandRes.headers.get("X-AQI-Grid-Source"), "prebuilt:cnemc");
        assert.equal(applePassthroughCalls, 0);

        // country=CN viewing exact same Beijing tile shares L1 cache!
        const cnHit = await handleAirQualityTileRequest(
            createMockHonoContext("https://w.example/api/v1/mapOverlay/airQuality?x=6745&y=3103&z=13&scale=2&country=CN&colorFormat=agr", { env }),
            { cache, now },
        );
        assert.equal(cnHit.headers.get("X-AQI-Tile-Cache"), "HIT-L1");

        // country=US viewing San Francisco (non-Mainland) -> O(1) quick classify passthrough
        const usForeignRes = await handleAirQualityTileRequest(
            createMockHonoContext("https://w.example/api/v1/mapOverlay/airQuality?x=40&y=98&z=8&scale=2&country=US&colorFormat=agr", { env }),
            { cache, now },
        );
        assert.equal(usForeignRes.status, 200);
        assert.equal(usForeignRes.headers.get("X-AQI-Tile-Cache"), "PASSTHROUGH");
        assert.equal(applePassthroughCalls, 1);
    } finally {
        globalThis.fetch = origFetch;
    }
});

test("D4 SWR prewarm forces rebuild past soft TTL and handler SWR never nests waitUntil", async () => {
    const origFetch = globalThis.fetch;
    let nowMs = 1_798_500_000_000;
    const now = () => nowMs;
    const mockStations = buildMockWaqiStations(120);
    let waqiCalls = 0;

    globalThis.fetch = async url => {
        const href = String(url);
        if (href.includes("air.cnemc.cn")) return new Response("503", { status: 503 });
        if (href.includes("api.waqi.info")) {
            waqiCalls++;
            const data = mockStations.map(st => ({ ...st, station: { ...st.station, time: new Date(nowMs - 600_000).toISOString() } }));
            return new Response(JSON.stringify({ status: "ok", data }), { status: 200 });
        }
        return new Response(JSON.stringify({ indexes: [{ code: "cn-mee", aqi: 66 }] }), { status: 200 });
    };

    try {
        const cache = createMockCache();
        const env = { WAQI_TOKEN: "tok", QWEATHER_HOST: "devapi.qweather.com", QWEATHER_TOKEN: "qw" };
        // Seed initial grid at T0
        const firstStatus = await prewarmChinaAqiGridInBackground({ env, cache, now });
        assert.equal(firstStatus, "rebuilt");
        const callsAfterFirst = waqiCalls;
        assert.ok(callsAfterFirst > 0);

        // Advance into SWR window (35 min: between 30m soft TTL and 60m hard TTL)
        nowMs += 35 * 60_000;
        const swrStatus = await prewarmChinaAqiGridInBackground({ env, cache, now });
        assert.equal(swrStatus, "rebuilt");
        assert.ok(waqiCalls > callsAfterFirst, "SWR prewarm must actually rebuild past soft TTL instead of returning stale L1/L2");
        const l2Meta = await cache.match(new Request(GLOBAL_GRID_CACHE_KEY, { method: "GET" }));
        assert.equal(Number(l2Meta.headers.get("X-Cached-At")), nowMs, "L2 grid epoch must advance to rebuilt timestamp");

        // Trigger SWR inside handleAirQualityTileRequest -> exactly 1 waitUntil call, zero nested waitUntil
        nowMs += 35 * 60_000;
        const bg = [];
        let waitUntilCalls = 0;
        const ctx = createMockHonoContext("https://w.example/api/v1/mapOverlay/airQuality?x=6745&y=3103&z=13&scale=2&country=CN&colorFormat=agr", { env });
        ctx.executionCtx = {
            waitUntil(p) {
                waitUntilCalls++;
                bg.push(Promise.resolve(p));
            },
        };
        const res = await handleAirQualityTileRequest(ctx, { cache, now });
        assert.equal(res.status, 200);
        const callsBeforeAwaitBg = waitUntilCalls;
        await Promise.all(bg);
        assert.equal(waitUntilCalls, callsBeforeAwaitBg, "SWR background refresh must NOT schedule nested waitUntil calls");
    } finally {
        globalThis.fetch = origFetch;
    }
});

test("D8 border compositing sums complementary AA alphas to prevent 1px 50% seam and passthrough tags upstream errors", async () => {
    const gridValues = createSyntheticFineGrid();
    const size = 256;
    const mask = rasterizeMainlandLandMask(4, 13, 6, size);
    // Find a coastline AA pixel (0 < a < 255) and set complementary Apple alpha = 255 - a
    let edgeIdx = -1;
    for (let i = 0; i < mask.alpha.length; i++) {
        if (mask.alpha[i] > 20 && mask.alpha[i] < 235) {
            edgeIdx = i;
            break;
        }
    }
    assert.ok(edgeIdx >= 0, "border tile must have AA edge pixels");
    const applePixels = new Uint8Array(size * size * 2);
    applePixels[edgeIdx * 2] = 255 - mask.alpha[edgeIdx];
    applePixels[edgeIdx * 2 + 1] = 25;

    const rendered = await renderAqiTilePng({ z: 4, x: 13, y: 6, size, gridValues, landMask: mask, applePixels });
    const decoded = await decodeRuntimeGrayscale16Png(rendered.png, size);
    assert.equal(decoded[edgeIdx * 2], 255, "complementary AA border pixel must composite to full 255 opacity (zero 50% seam)");

    // Upstream fetch failure in passthroughAppleTile must tag error.__upstream = true for Hono 502 mapping
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => {
        throw new Error("apple map upstream unreachable");
    };
    try {
        await assert.rejects(
            () =>
                handleAirQualityTileRequest(
                    createMockHonoContext("https://w.example/api/v1/mapOverlay/airQuality?x=220&y=103&z=8&scale=2&country=JP&colorFormat=agr"),
                    { cache: createMockCache() },
                ),
            err => err?.__upstream === true,
        );
    } finally {
        globalThis.fetch = origFetch;
    }
});

test("V11 offlineMode & foreground CNEMC wait avoid 500ms CAMS drop, mid-mountain ridges carve clean channels, and borders stay >=0.004 deg dense", async () => {
    // 1. High-density WGS-84 border polygon check (~0.004 deg DP simplification, >= 6500 total vertices)
    const polys = getChinaMainlandHighResPolygons();
    const totalPts = polys.reduce((acc, [, ring]) => acc + ring.length / 2, 0);
    assert.ok(totalPts >= 6500, `high-density China Mainland border must have >= 6500 vertices, got ${totalPts}`);
    // Heilongjiang/Ussuri border & Lake Khanka north shore still cleanly inside Mainland China, Khanka south shore outside
    assert.equal(isInHighResMainlandChina(45.35, 132.45), true);
    assert.equal(isInHighResMainlandChina(44.85, 132.45), false);

    // 2. Medium-elevation mountain ridge (Changbai / Zhangguangcai range, prom > 150m) carves clean air through regional yellow haze
    //    while Harbin & Mudanjiang monitoring stations stay tightly locked.
    const neStations = [
        { lat: 45.80, lon: 126.53, aqi: 96 }, // Harbin plain
        { lat: 44.55, lon: 129.63, aqi: 92 }, // Mudanjiang basin
        { lat: 46.80, lon: 130.35, aqi: 88 }, // Jiamusi plain
        { lat: 43.88, lon: 125.32, aqi: 94 }, // Changchun plain
        { lat: 41.80, lon: 123.43, aqi: 90 }, // Shenyang plain
    ];
    const neGrid = interpolateStationsToFineGrid(neStations, { official: true });
    const harbinVal = sampleGlobalAqiBicubic(neGrid, 45.80, 126.53);
    assert.ok(Math.abs(harbinVal - 96) < 2.5, `Harbin station must stay locked near 96, got ${harbinVal.toFixed(1)}`);
    // Changbai main ridge (~42.0, 128.05, prom > 1000m) must carve significantly cleaner than surrounding 90+ haze
    const changbaiVal = sampleGlobalAqiBicubic(neGrid, 42.0, 128.05);
    assert.ok(changbaiVal < 62, `Changbai mountain ridge (${changbaiVal.toFixed(1)}) must carve clean green channel through 92 haze`);

    // 2b. Unmonitored high-altitude Tibetan Plateau (Changtang ~5000m at 33.5, 86.0) must stay clean (< 42)
    //     even when lowland eastern stations average > 130 AQI, and monotone-clamped Catmull-Rom must never overshoot steep cliffs!
    const pollutedEast = [
        { lat: 39.90, lon: 116.40, aqi: 150 },
        { lat: 34.75, lon: 113.62, aqi: 145 },
        { lat: 31.23, lon: 121.47, aqi: 130 },
        { lat: 43.83, lon: 87.62, aqi: 310 },
        { lat: 43.55, lon: 87.45, aqi: 25 },
    ];
    const eastGrid = interpolateStationsToFineGrid(pollutedEast, { official: true });
    const changtangVal = sampleGlobalAqiBicubic(eastGrid, 33.5, 86.0);
    assert.ok(changtangVal < 45, `High-altitude unmonitored Tibet (${changtangVal.toFixed(1)}) must NOT inherit polluted eastern globalMean`);
    let gridMaxAqi = 0;
    for (let i = 0; i < eastGrid.length; i++) if (eastGrid[i] > gridMaxAqi) gridMaxAqi = eastGrid[i];
    const urumqiTile = await renderAqiTilePng({ z: 5, x: 23, y: 11, size: 256, gridValues: eastGrid });
    assert.ok(urumqiTile.maxAqi <= gridMaxAqi + 2.5, `Monotone-clamped Catmull-Rom must NOT overshoot steep 310->25 cliff (tile max=${urumqiTile.maxAqi.toFixed(1)}, grid max=${gridMaxAqi.toFixed(1)})`);

    // 3. Slow CNEMC (~620ms > 500ms headstart) without WAQI/QW must NEVER drop into CAMS in either offlineMode or foreground mode
    const origFetch = globalThis.fetch;
    const nowMs = Date.parse("2026-12-29T06:00:00Z");
    const now = () => nowMs;
    const mockCnemc = [];
    for (let i = 0; i < 450; i++) {
        mockCnemc.push({
            StationCode: `V11_${i}`,
            Latitude: String((24 + ((i * 37) % 180) * 0.1).toFixed(4)),
            Longitude: String((104 + ((i * 71) % 150) * 0.1).toFixed(4)),
            AQI: "58",
            TimePoint: `/Date(${nowMs - 1800_000})/`,
        });
    }
    let camsCalls = 0;
    globalThis.fetch = async url => {
        const href = String(url);
        if (href.startsWith("https://air.cnemc.cn:18007/")) {
            await new Promise(resolve => setTimeout(resolve, 620));
            return new Response(JSON.stringify(mockCnemc), { status: 200 });
        }
        if (href.startsWith("https://air-quality-api.open-meteo.com/")) {
            camsCalls++;
            return new Response("should not fall back to CAMS when CNEMC succeeds", { status: 500 });
        }
        return new Response("unexpected", { status: 500 });
    };
    try {
        clearAqiGridCaches();
        const offlineGrid = await getGlobalChinaAqiGrid({ prebuiltGridUrl: "", cache: undefined, now, offlineMode: true, cnemcTimeoutMs: 5000 });
        assert.equal(offlineGrid.source, "cnemc");
        assert.equal(camsCalls, 0);

        clearAqiGridCaches();
        const fgGrid = await getGlobalChinaAqiGrid({ prebuiltGridUrl: "", cache: createMockCache(), now, offlineMode: false, cnemcTimeoutMs: 5000 });
        assert.equal(fgGrid.source, "cnemc", "foreground mode without WAQI must await in-flight CNEMC instead of dropping into CAMS at 500ms");
        assert.equal(camsCalls, 0);
    } finally {
        globalThis.fetch = origFetch;
    }
});

test("V13 0.05-deg WKAQ zero-copy encode/decode, z=3 1:1 direct-pixel Apple compositing, and offline SRTM DEM CAMS assimilation", async () => {
    const { ROWS, COLS, LAT_MIN, LON_MIN, STEP } = AQI_GRID_SPEC_0P05;
    const total = ROWS * COLS;
    const syn05 = new Float32Array(total);
    for (let r = 0; r < ROWS; r++) {
        const lat = LAT_MIN + r * STEP;
        const off = r * COLS;
        for (let c = 0; c < COLS; c++) {
            const lon = LON_MIN + c * STEP;
            syn05[off + c] = Math.min(500, Math.max(8, 48 + 30 * Math.sin((lon - 95) * 0.25) * Math.cos((lat - 32) * 0.28)));
        }
    }
    const generatedAt = 1_798_530_000_000;
    const bin05 = encodePrebuiltAqiGrid({ values: syn05, generatedAt, source: "cnemc+cams", stationCount: 1583 });
    assert.equal(bin05.byteLength, 32 + total * 2);

    const decoded05 = decodePrebuiltAqiGrid(bin05.buffer);
    assert.ok(decoded05, "0.05-deg WKAQ binary must decode cleanly");
    assert.equal(decoded05.values.buffer, bin05.buffer, "0.05-deg decode must be zero-copy");
    assert.equal(decoded05.rows, 751);
    assert.equal(decoded05.cols, 1281);
    assert.equal(decoded05.step, 0.05);
    assert.equal(decoded05.source, "prebuilt:cnemc+cams");
    assert.equal(isPrimaryQualitySource(decoded05.source), true);
    assert.ok(Math.abs(sampleGlobalAqiBicubic(decoded05.values, 39.9, 116.4) - sampleGlobalAqiBicubic(syn05, 39.9, 116.4)) < 0.2);

    // z=3 1:1 direct-pixel path with Apple overlay compositing (3/6/2) + seamless z=3 x=5|6 boundary
    const apple256 = new Uint8Array(256 * 256 * 2);
    for (let i = 0; i < 256 * 256; i++) {
        apple256[i * 2] = 255;
        apple256[i * 2 + 1] = 18;
    }
    const maskZ3 = rasterizeMainlandLandMask(3, 6, 2, 256);
    const tileZ3Comp = await renderAqiTilePng({ z: 3, x: 6, y: 2, size: 256, gridValues: decoded05.values, landMask: maskZ3, applePixels: apple256 });
    const decZ3 = await decodeRuntimeGrayscale16Png(tileZ3Comp.png, 256);
    assert.ok(decZ3 && decZ3.byteLength === 256 * 256 * 2);
    let keptOutside = 0;
    let keptInside = 0;
    for (let i = 0; i < 256 * 256; i++) {
        const ma = maskZ3.alpha[i];
        if (ma === 0) {
            assert.equal(decZ3[i * 2], 255);
            assert.equal(decZ3[i * 2 + 1], 18);
            keptOutside++;
        } else if (ma === 255) {
            assert.equal(decZ3[i * 2], AQI_TILE_LAND_ALPHA);
            keptInside++;
        }
    }
    assert.ok(keptOutside > 30000 && keptInside > 8000, "z=3 direct path must preserve Apple foreign pixels and render Mainland pixels");

    // Seamless z=4 adjacent boundary on 0.05-deg grid (257 valGrid)
    const tL = decodeGrayscale16Png((await renderAqiTilePng({ z: 4, x: 12, y: 6, size: 512, gridValues: decoded05.values })).png).raw;
    const tR = decodeGrayscale16Png((await renderAqiTilePng({ z: 4, x: 13, y: 6, size: 512, gridValues: decoded05.values })).png).raw;
    const rowBytes = 512 * 2 + 1;
    let maxSeam = 0;
    for (let py = 0; py < 512; py++) {
        const lo = py * rowBytes + 1 + 511 * 2;
        const ro = py * rowBytes + 1;
        if (tL[lo] === AQI_TILE_LAND_ALPHA && tR[ro] === AQI_TILE_LAND_ALPHA) {
            maxSeam = Math.max(maxSeam, Math.abs(tL[lo + 1] - tR[ro + 1]));
        }
    }
    assert.ok(maxSeam <= 2, `0.05-deg z=4 seam diff must stay <= 2 bytes, got ${maxSeam}`);

    // Verify offline 0.05-deg SRTM DEM asset decodes cleanly and CAMS assimilation caps unmonitored desert dust spikes
    const { loadChinaDem0p05, interpolateStationsTo0p05Grid } = await import("../scripts/lib/aqiGrid0p05Builder.mjs");
    const dem05 = await loadChinaDem0p05();
    assert.equal(dem05.rows, 751);
    assert.equal(dem05.cols, 1281);
    const lhasaIdx = Math.round((29.65 - LAT_MIN) / STEP) * COLS + Math.round((91.13 - LON_MIN) / STEP);
    assert.ok(dem05.elev[lhasaIdx] > 3500, `0.05-deg SRTM Lhasa must exceed 3500m, got ${dem05.elev[lhasaIdx]}`);

    const fakeCams = new Float32Array(38 * 65).fill(50);
    // Inject a wild Gobi border CAMS spike (320) far from real stations reporting ~95
    fakeCams[Math.round(42.5 - 17.5) * 65 + Math.round(108.5 - 72.5)] = 320;
    const stations = [
        { lat: 40.55, lon: 110.0, aqi: 95 },
        { lat: 40.82, lon: 111.6, aqi: 92 },
        { lat: 39.01, lon: 106.4, aqi: 98 },
        { lat: 39.90, lon: 116.4, aqi: 65 },
        { lat: 45.80, lon: 126.5, aqi: 35 },
        { lat: 46.04, lon: 124.81, aqi: 30 },
        { lat: 47.72, lon: 128.87, aqi: 52 },
        { lat: 46.64, lon: 126.98, aqi: 160 },
    ];
    const grid05 = await interpolateStationsTo0p05Grid(stations, { camsCoarse: fakeCams, official: true, dem: dem05 });
    const gobiBorder = sampleGlobalAqiBicubic(grid05, 42.5, 108.5);
    assert.ok(gobiBorder < 200, `Unmonitored Gobi CAMS spike must be capped against regional CNEMC (~95), got ${gobiBorder.toFixed(1)}`);
    const suihuaAtCity = sampleGlobalAqiBicubic(grid05, 46.64, 126.98);
    const suihuaFar = sampleGlobalAqiBicubic(grid05, 46.2, 126.4);
    assert.ok(suihuaAtCity > 135, `Suihua station core must remain accurate (> 135), got ${suihuaAtCity.toFixed(1)}`);
    assert.ok(suihuaFar < 70, `Isolated Suihua spike must taper tightly 55km away (< 70), got ${suihuaFar.toFixed(1)}`);
});

test("setGridL1 preserves generatedAt in gridMetaL1 instead of falling back to cachedAt", () => {
    const generatedAt = 1_798_500_000_000;
    const cachedAt = generatedAt + 10 * 60_000;
    setGridL1({ values: null, generatedAt, cachedAt, source: "prebuilt:cnemc", stationCount: 1580 });
    assert.equal(getGridMetaL1().generatedAt, generatedAt);
    assert.equal(getGridMetaL1().cachedAt, cachedAt);
    setGridL1({ values: null, cachedAt, source: "prebuilt:cnemc", stationCount: 1580 });
    assert.equal(getGridMetaL1().generatedAt, cachedAt);
});

test("prebuilt grid recheck uses If-None-Match and 304 preserves generatedAt while advancing cachedAt bucket", async () => {
    const origFetch = globalThis.fetch;
    const url = "https://example.invalid/china-aqi-grid.bin";
    const t0 = 1_798_500_000_000;
    const generatedAt = t0 - 40 * 60_000;
    const bin = encodePrebuiltAqiGrid({ values: createSyntheticFineGrid(), generatedAt, source: "cnemc", stationCount: 1600 });
    let nowMs = t0;
    const seenHeaders = [];
    globalThis.fetch = async (_url, init) => {
        seenHeaders.push({ ...(init?.headers || {}) });
        if (init?.headers?.["If-None-Match"] === '"v1"') return new Response(null, { status: 304 });
        return new Response(bin.slice(), { status: 200, headers: { ETag: '"v1"' } });
    };
    try {
        clearGridStoreCaches();
        const cache = createMockCache();
        const first = await fetchPrebuiltChinaAqiGrid({ url, cache, now: () => nowMs });
        assert.equal(seenHeaders[0]["If-None-Match"], undefined, "cold start must not send If-None-Match");
        assert.equal(first.generatedAt, generatedAt);
        assert.equal(first.cachedAt, t0 - 25 * 60_000);
        assert.equal(first.etag, '"v1"');
        assert.equal(getGridMetaL1().etag, '"v1"');
        assert.equal(getGridMetaL1().prebuiltUrl, url);

        nowMs = t0 + 5 * 60_000;
        const second = await fetchPrebuiltChinaAqiGrid({ url, cache, now: () => nowMs });
        assert.equal(seenHeaders[1]["If-None-Match"], '"v1"', "recheck must send stored ETag");
        assert.equal(second.generatedAt, generatedAt, "304 must preserve generatedAt");
        assert.equal(second.cachedAt, t0 - 20 * 60_000, "304 must advance cachedAt by 5min bucket");
        assert.equal(second.values, first.values, "304 must reuse existing grid without re-decoding");

        // Cold isolate: no L1, ETag recovered from L2 meta, grid read back from L2 on 304.
        clearGridStoreCaches();
        nowMs = t0 + 10 * 60_000;
        const third = await fetchPrebuiltChinaAqiGrid({ url, cache, now: () => nowMs });
        assert.equal(seenHeaders[2]["If-None-Match"], '"v1"');
        assert.equal(third.generatedAt, generatedAt);
        assert.equal(third.cachedAt, t0 - 15 * 60_000);

        // Cold start with empty L2: no If-None-Match.
        clearGridStoreCaches();
        const fourth = await fetchPrebuiltChinaAqiGrid({ url, cache: createMockCache(), now: () => nowMs });
        assert.equal(seenHeaders[3]["If-None-Match"], undefined);
        assert.equal(fourth.generatedAt, generatedAt);

        // Existing grid older than PREBUILT_MAX_AGE_MS: no If-None-Match.
        clearGridStoreCaches();
        setGridL1({ values: first.values, generatedAt: nowMs - 4 * 3600_000, cachedAt: nowMs, source: "prebuilt:cnemc", stationCount: 1600, etag: '"v1"', prebuiltUrl: url });
        const fifth = await fetchPrebuiltChinaAqiGrid({ url, cache: createMockCache(), now: () => nowMs });
        assert.equal(seenHeaders[4]["If-None-Match"], undefined, "expired grid must not send If-None-Match");
        assert.equal(fifth.generatedAt, generatedAt);
    } finally {
        globalThis.fetch = origFetch;
        clearGridStoreCaches();
    }
});
