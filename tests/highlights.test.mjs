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

test("畸形字节抛错供调用方回退原厂", () => {
    const items = aggregateHighlights([hour(1, 1, 80)], { nowSec: NOW });
    assert.throws(() => injectHighlights(new Uint8Array([1, 2, 3]), items));
});
