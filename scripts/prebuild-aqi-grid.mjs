#!/usr/bin/env node
/**
 * 离线预构建中国大陆 0.05°（751×1281）超清 AQI 网格（WKAQ v1 紧凑二进制格式，1,924,094 B），
 * 供 GitHub Actions 定时发布到 orphan 分支 `aqi-grid-data`，让 Cloudflare Workers Free Plan
 * 仅用 1 次子请求与 < 0.3 ms CPU 零拷贝加载全局网格，彻底避免在 Worker 内跑 DEM/IDW 插值。
 *
 * 用法：
 *   node scripts/prebuild-aqi-grid.mjs [--out dist/china-aqi-grid.bin] [--meta dist/meta.json] [--dry-run] [--synthetic]
 *
 * 环境变量（全部可选，绝不打印）：
 *   WAQI_TOKEN
 *   QWEATHER_API_KEY / QWEATHER_TOKEN
 *   QWEATHER_API_HOST / QWEATHER_HOST
 */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AQI_GRID_SPEC_0P05, decodePrebuiltAqiGrid, encodePrebuiltAqiGrid } from "../src/function/aqiTileGridStore.mjs";
import { buildOffline0p05ChinaAqiGrid } from "./lib/aqiGrid0p05Builder.mjs";

function parseArgs(argv) {
    const opts = {
        out: "dist/china-aqi-grid.bin",
        meta: "dist/meta.json",
        dryRun: false,
        synthetic: false,
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === "--out" && argv[i + 1]) opts.out = argv[++i];
        else if (arg === "--meta" && argv[i + 1]) opts.meta = argv[++i];
        else if (arg === "--dry-run") opts.dryRun = true;
        else if (arg === "--synthetic") opts.synthetic = true;
    }
    return opts;
}

function buildSyntheticGrid(nowMs) {
    const { ROWS, COLS, LAT_MIN, LON_MIN, STEP } = AQI_GRID_SPEC_0P05;
    const values = new Float32Array(ROWS * COLS);
    for (let r = 0; r < ROWS; r++) {
        const lat = LAT_MIN + r * STEP;
        for (let c = 0; c < COLS; c++) {
            const lon = LON_MIN + c * STEP;
            const v = 42 + 25 * Math.sin((lon - 95) * 0.22) * Math.cos((lat - 32) * 0.25);
            values[r * COLS + c] = Math.min(500, Math.max(5, v));
        }
    }
    return {
        values,
        rows: ROWS,
        cols: COLS,
        step: STEP,
        cachedAt: nowMs,
        source: "cnemc+cams",
        stationCount: 1500,
        camsFilled: 1100,
    };
}

export async function runPrebuild(argv = process.argv.slice(2), env = process.env) {
    const opts = parseArgs(argv);
    const startedAt = Date.now();

    const waqiToken = (env.WAQI_TOKEN || "").trim() || undefined;
    const qweatherToken = (env.QWEATHER_API_KEY || env.QWEATHER_TOKEN || "").trim() || undefined;
    const qweatherHost = (env.QWEATHER_API_HOST || env.QWEATHER_HOST || "").trim() || undefined;

    const grid = opts.synthetic
        ? buildSyntheticGrid(startedAt)
        : await buildOffline0p05ChinaAqiGrid({
              waqiToken,
              qweatherHost,
              qweatherToken,
          });

    const expectedCells = AQI_GRID_SPEC_0P05.ROWS * AQI_GRID_SPEC_0P05.COLS;
    if (!grid?.values || grid.values.length !== expectedCells) {
        throw new Error("Failed to build 0.05-deg China AQI grid from all upstream sources (CNEMC/WAQI/QWeather/CAMS)");
    }

    const generatedAt = Number.isFinite(grid.cachedAt) && grid.cachedAt > 0 ? grid.cachedAt : Date.now();
    const binary = encodePrebuiltAqiGrid({
        values: grid.values,
        generatedAt,
        source: grid.source,
        stationCount: grid.stationCount,
    });

    const verified = decodePrebuiltAqiGrid(binary);
    if (!verified || verified.values.length !== expectedCells) {
        throw new Error("Encoded 0.05-deg prebuilt AQI grid failed round-trip verification");
    }

    let minAqi = 500;
    let maxAqi = 0;
    let sumAqi = 0;
    for (let i = 0; i < verified.values.length; i++) {
        const aqi = verified.values[i] * 0.1;
        if (aqi < minAqi) minAqi = aqi;
        if (aqi > maxAqi) maxAqi = aqi;
        sumAqi += aqi;
    }
    const meanAqi = Number((sumAqi / verified.values.length).toFixed(2));
    const sha256 = createHash("sha256").update(binary).digest("hex");
    const meta = {
        version: 1,
        format: "WKAQ",
        generatedAt,
        generatedAtIso: new Date(generatedAt).toISOString(),
        source: verified.rawSource,
        stationCount: verified.stationCount,
        camsFilled: Number(grid.camsFilled) || 0,
        camsTotal: Number(grid.camsTotal) || 0,
        rows: AQI_GRID_SPEC_0P05.ROWS,
        cols: AQI_GRID_SPEC_0P05.COLS,
        step: AQI_GRID_SPEC_0P05.STEP,
        bounds: {
            latMin: AQI_GRID_SPEC_0P05.LAT_MIN,
            latMax: AQI_GRID_SPEC_0P05.LAT_MAX,
            lonMin: AQI_GRID_SPEC_0P05.LON_MIN,
            lonMax: AQI_GRID_SPEC_0P05.LON_MAX,
        },
        byteLength: binary.byteLength,
        minAqi: Number(minAqi.toFixed(1)),
        maxAqi: Number(maxAqi.toFixed(1)),
        meanAqi,
        sha256,
        buildMs: Date.now() - startedAt,
        hasWaqiToken: Boolean(waqiToken),
        hasQWeatherToken: Boolean(qweatherToken),
    };

    if (!opts.dryRun) {
        const outPath = resolve(opts.out);
        const metaPath = resolve(opts.meta);
        await mkdir(dirname(outPath), { recursive: true });
        await mkdir(dirname(metaPath), { recursive: true });
        await writeFile(outPath, binary);
        await writeFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
    }

    return { binary, meta, dryRun: opts.dryRun };
}

const isCliEntry = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCliEntry) {
    runPrebuild()
        .then(({ meta, dryRun }) => {
            console.log(JSON.stringify({ ok: true, dryRun, ...meta }));
        })
        .catch(error => {
            console.error(`prebuild-aqi-grid failed: ${error?.message ?? error}`);
            process.exitCode = 1;
        });
}
