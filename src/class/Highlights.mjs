// WeatherKit v3 slot#15「重点 (Highlights)」国内注入。
// 结构经真机抓包逆向（用户提供）：HighlightsRoot vtable 3 槽
// (0 Metadata / 1 语言 string / 2 vector<HighlightItem>，国内原厂空数组)。
// 实现方式：保留原厂 HighlightsRoot 表（metadata/语言原样），仅把 slot2
// 的 uoffset 改指向追加在缓冲区尾部的新 items 向量；uoffset 向前合法，
// 不动根表与其余 arena。原厂 items 非空或 slot15 缺失时原样返回。
// 告警「未知=[slot#15]」由 @nsringo/weatherkit 协议包内部日志产生，
// 本层无法改其分类；注入后该告警仍会出现，属已知无害（见报告）。

const alignUp = (n, a) => Math.ceil(n / a) * a;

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
    f32(abs, v) { this.view().setFloat32(this.rel(abs), v, true); }
    bytes(abs, data) { this.buf.set(data, this.rel(abs)); }
    finish(original) {
        const out = new Uint8Array(this.base + this.len);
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
    return buildTable(arena, [
        { type: "f32", value },
        { type: "f32", value },
        { type: "f32", value },
    ]);
}

function buildDetails(arena, item) {
    return buildTable(arena, [
        { type: "offset", build: a => buildU8Vector(a, [item.typeCode]) },
        { type: "u8", value: item.probability },
        { type: "offset", build: a => buildU8Vector(a, [1]) },
        { type: "offset", build: a => buildAmountRange(a, item.totalLiq) },
        { type: "offset", build: a => buildAmountRange(a, item.totalSnow) },
        { type: "f32", value: item.meanRate },
        { type: "f32", value: item.maxRate },
        { type: "f32", value: item.meanIntensity },
        { type: "f32", value: item.maxIntensity },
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
export function tableSlotFieldPos(bytes, tablePos, slot) {
    const view = dv(bytes);
    const vtablePos = tablePos - view.getInt32(tablePos, true);
    const vtableBytes = view.getUint16(vtablePos, true);
    if (4 + slot * 2 + 2 > vtableBytes) return 0;
    const fieldOffset = view.getUint16(vtablePos + 4 + slot * 2, true);
    return fieldOffset === 0 ? 0 : tablePos + fieldOffset;
}
export function indirect(bytes, fieldPos) {
    return fieldPos + dv(bytes).getUint32(fieldPos, true);
}
export function rootTablePos(bytes) {
    return dv(bytes).getUint32(0, true);
}
// 返回 {state: "absent"|"empty"|"nonempty", itemsFieldPos}
export function inspectHighlightsSlot(bytes) {
    const root = rootTablePos(bytes);
    const slot15Field = tableSlotFieldPos(bytes, root, 15);
    if (!slot15Field) return { state: "absent" };
    const highlights = indirect(bytes, slot15Field);
    const itemsField = tableSlotFieldPos(bytes, highlights, 2);
    if (!itemsField) return { state: "absent" };
    const vectorPos = indirect(bytes, itemsField);
    const length = dv(bytes).getUint32(vectorPos, true);
    return { state: length === 0 ? "empty" : "nonempty", itemsFieldPos: itemsField, length };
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
const SLEET_CODES = new Set(["FREEZING_DRIZZLE", "FREEZING_RAIN", "SLEET"]);
function typeOf(hour) {
    const code = Array.isArray(hour.conditionCode) ? hour.conditionCode[0] : hour.conditionCode;
    if (SLEET_CODES.has(code)) return 7;
    if (SNOW_CODES.has(code)) return 3;
    if (Number.isFinite(hour.temperature) && hour.temperature <= 0 && (hour.precipitationAmount ?? 0) > 0) return 3;
    return 2;
}
const TYPE_TEXT = {
    2: { title: "附近有阵雨", verb: "降雨" },
    3: { title: "附近有阵雪", verb: "降雪" },
    7: { title: "附近有雨夹雪", verb: "雨夹雪" },
};

function formatHour(sec, timeZone, nowSec) {
    const fmt = new Intl.DateTimeFormat("zh-CN", { timeZone, hour: "2-digit", hour12: false, weekday: "short", day: "numeric" });
    const parts = Object.fromEntries(fmt.formatToParts(new Date(sec * 1000)).map(p => [p.type, p.value]));
    const nowParts = Object.fromEntries(fmt.formatToParts(new Date(nowSec * 1000)).map(p => [p.type, p.value]));
    const hh = `${String(parts.hour).padStart(2, "0")}:00`;
    if (parts.day === nowParts.day) return hh;
    const tomorrowParts = Object.fromEntries(fmt.formatToParts(new Date((nowSec + 86400) * 1000)).map(p => [p.type, p.value]));
    if (parts.day === tomorrowParts.day) return `明天${hh}`;
    return `${parts.weekday}${hh}`;
}

export function aggregateHighlights(hours, { nowSec = Math.floor(Date.now() / 1000), timeZone = "Asia/Shanghai" } = {}) {
    if (!Array.isArray(hours)) return [];
    const window = hours
        .filter(h => Number.isFinite(h?.forecastStart) && h.forecastStart + 3600 > nowSec && h.forecastStart < nowSec + 48 * 3600)
        .sort((a, b) => a.forecastStart - b.forecastStart);
    const wet = h => (h.precipitationChance ?? 0) >= 30 || (h.precipitationAmount ?? 0) >= 0.08;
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
        const amounts = segment.map(h => Math.max(0, h.precipitationAmount ?? 0));
        const totalLiq = amounts.reduce((a, b) => a + b, 0);
        const maxRate = Math.max(...amounts, 0);
        const meanRate = totalLiq / hoursCount;
        const probability = Math.min(100, Math.max(...segment.map(h => h.precipitationChance ?? 0), 0));
        const typeCode = typeOf(segment.find(h => (h.precipitationAmount ?? 0) > 0) ?? segment[0]);
        const { title, verb } = TYPE_TEXT[typeCode];
        const ongoing = start <= nowSec;
        const summary = probability >= 50
            ? ongoing
                ? `预计${verb}持续至 ${formatHour(end, timeZone, nowSec)}。`
                : `预计 ${formatHour(start, timeZone, nowSec)} 至 ${formatHour(end, timeZone, nowSec)} 有${verb}。`
            : `${formatHour(start, timeZone, nowSec)} 至 ${formatHour(end, timeZone, nowSec)} 可能有${verb}。`;
        const meanIntensity = Math.max(0.01, Math.pow(Math.max(meanRate, 0.001), 0.35));
        const maxIntensity = Math.max(meanIntensity, Math.pow(Math.max(maxRate, 0.001), 0.35));
        return {
            start, end, title, summary, typeCode,
            probability: Math.round(probability),
            totalLiq,
            totalSnow: typeCode === 2 ? null : totalLiq * 10,
            meanRate, maxRate, meanIntensity, maxIntensity,
        };
    });
}
