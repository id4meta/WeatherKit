// WeatherKit v3 slot#15「重点 (Highlights)」国内注入。
// 结构经真机抓包逆向（用户提供）：HighlightsRoot vtable 3 槽
// (0 Metadata / 1 语言 string / 2 vector<HighlightItem>，国内原厂空数组)。
// 实现方式：保留原厂 HighlightsRoot 表（metadata/语言原样），仅把 slot2
// 的 uoffset 改指向追加在缓冲区尾部的新 items 向量；uoffset 向前合法，
// 不动根表与其余 arena。原厂 items 非空或 slot15 缺失时原样返回。
// 告警「未知=[slot#15]」由 @nsringo/weatherkit 协议包内部日志产生，
// 本层无法改其分类；注入后该告警仍会出现，属已知无害（见报告）。

const alignUp = (n, a) => Math.ceil(n / a) * a;

// f32 护栏：非有限/负值一律兜底，严禁 NaN/Infinity 落入二进制
// （真机抓包 007848：10 个 f32 全 NaN 致客户端静默丢弃卡片）。
export const safeF32 = (v, fallback = 0) =>
    Number.isFinite(v) && v >= 0 ? v : (Number.isFinite(fallback) && fallback >= 0 ? fallback : 0);

// 逐小时降水量提取：彩云转换后为 number，但调用点在
// adaptWK3PrecipitationAmount 之后，实际形状为 {expected,minimum,maximum}
// 对象——直接 Math.max(0, 对象) 得 NaN，即本次 NaN 根因。兼容两种形状。
export function precipitationAmountOf(hour) {
    const a = hour?.precipitationAmount;
    if (typeof a === "number") return safeF32(a);
    if (a && typeof a === "object") return safeF32(a.expected ?? a.value ?? a.maximum ?? a.minimum);
    return 0;
}
const chanceOf = hour => {
    const c = hour?.precipitationChance;
    return Number.isFinite(c) ? Math.min(100, Math.max(0, c)) : 0;
};

class Arena {
    constructor(baseLength) {
        this.base = alignUp(baseLength, 8);
        this.buf = new Uint8Array(4096);
        this.len = 0;
    }
    alloc(size, alignment = 4) {
        const pos = alignUp(this.base + this.len, alignment) - this.base;
        const end = pos + size;
        if (end > this.buf.length) {
            const next = new Uint8Array(Math.max(this.buf.length * 2, end));
            next.set(this.buf);
            this.buf = next;
        }
        this.buf.fill(0, this.len, end);
        this.len = end;
        return this.base + pos; // absolute position in final buffer
    }
    view() { return new DataView(this.buf.buffer, 0, this.len); }
    rel(abs) { return abs - this.base; }
    u8(abs, v) { this.buf[this.rel(abs)] = v & 0xff; }
    u16(abs, v) { this.view().setUint16(this.rel(abs), v, true); }
    i32(abs, v) { this.view().setInt32(this.rel(abs), v, true); }
    u32(abs, v) { this.view().setUint32(this.rel(abs), v >>> 0, true); }
    f32(abs, v) { this.view().setFloat32(this.rel(abs), safeF32(v), true); }
    bytes(abs, data) { this.buf.set(data, this.rel(abs)); }
    finish(original) {
        // 最终长度 4 字节向上对齐补零（抓包 92034 mod4=2 未对齐）。
        const out = new Uint8Array(alignUp(this.base + this.len, 4));
        out.set(original);
        out.set(this.buf.subarray(0, this.len), this.base);
        return out;
    }
}

const TYPE_SIZE = { u8: 1, u32: 4, f32: 4, offset: 4 };
const TYPE_ALIGN = { u8: 1, u32: 4, f32: 4, offset: 4 };

// 前向建表：先占表体，子对象随后分配，uoffset 向前；vtable 在表后，soffset 可负。
// slots: Array<null | {type, value?, build?: arena => absPos}>
function buildTable(arena, slots) {
    let offset = 4;
    const fieldOffsets = slots.map(slot => {
        if (!slot) return 0;
        offset = alignUp(offset, TYPE_ALIGN[slot.type]);
        const at = offset;
        offset += TYPE_SIZE[slot.type];
        return at;
    });
    const tableSize = alignUp(offset, 4);
    const tablePos = arena.alloc(tableSize, 4);
    slots.forEach((slot, i) => {
        if (!slot) return;
        const fieldPos = tablePos + fieldOffsets[i];
        if (slot.type === "u8") arena.u8(fieldPos, slot.value);
        else if (slot.type === "u32") arena.u32(fieldPos, slot.value);
        else if (slot.type === "f32") arena.f32(fieldPos, slot.value);
        else if (slot.type === "offset") {
            const target = slot.build(arena);
            arena.u32(fieldPos, target - fieldPos);
        }
    });
    const vtablePos = arena.alloc(4 + slots.length * 2, 2);
    arena.u16(vtablePos, 4 + slots.length * 2);
    arena.u16(vtablePos + 2, tableSize);
    fieldOffsets.forEach((at, i) => arena.u16(vtablePos + 4 + i * 2, at));
    arena.i32(tablePos, tablePos - vtablePos);
    return tablePos;
}

function buildString(arena, text) {
    const data = new TextEncoder().encode(text);
    const pos = arena.alloc(4 + data.length + 1, 4);
    arena.u32(pos, data.length);
    arena.bytes(pos + 4, data);
    return pos;
}

function buildU8Vector(arena, values) {
    const pos = arena.alloc(4 + values.length, 4);
    arena.u32(pos, values.length);
    values.forEach((v, i) => arena.u8(pos + 4 + i, v));
    return pos;
}

function buildAmountRange(arena, value) {
    if (value === null || value === undefined) return buildTable(arena, []);
    const v = safeF32(value);
    return buildTable(arena, [
        { type: "f32", value: v },
        { type: "f32", value: v },
        { type: "f32", value: v },
    ]);
}

function buildDetails(arena, item) {
    return buildTable(arena, [
        { type: "offset", build: a => buildU8Vector(a, [item.typeCode]) },
        { type: "u8", value: Math.round(chanceOf({ precipitationChance: item.probability })) },
        { type: "offset", build: a => buildU8Vector(a, [1]) },
        { type: "offset", build: a => buildAmountRange(a, item.totalLiq) },
        { type: "offset", build: a => buildAmountRange(a, item.totalSnow) },
        { type: "f32", value: safeF32(item.meanRate, 0.05) },
        { type: "f32", value: safeF32(item.maxRate, 0.05) },
        { type: "f32", value: safeF32(item.meanIntensity, 0.01) },
        { type: "f32", value: safeF32(item.maxIntensity, 0.01) },
    ]);
}

function buildItem(arena, item) {
    return buildTable(arena, [
        { type: "u8", value: 1 },
        { type: "u32", value: item.start },
        { type: "u32", value: item.end },
        { type: "offset", build: a => buildString(a, item.title) },
        { type: "offset", build: a => buildString(a, item.summary) },
        null,
        { type: "offset", build: a => buildDetails(a, item) },
    ]);
}

function buildItemsVector(arena, items) {
    const pos = arena.alloc(4 + items.length * 4, 4);
    arena.u32(pos, items.length);
    items.forEach((item, i) => {
        const fieldPos = pos + 4 + i * 4;
        const target = buildItem(arena, item);
        arena.u32(fieldPos, target - fieldPos);
    });
    return pos;
}

// ---- 解析（注入判定与测试反向验证共用） ----
const dv = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const inBounds = (bytes, pos, width) => Number.isInteger(pos) && pos >= 0 && pos + width <= bytes.byteLength;
export function tableSlotFieldPos(bytes, tablePos, slot) {
    if (!inBounds(bytes, tablePos, 4)) return 0;
    const view = dv(bytes);
    const vtablePos = tablePos - view.getInt32(tablePos, true);
    if (!inBounds(bytes, vtablePos, 2)) return 0;
    const vtableBytes = view.getUint16(vtablePos, true);
    if (4 + slot * 2 + 2 > vtableBytes) return 0;
    if (!inBounds(bytes, vtablePos + 4 + slot * 2, 2)) return 0;
    const fieldOffset = view.getUint16(vtablePos + 4 + slot * 2, true);
    if (fieldOffset === 0) return 0;
    const fieldPos = tablePos + fieldOffset;
    return inBounds(bytes, fieldPos, 4) ? fieldPos : 0;
}
export function indirect(bytes, fieldPos) {
    if (!inBounds(bytes, fieldPos, 4)) return -1;
    const target = fieldPos + dv(bytes).getUint32(fieldPos, true);
    return inBounds(bytes, target, 4) ? target : -1;
}
export function rootTablePos(bytes) {
    if (!inBounds(bytes, 0, 4)) return -1;
    const root = dv(bytes).getUint32(0, true);
    return inBounds(bytes, root, 4) ? root : -1;
}
// 返回 {state: "absent"|"empty"|"nonempty", itemsFieldPos}
export function inspectHighlightsSlot(bytes) {
    try {
        if (!bytes || typeof bytes.byteLength !== "number") return { state: "absent" };
        const root = rootTablePos(bytes);
        if (root < 0) return { state: "absent" };
        const slot15Field = tableSlotFieldPos(bytes, root, 15);
        if (!slot15Field) return { state: "absent" };
        const highlights = indirect(bytes, slot15Field);
        if (highlights < 0) return { state: "absent" };
        const itemsField = tableSlotFieldPos(bytes, highlights, 2);
        if (!itemsField) return { state: "absent" };
        const vectorPos = indirect(bytes, itemsField);
        if (vectorPos < 0 || !inBounds(bytes, vectorPos, 4)) return { state: "absent" };
        const length = dv(bytes).getUint32(vectorPos, true);
        return { state: length === 0 ? "empty" : "nonempty", itemsFieldPos: itemsField, length };
    } catch {
        return { state: "absent" };
    }
}

// 注入：仅原厂 slot15 存在且 items 为空、且 items 非空时改写；其余原样返回同一引用。
export function injectHighlights(bytes, items) {
    if (!items?.length) return bytes;
    const info = inspectHighlightsSlot(bytes);
    if (info.state !== "empty") return bytes;
    const arena = new Arena(bytes.length);
    const vectorPos = buildItemsVector(arena, items);
    const out = arena.finish(bytes);
    new DataView(out.buffer).setUint32(info.itemsFieldPos, vectorPos - info.itemsFieldPos, true);
    return out;
}

// ---- 聚合与文案 ----
// hours: [{forecastStart(sec), precipitationAmount(mm/h), precipitationChance(0..100),
//          conditionCode, temperature}]
const SNOW_CODES = new Set(["FLURRIES", "SNOW", "HEAVY_SNOW", "BLIZZARD"]);
const SLEET_CODES = new Set(["FREEZING_DRIZZLE", "FREEZING_RAIN", "SLEET", "WINTRY_MIX"]);
const HAIL_CODES = new Set(["HAIL"]);
const THUNDER_CODES = new Set(["THUNDERSTORMS", "ISOLATED_THUNDERSTORMS", "SCATTERED_THUNDERSTORMS", "STRONG_STORMS"]);
function codeOf(hour) {
    const raw = Array.isArray(hour?.conditionCode) ? hour.conditionCode[0] : hour?.conditionCode;
    return typeof raw === "string" ? raw.trim().toUpperCase() : "";
}
// 底层 typeCode 仅使用真机抓包已验证枚举（2=雨 / 3=雪 / 7=雨夹雪）；
// 雷阵雨与冰雹复用 typeCode=2，仅在文案层做区分，零协议风险。
function classifyHour(hour) {
    const code = codeOf(hour);
    if (SLEET_CODES.has(code)) return { typeCode: 7, kind: "SLEET" };
    if (SNOW_CODES.has(code)) return { typeCode: 3, kind: "SNOW" };
    if (HAIL_CODES.has(code)) return { typeCode: 2, kind: "HAIL" };
    if (THUNDER_CODES.has(code)) return { typeCode: 2, kind: "THUNDERSTORM" };
    if (Number.isFinite(hour?.temperature) && hour.temperature <= 0 && precipitationAmountOf(hour) > 0) return { typeCode: 3, kind: "SNOW" };
    return { typeCode: 2, kind: "RAIN" };
}
const KIND_TEXT = {
    RAIN: { verb: "降雨", ongoing: "降雨持续", shortNear: "附近有阵雨", longNear: "即将降雨" },
    SNOW: { verb: "降雪", ongoing: "降雪持续", shortNear: "附近有阵雪", longNear: "即将降雪" },
    SLEET: { verb: "雨夹雪", ongoing: "雨夹雪持续", shortNear: "附近有雨夹雪", longNear: "即将有雨夹雪" },
    THUNDERSTORM: { verb: "雷阵雨", ongoing: "雷阵雨持续", shortNear: "附近有雷阵雨", longNear: "即将有雷阵雨" },
    HAIL: { verb: "冰雹", ongoing: "附近有冰雹", shortNear: "附近有冰雹", longNear: "即将有冰雹" },
};
const NEAR_TERM_WINDOW_SEC = 6 * 3600;
function selectRepresentativeHour(segment) {
    let best = segment[0];
    let bestAmount = precipitationAmountOf(best);
    for (let i = 1; i < segment.length; i++) {
        const amount = precipitationAmountOf(segment[i]);
        if (amount > bestAmount) {
            best = segment[i];
            bestAmount = amount;
        }
    }
    if (bestAmount > 0) return best;
    let bestChance = chanceOf(best);
    for (let i = 1; i < segment.length; i++) {
        const chance = chanceOf(segment[i]);
        if (chance > bestChance) {
            best = segment[i];
            bestChance = chance;
        }
    }
    return best;
}
function buildTitle(kind, { ongoing, probability, hoursCount, start, nowSec }) {
    const text = KIND_TEXT[kind] ?? KIND_TEXT.RAIN;
    if (probability < 50) return `可能有${text.verb}`;
    if (ongoing) return text.ongoing;
    const nearTerm = start - nowSec <= NEAR_TERM_WINDOW_SEC;
    if (!nearTerm) return `预计有${text.verb}`;
    return hoursCount <= 2 ? text.shortNear : text.longNear;
}

const MAX_HOUR_FORMATTERS = 16;
const hourFormatters = new Map();
function hourFormatter(timeZone) {
    const requestedZone = typeof timeZone === "string" && timeZone.trim() ? timeZone.trim() : "Asia/Shanghai";
    let fmt = hourFormatters.get(requestedZone);
    if (!fmt) {
        try {
            fmt = new Intl.DateTimeFormat("zh-CN", { timeZone: requestedZone, hour: "2-digit", hourCycle: "h23", weekday: "short", day: "numeric", month: "numeric", year: "numeric" });
        } catch {
            fmt = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", hourCycle: "h23", weekday: "short", day: "numeric", month: "numeric", year: "numeric" });
        }
        hourFormatters.set(requestedZone, fmt);
        if (hourFormatters.size > MAX_HOUR_FORMATTERS) {
            hourFormatters.delete(hourFormatters.keys().next().value);
        }
    } else {
        hourFormatters.delete(requestedZone);
        hourFormatters.set(requestedZone, fmt);
    }
    return fmt;
}
function hourParts(sec, timeZone) {
    return Object.fromEntries(hourFormatter(timeZone).formatToParts(new Date(sec * 1000)).map(p => [p.type, p.value]));
}
const dayKey = parts => `${parts.year}-${parts.month}-${parts.day}`;
function formatHour(sec, timeZone, nowSec, { omitDayPrefix = false } = {}) {
    const parts = hourParts(sec, timeZone);
    const hh = `${String(parts.hour).padStart(2, "0")}:00`;
    if (omitDayPrefix) return hh;
    if (dayKey(parts) === dayKey(hourParts(nowSec, timeZone))) return hh;
    if (dayKey(parts) === dayKey(hourParts(nowSec + 86400, timeZone))) return `明天${hh}`;
    return `${parts.weekday}${hh}`;
}
function formatRange(start, end, timeZone, nowSec) {
    const sameDay = dayKey(hourParts(start, timeZone)) === dayKey(hourParts(end, timeZone));
    return `${formatHour(start, timeZone, nowSec)} 至 ${formatHour(end, timeZone, nowSec, { omitDayPrefix: sameDay })}`;
}

export function aggregateHighlights(hours, { nowSec = Math.floor(Date.now() / 1000), timeZone = "Asia/Shanghai" } = {}) {
    if (!Array.isArray(hours)) return [];
    const window = hours
        .filter(h => Number.isFinite(h?.forecastStart) && h.forecastStart + 3600 > nowSec && h.forecastStart < nowSec + 48 * 3600)
        .sort((a, b) => a.forecastStart - b.forecastStart);
    const wet = h => chanceOf(h) >= 30 || precipitationAmountOf(h) >= 0.08;
    const segments = [];
    let current = null;
    for (const hour of window) {
        if (!wet(hour)) continue;
        // 与上一湿小时间隔超过 1 个干小时（起始差 >2h）则断段。
        if (current && hour.forecastStart - current[current.length - 1].forecastStart > 2 * 3600) {
            segments.push(current);
            current = null;
        }
        (current ??= []).push(hour);
    }
    if (current) segments.push(current);
    return segments.slice(0, 3).map(segment => {
        const start = segment[0].forecastStart;
        const end = segment[segment.length - 1].forecastStart + 3600;
        const hoursCount = Math.max(1, Math.round((end - start) / 3600));
        const amounts = segment.map(precipitationAmountOf);
        const rawTotal = amounts.reduce((a, b) => a + b, 0);
        // 仅靠概率触发、降水量为 0/缺失时给最小正值下限 0.05mm/h，
        // total/mean/max 保持一致，严禁 0 强度或 NaN。
        const totalLiq = safeF32(rawTotal > 0 ? rawTotal : 0.05 * hoursCount, 0.05 * hoursCount);
        const maxRate = Math.max(safeF32(Math.max(...amounts, 0)), 0.05);
        const meanRate = Math.max(safeF32(totalLiq / hoursCount), 0.05);
        const probability = Math.max(...segment.map(chanceOf), 0);
        const { typeCode, kind } = classifyHour(selectRepresentativeHour(segment));
        const { verb } = KIND_TEXT[kind];
        const ongoing = start <= nowSec;
        const title = buildTitle(kind, { ongoing, probability, hoursCount, start, nowSec });
        const summary = probability >= 50
            ? ongoing
                ? `预计${verb}持续至 ${formatHour(end, timeZone, nowSec)}。`
                : `预计 ${formatRange(start, end, timeZone, nowSec)} 有${verb}。`
            : `${formatRange(start, end, timeZone, nowSec)} 可能有${verb}。`;
        const meanIntensity = safeF32(Math.max(0.01, Math.pow(meanRate, 0.35)), 0.01);
        const maxIntensity = safeF32(Math.max(meanIntensity, Math.pow(maxRate, 0.35)), meanIntensity);
        return {
            start, end, title, summary, typeCode,
            probability: Math.round(probability),
            totalLiq,
            totalSnow: typeCode === 2 ? null : safeF32(totalLiq * 10),
            meanRate, maxRate, meanIntensity, maxIntensity,
        };
    });
}
