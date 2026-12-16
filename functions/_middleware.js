const ALLOWED_PATH_PREFIXES = ["/api/v1/", "/api/v2/", "/api/v3/", "/weatherkit.apple.com/api/"];
const APPLE_UA_PATTERN = /(Weather|weatherd|CFNetwork|Darwin)/i;
const ALERTS_WEBVIEW_UA_PATTERN = /AppleWebKit/i;
const ALERTS_ORIGIN = "https://weatherkit.apple.com";
const TEXT_ENCODER = new TextEncoder();

async function timingSafeEqualString(a, b) {
  // 先哈希为定长摘要再恒时比较，避免长度差异形成侧信道。
  if (typeof crypto?.subtle?.digest === "function") {
    const [digestA, digestB] = await Promise.all([
      crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(a)),
      crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(b)),
    ]);
    const bytesA = new Uint8Array(digestA);
    const bytesB = new Uint8Array(digestB);
    if (typeof crypto.subtle.timingSafeEqual === "function") {
      return crypto.subtle.timingSafeEqual(bytesA, bytesB);
    }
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

export async function onRequest(context) {
  const url = new URL(context.request.url);
  const pathOk = ALLOWED_PATH_PREFIXES.some((prefix) => url.pathname.startsWith(prefix));
  const ua = context.request.headers.get("user-agent") || "";
  const uaOk = APPLE_UA_PATTERN.test(ua);

  // 苹果天气预警详情页用内置 Safari WebView 打开 /api/v1/weatherAlerts：
  // 该请求不带天气 App 的 UA，改为校验 AppleWebKit + weatherkit.apple.com 来源头。
  const isAlertsPage = url.pathname === "/api/v1/weatherAlerts" || url.pathname === "/weatherkit.apple.com/api/v1/weatherAlerts";
  const origin = context.request.headers.get("origin") || "";
  const referer = context.request.headers.get("referer") || "";
  const alertsOriginOk = (value) => value === ALERTS_ORIGIN || value.startsWith(`${ALERTS_ORIGIN}/`);
  const alertsWebViewOk = isAlertsPage && ALERTS_WEBVIEW_UA_PATTERN.test(ua) && (alertsOriginOk(origin) || alertsOriginOk(referer));

  if (!pathOk || (!uaOk && !alertsWebViewOk)) {
    return new Response("Forbidden", { status: 403 });
  }

  // 可选预共享密钥鉴权：未配置 PROXY_AUTH_SECRET 时保持向后兼容；
  // 配置后要求 X-Proxy-Auth 头匹配（转发上游前由 HonoWorkerAdapter 剥离）。
  const expectedSecret = typeof context.env?.PROXY_AUTH_SECRET === "string" ? context.env.PROXY_AUTH_SECRET.trim() : "";
  if (expectedSecret) {
    const providedSecret = context.request.headers.get("x-proxy-auth") || "";
    if (!providedSecret || !(await timingSafeEqualString(providedSecret, expectedSecret))) {
      return new Response("Forbidden", { status: 403 });
    }
  }

  return context.next();
}
