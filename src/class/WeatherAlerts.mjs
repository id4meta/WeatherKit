import { Console } from "@nsnanocat/util";

// 通用 phenomenon 不作事件证据（评分时只读，模块级复用免逐对分配）。
const GENERIC_PHENOMENA = new Set(["met", "other", "unknown", "weather"]);

// 中英气象预警常见同义词规范化表：仅用于事件匹配辅助打分，不修改任何输出文案。
const ALERT_EVENT_CANONICAL_PATTERNS = [
    ["thunderstorm_gale", /雷雨大风|雷暴大风|thunderstormsandstrongwinds|thundergust|thunderstormgale|squall/],
    ["thunderstorm", /雷电|雷暴|lightning|thunderstorm/],
    ["gale", /大风|狂风|劲风|gale|strongwind|highwind/],
    ["rainstorm", /暴雨|大暴雨|特大暴雨|rainstorm|heavyrain|torrentialrain/],
    ["typhoon", /台风|热带气旋|热带风暴|typhoon|tropicalcyclone|tropicalstorm/],
    ["hail", /冰雹|hail/],
    ["heavy_fog", /大雾|浓雾|强浓雾|特强浓雾|heavyfog|densefog|fog/],
    ["haze", /霾|灰霾|haze/],
    ["high_temperature", /高温|酷热|hightemperature|heatwave|extremeheat/],
    ["cold_wave", /寒潮|寒冷|强降温|coldwave|coldspell/],
    ["frost", /霜冻|frost/],
    ["road_icing", /道路结冰|路面结冰|roadicing|blackice/],
    ["blizzard", /暴雪|大暴雪|blizzard|heavysnow|snowstorm/],
    ["sandstorm", /沙尘暴|扬沙|浮尘|sandstorm|duststorm/],
    ["forest_fire", /森林火险|森林草原火险|火险|forestfire|wildfire|firedanger/],
    ["drought", /干旱|drought/],
    ["flash_flood", /山洪|flashflood/],
    ["geological", /地质灾害|泥石流|滑坡|geological|landslide/],
    ["low_temperature", /低温|lowtemperature/],
    ["severe_convection", /强对流|severeconvection/],
    ["dry_hot_wind", /干热风|dryhotwind/],
];

/**
 * 从来源页面提取的预警记录。
 * Alert record extracted from a source page.
 * @typedef {{
 *     areaId?: string,
 *     areaName?: string,
 *     certainty?: string,
 *     description: string,
 *     effectiveTime?: string,
 *     eventEndTime?: string,
 *     eventOnsetTime?: string,
 *     expireTime?: string,
 *     guidelines: string[],
 *     identifier?: string,
 *     importance?: string,
 *     issuedTime: string,
 *     message: string,
 *     eventName?: string,
 *     phenomenon?: string,
 *     responses?: string[],
 *     reportedAt: string,
 *     significance?: string,
 *     source?: string,
 *     severity: "unknown" | "extreme" | "severe" | "moderate" | "minor",
 *     standard: string,
 *     token?: string,
 *     urgency?: string,
 * }} ExtractedWeatherAlert
 */

/**
 * 从来源页面提取的预警集合。
 * Alert collection extracted from a source page.
 * @typedef {{
 *     alerts: ExtractedWeatherAlert[],
 *     areaName: string,
 *     source: string,
 * }} ExtractedWeatherAlerts
 */

/**
 * WeatherAlert 构造上下文。
 * WeatherAlert construction context.
 * @typedef {{
 *     attributionUrl: URL | string,
 *     countryCode?: string,
 *     eventSource?: string,
 *     identifier: string,
 *     language: string,
 * }} WeatherAlertContext
 */

/**
 * WeatherKit REST WeatherAlert。
 * WeatherKit REST WeatherAlert.
 * @typedef {{
 *     areaId?: string,
 *     areaName?: string,
 *     attributionURL: string,
 *     certainty: string,
 *     countryCode: string,
 *     description: string,
 *     detailsUrl: string,
 *     effectiveTime: string,
 *     eventEndTime?: string,
 *     eventOnsetTime?: string,
 *     eventSource: string,
 *     expireTime: string,
 *     id: string,
 *     importance?: string,
 *     issuedTime: string,
 *     reportedAt: string,
 *     messages: Array<{language: string, text: string}>,
 *     name: "WeatherAlert",
 *     precedence: number,
 *     phenomenon?: string,
 *     responses: string[],
 *     significance?: string,
 *     severity: string,
 *     source: string,
 *     token?: string,
 *     urgency: string,
 * }} WeatherAlert
 */

/**
 * WeatherKit REST WeatherAlert 集合转换器。
 * WeatherKit REST WeatherAlert collection converter.
 */
export default class WeatherAlerts {
    /**
     * 将新的来源预警数组合并到原始 Apple 预警数组。
     * Merge new source alerts into the original Apple alert array.
     * 来源完整标题优先；其他字段只补空值 / unknown，不改 url，也不新增 alert。
     * Prefer the complete provider title; only fill empty / unknown values for other fields without changing URLs or adding alerts.
     * @param {array} to - 原始 Apple 预警数组
     * @param {array} from - 新的来源预警数组
     * @returns {array} 原始 Apple 预警数组
     */
    static mergeAlerts(to = [], from = []) {
        if (!Array.isArray(to) || !Array.isArray(from)) return to;
        if (!to.length || !from.length) return to;
        WeatherAlerts.#LogMergeAlertsStart(to, from);
        // PERF-8：来源侧匹配文本只预规范化一次，Apple 侧每条只规范化一次，
        // 评分语义（字段、权重、eventScore 门槛）与逐对规范化完全一致。
        const normalizedSourceAlerts = from.map(sourceAlert => WeatherAlerts.#NormalizeAlertMatchFields(sourceAlert));
        const normalizedAppleAlerts = to.map(appleAlert => WeatherAlerts.#NormalizeAlertMatchFields(appleAlert));
        // 全局最优分配：全对计算分数后按总分降序 1 对 1 指派，避免贪心顺序错配
        // （同灾种多级预警时先到者抢走更匹配的来源）。
        const pairs = [];
        for (let appleAlertIndex = 0; appleAlertIndex < to.length; appleAlertIndex++) {
            for (let sourceAlertIndex = 0; sourceAlertIndex < from.length; sourceAlertIndex++) {
                const { eventScore, totalScore } = WeatherAlerts.#ScoreSourceAlertBreakdown(normalizedAppleAlerts[appleAlertIndex], normalizedSourceAlerts[sourceAlertIndex]);
                if (eventScore >= 30) pairs.push({ appleAlertIndex, sourceAlertIndex, totalScore });
            }
        }
        pairs.sort((a, b) => b.totalScore - a.totalScore || a.appleAlertIndex - b.appleAlertIndex || a.sourceAlertIndex - b.sourceAlertIndex);
        const assignment = new Map();
        const usedSourceAlertIndexes = new Set();
        for (const pair of pairs) {
            if (assignment.has(pair.appleAlertIndex) || usedSourceAlertIndexes.has(pair.sourceAlertIndex)) continue;
            assignment.set(pair.appleAlertIndex, pair.sourceAlertIndex);
            usedSourceAlertIndexes.add(pair.sourceAlertIndex);
        }
        for (let appleAlertIndex = 0; appleAlertIndex < to.length; appleAlertIndex++) {
            const appleAlert = to[appleAlertIndex];
            const sourceAlertIndex = assignment.get(appleAlertIndex) ?? -1;
            WeatherAlerts.#LogMergeAlertMatch(appleAlert, from, normalizedAppleAlerts[appleAlertIndex], normalizedSourceAlerts, new Set([...usedSourceAlertIndexes].filter(index => index !== sourceAlertIndex)), appleAlertIndex, sourceAlertIndex);
            if (!appleAlert || sourceAlertIndex < 0 || !from[sourceAlertIndex]) {
                WeatherAlerts.#LogMergeAlertSkip(appleAlertIndex);
                continue;
            }
            WeatherAlerts.#FillAlert(appleAlert, from[sourceAlertIndex], appleAlertIndex, sourceAlertIndex);
        }

        return to;
    }

    static #IsPlaceholderExpireTime(value) {
        if (value == null || value === "") return false;
        // 毫秒时间戳（>=1e12）与秒时间戳分别比对 9999 占位阈值，合法毫秒值不误杀。
        const numeric = typeof value === "number" ? value : /^\d+(\.\d+)?$/.test(String(value).trim()) ? Number(value) : NaN;
        if (typeof value === "number" || Number.isFinite(numeric)) {
            if (!Number.isFinite(numeric)) return true;
            return Math.abs(numeric) >= 1e12 ? numeric >= 253370764800000 : numeric >= 253370764800;
        }
        const text = String(value).trim();
        if (!text) return false;
        if (text.startsWith("9999-12-31") || text.startsWith("+010000") || text.startsWith("10000-")) return true;
        const ms = Date.parse(text);
        if (Number.isNaN(ms)) return false;
        return new Date(ms).getUTCFullYear() >= 9999;
    }

    static #FillAlert(appleAlert, sourceAlert, appleAlertIndex, sourceAlertIndex) {
        let before;
        if (WeatherAlerts.#IsDebug()) before = WeatherAlerts.#WeatherAlertDebugSnapshot(appleAlert, appleAlertIndex);
        const sourceExpireTime = WeatherAlerts.#IsPlaceholderExpireTime(sourceAlert.expireTime) ? undefined : sourceAlert.expireTime;
        const appleExpireTime = WeatherAlerts.#IsPlaceholderExpireTime(appleAlert?.expireTime) ? undefined : appleAlert?.expireTime;
        const sourceEventEndTime = WeatherAlerts.#IsPlaceholderExpireTime(sourceAlert.eventEndTime) ? undefined : sourceAlert.eventEndTime;
        WeatherAlerts.#FillText(appleAlert, "areaId", sourceAlert.areaId);
        WeatherAlerts.#FillText(appleAlert, "areaName", sourceAlert.areaName);
        WeatherAlerts.#FillTime(appleAlert, "effectiveTime", sourceAlert.effectiveTime ?? sourceAlert.issuedTime);
        WeatherAlerts.#FillTime(appleAlert, "eventOnsetTime", sourceAlert.eventOnsetTime ?? sourceAlert.effectiveTime ?? sourceAlert.issuedTime ?? appleAlert.effectiveTime ?? appleAlert.issuedTime);
        WeatherAlerts.#FillTime(appleAlert, "eventEndTime", sourceEventEndTime ?? sourceExpireTime ?? appleExpireTime, true);
        WeatherAlerts.#FillTime(appleAlert, "expireTime", sourceExpireTime ?? sourceEventEndTime, true);
        WeatherAlerts.#FillTime(appleAlert, "issuedTime", sourceAlert.issuedTime ?? sourceAlert.effectiveTime);
        WeatherAlerts.#FillDescription(appleAlert, sourceAlert);
        WeatherAlerts.#FillText(appleAlert, "source", sourceAlert.source);
        WeatherAlerts.#FillEnum(appleAlert, "phenomenon", sourceAlert.phenomenon);
        WeatherAlerts.#FillText(appleAlert, "token", sourceAlert.token);
        WeatherAlerts.#FillResponses(appleAlert, sourceAlert);
        WeatherAlerts.#FillFlatBufferEnum(appleAlert, "severity", sourceAlert.severity, ["UNKNOWN"]);
        WeatherAlerts.#FillFlatBufferEnum(appleAlert, "certainty", sourceAlert.certainty);
        WeatherAlerts.#FillFlatBufferEnum(appleAlert, "importance", sourceAlert.importance || WeatherAlerts.#ImportanceFromSeverity(sourceAlert.severity));
        WeatherAlerts.#FillFlatBufferEnum(appleAlert, "significance", sourceAlert.significance);
        WeatherAlerts.#FillFlatBufferEnum(appleAlert, "urgency", sourceAlert.urgency);
        if (before) WeatherAlerts.#LogMergeAlertPatch(before, appleAlert, appleAlertIndex, sourceAlertIndex);
    }

    static #ToUnixSeconds(value) {
        if (value == null || value === "") return undefined;
        const numeric = typeof value === "number" ? value : /^\d+(\.\d+)?$/.test(String(value).trim()) ? Number(value) : NaN;
        if (Number.isFinite(numeric)) return Math.abs(numeric) >= 1e12 ? Math.trunc(numeric / 1000) : numeric;
        if (typeof value === "number") return undefined;
        const time = new Date(value).getTime();
        return Number.isNaN(time) ? undefined : Math.trunc(time / 1000);
    }

    static #FillText(appleAlert, key, sourceValue) {
        if (String(appleAlert?.[key] ?? "").trim()) return;
        const value = String(sourceValue ?? "").trim();
        if (value) appleAlert[key] = value;
    }

    static #FillDescription(appleAlert, sourceAlert) {
        const sourceTitle = String(sourceAlert?.description ?? "").trim();
        const value = WeatherAlerts.#NormalizeWeatherAlertTitle(sourceAlert?.description, sourceAlert?.eventName);
        if (!value) return;
        const current = String(appleAlert?.description ?? "").trim();
        if (sourceTitle || !current || current.toLowerCase() === "other" || current.toLowerCase() === "unknown") appleAlert.description = value;
    }

    static #FillEnum(appleAlert, key, sourceValue, fallbackValues = ["unknown", "Other"]) {
        const current = String(appleAlert?.[key] ?? "").trim();
        const currentFallback = fallbackValues.some(value => current.toLowerCase() === String(value).toLowerCase());
        if (current && !currentFallback) return;
        const value = String(sourceValue ?? "").trim();
        if (value) appleAlert[key] = value;
    }

    static #FillFlatBufferEnum(appleAlert, key, sourceValue, fallbackValues = ["UNKNOWN"]) {
        const value = WeatherAlerts.#FlatBufferWeatherAlertEnum(key, sourceValue);
        if (value) WeatherAlerts.#FillEnum(appleAlert, key, value, fallbackValues);
    }

    // replacePlaceholder 仅用于 expireTime/eventEndTime：Apple 侧占位远期时间
    // （9999 年）视为缺失，允许来源真实时间覆盖；真实时间仍只补不改。
    static #FillTime(appleAlert, key, sourceValue, replacePlaceholder = false) {
        const current = appleAlert?.[key];
        if (current && !(replacePlaceholder && WeatherAlerts.#IsPlaceholderExpireTime(current))) return;
        const value = WeatherAlerts.#ToUnixSeconds(sourceValue);
        if (value !== undefined) appleAlert[key] = value;
    }

    static #FillResponses(appleAlert, sourceAlert) {
        if (Array.isArray(appleAlert?.responses) && appleAlert.responses.length) return;
        const responses = WeatherAlerts.#BuildFlatBufferResponses(sourceAlert.guidelines, sourceAlert.responses);
        if (responses.length) appleAlert.responses = responses;
    }

    static #BuildFlatBufferResponses(guidelines, preferredResponses = []) {
        const responses = [];
        for (const response of WeatherAlerts.#BuildResponses(guidelines, preferredResponses)) {
            const value = WeatherAlerts.#FlatBufferWeatherAlertEnum("responses", response);
            if (value && !responses.includes(value)) responses.push(value);
        }
        return responses;
    }

    static #IsDebug() {
        return Console.logLevel === "DEBUG" || Console.logLevel === "ALL";
    }

    static #LogMergeAlertsStart(to, from) {
        if (!WeatherAlerts.#IsDebug()) return;
        if (Console.logLevel === "DEBUG" || Console.logLevel === "ALL") {
            Console.debug(
                "mergeAlerts",
                `appleAlertCount: ${to.length}`,
                `sourceAlertCount: ${from.length}`,
                `appleAlerts: ${JSON.stringify(
                    to.map((alert, index) => WeatherAlerts.#WeatherAlertDebugSnapshot(alert, index)),
                    null,
                    2,
                )}`,
                `sourceAlerts: ${JSON.stringify(
                    from.map((alert, index) => WeatherAlerts.#WeatherAlertDebugSnapshot(alert, index)),
                    null,
                    2,
                )}`,
            );
        }
    }

    static #LogMergeAlertMatch(appleAlert, sourceAlerts, normalizedAppleAlert, normalizedSourceAlerts, usedSourceAlertIndexes, appleAlertIndex, sourceAlertIndex) {
        if (!WeatherAlerts.#IsDebug()) return;
        const candidates = WeatherAlerts.#SourceAlertCandidates(sourceAlerts, normalizedAppleAlert, normalizedSourceAlerts, usedSourceAlertIndexes);
        if (Console.logLevel === "DEBUG" || Console.logLevel === "ALL") {
            Console.debug(
                "mergeAlerts",
                `appleAlertIndex: ${appleAlertIndex}`,
                `selectedSourceAlertIndex: ${sourceAlertIndex}`,
                `selectedScore: ${candidates.find(candidate => candidate.index === sourceAlertIndex)?.score ?? 0}`,
                `candidates: ${JSON.stringify(candidates, null, 2)}`,
                `appleAlert: ${JSON.stringify(WeatherAlerts.#WeatherAlertDebugSnapshot(appleAlert, appleAlertIndex), null, 2)}`,
                `sourceAlert: ${JSON.stringify(sourceAlertIndex >= 0 ? WeatherAlerts.#WeatherAlertDebugSnapshot(sourceAlerts[sourceAlertIndex], sourceAlertIndex) : undefined, null, 2)}`,
            );
        }
    }

    static #LogMergeAlertSkip(appleAlertIndex) {
        if (!WeatherAlerts.#IsDebug()) return;
        Console.debug("mergeAlerts", `appleAlertIndex: ${appleAlertIndex}`, "skip: no matched source alert");
    }

    static #LogMergeAlertPatch(before, appleAlert, appleAlertIndex, sourceAlertIndex) {
        if (!WeatherAlerts.#IsDebug()) return;
        const after = WeatherAlerts.#WeatherAlertDebugSnapshot(appleAlert, appleAlertIndex);
        if (Console.logLevel === "DEBUG" || Console.logLevel === "ALL") Console.debug("mergeAlerts", `appleAlertIndex: ${appleAlertIndex}`, `sourceAlertIndex: ${sourceAlertIndex}`, `changed: ${JSON.stringify(WeatherAlerts.#WeatherAlertDebugChanges(before, after), null, 2)}`, `after: ${JSON.stringify(after, null, 2)}`);
    }

    static #SourceAlertCandidates(sourceAlerts, normalizedAppleAlert, normalizedSourceAlerts, usedSourceAlertIndexes) {
        const candidates = [];
        for (let index = 0; index < sourceAlerts.length; index++) {
            if (usedSourceAlertIndexes.has(index)) continue;
            const { areaScore, eventScore, totalScore } = WeatherAlerts.#ScoreSourceAlertBreakdown(normalizedAppleAlert, normalizedSourceAlerts[index]);
            candidates.push({
                index,
                score: totalScore,
                areaScore,
                eventScore,
                eligible: eventScore >= 30,
                sourceAlert: WeatherAlerts.#WeatherAlertDebugSnapshot(sourceAlerts[index], index),
            });
        }
        return candidates.sort((a, b) => Number(b.eligible) - Number(a.eligible) || b.score - a.score);
    }

    // 预规范化单条预警的全部匹配字段；两侧共用同一字段集，评分时只读。
    // 香港暴雨黄色预警英文 severity 为 amber、中文或作琥珀，统一归 moderate 后再比对。
    static #CanonicalAlertEventKey(normalizedAlert) {
        const haystack = [normalizedAlert.description, normalizedAlert.eventName, normalizedAlert.phenomenon].filter(Boolean).join("|");
        if (!haystack) return "";
        for (const [canonicalKey, pattern] of ALERT_EVENT_CANONICAL_PATTERNS) {
            if (pattern.test(haystack)) return canonicalKey;
        }
        return "";
    }

    static #NormalizeAlertMatchFields(alert) {
        const severity = WeatherAlerts.#NormalizeAlertMatchText(alert?.severity);
        const normalized = {
            areaId: WeatherAlerts.#NormalizeAlertMatchText(alert?.areaId),
            areaName: WeatherAlerts.#NormalizeAlertMatchText(alert?.areaName),
            token: WeatherAlerts.#NormalizeAlertMatchText(alert?.token),
            description: WeatherAlerts.#NormalizeAlertMatchText(alert?.description),
            eventName: WeatherAlerts.#NormalizeAlertMatchText(alert?.eventName),
            message: WeatherAlerts.#NormalizeAlertMatchText(alert?.message),
            phenomenon: WeatherAlerts.#NormalizeAlertMatchText(alert?.phenomenon),
            severity: severity === "amber" || severity === "琥珀" ? "moderate" : severity,
        };
        normalized.canonicalEvent = WeatherAlerts.#CanonicalAlertEventKey(normalized);
        return normalized;
    }

    static #ScoreSourceAlertBreakdown(apple, source) {
        let areaScore = 0;
        let eventScore = 0;
        // 双方规范事件均明确且不同时直接拒绝，避免正文次生灾害词误匹配。
        if (apple.canonicalEvent && source.canonicalEvent && apple.canonicalEvent !== source.canonicalEvent) {
            return { areaScore: 0, eventScore: 0, totalScore: 0 };
        }
        // 子串匹配最小长度（工程设计值）：中文 >= 2，ASCII >= 4，防短串误命中。
        const includesWithMinLength = (haystack, needle) => {
            if (!haystack || !needle) return false;
            const minLength = /^[\x00-\x7f]+$/.test(needle) ? 4 : 2;
            return needle.length >= minLength && haystack.includes(needle);
        };

        if (apple.areaId && source.areaId && apple.areaId === source.areaId) areaScore += 60;
        if (apple.areaName && source.areaName && apple.areaName === source.areaName) areaScore += 40;
        if (apple.token && source.token && apple.token === source.token) eventScore += 50;
        if (apple.description && source.eventName && apple.description === source.eventName) eventScore += 50;
        if (apple.description && source.phenomenon && apple.description === source.phenomenon) eventScore += 50;
        if (includesWithMinLength(source.description, apple.description) || includesWithMinLength(apple.description, source.description)) eventScore += 40;
        // 正文命中仅作平局决胜（+15，工程设计值），不可单独跨过 30 分事件门槛。
        if (includesWithMinLength(source.message, apple.description)) eventScore += 15;
        if (
            apple.phenomenon &&
            source.phenomenon &&
            !GENERIC_PHENOMENA.has(apple.phenomenon) &&
            !GENERIC_PHENOMENA.has(source.phenomenon) &&
            (apple.phenomenon === source.phenomenon || source.phenomenon.includes(apple.phenomenon))
        ) {
            eventScore += 30;
        }
        if (eventScore < 30 && apple.canonicalEvent && source.canonicalEvent && apple.canonicalEvent === source.canonicalEvent) eventScore += 35;
        if (apple.severity && source.severity && apple.severity === source.severity && apple.severity !== "unknown") eventScore += 10;
        return { areaScore, eventScore, totalScore: eventScore + areaScore };
    }

    static #NormalizeAlertMatchText(value) {
        return String(value ?? "")
            .trim()
            .toLowerCase()
            .replace(/\s+/g, "")
            .replace(/预警信号|预警|警报|报告/g, "")
            .replace(/warning|advisory|watch|alert|signal/g, "");
    }

    static #WeatherAlertDebugSnapshot(alert, index) {
        return {
            index,
            id: alert?.id ?? alert?.identifier,
            areaId: alert?.areaId,
            areaName: alert?.areaName,
            description: alert?.description,
            eventName: alert?.eventName,
            message: alert?.message,
            token: alert?.token,
            phenomenon: alert?.phenomenon,
            severity: alert?.severity,
            significance: alert?.significance,
            urgency: alert?.urgency,
            certainty: alert?.certainty,
            importance: alert?.importance,
            source: alert?.source,
            effectiveTime: alert?.effectiveTime,
            eventOnsetTime: alert?.eventOnsetTime,
            eventEndTime: alert?.eventEndTime,
            expireTime: alert?.expireTime,
            issuedTime: alert?.issuedTime,
            responses: alert?.responses,
            guidelines: alert?.guidelines,
        };
    }

    static #WeatherAlertDebugChanges(before, after) {
        const changed = {};
        for (const key of Object.keys(after)) {
            if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) changed[key] = { before: before[key], after: after[key] };
        }
        return changed;
    }

    /**
     * 将提取后的来源记录构造成 WeatherKit REST WeatherAlert 数组。
     * Build the /api/v1/weatherAlerts JSON array consumed by Apple alertDetails.
     * @param {ExtractedWeatherAlerts} extracted 标准化后的来源数据；alert.source 映射官方页面“签发者”，areaName 映射“受影响区域”。
     * @param {WeatherAlertContext} context 构造上下文；identifier 用于稳定 UUID/areaId。attributionURL 固定为空字符串以隐藏“查看警报源”蓝字（删键会黑屏），不恢复 context.attributionUrl。
     * @returns {WeatherAlert[]} WeatherAlert 数组 / WeatherAlert array.
     */
    static Build(extracted, context) {
        const contextAreaId = context.identifier.match(/-(\d+)$/)?.[1];
        return extracted.alerts.map((alert, precedence) => {
            const uid = WeatherAlerts.#StableUUID(`${context.identifier}:${alert.identifier ?? precedence}`);
            const message = String(alert.message ?? "").trim();
            const standard = String(alert.standard ?? "").trim();
            const segments = [];
            if (message) segments.push(message);
            if (standard && standard !== message) segments.push(standard);
            const guidelineItems = [];
            for (const guideline of alert.guidelines ?? []) {
                for (const piece of String(guideline ?? "").split("\n")) {
                    const cleaned = piece.replace(/^\s*\d+\s*[、.．)）]\s*/, "").trim();
                    if (cleaned) guidelineItems.push(cleaned);
                }
            }
            if (guidelineItems.length) segments.push(guidelineItems.join("\n"));
            const messages = [];
            if (segments.length) {
                messages.push({ language: context.language, text: segments.join("\n\n") });
            } else if (alert.description) {
                messages.push({ language: context.language, text: alert.description });
            }
            const responses = WeatherAlerts.#BuildResponses(alert.guidelines, alert.responses);
            const areaId = alert.areaId || contextAreaId;
            const areaName = alert.areaName || extracted.areaName;
            const effectiveTime = alert.effectiveTime ?? alert.issuedTime;
            const expireTime = alert.expireTime ?? "9999-12-31T23:59:59Z";
            const eventOnsetTime = alert.eventOnsetTime ?? effectiveTime;
            const eventEndTime = alert.eventEndTime ?? (alert.expireTime ? expireTime : undefined);
            const source = alert.source || extracted.source || "";
            const importance = alert.importance || WeatherAlerts.#ImportanceFromSeverity(alert.severity);
            const phenomenon = alert.phenomenon;
            // amber/琥珀（香港暴雨黄色预警）归一为 moderate，其余 severity 原样透传。
            const severity = ["amber", "琥珀"].includes(String(alert.severity ?? "").trim().toLowerCase()) ? "moderate" : alert.severity;
            const description = WeatherAlerts.#NormalizeWeatherAlertTitle(alert.description, alert.eventName);
            return {
                id: uid,
                ...(areaId ? { areaId } : {}),
                ...(areaName ? { areaName } : {}),
                attributionURL: "",
                certainty: alert.certainty || "unknown",
                countryCode: context.countryCode ?? "",
                description,
                detailsUrl: `#${uid}`,
                effectiveTime,
                ...(eventEndTime ? { eventEndTime } : {}),
                ...(eventOnsetTime ? { eventOnsetTime } : {}),
                eventSource: context.eventSource ?? context.countryCode ?? "",
                expireTime,
                issuedTime: alert.issuedTime,
                ...(importance ? { importance } : {}),
                messages,
                name: "WeatherAlert",
                ...(phenomenon ? { phenomenon } : {}),
                precedence,
                responses,
                ...(alert.significance ? { significance: alert.significance } : {}),
                reportedAt: alert.reportedAt,
                severity,
                source,
                ...(alert.token ? { token: alert.token } : {}),
                urgency: alert.urgency || "unknown",
            };
        });
    }

    /**
     * 根据 Apple 官方样例中的 importance 分层，从来源严重度推导重要性。
     * Derive WeatherKit importance from source severity when upstream does not provide it.
     * @param {string} severity 预警严重度 / Alert severity.
     * @returns {"high" | "normal" | "low" | undefined} Apple WeatherAlert importance；severity 未知时返回 undefined，不覆盖已有 importance。
     */
    static #ImportanceFromSeverity(severity) {
        switch (
            String(severity ?? "")
                .trim()
                .toLowerCase()
        ) {
            case "extreme":
            case "severe":
                return "high";
            case "minor":
                return "low";
            // 香港暴雨黄色预警英文为 amber、中文或作琥珀，与 moderate 同级。
            case "moderate":
            case "amber":
            case "琥珀":
                return "normal";
            default:
                return undefined;
        }
    }

    /**
     * 将来源防御指南压缩为 Apple 前端能识别的动作 token。
     * Convert source defense guidance into Apple-recognized action tokens.
     * @param {string[]} guidelines 防御指南 / Defense guidance.
     * @returns {string[]} 动作 token / Action tokens.
     */
    static #BuildResponses(guidelines, preferredResponses = []) {
        const responses = WeatherAlerts.#NormalizeResponses(preferredResponses);
        if (responses.length) return responses;

        const inferredResponses = [];
        for (const guideline of guidelines ?? []) {
            const response = WeatherAlerts.#ResponseFromGuideline(guideline);
            if (response && !inferredResponses.includes(response)) inferredResponses.push(response);
        }
        return inferredResponses.length ? inferredResponses : guidelines?.length ? ["monitor"] : [];
    }

    /**
     * 标准化动作 token 列表。
     * Normalize action token list.
     * @param {string[]} responses 动作 token / Action tokens.
     * @returns {string[]} 规范化后的动作 token / Normalized action tokens.
     */
    static #NormalizeResponses(responses) {
        const normalized = [];
        for (const response of responses ?? []) {
            const token = String(response ?? "").trim();
            if (token && !normalized.includes(token)) normalized.push(token);
        }
        return normalized;
    }

    /**
     * 根据单条防御指南推断 Apple 的动作 token。
     * Infer an Apple action token from one defense-guidance line.
     * @param {string} guideline 防御指南 / Defense guidance.
     * @returns {string | null} 动作 token / Action token.
     */
    static #ResponseFromGuideline(guideline) {
        const text = String(guideline ?? "")
            .trim()
            .toLowerCase();
        if (!text) return null;
        const compact = text.replace(/\s+/g, "");

        if (/撤离|疏散|转移|离开/.test(text) || compact.includes("evacuat")) return "evacuate";
        if (/就地|躲避|避难|避险|避风|室内|躲到|进入室内|待在室内/.test(text) || compact.includes("takeshelter") || compact.includes("seekshelter")) return "shelter";
        if (/执行|实施|预案|计划/.test(text) || compact.includes("execute") || compact.includes("carryout") || compact.includes("implement")) return "execute";
        if (/准备|防范|防护|备好|做好.*准备/.test(text) || compact.includes("prepare") || compact.includes("preparations")) return "prepare";
        // 「别」须排除特别/个别/分别/区别/性别/差别等复合词中的别，避免误判 avoid。
        if (/远离|避免|不要|切勿|勿|(?<![特个分性差区])别/.test(text) || compact.includes("avoid") || compact.includes("stayaway") || compact.includes("keepaway") || compact.includes("donot") || compact.includes("dont")) return "avoid";
        if (/密切关注|持续关注|关注|留意|监测|观察|跟踪/.test(text) || compact.includes("monitor") || compact.includes("watch") || compact.includes("followup")) return "monitor";
        if (/评估|检查/.test(text) || compact.includes("assess") || compact.includes("inspect")) return "assess";
        if (/解除|恢复正常/.test(text) || compact.includes("allclear")) return "allClear";
        // none 须为独立词，避免 nonetheless 等词内子串误命中。
        if (/无需|不需|无须/.test(text) || /\bnone\b/.test(text)) return "none";
        return null;
    }

    static #FlatBufferWeatherAlertEnum(key, value) {
        const normalized = String(value ?? "").trim();
        if (!normalized) return "";
        switch (key) {
            case "certainty":
                return WeatherAlerts.#FlatBufferWeatherAlertCertainty(normalized);
            case "importance":
                return WeatherAlerts.#FlatBufferWeatherAlertImportance(normalized);
            case "responses":
                return WeatherAlerts.#FlatBufferWeatherAlertResponse(normalized);
            case "severity":
                return WeatherAlerts.#FlatBufferWeatherAlertSeverity(normalized);
            case "significance":
                return WeatherAlerts.#FlatBufferWeatherAlertSignificance(normalized);
            case "urgency":
                return WeatherAlerts.#FlatBufferWeatherAlertUrgency(normalized);
            default:
                return "";
        }
    }

    static #NormalizeFlatBufferWeatherAlertEnum(value) {
        return String(value ?? "")
            .trim()
            .replace(/[_\s-]+/g, "")
            .toLowerCase();
    }

    static #FlatBufferWeatherAlertCertainty(value) {
        switch (WeatherAlerts.#NormalizeFlatBufferWeatherAlertEnum(value)) {
            case "observed":
                return "OBSERVED";
            case "likely":
                return "LIKELY";
            case "possible":
                return "POSSIBLE";
            case "unlikely":
                return "UNLIKELY";
            case "unknown":
                return "UNKNOWN";
            default:
                return "";
        }
    }

    static #FlatBufferWeatherAlertImportance(value) {
        switch (WeatherAlerts.#NormalizeFlatBufferWeatherAlertEnum(value)) {
            case "high":
                return "HIGH";
            case "normal":
                return "NORMAL";
            case "low":
                return "LOW";
            default:
                return "";
        }
    }

    static #FlatBufferWeatherAlertResponse(value) {
        switch (WeatherAlerts.#NormalizeFlatBufferWeatherAlertEnum(value)) {
            case "evacuate":
                return "EVACUATE";
            case "shelter":
                return "SHELTER";
            case "execute":
                return "EXECUTE";
            case "prepare":
                return "PREPARE";
            case "avoid":
                return "AVOID";
            case "monitor":
                return "MONITOR";
            case "assess":
                return "ASSESS";
            case "allclear":
                return "ALL_CLEAR";
            case "none":
                return "NONE";
            default:
                return "";
        }
    }

    static #FlatBufferWeatherAlertSeverity(value) {
        switch (WeatherAlerts.#NormalizeFlatBufferWeatherAlertEnum(value)) {
            case "unknown":
                return "UNKNOWN";
            case "extreme":
                return "EXTREME";
            case "severe":
                return "SEVERE";
            case "moderate":
            case "amber":
            case "琥珀":
                return "MODERATE";
            case "minor":
                return "MINOR";
            default:
                return "";
        }
    }

    static #FlatBufferWeatherAlertSignificance(value) {
        switch (WeatherAlerts.#NormalizeFlatBufferWeatherAlertEnum(value)) {
            case "advisory":
                return "ADVISORY";
            case "watch":
                return "WATCH";
            case "warning":
                return "WARNING";
            case "statement":
                return "STATEMENT";
            case "emergency":
                return "EMERGENCY";
            case "unknown":
                return "UNKNOWN";
            default:
                return "";
        }
    }

    static #FlatBufferWeatherAlertUrgency(value) {
        switch (WeatherAlerts.#NormalizeFlatBufferWeatherAlertEnum(value)) {
            case "immediate":
                return "IMMEDIATE";
            case "expected":
                return "EXPECTED";
            case "future":
                return "FUTURE";
            case "past":
                return "PAST";
            case "unknown":
                return "UNKNOWN";
            default:
                return "";
        }
    }

    /**
     * 将来源标题规范化为 WeatherAlert 最终标题。
     * Normalize a provider headline into the final WeatherAlert title.
     * @param {string} description 预警标题 / Alert title.
     * @param {string} eventName 本地化事件名称 / Localized event name.
     * @returns {string} 规范化标题 / Normalized title.
     */
    static #NormalizeWeatherAlertTitle(description, eventName = "") {
        const title = String(description ?? "").trim();
        const fallback = WeatherAlerts.#TrimWeatherAlertTitle(eventName);
        if (!title) return fallback;

        const chinese = title.match(/^.+?(?:发布|更新|变更|發布|變更)\s*[:：]?\s*(.+)$/);
        if (chinese?.[1]) return WeatherAlerts.#TrimWeatherAlertTitle(chinese[1]);

        const issued = title.match(/^(.+?)\s+issued\b\s*[:：]?\s*(.+)$/i);
        if (issued?.[1] && issued?.[2]) {
            const titleBeforeIssued = WeatherAlerts.#TrimWeatherAlertTitle(issued[1]);
            const fallbackMatchesPrefix = Boolean(fallback) && WeatherAlerts.#NormalizeAlertMatchText(fallback) === WeatherAlerts.#NormalizeAlertMatchText(titleBeforeIssued);
            return fallbackMatchesPrefix ? fallback : WeatherAlerts.#FormatTranslatedEnglishAlertTitle(issued[2]) || fallback;
        }

        const issues = title.match(/^.+?\s+issues?\b\s*[:：]?\s*(.+)$/i);
        return issues?.[1] ? WeatherAlerts.#FormatTranslatedEnglishAlertTitle(issues[1]) || fallback : WeatherAlerts.#TrimWeatherAlertTitle(title) || fallback;
    }

    static #FormatTranslatedEnglishAlertTitle(title) {
        return WeatherAlerts.#TrimWeatherAlertTitle(title)
            .replace(/^(?:a|an|the)\s+/i, "")
            .replace(/\b\p{L}/gu, character => character.toUpperCase());
    }

    static #TrimWeatherAlertTitle(title) {
        return String(title ?? "")
            .trim()
            .replace(/\s*[[【][^\]】]+[\]】]\s*$/u, "")
            .replace(/\s*[。．.]+\s*$/gu, "")
            .replace(/预警信号$/u, "预警")
            .replace(/預警信號$/u, "預警");
    }

    /**
     * 为同一预警生成跨运行环境稳定的 UUID。
     * Generate a stable UUID for the same alert across supported runtimes.
     * @param {string} value UUID 输入 / UUID input.
     * @returns {string} UUID 字符串 / UUID string.
     */
    static #StableUUID(value) {
        const words = [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35];
        for (let index = 0; index < words.length; index++) {
            for (let offset = 0; offset < value.length; offset++) {
                words[index] ^= value.charCodeAt(offset) + index;
                words[index] = Math.imul(words[index], 0x01000193);
            }
        }
        const bytes = new Uint8Array(16);
        const view = new DataView(bytes.buffer);
        for (let index = 0; index < words.length; index++) view.setUint32(index * 4, words[index]);
        bytes[6] = (bytes[6] & 0x0f) | 0x50;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
}
