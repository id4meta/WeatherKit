# WeatherKit (Cloudflare Workers)

基于 [NSRingo/WeatherKit](https://github.com/NSRingo/WeatherKit) 深度改造的 Cloudflare Workers 边缘服务端点（协议层依赖 `@nsringo/weatherkit@2.2.0`），面向 **Cloudflare Workers Free Plan（`< 10 ms` CPU / `50` 子请求）** 做了全链路重构与性能优化。

- **中国大陆及管辖海域**：彩云天气 v2.6（实况 / 分钟降水 / 逐小时 / 逐日）+ 和风天气（实时与昨日 AQI、灾害预警，归属名显示 **`AeroMetric`**）+ iOS 27「重点」中文降水摘要（WK3 `slot#15`）+ **自研 V13 `0.05°` 中国大陆 AQI 地图瓦片管线**。
- **港澳台与海外**：零注入、零解码，原生流式透传 Apple 上游响应（保留 JWT、`If-None-Match`、`304` 与原生 `gzip`）。
- **故障隔离（fail-closed）**：编解码、超时或上游异常时保留 Apple 原厂响应，并自动收短 `Cache-Control` / `expireTime`。

## 相比上游的核心工作

### 1. Cloudflare Workers Free Plan 架构重构
- **入口与调度**：基于 `hono/tiny` + `nodejs_compat` + **Smart Placement（`placement.mode: "smart"`）**；高频 `/api/v3/weather/` 惰性按需加载 AQI 瓦片模块，避免冷启动解析地形与高精国界。
- **并行预热与并发安全**：CN 请求在 `+0 ms` 并行发起 Apple 上游回源（`4000 ms` 超时）、`Response.mjs` 动态加载、彩云预取与和风 AQI / 昨日对比预热；非 CN 请求走 `8000 ms` 响应头超时的零拷贝流式透传。
- **运行守卫与日志隔离**：`caches.default` 统一加超时守卫（读 `400 ms` / 写 `2500 ms`）；通过 `AsyncLocalStorage` 实现请求级日志分级隔离（生产默认 `WARN`）；`setENV.mjs` 拦截云端字符串 `$argument` 污染并深冻结复用只读 `Configs`。

### 2. V13 `0.05°` 中国大陆 AQI 地图瓦片管线（全新自研）
- **GitHub Actions 离线预构建（每 30 分钟）**：`scripts/prebuild-aqi-grid.mjs` 融合 **SRTM/GMTED2010 `0.05°` 真实地形高程**（`751×1281`，约 5.5 km / 4 m 垂直精度）、**Open-Meteo CAMS** 物理大气扩散底场（交错抽样 + 限流退避规避 `600 点/分` 429）与 **CNEMC 1,580+ 官方国控站点**（降级自动切 WAQI + 18 个和风校准锚点），按国标 `HJ 633-2012` 同化并做双尺度山脊/河谷雕刻，输出 **WKAQ v1 紧凑二进制网格**（`china-aqi-grid.bin`，`1,924,094 B`）强推至 orphan 分支 `aqi-grid-data`。
- **Workers `< 10 ms` 实时渲染与跨境合成**：运行时仅需 1 次子请求零拷贝加载 `Uint16Array` 网格；不可变 `X-Grid-Generated-At` 绑定瓦片缓存键与 ETag，杜绝 5 分钟 SWR 复查触发缓存雪崩；跨境瓦片并行拉取 Apple `weather-map2` 原厂图层（`2000 ms` 超时，区分 `204/404` 与 `5xx`/超时防毒化港澳台与邻国图层）；经 `z<=5` 双线性 / `z>=6` 单调限幅 Catmull-Rom、去分支 Paeth 解码与原生 `node:zlib`（`level=1, memLevel=9`）+ `zlib.crc32` ETag 优化，全缩放 512×512 瓦片 CPU 压进 `< 10 ms`。

### 3. 大陆 AQI 两层架构与和风深度优化
- 默认切换为 **QWeather → Apple** 两层架构（不再回落彩云）；国标 `HJ6332012` 有效时固定 `isSignificant: true` 并清除残留 `temporarilyUnavailable: true`；移除第三方图标与官网归属链接。
- 单位归一化（`μg/m³`、`ppb`），补齐 `pm2p5` 首要污染物映射及无 `subIndexes` 时的 `Pollutants2AQI` 兜底；新增 `0.01°` 坐标级 `ResolveLocationInfo` L1+L2 缓存（跳过冷启动 518 KB 城市网格解析）；实时与历史接口内置 `403/429` **10 分钟熔断**，`InjectComparison` 独立 `800 ms` 超时降级。

### 4. WK3 FlatBuffer 惰性编解码与 iOS 27「重点」注入
- `WeatherKit3.mjs` 仅解码选中的可注入槽位，保留未知/未来根产品的原始 arena；写入前自动适配字段形态（标量转数组/区间对象），无变更不重编码，失败 fail-closed 回退原体。
- `Highlights.mjs` 在原厂 `slot#15` 为空时，基于逐小时预报聚合未来 48 小时最多 3 段中文降水过程摘要（与 `forecastNextHour` 互斥），通过尾部追加 arena 原地改写 `items` 偏移量，内置 `safeF32` 防 `NaN` 导致客户端静默丢卡。

### 5. 高精度地理围栏与彩云 v2.6 降水校准
- **围栏纠偏**：显式 `country=CN` 时先做 3 次迭代 GCJ-02 → WGS-84 反算（误差 `< 1e-8°`，不修改发往上游的原始坐标）；大陆与管辖海域采用 5 个多边形（1,107 顶点，含厦门大嶝/小嶝岛补丁），香港采用 23 顶点深圳河折线，澳门采用 84 顶点官方多边形（释放横琴/湾仔），港澳台回源 Apple 前自动修正为 `HK` / `MO` / `TW`。
- **降水校准**：Weibull 曲线（`a = 0.14430079, b = 0.83622721`，`0.08 mm/h` 归零阈值，相态系数 `RAIN: 1.0 / SNOW: 3.35 / SLEET: 1.75 / HAIL: 1.5`），修复微弱回波误判 `DRIZZLE`、21:00–23:59 CST 跨日丢数据与 WK2 枚举兼容；实况与分钟降水统一 `120 s`（有雨）/ `300 s`（无雨）两档动态过期。

### 6. Fail-Closed 鉴权与脱敏
- Workers 生产运行时强制校验 `PROXY_AUTH_SECRET`（未配置直接 `403` fail-closed），采用 SHA-256 恒时比较校验 `X-Proxy-Auth`；预警详情 WebView 自动签发 `3600 s` HMAC 查询签名（`exp` / `sig`）；路径穿越拦截与 Apple UA 校验；转发上游前剥离私有头，日志统一脱敏坐标与凭据。

## 受控端点

| 路径 | 行为 |
| --- | --- |
| `/` | 健康检查，返回 `OK` |
| `/api/v1/availability/` | 合并能力列表（L1/L2 SWR，软 `3600 s` / 硬 `21600 s`） |
| `/api/v1/airQualityScale/` | `HK.AQHI` / `CN.AQHI` 本地构建，其余透传 |
| `/api/v2/weather/` | WK2 FlatBuffer 处理（仅 CN 注入） |
| `/api/v3/weather/` | WK3 FlatBuffer / JSON 处理（仅 CN 注入，含 `slot#15`） |
| `/api/v1/weatherAlerts` | 预警详情页（和风 API / HTML 或彩云，支持 `exp`/`sig` 鉴权） |
| `/api/v1/mapOverlay/airQuality`、`/v1/mapOverlay/airQuality` | 中国大陆 `0.05°` AQI 16-bit 灰度 PNG 瓦片渲染与 Apple 跨境合成 |

## 部署、环境变量与 CI

```bash
npm run dev:worker   # 本地启动 Workers 开发服务
npm run deploy       # 手动部署（npx wrangler deploy --minify）
npm test             # 运行全部单元测试（node --test tests/*.test.mjs，55 个测试文件）
```

**Cloudflare Workers Secrets / 环境变量**：

| 变量名 | 必填 | 说明 |
| --- | --- | --- |
| `PROXY_AUTH_SECRET` | **Workers 生产必填** | 预共享密钥，未配置时除 `/` 外全部返回 `403`；同时用于签发预警页 `exp` / `sig` |
| `CAIYUN_TOKEN` | 建议 | 彩云天气 v2.6 API Token |
| `QWEATHER_TOKEN` | 大陆 AQI / 预警必填 | 和风天气 API Key / JWT（昨日对比需开通历史数据权限） |
| `QWEATHER_HOST` | 建议 | 和风专属 API Host（默认 `devapi.qweather.com`，仅放行 `*.qweather.com` / `*.qweatherapi.com`） |
| `WAQI_TOKEN` | 可选 | WAQI API Token |
| `AQI_PREBUILT_GRID_URL` | 可选 | 自定义预构建网格地址（默认指向本仓库 `aqi-grid-data` 分支 `china-aqi-grid.bin`） |

**GitHub Actions 工作流**：
- `deploy-workers.yml`：推送 `main` 时执行 `npm ci`（需 `PACKAGE_TOKEN` 或 `GITHUB_TOKEN`）→ 运行全部 **55** 个单元测试 → 自动部署 Cloudflare Workers。
- `prebuild-aqi-grid.yml`：每 30 分钟定时生成 `china-aqi-grid.bin` 与 `meta.json` 并强推至 `aqi-grid-data` 分支（可选 Secrets：`WAQI_TOKEN`、`QWEATHER_API_KEY`、`QWEATHER_API_HOST`）。

## 客户端接入（Surge / Shadowrocket）

将 `<YOUR_ENDPOINT>` 替换为你的 Workers 域名（不含 `https://`），`<YOUR_SECRET>` 替换为与 Cloudflare Secrets 中 `PROXY_AUTH_SECRET` 一致的密钥。仓库 `modules/` 目录保留上游模板，**默认不包含 `weather-map2` 瓦片重写**；如需启用大陆 AQI 地图图层，取消下方注释并在 `[MITM]` 追加 `weather-map2.apple.com`。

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
# 可选：启用大陆 AQI 地图图层时必须同步加鉴权头
# http-request ^https?:\/\/weather-map2\.apple\.com\/(api\/)?v1\/mapOverlay\/airQuality header-add X-Proxy-Auth <YOUR_SECRET>

[URL Rewrite]
^https?:\/\/weatherkit\.apple\.com\/api\/v1\/availability\/ https://<YOUR_ENDPOINT>/api/v1/availability/ header
^https?:\/\/weatherkit\.apple\.com\/api\/v1\/airQualityScale\/ https://<YOUR_ENDPOINT>/api/v1/airQualityScale/ header
^https?:\/\/weatherkit\.apple\.com\/api\/v2\/weather\/ https://<YOUR_ENDPOINT>/api/v2/weather/ header
^https?:\/\/weatherkit\.apple\.com\/api\/v3\/weather\/ https://<YOUR_ENDPOINT>/api/v3/weather/ header
^https?:\/\/weatherkit\.apple\.com\/api\/v1\/weatherAlerts\?((?:[^#]*&)?ids=[^&#]*-[0-9]{9}(?:&[^#]*)?)$ https://<YOUR_ENDPOINT>/api/v1/weatherAlerts?$1 header
^https?:\/\/weatherkit\.apple\.com\/api\/v1\/weatherAlerts\?((?:[^#]*&)?ids=-?[0-9]+(?:\.[0-9]+)?(?:,|%2[Cc])-?[0-9]+(?:\.[0-9]+)?(?:&[^#]*)?)$ https://<YOUR_ENDPOINT>/api/v1/weatherAlerts?$1 header
# 可选：启用大陆 0.05° AQI 地图图层
# ^https?:\/\/weather-map2\.apple\.com\/(api\/)?v1\/mapOverlay\/airQuality https://<YOUR_ENDPOINT>/api/v1/mapOverlay/airQuality header

[MITM]
hostname = %APPEND% weatherkit.apple.com
```

**常用诊断响应头**：
- 天气接口：`X-WK-Source`（如 `cw=ColorfulClouds;nh=ColorfulClouds;h=ColorfulClouds;d=ColorfulClouds`）、`X-WK-Fallback: apple-short-ttl`（回落时附加）。
- AQI 瓦片：`X-AQI-Tile-Cache`、`X-AQI-Grid-Source`（如 `prebuilt:cnemc+cams`）、`X-AQI-Grid-Epoch`、`X-AQI-Station-Count`、`X-AQI-Border-Composite`。

## 已知局限

1. **降水雷达图层暂不接管**：`weather-map2.apple.com` 的 `precipitationForecastByFrameTime` 要求 `KTX1 + GL_COMPRESSED_RGBA_ASTC_8x8_KHR`（`512×512`），Workers 环境不适合实时编码 ASTC 纹理，目前仅接管 `airQuality` 16-bit 灰度 PNG 图层。
2. **和风历史空气接口停服**：`/v7/historical/air` 官方将于 `2027-06-30` 下线，届时 `800 ms` 超时与熔断将自动静默降级，不影响实时 AQI。
3. **客户端原生限制**：不支持 APNs 后台气象推送；无法隐藏客户端原生「报告问题」入口与预警斜纹。
4. **Workers 特性耦合**：`caches.default` 与 `executionCtx.waitUntil` 面向 Cloudflare Workers，迁移至 Node.js / VPS 需替换缓存实现；`wrangler.jsonc` 保留 `head_sampling_rate: 1` 以便排查线上日志。
