# iRingo WeatherKit

[NSRingo/WeatherKit](https://github.com/NSRingo/WeatherKit) 的 Fork，部署于 Cloudflare Workers（Smart Placement），作为 Apple 天气 App 的私有 WeatherKit 端点。基于上游 v4.0.0-beta4，协议包 `@nsringo/weatherkit` 2.1.1，支持 WK2 `/api/v2` 与 WK3 `/api/v3`。

数据来源：中国大陆及管辖海域的实况、逐分钟、逐小时、逐日与空气质量数据来自彩云天气 v2.6 接口，预警来自和风天气；港澳台与国外全量保留 Apple 上游原始数据。

部署：GitHub Actions（`.github/workflows/deploy-workers.yml`，手动触发）经 Wrangler 直推 Cloudflare Workers（`wrangler deploy --minify`，入口 `src/Hono.js`）。端点地址不公开。

## 请求链路

1. `src/Hono.js` 入口：先经 `src/runtime/authMiddleware.mjs` 访问控制（仅放行 API 前缀与 Apple 客户端 UA，其余 403，根路径 `/` 健康检查放行），再解析请求、判定国家、按需预热彩云数据；港澳台与国外走原生流式透传；大陆请求转发 Apple 上游取基础响应后注入彩云与和风数据。
2. `src/process/Request.mjs` 请求改写：港澳台 country 改写、缓存验证头剥离（availability 含在内）、airQualityScale 本地量表、预警详情页组装；availability 合并在 `Response.mjs`。
3. `src/process/Response.mjs` 响应处理：WK2/WK3 解码、数据集注入、实况同步、形态适配、重编码；失败数据集保留 Apple 原厂数据（fail-closed）。`Response.dev.mjs` 与 `Response.mjs` 字节一致。
4. `src/class/HonoWorkerAdapter.mjs` 响应写回：流式 Gzip、null-body 处理、缓存头收紧。

## 本 Fork 的改动

### 访问控制（`src/runtime/authMiddleware.mjs`）

- 仅放行 `/api/v1/availability/`、`/api/v1/airQualityScale/`、`/api/v1/weatherAlerts`（精确路径）、`/api/v2/weather/`、`/api/v3/weather/` 及其 `/weatherkit.apple.com` 对应前缀，且 User-Agent 须匹配 Apple 天气客户端特征；编码斜杠/反斜杠与点段穿越拒绝，其余返回 403。Hono 入口统一执行完整访问控制，Workers/Vercel 形态不裸奔。
- `/api/v1/weatherAlerts` 详情页另行放行：AppleWebKit UA，且 Origin 或 Referer 以 `https://weatherkit.apple.com` 开头。
- 中间件仅校验 User-Agent，可伪造；端点地址不公开是最重要的防线。
- 可选私有鉴权：设置环境变量 `PROXY_AUTH_SECRET` 后启用 `X-Proxy-Auth` 常量时间比对，缺头或错头 403；未设置时零影响、完全向后兼容。密钥只存环境变量，不进仓库。启用时预警详情页 WebView 无法带自定义头，详情链接自动携带短时效 HMAC 签名（`exp`/`sig`，1 小时）供中间件校验；客户端全路径注入该头亦可。
- 供应商凭据解析单点（`src/function/credentials.mjs`）：运行时环境变量 `CAIYUN_TOKEN`/`QWEATHER_TOKEN`/`QWEATHER_HOST`/`WAQI_TOKEN` 优先，其次 Settings，最后 database 默认值；和风 Host 强制官方域名白名单。

### 地区分流与地理围栏

- 仅中国大陆及管辖海域坐标进入彩云注入与重编码；港澳台与国外请求走原生流式透传，零注入、零解码，请求头（含 JWT 与 `If-None-Match`）原样转发，上游 304 天然透传。
- 国家判定顺序：显式非 CN 国家码原样返回；country=CN 时坐标为 GCJ-02，判定前迭代反算 WGS-84 纠偏（仅围栏判定，不改发往彩云的原始参数），无 country 时原样判定；港澳台边界优先（香港北界为 23 顶点 WGS-84 深圳河折线线性插值，落马洲及深港沿河口岸按河界切分；澳门为 84 顶点 WGS-84 官方多边形，沿十字门水道切分珠海湾仔/横琴与澳门妈阁/氹仔西缘，厦门大嶝岛/小嶝岛补丁判 CN、澎湖归台湾）；中国大陆及管辖海域走高精度多边形围栏（`src/function/mainlandChinaFence.mjs`，大陆主陆地、海南、舟山、涠洲、南澳等岛屿，渤海、黄海/东海中国侧含钓鱼岛、南海含三沙诸岛至曾母暗沙，金门/马祖显式排除）。
- 显式 country=CN 但坐标落在港澳台时改写为 HK/MO/TW；围栏外坐标不注入；远洋坐标删除 country 参数。
- 逐分钟与空气质量白名单仅 `["CN"]`；发往 Apple 上游前港澳台 country 改写为 HK/MO/TW。

### 逐分钟降水

- 雨强换算 Weibull 曲线：`perceived = 3 × (1 − exp(−0.14430079 × (k·I)^0.83622721))`，三位小数四舍五入，上限钳制 3、不做 0.1 下限钳制。参数按彩云 v2.6 官方分档校准（3.44 mm/h = 1.0、11.33 mm/h = 2.0、51.30 mm/h ≈ 2.938），避免国内彩云 mm/h 在苹果美区原厂低阈值曲线下柱高虚高。两种强度口径严格区分：
  - 液态水当量口径（`mmph`，和风真实降水量）：相态乘数 k 为 RAIN 1.00 / SNOW 3.35 / SLEET 1.75 / HAIL 1.50。
  - 彩云标尺口径（`caiyun_mmph`，彩云逐分钟 `precipitation_2h` 与实况 `local.intensity`）：彩云官方雨雪共用同一分档（0.08–3.44 小雨/雪、3.44–11.33 中雨/雪、11.33–51.30 大雨/雪、≥51.30 暴雨/雪），全相态统一 k=1.00，不做液态水当量二次放大。彩云雪强 1.5705 / 3.4412 / 10.5565 / 23.7107 mm/h 对应 perceived 0.569 / 1.000 / 1.935 / 2.609（柱高约 19% / 33% / 65% / 87%）。
  - 全相态统一归零下限 0.08 mm/h（彩云 v2.6 分钟级无降水定义，严格小于返回 0；0.08 mm/h RAIN perceived=0.052，落入 POSSIBLE_DRIZZLE）；不引入 precipitationChance 门控。
- 雨雪相态三级判定：显式文案优先（中英文词表，否定剥离），通用「降水」继承实况 skycon 相态，干球气温 0.5/2.5°C 双阈值兜底；不做温度硬覆盖，不用体感温度。单分钟相态优先于段相态。
- 降水概率自适应归一化：同一接口并存 0–1 与 0–100 两种口径，按实际值判定并钳制 [0, 100]；缺失返回 undefined，不回填 0。`precipitation_2h` 非数组或为空返回 undefined，不产出空分钟锁缓存；异常时清除残缺对象。
- 有效期动态分档（与实况双端统一）：有降水或预告降水 120 秒（同降水期实况），全无降水 300 秒（同晴天实况），以 forecastEnd 封顶；同包第三方注入实况与逐分钟 expireTime 双向对齐为较小者（下限 now+30 秒），防挂后台切回错峰单独重拉；START/START_STOP 当前无雨但 120 秒内起雨时不提前翻雨，双端 expireTime 进一步收紧至起雨点（下限 now+30 秒），防逐分钟自动推进与实况缓存撕裂。
- 逐分钟卡片雨系文案统一：Condition 输出层雨系（DRIZZLE/HEAVY_RAIN/POSSIBLE_DRIZZLE/POSSIBLE_RAIN）归一为 RAIN、雪系（FLURRIES/HEAVY_SNOW/POSSIBLE_FLURRIES/POSSIBLE_SNOW）归一为 SNOW，不具体分级，强弱由柱高表达；雨夹雪/冻雨/冰雹等独立相态不归并，minutes 的 condition 与 perceived 不动。
- 段内平滑：连续降水段内部 3 点平滑 perceived，跨分档（>2 / >1 / ≥0.1）时保留原值，不改起雨与停雨边界；不做 1 分钟填坑与孤峰消除。
- Summary/Condition 末段省略 endTime，与 Apple 原厂形态一致；Summary 覆盖上限 60 分钟。
- 苹果逐分钟为空或 `temporarilyUnavailable` 时注入彩云数据；苹果下发非空逐分钟时保留原包。
- 逐日降水概率聚合：全天概率缺失或为 0 而白天/夜间非零时取时段最大值；雨雪天概率为 0 时产出 undefined 保留 Apple 原概率，不编造数值；晴天 0 正常产出。

### 实况对齐

- 按 `currentWeather.metadata.readTime`（兜底当前时间）定位覆盖当前时刻的活跃分钟与摘要，不写死首分钟。
- 无雨实况在当前降水时改写为降水态；降水态内部双向档位与相态对齐、雨强对齐当前分钟；0°C 附近相态纠正以逐分钟为准。
- 强天气保护集（雷暴系、暴雪、雨夹雪、冻雨、冰雹、热带风暴、飓风等 11 项）天况不降级、雨强仅向上对齐；永不降回无雨；不预同步未来起雨；停雨不反向回退。
- 单实况同相态只升不降升格：彩云 skycon 档位偏弱但自身 perceived 已跨 1.0/2.0 分档时升格（DRIZZLE→RAIN→HEAVY_RAIN、FLURRIES→SNOW→HEAVY_SNOW）。
- 非第三方注入的 Apple 原厂实况不改写（providerName 护栏）。
- 实况自校准：skycon 无雨但 perceived ≥ 0.1 时按干球温度补 conditionCode。
- 假雨退回门控：彩云 skycon 报轻降水但本地强度 < 0.03 mm/h 且最近雨带距离 ≥ 10 km（低温轻雪 ≥ 20 km）时退回干态，避免雷达距离外推的假雨；阈值为工程设计值，命中打 RealtimeDryGate 日志。sync 顺序不变，逐分钟报降水时 sync 翻回降水态作 UI 兜底。
- 降水期实况有效期收紧 120 秒（工程设计值），无降水维持 300 秒，与逐分钟双端统一，缓解客户端实况滞后。单拉实况（未请求逐分钟）时若同坐标 L1/L2 有未过期 minutely 快照（L2 命中回填 L1），零上游回源构造临时逐分钟扶正天况与雨强，不注入未请求数据集。
- 诊断日志：低温或相态冲突打 `MinutelyDiag`，单侧降水或同响应不一致打 `CurrentSyncDiag`，常温无雨零日志。

### 空气质量

- AQI 算法 WAQI_InstantCast_CN，指数源 ColorfulCloudsCN，指数直取彩云 `aqi.chn`，污染物单位 HJ6332012 并强制 µg/m³；仅中国大陆走彩云 AQI。
- 注入失败异常隔离，保留 Apple 原厂数据，不击穿整城请求；昨日 AQI 按和风 `pubTime` 东八区小时匹配；残缺数据返回 `temporarilyUnavailable` 兜底，不抛错。
- 爆表外推连续，指数注入失败且无可用指数时强制标记暂时不可用；`WAQI_InstantCast_CN_25_DRAFT` 与 `HJ6332025_DRAFT` 零值归档下界为 0，PM2.5=0 不再产出 categoryIndex -1。
- 昨日对比在请求阶段并行预取，昨日查询不串行等待四合一预取。

### 预警

- messages 合并为至多 1 个元素：正文、标准段、指南段以双换行分隔，指南内部单换行、无标签无序号。
- `attributionURL` 保留为空字符串：Apple 前端视其为必填，缺键黑屏，空字符串隐藏「查看警报源」链接。
- 预警匹配以事件分门槛（eventScore ≥ 30）防同城多预警交叉错配；17 组中英事件同义词表做低分兜底匹配，不改输出文案、不删预警；无活跃预警时跳过和风网页抓取。
- 纯解除通报过滤：和风来源中 status 为解除系或标题明确解除、且不含部分解除/继续发布/仍维持/变更/升级/降级等词的通报不下发；部分解除保留。
- 占位过期时间防御：9999/10000 年等占位 expireTime 在来源与 Apple 两侧均过滤，不复制为 eventEndTime；来源无实质补充时保留 Apple 原 metadata 与 detailsUrl，不篡改原包。
- 详情页缓存：L1 热缓存 32 条 + 边缘缓存，非空 180 秒、空结果 60 秒负缓存，并发去重。
- 预警 ID 正则放行撇号（拼音隔音符号地名）；坐标参数做范围校验。

### 编码与标识清理

- WK3 形态适配：conditionCode 向量化、precipitationAmount 对象化、风向与概率整数化；条件类型缺失固定映射兜底（FLURRIES→SNOW、HAIL→SLEET、POSSIBLE_HAIL→POSSIBLE_SLEET）。
- 编码失败 fail-closed：失败数据集保留 Apple 原厂数据；注入返回暂时不可用时不覆盖原厂数据；非 200 响应原样透传，101/204/205/304 空体置 null。
- 第三方图标与归属链接递归清理，界面只保留 Apple 原生形态。
- 实际注入改写的响应删除缓存验证头并设 `Cache-Control: no-store`。彩云超时/失败/预算到期回落苹果原厂数据集时改走短 TTL：`Cache-Control: private, max-age=60`、移除 `Expires`、附 `X-WK-Fallback: apple-short-ttl`，且回落数据集 `metadata.expireTime` 截断（实况/逐分钟上限 now+90 秒、其余 now+180 秒，原值更短保持），避免 iOS 长时间不重新拉取；部分注入只截断回落数据集，注入成功数据集不受影响（例外：逐分钟回落且原厂无 forecastNextHour 数据集时，联动将生效的实况 expireTime 压至 now+90 秒，防冷启动长时间不重拉逐分钟）；逐分钟有效期有降水 120 秒、全无雨 300 秒；解码/编码/JSON 解析异常降级为带短 TTL 头的原厂透传。苹果原版逐分钟有效而主动保留、非大陆透传不走短 TTL。
- 溯源自检：响应头 `X-WK-Source` 标明各数据集来源（cw/nh/h/d 为 ColorfulClouds 或 Apple）；注入回退苹果原厂时打 WARN；CurrentSyncDiag 行尾固定附带 cwProv/nearDist/dryGate。
- 实况字段级非空回填：彩云/和风返回的 null/undefined 字段不覆盖 Apple 原包的体感温度、风向、云量等有效值（metadata 与主对象均仅非空覆写）。
- 外发 URL 规范化：强制 https、清除显式 :443 端口；`x-proxy-auth` 私有鉴权头列入黑名单，绝不转发给 Apple 上游。

### 性能与缓存

- 四合一预取：大陆完整请求在请求阶段先发一次彩云 `/weather`，回填实况、逐分钟、逐小时、逐日四路；预热前按数据集与供应商配置过滤，半热命中仅刷新未命中的路；港澳台与国外零预热。昨日 AQI 对比并行预取；逐分钟轻量拉取失败单次重试。CN 路径 Apple 回源与彩云/Response 模块加载并行发起，预取四路 L1/L2 快查同批并行；只读 Configs 深冻结按引用返回省每请求深克隆。
- Singleflight：彩云与和风预警页的并发回源在模块级去重，共享在途请求，不复用共享实例。
- 分层缓存：L1 进程内（上限 192 条）→ L2 `caches.default` → 上游。realtime/minutely 软硬统一软 45/硬 120 秒，hourly 软 600/硬 1800 秒，daily 软 1200/硬 3600 秒；软过期返回旧值并后台刷新；步数归一化（hourly 273、daily 11）；坐标精度 realtime/minutely/hourly 2 位、daily 1 位且 begin 归一东八区日界；缓存写异步非阻塞，聚合后软 TTL 内已有效命中的 hourly/daily 跳过重复 L2 写。核心数组为空、实况缺温度/天况或逐分钟 server_time 距今满 85 分钟（序列全过期）的彩云响应不入缓存且读回淘汰；Singleflight 合流与预取快查命中均按真实 cachedAt 记录缓存年龄扣减 expireTime；实况/逐分钟先查 L1/L2（含 SWR 窗口）不阻塞等待聚合包；缓存命中按实际年龄扣减 expireTime（下限 30 秒），逐分钟裁掉已结束分钟。`/api/v1/availability/`（真机两段式无 locale 与三段式均可）合并结果另有 L1+L2 缓存（按 country 与 0.5 度粗网格分桶，软 3600/硬 21600 秒 SWR），命中响应头 `Cache-Control: private, max-age` 按剩余软 TTL 动态计算（下限 60 秒）；L2 读回轻量校验字符串数组形态；仅合并打标响应入缓存，搭车请求遇不可缓存失败独立回源。
- 上游分层超时：彩云轻量 3000 ms、聚合 4500 ms，和风 3500 ms、预警页 4500 ms，Apple 大陆回源 4000 ms、非大陆透传响应头 8000 ms，AbortController 中止，超时走 fail-closed 降级。大陆回源二进制响应只保留字节体，不做 UTF-8 解码。
- 请求参数按请求隔离，不写全局变量；静态配置记忆化与单请求上下文复用；流式 Gzip（≥2048 字节，204/304/HEAD 不压缩，Vary 追加不覆盖）；500 响应脱敏为 `Internal Server Error`。
- `If-None-Match` 与 `If-Modified-Since` 仅在大陆与本地生成分支剥离，非大陆保留以恢复上游 304。
- 冷启动：国家判定抽离为轻量模块，响应改写、WK2/WK3 编解码与供应商大模块按路径动态加载，非大陆透传不加载注入链路。
- 注入阶段端到端预算 5200 ms（保底窗口 1500 ms）：超预算保留 Apple 原厂数据并打 WARN，不阻塞整城响应；聚合预取失败熔断，逐小时/逐日不二次回源，逐分钟仅快失败单次重试。
- 和风历史空气与区划网格表走 L1 + 边缘缓存与 Singleflight，默认路径零额外请求；L1 按条目权重清扫，大条目优先淘汰。
- 日志脱敏：坐标分桶、错误信息清洗后输出，不记录凭据与完整请求头。

## 目录结构

| 路径 | 职责 |
| :--- | :--- |
| `wrangler.jsonc` | Workers 配置（入口 `src/Hono.js`、Smart Placement、observability） |
| `src/Hono.js` | 应用入口：国家判定、预热、透传与注入分流 |
| `src/process/Request.mjs` | 请求改写与预警详情页组装 |
| `src/process/Response.mjs` | 响应解码、注入、同步、重编码 |
| `src/class/ColorfulClouds.mjs` | 彩云数据、缓存、Singleflight、预取 |
| `src/class/ForecastNextHour.mjs` | 逐分钟构建、雨强曲线、相态判定 |
| `src/class/QWeather.mjs` | 和风预警、实况与昨日对比 |
| `src/class/WeatherAlerts.mjs` | 预警详情页组装 |
| `src/class/AirQuality.mjs` / `AirQualityScale.mjs` | 空气质量指数与量表 |
| `src/class/WeatherKit2.mjs` / `WeatherKit3.mjs` | WK2/WK3 数据集处理 |
| `src/class/HonoWorkerAdapter.mjs` | 响应写回、Gzip、头处理 |
| `src/function/database.mjs` | 生效配置（供应商、量表、日志级别） |
| `src/function/mainlandChinaFence.mjs` | 大陆及管辖海域地理围栏 |
| `src/function/resolveCountry.mjs` | 国家判定（轻量模块，冷启动不加载响应改写） |
| `src/function/setENV.mjs` | 环境与参数解析、记忆化 |
| `src/function/credentials.mjs` | 供应商凭据解析（环境变量优先）与 Host 白名单 |
| `src/function/sanitizeLog.mjs` | 日志脱敏 |
| `src/runtime/authMiddleware.mjs` | Hono 入口访问控制 |
| `modules/` / `template/` | Surge 等客户端 Rewrite 模块与模板（QUIC 排除 mask-api.icloud.com，含 v3 与 airQualityScale 规则） |
| `scripts/bench.mjs` | 热路径微基准 |
| `tests/` | 单元测试（`node --test`） |

## 测试

- 运行：`node --test`
- 现状：504 项，462 通过、42 失败、0 跳过。42 项失败全部为本地缺真实协议编解码包（`@nsringo/weatherkit` 不在公开 npm registry），与业务代码无关，失败名录无新增。
- 覆盖重点：逐分钟曲线与相态、实况同步、地理围栏边界、缓存与 SWR、Singleflight、预警组装、WK3 形态适配、请求路由与头处理。

## 已知限制

- 中间件仅校验 User-Agent，可伪造；端点地址不公开是最重要的防线，请勿转发。
- `attributionURL` 不可删除，否则预警详情页黑屏；隐藏链接用空字符串。
- 远海判 CN 后数据质量受彩云雷达覆盖限制。
- Cloudflare 免费档 CPU 与请求额度有限，偶发超限表现为 503；Workers 每天 10 万次请求为全账号共享，UTC 午夜重置。
- 本 Fork 为私人维护版，不向上游提 PR。
