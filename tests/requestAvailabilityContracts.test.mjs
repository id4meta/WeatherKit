import assert from "node:assert/strict";
import test from "node:test";

globalThis.$environment = { "surge-version": "test" };
globalThis.$persistentStore = { read: () => null, write: () => true };
globalThis.$argument = {
    LogLevel: "OFF",
    Storage: "Argument",
    DataSets: ["airQuality", "currentWeather", "forecastDaily", "forecastHourly"],
};

const [{ default: AirQualityScale }, { default: parseWeatherKitURL }, { Request }, { Request: RequestDev }, { Response }, { Response: ResponseDev }, { default: database }] = await Promise.all([
    import("../src/class/AirQualityScale.mjs"),
    import("../src/function/parseWeatherKitURL.mjs"),
    import("../src/process/Request.mjs"),
    import("../src/process/Request.dev.mjs"),
    import("../src/process/Response.mjs"),
    import("../src/process/Response.dev.mjs"),
    import("../src/function/database.mjs"),
]);

test("WeatherKit locales split language, script, and country deterministically", () => {
    const cases = [
        ["en-US", "en", "US"],
        ["pt-BR", "pt", "BR"],
        ["zh-Hans-US", "zh-Hans", "US"],
    ];

    for (const [locale, language, country] of cases) {
        const parsed = parseWeatherKitURL(new URL(`https://weatherkit.apple.com/api/v2/weather/${locale}/22.5431/114.0579?dataSets=currentWeather`));
        assert.equal(parsed.language, language, locale);
        assert.equal(parsed.country, country, locale);
    }
});

test("v3 weather URLs expose numeric coordinates through the shared parser", () => {
    const parsed = parseWeatherKitURL(new URL("https://weatherkit.apple.com/api/v3/weather/zh-Hans/32.115/118.814?country=CN&dataSets=currentWeather"));
    assert.equal(typeof parsed.latitude, "number");
    assert.equal(parsed.latitude, 32.115);
    assert.equal(typeof parsed.longitude, "number");
    assert.equal(parsed.longitude, 118.814);
});

test("air-quality scale URLs expose their exact language and scale through the shared parser", () => {
    assert.deepEqual(parseWeatherKitURL(new URL("https://weatherkit.apple.com/api/v1/airQualityScale/zh-Hans-CN/HK.AQHI.2414")), {
        version: "v1",
        language: "zh-Hans-CN",
        scale: "HK.AQHI.2414",
        latitude: undefined,
        longitude: undefined,
        country: undefined,
        dataSets: [],
    });
});

test("WeatherKit Alert URLs expose validated coordinates through the shared URL parser", () => {
    assert.deepEqual(parseWeatherKitURL(new URL("https://weatherkit.apple.com/api/v1/weatherAlerts?lang=zh-CN&country=CN&ids=32.115,118.814")), {
        version: "v1",
        language: "zh-CN",
        scale: undefined,
        latitude: 32.115,
        longitude: 118.814,
        country: "CN",
        dataSets: [],
    });
    assert.equal(parseWeatherKitURL(new URL("https://weatherkit.apple.com/api/v1/weatherAlerts?ids=118.814,32.115")).latitude, undefined);
    assert.equal(parseWeatherKitURL(new URL("https://weatherkit.apple.com/api/v1/weatherAlerts/extra?ids=32.115,118.814")).latitude, undefined);
});

test("AirQualityScale exposes class metadata", () => {
    assert.equal(AirQualityScale.Name, "AirQualityScale");
    assert.equal(AirQualityScale.Version, "1.0.0");
    assert.equal(AirQualityScale.Author, "Virgil Clyne & Wordless Echo");
});

test("AirQualityScale resolves maintained language aliases through one builder", () => {
    const builder = new AirQualityScale();
    assert.equal(AirQualityScale.Build, undefined);
    assert.equal(typeof builder.Build, "function");
    assert.equal(AirQualityScale.normalizeLanguage, undefined);
    assert.equal(AirQualityScale.buildHKAQHIScale, undefined);
    assert.equal(AirQualityScale.buildCNAQHIScale, undefined);

    const aliases = [
        ["en", "en-US"],
        ["en-US", "en-US"],
        ["en-GB", "en-US"],
        ["en-AU", "en-US"],
        ["en-CA", "en-US"],
        ["en-IN", "en-US"],
        ["en-Latn-AU", "en-US"],
        ["zh-Hans-CN", "zh-Hans-CN"],
        ["zh-CN", "zh-Hans-CN"],
        ["zh-SG", "zh-Hans-CN"],
        ["zh-Hans-HK", "zh-Hans-CN"],
        ["zh-Hant-HK", "zh-Hant-HK"],
        ["zh-HK", "zh-Hant-HK"],
        ["zh-Hant-MO", "zh-Hant-HK"],
        ["zh-Hant-TW", "zh-Hant-TW"],
        ["zh-TW", "zh-Hant-TW"],
        ["zh", "zh-Hant-TW"],
    ];
    const expected = new Map();
    for (const [language, configLanguage] of aliases) {
        const body = JSON.parse(builder.Build(language, "HK.AQHI").body);
        if (expected.has(configLanguage)) assert.deepEqual(body, expected.get(configLanguage), language);
        else expected.set(configLanguage, body);
    }
});

test("request preserves WeatherKit dataSets independently of the response processing switch", async () => {
    const input = "airQuality,news,forecastPrecipitation,forecastNextHour,currentWeather,weatherAlerts";

    for (const handler of [Request, RequestDev]) {
        const request = {
            headers: {},
            method: "GET",
            url: `https://weatherkit.apple.com/api/v2/weather/en-US/22.5431/114.0579?dataSets=${input}`,
        };
        const result = await handler(request);
        assert.equal(new URL(result.$request.url).searchParams.get("dataSets"), input);
    }
});

test("request leaves non-local air-quality scales untouched for Apple passthrough", async () => {
    const cases = [
        ["CA.AQHI.2414", "CA.AQHI.2414"],
        ["EU.EAQI.2604", "EU.EAQI.2604"],
        ["EPA_NowCast.2604", "EPA_NowCast.2604"],
    ];

    for (const handler of [Request, RequestDev]) {
        for (const [inputScale, expectedScale] of cases) {
            const { $request, $response } = await handler({
                headers: {},
                method: "GET",
                url: `https://weatherkit.apple.com/api/v1/airQualityScale/zh-Hans-CN/${inputScale}`,
            });

            assert.equal(new URL($request.url).pathname, `/api/v1/airQualityScale/zh-Hans-CN/${expectedScale}`);
            assert.equal($response, undefined);
        }
    }
});

test("request serves custom AQHI scales locally after stripping their versions", async () => {
    const cases = [
        ["HK.AQHI.2414", "zh-Hant-HK", "HK.AQHI", "zh-Hant-HK"],
        ["CN.AQHI.2414", "zh-Hans-CN", "CN.AQHI", "zh-Hans-CN"],
    ];

    for (const handler of [Request, RequestDev]) {
        for (const [inputScale, language, expectedScale, configLanguage] of cases) {
            const { $request, $response } = await handler({
                headers: {},
                method: "GET",
                url: `https://weatherkit.apple.com/api/v1/airQualityScale/${language}/${inputScale}`,
            });

            assert.equal(new URL($request.url).pathname, `/api/v1/airQualityScale/${language}/${expectedScale}`);
            assert.equal($response.status, 200);
            assert.deepEqual(JSON.parse($response.body), JSON.parse(new AirQualityScale().Build(configLanguage, expectedScale).body));
        }
    }
});

test("request caches static AQHI scale responses per language and scale", async t => {
    const build = t.mock.method(AirQualityScale.prototype, "Build", function (language, scaleName) {
        return { status: 200, headers: { "Content-Type": "application/json; charset=utf-8" }, body: JSON.stringify({ name: scaleName, language }) };
    });
    const url = "https://weatherkit.apple.com/api/v1/airQualityScale/zh-Hant-TW/CN.AQHI.2414";
    const first = await Request({ headers: {}, method: "GET", url });
    const second = await Request({ headers: {}, method: "GET", url });
    assert.equal(first.$response.status, 200);
    assert.deepEqual(second.$response, first.$response, "second request must reuse the cached scale response");
    assert.notEqual(second.$response, first.$response, "cached scale response must be returned as a copy");
    assert.equal(build.mock.callCount(), 1, "AirQualityScale.Build must run once per language:scale");
    const other = await Request({ headers: {}, method: "GET", url: "https://weatherkit.apple.com/api/v1/airQualityScale/zh-Hant-TW/HK.AQHI.2414" });
    assert.notEqual(other.$response, first.$response, "a different language:scale must build its own response");
    assert.equal(build.mock.callCount(), 2);
});

test("request leaves unsupported custom-scale languages to Apple", async () => {
    for (const handler of [Request, RequestDev]) {
        const { $request, $response } = await handler({
            headers: {},
            method: "GET",
            url: "https://weatherkit.apple.com/api/v1/airQualityScale/fr-FR/HK.AQHI.2414",
        });

        assert.equal(new URL($request.url).pathname, "/api/v1/airQualityScale/fr-FR/HK.AQHI.2414");
        assert.equal($response, undefined);
    }
});

test("custom AQHI scales are stored as complete JSON configurations", () => {
    const expectedLanguages = ["zh-Hans-CN", "zh-Hant-HK", "zh-Hant-TW", "en-US"];
    assert.equal(database.WeatherKit.Configs.AirQualityScale, undefined);
    const builder = new AirQualityScale();
    for (const language of expectedLanguages) {
        for (const scaleName of ["HK.AQHI", "CN.AQHI"]) {
            const scale = JSON.parse(builder.Build(language, scaleName).body);
            assert.equal(scale.name, scaleName);
            assert.equal(typeof scale.displayName, "string");
            assert.equal(typeof scale.shortDisplayName, "string");
            assert.equal(typeof scale.longDisplayName, "string");
            assert.equal(typeof scale.displayLabel, "string");
            assert.equal(typeof scale.language, "string");
            assert.equal(scale.version, 1);
            assert.equal(scale.aqi.numerical, true);
            assert.equal(scale.aqi.ascending, true);
            assert.deepEqual(scale.aqi.range, [1, 11]);
            assert.deepEqual(
                scale.aqi.categories.map(({ categoryNumber }) => categoryNumber),
                [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
            );
            for (const category of scale.aqi.categories) {
                assert.deepEqual(category.range, [category.categoryNumber, category.categoryNumber]);
                assert.equal(typeof category.color, "string");
                assert.equal(typeof category.categoryName, "string");
                assert.equal(typeof category.recommendation, "string");
                assert.equal(typeof category.glyph, "string");
            }
            assert.ok(scale.aqi.gradient.stops.length > 0);
        }
    }
});

test("request only serves custom AQHI scales on an exact pathname match", async () => {
    for (const handler of [Request, RequestDev]) {
        const { $response } = await handler({
            headers: {},
            method: "GET",
            url: "https://weatherkit.apple.com/api/v1/airQualityScale/zh-Hans-CN/extra/HK.AQHI.2414",
        });

        assert.equal($response, undefined);
    }
});

test("default processed datasets match the release configuration", () => {
    assert.deepEqual(database.WeatherKit.Settings.DataSets, ["airQuality", "currentWeather", "forecastDaily", "forecastHourly", "forecastNextHour", "weatherAlerts"]);
});

test("request dataSet names map to FlatBuffer root slots", () => {
    assert.deepEqual(database.WeatherKit.Configs.DataSets, {
        airQuality: "airQuality",
        currentWeather: "currentWeather",
        forecastDaily: "forecastDaily",
        forecastHourly: "forecastHourly",
        forecastNextHour: "forecastNextHour",
        news: "news",
        weatherAlerts: "weatherAlerts",
        weatherChange: "weatherChanges",
        trendComparison: "historicalComparisons",
        locationInfo: "locationInfo",
    });
});

test("provider API defaults live in the database", () => {
    assert.equal(database.WeatherKit.Settings.API.ColorfulClouds.Token, "Y2FpeXVuX25vdGlmeQ==");
    assert.equal(database.WeatherKit.Settings.API.QWeather.Token, "bdd98ec1d87747f3a2e8b1741a5af796");
});

test("availability keeps Apple's capabilities and appends plugin requirements in prod and dev", async () => {
    const appleCapabilities = ["currentWeather", "forecastSnowfall", "weatherMaps"];
    const expected = [...new Set([...appleCapabilities, ...database.WeatherKit.Configs.Availability.v2])];

    for (const handler of [Response, ResponseDev]) {
        const response = await handler(
            { url: "https://weatherkit.apple.com/api/v1/availability/en-US/22.5431/114.0579" },
            {
                body: JSON.stringify(appleCapabilities),
                headers: { "Content-Type": "application/json" },
            },
        );
        assert.deepEqual(JSON.parse(response.body), expected);
    }
});

test("request bounds the air-quality scale cache at 32 entries", async t => {
    const build = t.mock.method(AirQualityScale.prototype, "Build", function (language, scaleName) {
        return { status: 200, headers: { "Content-Type": "application/json; charset=utf-8" }, body: JSON.stringify({ name: scaleName, language }) };
    });
    const languages = Array.from({ length: 33 }, (_, i) => `xx-${String(i).padStart(2, "0")}`);
    const responses = [];
    for (const language of languages) {
        const { $response } = await Request({ headers: {}, method: "GET", url: `https://weatherkit.apple.com/api/v1/airQualityScale/${language}/HK.AQHI.2414` });
        assert.equal($response.status, 200);
        responses.push($response);
    }
    assert.equal(build.mock.callCount(), 33, "each distinct language:scale must build once");
    const firstAgain = await Request({ headers: {}, method: "GET", url: `https://weatherkit.apple.com/api/v1/airQualityScale/${languages[0]}/HK.AQHI.2414` });
    assert.notEqual(firstAgain.$response, responses[0], "the earliest entry must have been evicted past 32 entries");
    assert.equal(build.mock.callCount(), 34, "evicted entry must rebuild");
    const lastAgain = await Request({ headers: {}, method: "GET", url: `https://weatherkit.apple.com/api/v1/airQualityScale/${languages[32]}/HK.AQHI.2414` });
    assert.deepEqual(lastAgain.$response, responses[32], "the newest entry must still be cached");
    assert.notEqual(lastAgain.$response, responses[32], "cached scale response must be returned as a copy");
    assert.equal(build.mock.callCount(), 34, "cached newest entry must not rebuild");
});

test("GetWeatherAlerts rejects alert ids containing path traversal", async () => {
    const originalFetch = globalThis.fetch;
    const fetchCalls = [];
    globalThis.fetch = async input => {
        fetchCalls.push(typeof input === "string" ? input : (input?.url ?? ""));
        return new Response("<html></html>", { headers: { "Content-Type": "text/html; charset=utf-8" } });
    };
    try {
        for (const malicious of ["..%2F..%2Flinfen-101100701", "..-101100701", "a/b-101100701"]) {
            const { $response } = await Request({ headers: {}, method: "GET", url: `https://weatherkit.apple.com/api/v1/weatherAlerts?ids=${malicious}&lang=zh-CN` });
            assert.equal($response.body, "[]", `malicious id ${malicious} must not reach the alert page fetcher`);
        }
        assert.equal(fetchCalls.length, 0, "rejected ids must not fetch anything");
        const { $response } = await Request({ headers: {}, method: "GET", url: "https://weatherkit.apple.com/api/v1/weatherAlerts?ids=linfen-101100701&lang=zh-CN" });
        assert.equal(fetchCalls.length, 1, "a valid id must reach the alert page fetcher");
        assert.ok(fetchCalls[0].includes("linfen-101100701"), `fetch must target the linfen page, got ${fetchCalls[0]}`);
        fetchCalls.length = 0;
        const { $response: apostropheResponse } = await Request({ headers: {}, method: "GET", url: "https://weatherkit.apple.com/api/v1/weatherAlerts?ids=jian'an-101180407&lang=zh-CN" });
        assert.equal(apostropheResponse.body, "[]", "an id with an apostrophe (jian'an) must be allowed through");
        assert.equal(fetchCalls.length, 1, "an id with an apostrophe must reach the alert page fetcher");
        assert.ok(fetchCalls[0].includes("jian'an-101180407"), `fetch must target the jian'an page, got ${fetchCalls[0]}`);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("request strips If-None-Match only for CN weather and locally rewritten endpoints", async () => {
    const cases = [
        // CN coordinates: response is rewritten, ETag validation must be stripped.
        ["https://weatherkit.apple.com/api/v3/weather/zh-Hans-CN/22.5431/114.0579?country=CN&dataSets=currentWeather", false],
        // US coordinates: pass-through, keep Apple native 304 validation.
        ["https://weatherkit.apple.com/api/v3/weather/en-US/40.7128/-74.0060?country=US&dataSets=currentWeather", true],
        // HK coordinates with country=CN (mainland device): resolved to HK pass-through, keep the header.
        ["https://weatherkit.apple.com/api/v3/weather/zh-Hans-CN/22.3193/114.1694?country=CN&dataSets=currentWeather", true],
        // availability responses are merged locally, strip the header.
        ["https://weatherkit.apple.com/api/v1/availability/zh-Hans-CN/22.5431/114.0579?country=CN", false],
    ];
    for (const handler of [Request, RequestDev]) {
        for (const [url, kept] of cases) {
            const request = {
                headers: { "If-None-Match": '"etag-value"', "if-none-match": '"etag-value"' },
                method: "GET",
                url,
            };
            const result = await handler(request);
            assert.equal("If-None-Match" in result.$request.headers, kept, url);
            assert.equal("if-none-match" in result.$request.headers, kept, url);
        }
    }
});
