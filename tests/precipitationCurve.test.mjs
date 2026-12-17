import assert from "node:assert/strict";
import test from "node:test";
import ForecastNextHour from "../src/class/ForecastNextHour.mjs";

const C = ForecastNextHour.ConvertPrecipitationIntensity;

// 雨强曲线锚点（a=0.14430079、b=0.83622721，按彩云 v2.6 官方分档校准：
// 3.44 mm/h = 1.0、11.33 mm/h = 2.0、51.30 mm/h ≈ 2.938）。
test("RAIN curve matches ColorfulClouds v2.6 tier anchors", () => {
    const anchors = [
        [0.07, 0],
        [0.08, 0.052],
        [0.66, 0.291],
        [3.44, 1],
        [8.768, 1.764],
        [11.33, 2],
        [15, 2.252],
        [51.3, 2.938],
    ];
    for (const [intensity, perceived] of anchors) {
        assert.equal(C(intensity, "mmph", "RAIN"), perceived, `${intensity} -> ${C(intensity, "mmph", "RAIN")} vs ${perceived}`);
    }
    // 省略相态与显式 RAIN 一致（向后兼容）。
    assert.equal(C(1.0, "mmph"), C(1.0, "mmph", "RAIN"));
});

test("phase multipliers and zero thresholds", () => {
    // 全相态统一归零下限 0.08 mm/h，严格小于返回 0。
    assert.equal(C(0.07, "mmph", "RAIN"), 0);
    assert.equal(C(0.07, "mmph", "SNOW"), 0);
    assert.equal(C(0.079, "mmph", "SLEET"), 0);
    assert.equal(C(0.079, "mmph", "HAIL"), 0);
    // SNOW k=3.35 锚点。
    assert.equal(C(0.08, "mmph", "SNOW"), 0.141);
    assert.equal(C(1, "mmph", "SNOW"), 0.982);
    assert.equal(C(3.4, "mmph", "SNOW"), 2.005);
    assert.ok(C(0.08, "mmph", "SLEET") > 0);
    assert.ok(C(0.08, "mmph", "HAIL") > 0);
    // 同强度单调序 SNOW > SLEET > HAIL > RAIN。
    assert.ok(C(1, "mmph", "SNOW") > C(1, "mmph", "SLEET"));
    assert.ok(C(1, "mmph", "SLEET") > C(1, "mmph", "HAIL"));
    assert.ok(C(1, "mmph", "HAIL") > C(1, "mmph", "RAIN"));
});

test("NormalizePrecipitationType maps skycon, conditionCode and Chinese text", () => {
    assert.equal(ForecastNextHour.NormalizePrecipitationType("LIGHT_SNOW"), "SNOW");
    assert.equal(ForecastNextHour.NormalizePrecipitationType("HEAVY_SNOW"), "SNOW");
    assert.equal(ForecastNextHour.NormalizePrecipitationType("MODERATE_RAIN"), "RAIN");
    assert.equal(ForecastNextHour.NormalizePrecipitationType("THUNDERSTORMS"), "RAIN");
    assert.equal(ForecastNextHour.NormalizePrecipitationType("FREEZING_DRIZZLE"), "SLEET");
    assert.equal(ForecastNextHour.NormalizePrecipitationType("雨夹雪"), "SLEET");
    assert.equal(ForecastNextHour.NormalizePrecipitationType("冻雨"), "SLEET");
    assert.equal(ForecastNextHour.NormalizePrecipitationType("冰雹"), "HAIL");
    assert.equal(ForecastNextHour.NormalizePrecipitationType("snow"), "SNOW");
    assert.equal(ForecastNextHour.NormalizePrecipitationType(undefined), "RAIN");
    assert.equal(ForecastNextHour.NormalizePrecipitationType("CLEAR_DAY"), "RAIN");
});

test("Minute uses per-minute precipitationType for curve and condition", () => {
    const minutes = [
        { precipitationIntensity: 0.5, precipitationChance: 100, startTime: 0, precipitationType: "snow" },
        { precipitationIntensity: 0.5, precipitationChance: 100, startTime: 60, precipitationType: "rain" },
        { precipitationIntensity: 0.04, precipitationChance: 100, startTime: 120, precipitationType: "snow" },
    ];
    const result = ForecastNextHour.Minute(minutes, "", "mmph", {});
    // 0.5 mm/h 雪 perceived=0.598 -> FLURRIES；同强度雨 0.233 -> DRIZZLE。
    assert.equal(result[0].condition, "FLURRIES");
    assert.equal(result[0].summaryCondition, "SNOW");
    assert.equal(result[1].condition, "DRIZZLE");
    // 0.04 mm/h 雪低于统一 0.08 下限，归零不可见。
    assert.equal(result[2].perceivedPrecipitationIntensity, 0);
    // precipitationType 为内部字段，不得泄漏到输出。
    assert.ok(result.every(minute => !("precipitationType" in minute)));
});

test("caiyun_mmph uses one shared scale for all phases", () => {
    // 彩云降水强度雨雪共用同一标尺：雪/雨夹雪/冰雹不再套液态水当量倍率，
    // 与同强度 RAIN 曲线逐点一致。
    for (const intensity of [0.08, 1.5705, 3.4412, 10.5565, 23.7107]) {
        assert.equal(C(intensity, "caiyun_mmph", "SNOW"), C(intensity, "mmph", "RAIN"));
    }
    assert.equal(C(1.0, "caiyun_mmph", "SLEET"), C(1.0, "mmph", "RAIN"));
    assert.equal(C(1.0, "caiyun_mmph", "HAIL"), C(1.0, "mmph", "RAIN"));
    // 小雪上界 3.4412 恰落彩云分档线 perceived=1.0。
    const lightSnowUpper = C(3.4412, "caiyun_mmph", "SNOW");
    assert.equal(lightSnowUpper, 1);
    // 归零下限不变；0.08 原始值 0.052 不做 0.1 下限钳制。
    assert.equal(C(0.079, "caiyun_mmph", "SNOW"), 0);
    assert.equal(C(0.08, "caiyun_mmph", "SNOW"), 0.052);
    // 默认 mmph 液态水当量路径乘数不变。
    assert.equal(C(1.0031, "mmph", "SNOW"), 0.984);
});
