import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { WK2, WK3 } from "@nsringo/weatherkit";
import { Builder, ByteBuffer } from "flatbuffers";
import { protocolSkip } from "./protocolAvailability.mjs";

globalThis.$environment = { "surge-version": "test" };
globalThis.$persistentStore = { read: () => null, write: () => true };
globalThis.$argument = { LogLevel: "OFF", Storage: "Argument" };

const [{ default: ColorfulClouds }, { Request: RequestDev }, { Response: ResponseDev }, { Response: ProcessResponse }] = await Promise.all([
    import("../src/class/ColorfulClouds.mjs"),
    import("../src/process/Request.dev.mjs"),
    import("../src/process/Response.dev.mjs"),
    import("../src/process/Response.mjs"),
]);

// 平台模拟回放：直接以 Surge 语义全局环境驱动 src/process/{Request,Response}{,.dev}.mjs，
// 核对响应格式、归属与字节结果（Workers 仓库无 dist/*.bundle.js 构建产物，CI 下 0 skip 全量执行）。
const fixture = new Uint8Array(readFileSync(new URL("./fixtures/wk3-aq.synthetic.bin", import.meta.url)));

const wk2Empty = (() => {
    if (typeof WK2?.Weather?.startWeather !== "function") return new Uint8Array();
    const builder = new Builder();
    WK2.Weather.startWeather(builder);
    builder.finish(WK2.Weather.endWeather(builder));
    return builder.asUint8Array();
})();

const realtimePayload = {
    status: "ok",
    result: {
        realtime: {
            status: "ok",
            air_quality: {
                obs_time: "2026-11-06T08:00:00+08:00",
                description: { usa: "Moderate", chn: "良" },
                aqi: { usa: 87, chn: 60 },
                pm25: 30,
                pm10: 40,
                o3: 50,
                no2: 20,
                so2: 5,
                co: 0.5,
            },
            cloudrate: 0.25,
            skycon: "CLEAR_DAY",
            humidity: 0.65,
            precipitation: { local: { intensity: 0 } },
            pressure: 101300,
            temperature: 27,
            apparent_temperature: 28,
            visibility: 10,
            wind: { direction: 90, speed: 3 },
        },
    },
    location: [31.25, 121.5],
};
const buildHourlyPayload = () => ({
    status: "ok",
    result: {
        hourly: {
            status: "ok",
            air_quality: {
                aqi: [{ datetime: new Date(Math.floor((Date.now() - 864e5) / 3600000) * 3600000).toISOString(), value: { usa: 25, chn: 20 } }],
            },
        },
    },
});

function withReplayGlobals({ url, body, headers = { "Content-Type": "application/vnd.apple.flatbuffer" }, withProviders = false, argumentOverride }, fn) {
    const saved = {
        $environment: globalThis.$environment,
        $persistentStore: globalThis.$persistentStore,
        $script: globalThis.$script,
        $request: globalThis.$request,
        $response: globalThis.$response,
        $argument: globalThis.$argument,
        $httpClient: globalThis.$httpClient,
        fetch: globalThis.fetch,
        caches: globalThis.caches,
    };
    ColorfulClouds.clearL1Cache();
    globalThis.caches = undefined;
    globalThis.$environment = { "surge-version": "test" };
    globalThis.$persistentStore = { read: () => null, write: () => true };
    globalThis.$script = { startTime: Date.now() / 1000 };
    globalThis.$request = { method: "GET", headers: {}, url };
    globalThis.$response = { status: 200, headers, body };
    globalThis.$argument = {
        LogLevel: "OFF",
        Storage: "Argument",
        DataSets: ["airQuality", "currentWeather", "forecastNextHour", "weatherAlerts"],
        Weather: { Replace: [] },
        WeatherAlerts: { Provider: "QWeatherWeb" },
        AirQuality: {
            Current: { Index: { Provider: "ColorfulCloudsUS", Replace: ["EPA_NowCast"] }, Pollutants: { Provider: "ColorfulClouds", Units: { Replace: [] } } },
            Comparison: { ReplaceWhenCurrentChange: true, Yesterday: { IndexProvider: "ColorfulCloudsUS" } },
        },
        ...argumentOverride,
    };
    const mockFetchPayload = reqUrl => {
        if (!withProviders) assert.fail(`unexpected provider fetch: ${reqUrl}`);
        return reqUrl.includes("realtime") ? realtimePayload : reqUrl.includes("hourly") ? buildHourlyPayload() : {};
    };
    delete globalThis.$httpClient;
    globalThis.fetch = async input => {
        const reqUrl = typeof input === "string" ? input : String(input?.url ?? "");
        const payload = mockFetchPayload(reqUrl);
        return new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    return Promise.resolve()
        .then(fn)
        .finally(() => {
            ColorfulClouds.clearL1Cache();
            globalThis.$environment = saved.$environment;
            globalThis.$persistentStore = saved.$persistentStore;
            globalThis.$script = saved.$script;
            globalThis.$request = saved.$request;
            globalThis.$response = saved.$response;
            globalThis.$argument = saved.$argument;
            if (saved.$httpClient === undefined) delete globalThis.$httpClient;
            else globalThis.$httpClient = saved.$httpClient;
            globalThis.fetch = saved.fetch;
            globalThis.caches = saved.caches;
        });
}

test("dev entry replaces WK3 AQ via canned providers and keeps other roots", { skip: protocolSkip }, async () => {
    await withReplayGlobals(
        {
            url: "https://weatherkit.apple.com/api/v3/weather/en-US/31.25/121.5?country=CN&dataSets=airQuality,currentWeather,forecastNextHour,weatherAlerts",
            body: fixture.slice(),
            withProviders: true,
        },
        async () => {
            const output = await ResponseDev(globalThis.$request, globalThis.$response);
            assert.ok(output.body instanceof Uint8Array);
            assert.equal(output.response, undefined);
            const aq = WK3.Weather.getRootAsWeather(new ByteBuffer(output.body)).airQuality();
            assert.equal(aq.index(), 87);
            assert.equal(aq.categoryIndex(), 2);
            assert.equal(aq.previousDayComparison(), 2);
            assert.match(aq.metadata().providerName(), /AeroMetric/, "providerName uses unified project attribution");
            assert.equal(output.body.length > fixture.length, true, "replaced AQ child grows the buffer");
        },
    );
});

test("dev entry preserves the original package when WK3 AQ decode fails", { skip: protocolSkip }, async () => {
    const bytes = fixture.slice();
    const bb = new ByteBuffer(bytes);
    const aq = WK3.Weather.getRootAsWeather(bb).airQuality();
    new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint16(aq.bb_pos - bb.readInt32(aq.bb_pos), bb.readUint16(aq.bb_pos - bb.readInt32(aq.bb_pos)) + 2, true);
    await withReplayGlobals(
        {
            url: "https://weatherkit.apple.com/api/v3/weather/en-US/31.25/121.5?country=CN&dataSets=airQuality,currentWeather",
            body: bytes,
        },
        async () => {
            const output = await ResponseDev(globalThis.$request, globalThis.$response);
            assert.ok(output.body instanceof Uint8Array);
            assert.deepEqual(output.body, bytes);
        },
    );
});

test("dev entry passes WK3 through untouched when AQ is not requested", { skip: protocolSkip }, async () => {
    await withReplayGlobals(
        {
            url: "https://weatherkit.apple.com/api/v3/weather/en-US/31.25/121.5?country=CN&dataSets=forecastNextHour",
            body: fixture.slice(),
        },
        async () => {
            const output = await ResponseDev(globalThis.$request, globalThis.$response);
            assert.ok(output.body instanceof Uint8Array);
            assert.deepEqual(output.body, fixture);
        },
    );
});

test("release entry processes WK3 with the same business rules as dev", { skip: protocolSkip }, async () => {
    await withReplayGlobals(
        {
            url: "https://weatherkit.apple.com/api/v3/weather/en-US/31.25/121.5?country=CN&dataSets=airQuality,currentWeather",
            body: fixture.slice(),
            withProviders: true,
        },
        async () => {
            const output = await ProcessResponse(globalThis.$request, globalThis.$response);
            assert.ok(output.body instanceof Uint8Array);
            const aq = WK3.Weather.getRootAsWeather(new ByteBuffer(output.body)).airQuality();
            assert.equal(aq.index(), 87);
            assert.match(aq.metadata().providerName(), /AeroMetric/);
        },
    );
});

test("release entry keeps the WK2 path byte-identical without injections", { skip: protocolSkip }, async () => {
    await withReplayGlobals(
        {
            url: "https://weatherkit.apple.com/api/v2/weather/en-US/31.25/121.5?dataSets=currentWeather",
            body: wk2Empty.slice(),
            argumentOverride: { DataSets: [] },
        },
        async () => {
            const output = await ProcessResponse(globalThis.$request, globalThis.$response);
            assert.ok(output.body instanceof Uint8Array);
            assert.deepEqual(output.body, wk2Empty);
        },
    );
});

test("dev entries process a naturally-JSON WK3 response and never negotiate Accept", async () => {
    const original = { currentWeather: { metadata: { providerName: "Apple", temporarilyUnavailable: false }, temperature: 20, conditionCode: "RAIN", retainedField: 42 }, unknown: { conditionCode: "untouched" } };
    await withReplayGlobals(
        {
            url: "https://weatherkit.apple.com/api/v3/weather/zh-Hans/22.54/114.06?country=CN&dataSets=currentWeather",
            body: new Uint8Array(),
            withProviders: true,
            argumentOverride: { Weather: { Replace: ["CN"], Provider: "ColorfulClouds" } },
        },
        async () => {
            globalThis.$request.headers = { "User-Agent": "WeatherKit_Weather_macOS_Version_27.3", accept: "application/vnd.apple.flatbuffer" };
            const { $request: negotiated } = await RequestDev(globalThis.$request);
            assert.equal(negotiated.headers.Accept, undefined, "request entry must not negotiate JSON");
            assert.equal(negotiated.headers.accept, "application/vnd.apple.flatbuffer");
            const output = await ResponseDev(negotiated, {
                status: 200,
                headers: { "Content-Type": "application/json", ETag: "old" },
                body: JSON.stringify(original),
            });
            assert.equal(typeof output.body, "string", "JSON response keeps a text body");
            const body = JSON.parse(output.body);
            assert.equal(body.currentWeather.temperature, 27);
            assert.equal(body.currentWeather.conditionCode, "CLEAR");
            assert.equal(body.currentWeather.metadata.providerName, "彩云天气");
            assert.equal(body.currentWeather.retainedField, 42);
            assert.deepEqual(body.unknown, original.unknown);
            assert.equal(output.headers.ETag, undefined);
            assert.equal(output.headers["Cache-Control"], "private, max-age=120");
        },
    );
});
