import { Console, Storage } from "@nsnanocat/util";
import AirQuality from "../class/AirQuality.mjs";
import ColorfulClouds from "../class/ColorfulClouds.mjs";
import ForecastNextHour from "../class/ForecastNextHour.mjs";
import QWeather from "../class/QWeather.mjs";
import Weather from "../class/Weather.mjs";
import WeatherAlerts from "../class/WeatherAlerts.mjs";
import database from "../function/database.mjs";
import { resolveCountryForResponse } from "../function/resolveCountry.mjs";

export { resolveCountryForResponse };
import mergeWeatherKitAvailability from "../function/mergeWeatherKitAvailability.mjs";
import parseWeatherKitURL from "../function/parseWeatherKitURL.mjs";
import providerNameToLogo from "../function/providerNameToLogo.mjs";
import setENV from "../function/setENV.mjs";
import { resolveCredentials } from "../function/credentials.mjs";
import { formatCoordBucket } from "../function/sanitizeLog.mjs";
import { appendAlertSignature } from "../runtime/authMiddleware.mjs";
import { isWorkersRuntime } from "../function/runtimeGuards.mjs";
/***************** Processing *****************/
// 改写响应体后移除旧正文长度、编码与缓存验证头：苹果 CN 原始响应不含
// 逐分钟产品，其 Cache-Control/ETag 若原样透传，可能阻断客户端在逐分钟
// 倒计时跨段时自动刷新。未改写时不调用，保持原样透传。v2 维持 no-store；
// 国内 v3 正常注入成功给 private, max-age=120（≤苹果原厂 299s），客户端
// 短时切换/刷新可复用缓存、少跨洋拉取；回落/异常仍走短 TTL 60 或 no-store。
const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });
const REWRITE_DROP_HEADERS = new Set(["content-length", "content-encoding", "etag", "last-modified", "content-md5", "digest", "cache-control", "transfer-encoding", "expires", "age", "pragma"]);
const toUint8ArrayView = buf => (buf instanceof Uint8Array ? buf : new Uint8Array(buf));
function tightenCacheHeaders($response, cacheControl = "no-store") {
    $response.headers = $response.headers ?? {};
    for (const key of Object.keys($response.headers)) if (REWRITE_DROP_HEADERS.has(key.toLowerCase())) delete $response.headers[key];
    $response.headers["Cache-Control"] = cacheControl;
}

// 国内 v3 正常完成（200 已由入口保证、非回落）专用：private 防边缘共享串数据。
export function applyDomesticV3CacheHeaders($response) {
    tightenCacheHeaders($response, "private, max-age=120");
}

// availability 合并后能力列表变化极慢：清理旧长度/编码/验证头后给 iOS
// 客户端 1 小时 private 缓存，避免每次打开天气都回源拉能力列表。
export function applyAvailabilityCacheHeaders($response) {
    $response.headers = $response.headers ?? {};
    for (const key of Object.keys($response.headers)) if (REWRITE_DROP_HEADERS.has(key.toLowerCase())) delete $response.headers[key];
    $response.headers["Cache-Control"] = "private, max-age=3600";
}

// 彩云超时/失败/预算到期等回落苹果原厂数据时收短 TTL：HTTP 头压至 60 秒，
// 避免 iOS NSURLCache 与 weatherd 按原厂长 expireTime 长时间不重新拉取；
// 正常彩云注入成功路径走 private, max-age=120，不受回落短 TTL 影响。
// rewritten=true 表示响应体已重写（删旧长度/编码/验证头）；透传原体时只删
// 缓存与验证头，保留 Content-Length/Content-Encoding 与原体一致。
const FALLBACK_PASSTHROUGH_DROP_HEADERS = new Set(["cache-control", "expires", "etag", "last-modified", "age", "pragma"]);
export function applyAppleFallbackShortTtlHeaders($response, rewritten = false) {
    $response.headers = $response.headers ?? {};
    if (rewritten) {
        tightenCacheHeaders($response);
    } else {
        for (const key of Object.keys($response.headers)) if (FALLBACK_PASSTHROUGH_DROP_HEADERS.has(key.toLowerCase())) delete $response.headers[key];
    }
    $response.headers["Cache-Control"] = "private, max-age=60";
    $response.headers["X-WK-Fallback"] = "apple-short-ttl";
}

// 回落数据集 metadata.expireTime 截断：实况/逐分钟上限 now+90 秒，
// 其余上限 now+180 秒；原值更短或缺失/非有限时保持原值。只改已解码对象，
// 不做深拷贝；返回实际截断的数据集名，供调用方决定是否重编码。
const FALLBACK_INJECTABLE_DATA_SETS = new Set(["currentWeather", "forecastNextHour", "forecastHourly", "forecastDaily", "airQuality"]);
export function truncateAppleFallbackExpireTimes(container, dataSetNames, nowSec = Math.floor(Date.now() / 1000)) {
    const truncated = [];
    if (!container || typeof container !== "object" || !Array.isArray(dataSetNames)) return truncated;
    for (const name of dataSetNames) {
        const metadata = container[name]?.metadata;
        if (!metadata || typeof metadata !== "object") continue;
        const cap = nowSec + (name === "currentWeather" || name === "forecastNextHour" ? 90 : 180);
        const current = Number(metadata.expireTime);
        if (Number.isFinite(current) && current > cap) {
            metadata.expireTime = cap;
            truncated.push(name);
        }
    }
    return truncated;
}

// 部分回落盲区：forecastNextHour 回落但苹果原厂 body 无该数据集（CN 冷启动
// 典型形态）时无 metadata 可截断，iOS 会按实况长 expireTime 长时间不重拉
// 逐分钟。联动把本次生效的 currentWeather expireTime 上限压至 now+90 秒：
// patch.currentWeather 存在直接截断它，否则截断 body.currentWeather 并纳入
// patch 触发重编码（无 patch 的 JSON/v2 分支 body 即生效对象）。原值更短
// 不延长；currentWeather/metadata 缺失时静默跳过。返回是否实际截断。
export function truncateCurrentWeatherForMissingNextHourFallback(body, fallbackDataSets, patch = null, nowSec = Math.floor(Date.now() / 1000)) {
    if (!body || typeof body !== "object" || !Array.isArray(fallbackDataSets)) return false;
    if (!fallbackDataSets.includes("forecastNextHour")) return false;
    // 空壳 forecastNextHour（缺有限 expireTime）视为缺失：无有效期可截断，
    // iOS 同样会长时间不重拉逐分钟，须联动截断同包数据集。
    const hasFiniteExpire = dataSet => {
        const expire = dataSet?.metadata?.expireTime;
        return expire !== null && expire !== undefined && expire !== "" && Number.isFinite(Number(expire));
    };
    if (hasFiniteExpire(body.forecastNextHour) || hasFiniteExpire(patch?.forecastNextHour)) return false;
    // 优先实况（90s 档）；请求未含 currentWeather 时退到同包最短周期数据集
    // forecastHourly（90s），再退 forecastDaily/airQuality（180s 档）。
    const candidates = [
        ["currentWeather", 90],
        ["forecastHourly", 90],
        ["forecastDaily", 180],
        ["airQuality", 180],
    ];
    for (const [name, capSeconds] of candidates) {
        const target = patch?.[name] ?? body[name];
        const metadata = target?.metadata;
        if (!metadata || typeof metadata !== "object") continue;
        const cap = nowSec + capSeconds;
        const current = Number(metadata.expireTime);
        if (!Number.isFinite(current)) continue;
        if (current <= cap) return false;
        metadata.expireTime = cap;
        if (patch && target === body[name]) patch[name] = target;
        return true;
    }
    return false;
}

// 回落判定：可注入数据集未被供应商结果替换即回落（超时/报错/暂时不可用/
// 预算到期/解码失败均落此口径）；weatherAlerts 无补充属正常不计，news 等
// 非注入产品不计；苹果原版逐分钟有效而主动保留（upstream present）不计，
// 避免把有效原版产品压成短 TTL 反复回源。
function appleFallbackDataSets(dataSets, isReplaced, enviroments) {
    return dataSets.filter(name =>
        FALLBACK_INJECTABLE_DATA_SETS.has(name) &&
        !isReplaced(name) &&
        !(name === "forecastNextHour" && enviroments?.__nhUpstreamPresent === true));
}

export async function Response($request, $response) {
    // 非 200 响应原样透传，不进入注入/解码/JSON 解析：上游 304（非 CN 保留 If-None-Match 后
    // 的原生缓存命中）为空体，旧路径会在 JSON 分支 JSON.parse("") 或二进制分支写回空
    // Uint8Array 并最终触发 Workers null-body 500。null-body 状态统一清空 body/bodyBytes。
    // Non-200 responses pass through untouched; null-body statuses get an explicit null body.
    const responseStatus = $response?.status ?? $response?.statusCode ?? 200;
    if (responseStatus !== 200) {
        if (responseStatus === 101 || responseStatus === 204 || responseStatus === 205 || responseStatus === 304) {
            $response.body = null;
            delete $response.bodyBytes;
        }
        return $response;
    }
    // 解构URL
    const url = new URL($request.url);
    Console.info(`url: ${url.toJSON()}`);
    // 获取连接参数
    const PATHs = url.pathname.split("/").filter(Boolean);
    Console.info(`PATHs: ${PATHs}`);
    // 解析格式
    const FORMAT = ($response.headers?.["Content-Type"] ?? $response.headers?.["content-type"])?.split(";")?.[0]?.trim().toLowerCase();
    Console.info(`FORMAT: ${FORMAT}`);
    /**
     * 设置
     * @type {{Settings: import('./types').Settings}}
     */
    const _wkContext = $request?._wkContext;
    const { Settings, Caches, Configs } = _wkContext?.env ?? setENV("iRingo", "WeatherKit", database, $request?._argument);
    Console.logLevel = Settings.LogLevel;
    // 创建空数据
    let body = {};
    // 格式判断
    switch (FORMAT) {
        case undefined: // 视为无body
            break;
        case "application/x-www-form-urlencoded":
        case "text/plain":
        default:
            //Console.debug(`body: ${body}`);
            break;
        case "application/x-mpegURL":
        case "application/x-mpegurl":
        case "application/vnd.apple.mpegurl":
        case "audio/mpegurl":
            //body = M3U8.parse($response.body);
            //Console.debug(`body: ${JSON.stringify(body)}`);
            //$response.body = M3U8.stringify(body);
            break;
        case "text/xml":
        case "text/html":
        case "text/plist":
        case "application/xml":
        case "application/plist":
        case "application/x-plist":
            //body = XML.parse($response.body);
            //Console.debug(`body: ${JSON.stringify(body)}`);
            //$response.body = XML.stringify(body);
            break;
        case "text/vtt":
        case "application/vtt":
            //body = VTT.parse($response.body);
            //Console.debug(`body: ${JSON.stringify(body)}`);
            //$response.body = VTT.stringify(body);
            break;
        case "text/json":
        case "application/json": {
            // v3 天气的 JSON 可能因 binary-body-mode 以 bodyBytes 到达；仅 200 且可解析时处理，否则原样透传。
            // v3 weather JSON may arrive as bodyBytes under binary-body-mode; process only 200 and parseable bodies, else pass through.
            const isWeatherKit3JSON = url.hostname === "weatherkit.apple.com" && url.pathname.startsWith("/api/v3/weather/");
            const isAvailabilityJSON = url.hostname === "weatherkit.apple.com" && url.pathname.startsWith("/api/v1/availability/");
            let rawText;
            let skipDefaultWrite = false;
            if (isWeatherKit3JSON) {
                if (responseStatus !== 200) break;
                // JSON 最多 4 MiB；超限、非对象或解析失败均透传原体，CN 请求附短 TTL 头防长缓存。
                const markJsonFallback = () => {
                    try {
                        const parameters = _wkContext?.parameters ?? parseWeatherKitURL(url);
                        const country = _wkContext?.country ?? resolveCountryForResponse(url, parameters);
                        if (country === "CN") applyAppleFallbackShortTtlHeaders($response);
                    } catch {}
                };
                try {
                    rawText = $response.bodyBytes ? UTF8_FATAL_DECODER.decode(toUint8ArrayView($response.bodyBytes)) : $response.body;
                } catch {
                    markJsonFallback();
                    break;
                }
                if ((typeof rawText === "string" ? rawText.length : 0) > 4 * 1024 * 1024) { markJsonFallback(); break; }
                try {
                    body = JSON.parse(rawText);
                } catch {
                    markJsonFallback();
                    break;
                }
                if (!body || typeof body !== "object" || Array.isArray(body)) { markJsonFallback(); break; }
            } else {
                // 非 v3 JSON 仅 availability 需要改写：其余原样透传，不解析、不重序列化，
                // 避免格式变化后残留错误的 Content-Length；availability 的 bodyBytes
                // 先解码，解码/解析失败同样原样透传。
                // Non-v3 JSON is rewritten only for availability; everything else passes
                // through unparsed and unreserialized so Content-Length stays valid.
                skipDefaultWrite = true;
                if (isAvailabilityJSON) {
                    try {
                        rawText = $response.bodyBytes ? UTF8_FATAL_DECODER.decode(toUint8ArrayView($response.bodyBytes)) : $response.body;
                        body = JSON.parse(rawText);
                    } catch {
                        break;
                    }
                }
            }
            switch (url.hostname) {
                case "weatherkit.apple.com":
                    // 路径判断
                    switch (url.pathname) {
                        default:
                            if (url.pathname.startsWith("/api/v3/weather/")) {
                                Console.info("🟪 WeatherKit.api.v3.weather (JSON)");
                                const parameters = _wkContext?.parameters ?? parseWeatherKitURL(url);
                                parameters.country = _wkContext?.country ?? resolveCountryForResponse(url, parameters);
                                const dataSets = parameters.dataSets.filter(dataSet => Settings.DataSets.includes(dataSet) && ["airQuality", "currentWeather", "forecastDaily", "forecastHourly", "forecastNextHour", "weatherAlerts"].includes(dataSet));
                                let changed = false;
                                const replacedDataSets = new Set();
                                let fallbackDataSets = [];
                                if (parameters.country === "CN" && dataSets.length > 0) {
                                    // REST JSON 表示沿用标量形状，供应商按标量产出 / REST JSON uses scalar shapes, so providers produce scalars.
                                    const providerParameters = { ...parameters, version: "v2", weatherKitLanguage: body.weatherAlerts?.metadata?.language };
                                    const credentials = resolveCredentials(Settings, $request?._runtimeEnv);
                                    const enviroments = {
                                        colorfulClouds: prefetchedColorfulCloudsView($request, providerParameters, Settings),
                                        get qWeather() {
                                            return (this._qWeather ??= prefetchedQWeatherView($request, providerParameters, Settings));
                                        },
                                        waqiParameters: parameters,
                                        country: parameters.country,
                                        credentials,
                                        authSecret: typeof $request?._runtimeEnv?.PROXY_AUTH_SECRET === "string" ? $request._runtimeEnv.PROXY_AUTH_SECRET.trim() : "",
                                    };
                                    const replaceWeather = async (name, inject) => {
                                        const original = body[name];
                                        try {
                                            const copy = name === "weatherAlerts" && Array.isArray(original?.alerts) && original.alerts.length > 0 ? cloneWeatherAlerts(original) : original;
                                            const result = await inject(copy);
                                            if (!result || result === original || enviroments.__injectBudget?.expired) return;
                                            if (name === "weatherAlerts" && copy !== original && !weatherAlertsChanged(original, result)) return;
                                            if (result?.metadata && result.metadata.temporarilyUnavailable !== true) {
                                                body[name] = result;
                                                changed = true;
                                                replacedDataSets.add(name);
                                            }
                                        } catch (error) {
                                            Console.warn("WeatherKit.api.v3.weather", `preserved ${name}: ${error?.name ?? "Error"}`);
                                        }
                                    };
                                    await runInjectTasksWithBudget(
                                        dataSets.map(dataSet => ({ dataSet, run: async () => {
                                            switch (dataSet) {
                                                case "airQuality":
                                                    // 物理缺失时按既有补齐语义注入 / Backfill when physically missing, as in the binary path.
                                                    await replaceWeather("airQuality", product => InjectAirQuality(product, Settings, Caches, enviroments));
                                                    break;
                                                case "currentWeather":
                                                    await replaceWeather("currentWeather", product => InjectCurrentWeather(product, Settings, enviroments));
                                                    break;
                                                case "forecastDaily":
                                                    await replaceWeather("forecastDaily", product => InjectForecastDaily(product, Settings, enviroments));
                                                    break;
                                                case "forecastHourly":
                                                    await replaceWeather("forecastHourly", product => InjectForecastHourly(product, Settings, enviroments));
                                                    break;
                                                case "forecastNextHour":
                                                    await replaceWeather("forecastNextHour", product => InjectForecastNextHour(product, Settings, enviroments));
                                                    break;
                                                case "weatherAlerts":
                                                    await replaceWeather("weatherAlerts", product => InjectWeatherAlerts(product, Settings, enviroments));
                                                    break;
                                                default:
                                                    break;
                                            }
                                        } })),
                                        $request, enviroments);
                                    // 分钟雷达确认正在下雨、实况却报无雨云况时，同步实况状况；
                                    // 单拉实况（未请求逐分钟）时用 L1/L2 minutely 快照扶正。
                                    if (!parameters.dataSets.includes("forecastNextHour") && replacedDataSets.has("currentWeather")) {
                                        if (await syncCurrentWithCachedNextHour(body.currentWeather, enviroments.colorfulClouds)) changed = true;
                                    } else if (syncCurrentConditionWithNextHour(body.currentWeather, body.forecastNextHour)) changed = true;
                                    // 最终输出前兜底清理各数据集元数据：删第三方图标链接，第三方归属链接改苹果官方地址
                                    if (sanitizeResponseMetadata(body)) changed = true;
                                    applyWkSourceHeader($response, enviroments);
                                    fallbackDataSets = appleFallbackDataSets(dataSets, name => replacedDataSets.has(name), enviroments);
                                    if (fallbackDataSets.length > 0 && truncateAppleFallbackExpireTimes(body, fallbackDataSets).length > 0) changed = true;
                                    if (truncateCurrentWeatherForMissingNextHourFallback(body, fallbackDataSets)) changed = true;
                                }
                                skipDefaultWrite = true;
                                // 实际改写时序列化回写；回落分支改走短 TTL 头，纯注入成功 max-age=120。
                                if (changed) {
                                    let text;
                                    try {
                                        text = JSON.stringify(body);
                                    } catch {
                                        // 不可序列化时保留原包；回落分支仍附短 TTL 头降级透传。
                                        if (fallbackDataSets.length > 0) applyAppleFallbackShortTtlHeaders($response);
                                        break;
                                    }
                                    if (fallbackDataSets.length > 0) applyAppleFallbackShortTtlHeaders($response, true);
                                    else applyDomesticV3CacheHeaders($response);
                                    delete $response.bodyBytes;
                                    $response.body = text;
                                } else if (fallbackDataSets.length > 0) {
                                    // 全回落且无 expireTime 可截断：原体透传 + 短 TTL 头。
                                    applyAppleFallbackShortTtlHeaders($response);
                                }
                            } else if (url.pathname.startsWith("/api/v1/availability/")) {
                                if (Console.logLevel === "DEBUG" || Console.logLevel === "ALL") Console.debug(`body: ${JSON.stringify(body)}`);
                                body = mergeWeatherKitAvailability(body, Configs?.Availability?.v2);
                                // 合并实际执行后打标（不可枚举，不进 JSON 序列化）：availabilityCache
                                // 仅缓存带标响应，防未合并 forecastNextHour 的大陆数组入缓存。
                                try {
                                    Object.defineProperty($response, "_availabilityMerged", { value: true, enumerable: false, configurable: true });
                                } catch {}
                                // 先序列化成功再清理旧长度/缓存头并回写，失败保留原包。
                                let availabilityText;
                                try {
                                    availabilityText = JSON.stringify(body);
                                } catch {
                                    break;
                                }
                                applyAvailabilityCacheHeaders($response);
                                delete $response.bodyBytes;
                                $response.body = availabilityText;
                            }
                            break;
                    }
                    break;
            }
            if (!skipDefaultWrite) $response.body = JSON.stringify(body);
            break;
        }
        case "application/vnd.apple.flatbuffer":
        case "application/protobuf":
        case "application/x-protobuf":
        case "application/vnd.google.protobuf":
        case "application/grpc":
        case "application/grpc+proto":
        case "application/octet-stream": {
            //Console.debug(`$response: ${JSON.stringify($response, null, 2)}`);
            let rawBody = $response.bodyBytes ? toUint8ArrayView($response.bodyBytes) : $response.body instanceof ArrayBuffer ? toUint8ArrayView($response.body) : ($response.body ?? new Uint8Array());
            let rawBodyModified = false;
            // 空体/非字节体短接：不进入 FlatBuffer 解码，也不写回空 Uint8Array 覆盖原始 body。
            if (!(rawBody instanceof Uint8Array) || rawBody.byteLength === 0) break;
            //Console.debug(`isBuffer? ${ArrayBuffer.isView(rawBody)}: ${JSON.stringify(rawBody)}`);
            switch (FORMAT) {
                case "application/vnd.apple.flatbuffer": {
                    // 解析FlatBuffer
                    const flatbuffers = await import("flatbuffers");
                    const ByteBuffer = new flatbuffers.ByteBuffer(rawBody);
                    // 主机判断
                    switch (url.hostname) {
                        case "weatherkit.apple.com":
                            // 路径判断
                            switch (true) {
                                case url.pathname.startsWith("/api/v2/weather/"): {
                                    Console.info("🟦 WeatherKit.api.v2.weather");
                                    const parameters = _wkContext?.parameters ?? parseWeatherKitURL(url);
                                    parameters.country = _wkContext?.country ?? resolveCountryForResponse(url, parameters);
                                    if (parameters.country !== "CN") break;
                                    const dataSets = parameters.dataSets.filter(dataSet => Settings.DataSets.includes(dataSet));
                                    const rootNames = [...new Set(dataSets.map(dataSet => Configs.DataSets[dataSet] ?? dataSet))];
                                    const { default: WeatherKit2 } = await import("../class/WeatherKit2.mjs");
                                    try {
                                        body = WeatherKit2.decode(ByteBuffer, rootNames);
                                    } catch (error) {
                                        Console.warn("WeatherKit.api.v2.weather", `decode failed, preserved upstream: ${error?.name ?? "Error"}`);
                                        applyAppleFallbackShortTtlHeaders($response);
                                        break;
                                    }
                                    const originalDataSetRefs = Object.fromEntries(dataSets.map(name => [name, body?.[name]]));
                                    const providerParameters = { ...parameters, weatherKitLanguage: body.weatherAlerts?.metadata?.language };
                                    let matchEnum;
                                    if (!isWorkersRuntime() && (Settings?.LogLevel === "DEBUG" || Settings?.LogLevel === "ALL")) {
                                        matchEnum = new (await import("../class/MatchEnum.mjs")).default(body, parameters.version, $request);
                                        await matchEnum.init();
                                    }
                                    const credentials = resolveCredentials(Settings, $request?._runtimeEnv);
                                    const enviroments = {
                                        colorfulClouds: prefetchedColorfulCloudsView($request, providerParameters, Settings),
                                        get qWeather() {
                                            return (this._qWeather ??= prefetchedQWeatherView($request, providerParameters, Settings));
                                        },
                                        waqiParameters: parameters,
                                        country: parameters.country,
                                        credentials,
                                        authSecret: typeof $request?._runtimeEnv?.PROXY_AUTH_SECRET === "string" ? $request._runtimeEnv.PROXY_AUTH_SECRET.trim() : "",
                                    };

                                    await runInjectTasksWithBudget(
                                        dataSets.map(dataSet => ({ dataSet, run: async () => {
                                            switch (dataSet) {
                                                case "airQuality": {
                                                    if (matchEnum) {
                                                        try { matchEnum.airQuality(); } catch {}
                                                    }
                                                    try {
                                                        const airQualityResult = await InjectAirQuality(body.airQuality, Settings, Caches, enviroments);
                                                        if (airQualityResult !== undefined && !enviroments.__injectBudget?.expired) body.airQuality = airQualityResult;
                                                    } catch (error) {
                                                        Console.warn("WeatherKit.api.v2.weather", `preserved airQuality: ${error?.name ?? "Error"}`);
                                                    }
                                                    break;
                                                }
                                                case "currentWeather": {
                                                    if (matchEnum) {
                                                        try {
                                                            matchEnum.weatherCondition();
                                                            matchEnum.pressureTrend();
                                                        } catch {}
                                                    }
                                                    try {
                                                        const currentWeatherResult = await InjectCurrentWeather(body.currentWeather, Settings, enviroments);
                                                        if (!enviroments.__injectBudget?.expired) body.currentWeather = currentWeatherResult;
                                                    } catch (error) {
                                                        Console.warn("WeatherKit.api.v2.weather", `preserved currentWeather: ${error?.name ?? "Error"}`);
                                                    }
                                                    break;
                                                }
                                                case "forecastDaily": {
                                                    try {
                                                        const forecastDailyResult = await InjectForecastDaily(body.forecastDaily, Settings, enviroments);
                                                        if (!enviroments.__injectBudget?.expired) body.forecastDaily = forecastDailyResult;
                                                    } catch (error) {
                                                        Console.warn("WeatherKit.api.v2.weather", `preserved forecastDaily: ${error?.name ?? "Error"}`);
                                                    }
                                                    break;
                                                }
                                                case "forecastHourly": {
                                                    try {
                                                        const forecastHourlyResult = await InjectForecastHourly(body.forecastHourly, Settings, enviroments);
                                                        if (!enviroments.__injectBudget?.expired) body.forecastHourly = forecastHourlyResult;
                                                    } catch (error) {
                                                        Console.warn("WeatherKit.api.v2.weather", `preserved forecastHourly: ${error?.name ?? "Error"}`);
                                                    }
                                                    break;
                                                }
                                                case "forecastNextHour": {
                                                    if (Console.logLevel === "DEBUG" || Console.logLevel === "ALL") Console.debug(`body.forecastNextHour: ${JSON.stringify(body?.forecastNextHour, null, 2)}`);
                                                    if (matchEnum) {
                                                        try {
                                                            matchEnum.conditionType();
                                                            matchEnum.forecastToken();
                                                        } catch {}
                                                    }
                                                    try {
                                                        const forecastNextHourResult = await InjectForecastNextHour(body.forecastNextHour, Settings, enviroments);
                                                        if (!enviroments.__injectBudget?.expired) body.forecastNextHour = forecastNextHourResult;
                                                    } catch (error) {
                                                        Console.warn("WeatherKit.api.v2.weather", `preserved forecastNextHour: ${error?.name ?? "Error"}`);
                                                    }
                                                    break;
                                                }
                                                case "news": {
                                                    if (matchEnum) {
                                                        try { matchEnum.placementType(); } catch {}
                                                    }
                                                    if (Console.logLevel === "DEBUG" || Console.logLevel === "ALL") Console.debug(`body.news: ${JSON.stringify(body?.news, null, 2)}`);
                                                    break;
                                                }
                                                case "weatherAlerts": {
                                                    if (matchEnum) {
                                                        try {
                                                            matchEnum.severity();
                                                            matchEnum.significanceType();
                                                            matchEnum.urgency();
                                                            matchEnum.certainty();
                                                            matchEnum.importanceType();
                                                            matchEnum.responseType();
                                                        } catch {}
                                                    }
                                                    try {
                                                        const alertsCopy = Array.isArray(body.weatherAlerts?.alerts) && body.weatherAlerts.alerts.length > 0 ? cloneWeatherAlerts(body.weatherAlerts) : body.weatherAlerts;
                                                        const weatherAlertsResult = await InjectWeatherAlerts(alertsCopy, Settings, enviroments);
                                                        if (!enviroments.__injectBudget?.expired) body.weatherAlerts = weatherAlertsResult;
                                                    } catch (error) {
                                                        Console.warn("WeatherKit.api.v2.weather", `preserved weatherAlerts: ${error?.name ?? "Error"}`);
                                                    }
                                                    if (Console.logLevel === "DEBUG" || Console.logLevel === "ALL") Console.debug(`body.weatherAlerts: ${JSON.stringify(body?.weatherAlerts, null, 2)}`);
                                                    break;
                                                }
                                                case "locationInfo": {
                                                    if (Console.logLevel === "DEBUG" || Console.logLevel === "ALL") Console.debug(`body.locationInfo: ${JSON.stringify(body?.locationInfo, null, 2)}`);
                                                    break;
                                                }
                                                default:
                                                    break;
                                            }
                                        } })),
                                        $request, enviroments);
                                    if (!parameters.dataSets.includes("forecastNextHour") && body.currentWeather !== originalDataSetRefs.currentWeather) {
                                        await syncCurrentWithCachedNextHour(body.currentWeather, enviroments.colorfulClouds);
                                    } else {
                                        syncCurrentConditionWithNextHour(body.currentWeather, body.forecastNextHour);
                                    }
                                    sanitizeResponseMetadata(body);
                                    applyWkSourceHeader($response, enviroments);
                                    const fallbackDataSets = appleFallbackDataSets(dataSets, name => body?.[name] !== originalDataSetRefs[name], enviroments);
                                    if (fallbackDataSets.length > 0) truncateAppleFallbackExpireTimes(body, fallbackDataSets);
                                    truncateCurrentWeatherForMissingNextHourFallback(body, fallbackDataSets);
                                    try {
                                        rawBody = WeatherKit2.encode(ByteBuffer, body);
                                    } catch (error) {
                                        Console.warn("WeatherKit.api.v2.weather", `encode failed, preserved upstream: ${error?.name ?? "Error"}`);
                                        applyAppleFallbackShortTtlHeaders($response);
                                        break;
                                    }
                                    rawBodyModified = true;
                                    if (fallbackDataSets.length > 0) applyAppleFallbackShortTtlHeaders($response, true);
                                    else tightenCacheHeaders($response);
                                    break;
                                }
                                case url.pathname.startsWith("/api/v3/weather/"): {
                                    Console.info("🟪 WeatherKit.api.v3.weather");
                                    const parameters = _wkContext?.parameters ?? parseWeatherKitURL(url);
                                    parameters.country = _wkContext?.country ?? resolveCountryForResponse(url, parameters);
                                    // 解码选中的可注入产品（注入用）与仅做归属清理的非注入产品（兜底清理用）；
                                    // 其余根产品保持原始 arena；解码失败的产品保留原始 arena，不参与注入与重写。
                                    const dataSets = parameters.dataSets.filter(dataSet => Settings.DataSets.includes(dataSet) && ["airQuality", "currentWeather", "forecastDaily", "forecastHourly", "forecastNextHour", "weatherAlerts"].includes(dataSet));
                                    if (parameters.country !== "CN") break;
                                    // URL 参数实际取值为 weatherChange/trendComparison（Configs.DataSets 映射为根名
                                    // weatherChanges/historicalComparisons），与根名一并纳入归属清理，避免逃逸 sanitize。
                                    const sweepDataSets = parameters.dataSets.filter(dataSet =>
                                        ["dataNotice", "forecastPeriodic", "historicalComparisons", "weatherChanges", "weatherChange", "trendComparison"].includes(dataSet),
                                    );
                                    if (dataSets.length === 0 && sweepDataSets.length === 0) break;
                                    const rootNames = [...new Set([...dataSets, ...sweepDataSets].map(dataSet => Configs.DataSets[dataSet] ?? dataSet))];
                                    const { default: WeatherKit3 } = await import("../class/WeatherKit3.mjs");
                                    let decoded;
                                    try {
                                        decoded = WeatherKit3.decodeWithReport(ByteBuffer, rootNames);
                                    } catch (error) {
                                        Console.warn("WeatherKit.api.v3.weather", `decode failed, preserved upstream: ${error?.name ?? "Error"}`);
                                        applyAppleFallbackShortTtlHeaders($response);
                                        break;
                                    }
                                    const { json, failures } = decoded;
                                    body = json;
                                    // 读取或解码失败的产品保留原始 arena，不参与注入与重写。
                                    // Products that fail to read or decode keep their original arenas and are neither injected nor rewritten.
                                    const failed = new Set(failures.map(failure => failure.name));
                                    const providerParameters = { ...parameters, weatherKitLanguage: body.weatherAlerts?.metadata?.language };
                                    let matchEnum;
                                    if (!isWorkersRuntime() && (Settings?.LogLevel === "DEBUG" || Settings?.LogLevel === "ALL")) {
                                        matchEnum = new (await import("../class/MatchEnum.mjs")).default(body, parameters.version, $request);
                                        await matchEnum.init();
                                    }
                                    const credentials = resolveCredentials(Settings, $request?._runtimeEnv);
                                    const enviroments = {
                                        colorfulClouds: prefetchedColorfulCloudsView($request, providerParameters, Settings),
                                        get qWeather() {
                                            return (this._qWeather ??= prefetchedQWeatherView($request, providerParameters, Settings));
                                        },
                                        waqiParameters: parameters,
                                        country: parameters.country,
                                        credentials,
                                        authSecret: typeof $request?._runtimeEnv?.PROXY_AUTH_SECRET === "string" ? $request._runtimeEnv.PROXY_AUTH_SECRET.trim() : "",
                                    };
                                    const patch = {};
                                    const replaceWeather = async (name, inject) => {
                                        const original = body[name];
                                        try {
                                            // 非 weatherAlerts 注入成功必返回新对象、未注入原样返回 original 引用，
                                            // 凭引用判异即可确认注入，不依赖 metadata 字段比对；
                                            // weatherAlerts 经克隆后引用必异，保留 metadata + 深比较判定。
                                            const isAlerts = name === "weatherAlerts";
                                            const copy = isAlerts && Array.isArray(original?.alerts) && original.alerts.length > 0 ? cloneWeatherAlerts(original) : original;
                                            const result = await inject(copy, Settings, enviroments);
                                            if (!result || result === original || enviroments.__injectBudget?.expired) return;
                                            if (result?.metadata && result.metadata.temporarilyUnavailable !== true) {
                                                if (!isAlerts) {
                                                    patch[name] = result;
                                                    return;
                                                }
                                                if (!original || weatherAlertsChanged(original, result)) patch[name] = result;
                                            }
                                        } catch (error) {
                                            Console.warn("WeatherKit.api.v3.weather", `preserved ${name}: ${error?.name ?? "Error"}`);
                                        }
                                    };

                                    await runInjectTasksWithBudget(
                                        dataSets.map(dataSet => ({ dataSet, run: async () => {
                                            if (failed.has(dataSet)) {
                                                Console.warn(`WeatherKit.api.v3.weather`, `skip failed dataSet: ${dataSet}`);
                                                return;
                                            }
                                            switch (dataSet) {
                                                case "currentWeather": {
                                                    await replaceWeather("currentWeather", InjectCurrentWeather);
                                                    break;
                                                }
                                                case "forecastDaily": {
                                                    await replaceWeather("forecastDaily", InjectForecastDaily);
                                                    break;
                                                }
                                                case "forecastHourly": {
                                                    await replaceWeather("forecastHourly", InjectForecastHourly);
                                                    break;
                                                }
                                                case "airQuality": {
                                                    if (matchEnum) {
                                                        try { matchEnum.airQuality(); } catch {}
                                                    }
                                                    try {
                                                        const airQualityResult = await InjectAirQuality(body.airQuality, Settings, Caches, enviroments);
                                                        if (!enviroments.__injectBudget?.expired) {
                                                            if (airQualityResult !== undefined && airQualityResult !== body.airQuality && airQualityResult?.metadata?.temporarilyUnavailable !== true) patch.airQuality = airQualityResult;
                                                            else delete patch.airQuality;
                                                        }
                                                    } catch (error) {
                                                        Console.warn("WeatherKit.api.v3.weather", `preserved airQuality: ${error?.name ?? "Error"}`);
                                                    }
                                                    break;
                                                }
                                                case "forecastNextHour": {
                                                    if (Console.logLevel === "DEBUG" || Console.logLevel === "ALL") Console.debug(`body.forecastNextHour: ${JSON.stringify(body?.forecastNextHour, null, 2)}`);
                                                    if (matchEnum) {
                                                        try {
                                                            matchEnum.conditionType();
                                                            matchEnum.forecastToken();
                                                        } catch {}
                                                    }
                                                    await replaceWeather("forecastNextHour", InjectForecastNextHour);
                                                    break;
                                                }
                                                case "weatherAlerts": {
                                                    if (matchEnum) {
                                                        try {
                                                            matchEnum.severity();
                                                            matchEnum.significanceType();
                                                            matchEnum.urgency();
                                                            matchEnum.certainty();
                                                            matchEnum.importanceType();
                                                            matchEnum.responseType();
                                                        } catch {}
                                                    }
                                                    await replaceWeather("weatherAlerts", InjectWeatherAlerts);
                                                    break;
                                                }
                                                default:
                                                    break;
                                            }
                                        } })),
                                        $request, enviroments);
                                    // 回落口径在 sync/sanitize 补 patch 前定格：patch 缺失即未注入。
                                    const fallbackDataSets = appleFallbackDataSets(dataSets, name => name in patch, enviroments);
                                    const effectiveCurrentWeather = patch.currentWeather ?? body.currentWeather;
                                    const effectiveNextHour = patch.forecastNextHour ?? body.forecastNextHour;
                                    const cwBeforeCond = Array.isArray(effectiveCurrentWeather?.conditionCode)
                                        ? effectiveCurrentWeather.conditionCode[0]
                                        : effectiveCurrentWeather?.conditionCode;
                                    const nhExpireBeforeSync = effectiveNextHour?.metadata?.expireTime;
                                    let synced;
                                    if (!parameters.dataSets.includes("forecastNextHour") && patch.currentWeather) {
                                        synced = await syncCurrentWithCachedNextHour(effectiveCurrentWeather, enviroments.colorfulClouds);
                                    } else {
                                        synced = syncCurrentConditionWithNextHour(effectiveCurrentWeather, effectiveNextHour);
                                    }
                                    if (synced) patch.currentWeather = effectiveCurrentWeather;
                                    // 双向对齐改了逐分钟 expireTime 且其尚未入 patch 时一并写回重编码。
                                    if (effectiveNextHour && !("forecastNextHour" in patch) && effectiveNextHour.metadata?.expireTime !== nhExpireBeforeSync) {
                                        patch.forecastNextHour = effectiveNextHour;
                                    }
                                    logCurrentSyncDiag({
                                        dataSets,
                                        country: parameters.country,
                                        parameters,
                                        enviroments,
                                        cwBeforeCond,
                                        effectiveCurrentWeather,
                                        effectiveNextHour,
                                        synced,
                                    });
                                    sanitizeResponseMetadata(body, patch);
                                    applyWkSourceHeader($response, enviroments);
                                    if (fallbackDataSets.length > 0) {
                                        // 截断回落数据集 expireTime 并纳入 patch 重编码；解码失败
                                        // 的数据集 body 无对象可截断，只靠短 TTL 头降级。
                                        for (const name of truncateAppleFallbackExpireTimes(body, fallbackDataSets)) {
                                            if (!(name in patch)) patch[name] = body[name];
                                        }
                                        truncateCurrentWeatherForMissingNextHourFallback(body, fallbackDataSets, patch);
                                    }
                                    adaptWK3ConditionCode(patch);
                                    adaptWK3PrecipitationAmount(patch);
                                    if (Object.keys(patch).length > 0) {
                                        try {
                                            rawBody = WeatherKit3.encode(ByteBuffer, patch);
                                        } catch (error) {
                                            Console.warn("WeatherKit.api.v3.weather", `encode failed, preserved upstream: ${error?.name ?? "Error"}`);
                                            applyAppleFallbackShortTtlHeaders($response);
                                            break;
                                        }
                                        rawBodyModified = true;
                                        if (fallbackDataSets.length > 0) applyAppleFallbackShortTtlHeaders($response, true);
                                        else applyDomesticV3CacheHeaders($response);
                                    } else if (fallbackDataSets.length > 0) {
                                        applyAppleFallbackShortTtlHeaders($response);
                                    }
                                    // slot#15 重点卡片：CN 且原厂 items 为空时，用已注入的彩云逐小时
                                    // 聚合降水过程摘要注入；原厂非空透传，异常回退原字节不影响主响应。
                                    if (patch.forecastHourly?.hours?.length && rawBodyModified) {
                                        try {
                                            const { aggregateHighlights, injectHighlights } = await import("../class/Highlights.mjs");
                                            const items = aggregateHighlights(patch.forecastHourly.hours, {
                                                timeZone: url.searchParams.get("timezone") || "Asia/Shanghai",
                                            });
                                            if (items.length > 0) {
                                                const bytes = rawBody instanceof Uint8Array ? rawBody : new Uint8Array(rawBody);
                                                const injected = injectHighlights(bytes, items);
                                                if (injected !== bytes) rawBody = injected;
                                            }
                                        } catch (error) {
                                            Console.warn("WeatherKit.api.v3.weather", `highlights skipped: ${error?.name ?? "Error"}`);
                                        }
                                    }
                                    break;
                                }
                            }
                            break;
                    }
                    break;
                }
                case "application/protobuf":
                case "application/x-protobuf":
                case "application/vnd.google.protobuf":
                    break;
                case "application/grpc":
                case "application/grpc+proto":
                    break;
                case "application/octet-stream":
                    break;
            }
            // 写入二进制数据：仅实际改写（重编码）或原 body 缺失时写回，
            // 未改写时保留原始 body 引用与形态（bodyBytes 仍在，writeResponse 会兜底取用）。
            if (rawBodyModified || $response.body == null) {
                $response.body = rawBody;
                if (rawBodyModified) delete $response.bodyBytes;
            }
            break;
        }
    }
    return $response;
}

/**
 * 注入当前天气数据
 * @param {any} currentWeather - 当前天气数据对象
 * @param {import('./types').Settings} Settings - 设置对象
 * @param {any} enviroments - 环境变量
 * @returns {Promise<any>} 注入后的当前天气数据
 */
// 预热实例复用：版本不一致时取共享缓存的输出版本视图，不重复回源；
// 无预热实例时按凭据解析新建。weatherKitLanguage 与当前分支同步。
function prefetchedColorfulCloudsView($request, providerParameters, Settings) {
    const prefetched = $request?._prefetchedColorfulClouds;
    if (prefetched) {
        const view = prefetched.version === providerParameters.version ? prefetched : prefetched.withOutputVersion(providerParameters.version);
        if (providerParameters.weatherKitLanguage) view.weatherKitLanguage = providerParameters.weatherKitLanguage;
        return view;
    }
    const credentials = resolveCredentials(Settings, $request?._runtimeEnv);
    return new ColorfulClouds(providerParameters, credentials.caiyunToken, $request?._waitUntil);
}

function prefetchedQWeatherView($request, providerParameters, Settings) {
    const prefetched = $request?._prefetchedQWeather;
    if (prefetched) {
        if (providerParameters.weatherKitLanguage) prefetched.weatherKitLanguage = providerParameters.weatherKitLanguage;
        return prefetched;
    }
    const credentials = resolveCredentials(Settings, $request?._runtimeEnv);
    return new QWeather(providerParameters, credentials.qweatherToken, credentials.qweatherHost, $request?._waitUntil);
}

// weatherAlerts 两层浅拷贝替代 structuredClone：注入只改写顶层字段、
// metadata 与 alerts[i] 标量字段，嵌套 messages/responses 数组不原地修改。
function cloneWeatherAlerts(original) {
    if (!original || typeof original !== "object") return original;
    return {
        ...original,
        metadata: original.metadata && typeof original.metadata === "object" ? { ...original.metadata } : original.metadata,
        alerts: Array.isArray(original.alerts) ? original.alerts.map(alert => (alert && typeof alert === "object" ? { ...alert } : alert)) : original.alerts,
    };
}

// 预警集合是否实际变化：顶层/metadata/逐条 alert 浅比较（注入只改标量字段与
// metadata/detailsUrl/responses 引用），替代双次 JSON.stringify 深比较。
function weatherAlertsChanged(original, result) {
    if (original === result) return false;
    if (!original || !result || typeof original !== "object" || typeof result !== "object") return true;
    const shallowChanged = (a, b) => {
        if (a === b) return false;
        if (!a || !b || typeof a !== "object" || typeof b !== "object") return true;
        for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) if (a[key] !== b[key]) return true;
        return false;
    };
    if (shallowChanged(original.metadata, result.metadata)) return true;
    const originalAlerts = Array.isArray(original.alerts) ? original.alerts : [];
    const resultAlerts = Array.isArray(result.alerts) ? result.alerts : [];
    if (originalAlerts.length !== resultAlerts.length) return true;
    for (let i = 0; i < originalAlerts.length; i++) if (shallowChanged(originalAlerts[i], resultAlerts[i])) return true;
    for (const key of new Set([...Object.keys(original), ...Object.keys(result)])) {
        if (key === "metadata" || key === "alerts") continue;
        if (original[key] !== result[key]) return true;
    }
    return false;
}

function mergeDefinedFields(target, source) {
    const merged = { ...(target ?? {}) };
    if (!source || typeof source !== "object") return merged;
    for (const [key, value] of Object.entries(source)) {
        if (value !== undefined && value !== null && !(typeof value === "number" && !Number.isFinite(value))) merged[key] = value;
    }
    return merged;
}

function markWkSource(enviroments, key, replaced, provider, force = false) {
    if (!enviroments || typeof enviroments !== "object") return;
    // 预算到期后迟到注入不得改写来源标记；预算收尾自身的标记用 force。
    if (!force && enviroments.__injectBudget?.expired) return;
    enviroments.__wkSource ??= {};
    enviroments.__wkSource[key] = replaced ? provider || "ColorfulClouds" : "Apple";
}
function applyWkSourceHeader($response, enviroments) {
    const source = enviroments?.__wkSource;
    if (!source || !$response?.headers) return;
    $response.headers["X-WK-Source"] = ["cw", "nh", "h", "d"].filter(key => source[key]).map(key => `${key}=${source[key]}`).join(";");
}
// 端到端注入预算：截止后未落定的数据集放弃等待并保留原厂数据，避免整包被慢上游拖过客户端容忍线。
const TOTAL_INJECT_DEADLINE_MS = 5200;
const MIN_INJECT_WINDOW_MS = 1500;
const INJECT_SOURCE_KEYS = { currentWeather: "cw", forecastNextHour: "nh", forecastHourly: "h", forecastDaily: "d" };
async function runInjectTasksWithBudget(tasks, $request, enviroments) {
    // 过期令牌：截止后置 expired，各注入回调提交 body/patch/Storage 前检查，
    // 迟到结果不得脏写已返回的响应对象。
    const budget = { expired: false };
    if (enviroments && typeof enviroments === "object") enviroments.__injectBudget = budget;
    if (!Array.isArray(tasks) || tasks.length === 0) return;
    const rawStartedAt = $request?._startedAt;
    const startedAt = typeof rawStartedAt === "number" && Number.isFinite(rawStartedAt) && rawStartedAt > 0 ? rawStartedAt : undefined;
    const elapsed = startedAt === undefined ? 0 : Math.max(0, Date.now() - startedAt);
    const remainingMs = Math.min(TOTAL_INJECT_DEADLINE_MS, Math.max(MIN_INJECT_WINDOW_MS, TOTAL_INJECT_DEADLINE_MS - elapsed));
    const done = new Set();
    const all = Promise.all(tasks.map(task => Promise.resolve().then(task.run).then(() => done.add(task.dataSet), () => done.add(task.dataSet))));
    let timer;
    let finished;
    try {
        const deadline = new Promise(resolve => {
            timer = setTimeout(() => {
                budget.expired = true;
                resolve(false);
            }, remainingMs);
        });
        finished = await Promise.race([all.then(() => true), deadline]);
    } finally {
        clearTimeout(timer);
    }
    if (!finished) {
        for (const task of tasks) {
            if (done.has(task.dataSet)) continue;
            Console.warn("WeatherKit.budget", `budget exceeded (${remainingMs}ms), preserved ${task.dataSet}`);
            const key = INJECT_SOURCE_KEYS[task.dataSet];
            if (key) markWkSource(enviroments, key, false, undefined, true);
        }
    }
}
async function InjectCurrentWeather(currentWeather, Settings, enviroments) {
    Console.info("☑️ InjectCurrentWeather");
    if (!Settings?.Weather?.Replace?.includes(enviroments.country)) {
        Console.warn("InjectCurrentWeather", `Unreplaced country: ${enviroments.country}`);
        Console.info("✅ InjectCurrentWeather");
        return currentWeather;
    }
    let newCurrentWeather;
    switch (Settings?.Weather?.Provider) {
        case "WeatherKit":
        default:
            break;
        case "QWeather": {
            newCurrentWeather = await enviroments.qWeather.WeatherNow();
            break;
        }
        case "ColorfulClouds": {
            newCurrentWeather = await enviroments.colorfulClouds.CurrentWeather();
            break;
        }
    }
    if (!(newCurrentWeather?.metadata && newCurrentWeather.metadata.temporarilyUnavailable !== true)) {
        Console.warn("InjectCurrentWeather", `fallback to Apple upstream: provider=${Settings?.Weather?.Provider ?? "none"} country=${enviroments.country} unavailable=${newCurrentWeather?.metadata?.temporarilyUnavailable === true}`);
        markWkSource(enviroments, "cw", false);
    }
    if (newCurrentWeather?.metadata && newCurrentWeather.metadata.temporarilyUnavailable !== true) {
        markWkSource(enviroments, "cw", true, Settings?.Weather?.Provider);
        const mergedMetadata = mergeDefinedFields(currentWeather?.metadata, newCurrentWeather.metadata);
        currentWeather = mergeDefinedFields(currentWeather, newCurrentWeather);
        currentWeather.metadata = mergedMetadata;
        currentWeather.metadata.providerLogo ||= providerNameToLogo(currentWeather.metadata.providerName);
        //Console.debug(`currentWeather: ${JSON.stringify(currentWeather, null, 2)}`);
    }
    Console.info("✅ InjectCurrentWeather");
    return currentWeather;
}

/**
 * WK3 二进制分支专用形状适配：把注入的标量字符串 conditionCode 包回单元素数组。
 * WK3 协议里 conditionCode 是单元素字符串数组；彩云/和风注入写入标量字符串，
 * 会导致 WeatherKit3.encode.compile 报 Invalid WK3 vector。已是数组则保持不变（幂等）。
 * 仅在 v3 二进制分支调用；v2 与 v3 JSON 分支不受影响。
 */
export function adaptWK3ConditionCode(patch) {
    if (!patch || typeof patch !== "object") return;
    const adapt = value => {
        if (typeof value?.conditionCode === "string") value.conditionCode = [value.conditionCode];
    };
    adapt(patch.currentWeather);
    if (Array.isArray(patch.forecastDaily?.days)) {
        for (const day of patch.forecastDaily.days) {
            adapt(day);
            adapt(day?.daytimeForecast);
            adapt(day?.overnightForecast);
            adapt(day?.restOfDayForecast);
        }
    }
    if (Array.isArray(patch.forecastHourly?.hours)) {
        for (const hour of patch.forecastHourly.hours) adapt(hour);
    }
}

/**
 * WK3 二进制分支专用形状适配：把注入的标量数字 precipitationAmount 回填为
 * WK3 降水量对象 { expected, minimum, maximum }（对象键结构见
 * tests/weatherKit3WeatherReplacement.test.mjs:65,81；三键取同一彩云数值，
 * 与该测试的 mock 形态一致）。已是对象则保持不变。
 * 仅在 v3 二进制分支调用；v2 与 v3 JSON 分支不受影响（JSON 里降水量本就是数字）。
 */
export function adaptWK3PrecipitationAmount(patch) {
    if (!patch || typeof patch !== "object") return;
    const hours = patch.forecastHourly?.hours;
    if (!Array.isArray(hours)) return;
    for (const hour of hours) {
        if (!hour || typeof hour !== "object") continue;
        const amount = hour.precipitationAmount;
        if (typeof amount === "number" && Number.isFinite(amount)) {
            hour.precipitationAmount = { expected: amount, minimum: amount, maximum: amount };
        } else if (amount !== undefined && !(amount && typeof amount === "object")) {
            // 非有限/非数字标量删除，避免 NaN 写入 FlatBuffer 或击穿编码。
            delete hour.precipitationAmount;
        }
    }
}

/**
 * 当逐分钟雷达确认当前正在有效降水时，将实况天况与雨强对齐当前生效分钟，
 * 避免 Slot 1 与 Slot 5 跨槽位失步。按 readTime 定位当前分钟/当前摘要段，
 * 消除 minutely 缓存 60–179 秒错读过期 minutes[0] 漏同步。
 * 单向同步：不因逐分钟无降水而回退已有降水实况（第 13 轮撤回结论，永不降回无雨）；
 * 降水态内部允许双向档位/相态/雨强对齐；保护集强天气（强对流/暴雪/冰雹/冻雨等）
 * 天况不降级，雨强仅向上对齐与缺失补齐，禁止被回波空洞向下压低（第 83 轮策略 B）；
 * HEAVY_SNOW 不入保护集，继续双向对齐。不对 START（几分钟后才下）预同步。
 * @param {any} currentWeather - 当前天气数据对象
 * @param {any} forecastNextHour - 未来一小时降水数据对象
 * @returns {boolean} 是否改写了 conditionCode / precipitationIntensity / perceivedPrecipitationIntensity 任一字段
 */
export function syncCurrentConditionWithNextHour(currentWeather, forecastNextHour) {
    if (!currentWeather || !forecastNextHour) return false;
    // 原厂护栏：currentWeather 非第三方注入（providerName 非彩云/和风）时
    // 不改写原厂天况与雨强，避免误伤原厂混合相态特例。
    const providerName = String(currentWeather?.metadata?.providerName ?? "").trim();
    if (!providerName || !/彩云|和风|ColorfulClouds|QWeather/i.test(providerName)) return false;
    const isConditionArray = Array.isArray(currentWeather.conditionCode);
    const currentCondition = isConditionArray ? currentWeather.conditionCode[0] : currentWeather.conditionCode;

    const minutes = Array.isArray(forecastNextHour.minutes) ? forecastNextHour.minutes : [];
    const summaries = Array.isArray(forecastNextHour.summary) ? forecastNextHour.summary : [];

    const firstValidTs = (...values) => {
        for (const value of values) {
            const n = Number(value);
            if (value !== null && value !== undefined && value !== "" && Number.isFinite(n) && n > 0) return n;
        }
        return undefined;
    };
    const readTime = firstValidTs(currentWeather?.metadata?.readTime, forecastNextHour?.metadata?.readTime) ?? Math.floor(Date.now() / 1000);
    // 逐分钟预报已整体过期时不钳位末段翻雨，也不收紧有效期。
    const forecastEnd = Number(forecastNextHour?.forecastEnd);
    // 全局过期守卫同时看真实 now：readTime < forecastEnd <= now 时预报已整体
    // 过期，不得再对齐写出 Math.min(aligned, forecastEnd) 的已过期 expireTime。
    if (Number.isFinite(forecastEnd) && forecastEnd > 0 && (readTime >= forecastEnd || Math.floor(Date.now() / 1000) >= forecastEnd)) return false;

    // 短临含未过期有效降水段时收紧实况有效期至 readTime+120（工程设计值），
    // 缓解客户端实况滞后；原厂实况已由上方护栏排除，无降水维持原 expireTime。
    let expireChanged = false;
    const cwReadTime = Number(currentWeather?.metadata?.readTime);
    const expireBase = Number.isFinite(cwReadTime) && cwReadTime > 0 ? cwReadTime : readTime;
    const hasUnexpiredRain = summaries.some(item => {
        if (item?.clear !== false) return false;
        const end = Number(item?.endTime);
        return !(Number.isFinite(end) && end > 0 && end <= readTime);
    });
    if (hasUnexpiredRain && currentWeather.metadata) {
        let tightened = expireBase + 120;
        // START/START_STOP 临界窗口：当前段无雨不提前翻雨，但起雨点在
        // 120 秒内时 iOS 逐分钟会按时间自动推进到降水段，实况若仍缓存至
        // expireBase+120 会与卡片撕裂。收紧至起雨点（下限 now+30s 防风暴），
        // 到点客户端重拉实况扶正；下方双向对齐同步逐分钟 expireTime。
        const nextRain = summaries.find(item => {
            if (item?.clear !== false) return false;
            const start = Number(item?.startTime);
            const end = Number(item?.endTime);
            if (!(Number.isFinite(start) && start > readTime)) return false;
            return !(Number.isFinite(end) && end > 0 && end <= readTime);
        });
        if (nextRain && Number(nextRain.startTime) < tightened) {
            tightened = Math.max(Math.floor(Date.now() / 1000) + 30, Number(nextRain.startTime));
        }
        const curExpire = Number(currentWeather.metadata.expireTime);
        if (!(Number.isFinite(curExpire) && curExpire > 0) || curExpire > tightened) {
            currentWeather.metadata.expireTime = tightened;
            expireChanged = true;
        }
    }

    // 双向对齐 expireTime：同包第三方注入的实况与逐分钟因缓存 ageSec 不同
    // 错峰数十秒过期时，挂后台切回会先单独重拉实况且无逐分钟扶正。双方
    // expireTime 均有限有效时对齐为较小者（受 forecastEnd 封顶、下限
    // now+30s 防客户端风暴；forecastEnd 早于下限时以 forecastEnd 为准）。
    // 逐分钟非第三方注入（原厂透传）时不对齐，避免误改原厂有效期。
    const nhProviderName = String(forecastNextHour?.metadata?.providerName ?? "").trim();
    if (nhProviderName && /彩云|和风|ColorfulClouds|QWeather/i.test(nhProviderName) && currentWeather.metadata && forecastNextHour.metadata) {
        const cwExpire = Number(currentWeather.metadata.expireTime);
        const nhExpire = Number(forecastNextHour.metadata.expireTime);
        if (Number.isFinite(cwExpire) && cwExpire > 0 && Number.isFinite(nhExpire) && nhExpire > 0 && cwExpire !== nhExpire) {
            let aligned = Math.min(cwExpire, nhExpire);
            aligned = Math.max(aligned, Math.floor(Date.now() / 1000) + 30);
            if (Number.isFinite(forecastEnd) && forecastEnd > 0) aligned = Math.min(aligned, forecastEnd);
            if (currentWeather.metadata.expireTime !== aligned) {
                currentWeather.metadata.expireTime = aligned;
                expireChanged = true;
            }
            if (forecastNextHour.metadata.expireTime !== aligned) {
                forecastNextHour.metadata.expireTime = aligned;
                expireChanged = true;
            }
        }
    }

    // 按当前 readTime 定位客户端正在展示的「现在」分钟与摘要段，而非死板读可能已过期 1–2 分钟的 minutes[0]
    const forecastStart = firstValidTs(forecastNextHour?.forecastStart, minutes[0]?.startTime) ?? NaN;
    // 预报尚未开始（无摘要段时同样适用）：不凭未来分钟提前翻雨。
    if (Number.isFinite(forecastStart) && readTime < forecastStart) return expireChanged;
    let activeIndex = 0;
    if (minutes.length > 0 && Number.isFinite(readTime) && Number.isFinite(forecastStart) && readTime > forecastStart) {
        activeIndex = Math.min(minutes.length - 1, Math.floor((readTime - forecastStart) / 60));
    }
    const activeMinute = minutes[activeIndex];
    const locatedSummary = Number.isFinite(readTime)
        ? summaries.find(item => {
              const start = Number(item?.startTime);
              const end = Number(item?.endTime);
              if (!Number.isFinite(start)) return false;
              return readTime >= start && (!(Number.isFinite(end) && end > 0) || readTime < end);
          })
        : undefined;
    // readTime 早于首段时不回退首段提前翻雨（未来起雨不预同步）。
    const firstSummaryStart = Number(summaries[0]?.startTime);
    if (!locatedSummary && summaries.length > 0 && Number.isFinite(firstSummaryStart) && readTime < firstSummaryStart) {
        return expireChanged;
    }
    const activeSummary = locatedSummary ?? summaries[0];

    // 过期首段防御守卫：若命中的摘要段本身已结束，不污染实况
    const activeSummaryEnd = Number(activeSummary?.endTime);
    if (Number.isFinite(activeSummaryEnd) && activeSummaryEnd > 0 && Number.isFinite(readTime) && activeSummaryEnd <= readTime) {
        return expireChanged;
    }
    // readTime 命中的当前段为无雨段（如历史降水尾段之后已停雨）：当前未降水，
    // 不得凭过期分钟 perceived 把实况改回降水（保留第 67–72 轮防污染语义）
    if (activeSummary?.clear === true) return expireChanged;

    // 仅有限数值视为有雨强：null/缺失不得经 Number(null)===0 把实况雨强隐性归零。
    const hasIntensity = typeof activeMinute?.precipitationIntensity === "number" && Number.isFinite(activeMinute.precipitationIntensity);
    const activeIntensity = hasIntensity ? activeMinute.precipitationIntensity : NaN;
    const hasPerceived = typeof activeMinute?.perceivedPrecipitationIntensity === "number" && Number.isFinite(activeMinute.perceivedPrecipitationIntensity);
    const activePerceived = hasPerceived ? activeMinute.perceivedPrecipitationIntensity : NaN;
    const summaryConditions = Array.isArray(activeSummary?.condition) ? activeSummary.condition : activeSummary?.condition == null ? [] : [activeSummary.condition];
    const summaryRaining = activeSummary?.clear === false && summaryConditions.some(condition => PRECIP_SUMMARY_CONDITIONS.has(condition));
    const rainingNow = (hasPerceived && activePerceived >= 0.1) || summaryRaining;
    if (!rainingNow) return expireChanged;

    let changed = false;

    const resolveTargetCondition = () => {
        const raw = typeof activeMinute?.condition === "string" && activeMinute.condition && activeMinute.condition !== "CLEAR" ? activeMinute.condition : undefined;
        // 复用第 67 轮合法实况枚举映射（禁止写入 POSSIBLE_*，HAIL -> FREEZING_DRIZZLE）
        const LEGAL_CURRENT_MAP = {
            POSSIBLE_DRIZZLE: "DRIZZLE",
            POSSIBLE_RAIN: "DRIZZLE",
            POSSIBLE_FLURRIES: "FLURRIES",
            POSSIBLE_SNOW: "SNOW",
            POSSIBLE_SLEET: "FREEZING_DRIZZLE",
            SLEET: "FREEZING_DRIZZLE",
            HAIL: "FREEZING_DRIZZLE",
            POSSIBLE_HAIL: "FREEZING_DRIZZLE",
        };
        if (raw) {
            // 雪系按当前 perceived 分档（保留第 67 轮语义：SNOW 原始值不直写）
            if ((raw === "SNOW" || raw === "FLURRIES" || raw === "HEAVY_SNOW") && hasPerceived) {
                if (activePerceived > 2) return "HEAVY_SNOW";
                if (activePerceived > 1) return "SNOW";
                if (activePerceived >= 0.1) return "FLURRIES";
            }
            return LEGAL_CURRENT_MAP[raw] ?? raw;
        }
        if (hasPerceived) {
            const phaseTokens = [...summaryConditions, activeSummary?.maxCondition].filter(Boolean);
            const isSnow = phaseTokens.some(token => ["SNOW", "FLURRIES", "HEAVY_SNOW", "POSSIBLE_FLURRIES", "POSSIBLE_SNOW", "BLIZZARD"].includes(token));
            const isSleet = phaseTokens.some(token => ["SLEET", "POSSIBLE_SLEET", "HAIL", "POSSIBLE_HAIL", "MIXED", "FREEZING_RAIN"].includes(token));
            if (isSleet) return "FREEZING_DRIZZLE";
            if (activePerceived > 2) return isSnow ? "HEAVY_SNOW" : "HEAVY_RAIN";
            if (activePerceived > 1) return isSnow ? "SNOW" : "RAIN";
            if (activePerceived >= 0.1) return isSnow ? "FLURRIES" : "DRIZZLE";
        }
        const maxCond = activeSummary?.maxCondition;
        if (maxCond && maxCond !== "CLEAR") return LEGAL_CURRENT_MAP[maxCond] ?? maxCond;
        return "RAIN";
    };

    const isNoRain = NO_RAIN_CONDITIONS.has(currentCondition);
    const isProtectedSevere = PROTECTED_SEVERE_CONDITIONS.has(currentCondition);
    const isKnownPrecip = Object.hasOwn(PRECIP_PHASE_GROUP, currentCondition);

    // 无雨 -> 有雨，或降水态内部双向对齐档位与相态（保护强对流/暴雪不降级，绝不降回无雨）
    if (isNoRain || (isKnownPrecip && !isProtectedSevere && hasPerceived && activePerceived >= 0.1)) {
        const nextCondition = resolveTargetCondition();
        if (nextCondition && nextCondition !== currentCondition) {
            Console.info(
                "syncCurrentConditionWithNextHour",
                `conditionCode: ${currentWeather.conditionCode} -> ${nextCondition}`,
                `activeIndex: ${activeIndex}`,
                `activeIntensity: ${activeIntensity}`,
            );
            currentWeather.conditionCode = isConditionArray ? [nextCondition] : nextCondition;
            changed = true;
        }
    }

    // 正在有效降水时，实况雨强与体感强度对齐当前生效分钟（消除实况雨强与逐分钟柱子脱节）。
    // 保护集强天气仅向上对齐/缺失补齐：回波空洞或干雪液态当量低估不得把强天气雨强压低；
    // 非保护集保持双向对齐。activeMinute 雨强为 null/缺失时不写实况雨强（不归零）。
    if (hasPerceived && activePerceived >= 0.1) {
        const hasCurrentIntensity = typeof currentWeather.precipitationIntensity === "number" && Number.isFinite(currentWeather.precipitationIntensity);
        const hasCurrentPerceived = typeof currentWeather.perceivedPrecipitationIntensity === "number" && Number.isFinite(currentWeather.perceivedPrecipitationIntensity);
        if (isProtectedSevere) {
            if (hasIntensity && (!hasCurrentIntensity || activeIntensity > currentWeather.precipitationIntensity)) {
                currentWeather.precipitationIntensity = activeIntensity;
                changed = true;
            }
            if (!hasCurrentPerceived || activePerceived > currentWeather.perceivedPrecipitationIntensity) {
                currentWeather.perceivedPrecipitationIntensity = activePerceived;
                changed = true;
            }
        } else {
            if (hasIntensity && currentWeather.precipitationIntensity !== activeIntensity) {
                currentWeather.precipitationIntensity = activeIntensity;
                changed = true;
            }
            if (currentWeather.perceivedPrecipitationIntensity !== activePerceived) {
                currentWeather.perceivedPrecipitationIntensity = activePerceived;
                changed = true;
            }
        }
    }

    return changed || expireChanged;
}

/**
 * 单拉 currentWeather（请求不含 forecastNextHour）时的零开销扶正兜底：
 * 同坐标 L1/L2 已有未超 hardTtl 的彩云 minutely 快照时，构造临时
 * forecastNextHour 扶正实况天况与降水强度；临时对象不注入响应体。
 * 临时逐分钟 expireTime 预对齐实况，避免双向对齐把实况有效期额外收紧
 * （hasUnexpiredRain 的 expireBase+120 收紧语义保留）。
 */
export async function syncCurrentWithCachedNextHour(currentWeather, colorfulClouds) {
    if (!currentWeather || typeof colorfulClouds?.peekCachedNextHour !== "function") return false;
    let tempNextHour;
    try {
        tempNextHour = await colorfulClouds.peekCachedNextHour();
    } catch {
        return false;
    }
    if (!tempNextHour) return false;
    const cwExpire = Number(currentWeather?.metadata?.expireTime);
    if (tempNextHour.metadata && Number.isFinite(cwExpire) && cwExpire > 0) tempNextHour.metadata.expireTime = cwExpire;
    return syncCurrentConditionWithNextHour(currentWeather, tempNextHour);
}

/**
 * 实况/逐分钟不一致诊断日志：仅 CN 注入路径、单侧降水刷新或同响应不一致时打 1 行 warn，
 * 常温无雨零日志，不含 Token。用于区分客户端分数据集缓存、sync 盲区、Worker 缓存分裂、
 * 彩云 skycon 滞后与 reportedTime 滞后五类归因。
 */
function logCurrentSyncDiag({ dataSets, country, parameters, enviroments, cwBeforeCond, effectiveCurrentWeather, effectiveNextHour, synced }) {
    if (country !== "CN") return;
    // ds 按客户端原始 parameters.dataSets 判定，避免 Settings.DataSets 过滤后误报 nh_only。
    const rawDataSets = Array.isArray(parameters?.dataSets) && parameters.dataSets.length > 0 ? parameters.dataSets : dataSets;
    const hasCw = rawDataSets.includes("currentWeather");
    const hasNh = rawDataSets.includes("forecastNextHour");
    if (!hasCw && !hasNh) return;

    const diagMinutes = Array.isArray(effectiveNextHour?.minutes) ? effectiveNextHour.minutes : [];
    const diagReadTime = Number(effectiveCurrentWeather?.metadata?.readTime ?? effectiveNextHour?.metadata?.readTime);
    const diagForecastStart = Number(effectiveNextHour?.forecastStart ?? diagMinutes[0]?.startTime);
    let diagActiveIndex = 0;
    if (diagMinutes.length > 0 && Number.isFinite(diagReadTime) && Number.isFinite(diagForecastStart) && diagReadTime > diagForecastStart) {
        diagActiveIndex = Math.min(diagMinutes.length - 1, Math.floor((diagReadTime - diagForecastStart) / 60));
    }
    const firstMin = diagMinutes[diagActiveIndex];
    const minP0 = Number.isFinite(Number(firstMin?.perceivedPrecipitationIntensity)) ? Number(firstMin.perceivedPrecipitationIntensity) : 0;
    const minToken = effectiveNextHour?.condition?.[0]?.forecastToken ?? "NONE";
    const nhHasRainOrStart = minP0 >= 0.1 || minToken === "START" || minToken === "START_STOP" || minToken === "STOP" || minToken === "STOP_START" || minToken === "CONSTANT";

    const finalCwCond = Array.isArray(effectiveCurrentWeather?.conditionCode)
        ? effectiveCurrentWeather.conditionCode[0]
        : (effectiveCurrentWeather?.conditionCode ?? "NONE");
    const cwIsPrecip = Object.hasOwn(PRECIP_PHASE_GROUP, finalCwCond) || PROTECTED_SEVERE_CONDITIONS.has(finalCwCond);

    const dsTag = hasCw && hasNh ? "cw+nh" : hasNh ? "nh_only" : "cw_only";
    const isSingleSidePrecip = (dsTag === "nh_only" && nhHasRainOrStart) || (dsTag === "cw_only" && cwIsPrecip);
    const isMismatch =
        dsTag === "cw+nh" &&
        nhHasRainOrStart &&
        ((synced && cwBeforeCond !== finalCwCond) || NO_RAIN_CONDITIONS.has(cwBeforeCond) || (PRECIP_PHASE_GROUP[cwBeforeCond] && firstMin?.summaryCondition && PRECIP_PHASE_GROUP[cwBeforeCond] !== firstMin.summaryCondition));

    if (!isSingleSidePrecip && !isMismatch) return;

    const cc = enviroments?.colorfulClouds;
    const rtMeta = cc?.getCacheMeta?.("realtime");
    const minMeta = cc?.getCacheMeta?.("minutely");
    const rtDiag = cc?.getCacheMeta?.("lastRealtimeDiag");
    const nowSec = Math.floor(Date.now() / 1000);
    const rtServerLag = rtDiag?.serverTime ? nowSec - rtDiag.serverTime : -1;
    const lonBucket = Number.isFinite(Number(parameters?.longitude)) ? Number(parameters.longitude).toFixed(2) : "?";
    const latBucket = Number.isFinite(Number(parameters?.latitude)) ? Number(parameters.latitude).toFixed(2) : "?";

    Console.warn(
        "CurrentSyncDiag",
        `ds=${dsTag} bucket=${lonBucket},${latBucket} skycon=${rtDiag?.skycon || "-"} cwBefore=${cwBeforeCond || "-"} cwAfter=${finalCwCond} minP0=${minP0} minToken=${minToken} synced=${synced} rt=${rtMeta?.source || "-"}/${rtMeta?.ageSec ?? -1}s min=${minMeta?.source || "-"}/${minMeta?.ageSec ?? -1}s lag=${rtServerLag}s cwProv=${effectiveCurrentWeather?.metadata?.providerName || "-"} nearDist=${rtDiag?.nearDist >= 0 ? rtDiag.nearDist : "-"} dryGate=${rtDiag ? rtDiag.dryGate === true : "-"}`,
    );
}


const APPLE_ATTRIBUTION_URL = "https://developer.apple.com/weatherkit/data-source-attribution/";
const PROJECT_ATTRIBUTION_NAME = "AeroMetric";
const PROJECT_ATTRIBUTION_URL = "https://github.com/id4meta/WeatherKit";
const THIRD_PARTY_ATTRIBUTION_PATTERN = /qweather\.com|caiyunapp\.com/i;
const NO_RAIN_CONDITIONS = new Set(["CLEAR", "MOSTLY_CLEAR", "PARTLY_CLOUDY", "MOSTLY_CLOUDY", "CLOUDY", "OVERCAST", "HAZE", "FOGGY", "WINDY", "BREEZY", "SMOKY", "BLOWING_DUST", "DUST", "HOT", "FRIGID"]);
const PRECIP_SUMMARY_CONDITIONS = new Set([
    "RAIN",
    "DRIZZLE",
    "HEAVY_RAIN",
    "THUNDERSTORMS",
    "FREEZING_DRIZZLE",
    "POSSIBLE_DRIZZLE",
    "SNOW",
    "FLURRIES",
    "HEAVY_SNOW",
    "POSSIBLE_FLURRIES",
    "SLEET",
    "POSSIBLE_SLEET",
    "FREEZING_RAIN",
    "BLIZZARD",
    "MIXED",
    "HAIL",
    "POSSIBLE_HAIL",
]);
const PRECIP_PHASE_GROUP = {
    DRIZZLE: "RAIN",
    RAIN: "RAIN",
    HEAVY_RAIN: "RAIN",
    FLURRIES: "SNOW",
    SNOW: "SNOW",
    HEAVY_SNOW: "SNOW",
    SLEET: "SLEET",
    FREEZING_DRIZZLE: "SLEET",
    FREEZING_RAIN: "SLEET",
};
// 保护集强天气：天况不被逐分钟降级覆盖，雨强仅向上对齐（策略 B）。HEAVY_SNOW 不入集，
// 走 FLURRIES/SNOW/HEAVY_SNOW 普通雪阶梯双向对齐；灾害级暴雪已由 Weather 映射为 BLIZZARD。
// 本地供应商仅产出 THUNDERSTORMS/BLIZZARD（Weather.ConvertWeatherCode）；其余为苹果原版
// 实况可达枚举（未替换/合并保留时出现），本地不产出但保留在保护集内防降级与雨强压低。
const PROTECTED_SEVERE_CONDITIONS = new Set([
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
]);
const SANITIZE_SKIP_KEYS = new Set(["hours", "minutes", "summary", "condition", "pollutants", "parameters", "comparisons", "changes", "periods", "articles"]);

/**
 * 递归清理对象内所有归属/图标字段：删除 providerLogo，把命中的第三方归属链接统一为苹果官方地址。
 * 覆盖顶层 metadata 与嵌套字段（如预警项 attributionUrl）；不改动 providerName、detailsUrl 与其他字段。
 * @param {any} value - 待清理的对象或数组
 * @param {Set<object>} [seen] - 已访问对象（防循环引用）
 * @returns {boolean} 是否改动了任何字段
 */
function sanitizeResponseObject(value, seen = new Set()) {
    if (!value || typeof value !== "object" || seen.has(value)) return false;
    seen.add(value);
    let changed = false;
    if (Array.isArray(value)) {
        for (const item of value) if (sanitizeResponseObject(item, seen)) changed = true;
        return changed;
    }
    if ("providerLogo" in value) {
        if (value.providerLogo !== undefined) changed = true;
        delete value.providerLogo;
    }
    for (const key of ["attributionUrl", "attributionURL"]) {
        if (typeof value[key] === "string" && THIRD_PARTY_ATTRIBUTION_PATTERN.test(value[key])) {
            value[key] = APPLE_ATTRIBUTION_URL;
            changed = true;
        }
    }
    for (const key of Object.keys(value)) {
        if (SANITIZE_SKIP_KEYS.has(key)) continue;
        if (sanitizeResponseObject(value[key], seen)) changed = true;
    }
    return changed;
}

/**
 * 最终输出前兜底清理全部数据集的归属/图标字段：动态遍历 body 与 patch 的全部顶层键，
 * 覆盖 11 个 dataSets 及后续新增数据集（含 dataNotice、forecastPeriodic、historicalComparisons、
 * weatherChanges、news 等非注入产品）；嵌套字段一并清理。
 * v3 二进制分支用 patch 视图：改动落在 body 原对象上时写回 patch，保证编码时生效。
 * @param {any} body - 解码后的响应体
 * @param {any} [patch] - v3 二进制分支的补丁对象（无补丁时不传）
 * @returns {boolean} 是否改动了任何字段
 */
function sanitizeResponseMetadata(body, patch) {
    if (!body || typeof body !== "object") return false;
    let changed = false;
    for (const key of new Set([...Object.keys(body), ...(patch ? Object.keys(patch) : [])])) {
        const effective = patch?.[key] ?? body?.[key];
        let itemChanged = sanitizeResponseObject(effective);
        if (key === "airQuality" && effective?.metadata && typeof effective.metadata === "object" && effective.metadata.temporarilyUnavailable !== true) {
            const isProjectOrCnThirdPartyAq =
                Boolean(patch && "airQuality" in patch) ||
                effective.metadata.providerName === "和风天气" ||
                effective.metadata.providerName === PROJECT_ATTRIBUTION_NAME;
            if (isProjectOrCnThirdPartyAq) {
                if (effective.metadata.providerName === "和风天气") {
                    effective.metadata.providerName = PROJECT_ATTRIBUTION_NAME;
                    itemChanged = true;
                }
                if (effective.metadata.attributionUrl !== PROJECT_ATTRIBUTION_URL) {
                    effective.metadata.attributionUrl = PROJECT_ATTRIBUTION_URL;
                    itemChanged = true;
                }
                if ("attributionURL" in effective.metadata) {
                    if (effective.metadata.attributionURL !== undefined) itemChanged = true;
                    delete effective.metadata.attributionURL;
                }
            }
        }
        if (itemChanged) {
            changed = true;
            if (patch && effective !== patch[key]) patch[key] = effective;
        }
    }
    return changed;
}

/**
 * 注入每日天气预报数据
 * @param {any} forecastDaily - 每日预报数据对象
 * @param {import('./types').Settings} Settings - 设置对象
 * @param {any} enviroments - 环境变量
 * @returns {Promise<any>} 注入后的每日预报数据
 */
async function InjectForecastDaily(forecastDaily, Settings, enviroments) {
    Console.info("☑️ InjectForecastDaily");
    if (!Settings?.Weather?.Replace?.includes(enviroments.country)) {
        Console.warn("InjectForecastDaily", `Unreplaced country: ${enviroments.country}`);
        Console.info("✅ InjectForecastDaily");
        return forecastDaily;
    }
    let newForecastDaily;
    switch (Settings?.Weather?.Provider) {
        case "WeatherKit":
        default:
            break;
        case "QWeather": {
            newForecastDaily = await enviroments.qWeather.Daily();
            break;
        }
        case "ColorfulClouds": {
            const dailysteps = forecastDaily?.days?.length || 11;
            const begin = forecastDaily?.days?.[0]?.forecastStart;
            //Console.debug(`dailysteps: ${dailysteps}, begin: ${begin}`);
            newForecastDaily = await enviroments.colorfulClouds.Daily(dailysteps, begin);
            break;
        }
    }
    if (!(newForecastDaily?.metadata && newForecastDaily.metadata.temporarilyUnavailable !== true)) {
        Console.warn("InjectForecastDaily", `fallback to Apple upstream: provider=${Settings?.Weather?.Provider ?? "none"} country=${enviroments.country} unavailable=${newForecastDaily?.metadata?.temporarilyUnavailable === true}`);
        markWkSource(enviroments, "d", false);
    }
    if (newForecastDaily?.metadata && newForecastDaily.metadata.temporarilyUnavailable !== true) {
        markWkSource(enviroments, "d", true, Settings?.Weather?.Provider);
        // 苹果 days 为空数组/缺失时 mergeForecast 只能返回空数组，此时直接使用第三方 days；
        // 苹果非空时按 forecastStart 合并（第三方缺失字段不覆盖苹果值，见 Weather.mergeForecast）。
        const appleDays = forecastDaily?.days;
        const providerDays = Array.isArray(newForecastDaily?.days) ? newForecastDaily.days : [];
        // restOfDayForecast（当前时刻至当日 24:00 剩余时段）保持苹果原样：彩云 daily 仅为全天
        // 汇总，注入全天 temperatureMax/precipitationChance 会系统性高估夜间剩余时段（第 83 轮微调）。
        const days = Array.isArray(appleDays) && appleDays.length > 0 ? Weather.mergeForecast(appleDays, providerDays, { mutate: false }) : providerDays.length > 0 ? providerDays : appleDays;
        forecastDaily = {
            ...forecastDaily,
            metadata: { ...forecastDaily?.metadata, ...newForecastDaily.metadata },
            days,
        };
        forecastDaily.metadata.providerLogo ||= providerNameToLogo(forecastDaily.metadata.providerName);
    }
    Console.info("✅ InjectForecastDaily");
    return forecastDaily;
}

/**
 * 注入小时天气预报数据
 * @param {any} forecastHourly - 小时预报数据对象
 * @param {import('./types').Settings} Settings - 设置对象
 * @param {any} enviroments - 环境变量
 * @returns {Promise<any>} 注入后的小时预报数据
 */
async function InjectForecastHourly(forecastHourly, Settings, enviroments) {
    Console.info("☑️ InjectForecastHourly");
    if (!Settings?.Weather?.Replace?.includes(enviroments.country)) {
        Console.warn("InjectForecastHourly", `Unreplaced country: ${enviroments.country}`);
        Console.info("✅ InjectForecastHourly");
        return forecastHourly;
    }
    let newForecastHourly;
    switch (Settings?.Weather?.Provider) {
        case "WeatherKit":
        default:
            break;
        case "QWeather": {
            newForecastHourly = await enviroments.qWeather.Hourly();
            break;
        }
        case "ColorfulClouds": {
            const hourlysteps = forecastHourly?.hours?.length || 273;
            const begin = forecastHourly?.hours?.[0]?.forecastStart;
            //Console.debug(`hourlysteps: ${hourlysteps}, begin: ${begin}`);
            newForecastHourly = await enviroments.colorfulClouds.ForecastHourly(hourlysteps, begin);
            break;
        }
    }
    if (!(newForecastHourly?.metadata && newForecastHourly.metadata.temporarilyUnavailable !== true)) {
        Console.warn("InjectForecastHourly", `fallback to Apple upstream: provider=${Settings?.Weather?.Provider ?? "none"} country=${enviroments.country} unavailable=${newForecastHourly?.metadata?.temporarilyUnavailable === true}`);
        markWkSource(enviroments, "h", false);
    }
    if (newForecastHourly?.metadata && newForecastHourly.metadata.temporarilyUnavailable !== true) {
        markWkSource(enviroments, "h", true, Settings?.Weather?.Provider);
        // 苹果 hours 为空数组/缺失时直接使用第三方 hours，否则按 forecastStart 合并。
        const appleHours = forecastHourly?.hours;
        const providerHours = Array.isArray(newForecastHourly?.hours) ? newForecastHourly.hours : [];
        forecastHourly = {
            ...forecastHourly,
            metadata: { ...forecastHourly?.metadata, ...newForecastHourly.metadata },
            hours: Array.isArray(appleHours) && appleHours.length > 0 ? Weather.mergeForecast(appleHours, providerHours, { mutate: false }) : providerHours.length > 0 ? providerHours : appleHours,
        };
        forecastHourly.metadata.providerLogo ||= providerNameToLogo(forecastHourly.metadata.providerName);
    }
    Console.info("✅ InjectForecastHourly");
    return forecastHourly;
}

/**
 * 注入下一小时天气预报数据
 * @param {any} forecastNextHour - 下一小时预报数据对象
 * @param {import('./types').Settings} Settings - 设置对象
 * @param {any} enviroments - 环境变量
 * @returns {Promise<any>} 注入后的下一小时预报数据
 */
async function InjectForecastNextHour(forecastNextHour, Settings, enviroments) {
    Console.info("☑️ InjectForecastNextHour");

    const hasValidNextHour = Boolean(forecastNextHour && forecastNextHour.metadata?.temporarilyUnavailable !== true && Array.isArray(forecastNextHour.minutes) && forecastNextHour.minutes.length > 0);
    if (hasValidNextHour) {
        // 苹果原版下发有效 forecastNextHour 时静默保留原版、跳过彩云；
        // 打一行 WARN 留痕（不含 Token），区分苹果原版保留与彩云快照振荡。
        Console.warn(
            "InjectForecastNextHour",
            `upstream present, skipped provider: coord=${formatCoordBucket(forecastNextHour?.metadata?.latitude, forecastNextHour?.metadata?.longitude)} provider=${forecastNextHour?.metadata?.providerName ?? ""} clear=${forecastNextHour?.summary?.[0]?.clear} cond=${JSON.stringify(forecastNextHour?.summary?.[0]?.condition ?? null)}`,
        );
        markWkSource(enviroments, "nh", false);
        if (enviroments && typeof enviroments === "object") enviroments.__nhUpstreamPresent = true;
        Console.info("✅ InjectForecastNextHour");
        return forecastNextHour;
    }

    let newForecastNextHour;
    switch (Settings?.NextHour?.Provider) {
        case "WeatherKit":
            break;
        case "QWeather": {
            newForecastNextHour = await enviroments.qWeather.Minutely();
            break;
        }
        case "ColorfulClouds":
        default: {
            newForecastNextHour = await enviroments.colorfulClouds.Minutely();
            break;
        }
    }
    markWkSource(enviroments, "nh", Boolean(newForecastNextHour?.metadata && newForecastNextHour.metadata.temporarilyUnavailable !== true), Settings?.NextHour?.Provider);
    if (newForecastNextHour?.metadata && newForecastNextHour.metadata.temporarilyUnavailable !== true) {
        newForecastNextHour.metadata = { ...forecastNextHour?.metadata, ...newForecastNextHour.metadata };
        forecastNextHour = { ...forecastNextHour, ...newForecastNextHour };
        forecastNextHour.metadata.providerLogo ||= providerNameToLogo(forecastNextHour.metadata.providerName);
        if (Console.logLevel === "DEBUG" || Console.logLevel === "ALL") Console.debug(`forecastNextHour: ${JSON.stringify(forecastNextHour, null, 2)}`);
    }
    Console.info("✅ InjectForecastNextHour");
    return forecastNextHour;
}

/**
 * 补全预警数据
 * @param {any} weatherAlerts - 预警集合数据对象
 * @param {import('./types').Settings} Settings - 设置对象
 * @param {any} enviroments - 环境变量
 * @returns {Promise<any>} 补全后的预警集合数据
 */
async function InjectWeatherAlerts(weatherAlerts, Settings, enviroments) {
    Console.info("☑️ InjectWeatherAlerts");
    // 仅在已有非空预警集合上合并；无集合或无活跃预警时不拉取外部预警页，直接返回
    // Merge only onto a non-empty collection; skip external alert fetches when alerts is empty.
    if (!weatherAlerts || !Array.isArray(weatherAlerts.alerts) || weatherAlerts.alerts.length === 0) return weatherAlerts;
    const signDetailsUrl = async () => {
        if (enviroments?.authSecret && weatherAlerts.detailsUrl && !enviroments.__injectBudget?.expired) {
            const signed = await appendAlertSignature(weatherAlerts.detailsUrl, enviroments.authSecret);
            if (!enviroments.__injectBudget?.expired) weatherAlerts.detailsUrl = signed;
        }
    };
    const isNationalWarningCenter = ["国家预警信息发布中心", "國家預警信息發布中心", "National Early Warning Center"].includes(weatherAlerts?.metadata?.providerName);
    let newWeatherAlerts;
    switch (Settings?.WeatherAlerts?.Provider) {
        case "WeatherKit": {
            break;
        }
        case "ColorfulClouds": {
            if (isNationalWarningCenter) newWeatherAlerts = await enviroments.colorfulClouds.WeatherAlert();
            break;
        }
        case "QWeather": {
            if (isNationalWarningCenter) newWeatherAlerts = await enviroments.qWeather.WeatherAlert();
            break;
        }
        case "QWeatherWeb":
        default: {
            newWeatherAlerts = await enviroments.qWeather.WeatherAlertWeb(weatherAlerts?.detailsUrl);
            break;
        }
    }
    if (
        !enviroments.__injectBudget?.expired &&
        newWeatherAlerts?.metadata &&
        newWeatherAlerts.metadata.temporarilyUnavailable !== true &&
        Array.isArray(newWeatherAlerts.alerts) &&
        newWeatherAlerts.alerts.length > 0
    ) {
        weatherAlerts.metadata = { ...weatherAlerts?.metadata, ...newWeatherAlerts.metadata };
        weatherAlerts.detailsUrl = newWeatherAlerts.detailsUrl ?? weatherAlerts.detailsUrl;
        weatherAlerts.alerts = WeatherAlerts.mergeAlerts(weatherAlerts?.alerts, newWeatherAlerts?.alerts);
        weatherAlerts.metadata.providerLogo ||= providerNameToLogo(weatherAlerts.metadata.providerName);
        await signDetailsUrl();
    }
    Console.info("✅ InjectWeatherAlerts");
    return weatherAlerts;
}

/**
 * 注入并合并空气质量数据（污染物、指数、昨日对比）
 * @param {any} airQuality - WeatherKit 原始空气质量对象
 * @param {import('./types').Settings} Settings - 设置对象
 * @param {any} Caches - 缓存对象
 * @param {any} enviroments - 各数据源实例与定位信息
 * @returns {Promise<any>} 合并后的空气质量对象
 */
export async function InjectAirQuality(airQuality, Settings, Caches, enviroments) {
    const originalAirQuality = airQuality;
    // Step1. 修复污染物单位（Apple 原始产品入口，CO 误标场景按 PR #107 幂等处理）
    // Step 1. Fix pollutant units.
    airQuality = AirQuality.FixPollutantsUnits(airQuality, { appleProduct: true });
    const unitsFixed = airQuality !== originalAirQuality && JSON.stringify(airQuality?.pollutants ?? null) !== JSON.stringify(originalAirQuality?.pollutants ?? null);

    // Step2. 判断原始污染物是否为空，并在需要时注入污染物数据。
    // Index 供应商非 Calculate 时不依赖污染物结果，与 Pollutants 并行发起；
    // 是否采用指数结果仍由 needInjectIndex 决定，投机结果可丢弃。
    const isPollutantEmpty = !Array.isArray(airQuality?.pollutants) || airQuality.pollutants.length === 0;
    const indexProvider = Settings?.AirQuality?.Current?.Index?.Provider;
    // CN + 和风双主源：不依赖原厂 pollutants 是否为空或 scale 是否匹配 Replace，
    // 始终拉取和风实时 AQI（CurrentAirQuality 缓存复用，零额外上游请求），
    // 有效时全量纯净构造，避免原厂空壳/残留字段导致客户端不渲染。
    const forceQWeatherCN =
        enviroments?.country === "CN" &&
        indexProvider === "QWeather" &&
        Settings?.AirQuality?.Current?.Pollutants?.Provider === "QWeather";
    const canParallelIndex = (isPollutantEmpty || forceQWeatherCN) && ["QWeather", "ColorfulCloudsUS", "ColorfulCloudsCN", "WAQI"].includes(indexProvider);
    const pollutantsPromise = isPollutantEmpty || forceQWeatherCN ? InjectPollutants(Settings, enviroments) : Promise.resolve(airQuality);
    const indexPromise = canParallelIndex
        ? InjectIndex(airQuality, Settings, enviroments).then(value => ({ value }), error => ({ error }))
        : undefined;
    // 昨日对比数据不依赖今日指数值：优先直接复用 Hono +0ms 请求级预热 Promise（即便 Apple 原厂缺失 airQuality 亦零重复拉取），
    // 未从 Hono 预热时再于 Step2 与今日污染物/指数并行发起（省 150–450ms 且零重复调用）。
    const weatherKitComparisonEarly =
        forceQWeatherCN &&
        (!airQuality?.metadata ||
            airQuality.metadata.temporarilyUnavailable === true ||
            !AirQuality.ScaleMatches(airQuality?.scale, AirQuality.Config.Scales.HJ6332012.weatherKitScale.name))
            ? AirQuality.Config.CompareCategoryIndexes.UNKNOWN
            : (airQuality?.previousDayComparison ?? AirQuality.Config.CompareCategoryIndexes.UNKNOWN);
    const willLikelyNeedComparison =
        (Boolean(airQuality?.metadata) || forceQWeatherCN) &&
        (weatherKitComparisonEarly === AirQuality.Config.CompareCategoryIndexes.UNKNOWN ||
            Boolean(Settings?.AirQuality?.Comparison?.ReplaceWhenCurrentChange));
    let prefetchedYesterday;
    const compProvider = Settings?.AirQuality?.Comparison?.Yesterday?.IndexProvider;
    const usesQWeatherComparison =
        compProvider === "QWeather" ||
        (compProvider === "Calculate" && (!Settings?.AirQuality?.Comparison?.Yesterday?.PollutantsProvider || Settings?.AirQuality?.Comparison?.Yesterday?.PollutantsProvider === "QWeather"));
    const honoQWeatherYesterday =
        usesQWeatherComparison && typeof enviroments?.qWeather?.getPrefetchedYesterdayAirQuality === "function"
            ? enviroments.qWeather.getPrefetchedYesterdayAirQuality()
            : null;
    if (honoQWeatherYesterday) {
        prefetchedYesterday = { provider: "QWeather", promise: honoQWeatherYesterday };
    } else if (willLikelyNeedComparison) {
        if (!compProvider || compProvider === "ColorfulCloudsCN" || compProvider === "ColorfulCloudsUS") {
            const useUsa = compProvider !== "ColorfulCloudsCN";
            if (typeof enviroments?.colorfulClouds?.YesterdayAirQuality === "function") {
                const promise = Promise.resolve().then(() => enviroments.colorfulClouds.YesterdayAirQuality(useUsa));
                promise.catch(() => {});
                prefetchedYesterday = { provider: "ColorfulClouds", useUsa, promise };
            }
        } else if (usesQWeatherComparison) {
            if (typeof enviroments?.qWeather?.YesterdayAirQuality === "function") {
                const setQWeatherCacheEarly = qweatherCache => {
                    if (enviroments.__injectBudget?.expired) return;
                    const latest = Storage.getItem("@iRingo.WeatherKit.Caches") ?? {};
                    Caches.qweather = qweatherCache;
                    Storage.setItem("@iRingo.WeatherKit.Caches", { ...Caches, ...latest, qweather: qweatherCache });
                };
                const promise = Promise.resolve()
                    .then(() => QWeather.GetLocationsGrid(Caches?.qweather ?? Storage.getItem("@iRingo.WeatherKit.Caches")?.qweather, setQWeatherCacheEarly, enviroments.qWeather?.waitUntil))
                    .then(locationsGrid => {
                        const locationInfo = QWeather.GetLocationInfo(locationsGrid, enviroments.qWeather.latitude, enviroments.qWeather.longitude);
                        return enviroments.qWeather.YesterdayAirQuality(locationInfo);
                    });
                promise.catch(() => {});
                prefetchedYesterday = { provider: "QWeather", promise };
            }
        }
    }
    const injectedPollutants = await pollutantsPromise;
    const needPollutants = (isPollutantEmpty || forceQWeatherCN) && !!(injectedPollutants?.metadata && !injectedPollutants.metadata.temporarilyUnavailable);

    // 海域/空 AQ 短路：原始苹果 airQuality 缺失且彩云未成功注入污染物时，
    // 直接原样返回，跳过 InjectIndex、InjectComparison 与对象拼接。
    if (!airQuality?.metadata && !needPollutants) {
        Console.warn("InjectAirQuality", `fallback (missing upstream & no pollutants): provider=${Settings?.AirQuality?.Current?.Pollutants?.Provider ?? "none"} country=${enviroments?.country ?? "-"}`);
        return airQuality;
    }

    // Step3. 根据污染物补齐情况与替换配置，决定是否注入 AQI 指数
    const needInjectIndex = forceQWeatherCN || needPollutants || Settings?.AirQuality?.Current?.Index?.Replace?.some(scaleName => AirQuality.ScaleMatches(airQuality?.scale, scaleName));
    let injectedIndex;
    if (!needInjectIndex) {
        injectedIndex = injectedPollutants;
    } else if (indexPromise) {
        const indexResult = await indexPromise;
        if (indexResult.error) throw indexResult.error;
        injectedIndex = indexResult.value;
    } else {
        injectedIndex = await InjectIndex(injectedPollutants, Settings, enviroments);
    }

    if (enviroments?.__injectBudget?.expired) return originalAirQuality;

    // Step4. 计算昨日对比是否需要重算；若未知则注入昨日对比结果（独立 800ms 超时，避免慢对比拖垮实时 AQI）
    const indexInjected =
        needInjectIndex &&
        injectedIndex?.metadata &&
        injectedIndex.metadata.temporarilyUnavailable !== true &&
        Number.isFinite(injectedIndex.index) &&
        injectedIndex.index >= 0 &&
        Number.isFinite(injectedIndex.categoryIndex) &&
        injectedIndex.categoryIndex > 0;
    const COMPARISON_TIMEOUT_MS = 800;
    const originalMissingOrUnavailable = !airQuality?.metadata || airQuality.metadata.temporarilyUnavailable === true;
    const injectedIndexFieldsValid =
        injectedIndex?.index === undefined ||
        (Number.isFinite(injectedIndex.index) && injectedIndex.index >= 0 && Number.isFinite(injectedIndex.categoryIndex) && injectedIndex.categoryIndex > 0);
    const pureQWeather = forceQWeatherCN && indexInjected && injectedIndexFieldsValid;
    const weatherKitComparison =
        pureQWeather && (originalMissingOrUnavailable || !AirQuality.ScaleMatches(airQuality?.scale, injectedIndex.scale))
            ? AirQuality.Config.CompareCategoryIndexes.UNKNOWN
            : (airQuality?.previousDayComparison ?? AirQuality.Config.CompareCategoryIndexes.UNKNOWN);
    const previousDayComparison = indexInjected && Settings?.AirQuality?.Comparison?.ReplaceWhenCurrentChange ? AirQuality.Config.CompareCategoryIndexes.UNKNOWN : weatherKitComparison;
    const needInjectComparison = previousDayComparison === AirQuality.Config.CompareCategoryIndexes.UNKNOWN;
    const currentIndexProvider = indexInjected ? Settings?.AirQuality?.Current?.Index?.Provider : "WeatherKit";
    const comparisonSource = indexInjected ? injectedIndex : airQuality;
    const runComparisonWithTimeout = () => {
        let timeoutId;
        const timeoutPromise = new Promise(resolve => {
            timeoutId = setTimeout(() => {
                Console.warn("InjectAirQuality", `InjectComparison timed out after ${COMPARISON_TIMEOUT_MS}ms, keeping Apple comparison`);
                resolve({ ...comparisonSource, previousDayComparison: weatherKitComparison });
            }, COMPARISON_TIMEOUT_MS);
        });
        const task = InjectComparison(comparisonSource, currentIndexProvider, Settings, Caches, enviroments, prefetchedYesterday).catch(error => {
            Console.warn("InjectAirQuality", `InjectComparison failed, keeping Apple comparison: ${error?.name ?? "Error"}`);
            return { ...comparisonSource, previousDayComparison: weatherKitComparison };
        });
        return Promise.race([task, timeoutPromise]).finally(() => clearTimeout(timeoutId));
    };
    const injectedComparison = needInjectComparison ? await runComparisonWithTimeout() : { ...comparisonSource, previousDayComparison: weatherKitComparison };
    if (enviroments?.__injectBudget?.expired) return originalAirQuality;

    // 静默回落防线：污染物、指数、昨日对比均未实际注入成功（且无单位修复）时
    // 原样返回入参引用，调用方据引用相等判定未替换并走回落短 TTL/截断，
    // 不得用仅改 metadata 文案的新对象冒充注入成功。
    const comparisonInjected =
        needInjectComparison &&
        injectedComparison?.previousDayComparison !== undefined &&
        injectedComparison.previousDayComparison !== AirQuality.Config.CompareCategoryIndexes.UNKNOWN &&
        injectedComparison.previousDayComparison !== weatherKitComparison;
    if (!needPollutants && !indexInjected && !comparisonInjected && !unitsFixed) {
        Console.warn("InjectAirQuality", `fallback to Apple upstream: indexProvider=${indexProvider ?? "none"} country=${enviroments?.country ?? "-"}`);
        return originalAirQuality;
    }

    // Step5. 生成单行来源文案：只显示数据源名，不再换行堆叠
    const weatherKitMetadata = airQuality?.metadata;
    const pollutantMetadata = injectedPollutants?.metadata;
    const indexMetadata = injectedIndex?.metadata;
    const sourceProviderName =
        (needInjectIndex && indexMetadata?.providerName && !indexMetadata.temporarilyUnavailable ? indexMetadata.providerName : undefined)
        ?? (needPollutants && pollutantMetadata?.providerName && !pollutantMetadata.temporarilyUnavailable ? pollutantMetadata.providerName : undefined)
        ?? (weatherKitMetadata?.providerName && !weatherKitMetadata.temporarilyUnavailable ? weatherKitMetadata.providerName : undefined);
    const providerName = sourceProviderName ?? "";

    // Step7. 合并输出：优先使用可用注入结果，并统一 metadata / pollutants / previousDayComparison
    const injectedIndexSpread = injectedIndex?.metadata && !injectedIndex.metadata.temporarilyUnavailable ? { ...injectedIndex } : {};
    if (!injectedIndexFieldsValid) {
        // 无效指数（-1/NaN）不覆盖苹果原厂 index/categoryIndex/scale，污染物仍可注入。
        delete injectedIndexSpread.index;
        delete injectedIndexSpread.categoryIndex;
        delete injectedIndexSpread.scale;
        delete injectedIndexSpread.primaryPollutant;
        delete injectedIndexSpread.isSignificant;
    }
    // 原厂缺失或空壳 metadata（temporarilyUnavailable=true）不沿用：优先有效注入 metadata，
    // 避免缺失经纬度或空壳的 expireTime/标记残留；providerName/attributionUrl 随后统一覆盖。
    const validInjectedMetadata =
        (injectedIndex?.metadata && injectedIndex.metadata.temporarilyUnavailable !== true ? injectedIndex.metadata : undefined)
        ?? (injectedPollutants?.metadata && injectedPollutants.metadata.temporarilyUnavailable !== true ? injectedPollutants.metadata : undefined);
    const injectedFreshness = validInjectedMetadata
        ? {
            expireTime: validInjectedMetadata.expireTime,
            readTime: validInjectedMetadata.readTime,
            reportedTime: validInjectedMetadata.reportedTime,
            ...(airQuality?.metadata?.sourceType === undefined ? { sourceType: validInjectedMetadata.sourceType } : {}),
            ...(airQuality?.metadata?.latitude === undefined ? { latitude: validInjectedMetadata.latitude } : {}),
            ...(airQuality?.metadata?.longitude === undefined ? { longitude: validInjectedMetadata.longitude } : {}),
        }
        : undefined;
    const baseMetadata = originalMissingOrUnavailable
        ? (validInjectedMetadata ?? airQuality?.metadata ?? injectedPollutants?.metadata)
        : (injectedFreshness ? mergeDefinedFields(airQuality.metadata, injectedFreshness) : airQuality.metadata);
    airQuality = pureQWeather
        ? {
            ...injectedIndexSpread,
            metadata: {
                ...validInjectedMetadata,
                temporarilyUnavailable: false,
                providerName: PROJECT_ATTRIBUTION_NAME,
                attributionUrl: PROJECT_ATTRIBUTION_URL,
            },
            pollutants:
                AirQuality.ConvertPollutants(
                    { ...injectedIndexSpread, metadata: { ...validInjectedMetadata, providerName } },
                    injectedPollutants,
                    needInjectIndex,
                    injectedIndex,
                    Settings,
                ) ?? [],
            previousDayComparison: injectedComparison?.previousDayComparison ?? AirQuality.Config.CompareCategoryIndexes.UNKNOWN,
        }
        : {
        ...airQuality,
        ...injectedIndexSpread,
        metadata: {
            ...baseMetadata,
            providerName: PROJECT_ATTRIBUTION_NAME,
            // 不下发任何第三方图标或第三方官网归属链接：归属名称与链接统一指向本项目 GitHub 仓库
            attributionUrl: PROJECT_ATTRIBUTION_URL,
        },
        pollutants: AirQuality.ConvertPollutants({ ...airQuality, metadata: { ...baseMetadata, providerName } }, injectedPollutants, needInjectIndex, injectedIndex, Settings) ?? [],
        previousDayComparison: injectedComparison?.previousDayComparison ?? AirQuality.Config.CompareCategoryIndexes.UNKNOWN,
    };
    // 展开后显式删除透传进来的 providerLogo（苹果原厂元数据可能自带第三方图标链接）
    delete airQuality.metadata.providerLogo;
    // 苹果无 airQuality、污染物注入成功但指数注入失败时，输出缺 scale/index/categoryIndex，
    // 不得标记可用；苹果原版指数仍可用时（指数注入失败但原版保留）不强制不可用。
    const indexUnavailable = !injectedIndex?.metadata || injectedIndex.metadata.temporarilyUnavailable === true;
    const hasUsableIndex = Number.isFinite(airQuality.index) && airQuality.index >= 0 && typeof airQuality.scale === "string" && airQuality.scale !== "" && Number.isFinite(airQuality.categoryIndex) && airQuality.categoryIndex > 0;
    if (indexUnavailable && !hasUsableIndex) airQuality.metadata.temporarilyUnavailable = true;
    // 原厂空壳（temporarilyUnavailable=true、污染物为空，偏远县域常见）注入成功后
    // 必须清除不可用标记，否则调用方据此拒绝 patch、整包走回落短 TTL（叶城实测）。
    else if ((needPollutants || indexInjected) && hasUsableIndex) airQuality.metadata.temporarilyUnavailable = false;
    // 方案 A：国内 HJ6332012 有效时 isSignificant 固定 true（原厂紧凑横幅）。
    if (hasUsableIndex && airQuality.metadata.temporarilyUnavailable !== true && AirQuality.ScaleMatches(airQuality.scale, AirQuality.Config.Scales.HJ6332012.weatherKitScale.name)) airQuality.isSignificant = true;
    if (Console.logLevel === "DEBUG" || Console.logLevel === "ALL") Console.debug(`airQuality: ${JSON.stringify(airQuality, null, 2)}`);
    return airQuality;
}

async function InjectPollutants(Settings, enviroments) {
    Console.info("☑️ InjectPollutants");

    switch (Settings?.AirQuality?.Current?.Pollutants?.Provider) {
        case "QWeather": {
            // 和风→苹果原厂两层：和风不可用时不回落彩云，由 InjectAirQuality 保持原厂引用
            const currentAirQuality = await enviroments.qWeather.CurrentAirQuality(Settings?.AirQuality?.Current?.Index?.ForceCNPrimaryPollutants ?? true);
            Console.info("✅ InjectPollutants");
            return currentAirQuality;
        }
        case "ColorfulClouds":
        default: {
            // 显式按指数供应商传 useUsa，避免 CN 配置下默认美标校验误判不可用
            const useUsa = Settings?.AirQuality?.Current?.Index?.Provider === "ColorfulCloudsUS";
            const currentAirQuality = await enviroments.colorfulClouds.CurrentAirQuality(useUsa);
            Console.info("✅ InjectPollutants");
            return currentAirQuality;
        }
    }
}

/**
 * 注入空气质量数据
 * @param {any} airQuality - 空气质量数据对象
 * @param {import('./types').Settings} Settings - 设置对象
 * @param {any} enviroments - 环境变量
 * @returns {Promise<any>} 注入后的空气质量数据
 */
async function InjectIndex(airQuality, Settings, enviroments) {
    Console.info("☑️ InjectIndex");

    switch (Settings?.AirQuality?.Current?.Index?.Provider) {
        case "QWeather": {
            const currentAirQuality = await enviroments.qWeather.CurrentAirQuality(Settings.AirQuality.Current.Index.ForceCNPrimaryPollutants);
            Console.info("✅ InjectIndex");
            return currentAirQuality;
        }
        case "ColorfulCloudsUS":
        case "ColorfulCloudsCN": {
            const currentAirQuality = await enviroments.colorfulClouds.CurrentAirQuality(Settings.AirQuality.Current.Index.Provider === "ColorfulCloudsUS", Settings.AirQuality.Current.Index.ForceCNPrimaryPollutants);
            Console.info("✅ InjectIndex");
            return currentAirQuality;
        }
        case "Calculate":
        default: {
            const currentAirQuality = AirQuality.Pollutants2AQI(airQuality, Settings);
            Console.info("✅ InjectIndex");
            return currentAirQuality;
        }
        // TODO
        case "WAQI": {
            const { default: WAQI } = await import("../class/WAQI.mjs");
            const waqi = new WAQI(enviroments.waqiParameters, enviroments?.credentials?.waqiToken);
            if (enviroments?.credentials?.waqiToken ?? Settings?.API?.WAQI?.Token) {
                return await waqi.AQI2();
            } else {
                const Nearest = await waqi.Nearest();
                const Token = await waqi.Token(Nearest?.metadata?.stationId);
                const aqi = await waqi.AQI(Nearest?.metadata?.stationId, Token);

                return {
                    metadata: { ...Nearest?.metadata, ...aqi?.metadata },
                    ...Nearest,
                    ...aqi,
                };
            }
        }
    }
}

async function InjectComparison(airQuality, currentIndexProvider, Settings, Caches, enviroments, prefetchedYesterday) {
    Console.info("☑️ InjectComparison");

    const { UNKNOWN } = AirQuality.Config.CompareCategoryIndexes;

    /**
     * HJ 633—2012
     * [环境空气质量指数（AQI）技术规定（试行）_中华人民共和国生态环境部]{@link https://www.mee.gov.cn/ywgz/fgbz/bz/bzwb/jcffbz/201203/t20120302_224166.shtml}
     */
    const isHJ6332012 = (currentIndexProvider, currentScale, Settings) => {
        Console.info("☑️ isHJ6332012", `currentIndexProvider: ${currentIndexProvider}`);

        switch (currentIndexProvider) {
            case "Calculate": {
                Console.debug(`Settings?.AirQuality?.Calculate?.Algorithm: ${Settings?.AirQuality?.Calculate?.Algorithm}`);
                const result = Settings?.AirQuality?.Calculate?.Algorithm === "WAQI_InstantCast_CN";
                Console.info("✅ isHJ6332012", result);
                return result;
            }
            case "QWeather": {
                Console.info("✅ isHJ6332012", true);
                return true;
            }
            case "ColorfulCloudsCN": {
                Console.info("✅ isHJ6332012", true);
                return true;
            }
            case "WeatherKit": {
                const result = AirQuality.ScaleMatches(currentScale, AirQuality.Config.Scales.HJ6332012.weatherKitScale.name);
                Console.info("✅ isHJ6332012", result);
                return result;
            }
            default: {
                Console.info("✅ isHJ6332012", false);
                return false;
            }
        }
    };
    /**
     * EPA 454/B-18-007
     * [Technical Assistance Document for the Reporting of Daily Air Quality – the Air Quality Index (AQI)]{@link https://www.airnow.gov/sites/default/files/2020-05/aqi-technical-assistance-document-sept2018.pdf}
     */
    const isEPA454_B18007 = (currentIndexProvider, currentScale) => {
        Console.info("☑️ isEPA454_B18007", `currentIndexProvider: ${currentIndexProvider}`);

        switch (currentIndexProvider) {
            case "WAQI":
            case "ColorfulCloudsUS": {
                Console.info("✅ isEPA454_B18007", true);
                return true;
            }
            default: {
                Console.info("✅ isEPA454_B18007", false);
                return false;
            }
        }
    };

    const colorfulCloudsComparison = async (useUsa, currentCategoryIndex) => {
        Console.info("☑️ colorfulCloudsComparison", `currentCategoryIndex: ${currentCategoryIndex}`);
        // 当前等级缺失时昨日与今日并行拉取，省一个 RTT；若 Step2 已并行预热则直接复用同一 Promise。
        const yesterdayPromise =
            prefetchedYesterday?.provider === "ColorfulClouds" && prefetchedYesterday.useUsa === useUsa
                ? prefetchedYesterday.promise
                : enviroments.colorfulClouds.YesterdayAirQuality(useUsa);
        const [yesterdayAirQuality, colorfulCloudsCurrent] = currentCategoryIndex
            ? [await yesterdayPromise, undefined]
            : await Promise.all([yesterdayPromise, enviroments.colorfulClouds.CurrentAirQuality(useUsa)]);

        const getMetadata = (temporarilyUnavailable = false) => ({
            ...yesterdayAirQuality.metadata,
            providerName: `指数：${AirQuality.appendScaleToProviderName(yesterdayAirQuality)}`,
            temporarilyUnavailable,
        });

        if (!yesterdayAirQuality.metadata.temporarilyUnavailable) {
            if (currentCategoryIndex) {
                const comparisonAirQuality = {
                    ...yesterdayAirQuality,
                    metadata: getMetadata(false),
                    previousDayComparison: AirQuality.CompareCategoryIndexes(currentCategoryIndex, yesterdayAirQuality.categoryIndex),
                };
                Console.info("✅ colorfulCloudsComparison");
                return comparisonAirQuality;
            } else {
                if (!colorfulCloudsCurrent.metadata.temporarilyUnavailable) {
                    Console.debug(`colorfulCloudsCurrent?.index: ${colorfulCloudsCurrent?.index}`);
                    const comparisonAirQuality = {
                        ...yesterdayAirQuality,
                        metadata: getMetadata(false),
                        previousDayComparison: AirQuality.CompareCategoryIndexes(colorfulCloudsCurrent.categoryIndex, yesterdayAirQuality.categoryIndex),
                    };
                    Console.info("✅ colorfulCloudsComparison");
                    return comparisonAirQuality;
                }
            }
        }

        Console.warn("colorfulCloudsComparison", `无法从彩云天气获取${yesterdayAirQuality.metadata.temporarilyUnavailable ? "昨日" : "今日"}的空气质量数据`);
        return {
            ...yesterdayAirQuality,
            metadata: getMetadata(true),
            previousDayComparison: UNKNOWN,
        };
    };
    const qweatherComparison = async (currentCategoryIndex, pollutantsToAirQuality) => {
        Console.info("☑️ qweatherComparison", `currentCategoryIndex: ${currentCategoryIndex}`);
        const setQWeatherCache = qweatherCache => {
            if (enviroments.__injectBudget?.expired) return;
            const latest = Storage.getItem("@iRingo.WeatherKit.Caches") ?? {};
            Caches.qweather = qweatherCache;
            Storage.setItem("@iRingo.WeatherKit.Caches", { ...Caches, ...latest, qweather: qweatherCache });
        };

        const qweatherCurrentPromise = currentCategoryIndex
            ? Promise.resolve(undefined)
            : enviroments.qWeather.CurrentAirQuality(Settings?.AirQuality?.Current?.Index?.ForceCNPrimaryPollutants ?? true);
        qweatherCurrentPromise.catch(() => {});
        const yesterdayPromise =
            prefetchedYesterday?.provider === "QWeather"
                ? prefetchedYesterday.promise
                : typeof enviroments?.qWeather?.YesterdayAirQuality === "function"
                  ? QWeather.GetLocationsGrid(Caches?.qweather ?? Storage.getItem("@iRingo.WeatherKit.Caches")?.qweather, setQWeatherCache, enviroments.qWeather?.waitUntil).then(locationsGrid => {
                        const { latitude, longitude } = enviroments.qWeather;
                        const locationInfo = QWeather.GetLocationInfo(locationsGrid, latitude, longitude);
                        return enviroments.qWeather.YesterdayAirQuality(locationInfo);
                    })
                  : Promise.resolve({ metadata: { providerName: "和风天气", temporarilyUnavailable: true } });

        const [yesterdayQWeather, qweatherCurrent] = await Promise.all([
            yesterdayPromise,
            qweatherCurrentPromise,
        ]);

        const getMetadata = (indexProvider, temporarilyUnavailable = false) => ({
            ...yesterdayQWeather.metadata,
            providerName: `污染物：和风天气，指数：${indexProvider}`,
            temporarilyUnavailable,
        });

        if (!yesterdayQWeather.metadata.temporarilyUnavailable) {
            // IndexProvider 为 QWeather 时不传 pollutantsToAirQuality，必须先判类型再调用。
            const airQualityFromPollutants = typeof pollutantsToAirQuality === "function" ? pollutantsToAirQuality(yesterdayQWeather) : undefined;
            const yesterdayAirQuality = airQualityFromPollutants
                ? {
                      ...airQualityFromPollutants,
                      metadata: {
                          ...airQualityFromPollutants.metadata,
                          providerName: AirQuality.appendScaleToProviderName(airQualityFromPollutants, Settings),
                      },
                  }
                : {
                      ...yesterdayQWeather,
                      metadata: {
                          ...yesterdayQWeather.metadata,
                          providerName: AirQuality.appendScaleToProviderName(yesterdayQWeather),
                      },
                  };

            if (currentCategoryIndex) {
                const comparisonAirQuality = {
                    ...yesterdayQWeather,
                    metadata: getMetadata(yesterdayAirQuality.metadata.providerName, false),
                    previousDayComparison: AirQuality.CompareCategoryIndexes(currentCategoryIndex, yesterdayAirQuality.categoryIndex),
                };
                Console.info("✅ qweatherComparison");
                return comparisonAirQuality;
            } else {
                if (!qweatherCurrent.metadata.temporarilyUnavailable) {
                    Console.debug(`qweatherCurrent?.index: ${qweatherCurrent?.index}`);

                    const comparisonAirQuality = {
                        ...yesterdayQWeather,
                        metadata: getMetadata(yesterdayAirQuality.metadata.providerName, false),
                        previousDayComparison: AirQuality.CompareCategoryIndexes(qweatherCurrent.categoryIndex, yesterdayAirQuality.categoryIndex),
                    };
                    Console.info("✅ qweatherComparison");
                    return comparisonAirQuality;
                }
            }
        }

        Console.error("qweatherComparison", `无法从和风天气获取${yesterdayQWeather.metadata.temporarilyUnavailable ? "昨日" : "今日"}空气质量数据`);
        return {
            ...yesterdayQWeather,
            metadata: getMetadata(yesterdayQWeather.metadata.providerName, true),
            previousDayComparison: UNKNOWN,
        };
    };

    switch (Settings?.AirQuality?.Comparison?.Yesterday?.IndexProvider) {
        case "Calculate": {
            const algorithm = AirQuality.chooseAlogrithm(airQuality, Settings);
            const PollutantsProvider = Settings?.AirQuality?.Comparison?.Yesterday?.PollutantsProvider;
            Console.debug(`Settings?.AirQuality?.Comparison?.Yesterday?.PollutantsProvider: ${PollutantsProvider}`);

            if (algorithm !== "") {
                switch (PollutantsProvider) {
                    case "QWeather":
                    default: {
                        const pollutantsToAirQuality = airQuality => AirQuality.Pollutants2AQI(airQuality, Settings, { algorithm });
                        const comparisonAirQuality = await qweatherComparison(airQuality?.categoryIndex, pollutantsToAirQuality);
                        Console.info("✅ InjectComparison");
                        return comparisonAirQuality;
                    }
                }
            }

            Console.error("InjectComparison", "不支持今日空气质量的标准");
            return { metadata: { temporarilyUnavailable: true }, previousDayComparison: UNKNOWN };
        }
        case "QWeather": {
            const comparisonAirQuality = await qweatherComparison(isHJ6332012(currentIndexProvider, airQuality?.scale, Settings) ? airQuality?.categoryIndex : undefined);
            Console.info("✅ InjectComparison");
            return comparisonAirQuality;
        }
        case "ColorfulCloudsCN": {
            const comparisonAirQuality = await colorfulCloudsComparison(false, isHJ6332012(currentIndexProvider, airQuality?.scale, Settings) ? airQuality?.categoryIndex : undefined);
            Console.info("✅ InjectComparison");
            return comparisonAirQuality;
        }
        case "ColorfulCloudsUS":
        default: {
            const comparisonAirQuality = await colorfulCloudsComparison(true, isEPA454_B18007(currentIndexProvider, airQuality?.scale) ? airQuality?.categoryIndex : undefined);
            Console.info("✅ InjectComparison");
            return comparisonAirQuality;
        }
    }
}
