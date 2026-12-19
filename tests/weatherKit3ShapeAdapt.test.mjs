import assert from "node:assert/strict";
import test from "node:test";

globalThis.$environment = { "surge-version": "test" };
globalThis.$persistentStore = { read: () => null, write: () => true };
globalThis.$argument = { LogLevel: "OFF", Storage: "Argument" };
const { adaptWK3ConditionCode, adaptWK3PrecipitationAmount, syncCurrentConditionWithNextHour: syncRaw, resolveCountryForResponse } = await import("../src/process/Response.dev.mjs");
// sync 守卫 fail-closed 后，夹具默认补彩云 providerName（显式其它来源保持原样）。
const syncCurrentConditionWithNextHour = (currentWeather, nextHour) => {
    if (currentWeather && typeof currentWeather === "object") {
        currentWeather.metadata = { providerName: "彩云天气", ...(currentWeather.metadata ?? {}) };
        if (!currentWeather.metadata.providerName) currentWeather.metadata.providerName = "彩云天气";
        // 夹具默认 expireTime 已收紧至 readTime+120，避免有效期收紧污染天况断言返回值。
        if (currentWeather.metadata.expireTime === undefined && !currentWeather.metadata.readTime) {
            const base = Number(currentWeather.metadata.readTime) || Number(nextHour?.metadata?.readTime) || Math.floor(Date.now() / 1000);
            currentWeather.metadata.expireTime = base + 120;
        }
    }
    return syncRaw(currentWeather, nextHour);
};
const { Request: RequestDev } = await import("../src/process/Request.dev.mjs");
const { Request: RequestProd } = await import("../src/process/Request.mjs");

// WK3 二进制分支形状适配：注入的标量 conditionCode 必须包回单元素数组，
// 否则 WeatherKit3.encode.compile 报 Invalid WK3 vector（真机诊断 WK3_DIAG 已定位）。
// precipitationAmount 在 WK3 二进制协议下是对象 { expected, minimum, maximum }，
// 注入的标量数字须按该键回填（键结构见 tests/weatherKit3WeatherReplacement.test.mjs:65,81）。

test("adaptWK3ConditionCode wraps scalar conditionCode into a single-element array", () => {
    const patch = {
        currentWeather: { temperature: 20, conditionCode: "CLOUDY" },
        forecastDaily: {
            days: [
                { forecastStart: 1, conditionCode: "RAIN", daytimeForecast: { conditionCode: "RAIN" }, overnightForecast: { conditionCode: "CLEAR" }, restOfDayForecast: { conditionCode: "CLOUDY" } },
                { forecastStart: 2, conditionCode: "SNOW", daytimeForecast: {} },
            ],
        },
        forecastHourly: {
            hours: [
                { forecastStart: 1, conditionCode: "DRIZZLE" },
                { forecastStart: 2, conditionCode: "CLEAR" },
            ],
        },
    };
    adaptWK3ConditionCode(patch);
    assert.deepEqual(patch.currentWeather.conditionCode, ["CLOUDY"]);
    assert.deepEqual(patch.forecastDaily.days[0].conditionCode, ["RAIN"]);
    assert.deepEqual(patch.forecastDaily.days[0].daytimeForecast.conditionCode, ["RAIN"]);
    assert.deepEqual(patch.forecastDaily.days[0].overnightForecast.conditionCode, ["CLEAR"]);
    assert.deepEqual(patch.forecastDaily.days[0].restOfDayForecast.conditionCode, ["CLOUDY"]);
    assert.deepEqual(patch.forecastDaily.days[1].conditionCode, ["SNOW"]);
    assert.equal(patch.forecastDaily.days[1].daytimeForecast.conditionCode, undefined);
    assert.deepEqual(patch.forecastHourly.hours[0].conditionCode, ["DRIZZLE"]);
    assert.deepEqual(patch.forecastHourly.hours[1].conditionCode, ["CLEAR"]);
});

test("adaptWK3ConditionCode is idempotent for arrays and tolerates missing products", () => {
    const patch = {
        currentWeather: { conditionCode: ["RAIN"] },
        forecastDaily: { days: [{ conditionCode: ["SNOW"], daytimeForecast: { conditionCode: ["SNOW"] }, overnightForecast: { conditionCode: ["CLEAR"] }, restOfDayForecast: { conditionCode: ["CLOUDY"] } }] },
        forecastHourly: { hours: [{ conditionCode: ["DRIZZLE"] }] },
    };
    adaptWK3ConditionCode(patch);
    adaptWK3ConditionCode(patch);
    assert.deepEqual(patch.currentWeather.conditionCode, ["RAIN"]);
    assert.deepEqual(patch.forecastDaily.days[0].conditionCode, ["SNOW"]);
    assert.deepEqual(patch.forecastDaily.days[0].daytimeForecast.conditionCode, ["SNOW"]);
    assert.deepEqual(patch.forecastDaily.days[0].overnightForecast.conditionCode, ["CLEAR"]);
    assert.deepEqual(patch.forecastDaily.days[0].restOfDayForecast.conditionCode, ["CLOUDY"]);
    assert.deepEqual(patch.forecastHourly.hours[0].conditionCode, ["DRIZZLE"]);
    assert.doesNotThrow(() => adaptWK3ConditionCode({}));
    assert.doesNotThrow(() => adaptWK3ConditionCode(undefined));
    assert.doesNotThrow(() => adaptWK3ConditionCode({ forecastDaily: {}, forecastHourly: {} }));
});

test("syncCurrentConditionWithNextHour keeps array shape when input is an array", () => {
    const raining = { minutes: [{ precipitationIntensity: 0.5 }], summary: [{ clear: false, condition: ["RAIN"], maxCondition: "RAIN" }] };
    const currentWeather = { conditionCode: ["CLOUDY"] };
    assert.equal(syncCurrentConditionWithNextHour(currentWeather, raining), true);
    assert.deepEqual(currentWeather.conditionCode, ["RAIN"]);

    const lightRain = { minutes: [{ precipitationIntensity: 0.05 }], summary: [{ clear: false, condition: ["DRIZZLE"], maxCondition: "DRIZZLE" }] };
    const drizzly = { conditionCode: ["CLOUDY"] };
    assert.equal(syncCurrentConditionWithNextHour(drizzly, lightRain), true);
    assert.deepEqual(drizzly.conditionCode, ["DRIZZLE"]);
});

test("syncCurrentConditionWithNextHour keeps scalar shape when input is a scalar", () => {
    const raining = { minutes: [{ precipitationIntensity: 0.5 }], summary: [{ clear: false, condition: ["RAIN"], maxCondition: "RAIN" }] };
    const currentWeather = { conditionCode: "CLOUDY" };
    assert.equal(syncCurrentConditionWithNextHour(currentWeather, raining), true);
    assert.equal(currentWeather.conditionCode, "RAIN");
});

test("syncCurrentConditionWithNextHour leaves non-rainy or already-rainy conditions untouched", () => {
    const dry = { minutes: [{ precipitationIntensity: 0 }], summary: [{ clear: true, condition: ["CLEAR"], maxCondition: "CLEAR" }] };
    const cloudy = { conditionCode: ["CLOUDY"] };
    assert.equal(syncCurrentConditionWithNextHour(cloudy, dry), false);
    assert.deepEqual(cloudy.conditionCode, ["CLOUDY"]);

    const raining = { minutes: [{ precipitationIntensity: 0.5 }], summary: [{ clear: false, condition: ["RAIN"], maxCondition: "RAIN" }] };
    const alreadyRaining = { conditionCode: ["RAIN"] };
    assert.equal(syncCurrentConditionWithNextHour(alreadyRaining, raining), false);
    assert.deepEqual(alreadyRaining.conditionCode, ["RAIN"]);

    const scalarRaining = { conditionCode: "RAIN" };
    assert.equal(syncCurrentConditionWithNextHour(scalarRaining, raining), false);
    assert.equal(scalarRaining.conditionCode, "RAIN");

    assert.equal(syncCurrentConditionWithNextHour(undefined, raining), false);
    assert.equal(syncCurrentConditionWithNextHour({ conditionCode: ["CLOUDY"] }, undefined), false);
});

test("adaptWK3PrecipitationAmount backfills a scalar number into the WK3 object shape", () => {
    const patch = {
        forecastHourly: {
            hours: [
                { forecastStart: 1, precipitationAmount: 2.5 },
                { forecastStart: 2, precipitationAmount: 0 },
                { forecastStart: 3, precipitationAmount: { expected: 1, minimum: 0.5, maximum: 2 } },
                { forecastStart: 4 },
            ],
        },
    };
    adaptWK3PrecipitationAmount(patch);
    assert.deepEqual(patch.forecastHourly.hours[0].precipitationAmount, { expected: 2.5, minimum: 2.5, maximum: 2.5 });
    assert.deepEqual(patch.forecastHourly.hours[1].precipitationAmount, { expected: 0, minimum: 0, maximum: 0 });
    assert.deepEqual(patch.forecastHourly.hours[2].precipitationAmount, { expected: 1, minimum: 0.5, maximum: 2 });
    assert.equal(patch.forecastHourly.hours[3].precipitationAmount, undefined);
    assert.doesNotThrow(() => adaptWK3PrecipitationAmount({}));
    assert.doesNotThrow(() => adaptWK3PrecipitationAmount(undefined));
    assert.doesNotThrow(() => adaptWK3PrecipitationAmount({ forecastHourly: {} }));
});

test("syncCurrentConditionWithNextHour syncs intensities upward when already DRIZZLE but weaker than the first minute", () => {
    const currentWeather = { conditionCode: "DRIZZLE", precipitationIntensity: 0.0069, perceivedPrecipitationIntensity: 0 };
    const forecastNextHour = { minutes: [{ condition: "DRIZZLE", precipitationIntensity: 0.25, perceivedPrecipitationIntensity: 0.606 }] };
    assert.equal(syncCurrentConditionWithNextHour(currentWeather, forecastNextHour), true);
    assert.equal(currentWeather.conditionCode, "DRIZZLE");
    assert.equal(currentWeather.precipitationIntensity, 0.25);
    assert.equal(currentWeather.perceivedPrecipitationIntensity, 0.606);
});

test("syncCurrentConditionWithNextHour does nothing when perceivedPrecipitationIntensity is below 0.1", () => {
    const currentWeather = { conditionCode: ["CLOUDY"], precipitationIntensity: 0, perceivedPrecipitationIntensity: 0 };
    const forecastNextHour = { minutes: [{ condition: "POSSIBLE_DRIZZLE", precipitationIntensity: 0.02, perceivedPrecipitationIntensity: 0.05 }] };
    assert.equal(syncCurrentConditionWithNextHour(currentWeather, forecastNextHour), false);
    assert.deepEqual(currentWeather.conditionCode, ["CLOUDY"]);
    assert.equal(currentWeather.precipitationIntensity, 0);
    assert.equal(currentWeather.perceivedPrecipitationIntensity, 0);
});

test("resolveCountryForResponse infers CN/HK from domestic coordinates when country query param is omitted", () => {
    const yangzhou = new URL("https://weatherkit.apple.com/api/v3/weather/zh-Hans-US/32.390/119.499?timezone=Asia/Shanghai&dataSets=currentWeather");
    assert.equal(resolveCountryForResponse(yangzhou, { country: "US", latitude: "32.390", longitude: "119.499" }), "CN");

    const shenzhen = new URL("https://weatherkit.apple.com/api/v3/weather/zh-Hans-US/22.5431/114.0579?dataSets=currentWeather");
    assert.equal(resolveCountryForResponse(shenzhen, { country: "US", latitude: "22.5431", longitude: "114.0579" }), "CN");

    const sf = new URL("https://weatherkit.apple.com/api/v3/weather/en-US/37.774/-122.419?timezone=America/Los_Angeles");
    assert.equal(resolveCountryForResponse(sf, { country: "US", latitude: "37.774", longitude: "-122.419" }), "US");

    const explicit = new URL("https://weatherkit.apple.com/api/v3/weather/zh-Hans-US/32.390/119.499?country=US");
    assert.equal(resolveCountryForResponse(explicit, { country: "US", latitude: "32.390", longitude: "119.499" }), "US");

    const southPacific = new URL("https://weatherkit.apple.com/api/v3/weather/zh-Hans-CN/-1.284/157.931");
    assert.equal(resolveCountryForResponse(southPacific, { country: "CN", latitude: "-1.284", longitude: "157.931" }), undefined);

    const stLawrence = new URL("https://weatherkit.apple.com/api/v3/weather/zh-Hans-CN/48.0/-62.0");
    assert.equal(resolveCountryForResponse(stLawrence, { country: "CN", latitude: "48.0", longitude: "-62.0" }), undefined);

    const taipei = new URL("https://weatherkit.apple.com/api/v3/weather/zh-Hans-CN/25.033/121.565?country=CN");
    assert.equal(resolveCountryForResponse(taipei, { country: "CN", latitude: "25.033", longitude: "121.565" }), "TW");

    const centralTaiwan = new URL("https://weatherkit.apple.com/api/v3/weather/zh-Hans-CN/23.188/120.924?country=CN");
    assert.equal(resolveCountryForResponse(centralTaiwan, { country: "CN", latitude: "23.188", longitude: "120.924" }), "TW");

    const hongKong = new URL("https://weatherkit.apple.com/api/v3/weather/zh-Hans-CN/22.319/114.169?country=CN");
    assert.equal(resolveCountryForResponse(hongKong, { country: "CN", latitude: "22.319", longitude: "114.169" }), "HK");

    const macau = new URL("https://weatherkit.apple.com/api/v3/weather/zh-Hans-CN/22.198/113.543?country=CN");
    assert.equal(resolveCountryForResponse(macau, { country: "CN", latitude: "22.198", longitude: "113.543" }), "MO");

    const shenzhenCN = new URL("https://weatherkit.apple.com/api/v3/weather/zh-Hans-CN/22.543/114.058?country=CN");
    assert.equal(resolveCountryForResponse(shenzhenCN, { country: "CN", latitude: "22.543", longitude: "114.058" }), "CN");

    const xiamenCN = new URL("https://weatherkit.apple.com/api/v3/weather/zh-Hans-CN/24.479/118.089?country=CN");
    assert.equal(resolveCountryForResponse(xiamenCN, { country: "CN", latitude: "24.479", longitude: "118.089" }), "CN");
});

test("syncCurrentConditionWithNextHour ignores sub-visible radar noise below 0.08 mm/h", () => {
    const currentWeather = { conditionCode: "CLOUDY" };
    const forecastNextHour = {
        minutes: [{ precipitationIntensity: 0.04, perceivedPrecipitationIntensity: 0 }],
        summary: [{ clear: true }],
    };
    assert.equal(syncCurrentConditionWithNextHour(currentWeather, forecastNextHour), false);
    assert.equal(currentWeather.conditionCode, "CLOUDY");
});

test("syncCurrentConditionWithNextHour maps perceived intensity to the Apple curve scale", () => {
    const cases = [
        [0.5, "DRIZZLE"],
        [1.37, "RAIN"],
        [2.2, "HEAVY_RAIN"],
    ];
    for (const [perceived, expected] of cases) {
        const currentWeather = { conditionCode: "CLOUDY" };
        const forecastNextHour = { minutes: [{ precipitationIntensity: perceived, perceivedPrecipitationIntensity: perceived }] };
        assert.equal(syncCurrentConditionWithNextHour(currentWeather, forecastNextHour), true);
        assert.equal(currentWeather.conditionCode, expected);
    }
});

test("syncCurrentConditionWithNextHour ignores sub-visible intensity without a perceived value", () => {
    const currentWeather = { conditionCode: "CLOUDY" };
    const forecastNextHour = {
        minutes: [{ precipitationIntensity: 0.04 }],
        summary: [{ clear: true }],
    };
    assert.equal(syncCurrentConditionWithNextHour(currentWeather, forecastNextHour), false);
    assert.equal(currentWeather.conditionCode, "CLOUDY");
});

// Request() 在发往苹果上游前把国行港澳台请求的 country=CN 改写为 HK/MO/TW（第 40 轮）。
// 最小 $request 按 tests/weatherKit3WeatherReplacement.test.mjs 的调用方式构造；
// v2/v3 weather 分支不发真实网络请求，只改写 $request.url 后返回。
const requestCountry = async (Request, latitude, longitude) => {
    const $request = {
        method: "GET",
        url: `https://weatherkit.apple.com/api/v3/weather/zh-Hans-CN/${latitude}/${longitude}?country=CN&dataSets=currentWeather,forecastDaily,forecastHourly,weatherAlerts`,
        headers: { "User-Agent": "WeatherKit_Weather_iOS_Version 27.3 (Build 24C5049f)" },
    };
    const { $request: rewritten } = await Request($request);
    return new URL(rewritten.url).searchParams.get("country");
};

test("Request rewrites country=CN to TW for Taipei coordinates", async () => {
    assert.equal(await requestCountry(RequestDev, "24.947", "121.328"), "TW");
    assert.equal(await requestCountry(RequestProd, "24.947", "121.328"), "TW");
});

test("Request rewrites country=CN to HK for Hong Kong coordinates", async () => {
    assert.equal(await requestCountry(RequestDev, "22.429", "114.077"), "HK");
    assert.equal(await requestCountry(RequestProd, "22.429", "114.077"), "HK");
});

test("Request rewrites country=CN to MO for Macao coordinates", async () => {
    assert.equal(await requestCountry(RequestDev, "22.202", "113.548"), "MO");
    assert.equal(await requestCountry(RequestProd, "22.202", "113.548"), "MO");
});

test("Request keeps country=CN for domestic coordinates", async () => {
    assert.equal(await requestCountry(RequestDev, "22.522", "114.059"), "CN");
    assert.equal(await requestCountry(RequestProd, "22.522", "114.059"), "CN");
    assert.equal(await requestCountry(RequestDev, "24.479", "118.089"), "CN");
    assert.equal(await requestCountry(RequestProd, "24.479", "118.089"), "CN");
});

// 远洋坐标带 country=CN 走 Request()：坐标解析为 undefined 时删除 country 参数（第 42 轮）；
///api/v2/weather/ 与 /api/v3/weather/ 分支不发真实网络请求，只改写 $request.url 后返回。
const requestUrl = async (Request, latitude, longitude) => {
    const $request = {
        method: "GET",
        url: `https://weatherkit.apple.com/api/v3/weather/zh-Hans-CN/${latitude}/${longitude}?country=CN&dataSets=currentWeather,forecastDaily,forecastHourly,weatherAlerts`,
        headers: { "User-Agent": "WeatherKit_Weather_iOS_Version 27.3 (Build 24C5049f)" },
    };
    const { $request: rewritten } = await Request($request);
    return rewritten.url;
};

test("Request drops country=CN for open-ocean coordinates while keeping HK/MO/TW rewrites and CN", async () => {
    for (const Request of [RequestDev, RequestProd]) {
        const oceanUrl = new URL(await requestUrl(Request, "20.0", "140.0"));
        assert.equal(oceanUrl.searchParams.has("country"), false);
        assert.equal(new URL(await requestUrl(Request, "22.429", "114.077")).searchParams.get("country"), "HK");
        assert.equal(new URL(await requestUrl(Request, "22.202", "113.548")).searchParams.get("country"), "MO");
        assert.equal(new URL(await requestUrl(Request, "24.947", "121.328")).searchParams.get("country"), "TW");
        assert.equal(new URL(await requestUrl(Request, "22.522", "114.059")).searchParams.get("country"), "CN");
    }
});

// 第 67 轮：单向同步补齐雪与雨夹雪。summary 仅雪条件、无 firstPerceived 时
// 旧 RAIN_SUMMARY_CONDITIONS 会漏同步并硬编码回退 RAIN，现应同步为 SNOW。
test("syncCurrentConditionWithNextHour syncs cloudy current weather to SNOW from a snow-only summary", () => {
    const snowing = { summary: [{ clear: false, condition: ["SNOW"], maxCondition: "SNOW" }] };
    const currentWeather = { conditionCode: ["CLOUDY"] };
    assert.equal(syncCurrentConditionWithNextHour(currentWeather, snowing), true);
    assert.deepEqual(currentWeather.conditionCode, ["SNOW"]);
});

test("syncCurrentConditionWithNextHour maps SLEET and POSSIBLE_SLEET to FREEZING_DRIZZLE", () => {
    for (const condition of ["SLEET", "POSSIBLE_SLEET"]) {
        const sleeting = { summary: [{ clear: false, condition: [condition], maxCondition: condition }] };
        const currentWeather = { conditionCode: "CLOUDY" };
        assert.equal(syncCurrentConditionWithNextHour(currentWeather, sleeting), true, condition);
        assert.equal(currentWeather.conditionCode, "FREEZING_DRIZZLE", condition);
    }
});

test("syncCurrentConditionWithNextHour tiers snow condition by first perceived intensity", () => {
    const cases = [
        [2.2, "HEAVY_SNOW"],
        [1.37, "SNOW"],
        [0.5, "FLURRIES"],
    ];
    for (const [perceived, expected] of cases) {
        const currentWeather = { conditionCode: "CLOUDY" };
        const forecastNextHour = {
            minutes: [{ condition: "SNOW", precipitationIntensity: perceived, perceivedPrecipitationIntensity: perceived }],
            summary: [{ clear: false, condition: ["SNOW"], maxCondition: "SNOW" }],
        };
        assert.equal(syncCurrentConditionWithNextHour(currentWeather, forecastNextHour), true);
        assert.equal(currentWeather.conditionCode, expected);
    }
});

test("syncCurrentConditionWithNextHour does not overwrite a rainy current condition with snow phase", () => {
    const snowing = { summary: [{ clear: false, condition: ["SNOW"], maxCondition: "SNOW" }] };
    const currentWeather = { conditionCode: ["RAIN"] };
    assert.equal(syncCurrentConditionWithNextHour(currentWeather, snowing), false);
    assert.deepEqual(currentWeather.conditionCode, ["RAIN"]);
});

test("syncCurrentConditionWithNextHour does not fall back a rainy current condition on a clear next hour", () => {
    const clear = { minutes: [{ precipitationIntensity: 0, perceivedPrecipitationIntensity: 0 }], summary: [{ clear: true, condition: ["CLEAR"], maxCondition: "CLEAR" }] };
    const currentWeather = { conditionCode: ["RAIN"] };
    assert.equal(syncCurrentConditionWithNextHour(currentWeather, clear), false);
    assert.deepEqual(currentWeather.conditionCode, ["RAIN"]);
});

test("syncCurrentConditionWithNextHour supports snow/sleet and skips historical stop-dwell tail", () => {
    const snowy = { conditionCode: ["CLOUDY"] };
    const nextSnow = {
        metadata: { readTime: 1000 },
        minutes: [{ condition: "FLURRIES", precipitationIntensity: 0.2, perceivedPrecipitationIntensity: 0.15 }],
        summary: [{ clear: false, condition: ["SNOW"], maxCondition: "FLURRIES", endTime: 1600 }],
    };
    assert.equal(syncCurrentConditionWithNextHour(snowy, nextSnow), true);
    assert.deepEqual(snowy.conditionCode, ["FLURRIES"]);

    const sleety = { conditionCode: "CLOUDY" };
    const nextSleet = {
        metadata: { readTime: 1000 },
        minutes: [{ condition: "POSSIBLE_SLEET", precipitationIntensity: 0.2, perceivedPrecipitationIntensity: 0.1 }],
        summary: [{ clear: false, condition: ["SLEET"], maxCondition: "SLEET" }],
    };
    assert.equal(syncCurrentConditionWithNextHour(sleety, nextSleet), true);
    assert.equal(sleety.conditionCode, "FREEZING_DRIZZLE");

    // 停雨驻留阶段 2（endTime <= readTime）不得把多云实况改回下雨
    const stoppedCloudy = { conditionCode: ["CLOUDY"] };
    const dwellNextHour = {
        metadata: { readTime: 1000 },
        minutes: [{ condition: "DRIZZLE", precipitationIntensity: 0.08, perceivedPrecipitationIntensity: 0.1 }],
        summary: [
            { clear: false, condition: ["RAIN"], maxCondition: "DRIZZLE", startTime: 640, endTime: 700 },
            { clear: true, condition: ["CLEAR"], maxCondition: "CLEAR", startTime: 700 },
        ],
    };
    assert.equal(syncCurrentConditionWithNextHour(stoppedCloudy, dwellNextHour), false);
    assert.deepEqual(stoppedCloudy.conditionCode, ["CLOUDY"]);
});

// 第 70 轮 sync 扩大（相态纠正/强度升级），第 81 轮起降水态内部双向对齐；
// 仍禁止降回无雨、强对流条件降级与 START 预同步。
test("syncCurrentConditionWithNextHour upgrades DRIZZLE to HEAVY_RAIN on stronger first minute", () => {
    const currentWeather = { conditionCode: "DRIZZLE" };
    const forecastNextHour = {
        minutes: [{ condition: "HEAVY_RAIN", precipitationIntensity: 12, perceivedPrecipitationIntensity: 2.4 }],
        summary: [{ clear: false, condition: ["RAIN"], maxCondition: "HEAVY_RAIN" }],
    };
    assert.equal(syncCurrentConditionWithNextHour(currentWeather, forecastNextHour), true);
    assert.equal(currentWeather.conditionCode, "HEAVY_RAIN");
});

test("syncCurrentConditionWithNextHour corrects RAIN phase to SNOW", () => {
    const currentWeather = { conditionCode: ["RAIN"] };
    const forecastNextHour = {
        minutes: [{ condition: "SNOW", precipitationIntensity: 1.5, perceivedPrecipitationIntensity: 1.2 }],
        summary: [{ clear: false, condition: ["SNOW"], maxCondition: "SNOW" }],
    };
    assert.equal(syncCurrentConditionWithNextHour(currentWeather, forecastNextHour), true);
    assert.deepEqual(currentWeather.conditionCode, ["SNOW"]);
});

// 第 81 轮：降水态内部双向对齐——HEAVY_RAIN 随逐分钟转小雨向下对齐档位与雨强。
// 第 83 轮策略 B：THUNDERSTORMS/BLIZZARD 等保护集天况不降级，雨强仅向上对齐，
// 不再被当前分钟低雨强向下压低（旧断言钉的是双向覆盖，现按裁决更新）。
test("syncCurrentConditionWithNextHour aligns down within precip state but protects severe conditions", () => {
    const heavy = { conditionCode: "HEAVY_RAIN", precipitationIntensity: 15, perceivedPrecipitationIntensity: 2.4 };
    const lightNextHour = {
        minutes: [{ condition: "DRIZZLE", precipitationIntensity: 0.2, perceivedPrecipitationIntensity: 0.15 }],
        summary: [{ clear: false, condition: ["RAIN"], maxCondition: "DRIZZLE" }],
    };
    assert.equal(syncCurrentConditionWithNextHour(heavy, lightNextHour), true);
    assert.equal(heavy.conditionCode, "DRIZZLE");
    assert.equal(heavy.precipitationIntensity, 0.2);
    assert.equal(heavy.perceivedPrecipitationIntensity, 0.15);

    const storm = { conditionCode: "THUNDERSTORMS", precipitationIntensity: 12, perceivedPrecipitationIntensity: 2.4 };
    const rainNextHour = {
        minutes: [{ condition: "RAIN", precipitationIntensity: 2, perceivedPrecipitationIntensity: 1.2 }],
        summary: [{ clear: false, condition: ["RAIN"], maxCondition: "RAIN" }],
    };
    assert.equal(syncCurrentConditionWithNextHour(storm, rainNextHour), false);
    assert.equal(storm.conditionCode, "THUNDERSTORMS");
    assert.equal(storm.precipitationIntensity, 12);
    assert.equal(storm.perceivedPrecipitationIntensity, 2.4);

    const blizzard = { conditionCode: "BLIZZARD", precipitationIntensity: 8, perceivedPrecipitationIntensity: 2.2 };
    const snowNextHour = {
        minutes: [{ condition: "FLURRIES", precipitationIntensity: 0.3, perceivedPrecipitationIntensity: 0.3 }],
        summary: [{ clear: false, condition: ["SNOW"], maxCondition: "FLURRIES" }],
    };
    assert.equal(syncCurrentConditionWithNextHour(blizzard, snowNextHour), false);
    assert.equal(blizzard.conditionCode, "BLIZZARD");
    assert.equal(blizzard.precipitationIntensity, 8);
    assert.equal(blizzard.perceivedPrecipitationIntensity, 2.2);
});

// 第 81 轮：minutely 缓存 90 秒时 readTime 已进入 minutes[1]，
// sync 必须按 readTime 定位当前分钟，不得错读过期 minutes[0]=0 漏同步。
test("syncCurrentConditionWithNextHour locates active minute by readTime across cache lag", () => {
    const T = 1_700_000_000;
    const currentWeather = { conditionCode: "CLOUDY", metadata: { readTime: T + 90 } };
    const forecastNextHour = {
        forecastStart: T,
        metadata: { readTime: T + 90 },
        minutes: [
            { startTime: T, condition: "CLEAR", precipitationIntensity: 0, perceivedPrecipitationIntensity: 0, clear: true },
            { startTime: T + 60, condition: "DRIZZLE", precipitationIntensity: 0.8, perceivedPrecipitationIntensity: 0.42, clear: false },
            { startTime: T + 120, condition: "RAIN", precipitationIntensity: 1.5, perceivedPrecipitationIntensity: 0.6, clear: false },
        ],
        summary: [
            { clear: true, condition: ["CLEAR"], maxCondition: "CLEAR", startTime: T, endTime: T + 60 },
            { clear: false, condition: ["RAIN"], maxCondition: "RAIN", startTime: T + 60 },
        ],
    };
    assert.equal(syncCurrentConditionWithNextHour(currentWeather, forecastNextHour), true);
    assert.equal(currentWeather.conditionCode, "DRIZZLE");
    assert.equal(currentWeather.precipitationIntensity, 0.8);
    assert.equal(currentWeather.perceivedPrecipitationIntensity, 0.42);
});

test("syncCurrentConditionWithNextHour does not pre-sync on START forecast", () => {
    const currentWeather = { conditionCode: "CLOUDY" };
    const forecastNextHour = {
        minutes: [
            { condition: "CLEAR", precipitationIntensity: 0, perceivedPrecipitationIntensity: 0, clear: true },
            { condition: "RAIN", precipitationIntensity: 0.5, perceivedPrecipitationIntensity: 0.6, clear: false },
        ],
        summary: [
            { clear: true, condition: ["CLEAR"], maxCondition: "CLEAR" },
            { clear: false, condition: ["RAIN"], maxCondition: "RAIN" },
        ],
        condition: [{ forecastToken: "START" }],
    };
    assert.equal(syncCurrentConditionWithNextHour(currentWeather, forecastNextHour), false);
    assert.equal(currentWeather.conditionCode, "CLOUDY");
});

// 第 83 轮策略 B 新增 5 项：保护集雨强仅向上对齐/缺失补齐，HEAVY_SNOW 双向，null 不归零。
test("syncCurrentConditionWithNextHour does not lower protected severe conditions on weak minutes", () => {
    const protectedConditions = [
        "THUNDERSTORMS",
        "THUNDERSTORM",
        "STRONG_STORMS",
        "ISOLATED_THUNDERSTORMS",
        "SCATTERED_THUNDERSTORMS",
        "BLIZZARD",
        "BLOWING_SNOW",
        "HAIL",
        "FREEZING_RAIN",
        "TROPICAL_STORM",
        "HURRICANE",
    ];
    for (const conditionCode of protectedConditions) {
        const currentWeather = { conditionCode, precipitationIntensity: 12, perceivedPrecipitationIntensity: 2.4 };
        const forecastNextHour = {
            minutes: [{ condition: "DRIZZLE", precipitationIntensity: 0.3, perceivedPrecipitationIntensity: 0.2 }],
            summary: [{ clear: false, condition: ["RAIN"], maxCondition: "DRIZZLE" }],
        };
        assert.equal(syncCurrentConditionWithNextHour(currentWeather, forecastNextHour), false, conditionCode);
        assert.equal(currentWeather.conditionCode, conditionCode, conditionCode);
        assert.equal(currentWeather.precipitationIntensity, 12, conditionCode);
        assert.equal(currentWeather.perceivedPrecipitationIntensity, 2.4, conditionCode);
    }
});

test("syncCurrentConditionWithNextHour raises lagging thunderstorm intensity upward", () => {
    const currentWeather = { conditionCode: "THUNDERSTORMS", precipitationIntensity: 0, perceivedPrecipitationIntensity: 0 };
    const forecastNextHour = {
        minutes: [{ condition: "HEAVY_RAIN", precipitationIntensity: 15, perceivedPrecipitationIntensity: 2.6 }],
        summary: [{ clear: false, condition: ["RAIN"], maxCondition: "HEAVY_RAIN" }],
    };
    assert.equal(syncCurrentConditionWithNextHour(currentWeather, forecastNextHour), true);
    assert.equal(currentWeather.conditionCode, "THUNDERSTORMS");
    assert.equal(currentWeather.precipitationIntensity, 15);
    assert.equal(currentWeather.perceivedPrecipitationIntensity, 2.6);
});

test("syncCurrentConditionWithNextHour backfills missing blizzard intensity", () => {
    const currentWeather = { conditionCode: "BLIZZARD" };
    const forecastNextHour = {
        minutes: [{ condition: "SNOW", precipitationIntensity: 3, perceivedPrecipitationIntensity: 1.8 }],
        summary: [{ clear: false, condition: ["SNOW"], maxCondition: "SNOW" }],
    };
    assert.equal(syncCurrentConditionWithNextHour(currentWeather, forecastNextHour), true);
    assert.equal(currentWeather.conditionCode, "BLIZZARD");
    assert.equal(currentWeather.precipitationIntensity, 3);
    assert.equal(currentWeather.perceivedPrecipitationIntensity, 1.8);
});

test("syncCurrentConditionWithNextHour aligns HEAVY_SNOW down the ordinary snow ladder", () => {
    const currentWeather = { conditionCode: "HEAVY_SNOW", precipitationIntensity: 8, perceivedPrecipitationIntensity: 2.2 };
    const forecastNextHour = {
        minutes: [{ condition: "FLURRIES", precipitationIntensity: 0.3, perceivedPrecipitationIntensity: 0.3 }],
        summary: [{ clear: false, condition: ["SNOW"], maxCondition: "FLURRIES" }],
    };
    assert.equal(syncCurrentConditionWithNextHour(currentWeather, forecastNextHour), true);
    assert.equal(currentWeather.conditionCode, "FLURRIES");
    assert.equal(currentWeather.precipitationIntensity, 0.3);
    assert.equal(currentWeather.perceivedPrecipitationIntensity, 0.3);
});

test("syncCurrentConditionWithNextHour does not zero intensity when the active minute intensity is null", () => {
    const raining = { conditionCode: "RAIN", precipitationIntensity: 5, perceivedPrecipitationIntensity: 1.2 };
    const nullMinute = {
        minutes: [{ condition: "RAIN", precipitationIntensity: null, perceivedPrecipitationIntensity: 1.5 }],
        summary: [{ clear: false, condition: ["RAIN"], maxCondition: "RAIN" }],
    };
    assert.equal(syncCurrentConditionWithNextHour(raining, nullMinute), true);
    assert.equal(raining.precipitationIntensity, 5);
    assert.equal(raining.perceivedPrecipitationIntensity, 1.5);

    const storm = { conditionCode: "THUNDERSTORMS", precipitationIntensity: 12, perceivedPrecipitationIntensity: 2.4 };
    const weakNullMinute = {
        minutes: [{ condition: "DRIZZLE", precipitationIntensity: null, perceivedPrecipitationIntensity: 0.2 }],
        summary: [{ clear: false, condition: ["RAIN"], maxCondition: "DRIZZLE" }],
    };
    assert.equal(syncCurrentConditionWithNextHour(storm, weakNullMinute), false);
    assert.equal(storm.precipitationIntensity, 12);
    assert.equal(storm.perceivedPrecipitationIntensity, 2.4);
});

test("syncCurrentConditionWithNextHour aligns to the active minute when forecastStart lags readTime", () => {
    const base = 1765700000;
    const currentWeather = {
        metadata: { readTime: base + 125 },
        conditionCode: ["CLOUDY"],
        precipitationIntensity: 0,
        perceivedPrecipitationIntensity: 0,
    };
    const forecastNextHour = {
        forecastStart: base,
        minutes: [
            { startTime: base, precipitationIntensity: 0, perceivedPrecipitationIntensity: 0, condition: "CLEAR" },
            { startTime: base + 60, precipitationIntensity: 0, perceivedPrecipitationIntensity: 0, condition: "CLEAR" },
            { startTime: base + 120, precipitationIntensity: 0.45, perceivedPrecipitationIntensity: 0.74, condition: "DRIZZLE" },
        ],
        summary: [
            { startTime: base, endTime: base + 120, clear: true, condition: ["CLEAR"], maxCondition: "CLEAR" },
            { startTime: base + 120, clear: false, condition: ["RAIN"], maxCondition: "DRIZZLE" },
        ],
    };
    assert.equal(syncCurrentConditionWithNextHour(currentWeather, forecastNextHour), true);
    assert.deepEqual(currentWeather.conditionCode, ["DRIZZLE"]);
    assert.equal(currentWeather.precipitationIntensity, 0.45);
    assert.equal(currentWeather.perceivedPrecipitationIntensity, 0.74);
});

test("syncCurrentConditionWithNextHour falls back to SNOW/HEAVY_SNOW when minute.condition is absent", () => {
    const currentWeather = { conditionCode: ["CLOUDY"] };
    const snowing = {
        minutes: [{ precipitationIntensity: 0.6, perceivedPrecipitationIntensity: 1.38 }],
        summary: [{ clear: false, condition: ["SNOW"], maxCondition: "SNOW" }],
    };
    assert.equal(syncCurrentConditionWithNextHour(currentWeather, snowing), true);
    assert.deepEqual(currentWeather.conditionCode, ["SNOW"]);

    const heavySnowCurrent = { conditionCode: "SMOKY" };
    const heavySnow = {
        minutes: [{ precipitationIntensity: 2.2, perceivedPrecipitationIntensity: 2.11 }],
        summary: [{ clear: false, condition: ["SNOW"], maxCondition: "HEAVY_SNOW" }],
    };
    assert.equal(syncCurrentConditionWithNextHour(heavySnowCurrent, heavySnow), true);
    assert.equal(heavySnowCurrent.conditionCode, "HEAVY_SNOW");
});

test("syncCurrentConditionWithNextHour keeps CLOUDY when rain only starts in future minutes", () => {
    const base = Math.floor(Date.now() / 1000);
    const currentWeather = {
        metadata: { readTime: base + 10 },
        conditionCode: ["CLOUDY"],
    };
    const futureRain = {
        forecastStart: base,
        minutes: [
            { startTime: base, precipitationIntensity: 0, perceivedPrecipitationIntensity: 0, condition: "CLEAR" },
            { startTime: base + 60, precipitationIntensity: 0.5, perceivedPrecipitationIntensity: 0.78, condition: "DRIZZLE" },
        ],
        summary: [
            { startTime: base, endTime: base + 60, clear: true, condition: ["CLEAR"], maxCondition: "CLEAR" },
            { startTime: base + 60, clear: false, condition: ["RAIN"], maxCondition: "DRIZZLE" },
        ],
    };
    // 天况不预同步未来起雨；起雨点在 120 秒内，expireTime 收紧至起雨点，故返回 true。
    assert.equal(syncCurrentConditionWithNextHour(currentWeather, futureRain), true);
    assert.deepEqual(currentWeather.conditionCode, ["CLOUDY"]);
    assert.equal(currentWeather.metadata.expireTime, base + 60);
});

test("syncCurrentConditionWithNextHour upgrades DRIZZLE/FLURRIES tiers and preserves Apple native current weather", () => {
    const drizzle = { metadata: { providerName: "彩云天气" }, conditionCode: ["DRIZZLE"], precipitationIntensity: 1.5, perceivedPrecipitationIntensity: 1.23 };
    assert.equal(syncCurrentConditionWithNextHour(drizzle, { minutes: [{ condition: "RAIN", precipitationIntensity: 1.5, perceivedPrecipitationIntensity: 1.23 }] }), true);
    assert.deepEqual(drizzle.conditionCode, ["RAIN"]);

    const flurries = { metadata: { providerName: "彩云天气" }, conditionCode: ["FLURRIES"] };
    assert.equal(syncCurrentConditionWithNextHour(flurries, { minutes: [{ condition: "SNOW", precipitationIntensity: 0.6, perceivedPrecipitationIntensity: 1.38 }] }), true);
    assert.deepEqual(flurries.conditionCode, ["SNOW"]);

    const appleNative = { metadata: { providerName: "Apple Weather" }, conditionCode: ["DRIZZLE"], precipitationIntensity: 0.78, perceivedPrecipitationIntensity: 1.465 };
    assert.equal(syncCurrentConditionWithNextHour(appleNative, { minutes: [{ condition: "RAIN", precipitationIntensity: 0.78, perceivedPrecipitationIntensity: 1.465 }] }), false);
    assert.deepEqual(appleNative.conditionCode, ["DRIZZLE"]);
});

test("adaptWK3PrecipitationAmount deletes non-finite and non-number amounts", () => {
    const patch = {
        forecastHourly: {
            hours: [
                { forecastStart: 1, precipitationAmount: Number.NaN },
                { forecastStart: 2, precipitationAmount: Number.POSITIVE_INFINITY },
                { forecastStart: 3, precipitationAmount: Number.NEGATIVE_INFINITY },
                { forecastStart: 4, precipitationAmount: undefined },
                { forecastStart: 5, precipitationAmount: null },
                { forecastStart: 6, precipitationAmount: "1.5" },
            ],
        },
    };
    adaptWK3PrecipitationAmount(patch);
    for (const hour of patch.forecastHourly.hours) assert.equal(hour.precipitationAmount, undefined);
});

test("supplier-shaped patch adapts to WK3 shapes with zero precipitation and decimal wind", () => {
    // 供应商标量输出形态契约：降水为 0、风向为小数时，边界适配后
    // conditionCode 为单元素数组、precipitationAmount 为三键对象，风向原样保留。
    const patch = {
        currentWeather: { conditionCode: "CLEAR", windDirection: 135.4, precipitationIntensity: 0 },
        forecastHourly: {
            hours: [
                { forecastStart: 1, conditionCode: "CLEAR", windDirection: 200.6, precipitationAmount: 0 },
                { forecastStart: 2, conditionCode: "RAIN", windDirection: 90, precipitationAmount: 1.25 },
            ],
        },
        forecastDaily: {
            days: [{ forecastStart: 1, conditionCode: "CLEAR", daytimeForecast: { conditionCode: "CLEAR" }, overnightForecast: { conditionCode: "CLEAR" } }],
        },
    };
    adaptWK3ConditionCode(patch);
    adaptWK3PrecipitationAmount(patch);
    assert.deepEqual(patch.currentWeather.conditionCode, ["CLEAR"]);
    assert.equal(patch.currentWeather.windDirection, 135.4);
    assert.deepEqual(patch.forecastHourly.hours[0].conditionCode, ["CLEAR"]);
    assert.deepEqual(patch.forecastHourly.hours[0].precipitationAmount, { expected: 0, minimum: 0, maximum: 0 });
    assert.equal(patch.forecastHourly.hours[0].windDirection, 200.6);
    assert.deepEqual(patch.forecastHourly.hours[1].precipitationAmount, { expected: 1.25, minimum: 1.25, maximum: 1.25 });
    assert.deepEqual(patch.forecastDaily.days[0].conditionCode, ["CLEAR"]);
});

test("sync upgrades DRIZZLE to RAIN when active minute perceived exceeds 1 and tightens expire", () => {
    const readTime = 1800000000;
    const cw = { conditionCode: ["DRIZZLE"], metadata: { providerName: "ColorfulClouds", readTime, expireTime: readTime + 300 } };
    const nh = {
        forecastStart: readTime,
        minutes: [{ startTime: readTime, precipitationIntensity: 1, perceivedPrecipitationIntensity: 1.2, condition: "RAIN" }],
        summary: [{ clear: false, condition: ["RAIN"], maxCondition: "RAIN", startTime: readTime, endTime: readTime + 3600 }],
    };
    assert.equal(syncCurrentConditionWithNextHour(cw, nh), true);
    assert.deepEqual(cw.conditionCode, ["RAIN"]);
    assert.equal(cw.metadata.expireTime - readTime, 120);
});
