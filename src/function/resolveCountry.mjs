import { isInMainlandChina } from "./mainlandChinaFence.mjs";

// 香港北界深圳河折线（WGS-84，按经度严格升序）：折线以南判香港，
// 以北落入大陆围栏判 CN，解决落马洲及深港沿河口岸的归属判定。
const HK_NORTH_BORDER = [
    [113.83, 22.47],
    [113.95, 22.45],
    [113.972, 22.4593],
    [113.982, 22.475],
    [113.996, 22.4938],
    [114.016, 22.4835],
    [114.024, 22.5057],
    [114.054, 22.5031],
    [114.064, 22.5165],
    [114.072, 22.5181],
    [114.078, 22.5154],
    [114.09, 22.5367],
    [114.108, 22.5354],
    [114.112, 22.5297],
    [114.13, 22.5415],
    [114.148, 22.5418],
    [114.152, 22.5544],
    [114.16, 22.561],
    [114.218, 22.5558],
    [114.226, 22.5479],
    [114.292, 22.5554],
    [114.44, 22.55],
];

function getHkNorthLat(lon) {
    if (lon <= HK_NORTH_BORDER[0][0]) return HK_NORTH_BORDER[0][1];
    for (let i = 0; i < HK_NORTH_BORDER.length - 1; i++) {
        const [lon1, lat1] = HK_NORTH_BORDER[i];
        const [lon2, lat2] = HK_NORTH_BORDER[i + 1];
        if (lon <= lon2) {
            return lat1 + ((lat2 - lat1) * (lon - lon1)) / (lon2 - lon1);
        }
    }
    return HK_NORTH_BORDER[HK_NORTH_BORDER.length - 1][1];
}

function isInHongKong(lat, lon) {
    return lat >= 22.15 && lat <= 22.565 && lon >= 113.83 && lon <= 114.44 && lat <= getHkNorthLat(lon);
}

// 轻量国家判定：供 Request/Hono 在不加载响应改写模块时复用同一口径。
/**
 * 当请求 URL 缺失 country 查询参数（如美区设置下的小组件请求）时，
 * 按国内经纬度兜底推断国家代码，避免将国内坐标误判为国外（Issue #100）。
 * 显式传入的非 CN 国家码（如 country=US、country=JP）始终原样返回；
 * 显式传入 country=CN（国行设备）时仍先按港澳台边界判定港澳台，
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
        // 香港按深圳河折线判定北界；澳门拆半岛与氹仔/路环双子矩形（释放横琴/湾仔）。
        if (isInHongKong(lat, lon)) return "HK";
        if ((lat >= 22.18 && lat <= 22.216 && lon >= 113.53 && lon <= 113.575) || (lat >= 22.105 && lat < 22.18 && lon >= 113.548 && lon <= 113.60)) return "MO";
        if (
            (lat >= 21.85 && lat <= 25.35 && lon >= 119.95 && lon <= 122.05) ||
            (lat >= 23.15 && lat <= 23.85 && lon >= 119.25 && lon <= 119.75)
        ) return "TW";
        if (isInMainlandChina(lat, lon)) return "CN";
        // 厦门翔安大嶝岛/小嶝岛补丁：下界 24.533 位于金门最北端与大嶝岛南缘之间海峡中线，不误伤金门。
        if (lat >= 24.533 && lat <= 24.58 && lon >= 118.31 && lon <= 118.42) return "CN";
        if (parameters?.country === "CN" || explicitCountry === "CN") return undefined;
    }
    // 坐标非法且显式 country=CN 时 fail-closed，不按 CN 注入。
    if (explicitCountry === "CN") return undefined;
    return parameters?.country;
}
