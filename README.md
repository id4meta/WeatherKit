# iRingo WeatherKit

[NSRingo/WeatherKit](https://github.com/NSRingo/WeatherKit) 的 Fork，部署于 Cloudflare Pages，作为 Apple 天气 App 的私有 WeatherKit 端点。基于上游 v4.0.0-beta4，协议包 `@nsringo/weatherkit` 2.1.1，支持 WK2 `/api/v2` 与 WK3 `/api/v3`。

数据来源：中国大陆及管辖海域的实况、逐分钟、逐小时、逐日与空气质量数据来自彩云天气 v2.6 接口，预警来自和风天气；港澳台与国外全量保留 Apple 上游原始数据。

部署：GitHub Actions（`.github/workflows/deploy-pages.yml`，手动触发）经 Wrangler 直推 Cloudflare Pages。端点地址不公开。

## 请求链路

1. `functions/_middleware.js` 访问控制：仅放行 API 前缀与 Apple 客户端 UA，其余 403。
2. `src/Hono.js` 入口：解析请求、判定国家、按需预热彩云数据；港澳台与国外走原生流式透传；大陆请求转发 Apple 上游取基础响应后注入彩云与和风数据。
3. `src/process/Request.mjs` 请求改写：港澳台 country 改写、缓存验证头剥离、availability 改写、预警详情页组装。
4. `src/process/Response.mjs` 响应处理：WK2/WK3 解码、数据集注入、实况同步、形态适配、重编码；失败数据集保留 Apple 原厂数据（fail-closed）。`Response.dev.mjs` 与 `Response.mjs` 字节一致。
5. `src/class/HonoWorkerAdapter.mjs` 响应写回：流式 Gzip、null-body 处理、缓存头收紧。

## 本 Fork 的改动

### 访问控制（`functions/_middleware.js`）

- 仅放行 `/api/v1`、`/api/v2`、`/api/v3` 与 `/weatherkit.apple.com/api/` 前缀，且 User-Agent 须匹配 Apple 天气客户端特征；其余返回 403。
- `/api/v1/weatherAlerts` 详情页另行放行：AppleWebKit UA，且 Origin 或 Referer 以 `https://weatherkit.apple.com` 开头。
- 中间件仅校验 User-Agent，可伪造；端点地址不公开是最重要的防线。

### 地区分流与地理围栏

- 仅中国大陆及管辖海域坐标进入彩云注入与重编码；港澳台与国外请求走原生流式透传，零注入、零解码，请求头（含 JWT 与 `If-None-Match`）原样转发，上游 304 天然透传。
- 国家判定顺序：显式非 CN 国家码原样返回；港澳台收紧矩形优先（香港扣西北角排除深圳蛇口、澳门半岛/离岛双子矩形排除珠海横琴、澎湖归台湾）；中国大陆及管辖海域走高精度多边形围栏（`src/function/mainlandChinaFence.mjs`，大陆主陆地、海南、舟山、涠洲、南澳等岛屿，渤海、黄海/东海中国侧含钓鱼岛、南海含三沙诸岛至曾母暗沙，金门/马祖显式排除）。
- 显式 country=CN 但坐标落在港澳台时改写为 HK/MO/TW；围栏外坐标不注入；远洋坐标删除 country 参数。
- 已知取舍：落马洲（22.515, 114.075）判 CN。深圳河界南北交错仅 200–500 米，矩形补丁会误吞深圳福田/皇岗，精确切分需引入深圳河折线。
- 逐分钟与空气质量白名单仅 `["CN"]`；发往 Apple 上游前港澳台 country 改写为 HK/MO/TW。

### 逐分钟降水

- 雨强换算 Weibull 曲线：`perceived = 3 × (1 − exp(−0.42809063 × (k·I)^0.51650744))`，三位小数四舍五入，钳制 [0.1, 3]。相态乘数 k：RAIN 1.00 / SNOW 3.35 / SLEET 1.75 / HAIL 1.50；全相态统一归零下限 0.08 mm/h（彩云 v2.6 分钟级无降水定义）；不引入 precipitationChance 门控。档位线：RAIN perceived 1.0 对应 0.900 mm/h、2.0 对应 6.201 mm/h；SNOW 1.0 对应 0.269 mm/h、2.0 对应 1.851 mm/h。
- 雨雪相态三级判定：显式文案优先（中英文词表，否定剥离），通用「降水」继承实况 skycon 相态，干球气温 0.5/2.5°C 双阈值兜底；不做温度硬覆盖，不用体感温度。单分钟相态优先于段相态。
- 降水概率自适应归一化：同一接口并存 0–1 与 0–100 两种口径，按实际值判定并钳制 [0, 100]；缺失返回 undefined，不回填 0。`precipitation_2h` 非数组或为空返回 undefined，不产出空分钟锁缓存；异常时清除残缺对象。
- 有效期动态分档：有降水或预告降水 300 秒，全无降水 3600 秒，以 forecastEnd 封顶。
- 段内平滑：连续降水段内部 3 点平滑 perceived，跨分档（>2 / >1 / ≥0.1）时保留原值，不改起雨与停雨边界；不做 1 分钟填坑与孤峰消除。
- Summary/Condition 末段省略 endTime，与 Apple 原厂形态一致；Summary 覆盖上限 60 分钟。
- 苹果逐分钟为空或 `temporarilyUnavailable` 时注入彩云数据；苹果下发非空逐分钟时保留原包。

### 实况对齐

- 按 `currentWeather.metadata.readTime`（兜底当前时间）定位覆盖当前时刻的活跃分钟与摘要，不写死首分钟。
- 无雨实况在当前降水时改写为降水态；降水态内部双向档位与相态对齐、雨强对齐当前分钟；0°C 附近相态纠正以逐分钟为准。
- 强天气保护集（雷暴系、暴雪、雨夹雪、冻雨、冰雹、热带风暴、飓风等 11 项）天况不降级、雨强仅向上对齐；永不降回无雨；不预同步未来起雨；停雨不反向回退。
- 单实况同相态只升不降升格：彩云 skycon 档位偏弱但自身 perceived 已跨 1.0/2.0 分档时升格（DRIZZLE→RAIN→HEAVY_RAIN、FLURRIES→SNOW→HEAVY_SNOW）。
- 非第三方注入的 Apple 原厂实况不改写（providerName 护栏）。
- 实况自校准：skycon 无雨但 perceived ≥ 0.1 时按干球温度补 conditionCode。
- 诊断日志：低温或相态冲突打 `MinutelyDiag`，单侧降水或同响应不一致打 `CurrentSyncDiag`，常温无雨零日志。

### 空气质量

- AQI 算法 WAQI_InstantCast_CN，指数源 ColorfulCloudsCN，指数直取彩云 `aqi.chn`，污染物单位 HJ6332012 并强制 µg/m³；仅中国大陆走彩云 AQI。
- 注入失败异常隔离，保留 Apple 原厂数据，不击穿整城请求；昨日 AQI 按和风 `pubTime` 东八区小时匹配；残缺数据返回 `temporarilyUnavailable` 兜底，不抛错。
- 爆表外推连续，指数注入失败且无可用指数时强制标记暂时不可用。
- 昨日对比在请求阶段并行预取，昨日查询不串行等待四合一预取。

### 预警

- messages 合并为至多 1 个元素：正文、标准段、指南段以双换行分隔，指南内部单换行、无标签无序号。
- `attributionURL` 保留为空字符串：Apple 前端视其为必填，缺键黑屏，空字符串隐藏「查看警报源」链接。
- 预警匹配以事件分门槛（eventScore ≥ 30）防同城多预警交叉错配；无活跃预警时跳过和风网页抓取。
- 详情页缓存：L1 热缓存 32 条 + 边缘缓存，非空 180 秒、空结果 60 秒负缓存，并发去重。
- 预警 ID 正则放行撇号（拼音隔音符号地名）；坐标参数做范围校验。

### 编码与标识清理

- WK3 形态适配：conditionCode 向量化、precipitationAmount 对象化、风向与概率整数化；条件类型缺失固定映射兜底（FLURRIES→SNOW、HAIL→SLEET、POSSIBLE_HAIL→POSSIBLE_SLEET）。
- 编码失败 fail-closed：失败数据集保留 Apple 原厂数据；注入返回暂时不可用时不覆盖原厂数据；非 200 响应原样透传，101/204/205/304 空体置 null。
- 第三方图标与归属链接递归清理，界面只保留 Apple 原生形态。
- 实际注入改写的响应删除缓存验证头并设 `Cache-Control: no-store`；未注入响应保持透传。

### 性能与缓存

- 四合一预取：大陆完整请求在请求阶段先发一次彩云 `/weather`，回填实况、逐分钟、逐小时、逐日四路；预热前按数据集与供应商配置过滤，半热命中仅刷新未命中的路；港澳台与国外零预热。昨日 AQI 对比并行预取；逐分钟轻量拉取失败单次重试。
- Singleflight：彩云与和风预警页的并发回源在模块级去重，共享在途请求，不复用共享实例。
- 分层缓存：L1 进程内（上限 192 条）→ L2 `caches.default` → 上游。realtime 软 30/硬 60 秒，minutely 软 60/硬 120 秒，hourly 软 600/硬 1800 秒，daily 软 1200/硬 3600 秒；软过期返回旧值并后台刷新；步数归一化（hourly 273、daily 11）；坐标精度 2 位；缓存写异步非阻塞。
- 上游分层超时：彩云轻量 3000 ms、聚合 4500 ms，和风 3500 ms、预警页 4500 ms，AbortController 中止，超时走 fail-closed 降级。
- 请求参数按请求隔离，不写全局变量；静态配置记忆化与单请求上下文复用；流式 Gzip（≥2048 字节，204/304/HEAD 不压缩，Vary 追加不覆盖）；500 响应脱敏为 `Internal Server Error`。
- `If-None-Match` 与 `If-Modified-Since` 仅在大陆与本地生成分支剥离，非大陆保留以恢复上游 304。

## 目录结构

| 路径 | 职责 |
| :--- | :--- |
| `functions/_middleware.js` | 访问控制中间件 |
| `functions/[[route]].js` | Pages Functions 路由入口 |
| `pages/_routes.json` | Pages 路由范围（仅 API 前缀） |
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
| `src/function/setENV.mjs` | 环境与参数解析、记忆化 |
| `tests/` | 单元测试（`node --test`） |

## 测试

- 运行：`node --test`
- 现状：362 项，316 通过、46 失败、0 跳过。46 项失败全部为本地缺真实协议编解码包（`@nsringo/weatherkit` 不在公开 npm registry），与业务代码无关，失败名录无新增。
- 覆盖重点：逐分钟曲线与相态、实况同步、地理围栏边界、缓存与 SWR、Singleflight、预警组装、WK3 形态适配、请求路由与头处理。

## 已知限制

- 中间件仅校验 User-Agent，可伪造；端点地址不公开是最重要的防线，请勿转发。
- `attributionURL` 不可删除，否则预警详情页黑屏；隐藏链接用空字符串。
- 落马洲判 CN（见地区分流取舍）；远海判 CN 后数据质量受彩云雷达覆盖限制。
- Cloudflare 免费档 CPU 与请求额度有限，偶发超限表现为 503；Workers / Pages Functions 每天 10 万次请求为全账号共享，UTC 午夜重置。
- 本 Fork 为私人维护版，不向上游提 PR。
