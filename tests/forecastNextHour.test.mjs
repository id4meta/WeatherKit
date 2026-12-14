import assert from "node:assert/strict";
import test from "node:test";
import ForecastNextHour from "../src/class/ForecastNextHour.mjs";

const BASE_TIME = 1_700_000_000;
const INTERVAL = 10 * 60;
const RAIN_CONDITIONS = ["DRIZZLE", "RAIN", "HEAVY_RAIN"];

test("Condition preserves every existing one-to-four segment output", () => {
    const cases = [
        ["C", [["CLEAR", 0, 0]]],
        ["R", [["CONSTANT", 0, 0]]],
        [
            "CR",
            [
                ["START", 1, 1, [["FIRST_AT", 1, "startTime"]]],
                ["CONSTANT", 1, 1],
            ],
        ],
        [
            "RC",
            [
                ["STOP", 0, 0, [["FIRST_AT", 0, "endTime"]]],
                ["CLEAR", 1, 1],
            ],
        ],
        [
            "RCR",
            [
                [
                    "STOP_START",
                    0,
                    2,
                    [
                        ["FIRST_AT", 0, "endTime"],
                        ["SECOND_AT", 2, "startTime"],
                    ],
                ],
                ["START", 2, 2, [["FIRST_AT", 2, "startTime"]]],
                ["CONSTANT", 2, 2],
            ],
        ],
        [
            "CRC",
            [
                [
                    "START_STOP",
                    1,
                    1,
                    [
                        ["FIRST_AT", 1, "startTime"],
                        ["SECOND_AT", 1, "endTime"],
                    ],
                ],
                ["STOP", 1, 1, [["FIRST_AT", 1, "endTime"]]],
                ["CLEAR", 2, 2],
            ],
        ],
        [
            "RCRC",
            [
                [
                    "STOP_START",
                    0,
                    2,
                    [
                        ["FIRST_AT", 0, "endTime"],
                        ["SECOND_AT", 2, "startTime"],
                    ],
                ],
                [
                    "START_STOP",
                    2,
                    2,
                    [
                        ["FIRST_AT", 2, "startTime"],
                        ["SECOND_AT", 2, "endTime"],
                    ],
                ],
                ["STOP", 2, 2, [["FIRST_AT", 2, "endTime"]]],
                ["CLEAR", 3, 3],
            ],
        ],
        [
            "CRCR",
            [
                [
                    "START_STOP",
                    1,
                    1,
                    [
                        ["FIRST_AT", 1, "startTime"],
                        ["SECOND_AT", 1, "endTime"],
                    ],
                ],
                [
                    "STOP_START",
                    1,
                    3,
                    [
                        ["FIRST_AT", 1, "endTime"],
                        ["SECOND_AT", 3, "startTime"],
                    ],
                ],
                ["START", 3, 3, [["FIRST_AT", 3, "startTime"]]],
                ["CONSTANT", 3, 3],
            ],
        ],
        [
            "RCRCRC",
            [
                [
                    "STOP_START",
                    0,
                    2,
                    [
                        ["FIRST_AT", 0, "endTime"],
                        ["SECOND_AT", 2, "startTime"],
                    ],
                ],
                [
                    "START_STOP",
                    2,
                    2,
                    [
                        ["FIRST_AT", 2, "startTime"],
                        ["SECOND_AT", 2, "endTime"],
                    ],
                ],
                [
                    "STOP_START",
                    2,
                    4,
                    [
                        ["FIRST_AT", 2, "endTime"],
                        ["SECOND_AT", 4, "startTime"],
                    ],
                ],
                [
                    "START_STOP",
                    4,
                    4,
                    [
                        ["FIRST_AT", 4, "startTime"],
                        ["SECOND_AT", 4, "endTime"],
                    ],
                ],
                ["STOP", 4, 4, [["FIRST_AT", 4, "endTime"]]],
                ["CLEAR", 5, 5],
            ],
        ],
        [
            "CRCRCR",
            [
                [
                    "START_STOP",
                    1,
                    1,
                    [
                        ["FIRST_AT", 1, "startTime"],
                        ["SECOND_AT", 1, "endTime"],
                    ],
                ],
                [
                    "STOP_START",
                    1,
                    3,
                    [
                        ["FIRST_AT", 1, "endTime"],
                        ["SECOND_AT", 3, "startTime"],
                    ],
                ],
                [
                    "START_STOP",
                    3,
                    3,
                    [
                        ["FIRST_AT", 3, "startTime"],
                        ["SECOND_AT", 3, "endTime"],
                    ],
                ],
                [
                    "STOP_START",
                    3,
                    5,
                    [
                        ["FIRST_AT", 3, "endTime"],
                        ["SECOND_AT", 5, "startTime"],
                    ],
                ],
                ["START", 5, 5, [["FIRST_AT", 5, "startTime"]]],
                ["CONSTANT", 5, 5],
            ],
        ],
    ];

    for (const [pattern, specs] of cases) {
        const summaries = makeSummaries(pattern);
        assert.deepEqual(ForecastNextHour.Condition(summaries), materializeConditions(summaries, specs), pattern);
    }
});

test("Condition supports one-to-ten alternating segments without dropping the product", () => {
    for (const first of ["C", "R"]) {
        for (let length = 1; length <= 10; length++) {
            const pattern = Array.from({ length }, (_, index) => (index % 2 === 0 ? first : first === "C" ? "R" : "C")).join("");
            const summaries = makeSummaries(pattern);
            const conditions = ForecastNextHour.Condition(summaries);

            assert.equal(conditions.length, summaries.length, pattern);
            assert.deepEqual(
                conditions.map(condition => condition.forecastToken),
                expectedTokens(pattern),
                pattern,
            );
            conditions.forEach((condition, index) => {
                assert.equal(condition.startTime, summaries[index].startTime, `${pattern}[${index}] startTime`);
                assert.equal(condition.endTime, summaries[index].endTime, `${pattern}[${index}] endTime`);
                assert.equal(condition.parameters.length, parameterCount(condition.forecastToken), `${pattern}[${index}] parameters`);
                if (condition.parameters.length === 2) {
                    assert.ok(condition.parameters[0].date < condition.parameters[1].date, `${pattern}[${index}] parameter order`);
                }
            });
        }
    }
});

test("Minute to Summary to Condition retains six intermittent rain segments", () => {
    const minutes = Array.from({ length: 71 }, (_, index) => {
        const raining = index < 10 || (index >= 20 && index < 30) || (index >= 40 && index < 50);
        return {
            precipitationChance: 100,
            precipitationIntensity: raining ? 1 : 0,
            startTime: BASE_TIME + index * 60,
        };
    });

    const normalized = ForecastNextHour.Minute(minutes, "未来两小时有间歇性小雨");
    const summaries = ForecastNextHour.Summary(normalized);
    const conditions = ForecastNextHour.Condition(summaries);

    assert.deepEqual(
        summaries.map(summary => summary.clear),
        [false, true, false, true, false, true],
    );
    assert.deepEqual(
        conditions.map(condition => condition.forecastToken),
        ["STOP_START", "START_STOP", "STOP_START", "START_STOP", "STOP", "CLEAR"],
    );
    assert.equal(conditions.length, summaries.length);
});

test("Condition preserves empty output for missing or unsupported non-alternating summaries", () => {
    assert.deepEqual(ForecastNextHour.Condition([]), []);
    assert.deepEqual(ForecastNextHour.Condition(makeSummaries("RRC")), []);
});

function makeSummaries(pattern) {
    return [...pattern].map((symbol, index) => ({
        clear: symbol === "C",
        endTime: index === pattern.length - 1 ? 0 : BASE_TIME + (index + 1) * INTERVAL,
        maxCondition: symbol === "C" ? "CLEAR" : RAIN_CONDITIONS[index % RAIN_CONDITIONS.length],
        startTime: BASE_TIME + index * INTERVAL,
    }));
}

function materializeConditions(summaries, specs) {
    return specs.map(([forecastToken, beginIndex, endIndex, parameters = []], index) => ({
        beginCondition: summaries[beginIndex].maxCondition,
        endCondition: summaries[endIndex].maxCondition,
        forecastToken,
        parameters: parameters.map(([type, summaryIndex, field]) => ({ date: summaries[summaryIndex][field], type })),
        startTime: summaries[index].startTime,
        endTime: summaries[index].endTime,
    }));
}

function expectedTokens(pattern) {
    return [...pattern].map((symbol, index) => {
        if (index === pattern.length - 1) return symbol === "C" ? "CLEAR" : "CONSTANT";
        if (symbol === "C") return index + 2 < pattern.length ? "START_STOP" : "START";
        return index + 2 < pattern.length ? "STOP_START" : "STOP";
    });
}

function parameterCount(token) {
    if (token === "START_STOP" || token === "STOP_START") return 2;
    if (token === "START" || token === "STOP") return 1;
    return 0;
}

test("Summary keeps the final minute switch as its own segment in v3", () => {
    const minutes = Array.from({ length: 60 }, (_, index) => {
        const raining = index < 14 || (index >= 39 && index < 59);
        return {
            summaryCondition: raining ? "RAIN" : "CLEAR",
            condition: raining ? "RAIN" : "CLEAR",
            clear: !raining,
            startTime: BASE_TIME + index * 60,
            precipitationChance: raining ? 100 : 0,
            precipitationIntensity: raining ? 1 : 0,
        };
    });

    const summaries = ForecastNextHour.Summary(minutes, "v3");
    assert.equal(summaries.length, 4);
    assert.deepEqual(
        summaries.map(summary => summary.clear),
        [false, true, false, true],
    );
    assert.equal("endTime" in summaries[3], false);

    const conditions = ForecastNextHour.Condition(summaries, "v3");
    assert.ok(conditions.length > 0);
    assert.equal(conditions.length, 4);
});

test("Summary ignores rain beyond the 60-minute window in v3", () => {
    const minutes = Array.from({ length: 85 }, (_, index) => {
        const raining = index >= 66 && index <= 68;
        return {
            summaryCondition: raining ? "RAIN" : "CLEAR",
            condition: raining ? "RAIN" : "CLEAR",
            clear: !raining,
            startTime: BASE_TIME + index * 60,
            precipitationChance: raining ? 100 : 0,
            precipitationIntensity: raining ? 1 : 0,
        };
    });

    const summaries = ForecastNextHour.Summary(minutes, "v3");
    assert.equal(summaries.length, 1);
    assert.deepEqual(
        summaries.map(summary => summary.clear),
        [true],
    );
});

test("ConvertPrecipitationIntensity follows the Weibull saturation curve for heavy rain", () => {
    assert.ok(Math.abs(ForecastNextHour.ConvertPrecipitationIntensity(10, "mmph") - 1.835) < 0.005);
    assert.ok(Math.abs(ForecastNextHour.ConvertPrecipitationIntensity(50, "mmph") - 2.868) < 0.005);
});

test("ConvertPrecipitationIntensity calibrates mmph to the Weibull saturation curve", () => {
    assert.equal(ForecastNextHour.ConvertPrecipitationIntensity(0, "mmph"), 0);
    assert.equal(ForecastNextHour.ConvertPrecipitationIntensity(0.03, "mmph"), 0);
    assert.equal(ForecastNextHour.ConvertPrecipitationIntensity(0.08, "mmph"), 0.1);
    assert.ok(Math.abs(ForecastNextHour.ConvertPrecipitationIntensity(1.0, "mmph") - 0.471) < 0.005);
    assert.ok(Math.abs(ForecastNextHour.ConvertPrecipitationIntensity(3.44, "mmph") - 1.045) < 0.005);
    assert.ok(Math.abs(ForecastNextHour.ConvertPrecipitationIntensity(11.33, "mmph") - 1.938) < 0.005);
    assert.ok(Math.abs(ForecastNextHour.ConvertPrecipitationIntensity(51.3, "mmph") - 2.876) < 0.005);
    const extreme = ForecastNextHour.ConvertPrecipitationIntensity(100, "mmph");
    assert.ok(extreme < 3.0 && extreme > 2.95);
});

// 第 15 轮记录的真实 WK2 ConditionType 表（自真实 FlatBuffer schema 解码）：
// CLEAR 0 / SLEET 3 / POSSIBLE_SLEET 4 / HEAVY_RAIN 5 / RAIN 6 / DRIZZLE 7 /
// POSSIBLE_DRIZZLE 8 / HEAVY_SNOW 9 / SNOW 10；无 FLURRIES / HAIL 等项。
// 本地桩 @nsringo/weatherkit 的 WK2 表比真实包丰富（含 FLURRIES/HAIL），
// 故本地 Condition() 不会因过滤而清空；以下断言以真实表为准，
// 验证 Condition 输出的每一项 begin/endCondition 均可被真实 WK2 schema 编码。
const REAL_WK2_CONDITION_TYPES = new Set([
    "CLEAR",
    "SLEET",
    "POSSIBLE_SLEET",
    "HEAVY_RAIN",
    "RAIN",
    "DRIZZLE",
    "POSSIBLE_DRIZZLE",
    "HEAVY_SNOW",
    "SNOW",
]);

function lastMinuteSwitchMinutes(description, intensity) {
    const minutes = Array.from({ length: 85 }, (_, index) => {
        const raining = index < 43 || (index >= 59 && index < 65);
        return {
            precipitationChance: raining ? 100 : 0,
            precipitationIntensity: raining ? intensity : 0,
            startTime: BASE_TIME + index * 60,
        };
    });
    return ForecastNextHour.Minute(minutes, description, "mmph");
}

test("Condition keeps three segments when the last minute switches to light snow", () => {
    const minutes = lastMinuteSwitchMinutes("未来2小时有降雪", 0.2);
    const summaries = ForecastNextHour.Summary(minutes, "v3");
    assert.deepEqual(
        summaries.map(summary => summary.clear),
        [false, true, false],
    );
    const conditions = ForecastNextHour.Condition(summaries, "v3");
    assert.equal(conditions.length, 3);
    for (const condition of conditions) {
        assert.ok(REAL_WK2_CONDITION_TYPES.has(condition.beginCondition), `beginCondition ${condition.beginCondition} is not in the real WK2 table`);
        assert.ok(REAL_WK2_CONDITION_TYPES.has(condition.endCondition), `endCondition ${condition.endCondition} is not in the real WK2 table`);
    }
});

test("Condition keeps three segments when the last minute switches to hail", () => {
    const minutes = lastMinuteSwitchMinutes("未来2小时有冰雹", 1.0);
    const summaries = ForecastNextHour.Summary(minutes, "v3");
    assert.deepEqual(
        summaries.map(summary => summary.clear),
        [false, true, false],
    );
    const conditions = ForecastNextHour.Condition(summaries, "v3");
    assert.equal(conditions.length, 3);
    for (const condition of conditions) {
        assert.ok(REAL_WK2_CONDITION_TYPES.has(condition.beginCondition), `beginCondition ${condition.beginCondition} is not in the real WK2 table`);
        assert.ok(REAL_WK2_CONDITION_TYPES.has(condition.endCondition), `endCondition ${condition.endCondition} is not in the real WK2 table`);
    }
});

test("Condition keeps three segments when the last minute switches to rain", () => {
    const minutes = lastMinuteSwitchMinutes("未来2小时有降水", 1.0);
    const summaries = ForecastNextHour.Summary(minutes, "v3");
    assert.deepEqual(
        summaries.map(summary => summary.clear),
        [false, true, false],
    );
    const conditions = ForecastNextHour.Condition(summaries, "v3");
    assert.equal(conditions.length, 3);
    for (const condition of conditions) {
        assert.ok(REAL_WK2_CONDITION_TYPES.has(condition.beginCondition), `beginCondition ${condition.beginCondition} is not in the real WK2 table`);
        assert.ok(REAL_WK2_CONDITION_TYPES.has(condition.endCondition), `endCondition ${condition.endCondition} is not in the real WK2 table`);
    }
});

test("PrecipitationType ignores a negated snow phrase when light rain follows", () => {
    assert.equal(ForecastNextHour.PrecipitationType("未来两小时不会下雪，但有小雨"), "RAIN");
});

test("PrecipitationType strips a negated rain phrase before matching snow", () => {
    assert.equal(ForecastNextHour.PrecipitationType("未来两小时不会下雨，但有小雪"), "SNOW");
});

test("PrecipitationType returns CLEAR for a negated precipitation phrase without a rain or snow keyword", () => {
    assert.equal(ForecastNextHour.PrecipitationType("未来两小时无降水"), "CLEAR");
});

test("PrecipitationType returns CLEAR for a negated future precipitation phrase", () => {
    assert.equal(ForecastNextHour.PrecipitationType("未来两小时不会有降水"), "CLEAR");
});

test("PrecipitationType returns CLEAR for a negated snow phrase using 没有", () => {
    assert.equal(ForecastNextHour.PrecipitationType("未来两小时没有降雪"), "CLEAR");
});

test("PrecipitationType returns RAIN for a positive precipitation phrase", () => {
    assert.equal(ForecastNextHour.PrecipitationType("未来一小时有降水"), "RAIN");
});

// 第 67 轮三级相态判定：通用「降水」先继承实况 skycon 相态，其次干球气温双阈值兜底；
// 显式雨/雪词不被 skycon 与气温覆盖；不传 context 时与旧版一致（见上方既有用例）。
test("PrecipitationType inherits snow phase from realtime skycon for a generic precipitation phrase", () => {
    assert.equal(ForecastNextHour.PrecipitationType("未来2小时有降水", { skycon: "MODERATE_SNOW", temperature: 1.38 }), "SNOW");
    assert.equal(ForecastNextHour.ResolvePrecipitationType("未来2小时有降水", { skycon: "MODERATE_SNOW", temperature: 1.38 }), "SNOW");
});

test("PrecipitationType inherits rain phase from realtime skycon for a generic precipitation phrase", () => {
    assert.equal(ForecastNextHour.PrecipitationType("未来2小时有降水", { skycon: "MODERATE_RAIN", temperature: 1.38 }), "RAIN");
});

test("PrecipitationType falls back to SNOW at or below 0.5C when skycon has no phase", () => {
    assert.equal(ForecastNextHour.PrecipitationType("未来2小时有降水", { skycon: "CLOUDY", temperature: 0.2 }), "SNOW");
});

test("PrecipitationType falls back to SLEET in the 0.5-2.5C transition band and Condition stays in the real WK2 table", () => {
    assert.equal(ForecastNextHour.PrecipitationType("未来2小时有降水", { skycon: "CLOUDY", temperature: 1.5 }), "SLEET");

    const minutes = Array.from({ length: 85 }, (_, index) => {
        const precipitating = index < 43 || (index >= 59 && index < 65);
        return {
            precipitationChance: precipitating ? 100 : 0,
            precipitationIntensity: precipitating ? 1.0 : 0,
            startTime: BASE_TIME + index * 60,
        };
    });
    const normalized = ForecastNextHour.Minute(minutes, "未来2小时有降水", "mmph", { skycon: "CLOUDY", temperature: 1.5 });
    const summaries = ForecastNextHour.Summary(normalized, "v3");
    assert.deepEqual(
        summaries.map(summary => summary.clear),
        [false, true, false],
    );
    assert.deepEqual(summaries[0].condition, ["SLEET"]);
    const conditions = ForecastNextHour.Condition(summaries, "v3");
    assert.equal(conditions.length, 3);
    for (const condition of conditions) {
        assert.ok(REAL_WK2_CONDITION_TYPES.has(condition.beginCondition), `beginCondition ${condition.beginCondition} is not in the real WK2 table`);
        assert.ok(REAL_WK2_CONDITION_TYPES.has(condition.endCondition), `endCondition ${condition.endCondition} is not in the real WK2 table`);
    }
});

test("PrecipitationType falls back to RAIN above 2.5C when skycon has no phase", () => {
    assert.equal(ForecastNextHour.PrecipitationType("未来2小时有降水", { skycon: "CLOUDY", temperature: 3.0 }), "RAIN");
});

test("PrecipitationType keeps explicit snow wording over rain skycon and warm temperature", () => {
    assert.equal(ForecastNextHour.PrecipitationType("未来2小时有小雪", { skycon: "MODERATE_RAIN", temperature: 3.0 }), "SNOW");
});

test("Minute inherits snow phase from context when the description has no phase word", () => {
    const minutes = Array.from({ length: 85 }, (_, index) => ({
        precipitationChance: 100,
        precipitationIntensity: index < 60 ? 1.0 : 0,
        startTime: BASE_TIME + index * 60,
    }));
    const normalized = ForecastNextHour.Minute(minutes, "未来2小时有降水", "mmph", { skycon: "MODERATE_SNOW", temperature: -1 });
    const summaries = ForecastNextHour.Summary(normalized, "v3");
    assert.deepEqual(summaries[0].condition, ["SNOW"]);
    assert.equal(summaries[0].clear, false);
});

test("ApplyStopDwell emits stage-1 [STOP, CLEAR] within 60s or on tail drizzle, and stays off beyond", () => {
    const dwellBase = BASE_TIME - (BASE_TIME % 60);
    const dryNextHour = () => ({
        forecastStart: dwellBase,
        forecastEnd: dwellBase + 60 * 60,
        minutes: Array.from({ length: 60 }, (_, i) => ({
            precipitationChance: 0,
            precipitationIntensity: 0,
            perceivedPrecipitationIntensity: 0,
            startTime: dwellBase + i * 60,
            condition: "CLEAR",
            summaryCondition: "CLEAR",
            clear: true,
        })),
        summary: [{ clear: true, condition: ["CLEAR"], maxCondition: "CLEAR", startTime: dwellBase }],
        condition: [],
    });

    // 阶段 1：刚停 60 秒（窗口边界）
    const stage1NextHour = dryNextHour();
    const stage1 = ForecastNextHour.ApplyStopDwell(stage1NextHour, {
        lastRainState: { lastRainAt: dwellBase - 60, precipitationType: "RAIN" },
        now: dwellBase,
        version: "v3",
    });
    assert.equal(stage1.applied, true);
    assert.equal(stage1.stage, 1);
    assert.equal(stage1.dwellEnd, dwellBase + 60);
    assert.deepEqual(stage1NextHour.condition.map(c => c.forecastToken), ["STOP", "CLEAR"]);
    assert.equal(stage1NextHour.condition[0].parameters[0].date, dwellBase + 60);

    // 尾雨兜底：无停雨状态、isTailDrizzle 直接走阶段 1，雪相态不被默认判成雨
    const tailNextHour = dryNextHour();
    const tail = ForecastNextHour.ApplyStopDwell(tailNextHour, {
        lastRainState: { precipitationType: "SNOW" },
        isTailDrizzle: true,
        now: dwellBase,
        version: "v3",
    });
    assert.equal(tail.applied, true);
    assert.equal(tail.stage, 1);
    assert.equal(tailNextHour.minutes[0].condition, "FLURRIES");
    assert.equal(tailNextHour.minutes[0].summaryCondition, "SNOW");
    assert.deepEqual(tailNextHour.condition.map(c => c.forecastToken), ["STOP", "CLEAR"]);

    // HAIL 归一化为 SLEET：summaryCondition 与首分钟 condition 均为 SLEET
    const hailNextHour = dryNextHour();
    const hail = ForecastNextHour.ApplyStopDwell(hailNextHour, {
        lastRainState: { lastRainAt: dwellBase - 30, precipitationType: "HAIL" },
        now: dwellBase,
        version: "v3",
    });
    assert.equal(hail.applied, true);
    assert.equal(hailNextHour.minutes[0].condition, "SLEET");
    assert.equal(hailNextHour.minutes[0].summaryCondition, "SLEET");
    assert.deepEqual(hailNextHour.condition.map(c => c.forecastToken), ["STOP", "CLEAR"]);

    // 停雨 120 秒：超过 60 秒阶段 1 窗口（阶段 2 已删除），不触发
    const beyondWindow = ForecastNextHour.ApplyStopDwell(dryNextHour(), {
        lastRainState: { lastRainAt: dwellBase - 120, precipitationType: "SNOW" },
        now: dwellBase,
        version: "v3",
    });
    assert.equal(beyondWindow.applied, false);

    // 停雨 270 秒：同样超出窗口，不触发，走全 CLEAR 自然退场
    const expired = ForecastNextHour.ApplyStopDwell(dryNextHour(), {
        lastRainState: { lastRainAt: dwellBase - 270, precipitationType: "RAIN" },
        now: dwellBase,
        version: "v3",
    });
    assert.equal(expired.applied, false);
});

const smoothMinute = (index, intensity, perceived, condition = "RAIN") => ({
    startTime: BASE_TIME + index * 60,
    precipitationIntensity: intensity,
    perceivedPrecipitationIntensity: perceived,
    precipitationChance: perceived > 0 ? 80 : 0,
    condition: perceived > 0 ? condition : "CLEAR",
    summaryCondition: perceived > 0 ? "RAIN" : "CLEAR",
    clear: perceived === 0,
});

test("SmoothMinutes fills a one-minute clear hole so Summary stays one segment", () => {
    const minutes = [smoothMinute(0, 1, 0.471), smoothMinute(1, 0, 0), smoothMinute(2, 1, 0.471), smoothMinute(3, 1, 0.471)];
    ForecastNextHour.SmoothMinutes(minutes);
    assert.equal(minutes[1].clear, false);
    assert.equal(minutes[1].precipitationIntensity, 1);
    const summaries = ForecastNextHour.Summary(minutes, "v3");
    assert.equal(summaries.length, 1);
    const conditions = ForecastNextHour.Condition(summaries, "v3");
    assert.deepEqual(conditions.map(c => c.forecastToken), ["CONSTANT"]);
});

test("SmoothMinutes removes an isolated weak one-minute spike between clear minutes", () => {
    const minutes = [smoothMinute(0, 0, 0), smoothMinute(1, 0.1, 0.12, "DRIZZLE"), smoothMinute(2, 0, 0)];
    ForecastNextHour.SmoothMinutes(minutes);
    assert.deepEqual(minutes.map(m => m.clear), [true, true, true]);
    assert.equal(minutes[1].perceivedPrecipitationIntensity, 0);
    assert.equal(ForecastNextHour.Summary(minutes, "v3").length, 1);
});

test("SmoothMinutes keeps a weak first minute for stop-dwell protection", () => {
    const minutes = [smoothMinute(0, 0.1, 0.12, "DRIZZLE"), smoothMinute(1, 0, 0), smoothMinute(2, 0, 0)];
    ForecastNextHour.SmoothMinutes(minutes);
    assert.equal(minutes[0].clear, false);
    assert.equal(minutes[0].perceivedPrecipitationIntensity, 0.12);
});

test("SmoothMinutes smooths interior perceived values and leaves segment edges unchanged", () => {
    const minutes = [smoothMinute(0, 0.5, 0.3), smoothMinute(1, 3, 1.0), smoothMinute(2, 0.5, 0.3), smoothMinute(3, 0.5, 0.3)];
    ForecastNextHour.SmoothMinutes(minutes);
    assert.equal(minutes[0].perceivedPrecipitationIntensity, 0.3);
    assert.ok(Math.abs(minutes[1].perceivedPrecipitationIntensity - 0.65) < 0.002);
    assert.ok(Math.abs(minutes[2].perceivedPrecipitationIntensity - 0.475) < 0.002);
    assert.equal(minutes[3].perceivedPrecipitationIntensity, 0.3);
});

test("SmoothMinutes does not flatten a heavy peak below its band", () => {
    const minutes = [smoothMinute(0, 5, 1.2), smoothMinute(1, 30, 2.5, "HEAVY_RAIN"), smoothMinute(2, 5, 1.2)];
    ForecastNextHour.SmoothMinutes(minutes);
    assert.ok(minutes[1].perceivedPrecipitationIntensity > 2, `peak ${minutes[1].perceivedPrecipitationIntensity} stays heavy`);
});

test("SmoothMinutes returns short arrays unchanged", () => {
    const minutes = [smoothMinute(0, 0, 0), smoothMinute(1, 0.1, 0.12, "DRIZZLE")];
    assert.equal(ForecastNextHour.SmoothMinutes(minutes), minutes);
    assert.equal(minutes[1].clear, false);
});
