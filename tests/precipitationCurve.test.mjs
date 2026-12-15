import assert from "node:assert/strict";
import test from "node:test";
import ForecastNextHour from "../src/class/ForecastNextHour.mjs";

const C = ForecastNextHour.ConvertPrecipitationIntensity;

// 雨强曲线锚点（a=0.42809063、b=0.51650744，
// maxerr 0.000487；以下抽样点三位小数取整后与原厂逐点一致）。
test("RAIN curve matches native scatter anchors", () => {
    const anchors = [
        [0.3775, 0.684],
        [0.4474, 0.738],
        [0.5533, 0.811],
        [0.9613, 1.028],
        [2.1553, 1.413],
        [3.2965, 1.642],
        [4.8323, 1.858],
        [5.4893, 1.931],
        [7.0834, 2.075],
        [15.8811, 2.497],
    ];
    for (const [intensity, perceived] of anchors) {
        assert.ok(Math.abs(C(intensity, "mmph", "RAIN") - perceived) <= 0.001, `${intensity} -> ${C(intensity, "mmph", "RAIN")} vs ${perceived}`);
    }
    // 省略相态与显式 RAIN 一致（向后兼容）。
    assert.equal(C(1.0, "mmph"), C(1.0, "mmph", "RAIN"));
});

test("phase multipliers and zero thresholds", () => {
    // 全相态统一归零下限 0.08 mm/h。
    assert.equal(C(0.079, "mmph", "RAIN"), 0);
    assert.equal(C(0.079, "mmph", "SNOW"), 0);
    assert.equal(C(0.079, "mmph", "SLEET"), 0);
    assert.equal(C(0.079, "mmph", "HAIL"), 0);
    assert.ok(C(0.08, "mmph", "SNOW") > 0);
    assert.ok(C(0.08, "mmph", "SLEET") > 0);
    assert.ok(C(0.08, "mmph", "HAIL") > 0);
    // 温带雪原厂样本（k=3.35，误差 < 0.02）。
    assert.ok(Math.abs(C(0.4474, "mmph", "SNOW") - 1.228) < 0.01);
    assert.ok(Math.abs(C(0.6024, "mmph", "SNOW") - 1.379) < 0.01);
    assert.equal(C(1.0031, "mmph", "SNOW"), 1.653);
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
    // 0.5 mm/h 雪 perceived≈1.31 -> SNOW；同强度雨 ≈0.77 -> DRIZZLE。
    assert.equal(result[0].condition, "SNOW");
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
    // 小雪上界 3.4412 落中雪区间，不再误判大雪。
    const lightSnowUpper = C(3.4412, "caiyun_mmph", "SNOW");
    assert.equal(lightSnowUpper, 1.666);
    assert.ok(lightSnowUpper > 1 && lightSnowUpper <= 2);
    // 归零下限不变，微雪可见不偏低。
    assert.equal(C(0.079, "caiyun_mmph", "SNOW"), 0);
    assert.ok(C(0.08, "caiyun_mmph", "SNOW") > 0.3);
    // 默认 mmph 液态水当量路径不受影响。
    assert.equal(C(1.0031, "mmph", "SNOW"), 1.653);
});
