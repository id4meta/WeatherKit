import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";

globalThis.$environment = { "surge-version": "test" };
globalThis.$persistentStore = { read: () => null, write: () => true };
globalThis.$argument = { LogLevel: "OFF", Storage: "Argument" };

const [{ availabilityCacheKey, clearAvailabilityL1Cache, getAvailabilityWithCache }, { default: parseWeatherKitURL }, { Response }, { Response: ResponseDev }, { default: database }, { default: app }] = await Promise.all([
    import("../src/function/availabilityCache.mjs"),
    import("../src/function/parseWeatherKitURL.mjs"),
    import("../src/process/Response.mjs"),
    import("../src/process/Response.dev.mjs"),
    import("../src/function/database.mjs"),
    import("../src/Hono.js"),
]);

beforeEach(() => {
    clearAvailabilityL1Cache();
    globalThis.$argument = { LogLevel: "OFF", Storage: "Argument" };
});

function createMockCache() {
    const store = new Map();
    return {
        store,
        putCalls: [],
        async match(request) {
            const entry = store.get(request.url);
            if (!entry) return undefined;
            return {
                headers: { get: name => entry.headers[name.toLowerCase()] ?? null },
                text: async () => entry.text,
            };
        },
        async put(request, response) {
            const text = await response.text();
            const headers = {};
            for (const [name, value] of response.headers.entries()) headers[name.toLowerCase()] = value;
            store.set(request.url, { text, headers });
            this.putCalls.push({ url: request.url, cacheControl: headers["cache-control"] });
        },
    };
}

const okResponse = capabilities => ({
    _availabilityMerged: true,
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, max-age=3600" },
    body: JSON.stringify(capabilities),
});

test("availability cache key buckets coordinates and separates country/language/params", () => {
    const keyOf = (url, resolved) => {
        const parsed = new URL(url);
        return availabilityCacheKey(parsed, parseWeatherKitURL(parsed), resolved);
    };
    const base = keyOf("https://weatherkit.apple.com/api/v1/availability/zh-Hans-CN/22.54/114.06?country=CN");
    // 同一 0.5 度网格内坐标共享键。
    assert.equal(keyOf("https://weatherkit.apple.com/api/v1/availability/zh-Hans-CN/22.74/114.24?country=CN"), base);
    // 跨网格、不同 country、不同语言、额外参数均不串键。
    assert.notEqual(keyOf("https://weatherkit.apple.com/api/v1/availability/zh-Hans-CN/23.04/114.06?country=CN"), base);
    assert.notEqual(keyOf("https://weatherkit.apple.com/api/v1/availability/zh-Hans-HK/22.54/114.06?country=HK"), base);
    assert.notEqual(keyOf("https://weatherkit.apple.com/api/v1/availability/en-CN/22.54/114.06?country=CN"), base);
    assert.notEqual(keyOf("https://weatherkit.apple.com/api/v1/availability/zh-Hans-CN/22.54/114.06?country=CN&dataSets=currentWeather"), base);
    // 无 country 参数时用围栏解析国家；坐标非法不缓存。
    assert.equal(keyOf("https://weatherkit.apple.com/api/v1/availability/zh-Hans/22.54/114.06", "CN"), base);
    assert.equal(keyOf("https://weatherkit.apple.com/api/v1/availability/zh-Hans/999/114.06", "CN"), null);
});

test("availability L1 hit returns merged JSON without refetching", async () => {
    let fetchCalls = 0;
    const fetcher = async () => {
        fetchCalls++;
        return okResponse(["currentWeather", "forecastNextHour"]);
    };
    const first = await getAvailabilityWithCache({ key: "k1", fetcher, cache: undefined });
    const second = await getAvailabilityWithCache({ key: "k1", fetcher, cache: undefined });
    assert.equal(fetchCalls, 1);
    assert.deepEqual(JSON.parse(second.body), ["currentWeather", "forecastNextHour"]);
    assert.equal(second.headers["Cache-Control"], "private, max-age=3600");
    assert.equal(first.headers["Cache-Control"], "private, max-age=3600");
});

test("availability soft-expired entry serves stale and SWR-refreshes via waitUntil", async () => {
    let nowMs = 1_000_000_000_000;
    const now = () => nowMs;
    let fetchCalls = 0;
    const fetcher = async () => okResponse([`v${++fetchCalls}`]);
    await getAvailabilityWithCache({ key: "k2", fetcher, now, cache: undefined });
    nowMs += 3601 * 1000;
    const waitUntilCalls = [];
    const stale = await getAvailabilityWithCache({ key: "k2", fetcher, now, cache: undefined, waitUntil: p => waitUntilCalls.push(p) });
    assert.deepEqual(JSON.parse(stale.body), ["v1"], "soft-expired must return stale immediately");
    assert.ok(waitUntilCalls.length >= 1, "SWR refresh must be registered with waitUntil");
    await Promise.all(waitUntilCalls);
    assert.equal(fetchCalls, 2);
    const fresh = await getAvailabilityWithCache({ key: "k2", fetcher, now, cache: undefined });
    assert.deepEqual(JSON.parse(fresh.body), ["v2"], "background refresh must replace L1");
    assert.equal(fetchCalls, 2);
});

test("availability soft-expired without waitUntil refreshes synchronously and falls back to stale on failure", async () => {
    let nowMs = 1_000_000_000_000;
    const now = () => nowMs;
    let mode = "ok1";
    const fetcher = async () => {
        if (mode === "fail") throw new Error("upstream down");
        return okResponse([mode]);
    };
    await getAvailabilityWithCache({ key: "k3", fetcher, now, cache: undefined });
    nowMs += 3601 * 1000;
    mode = "ok2";
    const fresh = await getAvailabilityWithCache({ key: "k3", fetcher, now, cache: undefined });
    assert.deepEqual(JSON.parse(fresh.body), ["ok2"], "no ctx must degrade to synchronous refresh");
    nowMs += 3601 * 1000;
    mode = "fail";
    const stale = await getAvailabilityWithCache({ key: "k3", fetcher, now, cache: undefined });
    assert.deepEqual(JSON.parse(stale.body), ["ok2"], "refresh failure within hard TTL must serve stale");
});

test("availability hard-expired entry refetches synchronously", async () => {
    let nowMs = 1_000_000_000_000;
    const now = () => nowMs;
    let fetchCalls = 0;
    const fetcher = async () => okResponse([`v${++fetchCalls}`]);
    await getAvailabilityWithCache({ key: "k4", fetcher, now, cache: undefined });
    nowMs += 21601 * 1000;
    const fresh = await getAvailabilityWithCache({ key: "k4", fetcher, now, cache: undefined, waitUntil: () => {} });
    assert.deepEqual(JSON.parse(fresh.body), ["v2"]);
    assert.equal(fetchCalls, 2);
});

test("availability failures, non-200 and auth-varying responses are never cached", async () => {
    let fetchCalls = 0;
    const failing = async () => {
        fetchCalls++;
        return { status: 502, headers: {}, body: "bad gateway" };
    };
    await getAvailabilityWithCache({ key: "k5", fetcher: failing, cache: undefined });
    await getAvailabilityWithCache({ key: "k5", fetcher: failing, cache: undefined });
    assert.equal(fetchCalls, 2, "non-200 must not be cached");

    const withCookie = async () => {
        fetchCalls++;
        return { status: 200, headers: { "Content-Type": "application/json", "set-cookie": ["a=b"] }, body: JSON.stringify(["currentWeather"]) };
    };
    await getAvailabilityWithCache({ key: "k6", fetcher: withCookie, cache: undefined });
    await getAvailabilityWithCache({ key: "k6", fetcher: withCookie, cache: undefined });
    assert.equal(fetchCalls, 4, "set-cookie response must not be cached");

    await assert.rejects(
        getAvailabilityWithCache({
            key: "k7",
            fetcher: async () => {
                throw new Error("down");
            },
            cache: undefined,
        }),
        /down/,
    );
});

test("availability L2 edge cache serves after L1 clear without refetching", async () => {
    const mockCache = createMockCache();
    let fetchCalls = 0;
    const fetcher = async () => {
        fetchCalls++;
        return okResponse(["currentWeather", "forecastNextHour"]);
    };
    await getAvailabilityWithCache({ key: "k8", fetcher, cache: mockCache });
    assert.equal(mockCache.putCalls.length, 1);
    assert.ok(mockCache.putCalls[0].cacheControl.includes("max-age=21600"));
    clearAvailabilityL1Cache();
    const hit = await getAvailabilityWithCache({ key: "k8", fetcher, cache: mockCache });
    assert.equal(fetchCalls, 1, "L2 hit must not refetch");
    assert.deepEqual(JSON.parse(hit.body), ["currentWeather", "forecastNextHour"]);
    assert.equal(hit.headers["Cache-Control"], "private, max-age=3600");
});

test("availability merge keeps forecastNextHour and sets private max-age=3600 in prod and dev", async () => {
    const appleCapabilities = ["currentWeather", "weatherMaps"];
    const expected = [...new Set([...appleCapabilities, ...database.WeatherKit.Configs.Availability.v2])];
    assert.ok(expected.includes("forecastNextHour"));
    for (const handler of [Response, ResponseDev]) {
        const response = await handler(
            { url: "https://weatherkit.apple.com/api/v1/availability/zh-Hans-CN/22.54/114.06?country=CN" },
            {
                status: 200,
                headers: { "Content-Type": "application/json", "Content-Length": "999", "Content-Encoding": "gzip", ETag: "old", "Cache-Control": "no-store" },
                body: JSON.stringify(appleCapabilities),
            },
        );
        assert.deepEqual(JSON.parse(response.body), expected);
        assert.equal(response.headers["Cache-Control"], "private, max-age=3600");
        assert.equal(response.headers["Content-Length"], undefined);
        assert.equal(response.headers["Content-Encoding"], undefined);
        assert.equal(response.headers.ETag, undefined);
    }
});

test("Hono availability route caches merged response and skips second upstream fetch", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    let fetchCalls = 0;
    globalThis.fetch = async () => {
        fetchCalls++;
        return new globalThis.Response(JSON.stringify(["currentWeather"]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
        });
    };
    globalThis.caches = { default: createMockCache() };
    try {
        const url = "https://weatherkit.test/api/v1/availability/zh-Hans-CN/22.54/114.06?country=CN";
        const init = { headers: { "User-Agent": "Weather/1.0", Authorization: "Bearer test" } };
        const first = await app.request(url, init);
        assert.equal(first.status, 200);
        assert.equal(first.headers.get("cache-control"), "private, max-age=3600");
        const firstBody = await first.json();
        assert.ok(firstBody.includes("forecastNextHour"), "merged capabilities must keep forecastNextHour");
        const second = await app.request(url, init);
        assert.equal(second.status, 200);
        assert.deepEqual(await second.json(), firstBody);
        assert.equal(fetchCalls, 1, "second availability request must hit cache, not Apple");
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("real iOS two-segment availability path parses and keys without locale", () => {
    const withCountry = new URL("https://weatherkit.apple.com/api/v1/availability/27.259/111.729?country=CN");
    const parsed = parseWeatherKitURL(withCountry);
    assert.equal(parsed.version, "v1");
    assert.equal(parsed.language, undefined);
    assert.equal(parsed.latitude, 27.259);
    assert.equal(parsed.longitude, 111.729);
    assert.equal(parsed.country, "CN");
    assert.ok(availabilityCacheKey(withCountry, parsed), "two-segment path must produce a cache key");

    // 无 country 参数：靠 resolvedCountry（地理围栏推导）入键，且与显式 country 同键。
    const noCountry = new URL("https://weatherkit.apple.com/api/v1/availability/23.130/113.264?");
    const parsedNoCountry = parseWeatherKitURL(noCountry);
    assert.equal(parsedNoCountry.version, "v1");
    assert.equal(parsedNoCountry.language, undefined);
    assert.equal(parsedNoCountry.latitude, 23.13);
    assert.equal(parsedNoCountry.longitude, 113.264);
    assert.equal(parsedNoCountry.country, undefined);
    const keyNoCountry = availabilityCacheKey(noCountry, parsedNoCountry, "CN");
    assert.ok(keyNoCountry, "missing country must fall back to resolvedCountry");
    const explicit = new URL("https://weatherkit.apple.com/api/v1/availability/23.130/113.264?country=CN");
    assert.equal(availabilityCacheKey(explicit, parseWeatherKitURL(explicit)), keyNoCountry);
    // 不同 resolvedCountry 不串键。
    assert.notEqual(availabilityCacheKey(noCountry, parsedNoCountry, "HK"), keyNoCountry);

    // 三段式旧格式仍工作，且与两段式语言段不同不串键。
    const legacy = new URL("https://weatherkit.apple.com/api/v1/availability/zh-Hans-CN/27.259/111.729?country=CN");
    assert.ok(availabilityCacheKey(legacy, parseWeatherKitURL(legacy)));
    assert.notEqual(availabilityCacheKey(legacy, parseWeatherKitURL(legacy)), availabilityCacheKey(withCountry, parsed));

    // 非法坐标仍不写入参数、键为 null；weather 两段式不误匹配。
    const invalid = new URL("https://weatherkit.apple.com/api/v1/availability/999/111.729?country=CN");
    assert.equal(parseWeatherKitURL(invalid).latitude, undefined);
    assert.equal(availabilityCacheKey(invalid, parseWeatherKitURL(invalid), "CN"), null);
    assert.equal(parseWeatherKitURL(new URL("https://weatherkit.apple.com/api/v1/weather/27.259/111.729")).version, undefined);
});

test("availability cache key prefers resolvedCountry over explicit country=CN", () => {
    const keyOf = (url, resolved) => {
        const parsed = new URL(url);
        return availabilityCacheKey(parsed, parseWeatherKitURL(parsed), resolved);
    };
    // 国行带 ?country=CN 查香港与深圳：同 0.5 度网格（lat=22.5/lon=114.0），
    // 围栏纠偏后的 resolvedCountry 不同，缓存键必须不同且分别带 HK/CN。
    const hkKey = keyOf("https://weatherkit.apple.com/api/v1/availability/22.51/114.21?country=CN", "HK");
    const szKey = keyOf("https://weatherkit.apple.com/api/v1/availability/22.54/114.06?country=CN", "CN");
    assert.ok(hkKey.includes("country=HK|lat=22.5|lon=114.0"), hkKey);
    assert.ok(szKey.includes("country=CN|lat=22.5|lon=114.0"), szKey);
    assert.notEqual(hkKey, szKey);
    // 澳门与珠海同理（lat=22.0/lon=113.5）。
    const moKey = keyOf("https://weatherkit.apple.com/api/v1/availability/22.19/113.54?country=CN", "MO");
    const zhKey = keyOf("https://weatherkit.apple.com/api/v1/availability/22.27/113.57?country=CN", "CN");
    assert.ok(moKey.includes("country=MO|lat=22.0|lon=113.5"), moKey);
    assert.ok(zhKey.includes("country=CN|lat=22.0|lon=113.5"), zhKey);
    assert.notEqual(moKey, zhKey);
    // resolvedCountry 缺失/为空时回退 URL 的 country 参数。
    assert.equal(keyOf("https://weatherkit.apple.com/api/v1/availability/22.54/114.06?country=CN"), szKey);
    assert.equal(keyOf("https://weatherkit.apple.com/api/v1/availability/22.54/114.06?country=CN", ""), szKey);
    assert.equal(keyOf("https://weatherkit.apple.com/api/v1/availability/22.54/114.06?country=cn", undefined), szKey);
});

test("Hono two-segment availability route hits L1 then L2 without refetching", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    let fetchCalls = 0;
    globalThis.fetch = async () => {
        fetchCalls++;
        return new globalThis.Response(JSON.stringify(["currentWeather"]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
        });
    };
    globalThis.caches = { default: createMockCache() };
    try {
        const init = { headers: { "User-Agent": "Weather/1.0", Authorization: "Bearer test" } };
        for (const url of [
            "https://weatherkit.test/api/v1/availability/27.259/111.729?country=CN",
            "https://weatherkit.test/api/v1/availability/23.130/113.264?",
        ]) {
            const before = fetchCalls;
            const first = await app.request(url, init);
            assert.equal(first.status, 200);
            assert.equal(first.headers.get("cache-control"), "private, max-age=3600");
            const firstBody = await first.json();
            assert.ok(firstBody.includes("forecastNextHour"));
            assert.equal(fetchCalls, before + 1, "first request fetches upstream once");
            const second = await app.request(url, init);
            assert.equal(second.status, 200);
            assert.deepEqual(await second.json(), firstBody);
            assert.equal(fetchCalls, before + 1, "second request must hit L1, not Apple");
            clearAvailabilityL1Cache();
            const third = await app.request(url, init);
            assert.equal(third.status, 200);
            assert.deepEqual(await third.json(), firstBody);
            assert.equal(fetchCalls, before + 1, "after L1 clear must hit L2, not Apple");
        }
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("availability unmerged response is never cached", async () => {
    let fetchCalls = 0;
    const fetcher = async () => {
        fetchCalls++;
        return { status: 200, headers: { "Content-Type": "application/json" }, body: JSON.stringify(["currentWeather"]) };
    };
    await getAvailabilityWithCache({ key: "unmerged", fetcher, cache: undefined });
    await getAvailabilityWithCache({ key: "unmerged", fetcher, cache: undefined });
    assert.equal(fetchCalls, 2, "missing _availabilityMerged mark must not enter L1/L2");
});

test("availability joined request refetches itself when first response is uncacheable", async () => {
    let fetchCalls = 0;
    let releaseFirst;
    const fetcher = async () => {
        fetchCalls++;
        if (fetchCalls === 1) {
            await new Promise(resolve => { releaseFirst = resolve; });
            return { status: 401, headers: {}, body: "unauthorized" };
        }
        return okResponse(["currentWeather", "forecastNextHour"]);
    };
    const firstPromise = getAvailabilityWithCache({ key: "joined-null", fetcher, cache: undefined });
    const secondPromise = getAvailabilityWithCache({ key: "joined-null", fetcher, cache: undefined });
    // 等首个 fetcher 进入等待后放行，搭车请求应独立再拉一次并成功。
    await new Promise(resolve => setTimeout(resolve, 10));
    releaseFirst();
    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    assert.equal(first.status, 401);
    assert.equal(second.status, 200);
    assert.deepEqual(JSON.parse(second.body), ["currentWeather", "forecastNextHour"]);
    assert.equal(fetchCalls, 2, "joined request must execute its own fetcher on entry===null");
});
