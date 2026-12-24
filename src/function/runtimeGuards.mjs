// 运行时守卫与超时辅助：规避 Cloudflare Workers 跨请求 I/O Promise 共享、
// 防止 caches.default 卡死，并在非 Surge/Loon 环境使用原生 fetch + AbortController。

export function isWorkersRuntime() {
    return globalThis.navigator?.userAgent === "Cloudflare-Workers";
}

function withTimeout(promise, timeoutMs, fallbackValue = undefined) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return Promise.resolve(promise);
    let timeoutId;
    const timeoutPromise = new Promise(resolve => {
        timeoutId = setTimeout(() => resolve(fallbackValue), timeoutMs);
    });
    return Promise.race([
        Promise.resolve(promise).catch(() => fallbackValue).finally(() => clearTimeout(timeoutId)),
        timeoutPromise,
    ]).finally(() => clearTimeout(timeoutId));
}

export async function matchCacheWithTimeout(cache, request, timeoutMs = 400) {
    if (!cache || typeof cache.match !== "function") return undefined;
    try {
        return await withTimeout(cache.match(request), timeoutMs, undefined);
    } catch {
        return undefined;
    }
}

export async function readCachedJsonWithTimeout(response, timeoutMs = 400) {
    if (!response || typeof response.json !== "function") return undefined;
    const sentinel = Symbol("timeout");
    try {
        const result = await withTimeout(response.json(), timeoutMs, sentinel);
        return result === sentinel ? undefined : result;
    } catch {
        return undefined;
    }
}

export async function readCachedTextWithTimeout(response, timeoutMs = 400) {
    if (!response || typeof response.text !== "function") return undefined;
    const sentinel = Symbol("timeout");
    try {
        const result = await withTimeout(response.text(), timeoutMs, sentinel);
        return result === sentinel ? undefined : result;
    } catch {
        return undefined;
    }
}

export async function readCachedArrayBufferWithTimeout(response, timeoutMs = 400) {
    if (!response || typeof response.arrayBuffer !== "function") return undefined;
    const sentinel = Symbol("timeout");
    try {
        const result = await withTimeout(response.arrayBuffer(), timeoutMs, sentinel);
        return result === sentinel ? undefined : result;
    } catch {
        return undefined;
    }
}

// 轻量只读快照钩子：由 QWeather 加载时注册，供 AQI 瓦片处理器在不静态引入 QWeather 及其第三方依赖的前提下零成本复用卡片 AQI 点位。
let aqiSnapshotProvider = null;

export function registerAqiSnapshotProvider(provider) {
    aqiSnapshotProvider = typeof provider === "function" ? provider : null;
}

export function getRegisteredAqiSnapshots(nowMs = Date.now()) {
    if (typeof aqiSnapshotProvider !== "function") return [];
    try {
        const points = aqiSnapshotProvider(nowMs);
        return Array.isArray(points) ? points : [];
    } catch {
        return [];
    }
}

export async function putCacheWithTimeout(cache, request, response, timeoutMs = 2500) {
    if (!cache || typeof cache.put !== "function") return false;
    const sentinel = Symbol("timeout");
    try {
        const result = await withTimeout(cache.put(request, response), timeoutMs, sentinel);
        return result !== sentinel;
    } catch {
        return false;
    }
}

const isNativeScriptProxyEnv = () =>
    typeof globalThis.$httpClient !== "undefined" ||
    typeof globalThis.$task !== "undefined";

function normalizeResponseHeaders(headers) {
    const normalized = {};
    if (headers && typeof headers.entries === "function") {
        try {
            for (const [key, value] of headers.entries()) normalized[key] = value;
        } catch {}
        try {
            const setCookies = headers.getSetCookie?.();
            if (Array.isArray(setCookies) && setCookies.length > 0) normalized["set-cookie"] = setCookies;
        } catch {}
    } else if (headers && typeof headers === "object") {
        for (const [key, value] of Object.entries(headers)) {
            if (value !== undefined && value !== null) normalized[key] = value;
        }
    }
    if (headers && typeof headers.get === "function") {
        const get = name => headers.get(name);
        Object.defineProperty(normalized, "get", { value: get, enumerable: false, configurable: true });
    }
    return normalized;
}

export function fetchWithTimeoutCompat(request, timeoutMs, fallbackFetch) {
    const useNativeFetch = typeof globalThis.fetch === "function" && !isNativeScriptProxyEnv();
    if (!useNativeFetch) {
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        let timeoutId;
        const timeoutPromise = new Promise((_, reject) => {
            timeoutId = setTimeout(() => {
                try {
                    controller?.abort();
                } catch {}
                reject(new Error("Upstream fetch timed out"));
            }, timeoutMs);
        });
        const reqWithSignal = controller && request && typeof request === "object" ? { ...request, signal: controller.signal } : request;
        let fetchPromise;
        try {
            fetchPromise = fallbackFetch(reqWithSignal);
        } catch (error) {
            clearTimeout(timeoutId);
            throw error;
        }
        fetchPromise.catch(() => {});
        return Promise.race([fetchPromise, timeoutPromise]).finally(() => clearTimeout(timeoutId));
    }

    const controller = typeof AbortController === "function" ? new AbortController() : null;
    let timeoutId;
    const timeoutPromise = new Promise((_, reject) => {
        timeoutId = setTimeout(() => {
            try {
                controller?.abort();
            } catch {}
            reject(new Error("Upstream fetch timed out"));
        }, timeoutMs);
    });
    const url = typeof request === "string" ? request : request?.url;
    const init = {};
    if (request && typeof request === "object") {
        if (request.method) init.method = request.method;
        if (request.headers) init.headers = request.headers;
        if (request.body !== undefined && init.method !== "GET" && init.method !== "HEAD") init.body = request.body;
    }
    if (controller) init.signal = controller.signal;

    const runNative = async () => {
        const response = await globalThis.fetch(url, init);
        const headers = normalizeResponseHeaders(response?.headers);
        const status = Number(response?.status ?? response?.statusCode);
        const result = {
            ok: response?.ok,
            status: Number.isFinite(status) ? status : response?.status,
            statusCode: Number.isFinite(status) ? status : response?.statusCode,
            statusText: response?.statusText ?? "",
            headers,
        };
        if (typeof response?.text === "function") {
            result.body = await response.text();
        } else if (response?.body !== undefined) {
            result.body = response.body;
        }
        return result;
    };

    let fetchPromise;
    try {
        fetchPromise = runNative();
    } catch (error) {
        clearTimeout(timeoutId);
        throw error;
    }
    fetchPromise.catch(() => {});
    return Promise.race([fetchPromise, timeoutPromise]).finally(() => clearTimeout(timeoutId));
}
