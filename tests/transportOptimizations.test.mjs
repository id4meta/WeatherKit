import assert from "node:assert/strict";
import test from "node:test";

globalThis.$environment = { "surge-version": "test" };
globalThis.$persistentStore = { read: () => null, write: () => true };
globalThis.$argument = { LogLevel: "OFF", Storage: "Argument" };

const [{ Response: WeatherResponse, applyDomesticV3CacheHeaders, applyAppleFallbackShortTtlHeaders }, { default: HonoWorkerAdapter }] = await Promise.all([
    import("../src/process/Response.mjs"),
    import("../src/class/HonoWorkerAdapter.mjs"),
]);

function mockContext(method = "GET", acceptEncoding = "") {
    const headers = {};
    return {
        req: { method, header: name => (name.toLowerCase() === "accept-encoding" ? acceptEncoding : "") },
        header: (key, value) => { headers[key] = value; },
        status(code) { this._status = code; },
        body(body) { return { status: this._status, body, headers }; },
    };
}
async function gunzip(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
    return new Uint8Array(await new globalThis.Response(stream).arrayBuffer());
}

test("domestic v3 success headers are private max-age=120, fallback stays 60", () => {
    const ok = { headers: { "Cache-Control": "no-store", ETag: "x", "Content-Length": "9" } };
    applyDomesticV3CacheHeaders(ok);
    assert.equal(ok.headers["Cache-Control"], "private, max-age=120");
    assert.equal(ok.headers.ETag, undefined);
    const fallback = { headers: {} };
    applyAppleFallbackShortTtlHeaders(fallback, true);
    assert.equal(fallback.headers["Cache-Control"], "private, max-age=60");
});

test("non-200 v3 response is untouched (no 120 upgrade)", async () => {
    const input = { status: 503, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }, body: "{}" };
    const output = await WeatherResponse({ method: "GET", headers: {}, url: "https://weatherkit.apple.com/api/v3/weather/zh-Hans/22.54/114.06?country=CN&dataSets=currentWeather" }, input);
    assert.equal(output.headers["Cache-Control"], "no-store");
});

test("writeResponse gzips unencoded flatbuffer, drops Content-Length, round-trips", async () => {
    const raw = new Uint8Array(62000).map((_, i) => i % 251);
    const written = HonoWorkerAdapter.writeResponse(mockContext("GET", "gzip, deflate, br"), {
        status: 200,
        headers: { "Content-Type": "application/vnd.apple.flatbuffer", "Content-Length": String(raw.byteLength), Vary: "Origin" },
        bodyBytes: raw,
    });
    assert.equal(written.headers.get("Content-Encoding"), "gzip");
    assert.equal(written.headers.get("Content-Length"), null);
    assert.match(written.headers.get("Vary"), /Accept-Encoding/);
    const compressed = new Uint8Array(await written.arrayBuffer());
    assert.deepEqual([compressed[0], compressed[1]], [0x1f, 0x8b], "gzip magic");
    assert.deepEqual(await gunzip(compressed), raw);
});

test("writeResponse does not recompress when Content-Encoding already set", () => {
    const raw = new Uint8Array(4096).fill(7);
    const written = HonoWorkerAdapter.writeResponse(mockContext("GET", "gzip"), {
        status: 200,
        headers: { "Content-Type": "application/vnd.apple.flatbuffer", "Content-Encoding": "br", "Content-Length": "4096" },
        bodyBytes: raw,
    });
    assert.deepEqual(written.body, raw, "body passed through byte-identical, no second compression");
});

test("gzipPassthroughResponse compresses native 200 flatbuffer and skips encoded/non-200", async () => {
    const raw = new Uint8Array(62000).map((_, i) => (i * 7) % 253);
    const native = new Response(raw, { status: 200, headers: { "Content-Type": "application/vnd.apple.flatbuffer", "Content-Length": String(raw.byteLength), "Cache-Control": "max-age=299" } });
    const written = HonoWorkerAdapter.gzipPassthroughResponse(native, "gzip", "GET");
    assert.equal(written.headers.get("Content-Encoding"), "gzip");
    assert.equal(written.headers.get("Content-Length"), null);
    assert.equal(written.headers.get("Vary"), "Accept-Encoding");
    assert.deepEqual(await gunzip(new Uint8Array(await written.arrayBuffer())), raw);

    const encoded = new Response(raw, { status: 200, headers: { "Content-Encoding": "br" } });
    assert.equal(HonoWorkerAdapter.gzipPassthroughResponse(encoded, "gzip", "GET"), encoded, "already encoded passes through untouched");
    const error = new Response(raw, { status: 502 });
    assert.equal(HonoWorkerAdapter.gzipPassthroughResponse(error, "gzip", "GET"), error);
    const noGzip = new Response(raw, { status: 200 });
    assert.equal(HonoWorkerAdapter.gzipPassthroughResponse(noGzip, "br", "GET"), noGzip);
});
