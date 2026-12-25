import { Hono } from "hono/tiny";
import HonoWorkerAdapter from "./class/HonoWorkerAdapter.mjs";
import { Request } from "./process/Request.mjs";
import { resolveCountryForResponse } from "./function/resolveCountry.mjs";
import database from "./function/database.mjs";
import parseWeatherKitURL from "./function/parseWeatherKitURL.mjs";
import setENV, { runWithLogLevelContext } from "./function/setENV.mjs";
import { resolveCredentials } from "./function/credentials.mjs";
import { sanitizeErrorMessage } from "./function/sanitizeLog.mjs";
import { checkAccess } from "./runtime/authMiddleware.mjs";
import { availabilityCacheKey, getAvailabilityWithCache } from "./function/availabilityCache.mjs";
import { isWorkersRuntime } from "./function/runtimeGuards.mjs";

// 惰性按需加载 AQI 瓦片处理模块（含 ~165 KB 中国地形 DEM 与高精国界多边形），
// 使 /api/v3/weather/ 等高频天气请求冷启动零解析开销，避免拉高 Worker CPU 触发 503。
let aqiTileHandlerPromise;
const dispatchAirQualityTile = async c => {
    const { handleAirQualityTileRequest } = await (aqiTileHandlerPromise ??= import("./function/aqiTileHandler.mjs"));
    return handleAirQualityTileRequest(c);
};

// Apple 上游原生 fetch + AbortController 超时：CN 分支总超时 4000 ms（工程设计值，
// 与注入预算 5200 ms 对齐）；二进制 FlatBuffer 只保留 bodyBytes，不做 UTF-8 解码。
async function fetchUpstreamWithTimeout($request, timeoutMs = 4000) {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => { try { controller.abort(); } catch {} }, timeoutMs) : undefined;
    try {
        const init = { method: $request.method, headers: $request.headers };
        if (controller) init.signal = controller.signal;
        if ($request.body !== undefined && $request.method !== "GET" && $request.method !== "HEAD") init.body = $request.body;
        const response = await globalThis.fetch($request.url, init);
        const headers = {};
        if (typeof response.headers?.entries === "function") {
            try {
                for (const [key, value] of response.headers.entries()) headers[key] = value;
            } catch {}
            // set-cookie 不得被 entries 合并为单值，保留数组形态供写回逐条 append。
            try {
                const setCookies = response.headers.getSetCookie?.();
                if (Array.isArray(setCookies) && setCookies.length > 0) headers["set-cookie"] = setCookies;
            } catch {}
        } else if (response.headers && typeof response.headers === "object") {
            for (const [key, value] of Object.entries(response.headers)) if (value != null) headers[key] = value;
        }
        if (typeof response.headers?.get === "function") {
            const contentType = response.headers.get("content-type");
            if (contentType && !headers["content-type"]) headers["Content-Type"] = contentType;
        }
        const contentType = String(headers["content-type"] ?? headers["Content-Type"] ?? "").split(";")[0].trim().toLowerCase();
        const result = { status: response.status, statusCode: response.status, ok: response.ok, headers };
        if (contentType === "application/json" || contentType === "text/json" || contentType.startsWith("text/")) {
            result.body = await response.text();
        } else {
            result.bodyBytes = await response.arrayBuffer();
        }
        return result;
    } catch (error) {
        if (error && typeof error === "object") error.__upstream = true;
        throw error;
    } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
}

// 非 CN 透传仅设响应头超时（8000 ms，工程设计值）：拿到响应头即清定时器，
// 不截断流式响应体，保留零拷贝透传与原生 304。
function fetchPassthroughWithHeaderTimeout(url, init, timeoutMs = 8000) {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    if (!controller) return globalThis.fetch(url, init);
    const timeoutId = setTimeout(() => { try { controller.abort(); } catch {} }, timeoutMs);
    let pending;
    try {
        pending = globalThis.fetch(url, { ...init, signal: controller.signal });
    } catch (error) {
        clearTimeout(timeoutId);
        if (error && typeof error === "object") error.__upstream = true;
        throw error;
    }
    return Promise.resolve(pending)
        .catch(error => {
            if (error && typeof error === "object") error.__upstream = true;
            throw error;
        })
        .finally(() => clearTimeout(timeoutId));
}
/***************** Processing *****************/

const app = new Hono()
    .use("*", async (c, next) => {
        // Workers/Vercel 形态入口统一访问控制；根路径健康检查放行。
        const url = new URL(c.req.url);
        if (url.pathname === "/") return next();
        const blocked = await checkAccess({ url, method: c.req.method, headers: c.req.raw?.headers ?? c.req, env: c.env });
        if (blocked) return blocked;
        return next();
    })
    .get("/", c => c.text("OK"))
    .on(["GET", "HEAD"], "/api/v1/mapOverlay/airQuality", dispatchAirQualityTile)
    .on(["GET", "HEAD"], "/v1/mapOverlay/airQuality", dispatchAirQualityTile)
    .all("/:rest{.*}", async c => {
        let $request;
        try {
            $request = await HonoWorkerAdapter.buildRequest(c.req);
        } catch (error) {
            if (error?.status === 403) return c.text("Forbidden", 403);
            throw error;
        }
        $request = HonoWorkerAdapter.buildArgument($request);
        $request._runtimeEnv = c.env;
        $request._startedAt = Date.now();
        let waitUntil;
        try {
            const ctx = c.executionCtx;
            if (typeof ctx?.waitUntil === "function") waitUntil = p => ctx.waitUntil(Promise.resolve(p).catch(error => console.warn("waitUntil error:", sanitizeErrorMessage(error))));
        } catch {}
        if (waitUntil) $request._waitUntil = waitUntil;
        let $response;
        ({ $request, $response } = await Request($request));
        switch (typeof $response) {
            case "undefined": {
                // availability 能力列表走 L1+L2 缓存（软 3600s/硬 21600s SWR）：
                // 访问控制中间件已先行执行，命中不回源 Apple；键含语言、国家、
                // 0.5 度粗网格与其余查询参数。坐标异常时键为 null 走原路径（真机两段式无 locale 亦可缓存）。
                const availabilityUrl = new URL($request.url);
                if ($request.method === "GET" && availabilityUrl.hostname === "weatherkit.apple.com" && availabilityUrl.pathname.startsWith("/api/v1/availability/")) {
                    const availabilityParams = $request._wkContext?.parameters ?? parseWeatherKitURL(availabilityUrl);
                    const cacheKey = availabilityCacheKey(availabilityUrl, availabilityParams, resolveCountryForResponse(availabilityUrl, availabilityParams));
                    if (cacheKey) {
                        $response = await getAvailabilityWithCache({
                            key: cacheKey,
                            waitUntil,
                            fetcher: async () => {
                                const [upstream, { Response }] = await Promise.all([fetchUpstreamWithTimeout($request), import("./process/Response.mjs")]);
                                return Response($request, upstream);
                            },
                        });
                        break;
                    }
                }
                let passthrough;
                let upstreamPromise;
                let responseModulePromise;
                let shouldPrewarmAqiGrid = false;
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
                            passthrough = fetchPassthroughWithHeaderTimeout($request.url, upstreamInit);
                        } else if (country === "CN") {
                            // 冷 isolate 并行：Apple 回源、Response 与彩云模块加载同时发起，
                            // 预取设置（同步计算 + 彩云 import）不再串行挡在回源之前；
                            // 错误仍在下方 await 处按原语义抛出，catch 兜底防未处理拒绝。
                            upstreamPromise = fetchUpstreamWithTimeout($request);
                            upstreamPromise.catch(() => {});
                            responseModulePromise = import("./process/Response.mjs");
                            responseModulePromise.catch(() => {});
                            const { Settings } = wkContext?.env ?? setENV("iRingo", "WeatherKit", database, $request?._argument);
                            const credentials = resolveCredentials(Settings, $request?._runtimeEnv);
                            const token = credentials.caiyunToken;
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
                            const needQWeatherAQ =
                                ds.has("airQuality") &&
                                (Settings?.AirQuality?.Current?.Pollutants?.Provider === "QWeather" || Settings?.AirQuality?.Current?.Index?.Provider === "QWeather");
                            // Apple CN v3 响应通常缺失 airQuality，无论 ReplaceWhenCurrentChange 为 true/false 均会触发昨日对比；
                            // 在 +0ms 与 Apple / 彩云并行预热城市网格与昨日空气质量，并通过请求级实例复用同一 Promise，
                            // 彻底消除冷启动等 Apple 返回后再串行拉取 500 KB 城市网格（~380ms）+ 历史空气质量（~45ms）的卡顿。
                            const pollutantsProviderName = Settings?.AirQuality?.Comparison?.Yesterday?.PollutantsProvider;
                            const needLocationsGrid =
                                ds.has("airQuality") &&
                                (comparisonProvider === "QWeather" || (comparisonProvider === "Calculate" && (!pollutantsProviderName || pollutantsProviderName === "QWeather")));
                            const needQWeatherPrefetch = needQWeatherAQ || needLocationsGrid;
                            const needColorfulCloudsPrefetch = needWeather || needRealtime || needMinutely || needYesterdayAQ;
                            if ($request.method === "GET" && ds.has("airQuality") && isWorkersRuntime() && typeof waitUntil === "function" && globalThis.caches?.default) {
                                shouldPrewarmAqiGrid = true;
                            }
                            if (needQWeatherPrefetch || needColorfulCloudsPrefetch) {
                                // QWeather 与 ColorfulClouds 模块并行加载并与 Apple 回源重叠，
                                // 确保 _prefetchedQWeather 在进入 Response 前已就绪，杜绝快回源场景下的重复请求竞态。
                                const [qwMod, ccMod] = await Promise.all([
                                    needQWeatherPrefetch ? import("./class/QWeather.mjs").catch(() => null) : Promise.resolve(null),
                                    needColorfulCloudsPrefetch ? import("./class/ColorfulClouds.mjs") : Promise.resolve(null),
                                ]);
                                if (qwMod?.default) {
                                    const QWeather = qwMod.default;
                                    const qwTasks = [];
                                    const qw = new QWeather(params, credentials.qweatherToken, credentials.qweatherHost, waitUntil);
                                    $request._prefetchedQWeather = qw;
                                    if (needQWeatherAQ) {
                                        qwTasks.push(qw.prefetchAirQualityCurrent(Settings?.AirQuality?.Current?.Index?.ForceCNPrimaryPollutants ?? true));
                                    }
                                    if (needLocationsGrid) {
                                        qwTasks.push(qw.prefetchYesterdayAirQuality().catch(() => {}));
                                    }
                                    if (waitUntil && qwTasks.length > 0) waitUntil(Promise.all(qwTasks).catch(() => {}));
                                }
                                if (ccMod?.default) {
                                    const ColorfulClouds = ccMod.default;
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
                    }
                } catch (error) {
                    console.warn("prefetch setup error:", sanitizeErrorMessage(error));
                }
                if (passthrough) return HonoWorkerAdapter.gzipPassthroughResponse(await passthrough, c.req.header("accept-encoding") || "", c.req.method);
                $response = await (upstreamPromise ?? fetchUpstreamWithTimeout($request));
                const { Response } = await (responseModulePromise ?? import("./process/Response.mjs"));
                $response = await Response($request, $response);
                // 主天气响应就绪后再在 waitUntil 后台静默预热 AQI 全局网格（零阻塞、零 CPU 抢占），
                // 仅 GET 且 200 成功响应触发；不向内层透传 waitUntil，避免嵌套 waitUntil 与重复后台探测。
                const finalResponseStatus = $response?.status ?? $response?.statusCode ?? 200;
                if (shouldPrewarmAqiGrid && finalResponseStatus === 200 && waitUntil) {
                    waitUntil(
                        (aqiTileHandlerPromise ??= import("./function/aqiTileHandler.mjs"))
                            .then(({ prewarmChinaAqiGridInBackground }) => prewarmChinaAqiGridInBackground({ env: c.env }))
                            .catch(() => {}),
                    );
                }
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
        console.error(sanitizeErrorMessage(e));
        // 上游超时/网络错误与内部错误区分：超时 504、网络 502，文案保持脱敏。
        if (e?.name === "AbortError" || e?.name === "TimeoutError") return c.text("Gateway Timeout", 504);
        if (e?.__upstream === true) return c.text("Bad Gateway", 502);
        return c.text("Internal Server Error", 500);
    });

// Worker 入口最外层包裹 logLevel 请求级隔离（storage.run，Workers 不支持 enterWith）。
// request 为 Hono 测试辅助入口，同样包裹保持语义一致；无 scheduled 处理器。
export default {
    fetch: (request, env, ctx) => runWithLogLevelContext(() => app.fetch(request, env, ctx)),
    request: (...args) => runWithLogLevelContext(() => app.request(...args)),
};
