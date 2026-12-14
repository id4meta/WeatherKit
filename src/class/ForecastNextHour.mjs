import { Console } from "@nsnanocat/util";
import { WK2 } from "@nsringo/weatherkit";
import Weather from "./Weather.mjs";

// 真实 WK2 schema（生产 @nsringo/weatherkit，第 15 轮记录）不含
// FLURRIES / POSSIBLE_FLURRIES / HAIL / POSSIBLE_HAIL；Minute() 在
// 轻雪/冰雹时仍会产出这些值。Condition() 末尾的 safeConditions 过滤
// 按 WK2.ConditionType 校验，末段 maxCondition 落在其中时，引用它的
// 全部 Condition 会被滤空（Summary 不受影响，造成 Summary 3 段、
// Condition vec(0)）。本地桩的 WK2 表比真实包丰富（含上述 4 项），
// 故此处按固定映射降级，不依赖导入的 WK2 表：
// FLURRIES / POSSIBLE_FLURRIES → SNOW；HAIL → SLEET；POSSIBLE_HAIL → POSSIBLE_SLEET。
const WK2_CONDITION_FALLBACK = {
    FLURRIES: "SNOW",
    POSSIBLE_FLURRIES: "SNOW",
    HAIL: "SLEET",
    POSSIBLE_HAIL: "POSSIBLE_SLEET",
    MIXED: "SLEET",
    POSSIBLE_MIXED: "POSSIBLE_SLEET",
    PRECIPITATION: "RAIN",
    POSSIBLE_PRECIPITATION: "POSSIBLE_DRIZZLE",
    POSSIBLE_RAIN: "POSSIBLE_DRIZZLE",
    POSSIBLE_SNOW: "SNOW",
};

export default class ForecastNextHour {
    Name = "ForecastNextHour";
    Version = "v1.6.5";
    Author = "iRingo";

    // 苹果原厂动态两档有效期（WK3 真机抓包 2026-11-23，11 个美/加城市）：
    // 有降水或预告降水（波特兰正在下雨、里士满 24 分钟后预报下雨）时
    // expireTime - readTime 均为精确 300 秒；全程无雨城市为 3600 秒或 7200 秒。
    // 旧 838 秒已废弃：国内长沙实测第 12 分钟 UI 已隐藏卡片，但 weatherd 见未过期
    // 拒绝发刷新请求。Minutely() 按 summary 是否含有效降水动态选档，
    // 并以 forecastEnd 封顶（有效期不超过分钟预报本身的覆盖终点）。
    static ExpirationInterval = 5 * 60;
    static ClearExpirationInterval = 60 * 60;
    // 停雨驻留参数（工程设计）：仅保留阶段 1「即将停止」60 秒；阶段 2
    // 历史回拨段有被 iOS 静默跳过的风险，第 72 轮裁决直接删除。
    static PostRainStage1Seconds = 60;

    static #Configs = {
        Pollutants: {
            co: "CO",
            no: "NO",
            no2: "NO2",
            so2: "SO2",
            o3: "OZONE",
            nox: "NOX",
            pm25: "PM2_5",
            pm10: "PM10",
            other: "NOT_AVAILABLE",
        },
        WeatherCondition: {
            晴朗: "CLEAR",
            雨夹雪: "SLEET",
            小雨: "DRIZZLE",
            下雨: "RAIN",
            中雨: "RAIN",
            大雨: "HEAVY_RAIN",
            小雪: "FLURRIES",
            下雪: "SNOW",
            中雪: "SNOW",
            大雪: "HEAVY_SNOW",
            冰雹: "HAIL",
        },
        // 显式相态词表：完整短语排在通用词前，首次命中即可，避免“雨夹雪”又被“雪”覆盖。
        PrecipitationType: {
            晴朗: "CLEAR",
            雨夹雪: "SLEET",
            rain: "RAIN",
            雨: "RAIN",
            snow: "SNOW",
            雪: "SNOW",
            冰雹: "HAIL",
        },
        // 通用降水词：彩云 minutely.description 常只写“未来2小时有降水”，不区分相态。
        // 命中通用词时依次继承实况 skycon 相态、按干球气温双阈值兜底，最后才回退 RAIN
        //（不回退 CLEAR；分钟数组里有有效降水时 Minute() 另有守卫，见下）。
        GenericPrecipitation: ["precipitation", "降水"],
        Precipitation: {
            Level: {
                INVALID: -1,
                NO: 0,
                LIGHT: 1,
                MODERATE: 2,
                HEAVY: 3,
                EXTREME: 4,
            },
            Range: {
                /**
                 * [降水强度 | 彩云天气 API]{@link https://docs.caiyunapp.com/weather-api/v2/v2.6/tables/precip.html}
                 */
                radar: {
                    NO: [0, 0.031],
                    LIGHT: [0.031, 0.25],
                    MODERATE: [0.25, 0.35],
                    HEAVY: [0.35, 0.48],
                    EXTREME: [0.48, Number.MAX_VALUE],
                },
                mmph: {
                    NO: [0, 0.08],
                    LIGHT: [0.08, 3.44],
                    MODERATE: [3.44, 11.33],
                    HEAVY: [11.33, 51.3],
                    EXTREME: [51.3, Number.MAX_VALUE],
                },
                precipitation: {
                    NO: [0, 0.01],
                    LIGHT: [0.01, 0.6],
                    MODERATE: [0.6, 1.65],
                    HEAVY: [1.65, 8.0],
                    EXTREME: [8.0, 205.0],
                },
            },
        },
    };

    static WeatherCondition(sentence) {
        Console.info("☑️ WeatherCondition", `sentence: ${sentence}`);
        // 完整短语排在通用词前，首次命中即可，避免“雨夹雪”又被“雪”覆盖。
        const weatherCondition = Object.entries(ForecastNextHour.#Configs.WeatherCondition).find(([key]) => sentence.includes(key))?.[1] ?? "CLEAR";
        Console.info(`✅ WeatherCondition: ${weatherCondition}`);
        return weatherCondition;
    }

    // 实况 skycon 相态：彩云模型已判定的雨/雪/雨夹雪枚举直接继承，
    // 非降水 skycon（多云、雾霾等）与未知值返回 null，交由下一级兜底。
    static #SkyconPrecipitationType(skycon) {
        const code = Weather.ConvertWeatherCode(skycon);
        if (code === "FLURRIES" || code === "SNOW" || code === "HEAVY_SNOW" || code === "BLIZZARD") return "SNOW";
        if (code === "FREEZING_DRIZZLE") return "SLEET";
        if (code === "DRIZZLE" || code === "RAIN" || code === "HEAVY_RAIN" || code === "THUNDERSTORMS") return "RAIN";
        return null;
    }

    // 干球气温双阈值兜底：仅在文案与实况均无明确相态时触发。
    // 不得用体感温度（风寒不改变降水相态）；0.5–2.5°C 为雨夹雪过渡带，
    // 避免把 0°C 附近的冻雨一刀切误报成雪。
    static #TemperaturePrecipitationType(temperature) {
        if (typeof temperature !== "number" || !Number.isFinite(temperature)) return null;
        if (temperature <= 0.5) return "SNOW";
        if (temperature <= 2.5) return "SLEET";
        return "RAIN";
    }

    /**
     * 三级相态判定：显式文案优先；通用「降水」继承实况 skycon 相态；
     * 两者皆无明确相态时按干球气温双阈值兜底，最后回退 RAIN。
     * 已明确的 skycon 或含明确雨/雪词的 description 不被气温硬覆盖。
     * @param {string} sentence - 逐分钟描述文本 / Minutely description text.
     * @param {{ skycon?: string, temperature?: number }} [context] - 同点实况上下文（可缺省）/ Same-point realtime context (optional).
     * @returns {string} 降水类型 / Precipitation type.
     */
    static ResolvePrecipitationType(sentence, context = {}) {
        Console.info("☑️ PrecipitationType", `sentence: ${sentence}`);
        const normalizedSentence = String(sentence ?? "").replace(/(?:不会(?:下|有)|无|没有)降?[雨雪水冰雹]+/g, "");
        const explicitType = Object.entries(ForecastNextHour.#Configs.PrecipitationType).find(([key]) => normalizedSentence.includes(key))?.[1];
        let precipitationType = explicitType;
        if (precipitationType === undefined && ForecastNextHour.#Configs.GenericPrecipitation.some(word => normalizedSentence.includes(word))) {
            precipitationType =
                ForecastNextHour.#SkyconPrecipitationType(context?.skycon) ?? ForecastNextHour.#TemperaturePrecipitationType(context?.temperature) ?? "RAIN";
        }
        precipitationType ??= "CLEAR";
        Console.info(`✅ PrecipitationType: ${precipitationType}`);
        return precipitationType;
    }

    // 根据描述文本猜测降水类型；不传 context 时与旧版返回值一致。
    static PrecipitationType(sentence, context = {}) {
        return ForecastNextHour.ResolvePrecipitationType(sentence, context);
    }

    static Minute(minutes = [], description = "", units = "mmph", context = {}) {
        Console.info("☑️ Minute");
        let precipitationType = ForecastNextHour.ResolvePrecipitationType(description, context);
        // 描述未指明降水类型（如仅含“降水”、或无描述）时，若分钟数组里存在
        // 有效非零降水，不得回退为 CLEAR，否则 summary 会写 CLEAR、卡片被隐藏；
        // 相态同样依次继承实况 skycon、按气温兜底，最后回退 RAIN。
        if (precipitationType === "CLEAR" && minutes.some(minute => minute.precipitationIntensity > 0)) {
            precipitationType =
                ForecastNextHour.#SkyconPrecipitationType(context?.skycon) ?? ForecastNextHour.#TemperaturePrecipitationType(context?.temperature) ?? "RAIN";
        }
        // refer: https://docs.caiyunapp.com/weather-api/v2/v2.6/tables/precip.html

        minutes = minutes.map((minute, i) => {
            // 根据precipitationIntensity来猜测生成perceivedPrecipitationIntensity
            minute.precipitationIntensity = Math.trunc(minute.precipitationIntensity * 1000000) / 1000000;
            minute.perceivedPrecipitationIntensity = ForecastNextHour.ConvertPrecipitationIntensity(minute.precipitationIntensity, units);
            // 然后根据perceivedPrecipitationIntensity和precipitationChance来猜测生成condition和summaryCondition
            if (minute.perceivedPrecipitationIntensity > 2) {
                // 大雨，强烈感知
                switch (precipitationType) {
                    case "RAIN":
                        minute.condition = "HEAVY_RAIN";
                        break;
                    case "SNOW":
                        minute.condition = "HEAVY_SNOW";
                        break;
                    default:
                        minute.condition = precipitationType;
                        break;
                }

                minute.summaryCondition = precipitationType;
                minute.clear = false;
            } else if (minute.perceivedPrecipitationIntensity > 1) {
                // 中雨，明显感知
                switch (precipitationType) {
                    case "RAIN":
                        minute.condition = "RAIN";
                        break;
                    case "SNOW":
                        minute.condition = "SNOW";
                        break;
                    default:
                        minute.condition = precipitationType;
                        break;
                }
                minute.summaryCondition = precipitationType;
                minute.clear = false;
            } else if (minute.perceivedPrecipitationIntensity >= 0.1) {
                // ❓ perceivedPrecipitationIntensity 小于 0.1, 苹果天气显示为无降水；
                // 边界值 0.1 已属可见轻雨（LIGHT 段下限即 0.1），须落入 DRIZZLE 而非隐藏。
                // 小雨，可以感知到
                switch (precipitationType) {
                    case "RAIN":
                        minute.condition = "DRIZZLE";
                        break;
                    case "SNOW":
                        minute.condition = "FLURRIES";
                        break;
                    default:
                        minute.condition = precipitationType;
                        break;
                }
                minute.summaryCondition = precipitationType;
                minute.clear = false;
            } else if (minute.perceivedPrecipitationIntensity > 0) {
                // 可能降水
                switch (precipitationType) {
                    case "RAIN":
                        minute.condition = "POSSIBLE_DRIZZLE";
                        break;
                    case "SNOW":
                        minute.condition = "POSSIBLE_FLURRIES";
                        break;
                    default:
                        minute.condition = `POSSIBLE_${precipitationType}`;
                        break;
                }
                minute.summaryCondition = precipitationType;
                minute.clear = false;
            } else {
                minute.condition = "CLEAR";
                minute.summaryCondition = "CLEAR";
                minute.clear = true;
            }
            //Console.debug(`minutes[${i}]`, JSON.stringify(minute, null, 2));
            return minute;
        });

        Console.info("✅ Minute");
        return minutes;
    }

    /**
     * 逐分钟极轻度防抖：填补 1 分钟孤立无雨空洞、滤除中间孤立 1 分钟极弱毛刺、
     * 连续降水段内部 3 点轻平滑柱高。不移动起雨/停雨边界（首尾分钟不删），
     * 不削平中大雨峰值分档。Minute() 之后、Summary() 之前调用。
     */
    static SmoothMinutes(minutes = []) {
        if (!Array.isArray(minutes) || minutes.length < 3) return minutes;

        // 1. 填补 1 分钟孤立无雨空洞（前后均为有效降水），防止误切 STOP_START
        for (let i = 1; i < minutes.length - 1; i++) {
            const prev = minutes[i - 1];
            const curr = minutes[i];
            const next = minutes[i + 1];
            if (curr.clear && !prev.clear && !next.clear && prev.perceivedPrecipitationIntensity >= 0.1 && next.perceivedPrecipitationIntensity >= 0.1) {
                curr.precipitationIntensity = Math.trunc(((prev.precipitationIntensity + next.precipitationIntensity) / 2) * 1000000) / 1000000;
                curr.perceivedPrecipitationIntensity = Math.trunc(((prev.perceivedPrecipitationIntensity + next.perceivedPrecipitationIntensity) / 2) * 1000) / 1000;
                curr.precipitationChance = Math.max(curr.precipitationChance || 0, Math.min(prev.precipitationChance || 0, next.precipitationChance || 0));
                curr.condition = prev.condition;
                curr.summaryCondition = prev.summaryCondition;
                curr.clear = false;
            }
        }

        // 2. 滤除中间孤立 1 分钟极弱毛刺（不处理索引 0 与末位，保护停雨驻留阶段 1）
        for (let i = 1; i < minutes.length - 1; i++) {
            const prev = minutes[i - 1];
            const curr = minutes[i];
            const next = minutes[i + 1];
            if (!curr.clear && prev.clear && next.clear && curr.precipitationIntensity <= 0.15) {
                curr.precipitationIntensity = 0;
                curr.perceivedPrecipitationIntensity = 0;
                curr.condition = "CLEAR";
                curr.summaryCondition = "CLEAR";
                curr.clear = true;
            }
        }

        // 3. 连续降水段内部 3 点轻度加权平滑（[0.25, 0.5, 0.25]，不改变起止边界）；
        // 平滑结果跨越 condition 分档（>2 / >1 / >=0.1）时保留原值，不削平中大雨峰值。
        const band = value => (value > 2 ? 3 : value > 1 ? 2 : value >= 0.1 ? 1 : 0);
        const smoothed = minutes.map(m => m.perceivedPrecipitationIntensity);
        for (let i = 1; i < minutes.length - 1; i++) {
            if (!minutes[i - 1].clear && !minutes[i].clear && !minutes[i + 1].clear) {
                const val = 0.25 * minutes[i - 1].perceivedPrecipitationIntensity + 0.5 * minutes[i].perceivedPrecipitationIntensity + 0.25 * minutes[i + 1].perceivedPrecipitationIntensity;
                const candidate = Math.trunc(Math.min(3, Math.max(0.1, val)) * 1000) / 1000;
                if (band(candidate) === band(minutes[i].perceivedPrecipitationIntensity)) smoothed[i] = candidate;
            }
        }
        for (let i = 1; i < minutes.length - 1; i++) {
            minutes[i].perceivedPrecipitationIntensity = smoothed[i];
        }
        return minutes;
    }

    /**
     * 生成摘要列表；仅 condition 形态按目标协议版本分流：v2 标量字符串，v3 字符串数组（枚举向量），其余生成逻辑公共。
     * Generate the summary list; only the condition shape switches by target protocol version: scalar string for v2, string array (enum vector) for v3. All other generation logic is shared.
     * @param {Array} minutes - 分钟数组 / Minutes array.
     * @param {"v2"|"v3"} [version="v2"] - 目标协议版本 / Target protocol version.
     * @returns {Array} 摘要数组 / Summary array.
     */
    static Summary(minutes = [], version = "v2") {
        Console.info("☑️ Summary");
        const Summaries = [];
        const Length = Math.min(60, minutes.length);
        if (Length === 0) {
            Console.info("✅ Summary");
            return Summaries;
        }
        const isDebug = Console.logLevel === "DEBUG" || Console.logLevel === "ALL";
        const formatCondition = cond => (version === "v3" ? [cond] : cond);
        let Summary = {
            condition: formatCondition(minutes[0].summaryCondition),
            startTime: minutes[0].startTime,
            precipitationChance: minutes[0].precipitationChance,
            precipitationIntensity: minutes[0].precipitationIntensity,
            maxCondition: minutes[0].condition,
            clear: minutes[0].clear,
        };
        for (let i = 1; i < Length; i++) {
            const minute = minutes[i];
            const previousMinute = minutes[i - 1];
            if (minute.summaryCondition !== previousMinute.summaryCondition) {
                Summary.endTime = minute.startTime;
                if (isDebug) Console.debug(`Summaries[${i}]`, JSON.stringify({ ...previousMinute, ...Summary }, null, 2));
                Summaries.push({ ...Summary });

                Summary = {
                    condition: formatCondition(minute.summaryCondition),
                    startTime: minute.startTime,
                    precipitationChance: minute.precipitationChance,
                    precipitationIntensity: minute.precipitationIntensity,
                    maxCondition: minute.condition,
                    clear: minute.clear,
                };
            } else {
                Summary.precipitationChance = Math.max(Summary.precipitationChance, minute.precipitationChance);
                Summary.precipitationIntensity = Math.max(Summary.precipitationIntensity, minute.precipitationIntensity);
                if (Summary.precipitationIntensity === minute.precipitationIntensity) Summary.maxCondition = minute.condition;
            }
        }
        if (version === "v3") {
            delete Summary.endTime;
        } else {
            Summary.endTime = 0; // ⚠️WK2 空值写零，WK3 开放式末段省略 endTime
        }
        if (isDebug) Console.debug(`Summaries[${Length - 1}]`, JSON.stringify({ ...minutes[Length - 1], ...Summary }, null, 2));
        Summaries.push({ ...Summary });
        if (isDebug) Console.debug(`Summaries: ${JSON.stringify(Summaries, null, 2)}`);
        Console.info("✅ Summary");
        return Summaries;
    }

    static Condition(summaries = [], version = "v2") {
        Console.info("☑️ Condition");
        const Conditions = [];
        if (!summaries.length) {
            if (Console.logLevel === "DEBUG" || Console.logLevel === "ALL") Console.debug(`Conditions: ${JSON.stringify(Conditions, null, 2)}`);
            Console.info("✅ Condition");
            return Conditions;
        }

        // Summary() emits alternating clear/precipitation runs. Preserve the
        // previous empty result for unsupported direct callers that violate it.
        for (let i = 1; i < summaries.length; i++) {
            if (summaries[i - 1].clear === summaries[i].clear) {
                Console.warn("Condition", `Adjacent summaries have the same clear state at indexes ${i - 1} and ${i}`);
                if (Console.logLevel === "DEBUG" || Console.logLevel === "ALL") Console.debug(`Conditions: ${JSON.stringify(Conditions, null, 2)}`);
                Console.info("✅ Condition");
                return Conditions;
            }
        }

        for (let i = 0; i < summaries.length; i++) {
            const current = summaries[i];
            const next = summaries[i + 1];
            const afterNext = summaries[i + 2];

            if (current.clear) {
                if (!next) {
                    Conditions.push({
                        beginCondition: current.maxCondition,
                        endCondition: current.maxCondition,
                        forecastToken: "CLEAR",
                        parameters: [],
                        startTime: current.startTime,
                        ...(version === "v3" ? {} : { endTime: 0 }),
                    });
                } else if (afterNext) {
                    Conditions.push({
                        beginCondition: next.maxCondition,
                        endCondition: next.maxCondition,
                        forecastToken: "START_STOP",
                        parameters: [
                            { date: next.startTime, type: "FIRST_AT" },
                            { date: next.endTime, type: "SECOND_AT" },
                        ],
                        startTime: current.startTime,
                        endTime: current.endTime,
                    });
                } else {
                    Conditions.push({
                        beginCondition: next.maxCondition,
                        endCondition: next.maxCondition,
                        forecastToken: "START",
                        parameters: [{ date: next.startTime, type: "FIRST_AT" }],
                        startTime: current.startTime,
                        endTime: current.endTime,
                    });
                }
            } else if (!next) {
                Conditions.push({
                    beginCondition: current.maxCondition,
                    endCondition: current.maxCondition,
                    forecastToken: "CONSTANT",
                    parameters: [],
                    startTime: current.startTime,
                    ...(version === "v3" ? {} : { endTime: 0 }),
                });
            } else if (afterNext) {
                Conditions.push({
                    beginCondition: current.maxCondition,
                    endCondition: afterNext.maxCondition,
                    forecastToken: "STOP_START",
                    parameters: [
                        { date: current.endTime, type: "FIRST_AT" },
                        { date: afterNext.startTime, type: "SECOND_AT" },
                    ],
                    startTime: current.startTime,
                    endTime: current.endTime,
                });
            } else {
                Conditions.push({
                    beginCondition: current.maxCondition,
                    endCondition: current.maxCondition,
                    forecastToken: "STOP",
                    parameters: [{ date: current.endTime, type: "FIRST_AT" }],
                    startTime: current.startTime,
                    endTime: current.endTime,
                });
            }
        }
        // pinned WK2 schema 不认识的值会被 FlatBuffer 当成 0（CLEAR），因此整条条件必须跳过。
        // 先把真实 WK2 表没有的 Minute() 产出值按固定映射降级（见文件顶部 WK2_CONDITION_FALLBACK），
        // 再做过滤：否则末段 maxCondition 为 FLURRIES/HAIL 时，引用它的全部 Condition 会被滤空。
        const normalizedConditions = Conditions.map(condition => ({
            ...condition,
            beginCondition: WK2_CONDITION_FALLBACK[condition.beginCondition] ?? condition.beginCondition,
            endCondition: WK2_CONDITION_FALLBACK[condition.endCondition] ?? condition.endCondition,
        }));
        const safeConditions = normalizedConditions.filter(condition => {
            const supported = [condition.beginCondition, condition.endCondition].every(value => typeof WK2.ConditionType[value] === "number");
            if (!supported) Console.warn("Condition", `Unsupported ConditionType: ${condition.beginCondition}/${condition.endCondition}`);
            return supported;
        });
        if (Console.logLevel === "DEBUG" || Console.logLevel === "ALL") Console.debug(`Conditions: ${JSON.stringify(safeConditions, null, 2)}`);
        Console.info("✅ Condition");
        return safeConditions;
    }

    static ConvertPrecipitationIntensity(precipitationIntensity, units = "mmph") {
        //Console.info("☑️ ConvertPrecipitationIntensity");
        //Console.debug(`precipitationIntensity: ${precipitationIntensity}`, `units: ${units}`);
        const Range = ForecastNextHour.#Configs.Precipitation.Range[units];
        let perceivedPrecipitationIntensity = 0;

        if (precipitationIntensity === 0) {
            // 无降水
            perceivedPrecipitationIntensity = 0;
        } else if (precipitationIntensity > Range.NO[0] && precipitationIntensity < Range.NO[1]) {
            // 轻微降水，可能感知不到
            perceivedPrecipitationIntensity = 0; // 轻微降水通常感知不到
        } else if (units === "mmph" && precipitationIntensity >= Range.NO[1]) {
            const raw = 3 * (1 - Math.exp(-0.17117 * (precipitationIntensity ** 0.74272)));
            perceivedPrecipitationIntensity = Math.min(3, Math.max(0.1, raw));
        } else if (precipitationIntensity > Range.LIGHT[0] && precipitationIntensity <= Range.LIGHT[1]) {
            // 小雨，可以感知到；把 LIGHT 段映射到苹果天气可见区间 [0.1, 1.0]。
            // 旧的 [0, 1] 线性缩放会把 0.08–0.419mm/h 的有效小雨压进不可见区间（< 0.1），
            // 导致微雨/小雨时逐分钟卡片被苹果隐藏（上游 Issue 82）。
            const lightProgress = (precipitationIntensity - Range.LIGHT[0]) / (Range.LIGHT[1] - Range.LIGHT[0]);
            perceivedPrecipitationIntensity = Math.max(0.1, Number((0.1 + Math.min(0.9, lightProgress * 0.9)).toFixed(3)));
        } else if (precipitationIntensity > Range.MODERATE[0] && precipitationIntensity <= Range.MODERATE[1]) {
            // 中雨，明显感知
            // 根据强度计算感知强度，在1-2之间
            perceivedPrecipitationIntensity = 1 + Math.min(1, (precipitationIntensity - Range.MODERATE[0]) / (Range.MODERATE[1] - Range.MODERATE[0]));
        } else if (precipitationIntensity > Range.HEAVY[0]) {
            // 大雨，强烈感知
            // 根据强度计算感知强度，在2-3之间
            perceivedPrecipitationIntensity = 2 + Math.min(1, (precipitationIntensity - Range.HEAVY[0]) / (Range.HEAVY[1] - Range.HEAVY[0]));
        }

        // 使用Math.trunc保留一位小数（性能最快，截断不四舍五入）
        perceivedPrecipitationIntensity = Math.trunc(perceivedPrecipitationIntensity * 1000) / 1000;

        //Console.debug(`perceivedPrecipitationIntensity: ${perceivedPrecipitationIntensity}`);
        //Console.info(`✅ ConvertPrecipitationIntensity`);
        return perceivedPrecipitationIntensity;
    }
    /**
     * 当未来一小时全无有效降水、但刚停雨仍在 60 秒窗口内时，按苹果
     * [STOP, CLEAR] 协议结构原地构造停雨驻留段并重算 summary/condition：
     * 首分钟保留 1 分钟微弱收尾降水，产出 [STOP(FIRST_AT = t0 + 60), CLEAR]，
     * 与真实「还剩 1 分钟雨停」预报包同构。尾雨兜底同样走此路径。
     * @param {Object} forecastNextHour - 已含 minutes/summary 的逐分钟对象（原地修改）
     * @param {{ lastRainState?: { lastRainAt?: number, precipitationType?: string }, isTailDrizzle?: boolean, now?: number, version?: string }} options
     * @returns {{ applied: boolean, stage?: number, dwellEnd: number }}
     */
    static ApplyStopDwell(forecastNextHour, { lastRainState, isTailDrizzle = false, now, version = "v2" } = {}) {
        if (!forecastNextHour || !Array.isArray(forecastNextHour.minutes) || forecastNextHour.minutes.length === 0) {
            return { applied: false, dwellEnd: 0 };
        }
        const hasPrecipitation = Array.isArray(forecastNextHour.summary) && forecastNextHour.summary.some(item => item.clear === false);
        if (hasPrecipitation) return { applied: false, dwellEnd: 0 };

        const timeStamp = Number.isFinite(now) ? Math.floor(now) : Math.floor(Date.now() / 1000);
        const hasValidState = Boolean(lastRainState && Number.isFinite(lastRainState.lastRainAt));
        if (!isTailDrizzle && !hasValidState) return { applied: false, dwellEnd: 0 };

        const elapsed = hasValidState ? timeStamp - lastRainState.lastRainAt : 0;
        if (!isTailDrizzle && (elapsed < 0 || elapsed > ForecastNextHour.PostRainStage1Seconds)) {
            return { applied: false, dwellEnd: 0 };
        }

        const rawType = lastRainState?.precipitationType;
        const precipType = rawType === "SNOW" ? "SNOW" : rawType === "SLEET" || rawType === "HAIL" ? "SLEET" : "RAIN";
        const lightCondition = precipType === "SNOW" ? "FLURRIES" : precipType === "SLEET" ? "SLEET" : "DRIZZLE";

        const first = forecastNextHour.minutes[0];
        first.precipitationIntensity = 0.08;
        first.perceivedPrecipitationIntensity = 0.1;
        first.precipitationChance = Math.max(Number(first.precipitationChance) || 0, 40);
        first.condition = lightCondition;
        first.summaryCondition = precipType;
        first.clear = false;

        forecastNextHour.summary = ForecastNextHour.Summary(forecastNextHour.minutes, version);
        forecastNextHour.condition = ForecastNextHour.Condition(forecastNextHour.summary, version);
        return { applied: true, stage: 1, dwellEnd: timeStamp + ForecastNextHour.PostRainStage1Seconds };
    }
}
