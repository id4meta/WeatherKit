// 共享访问控制：Pages 中间件与 Hono 入口（Workers/Vercel 形态）共用同一判定，
// 避免鉴权只存在于 Pages 专属中间件时其他入口裸奔。
const ALLOWED_PATHS = [
    "/api/v1/availability/",
    "/api/v1/airQualityScale/",
    "/api/v2/weather/",
    "/api/v3/weather/",
    "/weatherkit.apple.com/api/v1/availability/",
    "/weatherkit.apple.com/api/v1/airQualityScale/",
    "/weatherkit.apple.com/api/v2/weather/",
    "/weatherkit.apple.com/api/v3/weather/",
];
const ALERTS_PATHS = new Set(["/api/v1/weatherAlerts", "/weatherkit.apple.com/api/v1/weatherAlerts"]);
const APPLE_UA_PATTERN = /(Weather|weatherd|CFNetwork|Darwin)/i;
const ALERTS_WEBVIEW_UA_PATTERN = /AppleWebKit/i;
const ALERTS_ORIGIN = "https://weatherkit.apple.com";
const TEXT_ENCODER = new TextEncoder();

async function timingSafeEqualString(a, b) {
    // 先哈希为定长摘要再恒时比较，避免长度差异形成侧信道。
    const subtle = globalThis.crypto?.subtle;
    if (typeof subtle?.digest === "function") {
        const [digestA, digestB] = await Promise.all([subtle.digest("SHA-256", TEXT_ENCODER.encode(a)), subtle.digest("SHA-256", TEXT_ENCODER.encode(b))]);
        const bytesA = new Uint8Array(digestA);
        const bytesB = new Uint8Array(digestB);
        if (typeof subtle.timingSafeEqual === "function") return subtle.timingSafeEqual(bytesA, bytesB);
        let diff = 0;
        for (let i = 0; i < bytesA.byteLength; i++) diff |= bytesA[i] ^ bytesB[i];
        return diff === 0;
    }
    const bytesA = TEXT_ENCODER.encode(a);
    const bytesB = TEXT_ENCODER.encode(b);
    let diff = bytesA.byteLength ^ bytesB.byteLength;
    const length = Math.max(bytesA.byteLength, bytesB.byteLength);
    for (let i = 0; i < length; i++) diff |= (bytesA[i] ?? 0) ^ (bytesB[i] ?? 0);
    return diff === 0;
}

const toBase64Url = bytes => {
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

// 预警详情 WebView 无法附加自定义请求头：详情链接携带短时效 HMAC 签名
// （ids + exp），中间件接受有效签名或 X-Proxy-Auth 头二者之一。
// TTL 3600 秒为工程设计值（覆盖详情页停留与缓存窗口）。
export async function signAlertQuery(ids, secret, ttlSeconds = 3600) {
    const subtle = globalThis.crypto?.subtle;
    if (!ids || !secret || typeof subtle?.sign !== "function") return null;
    const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
    const key = await subtle.importKey("raw", TEXT_ENCODER.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const signature = await subtle.sign("HMAC", key, TEXT_ENCODER.encode(`${ids}:${exp}`));
    return { exp, sig: toBase64Url(new Uint8Array(signature)) };
}

export async function verifyAlertQuery(ids, exp, sig, secret) {
    if (!ids || !secret || !sig) return false;
    const expNumber = Number(exp);
    if (!Number.isFinite(expNumber) || expNumber < Math.floor(Date.now() / 1000)) return false;
    const subtle = globalThis.crypto?.subtle;
    if (typeof subtle?.sign !== "function") return false;
    const key = await subtle.importKey("raw", TEXT_ENCODER.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const signature = await subtle.sign("HMAC", key, TEXT_ENCODER.encode(`${ids}:${expNumber}`));
    return timingSafeEqualString(toBase64Url(new Uint8Array(signature)), String(sig));
}

export async function appendAlertSignature(detailsUrl, secret) {
    if (!secret || typeof detailsUrl !== "string" || !detailsUrl) return detailsUrl;
    try {
        const url = new URL(detailsUrl);
        if (url.hostname !== "weatherkit.apple.com") return detailsUrl;
        const ids = url.searchParams.get("ids");
        if (!ids) return detailsUrl;
        const signed = await signAlertQuery(ids, secret);
        if (!signed) return detailsUrl;
        url.searchParams.set("exp", String(signed.exp));
        url.searchParams.set("sig", signed.sig);
        return url.toString();
    } catch {
        return detailsUrl;
    }
}

// Pages 中间件与 Hono 入口同 isolate 同请求对象时，标记已通过校验避免重复解析与签名校验；
// 对象身份不可由外部伪造，未命中标记时 Hono 仍完整校验（Workers 等入口不受影响）。
const accessCheckedRequests = new WeakSet();
export function markAccessChecked(request) {
    if (request && (typeof request === "object" || typeof request === "function")) accessCheckedRequests.add(request);
}
export function isAccessChecked(request) {
    return Boolean(request && (typeof request === "object" || typeof request === "function") && accessCheckedRequests.has(request));
}

const headerValue = (headers, name) => {
    if (!headers) return "";
    if (typeof headers.get === "function") return headers.get(name) || "";
    return headers[name] || headers[name.toLowerCase()] || "";
};

/**
 * @param {{ url: URL, method?: string, headers?: any, env?: any }} input
 * @returns {Promise<Response | null>} null 表示放行；Response 表示拦截或预检应答。
 */
export async function checkAccess({ url, method = "GET", headers, env }) {
    // 编码斜杠/反斜杠与点段穿越一律拒绝，避免前缀校验被绕过。
    if (/%2f|%5c|\\/i.test(url.pathname)) return new Response("Forbidden", { status: 403 });
    try {
        const decoded = decodeURIComponent(url.pathname);
        if (decoded.includes("..") || decoded.includes("//")) return new Response("Forbidden", { status: 403 });
    } catch {
        return new Response("Bad Request", { status: 400 });
    }
    const isAlertsPage = ALERTS_PATHS.has(url.pathname);
    const pathOk = isAlertsPage || ALLOWED_PATHS.some(prefix => url.pathname.startsWith(prefix));
    const ua = headerValue(headers, "user-agent");
    const uaOk = APPLE_UA_PATTERN.test(ua);
    // 苹果天气预警详情页用内置 Safari WebView 打开 /api/v1/weatherAlerts：
    // 该请求不带天气 App 的 UA，改为校验 AppleWebKit + weatherkit.apple.com 来源头。
    const origin = headerValue(headers, "origin");
    const referer = headerValue(headers, "referer");
    const alertsOriginOk = value => value === ALERTS_ORIGIN || value.startsWith(`${ALERTS_ORIGIN}/`);
    const alertsWebViewOk = isAlertsPage && ALERTS_WEBVIEW_UA_PATTERN.test(ua) && (alertsOriginOk(origin) || alertsOriginOk(referer));

    if (!pathOk || (!uaOk && !alertsWebViewOk)) return new Response("Forbidden", { status: 403 });

    if (String(method).toUpperCase() === "OPTIONS") {
        return new Response(null, {
            status: 204,
            headers: {
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
                "Access-Control-Allow-Headers": "Content-Type, X-Proxy-Auth",
            },
        });
    }

    // 可选预共享密钥鉴权：未配置 PROXY_AUTH_SECRET 时保持向后兼容；
    // 配置后要求 X-Proxy-Auth 头匹配，预警详情页另接受短时效签名查询参数。
    const expectedSecret = typeof env?.PROXY_AUTH_SECRET === "string" ? env.PROXY_AUTH_SECRET.trim() : "";
    if (expectedSecret) {
        const providedSecret = headerValue(headers, "x-proxy-auth");
        if (providedSecret && (await timingSafeEqualString(providedSecret, expectedSecret))) return null;
        if (isAlertsPage && (await verifyAlertQuery(url.searchParams.get("ids"), url.searchParams.get("exp"), url.searchParams.get("sig"), expectedSecret))) return null;
        return new Response("Forbidden", { status: 403 });
    }
    return null;
}
