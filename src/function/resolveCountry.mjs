import { isInMainlandChina } from "./mainlandChinaFence.mjs";

// 香港北界深圳河折线（WGS-84，23 顶点，按经度严格升序）：折线以南判香港，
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
    [114.18, 22.5547],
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

// GCJ-02 -> WGS-84 精确反算（标准迭代 3 次，误差 < 1e-8 度）。
// country=CN 时苹果天气发送 GCJ-02 坐标，围栏为 WGS-84 口径，判定前须纠偏；
// 仅用于围栏判定，不修改发往彩云的原始请求参数。
const GCJ_A = 6378245.0;
const GCJ_EE = 0.00669342162296594323;
function gcjTransformLat(x, y) {
    let ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
    ret += ((20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0) / 3.0;
    ret += ((20.0 * Math.sin(y * Math.PI) + 40.0 * Math.sin((y / 3.0) * Math.PI)) * 2.0) / 3.0;
    ret += ((160.0 * Math.sin((y / 12.0) * Math.PI) + 320.0 * Math.sin((y * Math.PI) / 30.0)) * 2.0) / 3.0;
    return ret;
}
function gcjTransformLon(x, y) {
    let ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
    ret += ((20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0) / 3.0;
    ret += ((20.0 * Math.sin(x * Math.PI) + 40.0 * Math.sin((x / 3.0) * Math.PI)) * 2.0) / 3.0;
    ret += ((150.0 * Math.sin((x / 12.0) * Math.PI) + 300.0 * Math.sin((x / 30.0) * Math.PI)) * 2.0) / 3.0;
    return ret;
}
function wgs84ToGcj02(lat, lon) {
    let dLat = gcjTransformLat(lon - 105.0, lat - 35.0);
    let dLon = gcjTransformLon(lon - 105.0, lat - 35.0);
    const radLat = (lat / 180.0) * Math.PI;
    let magic = Math.sin(radLat);
    magic = 1 - GCJ_EE * magic * magic;
    const sqrtMagic = Math.sqrt(magic);
    dLat = (dLat * 180.0) / (((GCJ_A * (1 - GCJ_EE)) / (magic * sqrtMagic)) * Math.PI);
    dLon = (dLon * 180.0) / ((GCJ_A / sqrtMagic) * Math.cos(radLat) * Math.PI);
    return [lat + dLat, lon + dLon];
}
function gcj02ToWgs84(lat, lon) {
    if (lon < 72.004 || lon > 137.8347 || lat < 0.8293 || lat > 55.8271) return [lat, lon];
    let [wgsLat, wgsLon] = [lat, lon];
    for (let i = 0; i < 3; i++) {
        const [gcjLat, gcjLon] = wgs84ToGcj02(wgsLat, wgsLon);
        wgsLat += lat - gcjLat;
        wgsLon += lon - gcjLon;
    }
    return [wgsLat, wgsLon];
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
        // country=CN 时坐标为 GCJ-02，先反算 WGS-84 再判定；无 country 时原样判定。
        const [evalLat, evalLon] = explicitCountry === "CN" ? gcj02ToWgs84(lat, lon) : [lat, lon];
        // 香港按深圳河折线判定北界；澳门拆半岛与氹仔/路环双子矩形（释放横琴/湾仔），
        // 半岛北界按鸭涌河细分：西段上限 22.212、东段保持 22.216。
        if (isInHongKong(evalLat, evalLon)) return "HK";
        if ((evalLat >= 22.18 && evalLat <= (evalLon < 113.545 ? 22.212 : 22.216) && evalLon >= 113.53 && evalLon <= 113.575) || (evalLat >= 22.105 && evalLat < 22.18 && evalLon >= 113.548 && evalLon <= 113.60)) return "MO";
        if (
            (evalLat >= 21.85 && evalLat <= 25.35 && evalLon >= 119.95 && evalLon <= 122.05) ||
            (evalLat >= 23.15 && evalLat <= 23.85 && evalLon >= 119.25 && evalLon <= 119.75)
        ) return "TW";
        // 厦门翔安大嶝岛/小嶝岛补丁：下界 24.533 位于金门最北端与大嶝岛南缘之间海峡中线，不误伤金门。
        if (evalLat >= 24.533 && evalLat <= 24.58 && evalLon >= 118.31 && evalLon <= 118.42) return "CN";
        if (isInMainlandChina(evalLat, evalLon)) return "CN";
        if (parameters?.country === "CN" || explicitCountry === "CN") return undefined;
    }
    // 坐标非法且显式 country=CN 时 fail-closed，不按 CN 注入。
    if (explicitCountry === "CN") return undefined;
    return parameters?.country;
}
