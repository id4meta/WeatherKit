# WeatherKit (Cloudflare Workers)

基于 [NSRingo/WeatherKit](https://github.com/NSRingo/WeatherKit) 深度改造的 Cloudflare Workers WeatherKit 服务端点，面向 Apple 天气 `/api/v2/weather/` 与 `/api/v3/weather/`（协议层依赖 `@nsringo/weatherkit@2.1.1`，CN 空气质量归属名称显示为 **`AeroMetric`**）。

- **中国大陆及管辖海域**：
  - **彩云天气 v2.6**：实况天气、分钟级降水、逐小时预报、逐日预报。
  - **和风天气（QWeather）**：实时空气质量（污染物 + 国标 `HJ6332012` 指数）、昨日空气质量对比与灾害预警（两层架构，失败直接回退苹果原厂，不回落彩云）。
  - **iOS 27「重点」降水摘要（WK3 `slot#15`）**：原厂为空时自动生成未来 48 小时中文降水过程摘要。
- **港澳台与海外**：零注入、零解码，原生流式透传 Apple 上游响应（保留 JWT、`If-None-Match`、`304` 与原生 `gzip` 压缩）。
- **故障隔离（fail-closed）**：解码、编码、超时或上游异常时保留 Apple 原厂数据，并自动收短缓存 TTL，避免客户端长时间锁定旧状态。

## 核心定制与优化

1. **Workers 智能路由、并发安全与冷启动并行**（`wrangler.jsonc`、`src/Hono.js`、`src/function/runtimeGuards.mjs`、`src/function/setENV.mjs`）
   - 基于 `hono/tiny` + `nodejs_compat`，开启 Cloudflare **Smart Placement（`placement.mode: "smart"`）** 自动将计算调度至靠近上游接口的节点。
   - CN 请求并行发起 Apple 上游回源（`4000ms` 超时）、`Response.mjs` 动态加载、彩云预取，以及和风实时 AQI / 城市网格 / 昨日 AQI 预热（`prefetchedQWeatherView` 在 v2 / v3 二进制与 v3 JSON 三分支统一复用）；非 CN 请求走 `8000ms` 响应头超时的流式直通，不加载编解码与注入模块。
   - Cloudflare Workers 运行时自动跳过跨请求 Singleflight I/O Promise 共享，规避挂起与跨请求取消问题；`caches.default` 读写统一加超时守卫（读 `400ms` / 写 `2500ms`，并吞没超时后的迟到拒绝）；非 Surge/Loon 环境走原生 `fetch` + `AbortController`。
   - 基于 `AsyncLocalStorage.run({ logLevel: "WARN" }, ...)` 实现请求级日志分级隔离，解锁 `@nsnanocat/util` 私有 `#level`，生产默认 `WARN`（`ℹ️` INFO 日志归零）。
   - 只读 `Configs` 在 `setENV.mjs` 中深冻结后按引用复用，避免每请求深克隆。

2. **中国大陆 AQI：和风天气 → 苹果原厂两层架构**（`src/class/QWeather.mjs`、`src/process/Response.mjs`）
   - 默认污染物、指数与昨日对比均切至和风天气（`AirQuality.Comparison.Yesterday.IndexProvider = "QWeather"`），失败保留苹果原厂，不回落彩云。
   - 单位归一化（兼容 `μg/m³` / `µg/m³` / `ug/m3` / `mg/m³` → `μg/m3`、`ppm` → `ppb`）；国内 `HJ6332012` 有效时固定 `isSignificant: true`（保持原厂紧凑横幅），并清除原厂空壳残留的 `temporarilyUnavailable: true` 标记。
   - 原厂已有有效 `metadata` 时通过 `mergeDefinedFields` 合并和风 `expireTime` / `readTime` / `reportedTime`（缺失时补 `sourceType`），确保刷新周期与数据源同步。
   - `InjectComparison` 设有独立 `800ms` 超时与异常降级，避免历史对比拖垮或丢弃实时 AQI；实时与历史空气接口均内置 HTTP/业务码 `403` / `429` **10 分钟账号级熔断**（历史接口先判状态码再解析 JSON），`GetLocationsGrid` 超时收紧至 `2500ms`。
   - 统一移除第三方图标（`providerLogo`）与第三方官网归属链接，CN AQI 归属名称统一显示 `AeroMetric` 并指向本仓库 `https://github.com/id4meta/WeatherKit`。

3. **iOS 27「重点」降水摘要（WK3 `slot#15`）中文注入**（`src/class/Highlights.mjs`）
   - 原厂 `slot#15` 为空时，基于逐小时预报聚合未来 48 小时内最多 3 段中文降水过程摘要（与 `forecastNextHour` 互斥展示），采用尾部追加 arena 并原地改写 `items` 偏移量，不动其他根表槽位。
   - 使用 `hourCycle: "h23"` 修复午夜 `24:00` 边界；`Intl.DateTimeFormat` 缓存做 LRU 上限 `16`；非法时区自动回退 `Asia/Shanghai`。

4. **WK3 FlatBuffer 惰性编解码与形态适配**（`src/class/WeatherKit3.mjs`、`src/process/Response.mjs`）
   - 仅解码选中的可注入产品与需清理归属信息的产品，其余根产品与解码失败产品保留原始 arena，兼容系统迭代新增未知槽位。
   - 写入前自动适配 WK3 字段形态（`conditionCode` 标量转数组、`precipitationAmount` 标量转区间对象）；无变更不重编码，编码失败 fail-closed 回退原体。

5. **高精度地理围栏与港澳台直通**（`src/function/mainlandChinaFence.mjs`、`src/function/resolveCountry.mjs`、`src/process/Request.mjs`）
   - 显式 `country=CN` 时先做 GCJ-02 反算 WGS-84 再判定围栏（发往上游天气源的原始坐标不变）；港澳台坐标优先识别并在回源 Apple 前改写为 `HK` / `MO` / `TW`，仅 CN 分支剥离 `If-None-Match` / `If-Modified-Since`。

6. **彩云 v2.6 Weibull 降水曲线校准**（`src/class/ForecastNextHour.mjs`）
   - 使用 Weibull 映射核 `3 * (1 - Math.exp(-0.14430079 * ((intensity * multiplier) ** 0.83622721)))`，归零阈值 `0.08 mm/h`（保留 `0 < perceived < 0.1` 落入 `POSSIBLE_*`）；`mmph` 按相态缩放（`RAIN: 1.0` / `SNOW: 3.35` / `SLEET: 1.75` / `HAIL: 1.5`），连续降水段内部做 `[0.25, 0.5, 0.25]` 三点轻平滑。

7. **多级缓存（L1/L2 SWR）、预取键对齐与动态 TTL**（`src/class/ColorfulClouds.mjs`、`src/class/QWeather.mjs`、`src/function/availabilityCache.mjs`、`src/process/Response.mjs`）
   - `normalizeHourlyBegin` 在 ≥21:00（UTC+8）时滚至次日东八区零点，且 `#HourlyCacheHit` 保留 3 小时首段容差，对齐苹果 `forecastStart` 与预取键；半热路径跳过重复 L2 查询。
   - 彩云 L1 按大包权重 `4` / 小包权重 `1` 封顶 `192`；和风热路径移除 `structuredClone` 与多余深拷贝。
   - 防缓存毒化：拒绝缓存核心数组为空、缺关键实况字段或 `minutely.server_time >= 85` 分钟的陈旧响应；预警接口仅缓存 2xx 合法结构。
   - 响应头与压缩：CN v3 正常响应 `Cache-Control: private, max-age=120`，回落原厂压至 `private, max-age=60` 并附加 `X-WK-Fallback: apple-short-ttl`（同时截断回落产品 `expireTime` 至 `90s` / `180s`），错误响应 `no-store`；非 CN 流式透传与 `>= 2KB` 响应自动启用 Workers 原生 `CompressionStream("gzip")`。

8. **访问控制与凭据隔离**（`src/runtime/authMiddleware.mjs`、`src/function/credentials.mjs`、`src/function/sanitizeLog.mjs`、`src/class/HonoWorkerAdapter.mjs`）
   - 校验路径前缀白名单、防 `%2f` / `..` 穿越与 Apple UA（预警详情 WebView 另验 `AppleWebKit` + `weatherkit.apple.com` 来源头）。
   - 支持 `PROXY_AUTH_SECRET`（SHA-256 + 恒时比较），启用后自动为预警详情链接签发 `3600s` 短时效 HMAC 签名（`exp` / `sig`）。
   - `x-proxy-auth`、`cf-*` 等私有头在转发上游前剥离；日志坐标按 2 位小数分桶，Token / Key 与请求体读取异常统一脱敏（`warn` 级）。

## 端点与配置

### 受控端点

| 路径 | 行为 |
| --- | --- |
| `/` | 健康检查，返回 `OK` |
| `/api/v1/availability/` | 合并能力列表，L1/L2 SWR 缓存（软 `3600s` / 硬 `21600s`） |
| `/api/v1/airQualityScale/` | `HK.AQHI` / `CN.AQHI` 本地构建，其余透传 |
| `/api/v2/weather/` | WK2 FlatBuffer 处理（仅 CN 注入） |
| `/api/v3/weather/` | WK3 FlatBuffer / JSON 处理（仅 CN 注入，含 `slot#15`） |
| `/api/v1/weatherAlerts` | 预警详情页（和风 API / HTML 抓取或彩云） |

### 环境变量（Workers Secrets）

| 变量名 | 必填 | 用途 |
| --- | --- | --- |
| `CAIYUN_TOKEN` | 建议 | 彩云天气 v2.6 API Token |
| `QWEATHER_TOKEN` | 国内 AQI / 预警必填 | 和风天气 API Key / JWT（需在和风控制台开通实时空气质量；昨日对比需开通「历史数据 / 时光机」权限） |
| `QWEATHER_HOST` | 建议 | 和风专属 API Host（默认 `devapi.qweather.com`，仅放行 `*.qweather.com` / `*.qweatherapi.com`） |
| `PROXY_AUTH_SECRET` | 强烈建议 | 启用后校验 `X-Proxy-Auth` 请求头；预警详情页自动签发 `exp` / `sig` |
| `WAQI_TOKEN` | 可选 | WAQI API Token |

### 缓存与 TTL 总表

| 数据 / 缓存层 | 软 TTL | 硬 TTL | 客户端 `expireTime` | 备注 |
| --- | --- | --- | --- | --- |
| 彩云 `realtime` / `minutely` | `45s` | `120s` | 降水 `120s` / 无雨 `300s`（扣 `ageSec`，下限 `30s`） | 起雨前自动收紧至起雨点 |
| 彩云 `hourly` | `600s` | `1800s` | `3600s`（扣 `ageSec`） | 跨日键归一 + 3h 首段容差 |
| 彩云 `daily` | `1200s` | `3600s` | `3600s`（扣 `ageSec`） | 东八区日界归一 |
| 和风实时 AQI（`air-current`） | `600s` | `1800s` | `min(now+3600s, 软过期)`；SWR 给 `now+60s` | 64 槽 LRU + SWR + `403/429` 熔断 `10min` |
| 和风昨日 AQI（`historical-air`） | — | `6h` | 不影响实时 AQI | 64 槽 LRU + `800ms` 超时 + `403/429` 熔断 `10min` |
| 和风城市网格（`locations-grid`） | — | `30d` | — | 支持 `ETag` 协商与过期旧值兜底 |
| 和风预警（API / HTML） | — | 有预警 `180s` / 空 `60s` | 透传预警有效与过期时间 | 32 槽 LRU，回读扣剩余 TTL |
| `/api/v1/availability/` | `3600s` | `21600s` | HTTP `private, max-age=<剩余软TTL, ≥60s>` | 128 槽 LRU，仅缓存合并后的 200 数组 |

> HTTP `Cache-Control`：CN v3 正常注入 `private, max-age=120`；回落苹果 `private, max-age=60` 并带 `X-WK-Fallback: apple-short-ttl`；错误响应 `no-store`。

## 部署与 CI 门禁

```bash
npm run dev:worker            # 本地启动 Workers 开发服务
npm run deploy                # 部署到 Cloudflare Workers（npx wrangler deploy --minify）
npm test                      # 运行全部单元测试（node --test tests/*.test.mjs）
```

推送到 `main` 会触发 `.github/workflows/deploy-workers.yml`：
1. 在 Node.js 22 上执行 `npm ci`（需 `PACKAGE_TOKEN` 或 `GITHUB_TOKEN` 拉取 GitHub Packages 依赖 `@nsringo/weatherkit@2.1.1`）。
2. 先运行核心单测门禁（47 个通过的核心测试文件；6 个含上游历史断言遗留的文件暂未纳入阻断门禁）。
3. 门禁通过后使用 `CLOUDFLARE_API_TOKEN` 与 `CLOUDFLARE_ACCOUNT_ID` 自动执行 `npx wrangler deploy --minify`。

## 客户端接入

将 `<YOUR_ENDPOINT>` 替换为你的 Workers 域名（不含 `https://`），将 `<YOUR_SECRET>` 替换为与 Cloudflare Secrets 中 `PROXY_AUTH_SECRET` 一致的密钥；确保已信任对应代理工具的 MITM CA 证书，并将 `<YOUR_ENDPOINT>` 设为 `DIRECT`。

### Surge / Shadowrocket

> Surge 处理顺序为 **`[Header Rewrite]` → `[URL Rewrite]`**，因此 `[Header Rewrite]` 必须匹配原始 `weatherkit.apple.com` 的 6 条重写路径（未启用 `PROXY_AUTH_SECRET` 时可省略 `[Header Rewrite]`）。

```ini
[Rule]
DOMAIN,<YOUR_ENDPOINT>,DIRECT
DOMAIN,weather-analytics-events.apple.com,REJECT-DROP
DOMAIN-SUFFIX,tthr.apple.com,REJECT-DROP
DOMAIN,tether.edge.apple,REJECT-DROP
AND,((OR,((IP-ASN,714,no-resolve),(IP-ASN,6185,no-resolve))),(PROTOCOL,QUIC),(NOT,((DOMAIN,mask-api.icloud.com)))),REJECT-NO-DROP

[Header Rewrite]
http-request ^https?:\/\/weatherkit\.apple\.com\/api\/v1\/availability\/ header-add X-Proxy-Auth <YOUR_SECRET>
http-request ^https?:\/\/weatherkit\.apple\.com\/api\/v2\/weather\/ header-add X-Proxy-Auth <YOUR_SECRET>
http-request ^https?:\/\/weatherkit\.apple\.com\/api\/v3\/weather\/ header-add X-Proxy-Auth <YOUR_SECRET>
http-request ^https?:\/\/weatherkit\.apple\.com\/api\/v1\/airQualityScale\/ header-add X-Proxy-Auth <YOUR_SECRET>
http-request ^https?:\/\/weatherkit\.apple\.com\/api\/v1\/weatherAlerts\?(?:[^#]*&)?ids=[^&#]*-[0-9]{9}(?:&[^#]*)?$ header-add X-Proxy-Auth <YOUR_SECRET>
http-request ^https?:\/\/weatherkit\.apple\.com\/api\/v1\/weatherAlerts\?(?:[^#]*&)?ids=-?[0-9]+(?:\.[0-9]+)?(?:,|%2[Cc])-?[0-9]+(?:\.[0-9]+)?(?:&[^#]*)?$ header-add X-Proxy-Auth <YOUR_SECRET>

[URL Rewrite]
^https?:\/\/weatherkit\.apple\.com\/api\/v1\/availability\/ https://<YOUR_ENDPOINT>/api/v1/availability/ header
^https?:\/\/weatherkit\.apple\.com\/api\/v1\/airQualityScale\/ https://<YOUR_ENDPOINT>/api/v1/airQualityScale/ header
^https?:\/\/weatherkit\.apple\.com\/api\/v2\/weather\/ https://<YOUR_ENDPOINT>/api/v2/weather/ header
^https?:\/\/weatherkit\.apple\.com\/api\/v3\/weather\/ https://<YOUR_ENDPOINT>/api/v3/weather/ header
^https?:\/\/weatherkit\.apple\.com\/api\/v1\/weatherAlerts\?((?:[^#]*&)?ids=[^&#]*-[0-9]{9}(?:&[^#]*)?)$ https://<YOUR_ENDPOINT>/api/v1/weatherAlerts?$1 header
^https?:\/\/weatherkit\.apple\.com\/api\/v1\/weatherAlerts\?((?:[^#]*&)?ids=-?[0-9]+(?:\.[0-9]+)?(?:,|%2[Cc])-?[0-9]+(?:\.[0-9]+)?(?:&[^#]*)?)$ https://<YOUR_ENDPOINT>/api/v1/weatherAlerts?$1 header

[MITM]
hostname = %APPEND% weatherkit.apple.com
```

### Loon / Stash

仓库 `modules/` 目录保留了上游重写模块模板（Loon 使用 `[Rewrite]` 且 `[MITM]` 不写 `%APPEND%`；Stash 使用 `transparent`），导入后请将端点替换为 `<YOUR_ENDPOINT>`，若服务端启用了 `PROXY_AUTH_SECRET` 需同时补上对应的 `X-Proxy-Auth` 请求头规则。

### 快速验证

- **鉴权校验**：不带 `X-Proxy-Auth` 访问 `https://<YOUR_ENDPOINT>/api/v1/availability/28.228/112.939?country=CN`（带 `User-Agent: Weather/1.0`）应返回 `403`；携带正确 `X-Proxy-Auth` 应透传至上游（无 Apple JWT 时返回 `401 {"reason": "MISSING JWT"}`）。
- **真机刷新验证**：刷新 Apple 天气后确认 `/api/v3/weather/` 返回 `200`：
  - `X-WK-Source`：正常为 `cw=ColorfulClouds;nh=ColorfulClouds;h=ColorfulClouds;d=ColorfulClouds`（回落项显示 `Apple`）。
  - `Cache-Control`：CN v3 正常为 `private, max-age=120`；回落为 `private, max-age=60` 并带 `X-WK-Fallback: apple-short-ttl`。
  - 空气质量详情底部归属显示 `AeroMetric`，无第三方图标。

## 已知局限

1. **和风历史空气接口即将停服**：和风 `/v7/historical/air` 官方将于 **`2027-06-30`** 下线；届时需迁移至新版历史接口或调整昨日对比来源（停服 / 限额时 `800ms` 超时与 `403/429` 熔断会自动静默降级，不影响实时 AQI）。
2. **Cloudflare Workers 阶段暂不接管 `weather-map2.apple.com` 地图瓦片**：降水雷达与未来降水图层要求 `KTX1 + ASTC 8x8` GPU 压缩纹理，Workers 边缘环境不适合实时栅格切片与 ASTC 编码，留待后续 VPS 阶段评估。
3. **地图与「重点」卡片斜纹无法消除**：预警覆盖区或缺少雷达底图区域出现的斜纹属于客户端原生渲染 / 瓦片缺失表现，服务端注入无法去除。
4. **不支持原生 APNs 后台气象推送**：本项目仅在客户端主动请求 WeatherKit 接口时注入数据，系统级后台降雨提醒与极端天气弹窗仍依赖苹果原厂下发。
5. **iOS 原生「报告问题」入口无法移除**：该卡片为客户端本地 UI，非越狱无法通过改包隐藏；不点击提交即不会向苹果上报数据。
6. **部署安全与运行时依赖**：未启用 `PROXY_AUTH_SECRET` 时仅依赖路径前缀与 UA 校验，请勿公开部署域名；`caches.default`、`executionCtx.waitUntil` 与 `encodeBody: "manual"` 为 Cloudflare Workers 特性，迁移 Node.js / Bun / VPS 需替换为内存或 Redis 缓存及标准压缩；`wrangler.jsonc` 开启全量采样（`head_sampling_rate: 1`，默认级别 `WARN`）便于排查问题。
