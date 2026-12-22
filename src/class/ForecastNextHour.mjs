import { Console } from "@nsnanocat/util";
import Weather from "./Weather.mjs";

// 真实 WK2 schema（生产 @nsringo/weatherkit，第 15 轮记录）不含
// FLURRIES / POSSIBLE_FLURRIES / HAIL / POSSIBLE_HAIL；Minute() 在
// 轻雪/冰雹时仍会产出这些值。Condition() 末尾的 safeConditions 过滤
// 按本地 VALID_WK2_CONDITIONS 校验，末段 maxCondition 落在其中时，引用它的
// 全部 Condition 会被滤空（Summary 不受影响，造成 Summary 3 段、
// Condition vec(0)）。本地桩的 WK2 表比真实包丰富（含上述 4 项），
// 故此处按固定映射降级，不依赖协议包的 WK2 表：
// FLURRIES / POSSIBLE_FLURRIES → SNOW；HAIL → SLEET；POSSIBLE_HAIL → POSSIBLE_SLEET。
// 真实 WK2 ConditionType 表（第 15 轮记录）本地静态集合：Condition 输出只产出
// 经下方固定映射降级后的值，本地校验即可，不再静态依赖协议包。
const VALID_WK2_CONDITIONS = new Set(["CLEAR", "SLEET", "POSSIBLE_SLEET", "HEAVY_RAIN", "RAIN", "DRIZZLE", "POSSIBLE_DRIZZLE", "HEAVY_SNOW", "SNOW"]);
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

    // 动态两档有效期（与实况双端统一，防挂后台切回时实况先过期单独重拉错峰）：
    // 有降水或预告降水时 120 秒，与降水期 currentWeather 有效期完全一致；
    // 全程无雨 300 秒（5 分钟，与晴天实况对齐，工程值）：无雨转雨时 iOS
    // 最多 5 分钟主动重拉逐分钟，不再等满 1 小时。
    // 旧 838 秒已废弃：国内长沙实测第 12 分钟 UI 已隐藏卡片，但 weatherd 见未过期
    // 拒绝发刷新请求。Minutely() 按 summary 是否含有效降水动态选档，
    // 并以 forecastEnd 封顶（有效期不超过分钟预报本身的覆盖终点）。
    static ExpirationInterval = 2 * 60;
    static ClearExpirationInterval = 5 * 60;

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
        // 英文键一律小写，ResolvePrecipitationType 匹配前先 toLowerCase；
        // drizzle/flurries 归入基础相态 RAIN/SNOW，轻档由 Minute() 按感知强度分出
        // DRIZZLE/FLURRIES，与中文「小雨/小雪」不入本表、只靠「雨/雪」命中的口径一致。
        PrecipitationType: {
            晴朗: "CLEAR",
            雨夹雪: "SLEET",
            sleet: "SLEET",
            hail: "HAIL",
            drizzle: "RAIN",
            flurries: "SNOW",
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

    // 静态常量提升：词表条目、否定模式、相态曲线与文案归一表只构造一次，
    // 逐分钟/逐调用不再重复 Object.entries 与字面量分配；均为只读使用。
    // 全局正则经 String.replace 使用时 lastIndex 自动归零，可安全复用。
    static #WeatherConditionEntries = Object.entries(ForecastNextHour.#Configs.WeatherCondition);
    static #PrecipitationTypeEntries = Object.entries(ForecastNextHour.#Configs.PrecipitationType);
    static #NegationPatterns = [
        /(?:不会(?:下|有)|无|没有)降?[雨雪水冰雹]+/g,
        /\b(?:no|never|without|free\s+of|not\s+expecting|not)\s+(?:more\s+)?(?:rain|snow|sleet|hail|drizzle|flurries|precipitation|raining|snowing)\b/g,
        /\b(?:won't|will not|isn't|is not|aren't|are not|don't|doesn't|do not|does not)\s+(?:be\s+)?(?:rain|snow|sleet|hail|drizzle|flurries|precipitation|raining|snowing)\b/g,
        /\b(?:rain|snow|sleet|hail|drizzle|flurries)[-\s]?free\b/g,
    ];
    static #PhaseCurve = {
        RAIN: { multiplier: 1.0, minThreshold: 0.08 },
        SNOW: { multiplier: 3.35, minThreshold: 0.08 },
        SLEET: { multiplier: 1.75, minThreshold: 0.08 },
        HAIL: { multiplier: 1.5, minThreshold: 0.08 },
    };
    static #ConditionTextNormalize = { DRIZZLE: "RAIN", HEAVY_RAIN: "RAIN", POSSIBLE_DRIZZLE: "RAIN", POSSIBLE_RAIN: "RAIN", FLURRIES: "SNOW", HEAVY_SNOW: "SNOW", POSSIBLE_FLURRIES: "SNOW", POSSIBLE_SNOW: "SNOW" };

    static WeatherCondition(sentence) {
        Console.info("☑️ WeatherCondition", `sentence: ${sentence}`);
        // 完整短语排在通用词前，首次命中即可，避免“雨夹雪”又被“雪”覆盖。
        const weatherCondition = ForecastNextHour.#WeatherConditionEntries.find(([key]) => String(sentence ?? "").includes(key))?.[1] ?? "CLEAR";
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
        // 英文大小写不敏感：先整体小写（中文不受影响），再剥离中英文否定短语，
        // 避免 "No rain" / "won't snow" 被误判为降水；三级相态判定顺序不变。
        // 裁决形式 no/without/free of/not expecting 为主干；保留第 82 轮已验证的 never/not/no more 覆盖。
        // "not only rain" 中 not 后接 only 不命中、"rain will stop" 无前置否定，均不剥离。
        let normalizedSentence = String(sentence ?? "").toLowerCase();
        for (const pattern of ForecastNextHour.#NegationPatterns) normalizedSentence = normalizedSentence.replace(pattern, "");
        const explicitType = ForecastNextHour.#PrecipitationTypeEntries.find(([key]) => normalizedSentence.includes(key))?.[1];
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

    // 相态归一化：把 skycon / conditionCode / 和风 type / 中文文案统一到
    // RAIN / SNOW / SLEET / HAIL 四类，供分相态雨强曲线选取乘数与归零下限。
    // 顺序要点：雨夹雪/冻雨先于雪判定，避免含「雪」被误判 SNOW。
    static NormalizePrecipitationType(rawType) {
        const normalized = String(rawType ?? "").trim().toUpperCase();
        if (!normalized) return "RAIN";
        if (normalized.includes("雨夹雪") || normalized.includes("冻雨") || normalized.includes("SLEET") || normalized.includes("FREEZING") || normalized === "MIXED" || normalized === "POSSIBLE_MIXED") return "SLEET";
        if (normalized.includes("冰雹") || normalized.includes("HAIL")) return "HAIL";
        if (normalized.includes("雪") || normalized.includes("SNOW") || normalized.includes("FLURR") || normalized.includes("BLIZZARD")) return "SNOW";
        return "RAIN";
    }

    static Minute(minutes = [], description = "", units = "mmph", context = {}) {
        Console.info("☑️ Minute");
        let precipitationType = ForecastNextHour.ResolvePrecipitationType(description, context);
        // 描述未指明降水类型（如仅含“降水”、或无描述）时，若分钟数组里存在
        // 有效非零降水，不得回退为 CLEAR，否则 summary 会写 CLEAR、卡片被隐藏；
        // 相态同样依次继承实况 skycon、按气温兜底，最后回退 RAIN。
        if (precipitationType === "CLEAR" && minutes.some(minute => Number.isFinite(minute?.precipitationIntensity) && minute.precipitationIntensity > 0)) {
            precipitationType =
                ForecastNextHour.#SkyconPrecipitationType(context?.skycon) ?? ForecastNextHour.#TemperaturePrecipitationType(context?.temperature) ?? "RAIN";
        }
        // refer: https://docs.caiyunapp.com/weather-api/v2/v2.6/tables/precip.html

        minutes = minutes.map((rawMinute, i) => {
            const minute = rawMinute ?? {};
            // 单分钟相态（和风 minutely.type）优先于整段判定；无则用三级判定结果。
            const minutePhase = minute.precipitationType ? ForecastNextHour.NormalizePrecipitationType(minute.precipitationType) : precipitationType;
            // 根据precipitationIntensity与相态来猜测生成perceivedPrecipitationIntensity
            minute.precipitationIntensity = Number.isFinite(minute.precipitationIntensity) ? Math.trunc(minute.precipitationIntensity * 1000000) / 1000000 : 0;
            if (!Number.isFinite(minute.precipitationChance)) minute.precipitationChance = 0;
            minute.perceivedPrecipitationIntensity = ForecastNextHour.ConvertPrecipitationIntensity(minute.precipitationIntensity, units, minutePhase);
            // 然后根据perceivedPrecipitationIntensity和precipitationChance来猜测生成condition和summaryCondition
            if (minute.perceivedPrecipitationIntensity > 2) {
                // 大雨，强烈感知
                switch (minutePhase) {
                    case "RAIN":
                        minute.condition = "HEAVY_RAIN";
                        break;
                    case "SNOW":
                        minute.condition = "HEAVY_SNOW";
                        break;
                    default:
                        minute.condition = minutePhase;
                        break;
                }

                minute.summaryCondition = minutePhase;
                minute.clear = false;
            } else if (minute.perceivedPrecipitationIntensity > 1) {
                // 中雨，明显感知
                switch (minutePhase) {
                    case "RAIN":
                        minute.condition = "RAIN";
                        break;
                    case "SNOW":
                        minute.condition = "SNOW";
                        break;
                    default:
                        minute.condition = minutePhase;
                        break;
                }
                minute.summaryCondition = minutePhase;
                minute.clear = false;
            } else if (minute.perceivedPrecipitationIntensity >= 0.1) {
                // ❓ perceivedPrecipitationIntensity 小于 0.1, 苹果天气显示为无降水；
                // 边界值 0.1 已属可见轻雨（LIGHT 段下限即 0.1），须落入 DRIZZLE 而非隐藏。
                // 小雨，可以感知到
                switch (minutePhase) {
                    case "RAIN":
                        minute.condition = "DRIZZLE";
                        break;
                    case "SNOW":
                        minute.condition = "FLURRIES";
                        break;
                    default:
                        minute.condition = minutePhase;
                        break;
                }
                minute.summaryCondition = minutePhase;
                minute.clear = false;
            } else if (minute.perceivedPrecipitationIntensity > 0) {
                // 可能降水
                switch (minutePhase) {
                    case "RAIN":
                        minute.condition = "POSSIBLE_DRIZZLE";
                        break;
                    case "SNOW":
                        minute.condition = "POSSIBLE_FLURRIES";
                        break;
                    default:
                        minute.condition = `POSSIBLE_${minutePhase}`;
                        break;
                }
                minute.summaryCondition = minutePhase;
                minute.clear = false;
            } else {
                minute.condition = "CLEAR";
                minute.summaryCondition = "CLEAR";
                minute.clear = true;
            }
            delete minute.precipitationType;
            //Console.debug(`minutes[${i}]`, JSON.stringify(minute, null, 2));
            return minute;
        });

        Console.info("✅ Minute");
        return minutes;
    }

    /**
     * 逐分钟极轻度防抖：仅连续降水段内部 3 点轻平滑柱高（用户裁决不做
     * 1 分钟毛刺填坑/消孤峰）。不移动起雨/停雨边界，
     * 不削平中大雨峰值分档。Minute() 之后、Summary() 之前调用。
     */
    static SmoothMinutes(minutes = []) {
        if (!Array.isArray(minutes) || minutes.length < 3) return minutes;

        // 连续降水段内部 3 点轻度加权平滑（[0.25, 0.5, 0.25]，不改变起止边界）；
        // 平滑结果跨越 condition 分档（>2 / >1 / >=0.1）时保留原值，不削平中大雨峰值。
        for (const minute of minutes) if (minute && typeof minute === "object" && !Number.isFinite(minute.perceivedPrecipitationIntensity)) minute.perceivedPrecipitationIntensity = 0;
        const band = value => (value > 2 ? 3 : value > 1 ? 2 : value >= 0.1 ? 1 : 0);
        const smoothed = minutes.map(m => m?.perceivedPrecipitationIntensity);
        for (let i = 1; i < minutes.length - 1; i++) {
            if (minutes[i - 1] && minutes[i] && minutes[i + 1] && !minutes[i - 1].clear && !minutes[i].clear && !minutes[i + 1].clear) {
                const val = 0.25 * minutes[i - 1].perceivedPrecipitationIntensity + 0.5 * minutes[i].perceivedPrecipitationIntensity + 0.25 * minutes[i + 1].perceivedPrecipitationIntensity;
                const candidate = Math.trunc(Math.min(3, Math.max(0.1, val)) * 1000) / 1000;
                if (band(candidate) === band(minutes[i].perceivedPrecipitationIntensity)) smoothed[i] = candidate;
            }
        }
        for (let i = 1; i < minutes.length - 1; i++) {
            if (minutes[i] && typeof minutes[i] === "object") minutes[i].perceivedPrecipitationIntensity = smoothed[i];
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
    // 裁掉已结束的分钟（startTime+60<=nowSec）：缓存命中且 server_time 落后时，
    // 已过去分钟不得进入 Summary 切片误报当前降水；进行中的当前分钟保留。
    static TrimPastMinutes(minutes = [], nowSec = Math.floor(Date.now() / 1000)) {
        if (!Array.isArray(minutes)) return [];
        return minutes.filter(minute => Number(minute?.startTime) + 60 > nowSec);
    }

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
        const finiteOrZero = value => (Number.isFinite(value) ? value : 0);
        let Summary = {
            condition: formatCondition(minutes[0].summaryCondition),
            startTime: minutes[0].startTime,
            precipitationChance: finiteOrZero(minutes[0].precipitationChance),
            precipitationIntensity: finiteOrZero(minutes[0].precipitationIntensity),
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
                    precipitationChance: finiteOrZero(minute.precipitationChance),
                    precipitationIntensity: finiteOrZero(minute.precipitationIntensity),
                    maxCondition: minute.condition,
                    clear: minute.clear,
                };
            } else {
                Summary.precipitationChance = Math.max(Summary.precipitationChance, finiteOrZero(minute.precipitationChance));
                Summary.precipitationIntensity = Math.max(Summary.precipitationIntensity, finiteOrZero(minute.precipitationIntensity));
                if (Summary.precipitationIntensity === finiteOrZero(minute.precipitationIntensity)) Summary.maxCondition = minute.condition;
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

        // 相邻同 clear 段（多相态降水 RAIN→SLEET→SNOW）先合并再生成，
        // 避免整张逐分钟卡片因段序不交替而消失；合并保留首段起点与
        // 强度最大段的 maxCondition，终点取末段。
        const mergedSummaries = [];
        for (const summary of summaries) {
            const last = mergedSummaries.at(-1);
            if (!last || last.clear !== summary.clear) {
                mergedSummaries.push({ ...summary });
                continue;
            }
            if (Number.isFinite(summary.precipitationIntensity) && (!Number.isFinite(last.precipitationIntensity) || summary.precipitationIntensity > last.precipitationIntensity)) {
                last.maxCondition = summary.maxCondition;
                last.precipitationIntensity = summary.precipitationIntensity;
            }
            if (Number.isFinite(summary.precipitationChance)) last.precipitationChance = Math.max(Number.isFinite(last.precipitationChance) ? last.precipitationChance : 0, summary.precipitationChance);
            if (summary.endTime !== undefined) last.endTime = summary.endTime;
            else delete last.endTime;
        }

        for (let i = 0; i < mergedSummaries.length; i++) {
            const current = mergedSummaries[i];
            const next = mergedSummaries[i + 1];
            const afterNext = mergedSummaries[i + 2];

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
        // 卡片文案雨/雪系统一为 RAIN/SNOW：柱高由 perceived 表达强弱，文案不具体分级，
        // 避免峰值刚过线即渲染为暴雨/毛毛雨/大雪/小雪与柱高割裂。仅 Condition 输出层归一，
        // minutes 的 condition 与 perceived 不动，冻雨/雨夹雪/冰雹保持原样。
        const normalizedConditions = Conditions.map(condition => {
            const begin = ForecastNextHour.#ConditionTextNormalize[condition.beginCondition] ?? condition.beginCondition;
            const end = ForecastNextHour.#ConditionTextNormalize[condition.endCondition] ?? condition.endCondition;
            return {
                ...condition,
                beginCondition: WK2_CONDITION_FALLBACK[begin] ?? begin,
                endCondition: WK2_CONDITION_FALLBACK[end] ?? end,
            };
        });
        const safeConditions = normalizedConditions.filter(condition => {
            const supported = [condition.beginCondition, condition.endCondition].every(value => VALID_WK2_CONDITIONS.has(value));
            if (!supported) Console.warn("Condition", `Unsupported ConditionType: ${condition.beginCondition}/${condition.endCondition}`);
            return supported;
        });
        if (Console.logLevel === "DEBUG" || Console.logLevel === "ALL") Console.debug(`Conditions: ${JSON.stringify(safeConditions, null, 2)}`);
        Console.info("✅ Condition");
        return safeConditions;
    }

    static ConvertPrecipitationIntensity(precipitationIntensity, units = "mmph", precipitationType = "RAIN") {
        //Console.info("☑️ ConvertPrecipitationIntensity");
        //Console.debug(`precipitationIntensity: ${precipitationIntensity}`, `units: ${units}`);
        // 入口防 NaN/负值/无穷大，未知 units 回退 mmph 口径，避免 Range 为 undefined 抛错。
        if (!Number.isFinite(precipitationIntensity) || precipitationIntensity <= 0) return 0;
        // caiyun_mmph：彩云降水强度雨雪共用同一标尺，全相态 multiplier=1.0；
        // 默认 mmph 为液态水当量口径，按相态乘数放大，保持不变。
        const isCaiyunMmph = units === "caiyun_mmph";
        const effectiveUnits = isCaiyunMmph ? "mmph" : Object.hasOwn(ForecastNextHour.#Configs.Precipitation.Range, units) ? units : "mmph";
        const Range = ForecastNextHour.#Configs.Precipitation.Range[effectiveUnits];
        let perceivedPrecipitationIntensity = 0;

        if (effectiveUnits !== "mmph" && precipitationIntensity > Range.NO[0] && precipitationIntensity < Range.NO[1]) {
            // 轻微降水，可能感知不到
            perceivedPrecipitationIntensity = 0; // 轻微降水通常感知不到
        } else if (effectiveUnits === "mmph") {
            // 雨强换算曲线：Weibull a=0.14430079、b=0.83622721，
            // 按彩云 v2.6 官方分档校准（3.44 mm/h = 1.0、11.33 mm/h = 2.0、
            // 51.30 mm/h ≈ 2.938），避免国内彩云 mm/h 在苹果美区原厂低阈值
            // 曲线下柱高虚高。SNOW/SLEET/HAIL 以等效乘数 k 放大强度后共用
            // 同一核；全相态统一归零下限 0.08 mm/h，严格小于 0.08 返回 0。
            // 不做 0.1 下限钳制：0.08 mm/h RAIN 原始值 0.052 须原样保留，
            // 下游按 0 < perceived < 0.1 判 POSSIBLE_DRIZZLE。
            // 不引入 precipitationChance 门控（彩云概率为粗粒度桶，会误杀阵雨）。
            const phaseConfig = ForecastNextHour.#PhaseCurve[ForecastNextHour.NormalizePrecipitationType(precipitationType)];
            const multiplier = isCaiyunMmph ? 1.0 : phaseConfig.multiplier;
            const minThreshold = phaseConfig.minThreshold;
            if (precipitationIntensity >= minThreshold) {
                const raw = 3 * (1 - Math.exp(-0.14430079 * ((precipitationIntensity * multiplier) ** 0.83622721)));
                // 三位小数四舍五入，上限钳制 3。
                return Math.round(Math.min(3, raw) * 1000) / 1000;
            }
            return 0;
        } else if (precipitationIntensity >= Range.LIGHT[0] && precipitationIntensity <= Range.LIGHT[1]) {
            // LIGHT 下限含边界：radar=0.031 / precipitation=0.01 恰等于 NO 上限，
            // 用 > 会漏档落回 0；>= 时 lightProgress=0，感知强度取可见下限 0.1。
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

}
