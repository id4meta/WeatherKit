import assert from "node:assert/strict";
import test from "node:test";
import { aggregateHighlights, injectHighlights, inspectHighlightsSlot, tableSlotFieldPos, indirect, rootTablePos } from "../src/class/Highlights.mjs";

// 构造最小 v3 根表 fixture：slot15 -> HighlightsRoot{metadata 空表, "zh-CN", items[]}
function fixture(itemsLength = 0) {
    const buf = new Uint8Array(512);
    const view = new DataView(buf.buffer);
    const table = (pos, slots) => {
        // slots: {index: offsetWithinTable}
        const vtablePos = pos + 64;
        const count = Math.max(...Object.keys(slots).map(Number), 0) + 1;
        view.setUint16(vtablePos, 4 + count * 2, true);
        view.setUint16(vtablePos + 2, 32, true);
        for (const [i, at] of Object.entries(slots)) view.setUint16(vtablePos + 4 + Number(i) * 2, at, true);
        view.setInt32(pos, pos - vtablePos, true);
        return pos;
    };
    view.setUint32(0, 4, true); // root at 4
    const root = table(4, { 15: 4 });
    const highlights = table(128, { 0: 4, 1: 8, 2: 12 });
    view.setUint32(root + 4, highlights - (root + 4), true);
    const metadata = table(256, {});
    view.setUint32(highlights + 4, metadata - (highlights + 4), true);
    const langPos = 320;
    view.setUint32(langPos, 5, true);
    buf.set(new TextEncoder().encode("zh-CN"), langPos + 4);
    view.setUint32(highlights + 8, langPos - (highlights + 8), true);
    const vectorPos = 384;
    view.setUint32(vectorPos, itemsLength, true);
    view.setUint32(highlights + 12, vectorPos - (highlights + 12), true);
    return buf.subarray(0, 448);
}

const readString = (bytes, fieldPos) => {
    const pos = indirect(bytes, fieldPos);
    const len = new DataView(bytes.buffer, bytes.byteOffset).getUint32(pos, true);
    return new TextDecoder().decode(bytes.subarray(pos + 4, pos + 4 + len));
};
const slot = (bytes, tablePos, i) => tableSlotFieldPos(bytes, tablePos, i);
const u8At = (b, p) => b[p];
const u32At = (b, p) => new DataView(b.buffer, b.byteOffset).getUint32(p, true);
const f32At = (b, p) => new DataView(b.buffer, b.byteOffset).getFloat32(p, true);

function parseFirstItem(bytes) {
    const root = rootTablePos(bytes);
    const highlights = indirect(bytes, slot(bytes, root, 15));
    const vector = indirect(bytes, slot(bytes, highlights, 2));
    const count = u32At(bytes, vector);
    const item = indirect(bytes, vector + 4);
    const details = indirect(bytes, slot(bytes, item, 6));
    return { count, item, details, highlights };
}

const NOW = Math.floor(Date.parse("2026-12-20T18:00:00+08:00") / 1000);
const hour = (offsetH, amount, chance, code = "RAIN", temperature = 10) => ({
    forecastStart: NOW + offsetH * 3600, precipitationAmount: amount,
    precipitationChance: chance, conditionCode: code, temperature,
});

test("编码反向逐槽解析：类型与偏移合法", () => {
    const items = aggregateHighlights([hour(1, 2, 80), hour(2, 4, 90)], { nowSec: NOW });
    assert.equal(items.length, 1);
    const out = injectHighlights(fixture(), items);
    const { count, item, details } = parseFirstItem(out);
    assert.equal(count, 1);
    assert.equal(u8At(out, slot(out, item, 0)), 1);
    assert.equal(u32At(out, slot(out, item, 1)), NOW + 3600);
    assert.equal(u32At(out, slot(out, item, 2)), NOW + 3 * 3600);
    assert.equal(readString(out, slot(out, item, 3)), "附近有阵雨");
    assert.match(readString(out, slot(out, item, 4)), /预计 19:00 至 21:00 有降雨。/);
    assert.equal(slot(out, item, 5), 0);
    const types = indirect(out, slot(out, details, 0));
    assert.equal(u32At(out, types), 1); assert.equal(u8At(out, types + 4), 2);
    assert.equal(u8At(out, slot(out, details, 1)), 90);
    const fixed = indirect(out, slot(out, details, 2));
    assert.equal(u8At(out, fixed + 4), 1);
    const liq = indirect(out, slot(out, details, 3));
    assert.equal(f32At(out, slot(out, liq, 0)), 6);
    assert.equal(f32At(out, slot(out, liq, 2)), 6);
    const snow = indirect(out, slot(out, details, 4));
    assert.equal(slot(out, snow, 0), 0); // 无雪空表
    assert.equal(f32At(out, slot(out, details, 5)), 3);
    assert.equal(f32At(out, slot(out, details, 6)), 4);
    assert.ok(f32At(out, slot(out, details, 8)) >= f32At(out, slot(out, details, 7)));
    assert.ok(f32At(out, slot(out, details, 7)) > 0);
});

test("prob 30-49 文案与正在降水文案", () => {
    const maybe = aggregateHighlights([hour(2, 0.5, 40)], { nowSec: NOW });
    assert.match(maybe[0].summary, /可能有降雨。/);
    const ongoing = aggregateHighlights([hour(0, 1, 80), hour(1, 1, 80)], { nowSec: NOW + 600 });
    assert.match(ongoing[0].summary, /预计降雨持续至 20:00。/);
});

test("降雪与雨夹雪类型/文案/雪量", () => {
    const snow = aggregateHighlights([hour(1, 1, 70, "SNOW", -2)], { nowSec: NOW });
    assert.equal(snow[0].typeCode, 3); assert.equal(snow[0].title, "附近有阵雪"); assert.equal(snow[0].totalSnow, 10);
    const sleet = aggregateHighlights([hour(1, 1, 70, "FREEZING_DRIZZLE", 0)], { nowSec: NOW });
    assert.equal(sleet[0].typeCode, 7); assert.equal(sleet[0].title, "附近有雨夹雪");
});

test("多段截断 3 段、间隔 1h 合并、无降水空", () => {
    const hours = [hour(1, 1, 80), hour(2, 0, 0), hour(3, 1, 80), hour(6, 1, 80), hour(10, 1, 80), hour(14, 1, 80)];
    const items = aggregateHighlights(hours, { nowSec: NOW });
    assert.equal(items.length, 3);
    assert.equal(items[0].end, NOW + 4 * 3600); // 间隔合并
    assert.deepEqual(aggregateHighlights([hour(1, 0, 10), hour(2, 0.01, 20)], { nowSec: NOW }), []);
    const original = fixture();
    assert.equal(injectHighlights(original, []), original);
});

test("原厂非空不覆盖、slot15 缺失原样", () => {
    const items = aggregateHighlights([hour(1, 1, 80)], { nowSec: NOW });
    const nonempty = fixture(2);
    assert.equal(inspectHighlightsSlot(nonempty).state, "nonempty");
    assert.equal(injectHighlights(nonempty, items), nonempty);
    const absent = new Uint8Array(64);
    new DataView(absent.buffer).setUint32(0, 4, true);
    new DataView(absent.buffer).setInt32(4, 4 - 32, true);
    new DataView(absent.buffer).setUint16(32, 4, true);
    assert.equal(injectHighlights(absent, items), absent);
});

test("跨天文案标注明天", () => {
    const items = aggregateHighlights([hour(8, 1, 80)], { nowSec: NOW });
    assert.match(items[0].summary, /明天02:00/);
});

test("畸形字节安全返回 absent 且注入原样返回", () => {
    const items = aggregateHighlights([hour(1, 1, 80)], { nowSec: NOW });
    const malformed = new Uint8Array([1, 2, 3]);
    assert.equal(inspectHighlightsSlot(malformed).state, "absent");
    assert.equal(injectHighlights(malformed, items), malformed);
});

function allDetailsF32(bytes) {
    const { details } = parseFirstItem(bytes);
    const values = [];
    for (const s of [3, 4]) {
        const range = indirect(bytes, slot(bytes, details, s));
        for (let i = 0; i < 3; i++) {
            const p = slot(bytes, range, i);
            if (p) values.push(f32At(bytes, p));
        }
    }
    for (const s of [5, 6, 7, 8]) values.push(f32At(bytes, slot(bytes, details, s)));
    return values;
}

test("真实结构：adapt 后 precipitationAmount 对象形状不产生 NaN 且 4 字节对齐", () => {
    // 调用点在 adaptWK3PrecipitationAmount 之后，实际为 {expected,minimum,maximum}
    const adapted = (offsetH, amount, chance) => ({
        forecastStart: NOW + offsetH * 3600,
        precipitationAmount: { expected: amount, minimum: amount, maximum: amount },
        precipitationChance: chance, conditionCode: ["RAIN"], temperature: 10,
    });
    const items = aggregateHighlights([adapted(1, 2, 80), adapted(2, 4, 90)], { nowSec: NOW });
    assert.equal(items[0].totalLiq, 6);
    assert.equal(items[0].meanRate, 3);
    assert.equal(items[0].maxRate, 4);
    const out = injectHighlights(fixture(), items);
    assert.equal(out.length % 4, 0);
    const values = allDetailsF32(out);
    assert.ok(values.length >= 7);
    for (const v of values) assert.ok(Number.isFinite(v) && !Number.isNaN(v) && v >= 0, `f32=${v}`);
});

test("仅概率触发：value=0/缺失/NaN 时 f32 全有限且有最小正值下限", () => {
    const cases = [
        [hour(1, 0, 60), hour(2, 0, 70)],
        [{ forecastStart: NOW + 3600, precipitationChance: 60, conditionCode: "RAIN", temperature: 10 }],
        [hour(1, Number.NaN, 60), hour(2, { expected: Number.NaN }, 60)],
        [hour(1, 0, 40, "SNOW", -2)], // 降雪空量：snow range 亦须有限
    ];
    for (const hours of cases) {
        const items = aggregateHighlights(hours, { nowSec: NOW });
        assert.equal(items.length, 1);
        assert.ok(items[0].meanRate >= 0.05 && items[0].maxRate >= 0.05);
        assert.ok(items[0].maxIntensity >= items[0].meanIntensity && items[0].meanIntensity > 0);
        const out = injectHighlights(fixture(), items);
        assert.equal(out.length % 4, 0, `len=${out.length}`);
        for (const v of allDetailsF32(out)) assert.ok(Number.isFinite(v) && !Number.isNaN(v), `f32=${v}`);
    }
});

test("起止同一天省略结束时间重复日前缀", () => {
    const tomorrow = aggregateHighlights([hour(27, 1, 80)], { nowSec: NOW });
    assert.equal(tomorrow[0].summary, "预计 明天21:00 至 22:00 有降雨。");
    const weekday = aggregateHighlights([hour(47, 1, 80)], { nowSec: NOW });
    assert.match(weekday[0].summary, /^预计 周.17:00 至 18:00 有降雨。$/);
});

test("标题按状态/时长/提前量区分且不含强度词", () => {
    const ongoingRain = aggregateHighlights([hour(0, 1, 80), hour(1, 1, 80)], { nowSec: NOW + 600 });
    assert.equal(ongoingRain[0].title, "降雨持续");

    const ongoingSnow = aggregateHighlights([hour(0, 1, 80, "SNOW", -2), hour(1, 1, 80, "SNOW", -2)], { nowSec: NOW + 600 });
    assert.equal(ongoingSnow[0].title, "降雪持续");

    const shortRain = aggregateHighlights([hour(1, 1, 80), hour(2, 1, 80)], { nowSec: NOW });
    assert.equal(shortRain[0].title, "附近有阵雨");

    const longRain = aggregateHighlights([hour(1, 1, 80), hour(2, 1, 80), hour(3, 1, 80), hour(4, 1, 80)], { nowSec: NOW });
    assert.equal(longRain[0].title, "即将降雨");

    const longSnow = aggregateHighlights([hour(1, 1, 80, "SNOW", -2), hour(2, 1, 80, "SNOW", -2), hour(3, 1, 80, "SNOW", -2), hour(4, 1, 80, "SNOW", -2)], { nowSec: NOW });
    assert.equal(longSnow[0].title, "即将降雪");

    const farRain = aggregateHighlights([hour(8, 1, 80)], { nowSec: NOW });
    assert.equal(farRain[0].title, "预计有降雨");

    const maybeShort = aggregateHighlights([hour(1, 0.5, 40)], { nowSec: NOW });
    assert.equal(maybeShort[0].title, "可能有降雨");
    const maybeLong = aggregateHighlights([hour(1, 0.5, 40), hour(2, 0.5, 40), hour(3, 0.5, 40), hour(4, 0.5, 40)], { nowSec: NOW });
    assert.equal(maybeLong[0].title, "可能有降雨");

    for (const code of ["HEAVY_RAIN", "HEAVY_SNOW", "BLIZZARD"]) {
        const temp = code === "HEAVY_RAIN" ? 10 : -3;
        const [item] = aggregateHighlights([hour(1, 15, 90, code, temp)], { nowSec: NOW });
        assert.doesNotMatch(item.title, /[大暴小]/, `${code} title=${item.title}`);
        assert.doesNotMatch(item.summary, /[大暴小]/, `${code} summary=${item.summary}`);
    }
});

test("雷阵雨与冰雹文案区分且底层保持 typeCode=2 并通过二进制注入", () => {
    const [thunder] = aggregateHighlights([hour(1, 2, 85, "THUNDERSTORMS", 22)], { nowSec: NOW });
    assert.equal(thunder.typeCode, 2);
    assert.equal(thunder.totalSnow, null);
    assert.equal(thunder.title, "附近有雷阵雨");
    assert.match(thunder.summary, /雷阵雨/);

    const [hailNear] = aggregateHighlights([hour(1, 2, 85, "HAIL", 8)], { nowSec: NOW });
    assert.equal(hailNear.typeCode, 2);
    assert.equal(hailNear.totalSnow, null);
    assert.equal(hailNear.title, "附近有冰雹");
    assert.match(hailNear.summary, /冰雹/);

    const [hailOngoing] = aggregateHighlights([hour(0, 2, 85, "HAIL", 8)], { nowSec: NOW + 600 });
    assert.equal(hailOngoing.typeCode, 2);
    assert.equal(hailOngoing.title, "附近有冰雹");
    assert.match(hailOngoing.summary, /预计冰雹持续至/);

    const out = injectHighlights(fixture(), [thunder, hailNear]);
    assert.equal(out.length % 4, 0);
    const { count, details } = parseFirstItem(out);
    assert.equal(count, 2);
    const types = indirect(out, slot(out, details, 0));
    assert.equal(u8At(out, types + 4), 2);
});

test("混合相态段按峰值降水量小时选取代表相态，零雨量按最高概率小时选取", () => {
    const [rainToSnow] = aggregateHighlights([
        hour(1, 0.2, 60, "RAIN", 2),
        hour(2, 2.5, 85, "SNOW", -1),
        hour(3, 1.5, 80, "SNOW", -1),
    ], { nowSec: NOW });
    assert.equal(rainToSnow.typeCode, 3);
    assert.equal(rainToSnow.title, "即将降雪");
    assert.match(rainToSnow.summary, /降雪/);
    assert.ok(rainToSnow.totalSnow > 0);

    const [probOnly] = aggregateHighlights([
        hour(1, 0, 35, "RAIN", 5),
        hour(2, 0, 75, "SNOW", -2),
    ], { nowSec: NOW });
    assert.equal(probOnly.typeCode, 3);
    assert.equal(probOnly.title, "附近有阵雪");
});
