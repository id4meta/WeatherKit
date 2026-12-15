# iRingo WeatherKit

[NSRingo/WeatherKit](https://github.com/NSRingo/WeatherKit) 的 Fork，部署于 Cloudflare Pages，作为 Apple 天气 App 的私有 WeatherKit 端点。基于上游 v4.0.0-beta4，协议包 `@nsringo/weatherkit` 2.1.1，支持 WK2 `/api/v2` 与 WK3 `/api/v3`。

数据来源：中国大陆的实况、逐分钟、逐小时、逐日与空气质量数据来自彩云天气 v2.6 接口，预警来自和风天气；港澳台与国外全量保留 Apple 上游原始数据。

部署：GitHub Actions（`.github/workflows/deploy-pages.yml`，手动触发）经 Wrangler 直推 Cloudflare Pages。端点地址不公开。

## 本 Fork 的改动

### 访问控制（`functions/_middleware.js`）

- 仅放行 `/api/v1`、`/api/v2`、`/api/v3` 与 `/weatherkit.apple.com/api/` 前缀，且 User-Agent 须匹配 Apple 天气客户端特征；其余返回 403。
- `/api/v1/weatherAlerts` 详情页另行放行：AppleWebKit UA，且 Origin 或 Referer 以 `https://weatherkit.apple.com` 开头。
- 中间件仅校验 User-Agent，可伪造；端点地址不公开是最重要的防线。

### 地区分流

- 仅中国大陆坐标进入彩云注入与重编码；港澳台与国外请求走原生流式透传，零注入、零解码，请求头（含 JWT 与 `If-None-Match`）原样转发，上游 304 天然透传。
- 国家判定在请求阶段完成：港澳台收紧矩形（香港扣西北角、澳门双子矩形、澎湖归台湾）优先，中国大陆及管辖海域走高精度多边形围栏（`src/function/mainlandChinaFence.mjs`，含海南、三沙、钓鱼岛等岛屿与海域，金门/马祖排除）；显式 country=CN 但坐标落在港澳台时改写为 HK/MO/TW，围栏外坐标不注入。

### 逐分钟降水与实况对齐

- 雨强换算 Weibull 曲线：`perceived = 3 × (1 − exp(−0.42809063 × (k·I)^0.51650744))`，三位小数四舍五入，钳制 [0.1, 3]。相态乘数 k：RAIN 1.00 / SNOW 3.35 / SLEET 1.75 / HAIL 1.50；全相态统一归零下限 0.08 mm/h；不引入 precipitationChance 门控。
- 雨雪相态三级判定：显式文案优先，通用「降水」继承实况 skycon 相态，干球气温 0.5/2.5°C 双阈值兜底，不做温度硬覆盖。
- 降水概率自适应归一化：同一接口并存 0–1 与 0–100 两种口径，按实际值判定；缺失返回 undefined，不回填 0。
- 有效期动态分档：有降水或预告降水 300 秒，全无降水 3600 秒，以 forecastEnd 封顶。
- 段内平滑：连续降水段内部 3 点平滑 perceived，跨分档（>2 / >1 / ≥0.1）时保留原值，不改起雨与停雨边界。
- 实况同步：按 readTime 定位活跃分钟与摘要；无雨实况在当前降水时改写为降水态；降水态内部双向档位与相态对齐、雨强对齐当前分钟；强对流与暴雪等保护集天况不降级、雨强仅向上对齐；永不降回无雨，不预同步未来起雨。单实况同相态只升不降升格；非第三方注入的 Apple 原厂实况不改写。苹果逐分钟为空或暂时不可用时注入彩云数据。
- 诊断日志：低温或相态冲突打 `MinutelyDiag`，单侧降水或同响应不一致打 `CurrentSyncDiag`，常温无雨零日志。

### 空气质量

- AQI 算法 WAQI_InstantCast_CN，指数源 ColorfulCloudsCN，污染物单位 HJ6332012 并强制 µg/m³；仅中国大陆走彩云 AQI。
- 注入失败异常隔离，保留 Apple 原厂数据，不击穿整城请求；昨日 AQI 按和风 `pubTime` 东八区小时匹配；残缺数据返回 `temporarilyUnavailable` 兜底，不抛错。
- 爆表外推连续，指数注入失败且无可用指数时强制标记暂时不可用。

### 预警

- messages 合并为至多 1 个元素：正文、标准段、指南段以双换行分隔，指南内部单换行、无标签无序号。
- `attributionURL` 保留为空字符串：Apple 前端视其为必填，缺键黑屏，空字符串隐藏「查看警报源」链接。
- 预警匹配以事件分门槛防交叉错配；无活跃预警时跳过和风网页抓取。
- 详情页缓存：L1 热缓存 32 条 + 边缘缓存，非空 180 秒、空结果 60 秒负缓存，并发去重。

### 编码与标识清理

- WK3 形态适配：conditionCode 向量化、precipitationAmount 对象化、风向与概率整数化；条件类型缺失固定映射兜底（FLURRIES→SNOW、HAIL→SLEET 等）。
- 编码失败 fail-closed：失败数据集保留 Apple 原厂数据；注入返回暂时不可用时不覆盖原厂数据。
- 第三方图标与归属链接递归清理，界面只保留 Apple 原生形态。

### 性能与缓存

- 四合一预取：大陆完整请求在请求阶段先发一次彩云 `/weather`，回填实况、逐分钟、逐小时、逐日四路；预热前按数据集与供应商配置过滤，半热命中仅刷新未命中的路；港澳台与国外零预热。昨日 AQI 对比在请求阶段并行预取，昨日查询不串行等待四合一；逐分钟轻量拉取失败单次重试。
- Singleflight：彩云与和风预警页的并发回源在模块级去重，共享在途请求。
- 分层缓存：L1 进程内（上限 192 条）→ L2 `caches.default` → 上游。realtime 软 30/硬 60 秒，minutely 软 60/硬 120 秒，hourly 软 600/硬 1800 秒，daily 软 1200/硬 3600 秒；软过期返回旧值并后台刷新；步数归一化（hourly 273、daily 11）；坐标精度 2 位。
- 上游分层超时：彩云轻量 3000 ms、聚合 4500 ms，和风 3500 ms、预警页 4500 ms，超时走 fail-closed 降级。
- 请求参数按请求隔离，不写全局变量；静态配置记忆化与单请求上下文复用；流式 Gzip（≥2048 字节，204/304/HEAD 不压缩）；500 响应脱敏为 `Internal Server Error`。

## 测试

- 运行：`node --test`
- 现状：360 项，314 通过、46 失败、0 跳过。46 项失败全部为本地缺真实协议编解码包（`@nsringo/weatherkit` 不在公开 npm registry），与业务代码无关，失败名录无新增。

## 已知限制

- 中间件仅校验 User-Agent，可伪造；端点地址不公开是最重要的防线，请勿转发。
- `attributionURL` 不可删除，否则预警详情页黑屏；隐藏链接用空字符串。
- Cloudflare 免费档 CPU 与请求额度有限，偶发超限表现为 503；Workers / Pages Functions 每天 10 万次请求为全账号共享，UTC 午夜重置。
