import { isInMainlandChina } from "./mainlandChinaFence.mjs";

// 轻量国家判定：供 Request/Hono 在不加载响应改写模块时复用同一口径。
/**
 * 当请求 URL 缺失 country 查询参数（如美区设置下的小组件请求）时，
 * 按国内经纬度兜底推断国家代码，避免将国内坐标误判为国外（Issue #100）。
 * 显式传入的非 CN 国家码（如 country=US、country=JP）始终原样返回；
 * 显式传入 country=CN（国行设备）时仍先按收紧矩形判定港澳台，
 * 大陆矩形内保持 CN，大陆矩形外（海域）返回 undefined（第 36 轮海洋守卫）。
 * @param {URL} url - 请求 URL 对象
 * @param {{ country?: string, latitude?: string | number, longitude?: string | number }} parameters - parseWeatherKitURL 解析结果
 * @returns {string | undefined}
 */
export function resolveCountryForResponse(url, parameters) {
    const explicitCountry = url?.searchParams?.get("country")?.trim().toUpperCase();
    if (explicitCountry && explicitCountry !== "CN") return explicitCountry;
    const hasLatitude = parameters?.latitude !== undefined && parameters?.latitude !== null && parameters?.latitude !== "";
    const hasLongitude = parameters?.longitude !== undefined && parameters?.longitude !== null && parameters?.longitude !== "";
    const lat = hasLatitude ? Number(parameters.latitude) : NaN;
    const lon = hasLongitude ? Number(parameters.longitude) : NaN;
    const coordsValid = Number.isFinite(lat) && lat >= -90 && lat <= 90 && Number.isFinite(lon) && lon >= -180 && lon <= 180;
    if (coordsValid) {
        // 香港扣除西北角（深圳蛇口/深圳湾口岸）；澳门拆半岛与氹仔/路环双子矩形（释放横琴/湾仔）。
        if (lat >= 22.15 && lat <= 22.50 && lon >= 113.83 && lon <= 114.44 && !(lat >= 22.47 && lon <= 113.96)) return "HK";
        if ((lat >= 22.18 && lat <= 22.216 && lon >= 113.53 && lon <= 113.575) || (lat >= 22.105 && lat < 22.18 && lon >= 113.548 && lon <= 113.60)) return "MO";
        if (
            (lat >= 21.85 && lat <= 25.35 && lon >= 119.95 && lon <= 122.05) ||
            (lat >= 23.15 && lat <= 23.85 && lon >= 119.25 && lon <= 119.75)
        ) return "TW";
        if (isInMainlandChina(lat, lon)) return "CN";
        if (parameters?.country === "CN" || explicitCountry === "CN") return undefined;
    }
    // 坐标非法且显式 country=CN 时 fail-closed，不按 CN 注入。
    if (explicitCountry === "CN") return undefined;
    return parameters?.country;
}
