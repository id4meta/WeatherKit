import { FlatBufferRootProcessor } from "@nsnanocat/flatbuffer-root";
import { WK3 } from "@nsringo/weatherkit";

// 产品边界保留未知/未来根产品的原始 arena；表布局与枚举处理由协议包统一提供，所有已注册 WK3 产品共享。
// Product boundaries preserve opaque/future roots. Table layout and enum handling live
// in the protocol package and are shared by every registered WK3 product.
let processor;
const getProcessor = () => {
    if (processor) return processor;
    // 过滤协议包未导出的表类，避免依赖升级时模块加载直接崩溃。
    const roots = WK3.Schema.tables.Weather.filter(({ type }) => typeof WK3[type] === "function");
    processor = new FlatBufferRootProcessor({
        name: "WeatherKit3",
        rootClass: WK3.Weather,
        configurableRootNames: roots.map(field => field.name),
        codecs: Object.fromEntries(
            roots.map(({ name, type }) => [
                name,
                {
                    tableClass: WK3[type],
                    decode: table => WK3.Codec.decode(type, table, { uuidStrings: true }),
                    encode: (builder, data) => WK3.Codec.encode(type, builder, data),
                },
            ]),
        ),
    });
    return processor;
};

// 懒初始化门面：首次编解码才遍历 schema 注册 codec，默认导出身份稳定。
const WeatherKit3 = {
    decode: (...args) => getProcessor().decode(...args),
    encode: (...args) => getProcessor().encode(...args),
    decodeWithReport: (...args) => getProcessor().decodeWithReport(...args),
};
export default WeatherKit3;
