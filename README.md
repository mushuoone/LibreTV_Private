<h1 align="center">🎬 LibreTV 校园网自用补充版</h1>

<p align="center">
  <img alt="version" src="https://img.shields.io/badge/version-2.24.3-2ea44f?style=flat-square">
  <img alt="upstream" src="https://img.shields.io/badge/upstream-LibreSpark%2FLibreTV-0969da?style=flat-square&logo=github&logoColor=white">
  <img alt="license" src="https://img.shields.io/badge/license-AGPL--3.0-orange?style=flat-square">
  <img alt="node" src="https://img.shields.io/badge/Node.js-%3E%3D%2018-339933?style=flat-square&logo=node.js&logoColor=white">
  <img alt="platform" src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux-0078D6?style=flat-square">
</p>

<p align="center">
  基于 <a href="https://github.com/LibreSpark/LibreTV">LibreSpark/LibreTV</a> 的
  <b>前端注入层 + 播放网关</b> 补充改造
</p>

> ⚠️ 本项目**不是**公开的在线影视站，而是给自己的**校园网 / 局域网内**观看做补充改造：
> 身边的人用同一台机器或同一局域网访问，用于学习前端注入、代理缓存与播放链路优化。
> 影视内容由第三方点播源提供，本项目不生产、不存储、不分发任何影片。

---

## 📌 一句话说明

上游 LibreTV 的发行包是 **Next.js standalone 构建（没有源码）**，所以本仓库不修改上游任何业务代码，只用两层夹在外面：

| 层 | 做什么 | 实现方式 |
|---|---|---|
| 🧩 前端注入层 | 片库浏览、题材筛选、播放度量等界面增强 | 启动后把脚本注入 `index.html` / `watch.html` 与页面 chunk |
| 🚪 外层网关 | 改写播放列表、缓存分片、统一对外端口 | 独立 Node 进程监听对外端口，内部 Next 只听环回 |

---

## 🧩 能力总览

| 能力 | 位置 | 说明 |
|---|---|---|
| 🎞️ 主页片库分类浏览 | `public/ltv-library-browse.js` | 电影 / 电视剧 / 动漫 / 纪录片四类，子分类、排序（最新 / 评分 / 名称）、每页 20 条 |
| 🏷️ 搜索结果题材筛选 | `public/ltv-category-filter.js` | 结果页按题材过滤，带数量统计 |
| 📈 播放流畅度面板 | `public/ltv-play-metrics.js` | 记录起播耗时、卡顿率、分片速率，主页右下角查看 |
| 🚪 播放网关 P1 | `gateway.js` | 分片短链、m3u8 改写与缓存、分片磁盘 LRU 缓存 |
| 🔁 播放链路接管 | `public/ltv-play-route.js` | 把 `.m3u8` 请求统一改走 `/api/proxy`，否则播放器默认直连源站、网关优化全部失效 |
| 🛡️ 源健康守卫 | `public/ltv-source-guard.js` | 测试响应 > 2 s 自动停用；播放卡顿 > 2 s 自动换源（可关闭、有冷却） |
| ⚡ 分片预取 | `gateway.js` | 播到第 N 片时后台预取后面几片，播放请求直接命中磁盘（`PREFETCH_SEGS` 可调） |
| 🚀 部署入口 | `start.js` | 注入环境变量、还原运行依赖、拉起网关 |

### 🚦 为什么要网关

实测同一部片、同一网络：

| 环节 | 改造前 😖 | 改造后 🚀 |
|---|---|---|
| 子播放列表 | 234 KB / 11.4 s | **74 KB / 1.3 s**（重复取 3.5 ms） |
| 分片地址 | `/api/proxy?url=<130+ 字符>` | `/api/seg?k=<16 位哈希>` |
| 1.82 MB 分片 | 17–20 KB/s | **1.38 s（≈1.3 MB/s）**，磁盘命中 16 ms |

原因：上游代理把每个分片地址整条塞进 query，列表被撑大 3 倍；且每个分片都回源、无复用。网关把这两件事拆开：

- ✂️ 列表只留**短链**，并做 60 s 缓存 + gzip；
- 💾 分片走**磁盘 LRU**（默认 2 GB）与 keep-alive 连接复用。

```mermaid
flowchart LR
    U["📱 手机 / 平板 / iPad"] -->|"http://<本机IP>:8080"| G["🚪 gateway.js<br/>0.0.0.0:PORT"]
    G -->|"普通请求透传"| N["⚙️ Next.js standalone<br/>127.0.0.1:INTERNAL_PORT"]
    G -->|"/api/seg 短链"| C[("💾 分片磁盘缓存<br/>LRU 默认 2 GB")]
    C -->|"未命中回源"| S["🌐 第三方点播源"]
    N --> S
```

> 🔒 安全边界：`/api/seg` 只接受本进程登记过的 URL（哈希 → URL 映射），不能当任意代理用。

---

## 🚀 快速开始

### 1️⃣ 准备上游产物

到 [LibreSpark/LibreTV Releases](https://github.com/LibreSpark/LibreTV/releases) 下载与版本号一致的 standalone 包（本项目基于 **2.24.3**），解压到仓库根目录，得到：

```text
server.js  package.json  public/  .next/  node_modules/
```

### 2️⃣ 打补丁

```bash
node tools/patch-build.js
```

把三个注入脚本写进 `.next/server/app/index.html`、`watch.html`，并给首页 chunk 追加加载器（幂等，可重复执行）。

### 3️⃣ 本地启动

```powershell
# PowerShell
$env:PORT=8080; $env:PASSWORD="你的密码"; node start.js
```

```bat
:: CMD
set PORT=8080 && set PASSWORD=你的密码 && node start.js
```

或直接双击仓库里的 `run-server.bat`（已预设端口、密码与默认点播源）。

`start.js` 会依次完成：

1. 🔧 写入环境变量（端口 / 监听地址 / 密码 / 默认源）
2. 📦 检测 `runtime-deps.tgz` 版本戳，需要时解包还原 `node_modules` 与 `.next`
3. ⚙️ 启动 Next（仅监听 `127.0.0.1`，内部端口）
4. 🚪 启动网关（对外 `0.0.0.0:PORT`）

局域网内其他设备（平板 / 手机）访问 `http://<本机局域网 IP>:8080`。

### 4️⃣ 部署到云端（可选）

```bash
node tools/pack-runtime.js     # 生成 runtime-deps.tgz（node_modules + .next）
```

> 📦 发布工具会剔除 `node_modules` 与部分构建目录，`runtime-deps.tgz` 是给 `start.js` 还原用的；
> `start.js` 用 tgz 的「大小 + 修改时间」做版本戳，发布新包后会自动重新解包。

---

## ✅ 生效验证

改造是否真的在生效，看三个地方，别只看"能不能播"：

1. **网关计数**：播 2 分钟后打开 `http://<本机IP>:8080/api/lib/stats`。
   `segLinks`、`segCache.hit/miss` 必须增长，`prefetch.started` 应随播放上升；全是 0 说明流量没走网关。
2. **分片地址**：浏览器 / Safari 检查器 Network 里，分片应是同源 `/api/seg?k=…`，不是源站域名。
   响应头 `X-Seg-Cache: MISS / HIT / HIT-RANGE` 能直接看出命中情况。
3. **缓存落盘**：`.seg-cache` 目录文件数应随观看增长；只涨不命中通常是分片 URL 带一次性签名（每次播放地址都变）。

> ℹ️ 上游播放器默认**直连源站**，只有失败几次才切代理，这也是"网关优化看起来没效果"的常见原因。
> `public/ltv-play-route.js` 的作用就是把 `.m3u8` 请求直接接管到网关；若临时想回到直连，删掉该脚本的注入即可。

---

## 🧪 源站实测与自动熔断（校园网，2026-12）

> 结论先行：**34 个候选源里没有比现有 8 个更快的**，瓶颈是校园网到源站约 **200 KB/s** 的出口带宽，不是名单问题。
> 真正还能提的是「别把有限带宽浪费掉」：DoH 修 DNS、快速判死、测试超标即停用、卡顿即换源。

### 1️⃣ 找源：26 个候选里只有 3 个 API 活着，且都不能用

| 候选 | API 实测 | 判定 |
|---|---|---|
| shandian | ✅ 455 ms 主列表可达 | 分片 socket 直接失败 |
| 360zy | ✅ 1413 ms，唯一能出片 | 4200 kbps，实测 29–52 KB/s（需要 513 KB/s） |
| maotai | ✅ 2084 ms | 播放域 `vodcnd17.tix8opu.cn` 无 A 记录 |
| jisu / heimuer | 半死 | `code=1` 但 `list=0` / 返回非 JSON |
| 1080zy、dytt、1949、zzzy、ruyi、hongniu2、wolong、wujin、kuaikan、xinlang、tianya、sony、tiankong、baidu、yinghua、lehuo… | ❌ | `ENOTFOUND` / `ECONNRESET` / 6 s 超时 |

换成现有 8 个源做同条件排名（两片连续下载）：

| 源 | 媒体域 | 实测 | 判定 |
|---|---|---|---|
| Jinying | `hd.kuktxu.com`（111.32.226.35） | 157 KB/s | 边缘 |
| Guangsu | `v.gsuus.com`（185.170.77.126） | 256 KB/s（偶发 RST） | 刚够 |
| Huya | `hd.kuktxu.com`（与 Jinying 同 CDN） | 186 KB/s | 边缘 |
| Haohua | `play.hhuus.com`（185.170.77.125） | 本次 0 KB/s | 不稳 |
| Feifan | `vip.ffzy-plays.com` | 本轮 API 超时 | 不稳 |
| Youzhi | `player.yzzy37-play.vip` | 图床 12 s 超时 | 差 |
| Baofeng / Hongniu | — | DNS SERVFAIL / ECONNRESET | ❌ |

### 2️⃣ 最关键的发现：Baofeng 是被校园 DNS 误杀的

```text
p.bfp261112.com  → 校园 DNS：SERVFAIL ｜ DoH：8 个 IP（193.148.95.x）
            TCP443 150–222 ms，图床 26 KB / 1.4 s 可取 ✅
v.fengbao14.com  → DoH 25 个 IP，m3u8 43 KB / 4.8 s 可取 ✅
           但分片 3 次全失败（33 s 超时）❌ → 视频仍然放不了
```

所以：**改 DNS 能救回 Baofeng 的海报和元数据，救不了它的视频**。之前的「图片问题」根子是 DNS，不是豆瓣防盗链。
网关已经内置 DoH 解析 + 多 IP 并发握手选最快（见下方配置项），实测同一域名 4 个 IP 的 TCP 建连为 150 ms 与 2172 ms，差 14 倍。

### 3️⃣ 已经做对、不需要再改的部分

- 播放器 HLS 配置并不保守：`backBufferLength: 90` / `maxBufferLength: 120`（剧集）/ `maxMaxBufferLength: 600` / `maxBufferSize: 90 MB`。
- 已有 `switch-source`、`retry`、`recover-media` 三档错误处理（chunk 501 内）。
- 网关热命中 6–59 ms；列表 158 KB → 81 KB，缩短约 50%。
- 网关已有 1.5 s 建连快速判死（`UPSTREAM_CONNECT_TIMEOUT_MS`），坏源不会干等 25 s。

### 4️⃣ 还能加的设计策略（按性价比排序）

#### 🥇 第一梯队：小改动，直接见效

| # | 策略 | 依据 |
|---|---|---|
| 1 | 网关内置 DoH 解析 + 多 IP 并发握手选最快 | 已实现；同一域名不同 IP 建连差 14 倍，校园 DNS 还会 SERVFAIL |
| 2 | 1.5 s 快速判死 | 已实现；坏源应 1.5 s 内标记不可用并切下一个 |
| 3 | 首片竞速选源 | 源速率 157–256 KB/s 随时刻波动；同一影片 2–3 个源各下首片，先到先播（预期起播从 4.6 s 降到 2 s 内） |
| 4 | 源健康度评分并自动排序 | 用 `ltv-play-metrics` 的 ttff / 卡顿率 / 失败次数给源打分，低于阈值自动隐藏 |
| 5 | 卡顿 > 2 s 就切源 | 已实现（见下节）；原来只有 `fatal` 才切，用户往往已经卡了 30 s |

#### 🥈 第二梯队：中等改动

| # | 策略 | 依据 |
|---|---|---|
| 6 | 预取按「码率需求」自适应 | 现在固定 `PREFETCH_MIN_KBPS=150`，但播放需要 250；建议 `lastKbps < 1.2×需求` 关预取、`>2×需求` 开 6 片 |
| 7 | 分片多 IP 重试 + Range 续传 | 实测 Guangsu 第 3 片、Haohua 全部分片会瞬时失败，换 IP / 重试一次大概率成功 |
| 8 | 详情页预热前 3 片 | 现在预取要等播放第 N 片才触发，起播那 2 片永远是冷的 |
| 9 | hls.js 超时收紧 | `fragLoadingTimeOut` 默认 20 s，建议 8 s；`manifestLoadingTimeOut` 10 s→5 s，让坏源快速暴露 |

#### 🥉 第三梯队：成本高，但唯一能救 186 KB/s 的源

| # | 策略 | 说明 |
|---|---|---|
| 10 | 本地转码降码率 | 把 2000 kbps 转成 480p / 700 kbps，需求从 250 → 约 90 KB/s，186 KB/s 的源立刻够用。Ryzen 7 4800U / 8C16T / 15.4 GB 跑 2–3 路 x264 veryfast 没问题，但**当前未安装 ffmpeg** |
| 11 | 只转「看过的片」并落盘复用 | 配合现有 `.seg-cache`，转码结果缓存到磁盘，第二次播放零成本 |

### 5️⃣ 本次已落地的自动规则

实现位置：[public/ltv-source-guard.js](file:///d:/Libretv/public/ltv-source-guard.js)（注入到首页与播放页）。

| 规则 | 默认阈值 | 行为 |
|---|---|---|
| 测试响应过慢 | > **2000 ms** | 自动把该源标记为「已停用」30 分钟；设置页显示停用倒计时，搜索时自动跳过 |
| 播放卡顿 | > **2000 ms** | 自动点「切换资源」，在换源面板里选第一个可用的其他源并切换 |
| 防误伤 | — | 慢速停用只对「测试可用性 / 一键测速」生效，普通搜索不触发；自动换源有 15 s 冷却、每页最多 2 次、10 分钟内最多 3 次 |
| 可关闭 | — | `localStorage.setItem('ltv-auto-switch','0')` 关闭自动换源；把 `ltv-slow-ms` 调到很大可关闭慢速停用 |

可调参数（浏览器控制台执行，改完刷新页面）：

```js
localStorage.setItem('ltv-slow-ms', '2000');          // 测试超过多少毫秒算慢
localStorage.setItem('ltv-slow-disable-min', '30');    // 慢源停用多少分钟
localStorage.setItem('ltv-stall-ms', '2000');          // 播放卡顿多少毫秒后换源
localStorage.setItem('ltv-auto-switch', '0');          // 0 = 关闭播放自动换源
localStorage.setItem('ltv-test-only', '0');            // 0 = 搜索/详情测速超标也停用（默认只对显式测试生效）
```

验证：

1. 设置页点某个源的「测试」——若耗时 > 2 s，该源几秒内出现「已停用」标记，首页搜索不再包含它。
2. 播放页故意等一次卡顿 > 2 s——顶部提示「正在自动换源…」，随后自动打开换源面板并切到其他源。
3. 地址加 `?ltvdebug=1`，浏览器控制台会打印 `[guard]` 日志（检测到的测速请求、停用记录、换源过程）。

### 6️⃣ 一句话总结

源这边已经是「能用的都用了」：34 个候选里没有比现有更快的，瓶颈是校园网出口带宽，不是名单问题。
真正还能提的是「别把有限带宽浪费掉」：DoH 修 DNS、快速判死、首片竞速、按需求关预取、卡顿即切源。
如果必须让 186 KB/s 的源也能流畅，**只有本地降码率转码这一条路**（当前未安装 ffmpeg，尚未启用）。

---

## ⚙️ 配置项（环境变量）

| 变量 | 默认 | 作用 |
|---|---|---|
| `PORT` | `3000` | 对外端口（网关监听） |
| `INTERNAL_PORT` | `3100 + PORT % 100` | Next 内部端口（仅环回，避免多实例串台） |
| `PASSWORD` | `12345678` | 访问密码；为空则不需要登录 |
| `SEG_CACHE_MB` | `2048` | 分片磁盘缓存上限（MB） |
| `PREFETCH_SEGS` | `6` | 播放时向后预取的分片数，`0` 关闭预取 |
| `PREFETCH_CONC` | `2` | 预取并发数（过高会抢当前分片的带宽） |
| `PREFETCH_MIN_KBPS` | `150` | 源站实测低于该速率就不预取，避免预取与播放抢带宽 |
| `DEFAULT_SOURCES` | 见 `start.js` | 默认点播源（JSON 数组） |
| `DEFAULT_LIVE_SOURCES` | 见 `start.js` | 默认直播源（JSON 数组） |
| `CLOUD_BASE` / `CLOUD_SHARECODE` / `CLOUD_PASSWORD` | 空 | 校园网直连图床不通时，由云端代取海报 |
| `DOH_ENABLE` | 开 | 设为 `0` 关闭网关内置 DoH 解析（回落到系统 DNS） |
| `DOH_URL` | `https://223.5.5.5/resolve` | DoH 解析服务地址 |
| `DOH_TIMEOUT_MS` | `1200` | 单次 DoH 查询超时 |
| `DOH_MAX_IPS` | `6` | 每个域名最多并发探测的 IP 数（系统 DNS + DoH 结果一起排名） |
| `IP_PROBE_TIMEOUT_MS` | `2000` | 单个 IP 的 TLS/TCP 443 探测预算 |
| `DOH_TTL_MS` | `600000` | DoH 结果与 IP 排名缓存时长（10 分钟） |
| `UPSTREAM_CONNECT_TIMEOUT_MS` | `2500` | 回源建连（含 TLS 握手）预算；超时即判死换下一个 IP/源 |
| `IP_RETRY_MAX` | `2` | 建连失败时换 IP 重试的次数 |
| `IP_BAN_MS` | `300000` | 失败 IP 的拉黑时长（5 分钟） |
| `IMG_ALLOW_PRIVATE` | 关 | 图片代理默认禁止指向内网/回环地址（防 SSRF）；确有需要设 `1` 放开 |
| `GW_LOG` | 关 | 设为 `1` 打印网关访问日志（`/api/proxy`、`/api/seg`） |

---

## 🗂️ 目录说明

```text
gateway.js                     🚪 播放网关（短链、m3u8 改写缓存、分片磁盘缓存）
start.js                       🚀 统一启动入口（环境变量 + 依赖还原 + 网关）
server.js                      ⚙️ 上游 Next standalone 入口（非本项目改动）
tools/patch-build.js           🧩 构建产物补丁（把注入脚本写回 HTML / chunk）
tools/pack-runtime.js          📦 打云端运行包 runtime-deps.tgz
public/ltv-library-browse.js   🎞️ 主页片库分类浏览 + 分页 + 聚合播放面板
public/ltv-category-filter.js  🏷️ 搜索结果题材筛选
public/ltv-play-metrics.js     📈 播放流畅度度量与面板
public/ltv-source-guard.js     🛡️ 测试超时自动停用 + 播放卡顿自动换源
run-server.bat / *.vbs         本机启动脚本（Windows）
使用说明-iPad与题材筛选.md      面向使用者的操作说明与数据源规则
docs/Jellyfin接入方案.md        🎞️ 自有片库接入设计与 M1 清单
docs/云盘源与TVBox接口路线评估.md 🧭 云盘源 / TVBox 接口为何不接入（含替代路线）
```

---

## 🧭 云盘 / TVBox 接口路线（评估后不接入）

社区常见的"唐门系"TVBox 仓（`aiwex.json` / `wex.json` / `newwex.json`）和 Miraplay / HawkPlayer / 猫爪 / FantaPlayer 的 `index.js.md5` 插件入口，评估结论是**不接入**，理由三条：

- 🧱 **架构不兼容**：云盘站点靠 TVBox 客户端的 Spider 运行时完成"用你的网盘 cookie 转存 → 换带签名的直链"，本项目没有这层运行时；硬接等于再养一套网盘账号中心 + 转存队列。
- 💾 **网关收益归零**：直链带时效签名，`.seg-cache` 会只涨不命中（README 上文已验证过这种形态）。
- ⚖️ **风险不对等**：内容未授权、公共接口可下发可执行代码、转存吃你自己的账号和配额。

详细链路拆解、实测判断标准与替代方案见 [云盘源与TVBox接口路线评估](file:///d:/Libretv/docs/云盘源与TVBox接口路线评估.md)。
想在家里电视上看网盘内容，走 `docs/Jellyfin接入方案.md` + Alist 挂**自有**网盘，而不是转存他人分享。

---

## ⚠️ 已知限制

| # | 限制 | 影响与建议 |
|---|---|---|
| 1 | **流畅度取决于源站** | 实测部分源站分片速率只有 17–20 KB/s，而 2000 kbps 需要 250 KB/s，这类片怎么优化都播不流畅 → 换源 |
| 2 | **没有「最热」排序** | 源站 `vod_hits` 实测全为 0；「评分」在部分源上也全为 0，排序会退化为时间序 |
| 3 | **单码率** | 多数源不提供多码率变体，无法自动降清晰度 → 换源 |
| 4 | **分类表首次加载慢** | 需要逐源请求 `ac=class`，冷启动约 6 s（缓存 12 小时） |
| 5 | **强依赖第三方源** | 片库与搜索都依赖第三方源接口，源站失效即无法使用 |
| 6 | **本地转码未启用** | 当前未安装 ffmpeg；186 KB/s 的源无法靠常规优化救活，若确需流畅播放只能本地降码率转码 |

---

## 📜 免责声明

> - 🎓 本项目仅供**个人学习与技术研究**，请勿用于任何商业用途或公开传播。
> - 🚫 所有影视内容来自第三方点播接口，本项目不存储任何视频文件，不对内容的合法性负责。
> - 🏫 请遵守你所在学校 / 单位的网络使用规定；若需线上访问，请自行承担相应的合规与安全责任（建议设置访问密码、不要公开分享链接）。
> - ⚖️ 上游 LibreTV 采用 AGPL-3.0，二次修改与分发请遵循同一协议。

<p align="center">
  <sub>Made for LAN viewing · 基于 <a href="https://github.com/LibreSpark/LibreTV">LibreSpark/LibreTV</a> · AGPL-3.0</sub>
</p>
