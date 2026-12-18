import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";

globalThis.$environment = { "surge-version": "test" };
globalThis.$persistentStore = { read: () => null, write: () => true };
globalThis.$argument = { LogLevel: "OFF", Storage: "Argument" };

const [
    { default: WeatherAlerts },
    { default: QWeather },
    { default: AirQualityScale },
    { default: AirQuality },
    { default: ForecastNextHour },
    { Response },
    { Response: ResponseDev },
    { Request: RequestDev },
    { default: database },
    { isInMainlandChina },
] = await Promise.all([
    import("../src/class/WeatherAlerts.mjs"),
    import("../src/class/QWeather.mjs"),
    import("../src/class/AirQualityScale.mjs"),
    import("../src/class/AirQuality.mjs"),
    import("../src/class/ForecastNextHour.mjs"),
    import("../src/process/Response.mjs"),
    import("../src/process/Response.dev.mjs"),
    import("../src/process/Request.dev.mjs"),
    import("../src/function/database.mjs"),
    import("../src/function/mainlandChinaFence.mjs"),
]);

beforeEach(() => {
    QWeather.clearHistoricalAirCache();
    QWeather.clearAlertPageL1Cache();
    delete globalThis.$httpClient;
    globalThis.$argument = { LogLevel: "OFF", Storage: "Argument" };
});

test("mergeAlerts replaces placeholder expire/eventEnd times but keeps real times", () => {
    const appleAlerts = [
        {
            areaId: "101",
            areaName: "某市",
            description: "暴雨黄色预警",
            phenomenon: "Other",
            severity: "MODERATE",
            effectiveTime: 253402214400,
            eventEndTime: "9999-12-31T23:59:59.000Z",
            expireTime: 253402214400,
        },
    ];
    WeatherAlerts.mergeAlerts(appleAlerts, [
        {
            areaId: "101",
            areaName: "某市",
            description: "某市气象台发布暴雨黄色预警",
            eventName: "暴雨黄色预警",
            guidelines: [],
            severity: "moderate",
            effectiveTime: "2026-08-12T09:50:00.000Z",
            eventEndTime: "2026-08-13T09:50:00.000Z",
            expireTime: "2026-08-14T09:50:00.000Z",
        },
    ]);
    assert.equal(appleAlerts[0].eventEndTime, Date.parse("2026-08-13T09:50:00.000Z") / 1000);
    assert.equal(appleAlerts[0].expireTime, Date.parse("2026-08-14T09:50:00.000Z") / 1000);
    // effectiveTime 不在占位覆盖范围内，保持原值。
    assert.equal(appleAlerts[0].effectiveTime, 253402214400);

    const realExpire = Date.parse("2026-08-15T09:50:00.000Z") / 1000;
    const kept = [{ ...appleAlerts[0], eventEndTime: realExpire, expireTime: realExpire }];
    WeatherAlerts.mergeAlerts(kept, [
        {
            areaId: "101",
            areaName: "某市",
            description: "某市气象台发布暴雨黄色预警",
            eventName: "暴雨黄色预警",
            guidelines: [],
            severity: "moderate",
            eventEndTime: "2026-08-16T09:50:00.000Z",
            expireTime: "2026-08-16T09:50:00.000Z",
        },
    ]);
    assert.equal(kept[0].eventEndTime, realExpire, "real eventEndTime must not be overwritten");
    assert.equal(kept[0].expireTime, realExpire, "real expireTime must not be overwritten");
});

test("non-v3 JSON passes through unreserialized outside availability", async () => {
    const body = '{ "a": 1.0, "b": [1,  2] }';
    for (const handler of [Response, ResponseDev]) {
        const response = await handler(
            { url: "https://weatherkit.apple.com/api/v1/other/en-US/22.5431/114.0579" },
            { status: 200, headers: { "Content-Type": "application/json", "Content-Length": String(body.length) }, body },
        );
        assert.equal(response.body, body, "passthrough JSON must keep its exact formatting");
        assert.equal(response.headers["Content-Length"], String(body.length));
    }
});

test("availability JSON tolerates invalid bodies and rewrites bodyBytes with clean headers", async () => {
    for (const handler of [Response, ResponseDev]) {
        const invalid = await handler(
            { url: "https://weatherkit.apple.com/api/v1/availability/en-US/22.5431/114.0579" },
            { status: 200, headers: { "Content-Type": "application/json", "Content-Length": "8" }, body: "not json" },
        );
        assert.equal(invalid.body, "not json", "unparseable availability body must pass through");
        assert.equal(invalid.headers["Content-Length"], "8");

        const badBytes = new Uint8Array([0xff, 0xfe]);
        const undecodable = await handler(
            { url: "https://weatherkit.apple.com/api/v1/availability/en-US/22.5431/114.0579" },
            { status: 200, headers: { "Content-Type": "application/json", "Content-Length": "2" }, body: "", bodyBytes: badBytes },
        );
        assert.equal(undecodable.bodyBytes, badBytes, "undecodable bodyBytes must pass through untouched");
        assert.equal(undecodable.headers["Content-Length"], "2");

        const appleCapabilities = ["currentWeather"];
        const expected = [...new Set([...appleCapabilities, ...database.WeatherKit.Configs.Availability.v2])];
        const rewritten = await handler(
            { url: "https://weatherkit.apple.com/api/v1/availability/en-US/22.5431/114.0579" },
            {
                status: 200,
                headers: { "Content-Type": "application/json", "content-length": "999", ETag: "old" },
                body: "",
                bodyBytes: new TextEncoder().encode(JSON.stringify(appleCapabilities)),
            },
        );
        assert.deepEqual(JSON.parse(rewritten.body), expected);
        assert.equal(rewritten.bodyBytes, undefined, "rewritten availability must drop stale bodyBytes");
        assert.equal(rewritten.headers["content-length"], undefined, "rewritten availability must drop stale Content-Length");
        assert.equal(rewritten.headers.ETag, undefined);
        assert.equal(rewritten.headers["Cache-Control"], "private, max-age=3600");
    }
});

function historicalBody() {
    const cnHour = new Date(Date.now() + 8 * 3600 * 1000).getUTCHours();
    const pad = n => String(n).padStart(2, "0");
    const yesterday = new Date(Date.now() + 8 * 3600 * 1000 - 24 * 3600 * 1000);
    const ymd = `${yesterday.getUTCFullYear()}-${pad(yesterday.getUTCMonth() + 1)}-${pad(yesterday.getUTCDate())}`;
    return {
        code: "200",
        fxLink: "https://www.qweather.com/",
        airHourly: [{ pubTime: `${ymd}T${pad(cnHour)}:00+08:00`, aqi: "42", level: "2", primary: "pm25", pm25: "30" }],
    };
}

function createMockCache() {
    const store = new Map();
    const putCalls = [];
    return {
        putCalls,
        async match(request) {
            const entry = store.get(request.url);
            return entry ? new globalThis.Response(entry.text, { headers: { "Content-Type": "application/json" } }) : undefined;
        },
        async put(request, response) {
            const text = await response.text();
            store.set(request.url, { text });
            putCalls.push({ url: request.url, cacheControl: response.headers.get("Cache-Control") ?? "" });
        },
    };
}

test("HistoricalAir singleflights, then serves L1 and L2 without refetching", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    const mockCache = createMockCache();
    globalThis.caches = { default: mockCache };
    let fetchCalls = 0;
    globalThis.fetch = async () => {
        fetchCalls += 1;
        await new Promise(resolve => setTimeout(resolve, 30));
        return new globalThis.Response(JSON.stringify(historicalBody()), { headers: { "Content-Type": "application/json" } });
    };
    const waitUntilTasks = [];
    const params = { country: "CN", language: "zh-CN", latitude: 22.54, longitude: 114.06, version: "v2" };
    const makeProvider = () => new QWeather(params, "test-token", undefined, task => waitUntilTasks.push(task));
    try {
        const [first, second] = await Promise.all([
            makeProvider().YesterdayAirQuality({ id: "101280601", iso: "CN" }),
            makeProvider().YesterdayAirQuality({ id: "101280601", iso: "CN" }),
        ]);
        assert.equal(first.index, 42);
        assert.equal(second.index, 42);
        assert.equal(fetchCalls, 1, "concurrent HistoricalAir calls must singleflight");
        await Promise.all(waitUntilTasks);
        assert.equal(mockCache.putCalls.length, 1);
        assert.match(mockCache.putCalls[0].url, /historical-air\/101280601\/\d{8}$/);
        assert.ok(mockCache.putCalls[0].cacheControl.includes("max-age=21600"), `L2 TTL must be 6h, got ${mockCache.putCalls[0].cacheControl}`);

        const third = await makeProvider().YesterdayAirQuality({ id: "101280601", iso: "CN" });
        assert.equal(third.index, 42);
        assert.equal(fetchCalls, 1, "L1 hit must not refetch");

        QWeather.clearHistoricalAirCache();
        const fourth = await makeProvider().YesterdayAirQuality({ id: "101280601", iso: "CN" });
        assert.equal(fourth.index, 42);
        assert.equal(fetchCalls, 1, "L2 hit must not refetch");
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("HistoricalAir failures are not cached and the next call retries", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.caches = { default: createMockCache() };
    let fetchCalls = 0;
    globalThis.fetch = async () => {
        fetchCalls += 1;
        const body = fetchCalls === 1 ? { code: "204" } : historicalBody();
        return new globalThis.Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
    };
    try {
        const provider = new QWeather({ country: "CN", language: "zh-CN", latitude: 39.9, longitude: 116.4, version: "v2" }, "test-token");
        const failed = await provider.YesterdayAirQuality({ id: "101010100", iso: "CN" });
        assert.equal(failed.categoryIndex, -1);
        const retried = await provider.YesterdayAirQuality({ id: "101010100", iso: "CN" });
        assert.equal(retried.index, 42);
        assert.equal(fetchCalls, 2, "failed HistoricalAir must not be cached");
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("AirQualityCurrent dedupes concurrent calls within an instance", async () => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = async () => {
        fetchCalls += 1;
        await new Promise(resolve => setTimeout(resolve, 30));
        return new globalThis.Response(
            JSON.stringify({
                metadata: { tag: "test" },
                indexes: [{ aqi: "46", code: "us-epa", level: null, primaryPollutant: { code: "pm25" } }],
                pollutants: [{ code: "pm25", concentration: { unit: "μg/m3", value: 12 }, subIndexes: [{ aqi: 46, code: "us-epa" }] }],
            }),
            { headers: { "Content-Type": "application/json" } },
        );
    };
    try {
        const provider = new QWeather({ country: "US", language: "en", latitude: 40.7, longitude: -74, version: "v2" }, "test-token");
        const [first, second] = await Promise.all([provider.CurrentAirQuality(), provider.CurrentAirQuality()]);
        assert.equal(first.index, 46);
        assert.equal(second.index, 46);
        assert.equal(fetchCalls, 1, "concurrent AirQualityCurrent calls must dedupe");
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("AirQualityScale builds identical bodies from the static config and cached JSON", () => {
    const first = new AirQualityScale().Build("zh-CN", "HK.AQHI");
    first.headers["Content-Type"] = "mutated";
    const second = new AirQualityScale().Build("zh-Hans-CN", "HK.AQHI");
    assert.equal(second.body, first.body, "language aliases must share the cached serialized scale");
    assert.equal(second.headers["Content-Type"], "application/json", "mutating returned headers must not pollute later builds");
    assert.equal(JSON.parse(second.body).name, "HK.AQHI");
    assert.equal(new AirQualityScale().Build("zh-CN", "NOPE"), undefined);
    assert.equal(new AirQualityScale().Build("xx", "HK.AQHI"), undefined);
});

test("hoisted ForecastNextHour and AirQuality constants keep their behavior", () => {
    // 否定模式复用：连续调用结果一致（全局正则 lastIndex 不残留）。
    for (let i = 0; i < 3; i++) {
        assert.equal(ForecastNextHour.PrecipitationType("No rain in the next two hours"), "CLEAR");
        assert.equal(ForecastNextHour.PrecipitationType("Rain expected"), "RAIN");
        assert.equal(ForecastNextHour.WeatherCondition("小雨"), "DRIZZLE");
    }
    assert.equal(ForecastNextHour.ConvertPrecipitationIntensity(0.05, "mmph", "RAIN"), 0);
    assert.ok(ForecastNextHour.ConvertPrecipitationIntensity(1, "mmph", "SNOW") > ForecastNextHour.ConvertPrecipitationIntensity(1, "mmph", "RAIN"));
    const conditions = ForecastNextHour.Condition([
        { summaryCondition: "DRIZZLE", maxCondition: "DRIZZLE", startTime: 0, endTime: 3600, precipitationChance: 0.5, precipitationIntensity: 0.2, clear: false },
    ]);
    assert.equal(conditions[0].beginCondition, "RAIN", "condition text normalization must still apply");

    const { ugm3, mgm3, ppb } = AirQuality.Config.Units.WeatherKit;
    assert.equal(AirQuality.ConvertUnit(2.5, mgm3, ugm3), 2500);
    assert.equal(AirQuality.ConvertUnit(100, ugm3, ppb, -1, 2), 50);
    assert.equal(AirQuality.ConvertUnit(1, "NOPE", ugm3), -1);
    assert.equal(AirQuality.ScaleMatches("EU.EAQI.2414", "EU.EAQI"), true);
    assert.equal(AirQuality.ScaleMatches("EU.EAQI.beta", "EU.EAQI"), false);
});

test("dev request applies the strict alert-id pattern like prod", async () => {
    const originalFetch = globalThis.fetch;
    const fetchCalls = [];
    globalThis.fetch = async input => {
        fetchCalls.push(typeof input === "string" ? input : (input?.url ?? ""));
        return new globalThis.Response("<html></html>", { headers: { "Content-Type": "text/html; charset=utf-8" } });
    };
    try {
        for (const malicious of ["..%2F..%2Flinfen-101100701", "..-101100701", "a%2Fb-101100701", "x%26y-101100701"]) {
            const { $response } = await RequestDev({ headers: {}, method: "GET", url: `https://weatherkit.apple.com/api/v1/weatherAlerts?ids=${malicious}&lang=zh-CN` });
            assert.equal($response.body, "[]", `malicious id ${malicious} must not reach the alert page fetcher in dev`);
        }
        assert.equal(fetchCalls.length, 0);
        for (const valid of ["linfen-101100701", "jian'an-101180407"]) {
            const { $response } = await RequestDev({ headers: {}, method: "GET", url: `https://weatherkit.apple.com/api/v1/weatherAlerts?ids=${valid}&lang=zh-CN` });
            assert.equal($response.body, "[]");
        }
        assert.equal(fetchCalls.length, 2, "valid ids must reach the alert page fetcher in dev");
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("fence division short-circuit keeps known inside/outside verdicts", () => {
    assert.equal(isInMainlandChina(39.9042, 116.4074), true, "北京");
    assert.equal(isInMainlandChina(22.5431, 114.0579), true, "深圳福田");
    assert.equal(isInMainlandChina(18.2528, 109.5119), true, "三亚市区");
    assert.equal(isInMainlandChina(37.5665, 126.978), false, "韩国首尔");
    assert.equal(isInMainlandChina(21.0285, 105.8542), false, "越南河内");
    assert.equal(isInMainlandChina(24.4321, 118.3171), false, "金门");
});
