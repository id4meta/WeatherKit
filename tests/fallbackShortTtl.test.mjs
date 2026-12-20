import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";

globalThis.$environment = { "surge-version": "test" };
globalThis.$persistentStore = { read: () => null, write: () => true };
globalThis.$argument = { LogLevel: "OFF", Storage: "Argument" };

const [{ Response, applyAppleFallbackShortTtlHeaders, truncateAppleFallbackExpireTimes }, { default: ColorfulClouds }, { default: WeatherKit3 }] = await Promise.all([
    import("../src/process/Response.dev.mjs"),
    import("../src/class/ColorfulClouds.mjs"),
    import("../src/class/WeatherKit3.mjs"),
]);

const nowSec = () => Math.floor(Date.now() / 1000);
function appleBody() {
    const t = nowSec();
    const metadata = () => ({ providerName: "Apple", latitude: 22.54, longitude: 114.06, readTime: t, expireTime: t + 3600, temporarilyUnavailable: false });
    return {
        currentWeather: { metadata: metadata(), temperature: 20, conditionCode: "RAIN" },
        forecastNextHour: { metadata: metadata(), minutes: [], summary: [] },
        forecastHourly: { metadata: metadata(), hours: [] },
        forecastDaily: { metadata: metadata(), days: [] },
    };
}
function request(dataSets) {
    return { method: "GET", headers: {}, url: `https://weatherkit.apple.com/api/v3/weather/zh-Hans/22.54/114.06?country=CN&dataSets=${dataSets}` };
}
function jsonResponse(body = appleBody()) {
    return {
        status: 200,
        headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=3600", Expires: "Wed, 01 Jan 2031 00:00:00 GMT", ETag: "old" },
        body: JSON.stringify(body),
    };
}
beforeEach(() => {
    globalThis.$argument = {
        LogLevel: "OFF",
        Storage: "Argument",
        DataSets: ["currentWeather", "forecastNextHour", "forecastHourly", "forecastDaily"],
        Weather: { Provider: "ColorfulClouds", Replace: ["CN"] },
        NextHour: { Provider: "ColorfulClouds" },
    };
});

test("truncateAppleFallbackExpireTimes caps cw/nh at +90 and others at +180, keeps shorter", () => {
    const body = appleBody();
    body.forecastDaily.metadata.expireTime = 1000;
    const truncated = truncateAppleFallbackExpireTimes(body, ["currentWeather", "forecastNextHour", "forecastHourly", "forecastDaily", "missing"], 2000);
    assert.deepEqual(truncated, ["currentWeather", "forecastNextHour", "forecastHourly"]);
    assert.equal(body.currentWeather.metadata.expireTime, 2090);
    assert.equal(body.forecastNextHour.metadata.expireTime, 2090);
    assert.equal(body.forecastHourly.metadata.expireTime, 2180);
    assert.equal(body.forecastDaily.metadata.expireTime, 1000);
});

test("applyAppleFallbackShortTtlHeaders overwrites cache headers and drops Expires/ETag", () => {
    const passthrough = { headers: { "cache-control": "public, max-age=3600", expires: "x", ETag: "e", "Content-Length": "10" } };
    applyAppleFallbackShortTtlHeaders(passthrough);
    assert.equal(passthrough.headers["Cache-Control"], "private, max-age=60");
    assert.equal(passthrough.headers["X-WK-Fallback"], "apple-short-ttl");
    assert.equal(passthrough.headers.expires, undefined);
    assert.equal(passthrough.headers.ETag, undefined);
    assert.equal(passthrough.headers["Content-Length"], "10", "passthrough body keeps its length header");
});

test("WK3 JSON full Caiyun failure falls back with short TTL headers and truncated expireTime", async t => {
    t.mock.method(ColorfulClouds.prototype, "CurrentWeather", async () => ({ metadata: { providerName: "彩云天气", temporarilyUnavailable: true } }));
    t.mock.method(ColorfulClouds.prototype, "ForecastHourly", async () => { throw new Error("offline"); });
    const before = nowSec();
    const output = await Response(request("currentWeather,forecastHourly"), jsonResponse());
    assert.equal(output.headers["Cache-Control"], "private, max-age=60");
    assert.equal(output.headers["X-WK-Fallback"], "apple-short-ttl");
    assert.equal(output.headers.Expires, undefined);
    assert.equal(output.headers.ETag, undefined);
    const body = JSON.parse(output.body);
    assert.equal(body.currentWeather.temperature, 20, "Apple data preserved");
    assert.ok(body.currentWeather.metadata.expireTime <= before + 91, `cw expire ${body.currentWeather.metadata.expireTime}`);
    assert.ok(body.forecastHourly.metadata.expireTime <= before + 181, `hourly expire ${body.forecastHourly.metadata.expireTime}`);
});

test("WK3 JSON partial fallback truncates only the fallback dataset, injected keeps its expireTime", async t => {
    const injectedExpire = nowSec() + 3600;
    t.mock.method(ColorfulClouds.prototype, "CurrentWeather", async () => ({ metadata: { providerName: "彩云天气", expireTime: injectedExpire }, temperature: 27, conditionCode: "CLEAR" }));
    t.mock.method(ColorfulClouds.prototype, "Daily", async () => ({ metadata: { providerName: "彩云天气", temporarilyUnavailable: true } }));
    const before = nowSec();
    const output = await Response(request("currentWeather,forecastDaily"), jsonResponse());
    assert.equal(output.headers["Cache-Control"], "private, max-age=60");
    assert.equal(output.headers["X-WK-Fallback"], "apple-short-ttl");
    const body = JSON.parse(output.body);
    assert.equal(body.currentWeather.temperature, 27);
    assert.equal(body.currentWeather.metadata.expireTime, injectedExpire, "injected dataset untouched");
    assert.ok(body.forecastDaily.metadata.expireTime <= before + 181);
});

test("WK3 JSON full injection success gets private max-age=180 and no fallback header", async t => {
    t.mock.method(ColorfulClouds.prototype, "CurrentWeather", async () => ({ metadata: { providerName: "彩云天气" }, temperature: 27, conditionCode: "CLEAR" }));
    const output = await Response(request("currentWeather"), jsonResponse());
    assert.equal(output.headers["Cache-Control"], "private, max-age=180");
    assert.equal(output.headers["X-WK-Fallback"], undefined);
});

test("WK3 JSON unparseable CN body passes through with short TTL headers", async () => {
    const input = jsonResponse();
    input.body = "{not json";
    const output = await Response(request("currentWeather"), input);
    assert.equal(output.body, "{not json");
    assert.equal(output.headers["Cache-Control"], "private, max-age=60");
    assert.equal(output.headers["X-WK-Fallback"], "apple-short-ttl");
});

test("WK3 binary fallback dataset is truncated into patch and short TTL headers applied", async t => {
    const body = appleBody();
    t.mock.method(WeatherKit3, "decodeWithReport", () => ({ json: body, failures: [] }));
    let encodedPatch;
    t.mock.method(WeatherKit3, "encode", (_buffer, patch) => { encodedPatch = patch; return new Uint8Array([7]); });
    t.mock.method(ColorfulClouds.prototype, "CurrentWeather", async () => ({ metadata: { providerName: "彩云天气", temporarilyUnavailable: true } }));
    const before = nowSec();
    const output = await Response(request("currentWeather"), {
        status: 200,
        headers: { "Content-Type": "application/vnd.apple.flatbuffer", "Cache-Control": "public, max-age=3600", Expires: "x" },
        bodyBytes: new Uint8Array([1, 2, 3]),
    });
    assert.equal(output.headers["Cache-Control"], "private, max-age=60");
    assert.equal(output.headers["X-WK-Fallback"], "apple-short-ttl");
    assert.ok(encodedPatch.currentWeather, "truncated fallback dataset enters patch for re-encode");
    assert.ok(encodedPatch.currentWeather.metadata.expireTime <= before + 91);
});

test("WK3 binary encode failure degrades to original body with short TTL headers", async t => {
    const body = appleBody();
    t.mock.method(WeatherKit3, "decodeWithReport", () => ({ json: body, failures: [] }));
    t.mock.method(WeatherKit3, "encode", () => { throw new Error("codec"); });
    t.mock.method(ColorfulClouds.prototype, "CurrentWeather", async () => ({ metadata: { providerName: "彩云天气" }, temperature: 27, conditionCode: "CLEAR" }));
    const original = new Uint8Array([1, 2, 3]);
    const output = await Response(request("currentWeather"), {
        status: 200,
        headers: { "Content-Type": "application/vnd.apple.flatbuffer", "Cache-Control": "public, max-age=3600" },
        bodyBytes: original,
    });
    assert.equal(output.headers["Cache-Control"], "private, max-age=60");
    assert.equal(output.headers["X-WK-Fallback"], "apple-short-ttl");
    assert.equal(output.bodyBytes, original, "original bytes preserved on encode failure");
});

test("missing forecastNextHour fallback truncates injected patch.currentWeather to now+90", async t => {
    const body = appleBody();
    delete body.forecastNextHour;
    const injectedExpire = nowSec() + 3600;
    t.mock.method(WeatherKit3, "decodeWithReport", () => ({ json: body, failures: [] }));
    let encodedPatch;
    t.mock.method(WeatherKit3, "encode", (_buffer, patch) => { encodedPatch = patch; return new Uint8Array([7]); });
    t.mock.method(ColorfulClouds.prototype, "CurrentWeather", async () => ({ metadata: { providerName: "彩云天气", expireTime: injectedExpire }, temperature: 27, conditionCode: "CLEAR" }));
    t.mock.method(ColorfulClouds.prototype, "Minutely", async () => ({ metadata: { providerName: "彩云天气", temporarilyUnavailable: true } }));
    const before = nowSec();
    const output = await Response(request("currentWeather,forecastNextHour"), {
        status: 200,
        headers: { "Content-Type": "application/vnd.apple.flatbuffer", "Cache-Control": "public, max-age=3600" },
        bodyBytes: new Uint8Array([1, 2, 3]),
    });
    assert.equal(output.headers["X-WK-Fallback"], "apple-short-ttl");
    assert.ok(encodedPatch.currentWeather.metadata.expireTime <= before + 91, `patch cw expire ${encodedPatch.currentWeather.metadata.expireTime}`);
    assert.equal(encodedPatch.forecastNextHour, undefined);
});

test("missing forecastNextHour fallback pulls body.currentWeather into patch truncated", async t => {
    const body = appleBody();
    delete body.forecastNextHour;
    t.mock.method(WeatherKit3, "decodeWithReport", () => ({ json: body, failures: [] }));
    let encodedPatch;
    t.mock.method(WeatherKit3, "encode", (_buffer, patch) => { encodedPatch = patch; return new Uint8Array([7]); });
    t.mock.method(ColorfulClouds.prototype, "CurrentWeather", async () => ({ metadata: { providerName: "彩云天气", temporarilyUnavailable: true } }));
    t.mock.method(ColorfulClouds.prototype, "Minutely", async () => { throw new Error("offline"); });
    const before = nowSec();
    await Response(request("currentWeather,forecastNextHour"), {
        status: 200,
        headers: { "Content-Type": "application/vnd.apple.flatbuffer", "Cache-Control": "public, max-age=3600" },
        bodyBytes: new Uint8Array([1, 2, 3]),
    });
    assert.ok(encodedPatch.currentWeather, "body currentWeather enters patch for re-encode");
    assert.ok(encodedPatch.currentWeather.metadata.expireTime <= before + 91);
});

test("WK3 JSON CN only forecastNextHour fallback truncates injected currentWeather expireTime", async t => {
    const body = appleBody();
    delete body.forecastNextHour;
    const injectedExpire = nowSec() + 3600;
    t.mock.method(ColorfulClouds.prototype, "CurrentWeather", async () => ({ metadata: { providerName: "彩云天气", expireTime: injectedExpire }, temperature: 27, conditionCode: "CLEAR" }));
    t.mock.method(ColorfulClouds.prototype, "Minutely", async () => ({ metadata: { providerName: "彩云天气", temporarilyUnavailable: true } }));
    const before = nowSec();
    const output = await Response(request("currentWeather,forecastNextHour"), jsonResponse(body));
    const parsed = JSON.parse(output.body);
    assert.equal(parsed.currentWeather.temperature, 27, "injected currentWeather kept");
    assert.ok(parsed.currentWeather.metadata.expireTime <= before + 91, `cw expire ${parsed.currentWeather.metadata.expireTime}`);
    assert.equal(output.headers["X-WK-Fallback"], "apple-short-ttl");
});

test("truncateCurrentWeatherForMissingNextHourFallback keeps shorter expire and tolerates missing currentWeather", async () => {
    const { truncateCurrentWeatherForMissingNextHourFallback } = await import("../src/process/Response.dev.mjs");
    const short = { currentWeather: { metadata: { expireTime: 2050 } } };
    assert.equal(truncateCurrentWeatherForMissingNextHourFallback(short, ["forecastNextHour"], null, 2000), false);
    assert.equal(short.currentWeather.metadata.expireTime, 2050, "shorter expire not extended");
    assert.equal(truncateCurrentWeatherForMissingNextHourFallback({}, ["forecastNextHour"], {}, 2000), false);
    const present = { forecastNextHour: { metadata: { expireTime: 9999 } }, currentWeather: { metadata: { expireTime: 9999 } } };
    assert.equal(truncateCurrentWeatherForMissingNextHourFallback(present, ["forecastNextHour"], null, 2000), false, "upstream nextHour present: no linked truncation");
    assert.equal(present.currentWeather.metadata.expireTime, 9999);
});

test("clear next-hour expiration interval is 300s, precipitation is 120s", async () => {
    const { default: ForecastNextHour } = await import("../src/class/ForecastNextHour.mjs");
    assert.equal(ForecastNextHour.ClearExpirationInterval, 300);
    assert.equal(ForecastNextHour.ExpirationInterval, 120);
});
