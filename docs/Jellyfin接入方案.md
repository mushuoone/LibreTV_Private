# Jellyfin 接入片库 · 方案（v1）

> 目标：把自建媒体库 Jellyfin 作为一个**稳定可控的"源"**接进主页片库，
> 解决采集源不稳定、封面被拦、评分缺失三大问题。
> 本文档先给部署方案与接入设计；装好 Jellyfin 后按"M1 起步清单"实施。

---

## 一、部署 Jellyfin（Windows 本机方案）

### 1. 安装

- 下载：https://jellyfin.org/downloads/windows（选 **Windows 安装包**，不要 portable，服务随系统自启）
- 安装后访问 `http://localhost:8096` 完成向导：设置管理员账号 → 添加媒体库
- 局域网设备访问：`http://<本机局域网IP>:8096`（IP 会随 DHCP 变，与 8080 同理）

### 2. 媒体库规划（命名规范决定刮削成功率）

```
D:\Media\
├── Movies\                         ← 媒体库类型：电影
│   ├── 流浪地球2 (2023)\
│   │   └── 流浪地球2 (2023).mkv
│   └── Oppenheimer (2023)\...
└── Shows\                          ← 媒体库类型：节目
    └── 一念永恒 (2022)\
        └── Season 01\
            ├── S01E01 - 第1集.mkv
            └── S01E02 - 第2集.mkv
```

- 电影：`片名 (年份)`；剧集：`剧名 (年份)/Season 01/S01E01`
- 刮削器选 **The Movie Database (TMDB)**，语言 zh-CN；没有封面/简介的八成是命名不规范
- 元数据与图片缓存在 `C:\ProgramData\Jellyfin\Server\`，别放进媒体目录

### 3. 生成 API 密钥（接入片库用）

`控制台 → API 密钥 → +`，名字填 `libretv`，生成一串 32 位密钥。
**密钥等同管理员权限，只存本机 localStorage，不要提交到仓库或发给任何人。**

### 4. 安全红线

- 不要在路由器上把 8096 端口映射到公网；Jellyfin 只服务局域网
- 只放**自有、公版或已购正版**的内容；本项目不提供也不讨论盗版片源

---

## 二、接入设计（不改上游，全部在注入层）

### 1. 数据通道

```
片库脚本 v11
 └── Jellyfin 源（特殊 source 对象，kind:'jellyfin'）
      ├─ 列表  GET {jf}/Users/{uid}/Items?api_key={key}
      │        &IncludeItemTypes=Movie,Series
      │        &Fields=CommunityRating,Genres,ProductionYear,MediaSources,ProviderIds
      │        &SortBy={DateCreated|CommunityRating|SortName}&Limit=40&StartIndex=(页-1)*40
      ├─ 封面  {jf}/Items/{id}/Images/Primary?maxWidth=300&tag={Primary标签}   ← 局域网直出
      ├─ 分类  GET {jf}/Genres?api_key=… → 填片库"分类"行（动作/喜剧/科幻…）
      └─ 播放  聚合面板列集数 → 跳 Jellyfin Web 播放页（保进度/字幕/转码）
```

### 2. 与片库现有机制的映射

| 片库机制 | 采集源 | Jellyfin |
|---|---|---|
| 题材行 | 电影/电视剧/动漫/纪录片 | 只有电影/剧集，卡片带 `JF` 徽标区分 |
| 子分类行 | 各源 ac=class 合并 | `Genres`（动作/喜剧/科幻…），单一可信来源 |
| 排序·最新 | `vod_time`（不可靠） | `SortBy=DateCreated`（服务器排序，准确） |
| 排序·评分 | 多数为 0 | `SortBy=CommunityRating`（真实评分） |
| 排序·名称 | 客户端中文排序 | `SortBy=SortName` |
| 分页 | 轮转估算 + 补抓 | `StartIndex/Limit` 精确分页，无补抓 |
| N 源徽标 | 跨源去重计数 | `MediaSources.length`（多版本数） |
| 海报加载 | 经网关（云端代取） | **局域网直出**，不经代理 |

### 3. 播放（已确认：跳转 Jellyfin Web）

聚合面板中 Jellyfin 条目的"播放"按钮 → `window.open('{jf}/web/index.html#!/details?id={id}')`，
用户在 Jellyfin 播放器里看：进度记忆、字幕选择、多音轨、必要时的软解转码全部由 Jellyfin 处理。

剧集展开：面板里 Series 条目额外请求
`GET {jf}/Shows/{seriesId}/Episodes?api_key=…&Seasons` 列出各季各集，点集跳对应页。

### 4. 失败兜底

- 片库启动时对 Jellyfin 做一次 `GET /System/Info/Public` 连通测试（1.5 s 超时）
- 失败 → 本轮自动隐藏该源，状态行提示"Jellyfin 不可达"，采集源照常工作
- 配置入口：片库行右侧"JF 设置"（M3），存 `localStorage['ltv-jellyfin-cfg']`，含 base/key/enabled

---

## 三、M1 起步清单（装好 Jellyfin 后照此实施）

| # | 任务 | 验收 |
|---|---|---|
| 1 | `run-server.bat` 无需改动；片库脚本加 Jellyfin 配置读取 | 设置面板能保存并回显 |
| 2 | 连通测试 + 题材行出现"电影(JF)/剧集(JF)" | 切换后海报墙出 Jellyfin 内容 |
| 3 | 列表/封面/评分/年份渲染 | 海报全部局域网直出，评分显示真实值 |
| 4 | Genres 填分类行 | 点"喜剧"只留喜剧 |
| 5 | 三种排序映射 SortBy | 评分排序与 Jellyfin 网页一致 |
| 6 | 聚合面板：集数列表 + 跳转播放 | 点集能打开 Jellyfin 播放页并续播 |
| 7 | 兜底：关掉 Jellyfin 服务刷新 | 片库自动隐藏 JF，采集源不受影响 |

预计改动集中在 `public/ltv-library-browse.js`（+约 300 行），网关与上游不动。

---

## 四、与现有双通道的关系

| 场景 | 采集源 | Jellyfin |
|---|---|---|
| 宿舍/家里（8080） | 视频 1.3 MB/s ✓，海报灰块 | **全绿**：封面/播放都在局域网 |
| 外出（云端） | 只适合看目录 | **不可用**（云端访问不到你家局域网的 8096） |

即：Jellyfin 是"在家体验"的天花板；外出时仍用云端看采集源目录。
若以后想让外出也能看 Jellyfin，正确做法是家用宽带上加 WireGuard/Tailscale 回家，
而不是把 8096 暴露公网——需要时我再出那部分方案。
