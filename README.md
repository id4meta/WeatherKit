# WeatherKit (Cloudflare Workers)

基于 [NSRingo/WeatherKit](https://github.com/NSRingo/WeatherKit) 深度改造的 Cloudflare Workers 服务端点，面向 Apple 天气 `/api/v2/weather/` 与 `/api/v3/weather/`（协议层依赖 `@nsringo/weatherkit@2.1.1`）。

- **中国大陆及管辖海域**：注入彩云天气 v2.6 实况、分钟级降水、逐小时/逐日预报与空气质量，并在 WK3 上补全 iOS 27「重点」降水摘要（`slot#15`）；预警详情由和风或彩云补充。
- **港澳台与海外**：零注入、零解码，原生流式透传 Apple 上游响应（保留 JWT、`If-None-Match` 与 `304`），并补齐原生 `gzip` 压缩。
- **故障隔离（fail-closed）**：解码、编码或上游超时失败时保留 Apple 原厂数据，并自动收短缓存 TTL，避免客户端长时间锁定旧状态。

## 核心定制与优化

1. **Cloudflare Workers 智能路由与冷启动并行**（`wrangler.jsonc`、`src/Hono.js`）
   - 基于 `hono/tiny` + `nodejs_compat`，开启 Cloudflare **Smart Placement（`placement.mode: "smart"`）** 自动调度计算位置贴近上游接口。
   - 使用 `AsyncLocalStorage.run()` 实现请求级日志级别隔离，避免并发请求互相污染。
   - CN 请求并行发起 Apple 上游回源（`4000ms` 超时）、`Response.mjs` 动态加载与彩云数据预取；非 CN 请求走 `8000ms` 响应头超时的流式直通，不加载编解码与注入模块。
   - 只读配置在 `src/function/setENV.mjs` 中深冻结后按引用复用，避免每请求深克隆。

2. **iOS 27「重点」降水摘要（WK3 `slot#15`）中文注入**（`src/class/Highlights.mjs`）
   - 在中国大陆原厂 `slot#15` 为空时，基于逐小时预报自动聚合未来 48 小时内的中文降水过程摘要（最多 3 段，与 `forecastNextHour` 互斥展示）。
   - 采用尾部追加 arena 并改写 `items` 偏移量的方式原地注入，不动根表及其他产品槽位；原厂非空时直接透传，异常时 `try/catch` 回退原厂字节。

3. **中国大陆纯彩云 AQI 三级兜底**（`src/class/ColorfulClouds.mjs`、`src/process/Response.mjs`）
   - 优先读取彩云 `/realtime` 的国标 `aqi.chn`；缺字段时使用同次响应的 `pm25` 现场换算国标 AQI，无额外网络请求。
   - 注入有效数据时自动清除 Apple 原厂空壳 `airQuality` 残留的 `temporarilyUnavailable: true` 标记，修复偏远县域 AQI 被误拦的问题。
   - 真正无人区或彩云无数据时保持留空（不填假 `0`），并自动触发短 TTL（`max-age=60`）便于快速重试。

4. **WK3 FlatBuffer 惰性编解码与形态适配**（`src/class/WeatherKit3.mjs`、`src/process/Response.mjs`）
   - 仅解码选中的可注入产品与需清理归属信息的产品，其余根产品及解码失败产品保留原始 arena，兼容系统版本迭代新增的未知槽位。
   - 写入前自动适配 WK3 字段形态（`conditionCode` 标量转数组、`precipitationAmount` 标量转区间对象）；无变更不重编码，编码失败 fail-closed 回退原体。

5. **高精度地理围栏与港澳台直通**（`src/function/mainlandChinaFence.mjs`、`src/function/resolveCountry.mjs`、`src/process/Request.mjs`）
   - 显式 `country=CN` 时先做 GCJ-02 反算 WGS-84 再判定围栏（发往彩云的原始坐标不变）；港澳台坐标优先识别并在回源 Apple 前改写为 `HK`/`MO`/`TW`，仅 CN 分支剥离 `If-None-Match` / `If-Modified-Since`。

6. **彩云 v2.6 Weibull 降水曲线校准**（`src/class/ForecastNextHour.mjs`）
   - 使用 Weibull 映射核 `3 * (1 - Math.exp(-0.14430079 * ((intensity * multiplier) ** 0.83622721)))`，归零阈值 `0.08 mm/h`（保留 `0 < perceived < 0.1` 落入 `POSSIBLE_*`）；`mmph` 液态水当量口径按相态缩放（`RAIN: 1.0` / `SNOW: 3.35` / `SLEET: 1.75` / `HAIL: 1.5`）。
   - 连续降水段内部做 `[0.25, 0.5, 0.25]` 三点轻平滑，跨强度分档保留原值。

7. **多级缓存（L1/L2 SWR）、Singleflight 与动态 TTL**（`src/class/ColorfulClouds.mjs`、`src/function/availabilityCache.mjs`、`src/process/Response.mjs`）
   - 彩云数据与 `/api/v1/availability/` 均走进程内 L1 + Edge L2（`caches.default`）SWR 缓存，配合 `Singleflight` 合并并发回源并按真实 `ageSec` 扣减 `expireTime`。
   - 防缓存毒化：拒绝缓存核心数组为空、缺关键实况字段或 `minutely.server_time` 过旧（`>= 85` 分钟）的响应。
   - 动态 TTL 与起雨收紧：降水期 `expireTime` 为 `120s`、晴天 `300s`；未来 `120s` 内即将起雨时自动收紧至起雨点（下限 `now+30s`）。
   - HTTP 传输与缓存纪律：CN v3 正常响应 `Cache-Control: private, max-age=120`，回落原厂时压至 `private, max-age=60` 并附加 `X-WK-Fallback: apple-short-ttl`（同步截断回落产品 `expireTime`），错误响应 `no-store`；非 CN 流式透传及 `>= 2KB` 响应自动启用 Workers 原生 `CompressionStream("gzip")` 并清理旧 `Content-Length`。

8. **访问控制与凭据隔离**（`src/runtime/authMiddleware.mjs`、`src/function/credentials.mjs`、`src/function/sanitizeLog.mjs`）
   - 校验路径前缀白名单、防 `%2f`/`..` 穿越与 Apple UA（预警详情 WebView 另验 `AppleWebKit` + `weatherkit.apple.com` 来源头）。
   - 支持可选 `PROXY_AUTH_SECRET`（SHA-256 + 恒时比较），启用后自动为预警详情链接签发 `3600s` 短时效 HMAC 签名（`exp`/`sig`）。
   - `x-proxy-auth`、`cf-*` 等私有头不转发上游；日志坐标按 2 位小数分桶并对 Token/Key 自动脱敏。

## 端点与配置

### 受控端点

| 路径 | 行为 |
| --- | --- |
| `/` | 健康检查，返回 `OK` |
| `/api/v1/availability/` | 合并能力列表，L1/L2 SWR 缓存（软 `3600s` / 硬 `21600s`） |
| `/api/v1/airQualityScale/` | `HK.AQHI` / `CN.AQHI` 本地构建，其余透传 |
| `/api/v2/weather/` | WK2 FlatBuffer 处理（仅 CN 注入） |
| `/api/v3/weather/` | WK3 FlatBuffer / JSON 处理（仅 CN 注入，含 `slot#15`） |
| `/api/v1/weatherAlerts` | 预警详情页（和风 / 彩云） |

### 环境变量（Workers Secrets）

| 变量名 | 必填 | 用途 |
| --- | --- | --- |
| `CAIYUN_TOKEN` | 建议 | 彩云天气 v2.6 API Token |
| `QWEATHER_TOKEN` | 可选 | 和风天气 API Key |
| `QWEATHER_HOST` | 可选 | 和风 Host（默认 `devapi.qweather.com`，仅放行 `*.qweather.com` / `*.qweatherapi.com`） |
| `WAQI_TOKEN` | 可选 | WAQI API Token |
| `PROXY_AUTH_SECRET` | 可选 | 启用后校验 `X-Proxy-Auth`；预警详情自动签发 `exp`/`sig` |

### 缓存与 TTL

| 层级 | realtime / minutely | hourly | daily | availability |
| --- | --- | --- | --- | --- |
| L1/L2 软 TTL | `45s` | `600s` | `1200s` | `3600s` |
| L1/L2 硬 TTL | `120s` | `1800s` | `3600s` | `21600s` |
| 客户端 `expireTime` | 降水 `120s` / 无雨 `300s`（扣 `ageSec`） | `3600s`（扣 `ageSec`） | `3600s`（扣 `ageSec`） | N/A |
| HTTP `Cache-Control` | CN v3 正常 `private, max-age=120`；回落 `60`；错误 `no-store` | 同左 | 同左 | 动态剩余软 TTL（下限 `60s`） |

## 部署与开发

```bash
npm run dev:worker       # 本地启动 Workers 开发服务
npm run deploy           # 部署到 Cloudflare Workers（npx wrangler deploy --minify）
node --test tests/*.test.mjs  # 运行单元测试
```

> 依赖 `@nsringo/weatherkit@2.1.1` 托管于 GitHub Packages，安装前需配置可读令牌。

## 客户端接入

将 `<YOUR_ENDPOINT>` 替换为你的 Workers 域名（不含 `https://`），确保已信任对应代理工具的 MITM CA 证书，并将 `<YOUR_ENDPOINT>` 设为 `DIRECT`。若配置了 `PROXY_AUTH_SECRET`，需对发往 `<YOUR_ENDPOINT>` 的请求附加 `X-Proxy-Auth` 请求头。

### Surge / Shadowrocket

```ini
[Rule]
DOMAIN,<YOUR_ENDPOINT>,DIRECT
DOMAIN,weather-analytics-events.apple.com,REJECT-DROP
DOMAIN-SUFFIX,tthr.apple.com,REJECT-DROP
DOMAIN,tether.edge.apple,REJECT-DROP
AND,((OR,((IP-ASN,714,no-resolve),(IP-ASN,6185,no-resolve))),(PROTOCOL,QUIC),(NOT,((DOMAIN,mask-api.icloud.com)))),REJECT-NO-DROP

[URL Rewrite]
^https?:\/\/weatherkit\.apple\.com\/api\/v1\/availability\/ https://<YOUR_ENDPOINT>/api/v1/availability/ header
^https?:\/\/weatherkit\.apple\.com\/api\/v1\/airQualityScale\/ https://<YOUR_ENDPOINT>/api/v1/airQualityScale/ header
^https?:\/\/weatherkit\.apple\.com\/api\/v2\/weather\/ https://<YOUR_ENDPOINT>/api/v2/weather/ header
^https?:\/\/weatherkit\.apple\.com\/api\/v3\/weather\/ https://<YOUR_ENDPOINT>/api/v3/weather/ header
^https?:\/\/weatherkit\.apple\.com\/api\/v1\/weatherAlerts\?((?:[^#]*&)?ids=[^&#]*-[0-9]{9}(?:&[^#]*)?)$ https://<YOUR_ENDPOINT>/api/v1/weatherAlerts?$1 header
^https?:\/\/weatherkit\.apple\.com\/api\/v1\/weatherAlerts\?((?:[^#]*&)?ids=-?[0-9]+(?:\.[0-9]+)?,-?[0-9]+(?:\.[0-9]+)?(?:&[^#]*)?)$ https://<YOUR_ENDPOINT>/api/v1/weatherAlerts?$1 header

[MITM]
hostname = %APPEND% weatherkit.apple.com
```

### Loon / Stash

仓库 `modules/` 目录提供对应重写配置模板（Loon 使用 `[Rewrite]` 且 `[MITM]` 不写 `%APPEND%`；Stash 的 `url-rewrite` 动作关键字为 `transparent`），导入后将端点替换为 `<YOUR_ENDPOINT>` 即可。

### 快速验证

刷新 Apple 天气后在请求日志中确认 `/api/v3/weather/` 命中 `<YOUR_ENDPOINT>` 并返回 `200`：
- `X-WK-Source`：正常为 `cw=ColorfulClouds;nh=ColorfulClouds;h=ColorfulClouds;d=ColorfulClouds`（回落项显示 `Apple`）。
- `Cache-Control`：CN v3 正常注入为 `private, max-age=120`；回落时为 `private, max-age=60` 并带 `X-WK-Fallback: apple-short-ttl`。

## 已知局限

1. **Cloudflare Workers 阶段暂不接管 `weather-map2.apple.com` 地图瓦片**：降水雷达与未来降水图层要求 `KTX1 + ASTC 8x8` GPU 压缩纹理，Workers 边缘环境不适合做实时栅格切片与 ASTC 编码，该能力留待后续迁移 VPS 后实现（见下节待办）。
2. **地图与「重点」卡片斜纹无法消除**：预警覆盖区或缺少雷达底图区域在天气地图及「重点」右侧缩略图出现的斜纹属于客户端原生渲染/瓦片缺失表现，服务端注入无法去除。
3. **不支持原生 APNs 后台气象推送**：本项目仅在客户端主动请求 WeatherKit 接口时进行实时数据注入，无法接入苹果官方 APNs 推送通道；系统级后台降雨提醒、极端天气弹窗仍完全依赖苹果原厂下发，无法由彩云数据主动触发。
4. **部署安全与运行时依赖**：未启用 `PROXY_AUTH_SECRET` 时仅依赖路径前缀与 UA 校验，请勿公开部署域名；`caches.default`、`executionCtx.waitUntil` 与 `encodeBody: "manual"` 为 Cloudflare Workers 特性，迁移至 Node.js / Bun / VPS 需替换为内存/Redis 缓存与标准压缩；`wrangler.jsonc` 日志采样率为 `0.1` 以节省免费配额，排查时可临时调高。

## 后续待办（VPS 阶段）：`weather-map2` 国内瓦片图层

已验证协议规格（`weather-map2.apple.com/v1/mapOverlay/*`）：

- 明文标准 Slippy Map 参数（`x/y/z/scale` + `frameTime` / `colorFormat=agr`），无路径签名（鉴权走 `Authorization` 头）。
- 全部 5 类图层均为 `512×512` 标量数据图，响应头携带 `X-WeatherMap-Min-Value` / `X-WeatherMap-Max-Value`，由 iOS 客户端本地 Metal Shader 实时着色。
- `precipitationRadarMap`（实时雷达）与 `precipitationForecastByFrameTime`（未来降水）：`image/ktx`，KTX1 容器 `512×512`，`glInternalFormat = 0x93b7`（`COMPRESSED_RGBA_ASTC_8x8_KHR`），单瓦片固定 `65,604 B`。
- `wind`（风力）与 `airQuality`（空气质量）：`image/png`，`512×512` 16-bit 灰度图（`color_type=0`）。
- `temperature`（温度）：`image/png`，`512×512` 8-bit 灰度图（`color_type=0`）。

分阶段待办：

- [ ] **Phase 1（开关与时间轴确认）**：核实国内坐标下 `frameTime` 时间轴清单的来源，确认仅接管 `weather-map2.apple.com`（替代原厂 `204`）即可驱动客户端渲染，无需额外客户端补丁。
- [ ] **Phase 2（灰度 PNG 链路验证）**：在 VPS 侧先以 `temperature`（8-bit 灰度 PNG）或 `airQuality`（16-bit 灰度 PNG）打通重写、数值映射头（`X-WeatherMap-Min/Max-Value`）与客户端着色验证。
- [ ] **Phase 3（核心降水雷达与未来降水）**：接入国内雷达栅格数据源，在 VPS 完成 Web Mercator `512×512` 切片，使用 `astcenc`（或轻量 ASTC 8×8 编码器）封装为标准 KTX1（`0x93b7`）并配合本地缓存返回。
