import database from "./database.mjs";

// 凭据解析单点：运行时环境变量优先，其次 Settings.API，最后回退 database 默认值。
// 默认值只保留在 database.mjs 一处，本文件不复制任何凭据字面量。
const DEFAULT_API = database?.WeatherKit?.Settings?.API ?? {};
const DEFAULT_QWEATHER_HOST = "devapi.qweather.com";
const QWEATHER_HOST_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:qweather\.com|qweatherapi\.com)$/i;

const readEnvString = (runtimeEnv, key) => {
    const value = runtimeEnv?.[key] ?? globalThis.process?.env?.[key];
    return typeof value === "string" ? value.trim() : "";
};

const cleanString = value => (typeof value === "string" ? value.trim() : value == null ? "" : String(value).trim());

export function sanitizeQWeatherHost(host, fallback = DEFAULT_QWEATHER_HOST) {
    const cleaned = cleanString(host)
        .replace(/^https?:\/\//i, "")
        .replace(/\/+$/, "");
    return QWEATHER_HOST_PATTERN.test(cleaned) ? cleaned : fallback;
}

export function resolveCredentials(Settings, runtimeEnv = undefined) {
    return {
        caiyunToken: readEnvString(runtimeEnv, "CAIYUN_TOKEN") || cleanString(Settings?.API?.ColorfulClouds?.Token) || cleanString(DEFAULT_API?.ColorfulClouds?.Token) || null,
        qweatherToken: readEnvString(runtimeEnv, "QWEATHER_TOKEN") || cleanString(Settings?.API?.QWeather?.Token) || cleanString(DEFAULT_API?.QWeather?.Token) || null,
        qweatherHost: sanitizeQWeatherHost(readEnvString(runtimeEnv, "QWEATHER_HOST") || Settings?.API?.QWeather?.Host || DEFAULT_API?.QWeather?.Host),
        waqiToken: readEnvString(runtimeEnv, "WAQI_TOKEN") || cleanString(Settings?.API?.WAQI?.Token) || null,
    };
}
