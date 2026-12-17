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

// 澳门官方多边形（WGS-84，84 顶点，[lon, lat]）：沿十字门水道切分珠海湾仔/横琴与澳门妈阁/氹仔西缘。
const MO_POLYGONS = [
    [[113.54883,22.12814],[113.5483,22.11558],[113.54936,22.11023],[113.55457,22.10914],[113.55598,22.10914],[113.57129,22.1111],[113.57392,22.11189],[113.57516,22.11265],[113.59255,22.12809],[113.59867,22.13535],[113.59886,22.13584],[113.59693,22.14109],[113.58807,22.16527],[113.5816,22.17715],[113.57699,22.18563],[113.57065,22.19725],[113.57043,22.20277],[113.56865,22.20857],[113.56257,22.21208],[113.56228,22.21222],[113.55203,22.216],[113.55092,22.21542],[113.55078,22.21552],[113.55072,22.21566],[113.55085,22.21703],[113.55,22.21693],[113.54965,22.21673],[113.5492,22.21661],[113.54875,22.21661],[113.54833,22.21673],[113.54771,22.21666],[113.54763,22.21656],[113.54704,22.21678],[113.54548,22.21681],[113.54519,22.21692],[113.54435,22.21695],[113.54339,22.21631],[113.54246,22.21443],[113.54241,22.21428],[113.54201,22.21369],[113.54195,22.21367],[113.54171,22.21323],[113.54153,22.21332],[113.54133,22.21308],[113.54118,22.21302],[113.5409,22.21303],[113.53814,22.21364],[113.53633,22.21363],[113.5357,22.21356],[113.53544,22.21347],[113.53494,22.21352],[113.53308,22.2123],[113.53397,22.20964],[113.53465,22.20736],[113.53539,22.20669],[113.5355,22.20479],[113.53564,22.2023],[113.53441,22.19758],[113.53361,22.1945],[113.52922,22.18853],[113.53019,22.18791],[113.52916,22.18655],[113.52836,22.1845],[113.52816,22.18217],[113.52942,22.177],[113.53058,22.17544],[113.53197,22.1733],[113.53214,22.17208],[113.53586,22.16448],[113.53953,22.157],[113.54398,22.15216],[113.54525,22.15077],[113.54955,22.14536],[113.54883,22.12814]],
    [[113.58147,22.20406],[113.57111,22.20403],[113.571,22.20306],[113.571,22.19748],[113.57131,22.19683],[113.57196,22.19642],[113.57894,22.19628],[113.58116,22.19779],[113.58147,22.19861],[113.58147,22.20406]]
];

function isInMacau(lat, lon) {
    if (lat < 22.105 || lat > 22.218 || lon < 113.527 || lon > 113.600) return false;
    for (const polygon of MO_POLYGONS) {
        let inside = false;
        for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
            const [xi, yi] = polygon[i];
            const [xj, yj] = polygon[j];
            if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
        }
        if (inside) return true;
    }
    return false;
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
        // 香港按深圳河折线判定北界；澳门按官方多边形判定（释放横琴/湾仔）。
        if (isInHongKong(evalLat, evalLon)) return "HK";
        if (isInMacau(evalLat, evalLon)) return "MO";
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
