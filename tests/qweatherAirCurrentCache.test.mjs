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

test("cache hit across instances, L2 written max-age=300", async () => {
    const of = globalThis.fetch, oc = globalThis.caches; const mc = mockCache();
    globalThis.caches = { default: mc }; let calls = 0;
    globalThis.fetch = async () => { calls++; return new Response(JSON.stringify(okBody)); };
    try {
        const a = await new QWeather(params, "k").CurrentAirQuality();
        const b = await new QWeather(params, "k").CurrentAirQuality();
        assert.equal(calls, 1); assert.equal(mc.putCalls.length, 1);
        assert.ok(mc.putCalls[0].cc.includes("max-age=300"));
        assert.ok(mc.putCalls[0].url.startsWith("https://cache.internal/qweather/air-current/"));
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
