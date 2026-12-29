import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";

globalThis.$environment = { "surge-version": "test" };
globalThis.$persistentStore = { read: () => null, write: () => true };
globalThis.$argument = { LogLevel: "OFF" };

const [{ default: ColorfulClouds }, { default: QWeather }, { default: WeatherAlerts }, { default: HonoWorkerAdapter }, { resolveCredentials, sanitizeQWeatherHost }, { checkAccess, signAlertQuery }, { syncCurrentConditionWithNextHour, resolveCountryForResponse }, { default: setENV }, { default: database }] = await Promise.all([
    import("../src/class/ColorfulClouds.mjs"),
    import("../src/class/QWeather.mjs"),
    import("../src/class/WeatherAlerts.mjs"),
    import("../src/class/HonoWorkerAdapter.mjs"),
    import("../src/function/credentials.mjs"),
    import("../src/runtime/authMiddleware.mjs"),
    import("../src/process/Response.dev.mjs"),
    import("../src/function/setENV.mjs"),
    import("../src/function/database.mjs"),
]);

beforeEach(() => {
    ColorfulClouds.clearL1Cache();
    QWeather.clearAlertPageL1Cache();
    globalThis.caches = undefined;
});

const ccParams = version => ({ country: "CN", language: "zh-CN", latitude: "22.54", longitude: "114.06", version });

test("withOutputVersion shares cache state across v3 prefetch and v2 view", async () => {
    let weatherCalls = 0;
    let minutelyCalls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async input => {
        const url = typeof input === "string" ? input : input.url;
        if (url.includes("/weather?")) {
            weatherCalls++;
            return new Response(JSON.stringify({
                status: "ok",
                server_time: Math.floor(Date.now() / 1000),
                location: [22.54, 114.06],
                result: {
                    realtime: { status: "ok", skycon: "CLEAR_DAY", temperature: 20, cloudrate: 0.5, humidity: 0.6, pressure: 101000, visibility: 10, wind: { direction: 90, speed: 3 }, precipitation: { local: { intensity: 0 } } },
                    minutely: { status: "ok", description: "未来2小时无降水", precipitation_2h: Array.from({ length: 120 }, () => 0), probability: [0, 0, 0, 0] },
                    hourly: { status: "ok", skycon: [{ value: "CLEAR_DAY", datetime: new Date().toISOString() }] },
                    daily: { status: "ok", skycon: [{ value: "CLEAR_DAY", date: new Date().toISOString() }] },
                    alert: { status: "ok", content: [] },
                },
            }), { headers: { "Content-Type": "application/json" } });
        }
        if (url.includes("/minutely?")) {
            minutelyCalls++;
            return new Response(JSON.stringify({
                status: "ok",
                server_time: Math.floor(Date.now() / 1000),
                location: [22.54, 114.06],
                result: { minutely: { status: "ok", description: "未来2小时无降水", precipitation_2h: Array.from({ length: 120 }, () => 0), probability: [0, 0, 0, 0] } },
            }), { headers: { "Content-Type": "application/json" } });
        }
        return new Response(JSON.stringify({ status: "ok", result: {} }), { headers: { "Content-Type": "application/json" } });
    };
    try {
        const prefetched = new ColorfulClouds(ccParams("v3"), "test-token");
        await prefetched.prefetchWeather({ needMinutely: true });
        const weatherAfterPrefetch = weatherCalls;
        const minutelyAfterPrefetch = minutelyCalls;
        const view = prefetched.withOutputVersion("v2");
        assert.equal(view.version, "v2");
        const minutely = await view.Minutely();
        assert.equal(minutely.metadata.providerName, "彩云天气");
        assert.equal(weatherCalls, weatherAfterPrefetch, "v2 view must not refetch weather");
        assert.equal(minutelyCalls, minutelyAfterPrefetch, "v2 view must reuse the v3 prefetch cache");
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("PROXY_AUTH_SECRET accepts signed alert query and rejects tampered or unsigned", async () => {
    const secret = "test-secret";
    const ids = "jianye-101190110";
    const signed = await signAlertQuery(ids, secret);
    const makeInput = query => ({
        url: new URL(`https://weatherkit.pages.dev/api/v1/weatherAlerts?ids=${ids}${query}`),
        method: "GET",
        headers: new Headers({ "user-agent": "Mozilla/5.0 AppleWebKit/605", referer: "https://weatherkit.apple.com/alertDetails/index.html" }),
        env: { PROXY_AUTH_SECRET: secret },
    });
    assert.equal(await checkAccess(makeInput(`&exp=${signed.exp}&sig=${signed.sig}`)), null);
    assert.equal((await checkAccess(makeInput(""))).status, 403);
    assert.equal((await checkAccess(makeInput(`&exp=${signed.exp}&sig=${signed.sig}x`))).status, 403);
    const expired = await signAlertQuery(ids, secret, -60);
    assert.equal((await checkAccess(makeInput(`&exp=${expired.exp}&sig=${expired.sig}`))).status, 403);
});

test("checkAccess rejects encoded traversal and non-allowlisted paths", async () => {
    const headers = new Headers({ "user-agent": "Weather/1.0 CFNetwork/1568" });
    for (const path of ["/api/v1/%2e%2e%2fadmin", "/api/v1/weather%2f..%2fadmin", "/api/v1/unknown/", "/admin"]) {
        const blocked = await checkAccess({ url: new URL(`https://weatherkit.pages.dev${path}`), method: "GET", headers, env: {} });
        assert.equal(blocked?.status, 403, path);
    }
    assert.equal(await checkAccess({ url: new URL("https://weatherkit.pages.dev/api/v3/weather/zh-CN/22.54/114.06"), method: "GET", headers, env: {} }), null);
});

test("QWeather host allowlist and routeRewrite userinfo/403", () => {
    assert.equal(sanitizeQWeatherHost("169.254.169.254"), "devapi.qweather.com");
    assert.equal(sanitizeQWeatherHost("evil.com"), "devapi.qweather.com");
    assert.equal(sanitizeQWeatherHost("https://abc123.qweatherapi.com/"), "abc123.qweatherapi.com");
    const qw = new QWeather(ccParams("v2"), "token", "evil.com");
    assert.equal(qw.endpoint, "https://devapi.qweather.com");
    const url = HonoWorkerAdapter.routeRewrite(new URL("https://user:pass@weatherkit.example.com/api/v3/weather/zh-CN/22.54/114.06"), "");
    assert.equal(url.username, "");
    assert.equal(url.password, "");
    assert.throws(() => HonoWorkerAdapter.routeRewrite(new URL("https://demo.pages.dev/evil.com/api/v3/weather"), "evil.com/api/v3/weather"), error => error.status === 403);
});

test("credentials resolve env over Settings over database defaults, blank env ignored", () => {
    const settings = { API: { ColorfulClouds: { Token: "settings-cc" }, QWeather: { Token: "settings-qw", Host: "settings.qweather.com" }, WAQI: { Token: "settings-waqi" } } };
    const fromEnv = resolveCredentials(settings, { CAIYUN_TOKEN: " env-cc ", QWEATHER_TOKEN: "env-qw", QWEATHER_HOST: "env.qweatherapi.com", WAQI_TOKEN: "env-waqi" });
    assert.deepEqual(fromEnv, { caiyunToken: "env-cc", qweatherToken: "env-qw", qweatherHost: "env.qweatherapi.com", waqiToken: "env-waqi" });
    const blankEnv = resolveCredentials(settings, { CAIYUN_TOKEN: "   " });
    assert.equal(blankEnv.caiyunToken, "settings-cc");
    const defaults = resolveCredentials({}, {});
    assert.equal(defaults.caiyunToken, database.WeatherKit.Settings.API.ColorfulClouds.Token);
    assert.equal(defaults.qweatherHost, "devapi.qweather.com");
});

test("cloud $argument cannot override API (including percent-encoded keys) and database defaults stay unpolluted", () => {
    const before = database.WeatherKit.Settings.API.QWeather.Host;
    for (const arg of [
        "API.QWeather.Host=evil.com&LogLevel=OFF",
        "%41PI.QWeather.Host=evil.com&LogLevel=OFF",
        "API%2EQWeather%2EHost=evil.com&LogLevel=OFF",
        "API%5BQWeather%5D%5BHost%5D=evil.com&LogLevel=OFF",
        "%E0%A4%A=1&LogLevel=OFF",
        { "%41PI": { QWeather: { Host: "evil.com" } }, LogLevel: "OFF" },
    ]) {
        const env = setENV("iRingo", "WeatherKit", database, arg);
        assert.notEqual(env.Settings.API?.QWeather?.Host, "evil.com", `blocked arg: ${JSON.stringify(arg)}`);
        assert.equal(database.WeatherKit.Settings.API.QWeather.Host, before);
    }
});

test("D8 InjectWeatherAlerts only signs detailsUrl when newWeatherAlerts actually merge", async () => {
    const { Response } = await import("../src/process/Response.mjs");
    const detailsUrl = "https://weatherkit.apple.com/alertDetails/index.html?ids=jianye-101190110&lang=zh-CN";
    const originalBody = {
        weatherAlerts: {
            metadata: { providerName: "Apple", temporarilyUnavailable: false },
            detailsUrl,
            alerts: [{ description: "暴雨黄色预警", severity: "moderate" }],
        },
    };
    const req = {
        method: "GET",
        headers: {},
        url: "https://weatherkit.apple.com/api/v3/weather/zh-CN/32.115/118.814?country=CN&dataSets=weatherAlerts",
        _runtimeEnv: { PROXY_AUTH_SECRET: "unit-secret" },
        _argument: { LogLevel: "OFF", Storage: "Argument", DataSets: ["weatherAlerts"], WeatherAlerts: { Provider: "WeatherKit" } },
    };
    const res = await Response(req, {
        status: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(originalBody),
    });
    const parsed = JSON.parse(res.body);
    assert.equal(parsed.weatherAlerts.detailsUrl, detailsUrl, "untouched Apple weatherAlerts must NOT have detailsUrl signed/mutated");
});

test("sync does not flip on expired forecast or before first summary, and tightens zero expire", () => {
    const base = 1800000000;
    const expired = { conditionCode: ["CLOUDY"], metadata: { providerName: "彩云天气", readTime: base + 7200, expireTime: base + 7500 } };
    const expiredNh = { forecastStart: base, forecastEnd: base + 3600, minutes: [{ startTime: base, precipitationIntensity: 1, perceivedPrecipitationIntensity: 1.2, condition: "RAIN" }], summary: [{ startTime: base, endTime: base + 3600, clear: false, condition: ["RAIN"], maxCondition: "RAIN" }] };
    assert.equal(syncCurrentConditionWithNextHour(expired, expiredNh), false);
    assert.deepEqual(expired.conditionCode, ["CLOUDY"]);

    const early = { conditionCode: ["CLOUDY"], metadata: { providerName: "彩云天气", readTime: base, expireTime: 0 } };
    const futureNh = { forecastStart: base + 600, forecastEnd: base + 4200, minutes: [{ startTime: base + 600, precipitationIntensity: 1, perceivedPrecipitationIntensity: 1.2, condition: "RAIN" }], summary: [{ startTime: base + 600, endTime: base + 4200, clear: false, condition: ["RAIN"], maxCondition: "RAIN" }] };
    syncCurrentConditionWithNextHour(early, futureNh);
    assert.deepEqual(early.conditionCode, ["CLOUDY"], "must not pre-sync future rain");
    assert.equal(early.metadata.expireTime, base + 120);
});

test("resolveCountryForResponse fails closed for invalid coordinates with explicit CN", () => {
    assert.equal(resolveCountryForResponse(new URL("https://weatherkit.apple.com/api/v3/weather/zh-CN/999/114?country=CN"), { country: "CN", latitude: "999", longitude: "114" }), undefined);
    assert.equal(resolveCountryForResponse(new URL("https://weatherkit.apple.com/api/v3/weather/zh-CN/22.54/114.06?country=CN"), { country: "CN", latitude: "22.54", longitude: "114.06" }), "CN");
    assert.equal(resolveCountryForResponse(new URL("https://weatherkit.apple.com/api/v3/weather/zh-CN/22.54/114.06?country=CN"), { country: "CN", latitude: "", longitude: "" }), undefined);
});

test("WeatherAlerts message-only hit does not cross threshold and canonical conflict rejects", () => {
    const apple = [{ description: "暴雨黄色预警", severity: "MODERATE" }];
    const typhoon = [{ description: "台风蓝色预警", eventName: "台风", message: "受台风影响，局地伴有暴雨黄色预警信号", severity: "MINOR" }];
    const merged = WeatherAlerts.mergeAlerts(structuredClone(apple), typhoon);
    assert.equal(merged[0].severity, "MODERATE", "typhoon source must not fill rainstorm alert");
});

test("QWeather Hourly NaN fields become undefined and empty hours unavailable", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(JSON.stringify({
        code: "200",
        updateTime: "2026-12-16T08:00+08:00",
        hourly: [{ fxTime: "2026-12-16T09:00+08:00", temp: "", humidity: "-", precip: "", pop: "", pressure: "", dew: "", cloud: "", wind360: "", windSpeed: "", text: "多云" }],
    }), { headers: { "Content-Type": "application/json" } });
    try {
        const qw = new QWeather({ ...ccParams("v2") }, "token");
        const hourly = await qw.Hourly(1);
        assert.equal(hourly.hours[0].temperature, undefined);
        assert.equal(hourly.hours[0].precipitationAmount, undefined);
        globalThis.fetch = async () => new Response(JSON.stringify({ code: "200", updateTime: "2026-12-16T08:00+08:00", hourly: [] }), { headers: { "Content-Type": "application/json" } });
        const empty = await new QWeather({ ...ccParams("v2") }, "token").Hourly(1);
        assert.equal(empty.metadata.temporarilyUnavailable, true);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("ExtractWeatherAlertPage filters pure cancellation but keeps partial cancellation", () => {
    const page = headline => `<h1 class="c-submenu__location">南京</h1><div class="c-city-warning-events warning--yellow"><h3>${headline}</h3><p>发布日期：2026-12-16 08:00</p><p class="warning-events__txt">正文</p></div>`;
    assert.equal(QWeather.ExtractWeatherAlertPage(page("南京市气象台解除暴雨黄色预警信号")).alerts.length, 0);
    assert.equal(QWeather.ExtractWeatherAlertPage(page("南京市气象台解除部分地区暴雨黄色预警信号，其余地区继续生效")).alerts.length, 1);
});

test("HTML entity decode is single-pass and supports named entities", () => {
    const html = `<h1 class="c-submenu__location">南京</h1><div class="c-city-warning-events warning--yellow"><h3>暴雨黄色预警 &amp;#38;lt; 25&deg;C &mdash; 注意</h3><p>发布日期：2026-12-16 08:00</p><p class="warning-events__txt">正文</p></div>`;
    const extracted = QWeather.ExtractWeatherAlertPage(html);
    assert.equal(extracted.alerts.length, 1);
    assert.ok(extracted.alerts[0].description.includes("&#38;lt;"), extracted.alerts[0].description);
    assert.ok(extracted.alerts[0].description.includes("25°C —"), extracted.alerts[0].description);
});
