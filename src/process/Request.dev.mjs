import { Console, Storage } from "@nsnanocat/util";
import database from "../function/database.mjs";
import parseWeatherKitURL from "../function/parseWeatherKitURL.mjs";
import setENV from "../function/setENV.mjs";
import { resolveCredentials } from "../function/credentials.mjs";
import { sanitizeErrorMessage } from "../function/sanitizeLog.mjs";
import { resolveCountryForResponse } from "../function/resolveCountry.mjs";

// /api/v1/airQualityScale/ 静态构建响应缓存：key `${language}:${scaleName}`。
const airQualityScaleCache = new Map();
const MAX_SCALE_CACHE_ENTRIES = 32;
// 大小写无关剥离条件请求头，避免混合大小写穿透上游返回 304。
const stripConditionalHeaders = headers => {
    if (!headers) return;
    if (typeof headers.delete === "function") {
        try {
            headers.delete("if-none-match");
            headers.delete("if-modified-since");
        } catch {}
    }
    for (const key of Object.keys(headers)) {
        const lower = key.toLowerCase();
        if (lower === "if-none-match" || lower === "if-modified-since") delete headers[key];
    }
};
/***************** Processing *****************/
export async function Request($request) {
    // 构造回复数据
    let $response;
    // 解构URL
    const url = new URL($request.url);
    Console.info(`url: ${url.toJSON()}`);
    const parameters = parseWeatherKitURL(url);
    // 解析格式
    const FORMAT = ($request.headers?.["Content-Type"] ?? $request.headers?.["content-type"])?.split(";")?.[0];
    Console.info(`FORMAT: ${FORMAT}`);
    /**
     * 设置
     * @type {{Settings: import('./types').Settings}}
     */
    const { Settings, Caches, Configs } = setENV("iRingo", "WeatherKit", database, $request?._argument);
    let resolvedCountrySnapshot;
    // 方法判断
    switch ($request.method) {
        case "POST":
        case "PUT":
        case "PATCH":
        // biome-ignore lint/suspicious/noFallthroughSwitchClause: 写方法处理完 body 后故意落入 GET 分支继续 URL 改写
        case "DELETE":
            // 格式判断
            switch (FORMAT) {
                case undefined: // 视为无body
                    break;
                case "application/x-www-form-urlencoded":
                case "text/plain":
                default:
                    break;
                case "application/x-mpegURL":
                case "application/x-mpegurl":
                case "application/vnd.apple.mpegurl":
                case "audio/mpegurl":
                    //body = M3U8.parse($request.body);
                    //Console.debug(`body: ${JSON.stringify(body)}`);
                    //$request.body = M3U8.stringify(body);
                    break;
                case "text/xml":
                case "text/html":
                case "text/plist":
                case "application/xml":
                case "application/plist":
                case "application/x-plist":
                    //body = XML.parse($request.body);
                    //Console.debug(`body: ${JSON.stringify(body)}`);
                    //$request.body = XML.stringify(body);
                    break;
                case "text/vtt":
                case "application/vtt":
                    //body = VTT.parse($request.body);
                    //Console.debug(`body: ${JSON.stringify(body)}`);
                    //$request.body = VTT.stringify(body);
                    break;
                case "text/json":
                case "application/json":
                    //body = JSON.parse($request.body ?? "{}");
                    //Console.debug(`body: ${JSON.stringify(body)}`);
                    //$request.body = JSON.stringify(body);
                    break;
                case "application/protobuf":
                case "application/x-protobuf":
                case "application/vnd.google.protobuf":
                case "application/grpc":
                case "application/grpc+proto":
                case "application/octet-stream": {
                    //Console.debug(`$request: ${JSON.stringify($request, null, 2)}`);
                    const rawBody = $request.bodyBytes ? new Uint8Array($request.bodyBytes) : ($request.body ?? new Uint8Array());
                    //Console.debug(`isBuffer? ${ArrayBuffer.isView(rawBody)}: ${JSON.stringify(rawBody, null, 2)}`);
                    // 写入二进制数据
                    $request.body = rawBody;
                    break;
                }
            }
        //break; // 不中断，继续处理URL
        case "GET":
        case "HEAD":
        case "OPTIONS":
        default:
            // If-None-Match 仅在需改写响应时剥离（CN 天气、availability 合并、本地生成端点），
            // 港澳台与海外直通保留，恢复苹果上游原生 304 缓存。
            // 主机判断
            switch (url.hostname) {
                case "weatherkit.apple.com":
                    // 路径判断
                    switch (url.pathname) {
                        case "/api/v1/weatherAlerts": {
                            stripConditionalHeaders($request?.headers);
                            $response = await GetWeatherAlerts(url.searchParams.get("ids")?.trim(), parameters, Settings, $request.headers, $request._waitUntil, $request._runtimeEnv);
                            break;
                        }
                        default:
                            switch (true) {
                                case url.pathname.startsWith("/api/v1/availability/"): {
                                    stripConditionalHeaders($request?.headers);
                                    break;
                                }
                                case url.pathname.startsWith("/api/v1/airQualityScale/"): {
                                    const { version, language } = parameters;
                                    const scaleName = parameters.scale?.replace(/\.\d+$/, "");
                                    // 仅本地量表实际命中时才剥离条件头并改写路径；
                                    // 其他透传量表保留 304 缓存与版本号后缀原样回源。
                                    if (version === "v1" && language && (scaleName === "HK.AQHI" || scaleName === "CN.AQHI")) {
                                        const scaleCacheKey = `${language.toLowerCase()}:${scaleName}`;
                                        const cachedScale = airQualityScaleCache.get(scaleCacheKey);
                                        const builtScale = cachedScale ?? new (await import("../class/AirQualityScale.mjs")).default().Build(language, scaleName);
                                        if (builtScale) {
                                            stripConditionalHeaders($request?.headers);
                                            url.pathname = `/api/v1/airQualityScale/${language}/${scaleName}`;
                                            $response = { ...builtScale, headers: { ...builtScale.headers } };
                                            if (cachedScale) {
                                                airQualityScaleCache.delete(scaleCacheKey);
                                                airQualityScaleCache.set(scaleCacheKey, cachedScale);
                                            } else {
                                                airQualityScaleCache.set(scaleCacheKey, builtScale);
                                                while (airQualityScaleCache.size > MAX_SCALE_CACHE_ENTRIES) {
                                                    airQualityScaleCache.delete(airQualityScaleCache.keys().next().value);
                                                }
                                            }
                                        }
                                    }
                                    break;
                                }
                                case url.pathname.startsWith("/api/v2/weather/"):
                                case url.pathname.startsWith("/api/v3/weather/"): {
                                    // 国行设备发出的港澳台请求带 country=CN：发往苹果上游前改写为 HK/MO/TW，
                                    // 由上游直接返回港澳台原厂 AQI（第 40 轮）。
                                    const resolvedCountry = resolveCountryForResponse(url, parameters);
                                    resolvedCountrySnapshot = { value: resolvedCountry, countryParam: url.searchParams.get("country") };
                                    if (resolvedCountry === "CN") {
                                        stripConditionalHeaders($request?.headers);
                                    }
                                    const currentCountry = url.searchParams.get("country")?.toUpperCase();
                                    if (resolvedCountry === "HK" || resolvedCountry === "MO" || resolvedCountry === "TW") {
                                        if (!currentCountry || currentCountry === "CN") {
                                            url.searchParams.set("country", resolvedCountry);
                                        }
                                    } else if (resolvedCountry === undefined && currentCountry === "CN") {
                                        url.searchParams.delete("country");
                                    }
                                    // 海面/境外坐标已剥离错误 country=CN 时，macOS gcc 兜底不得再把 CN 写回。
                                    const strippedInvalidCN = resolvedCountry === undefined && currentCountry === "CN";
                                    // 解决 macOS 天气 app 如果使用国际版 Maps 时，country 丢失不显示未来一小时降水的问题
                                    switch (true) {
                                        case $request.headers?.["User-Agent"]?.startsWith("WeatherKit_Weather_macOS_Version"):
                                        case $request.headers?.["user-agent"]?.startsWith("WeatherKit_Weather_macOS_Version"):
                                            if (url.searchParams.has("country") || strippedInvalidCN) {
                                            } else {
                                                const locationCaches = Storage.getItem("@iRingo.Location.Caches") || globalThis.$persistentStore?.read?.("@iRingo.Location.Caches");
                                                const gccRaw = (typeof locationCaches === "string" ? JSON.parse(locationCaches || "{}") : locationCaches)?.pep?.gcc;
                                                const gcc = typeof gccRaw === "string" ? gccRaw.trim().toUpperCase() : "";
                                                // 海外/海洋坐标不得用 gcc 把 country=CN 写回。
                                                if (gcc && !(gcc === "CN" && resolvedCountry !== "CN")) url.searchParams.set("country", gcc);
                                            }
                                            break;
                                    }
                                    break;
                                }
                            }
                            break;
                    }
                    break;
            }
            break;
        case "CONNECT":
        case "TRACE":
            break;
    }
    $request.url = url.toString();
    Console.debug(`$request.url: ${$request.url}`);
    // 单请求上下文：供 Hono.js 预热与 Response() 复用 env/parameters/country，避免重复解析。
    // country 为 country 改写后的最终值（发往苹果上游前的 URL 上由 resolveCountryForResponse 确定）。
    $request._wkContext = {
        env: { Settings, Caches, Configs },
        parameters,
        // country 参数未被后续改写时复用已判定结果；改写过（港澳台/gcc）则按最终 URL 重判。
        country: resolvedCountrySnapshot && resolvedCountrySnapshot.countryParam === url.searchParams.get("country") ? resolvedCountrySnapshot.value : resolveCountryForResponse(url, parameters),
    };
    return { $request, $response };
}

/**
 * 获取天气预警响应
 * @param {string | undefined} identifier - 预警标识
 * @param {ReturnType<typeof parseWeatherKitURL>} parameters - WeatherKit 请求参数
 * @param {import('../types').Settings} Settings - 设置对象
 * @param {Record<string, string>} headers - 请求头
 * @returns {Promise<object>} 天气预警响应
 */
async function GetWeatherAlerts(identifier, parameters, Settings, headers, waitUntil, runtimeEnv) {
    const credentials = resolveCredentials(Settings, runtimeEnv);
    let body = [];
    try {
        switch (true) {
            case /^[a-z0-9'-]{1,64}-[0-9]{9}$/i.test(identifier): {
                Console.info("☑️ QWeather.FetchWeatherAlertPage", `ids: ${identifier}`);
                const [{ default: QWeather }, { default: WeatherAlerts }] = await Promise.all([import("../class/QWeather.mjs"), import("../class/WeatherAlerts.mjs")]);
                const source = await QWeather.FetchWeatherAlertPage(identifier, parameters.language, headers, waitUntil);
                body = WeatherAlerts.Build(source, {
                    attributionUrl: QWeather.BuildWeatherAlertPageURL(identifier, parameters.language, false),
                    identifier,
                    language: parameters.language,
                    countryCode: identifier.match(/-([0-9]+)$/)?.[1]?.startsWith("101") ? "CN" : "",
                });
                break;
            }
            case /^-?[0-9]+(?:\.[0-9]+)?,-?[0-9]+(?:\.[0-9]+)?$/.test(identifier): {
                // 坐标范围校验（与 parseWeatherKitURL 口径一致）：超界时 parameters 经纬度为
                // undefined，不得带着 undefined,undefined 发往上游，直接返回空预警。
                const latitude = Number(parameters.latitude);
                const longitude = Number(parameters.longitude);
                if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) break;
                switch (Settings?.WeatherAlerts?.Provider) {
                    case "ColorfulClouds": {
                        Console.info("☑️ ColorfulClouds.WeatherAlert", `ids: ${identifier}`);
                        const [{ default: ColorfulClouds }, { default: WeatherAlerts }] = await Promise.all([import("../class/ColorfulClouds.mjs"), import("../class/WeatherAlerts.mjs")]);
                        const colorfulClouds = new ColorfulClouds(parameters, credentials.caiyunToken, waitUntil);
                        const source = await colorfulClouds.WeatherAlert();
                        body = WeatherAlerts.Build(source, {
                            attributionUrl: source?.metadata?.attributionUrl ?? "https://developer.apple.com/weatherkit/data-source-attribution/",
                            identifier: `${parameters.latitude},${parameters.longitude}`,
                            language: parameters.language,
                            countryCode: parameters.country,
                        });
                        break;
                    }
                    case "QWeatherWeb":
                    case "QWeather": {
                        const [{ default: QWeather }, { default: WeatherAlerts }] = await Promise.all([import("../class/QWeather.mjs"), import("../class/WeatherAlerts.mjs")]);
                        const qWeather = new QWeather(parameters, credentials.qweatherToken, credentials.qweatherHost, waitUntil);
                        body = WeatherAlerts.Build(await qWeather.WeatherAlert(), {
                            attributionUrl: "https://www.12379.cn/",
                            identifier: `${parameters.latitude},${parameters.longitude}`,
                            language: parameters.language,
                            countryCode: parameters.country,
                        });
                        break;
                    }
                }
                break;
            }
        }
    } catch (error) {
        Console.error("WeatherAlerts", sanitizeErrorMessage(error));
    }
    Console.info("✅ WeatherAlerts", `alerts: ${body.length}`, "status: 200");
    return {
        status: 200,
        statusCode: 200,
        headers: {
            "Access-Control-Allow-Origin": "*",
            "Cache-Control": "max-age=0",
            "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
    };
}
