# WeatherKit

[NSRingo/WeatherKit](https://www.google.com/search?q=https%3A%2F%2Fgithub.com%2FNSRingo%2FWeatherKit) 的私有维护 Fork，部署于 Cloudflare Workers（Smart Placement），作为 Apple 天气 App 的自定义 WeatherKit 服务端点。协议层依赖 `@nsringo/weatherkit` `2.1.1`，支持 `/api/v2/weather/`（WK2）与 `/api/v3/weather/`（WK3）。

## 概述

- 中国大陆及管辖海域坐标：注入彩云天气 v2.6 的实况、逐分钟、逐小时、逐日与空气质量数据；预警详情通过和风天气或彩云补充。
- 港澳台与海外坐标：零注入、零解码，原生流式透传 Apple 上游响应，保留请求头（含 JWT 与 `If-None-Match`）与上游 `304`。
- 异常降级（fail-closed）：解码、编码或上游超时失败时保留 Apple 原厂数据，并收短缓存头与 `expireTime`，避免客户端长时间锁定旧状态。

## 相对原版（上游 iRingo WeatherKit）的核心改动

以下改动均基于当前仓库源码与 git 提交记录核对：

1. **纯 Cloudflare Workers 部署与冷启动并行**（`wrangler.jsonc`、`src/Hono.js`、`b6a98dd`）
   - 入口为 `src/Hono.js`（`hono/tiny`），开启 `nodejs_compat` 与 `placement.mode: "smart"`，通过 `.github/workflows/deploy-workers.yml` 使用 `npx wrangler deploy --minify` 部署。
   - CN 天气请求并行发起 Apple 上游回源（`4000ms` 超时）、`import("./process/Response.mjs")` 与彩云数据预取；非 CN 天气请求走响应头超时 `8000ms` 的流式透传，不加载注入与 FlatBuffer 编解码模块。
   - 只读 `Configs` 在 `src/function/setENV.mjs` 中深冻结后按引用复用，省去每请求深克隆。
2. **访问控制与凭据隔离**（`src/runtime/authMiddleware.mjs`、`src/function/credentials.mjs`、`src/function/sanitizeLog.mjs`）
   - 入口统一校验路径前缀白名单、防 `%2f`/`..` 穿越与 Apple UA（预警详情页另行放行 `AppleWebKit` + `https://weatherkit.apple.com` Origin/Referer）。
   - 支持可选 `PROXY_AUTH_SECRET`（`X-Proxy-Auth` 恒时比较）；启用后预警详情链接自动附带短时效 HMAC 签名（`exp`/`sig`，有效期 `3600s`）。
   - `x-proxy-auth`、`cf-*` 等私有/边缘头列入黑名单不转发上游；日志对坐标按 2 位小数分桶并对彩云 v2.6 URL、查询参数 `token/key/api_key` 与 `x-qw-api-key` 打码。
3. **高精度地理围栏与非 CN 零注入透传**（`src/function/mainlandChinaFence.mjs`、`src/function/resolveCountry.mjs`、`src/process/Request.mjs`）
   - 显式 `country=CN` 时先做 GCJ-02 反算 WGS-84 再判定围栏（不改发往彩云的原始坐标）；港澳台边界优先，命中后发往 Apple 上游前改写为 `HK`/`MO`/`TW`，并仅对 CN 分支剥离 `If-None-Match`/`If-Modified-Since`。
4. **WK3 FlatBuffer 透传安全与形态适配**（`src/class/WeatherKit3.mjs`、`src/process/Response.mjs`）
   - 基于 `@nsnanocat/flatbuffer-root` 的 `FlatBufferRootProcessor` 惰性注册表类，仅解码选中产品与归属清理产品；其余根产品与解码失败产品保留原始 arena，避免 OS 更新导致未知槽位丢失。
   - 写入前调用 `adaptWK3ConditionCode`（标量转单元素数组）与 `adaptWK3PrecipitationAmount`（标量转 `{ expected, minimum, maximum }`）；无变更不重编码，编码失败 fail-closed 回退原体。
5. **彩云 v2.6 Weibull 降水曲线校准与平滑**（`src/class/ForecastNextHour.mjs`）
   - 采用 Weibull 核 `3 * (1 - Math.exp(-0.14430079 * ((intensity * multiplier) ** 0.83622721)))`，三位小数四舍五入，上限 `3`，统一归零下限 `0.08 mm/h`（不做 `0.1` 下限钳制，保留 `0 < perceived < 0.1` 落入 `POSSIBLE_*`）。
   - `caiyun_mmph` 标尺口径全相态统一 `multiplier = 1.0`；默认 `mmph` 液态水当量口径按 `RAIN: 1.0`、`SNOW: 3.35`、`SLEET: 1.75`、`HAIL: 1.5` 缩放。
   - `SmoothMinutes` 仅在连续降水段内部做 `[0.25, 0.5, 0.25]` 3 点轻平滑，跨分档（`>2` / `>1` / `>=0.1`）保留原值。
6. **动态 TTL、起雨窗口收紧与 `Cache-Control` 纪律**（`src/class/ColorfulClouds.mjs`、`src/class/ForecastNextHour.mjs`、`src/process/Response.mjs`、`3bba702`、`fbbc994`、`034ffa9`、`68ec8d6`）
   - `realtime` 与 `minutely` 软/硬 TTL 统一 `45s / 120s`；客户端 `expireTime` 按降水状态动态分档：降水期 `120s`、晴天无雨 `300s`（扣减缓存 `ageSec`，下限 `30s`），同包双端对齐为较小值。
   - `START`/`START_STOP` 窗口内若未来 `120s` 内即将起雨，不提前翻雨，但将双端 `expireTime` 收紧至起雨点（下限 `now+30s`）。
   - CN v3 正常响应 `Cache-Control: private, max-age=120`（对齐实况 `expireTime`）；回落 Apple 原厂数据时改为 `Cache-Control: private, max-age=60`，错误响应 `no-store`、`X-WK-Fallback: apple-short-ttl`，并截断回落数据集 `metadata.expireTime`（`currentWeather` / `forecastNextHour` 上限 `now+90s`，其余 `now+180s`）。
7. **L1/L2 SWR、Singleflight 与防毒化加固**（`src/class/ColorfulClouds.mjs`、`src/function/availabilityCache.mjs`、`449d157`）
   - `realtime`/`minutely`/`hourly`/`daily` 走进程内 L1（上限 192、权重清扫）+ Edge L2 `caches.default`；`/api/v1/availability/` 独立走 L1（128 条）+ L2 SWR 缓存（软 `3600s` / 硬 `21600s`）。
   - 拒绝缓存核心数组为空、`realtime` 缺温度/天况、`minutely` 的 `server_time` 距今满 `85` 分钟的响应，并在 L1/L2 读回时淘汰。
   - `Singleflight`（`inflightFetches`）合流与 `#PrefetchKindCheck` 命中均按真实 `cachedAt` 记录 `ageSec` 扣减 `expireTime`。
   - `peekCachedNextHour` 在单拉实况时优先读 L1 并回退 L2，零回源构造临时逐分钟扶正状态。
8. **可观测性配置**（`wrangler.jsonc`、`3ce4890`）
   - 当前开启全量日志采样（`observability.logs.enabled: true`、`head_sampling_rate: 1`、`persist: true`、`invocation_logs: true`），排查间歇性回落完成后可回调降低配额占用。

9. **iOS 27「重点」降水摘要（WK3 `slot#15`）中文注入**（`src/class/Highlights.mjs`）
   - 中国大陆区域在苹果原厂 `slot#15` 为空时，基于逐小时预报自动合成未来 48 小时内的中文降水重点摘要（最多 3 段，与 `forecastNextHour` 互斥展示）；原厂非空时透传，异常时 `try/catch` 回退原厂原始字节。
10. **偏远县域 AQI 三级兜底（纯彩云源）**（`src/class/ColorfulClouds.mjs`、`src/process/Response.mjs`）
    - 优先读取彩云 `/realtime` 的 `aqi.chn`，缺字段时使用同次响应的 `pm25` 现场换算国标 AQI，并在注入有效数据时清除苹果原厂空壳 `airQuality` 残留的 `temporarilyUnavailable: true` 标记；真正无人区或彩云无数据时保持留空（不填假 `0`）并将缓存缩短至 `max-age=60` 便于重试。
11. **缓存与压缩策略**（`src/process/Response.mjs`、`src/class/HonoWorkerAdapter.mjs`）
    - CN v3 正常响应设置 `Cache-Control: private, max-age=120`（回退态 `60`，错误 `no-store`）；非 CN 透传启用 Workers 原生 `gzip` 压缩并移除旧 `Content-Length`。

## 端点与环境变量

### 受控端点

| 路径 | 行为 |
| --- | --- |
| `/` | 健康检查，放行返回 `OK` |
| `/api/v1/availability/` | 合并能力列表，L1/L2 SWR 缓存 |
| `/api/v1/airQualityScale/` | `HK.AQHI` / `CN.AQHI` 本地量表构建，其余透传 |
| `/api/v2/weather/` | WK2 FlatBuffer 响应处理（仅 CN 注入） |
| `/api/v3/weather/` | WK3 FlatBuffer / JSON 响应处理（仅 CN 注入，未知根产品保留原始 arena） |
| `/api/v1/weatherAlerts` | 精确路径；支持预警详情 WebView |

### 环境变量与 Secrets

运行时由 `src/function/credentials.mjs` 与 `src/runtime/authMiddleware.mjs` 读取，优先级高于 `Settings` 与 `src/function/database.mjs` 默认值：

| 变量名 | 必填 | 用途 |
| --- | --- | --- |
| `CAIYUN_TOKEN` | 建议 | 彩云天气 v2.6 API Token |
| `QWEATHER_TOKEN` | 可选 | 和风天气 API Key |
| `QWEATHER_HOST` | 可选 | 和风天气 Host（默认 `devapi.qweather.com`，白名单限定 `*.qweather.com` / `*.qweatherapi.com`） |
| `WAQI_TOKEN` | 可选 | WAQI API Token |
| `PROXY_AUTH_SECRET` | 可选 | 启用后校验 `X-Proxy-Auth` 请求头（恒时比较）；预警详情自动签发 `exp`/`sig`（`3600s`） |

### 缓存与 TTL 一览

| 层级 | realtime | minutely | hourly | daily | availability |
| --- | --- | --- | --- | --- | --- |
| L1/L2 软 TTL | `45s` | `45s` | `600s` | `1200s` | `3600s` |
| L1/L2 硬 TTL | `120s` | `120s` | `1800s` | `3600s` | `21600s` |
| 客户端 `expireTime` | 降水 `120s` / 无雨 `300s`（扣 `ageSec`） | 降水 `120s` / 无雨 `300s`（扣 `ageSec`，`forecastEnd` 封顶） | `3600s`（扣 `ageSec`） | `3600s`（扣 `ageSec`） | N/A |
| HTTP `Cache-Control` | CN v3 正常 `private, max-age=120`；回落 `private, max-age=60`；错误 `no-store` | 同左 | 同左 | 同左 | `private, max-age` 按剩余软 TTL 动态计算（下限 `60s`） |

## 部署与测试

```bash
# 本地启动 Worker 开发服务
npm run dev:worker

# 部署到 Cloudflare Workers（入口 src/Hono.js，配置 wrangler.jsonc）
npm run deploy

# 运行单元测试（当前 package.json 未定义 test 脚本）
node --test tests/*.test.mjs
```

说明：依赖 `@nsringo/weatherkit@2.1.1` 托管于 GitHub Packages（`npm.pkg.github.com`），未配置读取令牌时安装依赖会返回 `401 Unauthorized`；`puppeteer` 等开发依赖要求 Node `>=20` / `>=22.12.0`。

## 客户端接入指南

将下方 `<YOUR_ENDPOINT>` 替换为你的 Workers 域名（不带 `https://`）。所有客户端均需拦截并信任对应 MITM CA 证书，且建议将 `<YOUR_ENDPOINT>` 设为 `DIRECT` 直连。

> 如果服务端配置了 `PROXY_AUTH_SECRET`，客户端需在发往 `<YOUR_ENDPOINT>` 的请求中附加 `X-Proxy-Auth: <YOUR_SECRET>` 请求头。

### 1. Surge（iOS / macOS，兼容 2019 过期授权）

2019 年过期授权不支持 Module 且不要开启 `h2 = true`，请直接将以下配置写入主配置文件的对应分段：

```ini
[Rule]
DOMAIN,<YOUR_ENDPOINT>,DIRECT
DOMAIN,weather-analytics-events.apple.com,REJECT-DROP
DOMAIN-SUFFIX,tthr.apple.com,REJECT-DROP
DOMAIN,tether.edge.apple,REJECT-DROP
AND,((OR,((IP-ASN,714,no-resolve),(IP-ASN,6185,no-resolve))),(PROTOCOL,QUIC),(NOT,((DOMAIN,mask-api.icloud.com)))),REJECT-DROP

[URL Rewrite]
^https?:\/\/weatherkit\.apple\.com\/api\/v1\/availability\/ https://<YOUR_ENDPOINT>/api/v1/availability/ header
^https?:\/\/weatherkit\.apple\.com\/api\/v1\/airQualityScale\/ https://<YOUR_ENDPOINT>/api/v1/airQualityScale/ header
^https?:\/\/weatherkit\.apple\.com\/api\/v2\/weather\/ https://<YOUR_ENDPOINT>/api/v2/weather/ header
^https?:\/\/weatherkit\.apple\.com\/api\/v3\/weather\/ https://<YOUR_ENDPOINT>/api/v3/weather/ header
^https?:\/\/weatherkit\.apple\.com\/api\/v1\/weatherAlerts\?([^#]*&ids=[^&#]*-[0-9]{9}(?:&[^#]*)?)$ https://<YOUR_ENDPOINT>/api/v1/weatherAlerts?$1 header
^https?:\/\/weatherkit\.apple\.com\/api\/v1\/weatherAlerts\?([^#]*&ids=-?[0-9]+(?:\.[0-9]+)?,-?[0-9]+(?:\.[0-9]+)?(?:&[^#]*)?)$ https://<YOUR_ENDPOINT>/api/v1/weatherAlerts?$1 header

[MITM]
hostname = %APPEND% weatherkit.apple.com
```

CA 信任检查（iOS）：系统「设置」→「通用」→「VPN 与设备管理」安装 Surge CA，再进入「通用」→「关于本机」→「证书信任设置」开启完全信任。

### 2. Shadowrocket（小火箭）

可直接导入仓库 `modules/iRingo.WeatherKit.Rewrite.srmodule` 并把 `endpoint` 参数改为 `<YOUR_ENDPOINT>`，或手动写入配置分段：

```ini
[Rule]
DOMAIN,<YOUR_ENDPOINT>,DIRECT
DOMAIN,weather-analytics-events.apple.com,REJECT-DROP
DOMAIN-SUFFIX,tthr.apple.com,REJECT-DROP
DOMAIN,tether.edge.apple,REJECT-DROP
AND,((OR,((IP-ASN,714,no-resolve),(IP-ASN,6185,no-resolve))),(PROTOCOL,QUIC),(NOT,((DOMAIN,mask-api.icloud.com)))),REJECT-DROP

[URL Rewrite]
^https?:\/\/weatherkit\.apple\.com\/api\/v1\/availability\/ https://<YOUR_ENDPOINT>/api/v1/availability/ header
^https?:\/\/weatherkit\.apple\.com\/api\/v1\/airQualityScale\/ https://<YOUR_ENDPOINT>/api/v1/airQualityScale/ header
^https?:\/\/weatherkit\.apple\.com\/api\/v2\/weather\/ https://<YOUR_ENDPOINT>/api/v2/weather/ header
^https?:\/\/weatherkit\.apple\.com\/api\/v3\/weather\/ https://<YOUR_ENDPOINT>/api/v3/weather/ header
^https?:\/\/weatherkit\.apple\.com\/api\/v1\/weatherAlerts\?([^#]*&ids=[^&#]*-[0-9]{9}(?:&[^#]*)?)$ https://<YOUR_ENDPOINT>/api/v1/weatherAlerts?$1 header
^https?:\/\/weatherkit\.apple\.com\/api\/v1\/weatherAlerts\?([^#]*&ids=-?[0-9]+(?:\.[0-9]+)?,-?[0-9]+(?:\.[0-9]+)?(?:&[^#]*)?)$ https://<YOUR_ENDPOINT>/api/v1/weatherAlerts?$1 header

[MITM]
hostname = %APPEND% weatherkit.apple.com
```

说明：确认小火箭中「HTTPS 解密」已开启，且 CA 证书已在 iOS「证书信任设置」中信任。

### 3. Loon

对应仓库 `modules/iRingo.WeatherKit.Rewrite.lpx`（Loon 使用 `[Rewrite]` 分段名，且 `[MITM]` 不写 `%APPEND%`）：

```ini
[Rule]
DOMAIN,<YOUR_ENDPOINT>,DIRECT
DOMAIN,weather-analytics-events.apple.com,REJECT-DROP
DOMAIN-SUFFIX,tthr.apple.com,REJECT-DROP
DOMAIN,tether.edge.apple,REJECT-DROP
AND,((OR,((IP-ASN,714,no-resolve),(IP-ASN,6185,no-resolve))),(PROTOCOL,QUIC),(NOT,((DOMAIN,mask-api.icloud.com)))),REJECT-DROP

[Rewrite]
^https?:\/\/weatherkit\.apple\.com\/api\/v1\/availability\/ https://<YOUR_ENDPOINT>/api/v1/availability/ header
^https?:\/\/weatherkit\.apple\.com\/api\/v1\/airQualityScale\/ https://<YOUR_ENDPOINT>/api/v1/airQualityScale/ header
^https?:\/\/weatherkit\.apple\.com\/api\/v2\/weather\/ https://<YOUR_ENDPOINT>/api/v2/weather/ header
^https?:\/\/weatherkit\.apple\.com\/api\/v3\/weather\/ https://<YOUR_ENDPOINT>/api/v3/weather/ header
^https?:\/\/weatherkit\.apple\.com\/api\/v1\/weatherAlerts\?([^#]*&ids=[^&#]*-[0-9]{9}(?:&[^#]*)?)$ https://<YOUR_ENDPOINT>/api/v1/weatherAlerts?$1 header
^https?:\/\/weatherkit\.apple\.com\/api\/v1\/weatherAlerts\?([^#]*&ids=-?[0-9]+(?:\.[0-9]+)?,-?[0-9]+(?:\.[0-9]+)?(?:&[^#]*)?)$ https://<YOUR_ENDPOINT>/api/v1/weatherAlerts?$1 header

[MITM]
hostname = weatherkit.apple.com
```

### 4. Stash

对应仓库 `modules/iRingo.WeatherKit.Rewrite.stoverride`（URL Rewrite 动作关键字为 `transparent`）：

```yaml
rules:
  - DOMAIN,<YOUR_ENDPOINT>,DIRECT
  - DOMAIN,weather-analytics-events.apple.com,REJECT-DROP
  - DOMAIN-SUFFIX,tthr.apple.com,REJECT-DROP
  - DOMAIN,tether.edge.apple,REJECT-DROP
  - AND,((OR,((IP-ASN,714,no-resolve),(IP-ASN,6185,no-resolve))),(PROTOCOL,QUIC),(NOT,((DOMAIN,mask-api.icloud.com)))),REJECT-DROP

http:
  mitm:
    - "weatherkit.apple.com"
  url-rewrite:
    - ^https?:\/\/weatherkit\.apple\.com\/api\/v1\/availability\/ https://<YOUR_ENDPOINT>/api/v1/availability/ transparent
    - ^https?:\/\/weatherkit\.apple\.com\/api\/v1\/airQualityScale\/ https://<YOUR_ENDPOINT>/api/v1/airQualityScale/ transparent
    - ^https?:\/\/weatherkit\.apple\.com\/api\/v2\/weather\/ https://<YOUR_ENDPOINT>/api/v2/weather/ transparent
    - ^https?:\/\/weatherkit\.apple\.com\/api\/v3\/weather\/ https://<YOUR_ENDPOINT>/api/v3/weather/ transparent
    - ^https?:\/\/weatherkit\.apple\.com\/api\/v1\/weatherAlerts\?([^#]*&ids=[^&#]*-[0-9]{9}(?:&[^#]*)?)$ https://<YOUR_ENDPOINT>/api/v1/weatherAlerts?$1 transparent
    - ^https?:\/\/weatherkit\.apple\.com\/api\/v1\/weatherAlerts\?([^#]*&ids=-?[0-9]+(?:\.[0-9]+)?,-?[0-9]+(?:\.[0-9]+)?(?:&[^#]*)?)$ https://<YOUR_ENDPOINT>/api/v1/weatherAlerts?$1 transparent
```

### 5. Quantumult X

仓库内的 `template/quantumultx.handlebars` 面向本地脚本模式（`script-response-body`）；若改为走本 Workers 端点，可参考以下 `url 307` 重写形态（**未在真机 QX 环境实测**）：

```ini
[filter_local]
host, <YOUR_ENDPOINT>, direct
host, weather-analytics-events.apple.com, reject
host-suffix, tthr.apple.com, reject
host, tether.edge.apple, reject

[rewrite_local]
^https?:\/\/weatherkit\.apple\.com\/api\/v1\/availability\/ url 307 https://<YOUR_ENDPOINT>/api/v1/availability/
^https?:\/\/weatherkit\.apple\.com\/api\/v1\/airQualityScale\/ url 307 https://<YOUR_ENDPOINT>/api/v1/airQualityScale/
^https?:\/\/weatherkit\.apple\.com\/api\/v2\/weather\/ url 307 https://<YOUR_ENDPOINT>/api/v2/weather/
^https?:\/\/weatherkit\.apple\.com\/api\/v3\/weather\/ url 307 https://<YOUR_ENDPOINT>/api/v3/weather/
^https?:\/\/weatherkit\.apple\.com\/api\/v1\/weatherAlerts\?([^#]*&ids=[^&#]*-[0-9]{9}(?:&[^#]*)?)$ url 307 https://<YOUR_ENDPOINT>/api/v1/weatherAlerts?$1
^https?:\/\/weatherkit\.apple\.com\/api\/v1\/weatherAlerts\?([^#]*&ids=-?[0-9]+(?:\.[0-9]+)?,-?[0-9]+(?:\.[0-9]+)?(?:&[^#]*)?)$ url 307 https://<YOUR_ENDPOINT>/api/v1/weatherAlerts?$1

[mitm]
hostname = weatherkit.apple.com
```

说明：QX 侧阻断 QUIC 的语法与 Surge `AND` 规则不同，建议配合客户端自带的 QUIC 屏蔽或 `ip-asn`/`dst-port 443` UDP 策略按需开启，避免影响 `mask-api.icloud.com`。

### 6. 快速验证与排障清单

1. **确认请求命中 Worker**：打开客户端请求日志，刷新 Apple 天气，检查 `weatherkit.apple.com/api/v3/weather/` 或 `/api/v1/availability/` 是否被重写至 `<YOUR_ENDPOINT>` 且返回 `200`。
2. **检查关键响应头**：
   - `X-WK-Source`：格式类似 `cw=ColorfulClouds;nh=ColorfulClouds;h=ColorfulClouds;d=ColorfulClouds`（回落项显示 `Apple`）。
   - `Cache-Control`：正常注入应为 `no-store`；回落时应为 `private, max-age=60` 并伴随 `X-WK-Fallback: apple-short-ttl`。
   - `/api/v1/availability/`：应返回 `private, max-age=<60..3600>`。
3. **常见现象**：
   - **未命中 Rewrite / 仍走 Apple 原厂**：检查是否漏加 QUIC 阻断规则（HTTP/3 绕过 MITM），或 CA 证书未在 iOS「证书信任设置」中启用完全信任。
   - **降水雷达图首屏空白**：iOS 天气在包含 `forecastNextHour` 时会请求 `weather-map2.apple.com` 的中国大陆雷达图瓦片（Apple 上游返回 `204`），切勿对 `weather-map2.apple.com` 开启 MITM 重写（原站校验 `HHMAC` 签名，改写路径会触发 `401`）；查看时手动切换至「12 小时」或其它图层即可。
   - **返回 `403`**：核对路径前缀、Apple UA，以及启用 `PROXY_AUTH_SECRET` 时是否携带正确的 `X-Proxy-Auth`。

## 目录结构

| 路径 | 职责 |
| --- | --- |
| `wrangler.jsonc` | Cloudflare Workers 部署、Smart Placement 与日志采样配置 |
| `src/Hono.js` | Worker 入口：鉴权、availability 缓存、并行预取、透传分流 |
| `src/class/HonoWorkerAdapter.mjs` | 路由重写、请求/响应头清理、流式 gzip、`$argument` 提取 |
| `src/process/Request.mjs` | 港澳台 `country` 改写、条件头剥离、量表与预警页处理 |
| `src/process/Response.mjs` | WK2/WK3 解码、预算控制、注入、实况对齐、脱敏与重编码 |
| `src/class/ColorfulClouds.mjs` | 彩云 v2.6 数据映射、L1/L2 SWR 缓存、Singleflight 与预取 |
| `src/class/ForecastNextHour.mjs` | Weibull 降水曲线、相态判定、平滑、Summary/Condition 生成 |
| `src/class/WeatherKit3.mjs` | WK3 FlatBuffer 惰性编解码门面 |
| `src/class/QWeather.mjs` | 和风预警详情页、昨日 AQI 与位置网格缓存 |
| `src/function/availabilityCache.mjs` | `/api/v1/availability/` L1/L2 SWR 缓存 |
| `src/function/credentials.mjs` | 运行时凭据解析与和风域名白名单 |
| `src/function/mainlandChinaFence.mjs` | 中国大陆及管辖海域地理围栏 |
| `src/function/sanitizeLog.mjs` | 日志坐标分桶与凭据脱敏 |
| `src/runtime/authMiddleware.mjs` | 路径、UA、可选 `PROXY_AUTH_SECRET` 访问控制 |
| `modules/` | Surge、Shadowrocket、Loon、Stash、Egern Rewrite 配置 |
| `tests/` | `node --test` 单元测试 |

## 已知局限 / 不支持的功能

1. **不支持中国大陆降水雷达瓦片图（`weather-map2`）**：苹果天气地图瓦片接口采用服务端 HHMAC 路径签名校验，无法通过反代替换或重签第三方雷达图层，大陆区域降水雷达图仍无法显示。
2. **地图与「重点」卡片斜纹无法消除**：部分地区（如预警覆盖区或无雷达底图区域）在天气地图及「重点」右侧缩略图出现的斜纹属于客户端原生渲染/瓦片缺失表现，服务端注入无法去除。
3. **不支持 APNs 后台气象推送**：本项目仅在客户端主动拉取 WeatherKit 接口时做实时数据注入，无法接入苹果官方 APNs 推送链路；因此未来一小时降水提醒、预警弹窗等系统级后台推送仍仅依赖苹果原厂，无法由彩云数据主动触发。

## 已知限制

- 未启用 `PROXY_AUTH_SECRET` 时仅依赖路径前缀与 UA 校验，请勿公开部署域名。
- `globalThis.caches?.default`、`executionCtx.waitUntil` 与 `Response(..., { encodeBody: "manual" })` 为 Cloudflare Workers 运行时特性；迁往 Node.js / Bun / VPS 时需替换为内存或 Redis 缓存及标准响应压缩。
- Cloudflare 免费额度下 CPU 与日请求数受全账号共享配额限制。
- 私有维护仓库，不向上游提交 PR。
