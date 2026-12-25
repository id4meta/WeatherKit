import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import QWeather from "../src/class/QWeather.mjs";

beforeEach(() => QWeather.clearAirCurrentL1Cache());

const params = { version: 3, language: "zh", latitude: 39.904, longitude: 116.407, country: "CN" };
const okBody = { metadata: { tag: "t" }, indexes: [{ code: "cn-mee", aqi: 50 }], pollutants: [{ code: "pm25", concentration: { value: 35 } }] };

function mockCache() {
    const store = new Map(); const putCalls = [];
    return { store, putCalls,
        async match(req) { const e = store.get(req.url); return e ? new Response(e.text, { headers: { "Content-Type": "application/json" } }) : undefined; },
        async put(req, res) { const text = await res.text(); store.set(req.url, { text }); putCalls.push({ url: req.url, cc: res.headers.get("Cache-Control") }); } };
}

test("auth header: API key default, JWT bearer", () => {
    assert.deepEqual(new QWeather(params, "plainkey").headers, { "X-QW-Api-Key": "plainkey" });
    assert.deepEqual(new QWeather(params, "aaa.bbb.ccc").headers, { Authorization: "Bearer aaa.bbb.ccc" });
});

test("cache hit across instances, L2 written max-age=1800", async () => {
    const of = globalThis.fetch, oc = globalThis.caches; const mc = mockCache();
    globalThis.caches = { default: mc }; let calls = 0;
    globalThis.fetch = async () => { calls++; return new Response(JSON.stringify(okBody)); };
    try {
        const a = await new QWeather(params, "k").CurrentAirQuality();
        const b = await new QWeather(params, "k").CurrentAirQuality();
        assert.equal(calls, 1); assert.equal(mc.putCalls.length, 1);
        assert.ok(mc.putCalls[0].cc.includes("max-age=1800"));
        assert.ok(mc.putCalls[0].url.startsWith("https://cache.internal/qweather/air-current/"));
    } finally { globalThis.fetch = of; globalThis.caches = oc; }
});

test("soft/hard SWR serves stale within 1800s and refreshes via waitUntil", async () => {
    const of = globalThis.fetch, oc = globalThis.caches; const mc = mockCache();
    const staleBody = { metadata: { tag: "stale" }, indexes: [{ code: "cn-mee", aqi: 41 }], pollutants: [{ code: "pm25", concentration: { value: 20 } }] };
    const freshBody = { metadata: { tag: "fresh" }, indexes: [{ code: "cn-mee", aqi: 88 }], pollutants: [{ code: "pm25", concentration: { value: 55 } }] };
    const staleCachedAt = Date.now() - 900 * 1000;
    const key = "https://cache.internal/qweather/air-current/https%3A%2F%2Fdevapi.qweather.com/39.90,116.41";
    mc.store.set(key, { text: JSON.stringify({ cachedAt: staleCachedAt, body: staleBody }) });
    globalThis.caches = { default: mc };
    let calls = 0;
    const background = [];
    globalThis.fetch = async () => { calls++; return new Response(JSON.stringify(freshBody)); };
    try {
        const first = await new QWeather(params, "k", "devapi.qweather.com", p => background.push(p)).CurrentAirQuality();
        assert.equal(first.index, 41);
        assert.ok(first.metadata.expireTime - first.metadata.readTime >= 1800, "SWR cached AQ must keep >=30m client expireTime so map pin never turns into --");
        assert.equal(first.metadata.language, "zh");
        await Promise.all(background);
        assert.equal(calls, 1);
        const second = await new QWeather(params, "k").CurrentAirQuality();
        assert.equal(second.index, 88);
    } finally { globalThis.fetch = of; globalThis.caches = oc; }
});

test("failure not cached", async () => {
    const of = globalThis.fetch, oc = globalThis.caches; const mc = mockCache();
    globalThis.caches = { default: mc }; let calls = 0;
    globalThis.fetch = async () => { calls++; return new Response(JSON.stringify({ error: { code: 401 } })); };
    try {
        await new QWeather(params, "k").CurrentAirQuality();
        await new QWeather(params, "k").CurrentAirQuality();
        assert.equal(calls, 2); assert.equal(mc.putCalls.length, 0);
    } finally { globalThis.fetch = of; globalThis.caches = oc; }
});

test("concurrent singleflight merges", async () => {
    const of = globalThis.fetch, oc = globalThis.caches;
    globalThis.caches = { default: mockCache() }; let calls = 0;
    globalThis.fetch = async () => { calls++; await new Promise(r => setTimeout(r, 30)); return new Response(JSON.stringify(okBody)); };
    try {
        await Promise.all([new QWeather(params, "k").CurrentAirQuality(), new QWeather(params, "k").CurrentAirQuality(), new QWeather(params, "k").CurrentAirQuality()]);
        assert.equal(calls, 1);
    } finally { globalThis.fetch = of; globalThis.caches = oc; }
});
