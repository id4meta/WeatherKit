import assert from "node:assert/strict";
import { test } from "node:test";

import app from "../src/Hono.js";
import ColorfulClouds from "../src/class/ColorfulClouds.mjs";
import QWeather from "../src/class/QWeather.mjs";
import { Request } from "../src/process/Request.mjs";

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function realtimeBody() {
    return {
        status: "ok",
        server_time: 1795415760,
        location: [114.06, 22.54],
        result: {
            realtime: {
                status: "ok",
                skycon: "CLEAR_DAY",
                humidity: 0.6,
                precipitation: { local: { intensity: 0 } },
                pressure: 101000,
                temperature: 22,
                apparent_temperature: 22,
                visibility: 10,
                wind: { direction: 90, speed: 3 },
                air_quality: { aqi: { chn: 35, usa: 35 }, pm25: 12, pm10: 20, o3: 40, so2: 5, no2: 10, co: 0.5, description: { chn: "优", usa: "Good" } },
            },
            alert: { status: "ok", content: [] },
        },
    };
}

function weatherBody() {
    return {
        status: "ok",
        server_time: Math.floor(Date.now() / 1000),
        location: [114.06, 22.54],
        result: {
            realtime: realtimeBody().result.realtime,
            minutely: { status: "ok", description: "未来2小时无降水", precipitation_2h: Array.from({ length: 120 }, () => 0), probability: [0, 0, 0, 0] },
            hourly: { status: "ok", skycon: [{ value: "CLEAR_DAY", datetime: new Date(1795415760 * 1000).toISOString() }] },
            daily: { status: "ok", skycon: [{ value: "CLEAR_DAY", date: "2026-11-26T00:00:00+08:00" }] },
            alert: { status: "ok", content: [] },
        },
    };
}

const alertPageHtml = `<!doctype html><html><head><title>建邺天气预警</title></head><body>
<h1 class="c-submenu__location">建邺</h1>
<div class="c-city-warning-events warning--orange">
<h3>建邺区气象台发布雷暴橙色预警信号。</h3>
<p>发布日期：2026-07-31T11:00:00+08:00</p>
<p class="warning-events__txt">预计午后将出现雷暴天气。</p>
</div></body></html>`;

test("non-CN weather request streams through native fetch with headers and 304 intact", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.caches = undefined;
    const calls = [];
    globalThis.fetch = async (url, init) => {
        calls.push({ url: String(url), init });
        return new Response(null, { status: 304, headers: { ETag: '"abc"' } });
    };
    try {
        const res = await app.request("https://weatherkit.test/api/v3/weather/zh-Hans/22.32/114.17?country=CN&dataSets=airQuality", {
            headers: { "User-Agent": "Weather/1.0", Authorization: "Bearer jwt-token", "If-None-Match": '"abc"' },
        });
        assert.equal(res.status, 304);
        assert.equal(res.headers.get("etag"), '"abc"');
        assert.equal(calls.length, 1, `exactly one upstream call expected, got ${JSON.stringify(calls.map(c => c.url))}`);
        // 港澳台 country=CN 已在 Request 阶段改写为 HK，透传 URL 须为改写后 URL
        assert.ok(calls[0].url.includes("weatherkit.apple.com"), calls[0].url);
        assert.ok(calls[0].url.includes("country=HK"), calls[0].url);
        // 原生 fetch 带 method；util fetch 只传 headers，可据此区分两条路径
        assert.equal(calls[0].init.method, "GET");
        const headerEntries = Object.entries(calls[0].init.headers).map(([k, v]) => [k.toLowerCase(), v]);
        assert.equal(Object.fromEntries(headerEntries).authorization, "Bearer jwt-token");
        assert.equal(Object.fromEntries(headerEntries)["if-none-match"], '"abc"');
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("CN weather request does not use native passthrough", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.caches = undefined;
    ColorfulClouds.clearL1Cache();
    const calls = [];
    globalThis.fetch = async (url, init) => {
        calls.push({ url: String(url), init });
        if (String(url).includes("api.caiyunapp.com")) return new Response(JSON.stringify(weatherBody()), { headers: { "Content-Type": "application/json" } });
        return new Response(JSON.stringify({}), { headers: { "Content-Type": "application/json" } });
    };
    try {
        const res = await app.request("https://weatherkit.test/api/v3/weather/zh-Hans/22.54/114.06?country=CN&dataSets=currentWeather,forecastDaily,forecastHourly,forecastNextHour,airQuality", {
            headers: { "User-Agent": "Weather/1.0", Authorization: "Bearer jwt-token" },
        });
        assert.equal(res.status, 200);
        const appleCalls = calls.filter(c => c.url.includes("weatherkit.apple.com"));
        assert.equal(appleCalls.length, 1);
        assert.equal(appleCalls[0].init.method, "GET", "CN must go through bounded native fetch + Response, not passthrough");
        assert.ok(appleCalls[0].init.signal, "CN upstream fetch carries an abort signal");
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("concurrent realtime requests from two instances share one upstream fetch", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.caches = undefined;
    ColorfulClouds.clearL1Cache();
    let fetchCalls = 0;
    globalThis.fetch = async () => {
        fetchCalls += 1;
        await delay(50);
        return new Response(JSON.stringify(realtimeBody()), { headers: { "Content-Type": "application/json" } });
    };
    try {
        const params = { version: "v3", language: "zh-Hans", latitude: "22.54", longitude: "114.06", country: "CN" };
        const a = new ColorfulClouds(params, "token", undefined);
        const b = new ColorfulClouds(params, "token", undefined);
        const [ra, rb] = await Promise.all([a.prefetchRealTime(), b.prefetchRealTime()]);
        assert.equal(fetchCalls, 1, `concurrent same-key requests must fetch once, got ${fetchCalls}`);
        assert.equal(ra?.status, "ok");
        assert.equal(rb?.status, "ok");
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("concurrent prefetchWeather shares one /weather fetch and populates both instances", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.caches = undefined;
    ColorfulClouds.clearL1Cache();
    let weatherCalls = 0;
    let otherCalls = 0;
    globalThis.fetch = async url => {
        if (String(url).includes("/weather?")) {
            weatherCalls += 1;
            await delay(50);
            return new Response(JSON.stringify(weatherBody()), { headers: { "Content-Type": "application/json" } });
        }
        otherCalls += 1;
        return new Response(JSON.stringify(realtimeBody()), { headers: { "Content-Type": "application/json" } });
    };
    try {
        const params = { version: "v3", language: "zh-Hans", latitude: "22.54", longitude: "114.06", country: "CN" };
        const a = new ColorfulClouds(params, "token", undefined);
        const b = new ColorfulClouds(params, "token", undefined);
        const opts = { needRealtime: true, needMinutely: true, needHourly: true, needDaily: true };
        await Promise.all([a.prefetchWeather(opts), b.prefetchWeather(opts)]);
        assert.equal(weatherCalls, 1, `concurrent prefetchWeather must fetch /weather once, got ${weatherCalls}`);
        // 后到实例的私有 #cache 已填充：实况/逐分钟直接命中实例缓存，零新增回源
        const realtime = await b.prefetchRealTime();
        assert.equal(realtime?.result?.realtime?.status, "ok");
        const minutely = await b.prefetchMinutely();
        assert.equal(minutely?.result?.minutely?.status, "ok");
        assert.equal(otherCalls, 0, `populated instance must not refetch, got ${otherCalls} extra calls`);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("concurrent alert page requests share one upstream fetch", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.caches = undefined;
    QWeather.clearAlertPageL1Cache();
    let fetchCalls = 0;
    globalThis.fetch = async () => {
        fetchCalls += 1;
        await delay(50);
        return new Response(alertPageHtml, { headers: { "Content-Type": "text/html; charset=utf-8" } });
    };
    try {
        const [first, second] = await Promise.all([
            QWeather.FetchWeatherAlertPage("jianye-101190110", "zh-CN", {}),
            QWeather.FetchWeatherAlertPage("jianye-101190110", "zh-CN", {}),
        ]);
        assert.equal(fetchCalls, 1, `concurrent same-key alert page requests must fetch once, got ${fetchCalls}`);
        assert.equal(first.alerts.length, 1);
        assert.equal(second.alerts.length, 1);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("out-of-range alert coordinates return empty alerts without upstream fetch", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.caches = undefined;
    const calls = [];
    globalThis.fetch = async url => {
        calls.push(String(url));
        return new Response(JSON.stringify({}), { headers: { "Content-Type": "application/json" } });
    };
    try {
        for (const ids of ["999,999", "-91,114.06", "22.54,181"]) {
            const { $response } = await Request({
                method: "GET",
                url: `https://weatherkit.apple.com/api/v1/weatherAlerts?ids=${encodeURIComponent(ids)}&lang=zh-CN&country=CN`,
                headers: { "User-Agent": "Weather/1.0" },
            });
            assert.equal($response.status, 200);
            assert.deepEqual(JSON.parse($response.body), [], `ids=${ids} must return empty alerts`);
        }
        assert.equal(calls.length, 0, `out-of-range coordinates must not reach upstream, got ${JSON.stringify(calls)}`);
        assert.ok(!calls.some(url => url.includes("undefined")), "upstream URL must never contain undefined coordinates");
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});
