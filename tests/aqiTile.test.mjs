import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { beforeEach, test } from "node:test";
import { inflateSync } from "node:zlib";
import { getChinaMainlandHighResPolygons, isInHighResMainlandChina } from "../src/function/chinaMainlandHighRes.mjs";
import { isInMainlandChina, isInMainlandChinaLand } from "../src/function/mainlandChinaFence.mjs";
import {
    AQI_GRID_SPEC,
    clearAqiGridCaches,
    computeCnAqiFromPollutants,
    getActiveChinaGridCells,
    getGlobalChinaAqiGrid,
    QWEATHER_CALIBRATION_STATIONS,
    sampleGlobalAqiBicubic,
} from "../src/function/aqiTileGrid.mjs";
import { aqiToAgrValueByte, crc32, rasterizeMainlandLandMask, renderAqiTilePng, tileBounds } from "../src/function/aqiTilePng.mjs";
import { clearAqiTileL1Cache, handleAirQualityTileRequest, parseAirQualityTileParams } from "../src/function/aqiTileHandler.mjs";
import { registerAqiSnapshotProvider } from "../src/function/runtimeGuards.mjs";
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

function createSyntheticGlobalGrid() {
    const { LAT_MIN, LON_MIN, STEP, ROWS, COLS } = AQI_GRID_SPEC;
    const values = new Float32Array(ROWS * COLS);
    for (let r = 0; r < ROWS; r++) {
        const lat = LAT_MIN + r * STEP;
        for (let c = 0; c < COLS; c++) {
            const lon = LON_MIN + c * STEP;
            // Smooth realistic spatial gradient across China
            const v = 45 + 35 * Math.sin((lon - 95) * 0.14) * Math.cos((lat - 32) * 0.16) + Math.max(0, 60 - Math.hypot(lat - 30.5, lon - 104.5) * 8);
            values[r * COLS + c] = Math.min(500, Math.max(5, v));
        }
    }
    return values;
}

beforeEach(() => {
    clearAqiGridCaches();
    clearAqiTileL1Cache();
    registerAqiSnapshotProvider(null);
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
    // Existing routing fence isInMainlandChina must remain untouched
    assert.equal(isInMainlandChina(15.0, 114.0), true);
    assert.equal(isInMainlandChinaLand(15.0, 114.0), false);
});

test("aqiToAgrValueByte and computeCnAqiFromPollutants follow China HJ 633-2012", () => {
    assert.equal(aqiToAgrValueByte(-10), 0);
    assert.equal(aqiToAgrValueByte(0), 0);
    assert.equal(aqiToAgrValueByte(50), 26);
    assert.equal(aqiToAgrValueByte(250), 128);
    assert.equal(aqiToAgrValueByte(500), 255);
    assert.equal(aqiToAgrValueByte(650), 255);
    assert.equal(aqiToAgrValueByte(Number.NaN), 0);

    assert.equal(Math.round(computeCnAqiFromPollutants({ pm2_5: 35, pm10: 20 })), 50);
    assert.equal(Math.round(computeCnAqiFromPollutants({ pm2_5: 75, pm10: 50 })), 100);
    assert.equal(Math.round(computeCnAqiFromPollutants({ pm2_5: 150, pm10: 50 })), 200);
    assert.equal(Math.round(computeCnAqiFromPollutants({ pm2_5: 10, pm10: 250 })), 150);
    assert.equal(Math.round(computeCnAqiFromPollutants({ pm2_5: 10, ozone: 200 })), 100);
});

test("rasterizeMainlandLandMask uses fast inland full mode, crisp 1px AA coastline, and empty passthrough", () => {
    // Pure inland Beijing tile at z=13 -> fast path mode="full"
    const inland = rasterizeMainlandLandMask(13, 6745, 3103, 512);
    assert.equal(inland.mode, "full");
    assert.equal(inland.inside, 512 * 512);

    // Coastline/border tile z=4 x=12 y=6 -> crisp ~1px AA (average feathered run <= 2px, NOT blurry 20px)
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

    // Ocean/Siberia/Taiwan/South China Sea -> empty
    assert.equal(rasterizeMainlandLandMask(4, 13, 4, 512).mode, "empty");
    assert.equal(rasterizeMainlandLandMask(6, 52, 29, 512).mode, "empty");
    const twBounds = tileBounds(8, 214, 109);
    assert.ok(twBounds.west > 120.5 && twBounds.east < 122.5);
    assert.equal(rasterizeMainlandLandMask(8, 214, 109, 512).mode, "empty");
});

test("renderAqiTilePng guarantees valid 16-bit PNG and mathematically seamless adjacent tiles at z=4 and z=13", async () => {
    const gridValues = createSyntheticGlobalGrid();
    const rowBytes = 512 * 2 + 1;

    // 1. z=4 adjacent tiles (x=12 and x=13, y=6)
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
        if (decL4.raw[lOff] === 255 && decR4.raw[rOff] === 255) {
            comparedZ4++;
            maxValDiffZ4 = Math.max(maxValDiffZ4, Math.abs(decL4.raw[lOff + 1] - decR4.raw[rOff + 1]));
        }
    }
    assert.ok(comparedZ4 > 250);
    assert.ok(maxValDiffZ4 <= 2, `z=4 seam diff must be <= 2 bytes (including Bayer dither), got ${maxValDiffZ4}`);

    // 2. z=13 adjacent inland tiles (Beijing) -> ZERO checkerboard jump
    const leftZ13 = decodeGrayscale16Png((await renderAqiTilePng({ z: 13, x: 6744, y: 3103, size: 512, gridValues })).png).raw;
    const rightZ13 = decodeGrayscale16Png((await renderAqiTilePng({ z: 13, x: 6745, y: 3103, size: 512, gridValues })).png).raw;
    let maxValDiffZ13 = 0;
    for (let py = 0; py < 512; py++) {
        const lOff = py * rowBytes + 1 + 511 * 2;
        const rOff = py * rowBytes + 1 + 0 * 2;
        assert.equal(leftZ13[lOff], 255);
        assert.equal(rightZ13[rOff], 255);
        maxValDiffZ13 = Math.max(maxValDiffZ13, Math.abs(leftZ13[lOff + 1] - rightZ13[rOff + 1]));
    }
    assert.ok(maxValDiffZ13 <= 1, `z=13 seam diff must be <= 1 byte (Bayer dither), got ${maxValDiffZ13}`);

    // 3. scale=1 -> 256x256
    const res256 = await renderAqiTilePng({ z: 7, x: 105, y: 48, size: 256, gridValues });
    const dec256 = decodeGrayscale16Png(res256.png);
    assert.equal(dec256.ihdr.width, 256);
    assert.equal(dec256.ihdr.height, 256);
});

test("getGlobalChinaAqiGrid assimilates CAMS + QWeather, caches L1/L2, and degrades seamlessly on single-source outage", async () => {
    const origFetch = globalThis.fetch;
    const cache = createMockCache();
    let nowMs = 1_700_000_000_000;
    const now = () => nowMs;
    let omCalls = 0;
    let qwCalls = 0;

    globalThis.fetch = async url => {
        const href = String(url);
        if (href.startsWith("https://air-quality-api.open-meteo.com/")) {
            omCalls++;
            const u = new URL(href);
            const count = u.searchParams.get("latitude").split(",").length;
            // Base CAMS PM2.5 = 35 -> CN-AQI = 50 everywhere
            const payload = Array.from({ length: count }, () => ({ current: { pm2_5: 35, pm10: 40 } }));
            return new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        qwCalls++;
        // QWeather Beijing returns 130, others return 50
        const isBeijing = href.includes("/39.90/116.40");
        return new Response(JSON.stringify({ indexes: [{ code: "cn-mee", aqi: isBeijing ? 130 : 50 }] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
        });
    };

    try {
        const activeCount = getActiveChinaGridCells().length;
        assert.ok(activeCount > 450 && activeCount < 700);

        // 1. Cold build fetches CAMS batches + 16 QWeather calibration stations and assimilates Beijing toward 130
        const grid1 = await getGlobalChinaAqiGrid({ qweatherHost: "devapi.qweather.com", qweatherToken: "tok1", cache, now });
        assert.equal(grid1.source, "cams+qw");
        assert.equal(omCalls, Math.ceil(activeCount / 180));
        assert.equal(qwCalls, QWEATHER_CALIBRATION_STATIONS.length);
        const bjAqi = sampleGlobalAqiBicubic(grid1.values, 39.9, 116.4);
        const shAqi = sampleGlobalAqiBicubic(grid1.values, 31.23, 121.47);
        assert.ok(bjAqi > 95 && bjAqi <= 130, `Beijing must assimilate toward QWeather 130, got ${bjAqi.toFixed(1)}`);
        assert.ok(Math.abs(shAqi - 50) < 3, `Shanghai must stay near 50, got ${shAqi.toFixed(1)}`);

        // 2. L1 hit makes 0 upstream calls
        const grid2 = await getGlobalChinaAqiGrid({ qweatherHost: "devapi.qweather.com", qweatherToken: "tok1", cache, now });
        assert.equal(grid2, grid1);
        assert.equal(omCalls, Math.ceil(activeCount / 180));
        assert.equal(qwCalls, QWEATHER_CALIBRATION_STATIONS.length);

        // 3. Clear L1 -> L2 Edge Cache hit makes 0 upstream calls
        clearAqiGridCaches();
        const grid3 = await getGlobalChinaAqiGrid({ qweatherHost: "devapi.qweather.com", qweatherToken: "tok1", cache, now });
        assert.equal(grid3.source, "cams+qw");
        assert.equal(omCalls, Math.ceil(activeCount / 180));
        assert.equal(qwCalls, QWEATHER_CALIBRATION_STATIONS.length);

        // 4. Open-Meteo down -> seamless pure-QWeather fallback global grid
        clearAqiGridCaches();
        const emptyCache1 = createMockCache();
        globalThis.fetch = async url => {
            const href = String(url);
            if (href.startsWith("https://air-quality-api.open-meteo.com/")) {
                return new Response("Unavailable", { status: 503 });
            }
            return new Response(JSON.stringify({ indexes: [{ code: "cn-mee", aqi: 68 }] }), { status: 200 });
        };
        const qwOnly = await getGlobalChinaAqiGrid({ qweatherHost: "devapi.qweather.com", qweatherToken: "tok2", cache: emptyCache1, now });
        assert.equal(qwOnly.source, "qw");
        assert.ok(Math.abs(sampleGlobalAqiBicubic(qwOnly.values, 39.9, 116.4) - 68) < 1);

        // 5. QWeather 429 circuit breaker -> seamless pure-CAMS fallback global grid
        clearAqiGridCaches();
        const emptyCache2 = createMockCache();
        let qw429Calls = 0;
        globalThis.fetch = async url => {
            const href = String(url);
            if (href.startsWith("https://air-quality-api.open-meteo.com/")) {
                const count = new URL(href).searchParams.get("latitude").split(",").length;
                return new Response(JSON.stringify(Array.from({ length: count }, () => ({ current: { pm2_5: 55 } }))), { status: 200 });
            }
            qw429Calls++;
            return new Response("Rate Limited", { status: 429 });
        };
        const camsOnly = await getGlobalChinaAqiGrid({ qweatherHost: "devapi.qweather.com", qweatherToken: "tok3", cache: emptyCache2, now });
        assert.equal(camsOnly.source, "cams");
        assert.ok(qw429Calls <= 6, "429 breaker must stop remaining QWeather station fetches quickly");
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

test("handleAirQualityTileRequest handles V2 CN render, L1/L2/304/HEAD, passthrough, and fallback cleanly", async () => {
    const origFetch = globalThis.fetch;
    const cache = createMockCache();
    let nowMs = 1_700_000_000_000;
    const now = () => nowMs;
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
        if (href.startsWith("https://air-quality-api.open-meteo.com/")) {
            const count = new URL(href).searchParams.get("latitude").split(",").length;
            return new Response(JSON.stringify(Array.from({ length: count }, () => ({ current: { pm2_5: 55 } }))), { status: 200 });
        }
        return new Response(JSON.stringify({ indexes: [{ code: "cn-mee", aqi: 75 }] }), { status: 200 });
    };

    try {
        assert.equal(parseAirQualityTileParams(new URL("https://w.example/api/v1/mapOverlay/airQuality?x=100&y=0&z=4")), null);
        assert.equal((await handleAirQualityTileRequest(createMockHonoContext("https://w.example/api/v1/mapOverlay/airQuality?z=99&x=0&y=0"), { cache, now })).status, 400);

        // Non-CN passthrough strips X-Proxy-Auth and cf-* headers
        const jpRes = await handleAirQualityTileRequest(
            createMockHonoContext("https://w.example/api/v1/mapOverlay/airQuality?x=220&y=103&z=8&scale=2&country=JP&colorFormat=agr", {
                headers: { "User-Agent": "Weather/1.0", "X-Proxy-Auth": "top-secret", "cf-connecting-ip": "1.2.3.4" },
                env: { QWEATHER_TOKEN: "qw-tok", QWEATHER_HOST: "devapi.qweather.com" },
            }),
            { cache, now },
        );
        assert.equal(jpRes.status, 200);
        assert.equal(jpRes.headers.get("X-AQI-Tile-Cache"), "PASSTHROUGH");
        assert.equal(appleCalls.at(-1).headers["X-Proxy-Auth"], undefined);
        assert.equal(appleCalls.at(-1).headers["cf-connecting-ip"], undefined);
        assert.equal(upstreamCalls, 0);

        // Ocean tile -> passthrough Apple 204
        const oceanRes = await handleAirQualityTileRequest(
            createMockHonoContext("https://w.example/api/v1/mapOverlay/airQuality?x=13&y=4&z=4&scale=2&country=CN&colorFormat=agr", {
                headers: { "User-Agent": "Weather/1.0" },
                env: { QWEATHER_TOKEN: "qw-tok", QWEATHER_HOST: "devapi.qweather.com" },
            }),
            { cache, now },
        );
        assert.equal(oceanRes.status, 204);
        assert.equal(oceanRes.headers.get("X-AQI-Tile-Cache"), "PASSTHROUGH");

        // CN z=13 tile (Beijing) -> MISS -> valid 512x512 16-bit PNG, raw (no gzip)
        const cnUrl = "https://w.example/api/v1/mapOverlay/airQuality?x=6745&y=3103&z=13&scale=2&country=CN&colorFormat=agr";
        const cnEnv = { QWEATHER_TOKEN: "qw-tok", QWEATHER_HOST: "devapi.qweather.com" };
        const bg = [];
        const missRes = await handleAirQualityTileRequest(createMockHonoContext(cnUrl, { env: cnEnv, waitUntilPromises: bg }), { cache, now });
        await Promise.all(bg);
        assert.equal(missRes.status, 200);
        assert.equal(missRes.headers.get("Content-Type"), "image/png");
        assert.equal(missRes.headers.get("Content-Encoding"), null);
        assert.equal(missRes.headers.get("X-AQI-Tile-Cache"), "MISS");
        assert.equal(missRes.headers.get("X-AQI-Grid-Source"), "cams+qw");
        const etag = missRes.headers.get("ETag");
        assert.ok(etag?.startsWith('"wk-aqi2-13-6745-3103-'));
        const pngBytes = new Uint8Array(await missRes.arrayBuffer());
        assert.equal(decodeGrayscale16Png(pngBytes).ihdr.width, 512);
        const callsAfterFirst = upstreamCalls;

        // Adjacent tile z=13 x=6744 -> reuses global grid L1 with ZERO extra upstream calls!
        const adjRes = await handleAirQualityTileRequest(
            createMockHonoContext("https://w.example/api/v1/mapOverlay/airQuality?x=6744&y=3103&z=13&scale=2&country=CN&colorFormat=agr", { env: cnEnv }),
            { cache, now },
        );
        assert.equal(adjRes.status, 200);
        assert.equal(upstreamCalls, callsAfterFirst, "adjacent tile must reuse cached global grid with 0 upstream calls");

        // Repeat -> HIT-L1
        const hitL1 = await handleAirQualityTileRequest(createMockHonoContext(cnUrl, { env: cnEnv }), { cache, now });
        assert.equal(hitL1.headers.get("X-AQI-Tile-Cache"), "HIT-L1");

        // If-None-Match -> 304
        const res304 = await handleAirQualityTileRequest(createMockHonoContext(cnUrl, { env: cnEnv, headers: { "If-None-Match": etag } }), { cache, now });
        assert.equal(res304.status, 304);

        // HEAD -> 200 with empty body
        const headRes = await handleAirQualityTileRequest(createMockHonoContext(cnUrl, { method: "HEAD", env: cnEnv }), { cache, now });
        assert.equal(headRes.status, 200);
        assert.equal(Number(headRes.headers.get("Content-Length")), pngBytes.byteLength);
        assert.equal((await headRes.arrayBuffer()).byteLength, 0);

        // Clear tile L1 -> HIT-L2
        clearAqiTileL1Cache();
        const hitL2 = await handleAirQualityTileRequest(createMockHonoContext(cnUrl, { env: cnEnv }), { cache, now });
        assert.equal(hitL2.headers.get("X-AQI-Tile-Cache"), "HIT-L2");

        // Total outage (both Open-Meteo & QWeather fail) -> graceful Apple passthrough (never 500)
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

test("wrangler.jsonc preserves head_sampling_rate = 1 across observability, logs, and traces", async () => {
    const config = JSON.parse(await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
    assert.equal(config.observability?.head_sampling_rate, 1);
    assert.equal(config.observability?.logs?.head_sampling_rate, 1);
    assert.equal(config.observability?.traces?.head_sampling_rate, 1);
});
