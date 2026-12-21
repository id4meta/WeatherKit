import { sanitizeErrorMessage } from "../function/sanitizeLog.mjs";

/**
 * Hono 路由上下文类型。
 * Hono route context type.
 * @typedef {import("hono").Context} HonoContext
 */

/**
 * Hono 请求类型。
 * Hono request type.
 * @typedef {HonoContext["req"]} HonoRequest
 */

/**
 * Worker 统一头部字典。
 * Worker normalized header dictionary.
 * @typedef {Record<string, string | string[] | undefined>} WorkerHeaders
 */

/**
 * Worker 内部统一请求对象。
 * Worker normalized internal request payload.
 * @typedef {{
 * 	method: string,
 * 	url: string,
 * 	headers: WorkerHeaders,
 * 	body?: ArrayBuffer,
 * 	bodyBytes?: ArrayBuffer,
 * }} WorkerRequest
 */

/**
 * Worker 内部统一响应对象。
 * Worker normalized internal response payload.
 * @typedef {{
 * 	status?: number,
 * 	statusCode?: number,
 * 	headers?: WorkerHeaders,
 * 	body?: string | ArrayBuffer | Uint8Array | null,
 * 	bodyBytes?: ArrayBuffer | Uint8Array | null,
 * }} WorkerResponse
 */

/**
 * Hono Worker 运行时适配器。
 * Hono worker runtime adapter.
 */
const REQUEST_HEADER_BLACKLIST = new Set(["connection", "content-length", "host", "keep-alive", "proxy-connection", "te", "trailer", "via", "forwarded", "cdn-loop", "x-forwarded-for", "x-forwarded-proto", "x-real-ip", "x-proxy-auth"]);
const ALLOWED_UPSTREAM_HOSTS = new Set(["weatherkit.apple.com"]);
// Accept-Encoding 中显式 gzip;q=0 表示拒绝 gzip，不得仅凭子串匹配启用压缩。
const acceptsGzip = header => {
    let wildcard;
    for (const part of String(header ?? "").split(",")) {
        const [token, ...params] = part.trim().toLowerCase().split(";").map(value => value.trim());
        if (!token) continue;
        const qParam = params.find(param => param.startsWith("q="));
        const q = qParam ? Number(qParam.slice(2)) : 1;
        const accepted = Number.isFinite(q) && q > 0;
        if (token === "gzip") return accepted;
        if (token === "*") wildcard = accepted;
    }
    return wildcard === true;
};
const RESPONSE_HEADER_SKIP = new Set(["content-encoding", "content-length", "transfer-encoding"]);
const TEXT_ENCODER = new TextEncoder();

export default class HonoWorkerAdapter {
    /**
     * 根据 worker 入口域名与回退路径重写目标路由 URL。
     * Rewrite upstream target URL based on the worker host and fallback path.
     * @param {URL} url 当前请求 URL / Current request URL.
     * @param {string} restPath 回退路由路径 / Fallback route path.
     * @returns {URL} 重写后的 URL / Routed URL.
     */
    static routeRewrite(url, restPath = "") {
        // 清除 userinfo，避免凭据随 URL 转发上游或进入日志。
        url.username = "";
        url.password = "";
        switch (true) {
            case url.hostname.startsWith("weatherkit."):
            case url.hostname.startsWith("dev.weatherkit."): {
                url.protocol = "https:";
                url.hostname = "weatherkit.apple.com";
                url.port = "";
                switch (true) {
                    case url.pathname.startsWith("/weatherkit.apple.com/"):
                        url.pathname = url.pathname.replace("/weatherkit.apple.com", "");
                        break;
                }
                break;
            }
            default:
            case url.hostname.endsWith(".pages.dev"):
            case url.hostname.endsWith(".workers.dev"): {
                // 自定义域名 / Pages / Workers 入口直接访问 /api/* 时回源苹果，
                // 不得把首段 "api" 当主机名；回退路径仅允许白名单上游，防开放代理。
                if (url.pathname.startsWith("/api/")) {
                    url.protocol = "https:";
                    url.hostname = "weatherkit.apple.com";
                    url.port = "";
                    break;
                }
                const [host, ...path] = `${restPath}`.split("/");
                if (!ALLOWED_UPSTREAM_HOSTS.has(host)) {
                    // 非白名单上游显式拒绝，严禁失败放行原 URL 造成自环请求。
                    const error = new Error("Forbidden upstream host");
                    error.status = 403;
                    throw error;
                }
                url.protocol = "https:";
                url.hostname = host;
                url.port = "";
                url.pathname = `/${path.join("/")}`;
                break;
            }
        }
        if (!url.pathname.startsWith("/api/")) {
            const error = new Error("Forbidden upstream path");
            error.status = 403;
            throw error;
        }
        return url;
    }

    /**
     * 清理并标准化转发请求头。
     * Normalize headers before forwarding upstream.
     * @param {WorkerHeaders} headers 原始请求头 / Raw request headers.
     * @returns {WorkerHeaders} 标准化后的请求头 / Normalized request headers.
     */
    static normalizeRequestHeaders(headers = {}) {
        return Object.entries(headers).reduce((normalizedHeaders, [key, value]) => {
            if (value == null) return normalizedHeaders;
            const normalizedKey = key.toLowerCase();
            if (normalizedKey.startsWith("cf-") || REQUEST_HEADER_BLACKLIST.has(normalizedKey)) return normalizedHeaders;
            normalizedHeaders[key] = value;
            return normalizedHeaders;
        }, {});
    }

    /**
     * 从 Hono request 构造内部统一请求对象。
     * Build the normalized internal request payload from Hono request.
     * @param {HonoRequest} req Hono 请求 / Hono request.
     * @returns {Promise<WorkerRequest>} 标准化请求对象 / Normalized request object.
     */
    static async buildRequest(req) {
        const url = HonoWorkerAdapter.routeRewrite(new URL(req.url), req.param("rest"));
        const method = req.method;
        let bodyBytes;
        switch (method) {
            case "GET":
            case "HEAD":
            case "OPTIONS":
                break;
            default:
                bodyBytes = await req.arrayBuffer().catch(error => {
                    console.warn("buildRequest body read error:", sanitizeErrorMessage(error));
                    return undefined;
                });
                if (!bodyBytes?.byteLength) bodyBytes = undefined;
                break;
        }
        return {
            method,
            url: url.toString(),
            headers: HonoWorkerAdapter.normalizeRequestHeaders(req.header()),
            body: bodyBytes,
            bodyBytes,
        };
    }

    /**
     * 清理回包头，避免与 Cloudflare Workers 回写行为冲突。
     * Clean response headers to avoid conflicts with Cloudflare Workers.
     * @param {WorkerHeaders} headers 原始响应头 / Raw response headers.
     * @returns {WorkerHeaders} 清理后的响应头 / Cleaned response headers.
     */
    static cleanupResponseHeaders(headers = {}) {
        return Object.fromEntries(Object.entries(headers).filter(([key]) => !RESPONSE_HEADER_SKIP.has(key.toLowerCase())));
    }

    /**
     * 将内部统一响应对象写回 Hono response。
     * Write the normalized internal response payload back to Hono.
     * @param {HonoContext} c Hono 上下文 / Hono context.
     * @param {WorkerResponse} $response 内部响应对象 / Internal response object.
     * @returns {Response} Hono 响应 / Hono response.
     */
    static writeResponse(c, $response = {}) {
        const headers = HonoWorkerAdapter.cleanupResponseHeaders($response.headers ?? {});
        const status = $response.status ?? $response.statusCode ?? 200;
        // 101/204/205/304 为 null-body 状态，HEAD 亦不得带 body：传非 null body（含空 Uint8Array/空字符串）
        // 会触发 Workers 规范 TypeError 并返回 500，统一置 null 且跳过 gzip。
        const isNullBodyStatus = status === 101 || status === 204 || status === 205 || status === 304;
        const validBodyBytes = ($response.bodyBytes instanceof ArrayBuffer || ArrayBuffer.isView($response.bodyBytes)) && $response.bodyBytes.byteLength > 0 ? $response.bodyBytes : undefined;
        const body = isNullBodyStatus || c.req?.method === "HEAD" ? null : (validBodyBytes ?? $response.body ?? $response.bodyBytes ?? null);
        const acceptEncoding = c.req?.header?.("accept-encoding") || "";
        // 已有 Content-Encoding 不重复压缩：内部 body 经 fetch 解压后与旧编码头
        // 可能不一致，cleanup 已剥离该头，此处仅跳过 gzip、原样写回 body。
        const hasContentEncoding = Object.entries($response.headers ?? {}).some(([key, value]) => key.toLowerCase() === "content-encoding" && String(value ?? "").trim() !== "" && String(value).trim().toLowerCase() !== "identity");
        if (status === 200 && body && !hasContentEncoding && typeof CompressionStream === "function" && acceptsGzip(acceptEncoding)) {
            const rawBytes =
                body instanceof Uint8Array
                    ? body
                    : body instanceof ArrayBuffer
                      ? new Uint8Array(body)
                      : typeof body === "string"
                        ? TEXT_ENCODER.encode(body)
                        : null;
            if (rawBytes && rawBytes.byteLength >= 2048) {
                const respHeaders = new Headers();
                for (const [key, value] of Object.entries(headers)) {
                    if (Array.isArray(value)) {
                        for (const entry of value) if (entry != null) respHeaders.append(key, entry.toString());
                    } else if (value != null) {
                        respHeaders.set(key, value.toString());
                    }
                }
                respHeaders.delete("Content-Length");
                respHeaders.set("Content-Encoding", "gzip");
                const existingVary = respHeaders.get("Vary");
                if (!existingVary) respHeaders.set("Vary", "Accept-Encoding");
                else if (!/\baccept-encoding\b/i.test(existingVary)) respHeaders.set("Vary", `${existingVary}, Accept-Encoding`);
                const rawStream = new ReadableStream({
                    start(controller) {
                        controller.enqueue(rawBytes);
                        controller.close();
                    },
                });
                const compressed = rawStream.pipeThrough(new CompressionStream("gzip"));
                return new Response(compressed, { status, headers: respHeaders, encodeBody: "manual" });
            }
        }
        for (const [key, value] of Object.entries(headers)) {
            if (Array.isArray(value)) {
                for (const entry of value) if (entry != null) c.header(key, entry.toString(), { append: true });
                continue;
            }
            if (value != null) c.header(key, value.toString());
        }
        c.status(status);
        return c.body(body);
    }

    /**
     * 非 CN 原生流式直通响应补 gzip：CF 不自动压缩 flatbuffer MIME，
     * 原厂约 62KB 明文裸传。仅 200、有 body、无 Content-Encoding 且
     * 客户端接受 gzip 时压缩；已有编码原样透传，不重复压缩。
     * @param {Response} response 上游原生响应 / Upstream native response.
     * @param {string} acceptEncoding 客户端 Accept-Encoding / Client header.
     * @param {string} method 请求方法 / Request method.
     * @returns {Response} 可能已压缩的响应 / Possibly gzipped response.
     */
    static gzipPassthroughResponse(response, acceptEncoding = "", method = "GET") {
        if (!response || response.status !== 200 || method === "HEAD" || !response.body) return response;
        const existing = response.headers?.get?.("content-encoding");
        if (existing && existing.trim().toLowerCase() !== "identity") return response;
        if (typeof CompressionStream !== "function" || !acceptsGzip(acceptEncoding)) return response;
        const headers = new Headers(response.headers);
        headers.delete("Content-Length");
        headers.set("Content-Encoding", "gzip");
        const existingVary = headers.get("Vary");
        if (!existingVary) headers.set("Vary", "Accept-Encoding");
        else if (!/\baccept-encoding\b/i.test(existingVary)) headers.set("Vary", `${existingVary}, Accept-Encoding`);
        return new Response(response.body.pipeThrough(new CompressionStream("gzip")), { status: response.status, statusText: response.statusText, headers, encodeBody: "manual" });
    }

    /**
     * 从 WorkerRequest 提取参数。
     * Extract arguments from WorkerRequest.
     * @param {WorkerRequest} $request 标准化请求对象 / Normalized request object.
     * @returns {WorkerRequest} 标准化请求对象 / Normalized request object.
     */
    static buildArgument($request = {}) {
        if ($request.headers?.$argument) {
            $request._argument = $request.headers.$argument;
            delete $request.headers.$argument;
        } else {
            const url = new URL($request.url);
            $request._argument = url.search.slice(1);
            const argumentKeys = [...url.searchParams.keys()].filter(k => /^[A-Z]/.test(k));
            if (argumentKeys.length > 0) {
                argumentKeys.forEach(k => url.searchParams.delete(k));
                $request.url = url.toString();
            }
        }
        return $request;
    }
}
