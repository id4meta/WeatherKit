import assert from "node:assert/strict";
import test from "node:test";
import { isInMainlandChina } from "../src/function/mainlandChinaFence.mjs";
import { resolveCountryForResponse } from "../src/process/Response.mjs";

test("isInMainlandChina matches Mainland cities, border cities, and coastal islands", () => {
    const insidePoints = [
        ["北京", 39.9042, 116.4074],
        ["上海人民广场", 31.2304, 121.4737],
        ["上海崇明岛", 31.6229, 121.3975],
        ["舟山定海", 30.0195, 122.1068],
        ["深圳福田", 22.5431, 114.0579],
        ["深圳蛇口", 22.4888, 113.9146],
        ["珠海拱北", 22.2233, 113.5535],
        ["珠海横琴", 22.1445, 113.5364],
        ["厦门思明", 24.4454, 118.0823],
        ["三亚市区", 18.2528, 109.5119],
        ["万宁市", 18.7952, 110.3897],
        ["青岛市区", 36.0671, 120.3826],
        ["丹东市区", 40.1273, 124.3849],
        ["瑞丽市区", 24.0128, 97.8518],
        ["喀什市区", 39.4677, 75.9898],
        ["漠河市区", 52.9718, 122.5362],
        ["北海涠洲岛", 21.0428, 109.118],
    ];
    for (const [name, lat, lon] of insidePoints) {
        assert.equal(isInMainlandChina(lat, lon), true, `expected ${name} to be inside Mainland China`);
    }
});

test("isInMainlandChina excludes HK/MO/TW and neighboring countries", () => {
    const outsidePoints = [
        ["金门", 24.4321, 118.3171],
        ["马祖", 26.1505, 119.9296],
        ["越南河内", 21.0285, 105.8542],
        ["韩国首尔", 37.5665, 126.978],
        ["日本冲绳那霸", 26.2124, 127.6809],
        ["日本福冈", 33.5902, 130.4017],
        ["蒙古乌兰巴托", 47.8864, 106.9057],
        ["俄罗斯海参崴", 43.1155, 131.8855],
    ];
    for (const [name, lat, lon] of outsidePoints) {
        assert.equal(isInMainlandChina(lat, lon), false, `expected ${name} to be outside Mainland China`);
    }
});

// 以下既有用例坐标为 WGS-84 口径，故不带 country 参数（带 country=CN 会按 GCJ-02 纠偏）。
test("resolveCountryForResponse 深港珠澳边界端到端判定", () => {
    const borderCases = [
        ["深圳蛇口", 22.4888, 113.9146, "CN"],
        ["深圳湾口岸", 22.5039, 113.9447, "CN"],
        ["深圳大梅沙", 22.6, 114.31, "CN"],
        ["香港流浮山", 22.4685, 113.9845, "HK"],
        ["香港屯门", 22.3908, 113.9725, "HK"],
        ["香港国际机场", 22.308, 113.9185, "HK"],
        ["香港中环", 22.2819, 114.1585, "HK"],
        ["珠海横琴中心", 22.1445, 113.5364, "CN"],
        ["珠海横琴口岸", 22.138, 113.5425, "CN"],
        ["珠海湾仔", 22.192, 113.524, "CN"],
        ["珠海拱北", 22.2233, 113.5535, "CN"],
        ["澳门关闸", 22.2155, 113.5495, "MO"],
        ["澳门半岛", 22.1987, 113.5439, "MO"],
        ["澳门氹仔", 22.1566, 113.5588, "MO"],
        ["澳门路环", 22.118, 113.562, "MO"],
        ["澳门国际机场", 22.1496, 113.5915, "MO"],
    ];
    for (const [name, lat, lon, expected] of borderCases) {
        const url = new URL(`https://weatherkit.apple.com/api/v3/weather/zh-CN/${lat}/${lon}`);
        assert.equal(resolveCountryForResponse(url, { latitude: lat, longitude: lon, country: "CN" }), expected, name);
    }
});

test("resolveCountryForResponse 深港沿河口岸深圳河折线判定", () => {
    const riverCases = [
        ["深圳蛇口", 22.4888, 113.9146, "CN"],
        ["深圳湾口岸", 22.5039, 113.9447, "CN"],
        ["福田保税区", 22.5144, 114.05593, "CN"],
        ["福田保税区南", 22.5085, 114.053, "CN"],
        ["福田口岸", 22.51842, 114.06406, "CN"],
        ["皇岗口岸", 22.52306, 114.06766, "CN"],
        ["罗湖口岸", 22.53108, 114.11331, "CN"],
        ["文锦渡口岸", 22.54305, 114.12687, "CN"],
        ["莲塘口岸", 22.55911, 114.15466, "CN"],
        ["沙头角口岸", 22.5521, 114.22294, "CN"],
        ["流浮山", 22.4685, 113.9845, "HK"],
        ["米埔", 22.495, 114.039, "HK"],
        ["落马洲站", 22.51459, 114.06618, "HK"],
        ["落马洲管制站", 22.5094, 114.07405, "HK"],
        ["落马洲", 22.515, 114.075, "HK"],
        ["罗湖站", 22.52887, 114.11314, "HK"],
        ["文锦渡管制站", 22.5374, 114.12875, "HK"],
        ["香园围口岸", 22.55174, 114.15384, "HK"],
        ["沙头角管制站", 22.54917, 114.22332, "HK"],
        ["吉澳", 22.548, 114.294, "HK"],
        ["东平洲", 22.543, 114.434, "HK"],
    ];
    for (const [name, lat, lon, expected] of riverCases) {
        const url = new URL(`https://weatherkit.apple.com/api/v3/weather/zh-CN/${lat}/${lon}`);
        assert.equal(resolveCountryForResponse(url, { latitude: lat, longitude: lon, country: "CN" }), expected, name);
    }
});

test("resolveCountryForResponse 全中国领土（岛屿海域）与邻国排除", () => {
const territoryCases = [
    // 沿海岛屿 -> CN
    { name: "平潭岛", lat: 25.503, lon: 119.791, expected: "CN" },
    { name: "莆田南日岛", lat: 25.23, lon: 119.51, expected: "CN" },
    { name: "南澳岛", lat: 23.421, lon: 117.022, expected: "CN" },
    { name: "涠洲岛", lat: 21.045, lon: 109.115, expected: "CN" },
    { name: "庙岛群岛", lat: 37.93, lon: 120.73, expected: "CN" },
    { name: "万山群岛", lat: 21.935, lon: 113.73, expected: "CN" },
    // 管辖海域与远海岛礁 -> CN
    { name: "渤海中部", lat: 38.5, lon: 119.8, expected: "CN" },
    { name: "黄海中国侧", lat: 35.5, lon: 122.5, expected: "CN" },
    { name: "东海中国侧", lat: 29.0, lon: 124.0, expected: "CN" },
    { name: "钓鱼岛", lat: 25.745, lon: 123.475, expected: "CN" },
    { name: "南中国海中部", lat: 15.0, lon: 114.0, expected: "CN" },
    { name: "西沙永兴岛", lat: 16.835, lon: 112.334, expected: "CN" },
    { name: "中沙黄岩岛", lat: 15.15, lon: 117.75, expected: "CN" },
    { name: "南沙永暑礁", lat: 9.55, lon: 112.89, expected: "CN" },
    { name: "曾母暗沙", lat: 3.97, lon: 112.27, expected: "CN" },
    { name: "北部湾中国侧", lat: 20.0, lon: 108.8, expected: "CN" },
    // 台湾省与金马排除
    { name: "澎湖马公", lat: 23.5711, lon: 119.5793, expected: "TW" },
    { name: "金门", lat: 24.44, lon: 118.38, expected: undefined },
    { name: "马祖", lat: 26.16, lon: 119.95, expected: undefined },
    // 周边邻国严格排除
    { name: "越南河内", lat: 21.0285, lon: 105.8542, expected: undefined },
    { name: "越南岘港", lat: 16.0544, lon: 108.2022, expected: undefined },
    { name: "越南芽庄", lat: 12.2388, lon: 109.1967, expected: undefined },
    { name: "菲律宾马尼拉", lat: 14.5995, lon: 120.9842, expected: undefined },
    { name: "菲律宾巴拉望", lat: 9.7392, lon: 118.7353, expected: undefined },
    { name: "马来西亚亚庇", lat: 5.9804, lon: 116.0735, expected: undefined },
    { name: "文莱", lat: 4.9031, lon: 114.9398, expected: undefined },
    { name: "印尼纳土纳群岛", lat: 3.95, lon: 108.2, expected: undefined },
    { name: "日本与那国岛", lat: 24.468, lon: 123.004, expected: undefined },
    { name: "日本石垣岛", lat: 24.34, lon: 124.155, expected: undefined },
    { name: "日本冲绳那霸", lat: 26.2124, lon: 127.6809, expected: undefined },
    { name: "韩国济州岛", lat: 33.4996, lon: 126.5312, expected: undefined },
    { name: "韩国首尔", lat: 37.5665, lon: 126.978, expected: undefined },
    { name: "朝鲜平壤", lat: 39.0392, lon: 125.7625, expected: undefined },
    { name: "俄罗斯海参崴", lat: 43.1155, lon: 131.8855, expected: undefined },
];

for (const { name, lat, lon, expected } of territoryCases) {
    const url = new URL(`https://weatherkit.apple.com/api/v3/weather/zh-CN/${lat}/${lon}`);
    const actual = resolveCountryForResponse(url, { latitude: lat, longitude: lon, country: "CN" });
    assert.strictEqual(actual, expected, `${name} (${lat}, ${lon}) expected ${expected}, got ${actual}`);
}
});

test("resolveCountryForResponse 厦门大嶝岛小嶝岛判 CN、金门判非 CN", () => {
    const cases = [
        ["厦门大嶝岛", 24.5390, 118.3710, "CN"],
        ["大嶝岛阳塘", 24.5370, 118.3450, "CN"],
        ["厦门翔安国际机场", 24.54557, 118.35807, "CN"],
        ["厦门小嶝岛", 24.55924, 118.38408, "CN"],
        ["金门马山观测所", 24.52914, 118.40872, undefined],
        ["小金门烈屿", 24.4350, 118.2470, undefined],
    ];
    for (const [name, lat, lon, expected] of cases) {
        const url = new URL(`https://weatherkit.apple.com/api/v3/weather/zh-CN/${lat}/${lon}`);
        assert.strictEqual(resolveCountryForResponse(url, { latitude: lat, longitude: lon, country: "CN" }), expected, name);
    }
});

test("resolveCountryForResponse country=CN 时 GCJ-02 纠偏后判定", () => {
    const cases = [
        ["罗湖边界深圳侧1", 22.5410, 114.1360, "CN"],
        ["罗湖边界深圳侧2", 22.5410, 114.1400, "CN"],
        ["罗湖边界深圳侧3", 22.5390, 114.1330, "CN"],
        ["罗湖边界深圳侧4", 22.5350, 114.1240, "CN"],
        ["横琴岛1", 22.1370, 113.5500, "CN"],
        ["横琴岛2", 22.1280, 113.5500, "CN"],
        ["横琴岛3", 22.1130, 113.5510, "CN"],
        ["拱北口岸北侧1", 22.2120, 113.5460, "CN"],
        ["拱北口岸北侧2", 22.2140, 113.5540, "CN"],
        ["厦门翔安大嶝岛", 24.5390, 118.3710, "CN"],
        ["大嶝岛阳塘", 24.5370, 118.3450, "CN"],
        // 以下 HK/MO 点为其 WGS-84 坐标换算的 GCJ-02 输入，纠偏后应回到原判定。
        ["香港落马洲站", 22.51188, 114.07130, "HK"],
        ["香港罗湖站", 22.52618, 114.11825, "HK"],
        ["澳门路环", 22.11506, 113.56705, "MO"],
        ["澳门氹仔", 22.15365, 113.56386, "MO"],
        ["澳门关闸", 22.21254, 113.55459, "MO"],
        ["小金门烈屿", 24.4350, 118.2470, undefined],
        ["金门马山观测所", 24.52914, 118.40872, undefined],
    ];
    for (const [name, lat, lon, expected] of cases) {
        const url = new URL(`https://weatherkit.apple.com/api/v3/weather/zh-CN/${lat}/${lon}?country=CN`);
        assert.strictEqual(resolveCountryForResponse(url, { latitude: lat, longitude: lon, country: "CN" }), expected, name);
    }
});

test("resolveCountryForResponse 澳门多边形十字门水道边界判定（country=CN，GCJ-02 输入）", () => {
    const cases = [
        ["珠海前山河湾仔侧", 22.2050, 113.5380, "CN"],
        ["横琴", 22.1430, 113.5490, "CN"],
        ["拱北", 22.2140, 113.5540, "CN"],
        ["澳门妈阁西湾", 22.1820, 113.5350, "MO"],
        ["澳门氹仔西缘", 22.1590, 113.5480, "MO"],
        ["澳门氹仔西缘2", 22.1570, 113.5490, "MO"],
        ["澳门关闸", 22.2130, 113.5510, "MO"],
    ];
    for (const [name, lat, lon, expected] of cases) {
        const url = new URL(`https://weatherkit.apple.com/api/v3/weather/zh-CN/${lat}/${lon}?country=CN`);
        assert.strictEqual(resolveCountryForResponse(url, { latitude: lat, longitude: lon, country: "CN" }), expected, name);
    }
});
