import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

globalThis.$environment = { "surge-version": "test" };
globalThis.$persistentStore = { read: () => null, write: () => true };
globalThis.$argument = { LogLevel: "OFF", Storage: "database" };

const [{ default: AirQuality }, { default: SimplePrecisionMath }, { Console }] = await Promise.all([import("../src/class/AirQuality.mjs"), import("../src/class/SimplePrecisionMath.mjs"), import("@nsnanocat/util")]);
Console.logLevel = "OFF";

const ugm3 = "MICROGRAMS_PER_CUBIC_METER";
const waqiCN = amount =>
    AirQuality.Pollutants2AQI(
        {
            metadata: { providerName: "test" },
            pollutants: [{ pollutantType: "PM2_5", amount, units: ugm3 }],
        },
        {},
        { algorithm: "WAQI_InstantCast_CN" },
    );

test("P0-4 WAQI_InstantCast_CN PM2.5 爆表外推无跳变：500→500、501→501", () => {
    assert.equal(waqiCN(500).index, 500);
    assert.equal(waqiCN(501).index, 501);
    // 继续外推保持连续（斜率 99/149≈0.664/μg）：600→566、1000→832
    assert.equal(waqiCN(600).index, 566);
    assert.equal(waqiCN(1000).index, 832);
});

test("P0-4 AQI 区间内插值不回归（新 multiply/divide 精度语义）", () => {
    assert.equal(waqiCN(0).index, 0);
    assert.equal(waqiCN(25).index, 36);
    assert.equal(waqiCN(35).index, 50);
    assert.equal(waqiCN(36).index, 51);
    assert.equal(waqiCN(75).index, 100);
    assert.equal(waqiCN(115).index, 150);
    assert.equal(waqiCN(250).index, 300);
    assert.equal(waqiCN(350).index, 400);
});

test("P0-4 amount 非有限不崩溃，index 返回 -1", () => {
    for (const amount of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, null, undefined]) {
        const result = waqiCN(amount);
        assert.equal(result.pollutants[0].index, -1, String(amount));
        assert.equal(result.index, -1, String(amount));
    }
});

test("P0-4 amount 负数（含缺失哨兵）不评分为 0，标记不可用", () => {
    for (const amount of [-5, -1]) {
        const result = waqiCN(amount);
        assert.equal(result.pollutants[0].index, -1);
        assert.equal(result.index, -1);
        assert.equal(result.metadata.temporarilyUnavailable, true);
    }
});

test("P0-4 SimplePrecisionMath 科学计数法乘除不归零/不无穷", () => {
    assert.equal(SimplePrecisionMath.multiply(1e-7, 1000), 0.0001);
    assert.equal(SimplePrecisionMath.divide(1, 1e-7), 10000000);
    assert.equal(Number.isFinite(SimplePrecisionMath.divide(1, 1e-7)), true);
    assert.equal(SimplePrecisionMath.getDecimalLength(1e-7), 7);
    assert.equal(SimplePrecisionMath.getDecimalLength(1.5e-7), 8);
    assert.equal(SimplePrecisionMath.getDecimalLength(1e21), 0);
    assert.equal(SimplePrecisionMath.getDecimalLength(Number.NaN), 0);
    assert.equal(SimplePrecisionMath.getDecimalLength(12.345), 3);
    assert.equal(SimplePrecisionMath.multiply(0.1, 0.2), 0.02);
    assert.throws(() => SimplePrecisionMath.divide(1, 0), /除数不能为0/);
});

test("P0-4 add/subtract 经新 getDecimalLength 处理科学计数法不回归", () => {
    assert.equal(SimplePrecisionMath.add(1e-7, 0), 1e-7);
    assert.equal(SimplePrecisionMath.subtract(1e-7, 0), 1e-7);
    assert.equal(SimplePrecisionMath.add(0.1, 0.2), 0.3);
    assert.equal(SimplePrecisionMath.subtract(0.3, 0.1), 0.2);
});

test("P0-4 ConvertUnit 调用点（multiply/divide）不回归", () => {
    // ppm→ppb：multiply(amount, 1000)，极小值不再归零
    assert.equal(AirQuality.ConvertUnit(1e-7, "PARTS_PER_MILLION", "PARTS_PER_BILLION"), 0.0001);
    assert.equal(AirQuality.ConvertUnit(2.5, "MILLIGRAMS_PER_CUBIC_METER", ugm3), 2500);
    assert.equal(AirQuality.ConvertUnit(2500, ugm3, "MILLIGRAMS_PER_CUBIC_METER"), 2.5);
    // µg/m³→ppb：divide(amount, stpConversionFactor)
    assert.equal(AirQuality.ConvertUnit(100, ugm3, "PARTS_PER_BILLION", -1, 2), 50);
    assert.equal(Number.isFinite(AirQuality.ConvertUnit(1, ugm3, "PARTS_PER_BILLION", -1, 1e-7)), true);
});

test("P1-10 WeatherKit2 decodeMetadata 补 unknown11–unknown15、encode 数组空值保护（本地 stub 无 codec，源码级钉住）", async () => {
    const source = await readFile(new URL("../src/class/WeatherKit2.mjs", import.meta.url), "utf8");
    const decodeMetadata = source.slice(source.indexOf("function decodeMetadata"));
    for (const field of ["unknown11", "unknown12", "unknown13", "unknown14", "unknown15"]) {
        assert.match(decodeMetadata, new RegExp(`${field}: data\\.${field}\\?\\.\\(\\)`), field);
    }
    // encode 段（decodeAirQuality 之前）所有 .map 直接调用均须有 ?? [] 保护；
    // 唯一例外是 data.condition 的链式 .filter().map()，其源头已保护。
    const encodeSection = source.slice(0, source.indexOf("function decodeAirQuality"));
    const unguarded = encodeSection.split("\n").filter(line => /\.map\(/.test(line) && !line.includes("?? []") && !line.trimStart().startsWith(".map("));
    assert.deepEqual(unguarded, []);
    assert.match(encodeSection, /\(data\.condition \?\? \[\]\)\s*\n\s*\.filter\(/);
});
