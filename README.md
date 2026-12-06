# LibreTV 校园网自用补充版

> 本项目**不是**公开的在线影视站，而是给自己的**校园网 / 局域网内**观看做补充改造：
> 在身边的人用同一台机器或同一局域网访问，用于学习前端注入、代理缓存与播放链路优化。
> 影视内容由第三方点播源提供，本项目不生产、不存储、不分发任何影片。

上游项目：[LibreSpark/LibreTV](https://github.com/LibreSpark/LibreTV)（AGPL-3.0）。本仓库只包含**改造层**，不含上游构建产物。

---

## 一、这个仓库做了什么

上游 LibreTV 的发行包是 Next.js 的 standalone 构建（没有源码），所以所有增强都以**注入层 + 外层网关**实现，不修改上游任何业务代码。

| 能力 | 位置 | 说明 |
|---|---|---|
| 主页片库分类浏览 | `public/ltv-library-browse.js` | 电影/电视剧/动漫/纪录片四类，子分类、排序（最新/评分/名称）、每页 20 条 |
| 搜索结果题材筛选 | `public/ltv-category-filter.js` | 结果页按题材过滤，带数量统计 |
| 播放流畅度面板 | `public/ltv-play-metrics.js` | 记录起播耗时、卡顿率、分片速率，主页右下角查看 |
| 播放网关 P1 | `gateway.js` | 分片短链、m3u8 改写与缓存、分片磁盘 LRU 缓存 |
| 部署入口 | `start.js` | 注入环境变量、还原运行依赖、拉起网关 |

### 为什么要网关

实测同一部片、同一网络：

| 环节 | 改造前 | 改造后 |
|---|---|---|
| 子播放列表 | 234 KB / 11.4 s | 74 KB / 1.3 s（重复取 3.5 ms） |
| 分片地址 | `/api/proxy?url=<130+ 字符>` | `/api/seg?k=<16 位哈希>` |
| 1.82 MB 分片 | 17–20 KB/s | 1.38 s（≈1.3 MB/s），磁盘命中 16 ms |

原因：上游代理把每个分片地址整条塞进 query，列表被撑大 3 倍；且每个分片都回源、无复用。网关把这两件事拆开：列表短链 + 60 s 缓存 + gzip，分片走磁盘 LRU（默认 2 GB）与 keep-alive。

---

## 二、快速开始

### 1. 准备上游产物

到 [LibreSpark/LibreTV Releases](https://github.com/LibreSpark/LibreTV/releases) 下载与版本号一致的 standalone 包（本项目基于 **2.24.3**），解压到仓库根目录，得到：

```
server.js  package.json  public/  .next/  node_modules/
```

### 2. 打补丁

```bash
node tools/patch-build.js
```

把三个注入脚本写进 `.next/server/app/index.html`、`watch.html`，并给首页 chunk 追加加载器（幂等，可重复执行）。

### 3. 本地启动

```bash
# Windows
PORT=8080 set PASSWORD=你的密码 && node start.js
# 或直接用仓库里的 run-server.bat（会设置默认点播源）
```

`start.js` 会：设置环境变量 → 检测运行包版本戳 → 启动 Next（仅监听 127.0.0.1:3111）→ 启动网关（对外 0.0.0.0:PORT）。

局域网内其他设备（平板/手机）访问 `http://<本机局域网 IP>:8080`。

### 4. 部署到云端（可选）

```bash
node tools/pack-runtime.js     # 生成 runtime-deps.tgz（node_modules + .next）
```

> 发布工具会剔除 `node_modules` 与部分构建目录，`runtime-deps.tgz` 是给 `start.js` 还原用的；
> `start.js` 用 tgz 的「大小 + 修改时间」做版本戳，发布新包后会自动重新解包。

---

## 三、配置项（环境变量）

| 变量 | 默认 | 作用 |
|---|---|---|
| `PORT` | `3000` | 对外端口（网关监听） |
| `INTERNAL_PORT` | `3111` | Next 内部端口（仅环回） |
| `PASSWORD` | `12345678` | 访问密码；为空则不需要登录 |
| `SEG_CACHE_MB` | `2048` | 分片磁盘缓存上限（MB） |
| `DEFAULT_SOURCES` | 见 `start.js` | 默认点播源（JSON 数组） |
| `DEFAULT_LIVE_SOURCES` | 见 `start.js` | 默认直播源（JSON 数组） |
| `GW_LOG` | 关 | 设为 `1` 打印网关访问日志（`/api/proxy`、`/api/seg`） |

---

## 四、目录说明

```
gateway.js                 播放网关（短链、m3u8 改写缓存、分片磁盘缓存）
start.js                   统一启动入口（环境变量 + 依赖还原 + 网关）
tools/patch-build.js       构建产物补丁（把注入脚本写回 HTML/chunk）
tools/pack-runtime.js      打云端运行包 runtime-deps.tgz
public/ltv-library-browse.js   主页片库分类浏览 + 分页 + 聚合播放面板
public/ltv-category-filter.js  搜索结果题材筛选
public/ltv-play-metrics.js     播放流畅度度量与面板
run-server.bat / *.vbs     本机启动脚本（Windows）
使用说明-iPad与题材筛选.md  面向使用者的操作说明与数据源规则
```

---

## 五、已知限制

1. **流畅度取决于源站**：实测部分源站分片速率只有 17–20 KB/s，而 2000 kbps 需要 250 KB/s，这类片无论怎么优化都播不流畅，只能换源。
2. **没有「最热」排序**：源站 `vod_hits` 实测全为 0；「评分」在部分源上也全为 0，排序会退化为时间序。
3. **单码率**：多数源不提供多码率变体，无法自动降清晰度，只能换源。
4. **分类表首次加载慢**：需要逐源请求 `ac=class`，冷启动约 6 s（缓存 12 小时）。
5. 片库与搜索都依赖第三方源接口，源站失效即无法使用。

---

## 六、免责声明

- 本项目仅供**个人学习与技术研究**，请勿用于任何商业用途或公开传播。
- 所有影视内容来自第三方点播接口，本项目不存储任何视频文件，不对内容的合法性负责。
- 请遵守你所在学校/单位的网络使用规定；若需线上访问，请自行承担相应的合规与安全责任（建议设置访问密码、不要公开分享链接）。
- 上游 LibreTV 采用 AGPL-3.0，二次修改与分发请遵循同一协议。
