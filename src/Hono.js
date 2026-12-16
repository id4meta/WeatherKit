import { fetch } from "@nsnanocat/util";
import { Hono } from "hono/tiny";
import HonoWorkerAdapter from "./class/HonoWorkerAdapter.mjs";
import { Request } from "./process/Request.mjs";
import { Response, resolveCountryForResponse } from "./process/Response.mjs";
import ColorfulClouds from "./class/ColorfulClouds.mjs";
import database from "./function/database.mjs";
import parseWeatherKitURL from "./function/parseWeatherKitURL.mjs";
import setENV from "./function/setENV.mjs";
/***************** Processing *****************/

export default new Hono()
    .get("/", c => c.text("OK"))
    .all("/:rest{.*}", async c => {
        let $request = await HonoWorkerAdapter.buildRequest(c.req);
        $request = HonoWorkerAdapter.buildArgument($request);
        $request._startedAt = Date.now();
        let waitUntil;
        try {
            const ctx = c.executionCtx;
            if (typeof ctx?.waitUntil === "function") waitUntil = p => ctx.waitUntil(Promise.resolve(p).catch(error => console.warn("waitUntil error:", error)));
        } catch {}
        if (waitUntil) $request._waitUntil = waitUntil;
        let $response;
        ({ $request, $response } = await Request($request));
        switch (typeof $response) {
            case "undefined": {
                let passthrough;
                try {
                    const reqUrl = new URL($request.url);
                    if (reqUrl.pathname.startsWith("/api/v3/weather/") || reqUrl.pathname.startsWith("/api/v2/weather/")) {
                        const wkContext = $request._wkContext;
                        const params = wkContext?.parameters ?? parseWeatherKitURL(reqUrl);
                        const country = wkContext?.country ?? resolveCountryForResponse(reqUrl, params);
                        params.country = country;
                        // 非 CN 天气请求零注入直通（Response 三分支均以 country==="CN" 为注入门，
                        // sanitize 与 CurrentSyncDiag/MinutelyDiag 亦仅 CN，availability 为 v1 路径不命中），
                        // 直接走 Workers 原生流式 fetch 透传：$request.url 已是 Request 阶段
                        // 港澳台 country 改写后的 URL，请求头含 JWT 与 If-None-Match 原样转发，
                        // 上游 304 天然透传，不再整包缓冲与重序列化。
                        if (country !== "CN" && reqUrl.hostname === "weatherkit.apple.com") {
                            const upstreamInit = { method: $request.method, headers: $request.headers };
                            if ($request.body !== undefined && $request.method !== "GET" && $request.method !== "HEAD") upstreamInit.body = $request.body;
                            passthrough = globalThis.fetch($request.url, upstreamInit);
                        } else if (country === "CN") {
                            const { Settings } = wkContext?.env ?? setENV("iRingo", "WeatherKit", database, $request?._argument);
                            const token = Settings?.API?.ColorfulClouds?.Token || "Y2FpeXVuX25vdGlmeQ==";
                            // 预热前按 Settings.DataSets 过滤请求数据集，并按各产品实际注入条件分流：
                            // 实况/逐日/逐小时需 Weather.Provider 为彩云且 Weather.Replace 含 CN，
                            // 逐分钟需 NextHour.Provider 为彩云，空气质量需污染物或指数供应商为彩云。
                            // 未预热时 Response 仍会按需新建实例拉取，过滤只省无用预取、不影响正确性。
                            const enabledDataSets = new Set(Array.isArray(Settings?.DataSets) ? Settings.DataSets : []);
                            const ds = new Set((params.dataSets ?? []).filter(dataSet => enabledDataSets.has(dataSet)));
                            const weatherColorfulClouds = Settings?.Weather?.Provider === "ColorfulClouds" && (Settings?.Weather?.Replace?.includes?.("CN") ?? false);
                            const nextHourColorfulClouds = Settings?.NextHour?.Provider === "ColorfulClouds";
                            const airQualityColorfulClouds =
                                Settings?.AirQuality?.Current?.Pollutants?.Provider === "ColorfulClouds" || String(Settings?.AirQuality?.Current?.Index?.Provider ?? "").startsWith("ColorfulClouds");
                            const needWeather = weatherColorfulClouds && (ds.has("forecastHourly") || ds.has("forecastDaily"));
                            const needRealtime = (weatherColorfulClouds && ds.has("currentWeather")) || (airQualityColorfulClouds && ds.has("airQuality"));
                            const needMinutely = nextHourColorfulClouds && ds.has("forecastNextHour");
                            const comparisonProvider = Settings?.AirQuality?.Comparison?.Yesterday?.IndexProvider;
                            const usesColorfulCloudsComparison =
                                !comparisonProvider ||
                                comparisonProvider === "ColorfulCloudsCN" ||
                                comparisonProvider === "ColorfulCloudsUS";
                            const needYesterdayAQ = ds.has("airQuality") && usesColorfulCloudsComparison;
                            if (needWeather || needRealtime || needMinutely || needYesterdayAQ) {
                                const cc = new ColorfulClouds(params, token, waitUntil);
                                const prefetchPromises = [];
                                if (needWeather) {
                                    let begin;
                                    const rawDailyStart = reqUrl.searchParams.get("dailyStart");
                                    if (rawDailyStart) {
                                        const parsedDailyStart = Date.parse(rawDailyStart);
                                        if (Number.isFinite(parsedDailyStart)) begin = Math.floor(parsedDailyStart / 1000);
                                    }
                                    if (begin === undefined) {
                                        const rawRelativeDailyStart = reqUrl.searchParams.get("relativeDailyStart");
                                        if (rawRelativeDailyStart !== null && rawRelativeDailyStart !== "" && Number.isInteger(Number(rawRelativeDailyStart))) {
                                            const dayOffset = Number(rawRelativeDailyStart);
                                            begin = (Math.floor((Date.now() + 8 * 3600 * 1000) / 86400000) + dayOffset) * 86400 - 8 * 3600;
                                        }
                                    }
                                    prefetchPromises.push(cc.prefetchWeather({
                                        begin,
                                        needRealtime,
                                        needMinutely,
                                        needHourly: ds.has("forecastHourly"),
                                        needDaily: ds.has("forecastDaily"),
                                    }));
                                } else {
                                    if (needRealtime) prefetchPromises.push(cc.prefetchRealTime());
                                    if (needMinutely) prefetchPromises.push(cc.prefetchMinutely());
                                }
                                if (needYesterdayAQ) {
                                    prefetchPromises.push(cc.prefetchYesterdayAirQuality());
                                }
                                // 预取 Promise 注册 waitUntil，避免提前退出时被取消而影响并发复用。
                                if (waitUntil) for (const promise of prefetchPromises) waitUntil(promise);
                                $request._prefetchedColorfulClouds = cc;
                            }
                        }
                    }
                } catch (error) {
                    console.warn("prefetch setup error:", error);
                }
                if (passthrough) return passthrough;
                $response = await fetch($request);
                $response = await Response($request, $response);
                break;
            }
            case "object":
                break;
            default:
                throw new TypeError(`Invalid response type: ${typeof $response}`);
        }
        return HonoWorkerAdapter.writeResponse(c, $response);
    })
    .onError((e, c) => {
        console.error(e);
        return c.text("Internal Server Error", 500);
    });
