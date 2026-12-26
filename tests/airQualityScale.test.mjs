import assert from "node:assert/strict";
import test from "node:test";
import { ByteBuffer } from "flatbuffers";
import { protocolSkip } from "./protocolAvailability.mjs";

globalThis.$environment = { "surge-version": "test" };
globalThis.$persistentStore = { read: () => null, write: () => true };
globalThis.$argument = { LogLevel: "OFF", Storage: "database" };

const [{ default: AirQuality }, { default: QWeather }, { default: WAQI }, { default: WeatherKit2 }, { Console }] = await Promise.all([import("../src/class/AirQuality.mjs"), import("../src/class/QWeather.mjs"), import("../src/class/WAQI.mjs"), import("../src/class/WeatherKit2.mjs"), import("@nsnanocat/util")]);
Console.logLevel = "OFF";

// 双路 mock：本地 stub util 走 $httpClient，CI 真实 util/原生 fetch 走 globalThis.fetch，
// 用同一 handler 适配两条路径，避免环境差异导致用例只在一边通过。
const installFetchFromHttpClient = () => {
    const httpClient = globalThis.$httpClient;
    globalThis.fetch = async (input, init) => {
        const request = { url: typeof input === "string" ? input : input.url, headers: init?.headers ?? input?.headers ?? {} };
        return new Promise((resolve, reject) =>
            httpClient.get(request, (error, response, body) =>
                error ? reject(error) : resolve(new globalThis.Response(body, { status: response?.status ?? 200, headers: response?.headers ?? {} })),
            ),
        );
    };
    // 删除 $httpClient 使 fetchWithTimeoutCompat 走原生 fetch 路径（CI 真实 util
    // 不认 $httpClient mock）；本地 stub util 无 $httpClient 时同样委托 globalThis.fetch。
    delete globalThis.$httpClient;
};

test("all built-in AQ algorithms use Apple versionless scale aliases", () => {
    const expectedScales = {
        UBA: "UBA",
        EU_EAQI: "EU.EAQI",
        HJ6332012: "HJ6332012",
        HJ6332025_DRAFT: "HJ6332012",
        EPA_NowCast: "EPA_NowCast",
        WAQI_InstantCast_US: "EPA_NowCast",
        WAQI_InstantCast_CN: "HJ6332012",
        WAQI_InstantCast_CN_25_DRAFT: "HJ6332012",
        HK_AQHI: "HK.AQHI",
        CA_AQHI: "CA.AQHI",
        CN_DEATH_AQHI: "CN.AQHI",
        CN_DEATH_HK_AQHI: "CN.AQHI",
        AQHI_Multi_CN: "CA.AQHI",
        AQHI_Multi_CN_HK: "CA.AQHI",
    };

    for (const [algorithm, expectedScale] of Object.entries(expectedScales)) {
        assert.equal(AirQuality.ToWeatherKitScale(AirQuality.Config.Scales[algorithm].weatherKitScale), expectedScale, algorithm);
    }
});

test("scale helpers match dotted aliases without rewriting them", () => {
    assert.equal(AirQuality.ScaleMatches("EU.EAQI", "EU.EAQI"), true);
    assert.equal(AirQuality.ScaleMatches("EU.EAQI.2414", "EU.EAQI"), true);
    assert.equal(AirQuality.ScaleMatches("EU.EAQI.beta", "EU.EAQI"), false);
    assert.equal(AirQuality.ToWeatherKitScale({ name: "HK.AQHI", version: "2414" }), "HK.AQHI.2414");
});

test("response processing does not rewrite scale identifiers", () => {
    assert.equal(AirQuality.NormalizeScaleIdentifier, undefined);
});

test("calculated EU AQI keeps its numeric fields and current scale through FlatBuffer encoding", { skip: protocolSkip }, () => {
    const airQuality = AirQuality.Pollutants2AQI(
        {
            metadata: { providerName: "test" },
            pollutants: [{ pollutantType: "PM2_5", amount: 25, units: "MICROGRAMS_PER_CUBIC_METER" }],
        },
        {},
        { algorithm: "EU_EAQI" },
    );

    assert.equal(Number.isFinite(airQuality.index), true);
    assert.equal(Number.isFinite(airQuality.categoryIndex), true);
    assert.equal(airQuality.scale, "EU.EAQI");

    const rawBody = WeatherKit2.encode(undefined, { airQuality });
    const decoded = WeatherKit2.decode(new ByteBuffer(rawBody), ["airQuality"]).airQuality;

    assert.equal(decoded.index, airQuality.index);
    assert.equal(decoded.categoryIndex, airQuality.categoryIndex);
    assert.equal(decoded.scale, "EU.EAQI");
});

test("WAQI normalizes category and stable scale alias before WeatherKit encoding", async () => {
    globalThis.$httpClient = {
        get(request, callback) {
            assert.match(request.url, /api2\.waqi\.info\/feed\/geo:/);
            callback(
                null,
                { headers: {}, status: 200 },
                JSON.stringify({
                    status: "ok",
                    data: {
                        aqi: "42",
                        city: { geo: [22.5, 113.9], name: "test", url: "https://example.com" },
                        dominentpol: "pm25",
                        idx: "1",
                        time: { v: 1_784_271_600 },
                    },
                }),
            );
        },
    };
    installFetchFromHttpClient();

    const airQuality = await new WAQI({ country: "CN", language: "zh-Hans", latitude: 22.5, longitude: 113.9, version: "v2" }, "test-token").AQI2();

    assert.equal(airQuality.index, 42);
    assert.equal(airQuality.categoryIndex, 1);
    assert.equal(airQuality.isSignificant, false);
    assert.equal(airQuality.primaryPollutant, "PM2_5");
    assert.equal(airQuality.scale, "EPA_NowCast");
});

test("QWeather derives a valid category when its index level is null", async () => {
    globalThis.$httpClient = {
        get(request, callback) {
            assert.match(request.url, /airquality\/v1\/current/);
            callback(
                null,
                { headers: {}, status: 200 },
                JSON.stringify({
                    indexes: [{ aqi: "46", code: "us-epa", level: null, primaryPollutant: { code: "pm25" } }],
                    pollutants: [
                        {
                            code: "pm25",
                            concentration: { unit: "μg/m3", value: 12 },
                            subIndexes: [{ aqi: 46, code: "us-epa" }],
                        },
                    ],
                }),
            );
        },
    };
    installFetchFromHttpClient();

    const airQuality = await new QWeather({ country: "US", language: "en", latitude: 40.7, longitude: -74, version: "v2" }, "test-token").CurrentAirQuality();

    assert.equal(airQuality.index, 46);
    assert.equal(airQuality.categoryIndex, 1);
    assert.equal(airQuality.scale, "EPA_NowCast");
});

test("QWeather uses the exact historical air endpoint", async () => {
    let historicalAirRequest;
    globalThis.$httpClient = {
        get(request, callback) {
            historicalAirRequest = request;
            callback(null, { headers: {}, status: 200 }, JSON.stringify({ code: "204" }));
        },
    };
    installFetchFromHttpClient();

    const provider = new QWeather({ country: "CN", language: "zh-Hans", latitude: 39.9, longitude: 116.4, version: "v2" }, "test-token", "abc.qweatherapi.com");
    await provider.YesterdayAirQuality({ id: "101010100", iso: "CN" });

    const url = new URL(historicalAirRequest.url);
    assert.equal(url.origin, "https://abc.qweatherapi.com");
    assert.equal(url.pathname, "/v7/historical/air");
    assert.equal(url.searchParams.get("location"), "101010100");
    assert.match(url.searchParams.get("date"), /^\d{8}$/);
    assert.equal(historicalAirRequest.headers["X-QW-Api-Key"], "test-token");
    assert.equal(provider.Version, "5.3.1");
});

test("air-quality comparison rejects unavailable category sentinels", () => {
    const { UNKNOWN } = AirQuality.Config.CompareCategoryIndexes;
    for (const pair of [
        [-1, 2],
        [0, 2],
        [null, 2],
        [2, -1],
        [2, undefined],
    ]) {
        assert.equal(AirQuality.CompareCategoryIndexes(...pair), UNKNOWN, JSON.stringify(pair));
    }
});

test("QWeather YesterdayAirQuality matches the CN hour by pubTime, not array index", async () => {
    const cnHour = new Date(Date.now() + 8 * 3600 * 1000).getUTCHours();
    const otherHour = (cnHour + 5) % 24;
    const pad = n => String(n).padStart(2, "0");
    const yesterday = new Date(Date.now() + 8 * 3600 * 1000 - 24 * 3600 * 1000);
    const ymd = `${yesterday.getUTCFullYear()}-${pad(yesterday.getUTCMonth() + 1)}-${pad(yesterday.getUTCDate())}`;
    // 故意把匹配小时放在下标 0（与 cnHour 不一致时下标法会取错），
    // 另一条放后面；按 pubTime 东八区小时精确匹配应取 aqi 88。
    const airHourly = [
        { pubTime: `${ymd}T${pad(cnHour)}:00+08:00`, aqi: "88", level: "2", primary: "pm25", pm25: "60" },
        { pubTime: `${ymd}T${pad(otherHour)}:00+08:00`, aqi: "30", level: "1", primary: "pm10", pm10: "20" },
    ];
    globalThis.$httpClient = {
        get(request, callback) {
            callback(null, { headers: {}, status: 200 }, JSON.stringify({ code: "200", fxLink: "https://www.qweather.com/", airHourly }));
        },
    };
    installFetchFromHttpClient();
    const provider = new QWeather({ country: "CN", language: "zh-Hans", latitude: 39.9, longitude: 116.4, version: "v2" }, "test-token", "abc.qweatherapi.com");
    const result = await provider.YesterdayAirQuality({ id: "101010100", iso: "CN" });
    assert.equal(result.index, 88);
    assert.equal(result.categoryIndex, 2);

    // 有 pubTime 但无匹配小时：返回失败态，不静默回退 airHourly[0]
    // 历史空气已按 (locationID, date) 缓存，清 L1 后才允许换一份上游数据验证。
    QWeather.clearHistoricalAirCache();
    globalThis.$httpClient = {
        get(request, callback) {
            callback(
                null,
                { headers: {}, status: 200 },
                JSON.stringify({ code: "200", fxLink: "https://www.qweather.com/", airHourly: [airHourly[1]] }),
            );
        },
    };
    installFetchFromHttpClient();
    const missing = await provider.YesterdayAirQuality({ id: "101010100", iso: "CN" });
    assert.equal(missing.categoryIndex, -1);
    assert.deepEqual(missing.pollutants, []);
});
