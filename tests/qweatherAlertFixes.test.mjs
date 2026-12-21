import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import QWeather from "../src/class/QWeather.mjs";
import WeatherAlerts from "../src/class/WeatherAlerts.mjs";

beforeEach(() => {
    QWeather.clearAlertPageL1Cache();
    QWeather.clearWeatherAlertCache();
});

const pageHtml = (headline, { className = "", issue = "2026-08-12T17:50:00+08:00", extra = "", issueLabel = "发布日期" } = {}) => `
    <h1 class="c-submenu__location">某市</h1>
    <div class="c-city-warning-events ${className}">
        <h3>${headline}</h3>
        <p>${issueLabel}：${issue}</p>
        <p class="warning-events__txt">预警正文。</p>
        ${extra}
    </div>
    <div class="c-city-warning-around"></div>`;

test("P0-3 same-area alerts do not cross-match by area score or index", () => {
    const appleAlerts = [
        { areaId: "101", areaName: "某市", description: "暴雨红色预警", phenomenon: "Other", severity: "EXTREME", importance: "HIGH" },
        { areaId: "101", areaName: "某市", description: "大风蓝色预警", phenomenon: "Other", severity: "MINOR", importance: "LOW" },
    ];
    // Source order is reversed relative to Apple order.
    const sourceAlerts = [
        { areaId: "101", areaName: "某市", description: "某市气象台发布大风蓝色预警", eventName: "大风蓝色预警", guidelines: [], severity: "minor", token: "wind" },
        { areaId: "101", areaName: "某市", description: "某市气象台发布暴雨红色预警", eventName: "暴雨红色预警", guidelines: [], severity: "extreme", token: "rain" },
    ];
    WeatherAlerts.mergeAlerts(appleAlerts, sourceAlerts);
    assert.equal(appleAlerts[0].token, "rain");
    assert.equal(appleAlerts[1].token, "wind");

    // Same area + same index but no event evidence: no fill at all.
    const unmatched = [{ areaId: "101", areaName: "某市", description: "Other", phenomenon: "Other", importance: "HIGH" }];
    WeatherAlerts.mergeAlerts(unmatched, [
        { areaId: "101", areaName: "某市", description: "某市气象台发布大风蓝色预警", eventName: "大风蓝色预警", guidelines: [], severity: "minor", token: "wind" },
    ]);
    assert.equal(unmatched[0].description, "Other");
    assert.equal("token" in unmatched[0], false);
});

test("P0-3 Build keeps attributionURL empty and single three-segment message", () => {
    const [alert] = WeatherAlerts.Build(
        {
            areaName: "某市",
            source: "某市气象台",
            alerts: [
                {
                    description: "某市气象台发布暴雨红色预警",
                    eventName: "暴雨红色预警",
                    message: "正文。",
                    standard: "标准。",
                    guidelines: ["注意防范。"],
                    severity: "extreme",
                    issuedTime: "2026-08-12T09:50:00.000Z",
                    reportedAt: "2026-08-12T09:50:00.000Z",
                },
            ],
        },
        { attributionUrl: "https://example.com/source", identifier: "city-101", language: "zh-CN", countryCode: "CN" },
    );
    assert.equal(alert.attributionURL, "");
    assert.equal(alert.messages.length, 1);
    assert.equal(alert.messages[0].text, "正文。\n\n标准。\n\n注意防范。");
});

test("P0-3 unknown severity does not overwrite importance", () => {
    const appleAlerts = [{ description: "暴雨", phenomenon: "Other", severity: "EXTREME", importance: "HIGH" }];
    WeatherAlerts.mergeAlerts(appleAlerts, [{ description: "某台发布暴雨预警", eventName: "暴雨", guidelines: [], severity: "unknown" }]);
    assert.equal(appleAlerts[0].importance, "HIGH");
    assert.equal(appleAlerts[0].severity, "EXTREME");

    const build = severity =>
        WeatherAlerts.Build(
            {
                areaName: "某市",
                source: "某台",
                alerts: [{ description: "某台发布暴雨预警", message: "正文。", standard: "", guidelines: [], severity, issuedTime: "2026-08-12T09:50:00.000Z", reportedAt: "2026-08-12T09:50:00.000Z" }],
            },
            { attributionUrl: "https://example.com", identifier: "city-101", language: "zh-CN", countryCode: "CN" },
        )[0];
    assert.equal("importance" in build("unknown"), false);
    assert.equal(build("moderate").importance, "normal");
    assert.equal(build("minor").importance, "low");
});

test("P0-5(4) FetchWeatherAlertPage tolerates missing ok and mixed-case Content-Type", async () => {
    const originalFetch = globalThis.fetch;
    const originalCaches = globalThis.caches;
    globalThis.caches = undefined;
    const fakeResponse = ({ status, ok, contentType = "text/html; charset=utf-8", body = pageHtml("某台发布暴雨橙色预警") }) => ({
        status,
        ok,
        headers: {
            entries: () => [["CoNtEnT-TyPe", contentType]],
            get: name => (String(name).toLowerCase() === "content-type" ? contentType : null),
        },
        text: async () => body,
        arrayBuffer: async () => new TextEncoder().encode(body).buffer,
    });
    try {
        globalThis.fetch = async () => fakeResponse({ status: 200, ok: undefined });
        assert.equal((await QWeather.FetchWeatherAlertPage("citya-101", "zh-CN", {})).alerts.length, 1);

        globalThis.fetch = async () => fakeResponse({ status: 500, ok: undefined });
        assert.deepEqual(await QWeather.FetchWeatherAlertPage("cityb-102", "zh-CN", {}), { alerts: [], areaName: "", source: "QWeather" });

        globalThis.fetch = async () => fakeResponse({ status: 200, ok: false });
        assert.equal((await QWeather.FetchWeatherAlertPage("cityc-103", "zh-CN", {})).alerts.length, 0);

        globalThis.fetch = async () => fakeResponse({ status: 200, ok: undefined, contentType: "application/json" });
        assert.equal((await QWeather.FetchWeatherAlertPage("cityd-104", "zh-CN", {})).alerts.length, 0);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.caches = originalCaches;
    }
});

test("P1-9 nested divs do not truncate standard or guidelines", () => {
    const extracted = QWeather.ExtractWeatherAlertPage(
        pageHtml("某台变更暴雨橙色预警", {
            extra: `<div class="warning-explain"><div class="inner"><h4>标准</h4></div><p>标准正文。</p></div>
                    <div class="warning-defense__txt"><div><p>1. 第一条。</p></div><p>2. 第二条。</p></div>`,
        }),
    );
    assert.equal(extracted.alerts[0].standard, "标准正文。");
    assert.deepEqual(extracted.alerts[0].guidelines, ["第一条。", "第二条。"]);
});

test("P1-9 issue text accepts multi-space, slash dates and traditional label", () => {
    for (const [issue, issueLabel] of [
        ["2026/08/12   17:50:00", "发布日期"],
        ["2026-08-12  17:50", "發布日期"],
        ["2026.08.12 17:50:00+08:00", "发布日期"],
    ]) {
        const extracted = QWeather.ExtractWeatherAlertPage(pageHtml("某台发布暴雨橙色预警", { issue, issueLabel }));
        assert.equal(extracted.alerts[0].issuedTime, "2026-08-12T09:50:00.000Z", issue);
    }
});

test("P1-9 traditional and black/white severity levels", () => {
    const cases = [
        ["香港天文台發布暴雨黑色警告", "extreme"],
        ["某台發布暴雨紅色預警", "extreme"],
        ["某台發布大風黃色預警", "moderate"],
        ["某台發布大風藍色預警", "minor"],
        ["广东某台发布台风白色预警", "minor"],
        ["某台发布暴雨黑色预警", "extreme"],
    ];
    for (const [headline, severity] of cases) {
        assert.equal(QWeather.ExtractWeatherAlertPage(pageHtml(headline)).alerts[0].severity, severity, headline);
    }
    assert.equal(QWeather.ExtractWeatherAlertPage(pageHtml("某台发布暴雨预警", { className: "warning--black" })).alerts[0].severity, "extreme");
    assert.equal(QWeather.ExtractWeatherAlertPage(pageHtml("某台发布台风预警", { className: "warning--white" })).alerts[0].severity, "minor");
});

test("P1-9 headline verbs 更新/变更/發布/變更 and bounded English CAP pattern", () => {
    const cases = [
        ["天津市气象台更新雷雨大风蓝色预警", "雷雨大风蓝色预警", "天津市气象台"],
        ["江西省气象台2026年08月13日20时45分变更暴雨橙色预警", "暴雨橙色预警", "江西省气象台"],
        ["某台發布暴雨紅色預警", "暴雨紅色預警", "某台"],
        ["某台變更暴雨橙色預警", "暴雨橙色預警", "某台"],
        ["南京市气象台继续发布高温橙色预警信号。", "高温橙色预警信号。", "南京市气象台"],
        ["Coastal Flood Advisory issued August 9 at 9:43PM PDT until August 13 at 2:00AM PDT by NWS San Francisco CA", "Coastal Flood Advisory", "NWS San Francisco CA"],
    ];
    for (const [headline, eventName, source] of cases) {
        const alert = QWeather.ExtractWeatherAlertPage(pageHtml(headline)).alerts[0];
        assert.equal(alert.eventName, eventName, headline);
        assert.equal(alert.source, source, headline);
    }
    // Long headline with "issued" but no "by" must not be treated as CAP issuer form.
    const longHeadline = `Flood Warning issued ${"for the river basin and surrounding low lying areas ".repeat(10)}until further notice`;
    const alert = QWeather.ExtractWeatherAlertPage(pageHtml(longHeadline)).alerts[0];
    assert.notEqual(alert.source, "until further notice");
});

test("P1-9 WeatherAlert checks status before JSON.parse", async () => {
    const originalFetch = globalThis.fetch;
    const validBody = JSON.stringify({ metadata: {}, alerts: [] });
    const fakeResponse = ({ status, ok, body }) => ({
        status,
        ok,
        headers: { entries: () => [["content-type", "application/json"]] },
        text: async () => body,
    });
    const provider = () => new QWeather({ country: "CN", language: "zh-CN", latitude: "32.115", longitude: "118.814" }, "test-token");
    try {
        // Non-2xx with a parseable body must still fail; non-JSON error body must not throw.
        globalThis.fetch = async () => fakeResponse({ status: 500, ok: undefined, body: validBody });
        assert.deepEqual((await provider().WeatherAlert()).alerts, []);
        globalThis.fetch = async () => fakeResponse({ status: 503, ok: undefined, body: "<html>error</html>" });
        assert.deepEqual((await provider().WeatherAlert()).alerts, []);
        globalThis.fetch = async () => fakeResponse({ status: 200, ok: false, body: validBody });
        assert.deepEqual((await provider().WeatherAlert()).alerts, []);
        // Missing ok with 2xx parses normally.
        globalThis.fetch = async () => fakeResponse({ status: 200, ok: undefined, body: validBody });
        assert.deepEqual((await provider().WeatherAlert()).alerts, []);
        assert.equal((await provider().WeatherAlert()).source, "国家预警信息发布中心");
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("P1 synonym canonical event matches Thunder Gust to 雷雨大风 without cross-matching 雷电", () => {
    const appleAlerts = [
        { areaName: "广州市", description: "Thunder Gust", phenomenon: "Other", severity: "MODERATE" },
        { areaName: "广州市", description: "Lightning", phenomenon: "Other", severity: "MODERATE" },
    ];
    WeatherAlerts.mergeAlerts(appleAlerts, [
        { areaName: "广州市", description: "广州市气象台发布雷电黄色预警信号", eventName: "雷电", guidelines: [], severity: "moderate", token: "lightning" },
        { areaName: "广州市", description: "广州市气象台发布雷雨大风黄色预警信号", eventName: "雷雨大风", guidelines: [], severity: "moderate", token: "thunder-gale" },
    ]);
    assert.equal(appleAlerts[0].token, "thunder-gale");
    assert.equal(appleAlerts[1].token, "lightning");
});

test("P2 pure cancellation alerts are filtered while partial cancellation is kept", async () => {
    const originalFetch = globalThis.fetch;
    const base = { issuedTime: "2026-08-12T09:50:00+08:00", senderName: "北京市气象台", areaName: "北京市", eventType: { name: "大风", code: 1001 }, severity: "minor" };
    const bodies = [
        { metadata: {}, alerts: [{ ...base, status: "Cancel", headline: "北京市气象台解除大风蓝色预警信号", description: "解除。" }] },
        { metadata: {}, alerts: [{ ...base, headline: "北京市气象台解除大风蓝色预警信号", description: "解除。" }] },
        { metadata: {}, alerts: [{ ...base, headline: "北京市气象台部分解除大风蓝色预警信号，仍维持部分区域", description: "部分解除，继续发布。" }] },
        { metadata: {}, alerts: [{ ...base, status: "Cancel", headline: "北京市气象台变更大风预警", description: "部分区域解除，其余继续发布。" }] },
    ];
    try {
        for (const [index, body] of bodies.entries()) {
            globalThis.fetch = async () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
            const provider = new QWeather({ country: "CN", language: "zh-CN", latitude: `39.9${index}`, longitude: "116.40" }, "test-token");
            const result = await provider.WeatherAlert();
            assert.equal(result.alerts.length, index < 2 ? 0 : 1);
        }
    } finally {
        globalThis.fetch = originalFetch;
    }
});
