import test from "node:test";
import assert from "node:assert/strict";
import AirQuality from "../src/class/AirQuality.mjs";
import HonoWorkerAdapter from "../src/class/HonoWorkerAdapter.mjs";
import WeatherAlerts from "../src/class/WeatherAlerts.mjs";
import { checkAccess } from "../src/runtime/authMiddleware.mjs";

test("WAQI_InstantCast_CN_25_DRAFT maps AQI 0 to categoryIndex 1", () => {
    const scale = AirQuality.Config.Scales.WAQI_InstantCast_CN_25_DRAFT;
    assert.equal(AirQuality.CategoryIndex(0, scale.categories), 1);
});

test("HonoWorkerAdapter clears explicit port, forces https and strips x-proxy-auth", () => {
    const u1 = HonoWorkerAdapter.routeRewrite(new URL("http://weatherkit.example.com:8080/api/v3/weather/zh-CN/31/121"), "");
    assert.equal(u1.protocol, "https:");
    assert.equal(u1.hostname, "weatherkit.apple.com");
    assert.equal(u1.port, "");

    const u2 = HonoWorkerAdapter.routeRewrite(new URL("https://demo.pages.dev:8443/x"), "weatherkit.apple.com/api/v3/weather/zh-CN/31/121");
    assert.equal(u2.protocol, "https:");
    assert.equal(u2.port, "");

    const headers = HonoWorkerAdapter.normalizeRequestHeaders({
        "User-Agent": "Weather/1.0",
        "X-Proxy-Auth": "secret-token",
        "cf-connecting-ip": "1.2.3.4",
    });
    assert.equal(headers["X-Proxy-Auth"], undefined);
    assert.equal(headers["cf-connecting-ip"], undefined);
    assert.equal(headers["User-Agent"], "Weather/1.0");
});

test("WeatherAlerts ignores placeholder expireTime and does not invent eventEndTime", () => {
    const appleAlerts = [{ description: "暴雨黄色预警", expireTime: "9999-12-31T00:00:00Z", issuedTime: "2026-12-14T08:00:00Z", severity: "UNKNOWN" }];
    const sourceAlerts = [{ description: "暴雨黄色预警", eventName: "暴雨", expireTime: "+010000-01-01T07:59:59Z", issuedTime: "2026-12-14T08:00:00Z", severity: "MODERATE" }];
    const merged = WeatherAlerts.mergeAlerts(appleAlerts, sourceAlerts);
    assert.equal(merged[0].eventEndTime, undefined);
    assert.equal(merged[0].severity, "MODERATE");
});

test("checkAccess enforces X-Proxy-Auth only when PROXY_AUTH_SECRET is configured", async () => {
    const makeCtx = (headers = {}, env = {}) => ({
        url: new URL("https://weatherkit.example.com/api/v3/weather/zh-CN/31/121"),
        method: "GET",
        headers: new Headers({ "user-agent": "Weather/1.0 CFNetwork/1568", ...headers }),
        env,
    });
    const onRequest = async ctx => (await checkAccess(ctx)) ?? new Response("OK", { status: 200 });
    assert.equal((await onRequest(makeCtx({}, {}))).status, 200);
    assert.equal((await onRequest(makeCtx({}, { PROXY_AUTH_SECRET: "my-secret-123" }))).status, 403);
    assert.equal((await onRequest(makeCtx({ "x-proxy-auth": "wrong" }, { PROXY_AUTH_SECRET: "my-secret-123" }))).status, 403);
    assert.equal((await onRequest(makeCtx({ "x-proxy-auth": "my-secret-123" }, { PROXY_AUTH_SECRET: "my-secret-123" }))).status, 200);
});
