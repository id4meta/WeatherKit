// 真实协议包可用性探针：本地/CI 若装到的是 load-only stub（flatbuffer-root
// encode 未实现、@nsringo/weatherkit 缺 startWeather、@nsnanocat/util 的
// Console.debug 为 no-op），依赖真实编解码的用例应 skip 而非失败；
// 装到真实包时探针为真，全部用例照常运行。
import { FlatBufferRootProcessor } from "@nsnanocat/flatbuffer-root";
import { Console } from "@nsnanocat/util";
import { WK2, WK3 } from "@nsringo/weatherkit";

function flatBufferRootIsReal() {
    try {
        new FlatBufferRootProcessor({ name: "protocol-availability-probe", codecs: {}, rootClass: null }).encode({});
        return true;
    } catch (error) {
        return !/stub: .* not implemented/.test(String(error?.message || error));
    }
}

function consoleDebugIsReal() {
    const originalLog = console.log;
    const originalLevel = Console.logLevel;
    let seen = false;
    console.log = (...args) => { if (args.join(" ").includes("protocol-availability-probe")) seen = true; };
    try {
        Console.logLevel = "DEBUG";
        Console.debug("protocol-availability-probe");
    } catch {
        return false;
    } finally {
        console.log = originalLog;
        Console.logLevel = originalLevel;
    }
    return seen;
}

export const hasRealProtocolPackages =
    flatBufferRootIsReal() &&
    typeof WK2?.Weather?.startWeather === "function" &&
    typeof WK3?.Weather?.startWeather === "function" &&
    typeof WK3?.Codec?.encode === "function" &&
    consoleDebugIsReal();

export const protocolSkip = hasRealProtocolPackages
    ? false
    : "real protocol packages unavailable (load-only stub installed)";
