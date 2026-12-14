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

test("isInMainlandChina excludes HK/MO/TW, open seas, and neighboring countries", () => {
    const outsidePoints = [
        ["香港中环", 22.2819, 114.1588],
        ["澳门半岛", 22.1987, 113.5439],
        ["澳门氹仔", 22.1566, 113.5588],
        ["台北", 25.033, 121.5654],
        ["金门", 24.4321, 118.3171],
        ["马祖", 26.1505, 119.9296],
        ["南中国海中部", 15.0, 114.0],
        ["南海北部", 19.5, 115.0],
        ["东海", 29.0, 125.0],
        ["黄海", 35.0, 123.0],
        ["台湾海峡中线", 24.0, 119.5],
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
        const url = new URL(`https://weatherkit.apple.com/api/v3/weather/zh-CN/${lat}/${lon}?country=CN`);
        assert.equal(resolveCountryForResponse(url, { latitude: lat, longitude: lon, country: "CN" }), expected, name);
    }
});
