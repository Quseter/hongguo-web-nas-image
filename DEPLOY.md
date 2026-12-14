# 红果短剧 Docker 部署（极空间 x86 NAS）

适用：极空间 **x86 机型** NAS（Z4 / Z4 Pro / Z423 等，CPU 为 Intel/AMD）。

---

## ⚠️ 重要更正

> **上一版 README 推荐的方案 B（`ghcr.io/kid941005/hongguo-web`）是错的 —— 那个镜像不能下载。**
>
> 核对它完整的 HTTP API 列表和「已知限制」章节后确认：没有任何下载接口，
> 环境变量里也没有下载目录配置，只有 `/api/play`、`/api/stream`、`/api/hls`
> 这类**流式播放**端点，转码产物还会按 `HLS_TC_TTL_MS`（默认 30 分钟）自动清理。
>
> 如果你的需求是**下载到 NAS**，请用下面的「方案 B′」。

---

## 三个项目对比

| | **hongguo-drama**<br>（你最初问的） | **hongguo-web**<br>kid941005 / yuan71058 | **hongguo-web**<br>sunnysky123 ⭐ |
|---|---|---|---|
| 能否下载 | ✅ 能 | ❌ **不能** | ✅ **能，批量下载** |
| 能否在线播放 | ❌ 不能 | ✅ 能 | ✅ 能 |
| 现成 Docker 镜像 | ❌ 无 | ✅ 有 | ❌ 无（但易容器化） |
| 需要编译 FFmpeg | ✅ 要，20–60 分钟 | ❌ 不要 | ❌ **不要**（纯 JS 解密） |
| 架构 | 仅 amd64 | amd64 + arm64 | amd64 + arm64 |
| 收藏/追更/历史 | ❌ | ✅ | ✅ |
| 许可 | GPL-3.0 | — | MIT |

**结论：要下载 → 用方案 B′（sunnysky123/hongguo-web）。**

---

## 🆕 自建增强：下载管理 + 季目录 nfo + 侧栏版界面（镜像 `1.4.0`）

> **合并多选 / 进度 / ffmpeg 自启 / 缓存 / 记录上 NAS** 更新：
> - 合并改为**多选**：勾选多部剧、用 ↑↓ 调顺序，按队列串行合并（同一时刻只跑一个 ffmpeg），每部各输出一个 `剧名 S01E季号.mp4` 到剧根目录；合并任务显示**进度条**与排队位次。
> - **ffmpeg 进入下载管理即自动探测**（成功结果后端缓存），不必再手动点「重新检测」；"更多→重新检测 ffmpeg" 才是强制重探。
> - 下载管理加**数据缓存**：进页面先用缓存秒开、后台静默刷新；轮询与手动「刷新列表」走实时数据，写操作后自动失效缓存。
> - **观看记录 / 收藏 / 拉黑 / 搜索历史自动同步到 NAS** 的 `data/library.json`（随 `/data` 挂载持久化），换设备或清空浏览器数据后自动恢复，不再只存浏览器。
>
> `nas14` 更新：分集集号按**整部剧的最大集号**补齐位数——98 集剧仍是 `S01E01`，120 集剧补成 `S01E001`…`S01E120`，集数偏移会同步加宽位数（如 98 集 +3 偏移 → `S01E004`）。同一部剧分批下载位数一致，媒体库排序不乱。
> `nas13` 更新：确认窗的**剧名默认不含季号**（`第N季` 自动填到第 2 项），避免同一部剧被拆成多个目录；**播放器里的「下载 / 下载本集」也改为先弹确认窗**，确认后才提交任务。
> `nas12` 更新：`season.nfo` 的 `<title>` 统一补零两位（`第01季` / `第02季`，无季号也写 `第01季`）；剧名结尾的标点（如 `游戏入侵：全职高手-`）自动剥掉，同一部剧不同季并进同一剧根目录；点下载后先弹窗确认三项——**①剧集名称**（默认识别到的名字）、**②剧集季号**（默认识别到的季号，无季号填 1）、**③剧集集数偏移**（默认 0），确认后才开始下载。
> `nas11` 更新：侧栏删掉「最新上架」，新增「摇一摇」整页——签筒随机抽一部剧，来源可选全部/漫剧热播榜/AI热播榜，自动剔除已下载内容，不会连续抽到同一部。
> `nas10` 更新：`season.nfo` 的 `<title>` 去掉剧名，只保留「第N季」。
> `nas9` 更新：新增**看门狗**——独立进程每 15s 探测 `/health`，连续 3 次失败（约 45s 无响应）就杀掉主进程，由 Docker 的 `restart: unless-stopped` 自动拉起，解决长时间挂机后卡死。可用 `runtime.watchdog` 配置项调整或关闭。
> `nas8` 更新：新增下载节流（默认顺序下载 + 每集间隔 500ms + 全局单任务队列），不再生成单集 nfo，移除侧栏「我的缓存」。
> `nas7` 修复：`hg-pages.js` 重构后漏掉 `callJson()` 辅助函数，导致提交下载、任务操作、删除分集、合并时报 `callJson is not defined`；本版已恢复。

上游 v1.4.0 只有「下载进度」，没有任务管理，也不产出任何元数据文件，界面是顶栏标签式。
本仓库在构建时打了一层补丁（`overlay/`），补上四块：

### 1. 下载管理面板

顶栏「⤓」旁边新增 **🗂 下载管理** 按钮，两个页签：

| 页签 | 内容 | 可操作 |
|---|---|---|
| **任务** | 全部下载任务（含已完成/失败/已取消） | 取消进行中的任务、重试失败集、移除记录 |
| **已下载** | 扫描下载目录，**按季**列出已落盘的集、大小、剧集/季 nfo 与封面 | 删除单集、删除整季 |

新增接口（与 `/download/task` 同一套鉴权）：

```
GET  /download/tasks           任务列表
POST /download/task/cancel     取消任务（{id}）
POST /download/task/remove     移除记录（{id}，不动磁盘成品）
GET  /download/files           扫描下载目录
POST /download/files/delete    删成品（{dir, index?}；dir 可为「剧名」或「剧名/剧名 第NN季」，index 省略=删该目录）
```

「取消」是**软取消**：尚未领取的集不再开始，正在下载的那几集会下完。
强杀会留下写了一半的 mp4，反而要人工清理。

### 2. 季目录与 nfo

下载时先从剧名识别季号（`第N季 / 第N部 / (N) / Season N`，中文数字也可以）；
识别不到就按第 01 季处理。落盘结构：

```
<下载根>/<剧名>/tvshow.nfo
<下载根>/<剧名>/poster.jpg
<下载根>/<剧名>/<剧名 第NN季>/season.nfo
<下载根>/<剧名>/<剧名 第NN季>/<剧名 SxxExx.mp4
<下载根>/<剧名>/<剧名 第NN季>/poster.jpg
```

- `tvshow.nfo` 放在**剧根目录**，字段（含 `<plot>`、`<thumb>`、`<genre>`、`<uniqueid>`）
  全部取**第一季**的元数据。下第二季时会复用上游 `findOtherSeasons` 找到第一季再取详情；
  第一季查不到时退回当前剧，不会卡住下载。
- `season.nfo` 放在**季目录**，`<title>` 只写季号且补零两位（`第01季` / `第02季`；没写季号也按 `第01季`），`<plot>` / `<premiered>` / `<seasonnumber>` 取当前季。
- 剧名尾部标点（如 `游戏入侵：全职高手-` 的 `-`）会自动剥掉，两个目录会并成同一部剧；同一部剧的不同季用确认弹窗填一致的剧名 + `第N季` 即可分别落到 `第01季` / `第02季` 目录。
- 点「下载选中剧集」后先弹**确认下载信息**窗，三项默认值都自动识别：
  1. **剧集名称**：默认上游标题（尾部标点自动去掉），决定剧根目录和文件名前缀；
  2. **剧集季号**：默认从标题识别（`第2季` / `第二季` / `第02季`），识别不到填 `1`，决定季目录和 `SxxExx` 里的 `Sxx`；
  3. **剧集集数偏移**：默认 `0`，`偏移 + 源集号` 才写进 `SxxExx` 的 `Exx`。例：偏移 12 时第 1 集存成 `S02E13`，用于接着上一季/上一段继续编号；支持负数。
  三项在服务端校验（季号 1–99、偏移 -999~999），确认后才真正提交下载任务。
- `Exx` 的位数按**整部剧最大集号**补齐（至少两位）：98 集以内是 `E01`…`E98`，满 100 集就是 `E001`…`E100`；正偏移让最大落盘集号跨过 99 时位数自动加宽，同一部剧各批次保持一致，媒体库按文件名排序不会乱。
- 不再生成单集 nfo；已下载列表的封面统一取剧根目录 `tvshow.nfo` 的 `<thumb>`（老镜像留下的单集 nfo 仍可识别）。
- 两个 nfo 的字段与缩进严格按你给的模板生成，`<thumb>` 里的 `&` 会正确转义成 `&amp;`。

### 2.1 下载节流与顺序下载

- 默认**顺序下载**：同一任务按集号从小到大一集一集下；全局同一时刻只跑一个任务，其它任务排队（状态显示「排队中」）。
- 每集完成后默认等待 500ms 再下一集，避免上游请求过密；「下载管理」页顶部「下载节流」可随时改成并发模式、并发数（1–8）和间隔（0ms–3s），改动即时生效，重启后回到 `config.json` 默认值。
- 对应配置项：`runtime.download.sequential`、`runtime.download.concurrency`、`runtime.download.interval_ms`；
  环境变量 `HONGGUO_DOWNLOAD_SEQUENTIAL` / `HONGGUO_DOWNLOAD_CONCURRENCY` / `HONGGUO_DOWNLOAD_INTERVAL_MS`。

早期镜像下载的「剧名/第N集.mp4」仍能被扫描、删除和合并（兼容旧命名）。

> ⚠️ 补丁只对**新下载**生效。升级前已下载的剧不会自动搬到季目录 ——
> 想要新结构的话用「已下载」页删掉重下。

### 3. 侧栏版界面（对齐红果短剧官方网页版）

默认主题改为浅色，外壳换成「左侧固定导航 + 顶栏搜索 + 页头 + 7 列海报网格」：

- **侧栏**：品牌区（红色播放图标 + 红果短剧 + 副标题）、「内容」分组（发现短剧 / 热播排行 /
  最新上架 / 筛选浏览）、「我的」分组（搜索与下载 / 我的缓存 / 观看记录 / 收藏与入库 /
  下载任务 / 红果账号）、底部「设置」
- **发现短剧页**：大标题 + 右侧操作区（来源 / 分类 / 搜索短剧 / 隐藏条件 / 打开下载面板 / 计数），
  条件区四行——分类、榜单、主题胶囊、完结状态与上架时间
- **卡片**：圆角竖版海报 + 底部居中「全N集」胶囊 → 剧名 → 热度 → 题材

实现方式是**皮肤层**，不重写上游业务逻辑：

```
overlay/web/hg-skin.css   外壳与列表样式（自带浅色 / 深色两套变量）
overlay/web/hg-skin.js    重组 DOM（把 .brand 与 #tabs 搬进侧栏）+ 渲染发现页
```

`patch.js` 只在 `app.js` 上开一个 `window.__hg` 桥（api / state / inf / cardTemplate /
bindCards / setStatus / seenParam / resetPaging / fetchPageInto），并把 home 分支改为调用
`__hgSkin.renderHome()`。因此播放、下载、历史、收藏、密钥等行为与上游完全一致。

两点如实说明：

- 卡片第二行**不是「已完结」**。列表接口（landpage）没有 `series_status` / `creation_status`
  字段，只有 `/episodes` 的 meta 才有，所以这一行用真实热度值（`play_cnt`）占位，不伪造状态。
  「完结状态」下拉是真的能用（`/browse?status=已完结`）。
- 主题**单选**。上游对多个 `category_dim_theme` 是「与」关系，实测多选必然返回 0 条，
  所以胶囊再点一次即取消，等同「全部」。
- 侧栏不再显示「筛选浏览」——它的能力已经全部在发现页顶部的条件区里。

### 4. 侧栏整页 + 合并整包

侧栏「我的」分组原来只是触发上游的弹层，现在都换成了独立整页（`overlay/web/hg-pages.{js,css}`）：

| 侧栏项 | 整页内容 |
|---|---|
| 搜索与下载 | 整页「找到下一部好剧」：搜索短剧 / 粘贴链接或 ID 两个页签；横向结果卡 → 点开是**整页剧集详情**（封面、简介、选集网格、范围快选、批量下载），不是弹窗 |
| 下载管理 | 「下载管理」整页：页头统计（进行中 / 已完成 / 失败取消）+ 重试说明 + 操作栏（全部开始 / 全部暂停 / 重试失败 / 更多操作 / 剧名下拉 / 合并整部剧（多选）/ 添加下载）+ 分集列表（按剧集查看、全选、删除已选、分页 100 项/页、封面 / 状态 / 打开目录 / 删单集），下分「下载任务 / 已下载分集 / 合并任务」三个页签 |
| 观看记录 | 全部 / 未看完 / 已看完 统计与筛选、继续观看、拉黑、移除、清空 |
| 收藏与入库 | 本机收藏列表 + 「今天上新」 |
| 红果账号 | 本地链路密钥、API 地址、服务状态、本机记录数 |

**合并整部剧（多选）**（`overlay/server/src/service/merge.js`）：点「合并整部剧（多选）」弹出
双栏对话框——左侧列出全部已下载剧（逐季列出，如「持枪入宅：第四季」，带集数），可勾选多部；
右侧是合并队列，按勾选顺序排列，可用 ↑↓ 调整先后、✕ 移出。提交后**按队列顺序串行合并**：
同一时刻只跑一个 ffmpeg，前一部完成（或失败）后自动开始下一部，队列任务显示「排队中 第N位」。
每部剧各自输出一个 mp4 到自己的剧根目录，不会互相覆盖。可选四种方式：

| 方式 | 做法 |
|---|---|
| **智能快速合并**（默认主按钮） | 先无损拼接；各集编码不一致时自动降级为兼容合并重编码一次 |
| **快速合并** | concat demuxer + `-c copy`，不重编码、不掉画质、速度接近磁盘拷贝 |
| **高质量分辨率合并** | 先用 ffprobe 读每集实际分辨率，全部达到 1080P 才无损拼；有低清就明确失败并提示改用其它方式，不偷偷混进低清 |
| **兼容合并 (H.264)** | 重编码为 H.264/AAC，保留每段原分辨率，兼容性更好但较慢 |

弹窗里还能勾「合并成功后删除已合并分集」——**只有合并成功且输出文件存在时才删源**，
失败 / 取消 / 输出不存在一律保留源分集。三种方式都保留已下载原文件（除非勾了删源），
只合并已下载的分集，不自动补全缺集。合并成品放在**剧根目录**（与季目录、tvshow.nfo 并列），
命名为 `<剧名> S01E<季号>.mp4`——S 段固定 01，E 段是季号（两位补零）：第 2 季合并后是
`游戏入侵 S01E02.mp4`。季号从季目录名「第NN季」解析，无季号按第 01 季。合并文件不会被
「已下载分集」扫描误认成分集。

新增接口（与 `/download/task` 同一套鉴权）：

```
GET  /download/merge/probe      探测 ffmpeg / ffprobe 是否可用（modes 列出 4 种模式）
GET  /download/merge/episodes   列出某季已下载的分集（?dir=剧名/剧名 第NN季）
POST /download/merge            发起合并（{dir, indexes?, mode?, delete_after?}）
GET  /download/merges           合并任务列表（含 mode / attempt / deleted_sources）
```

搜索页的「一键批量下载」会先把分享文案解析成剧，再打开整页选集详情；点「下载选中剧集」
后按**连续集号分段**提交给上游 `/download/task`（上游只接受 start/end 区间），例如勾选
1、5、10 集会拆成 3 个任务。「排序」是本地对已取回结果排序（上游 `/search` 没有 sort 参数）。

合并是**异步任务**（整剧可能几 GB），发起后立刻返回任务，前端轮询 `/download/merges`。
同一季目录同时只允许一个合并；ffmpeg 失败时会删掉半成品，任务里带出退出码与 stderr 摘要。
目录名做了越界校验（必须是下载根下 1~2 级，不接受 `..` 等跳 Directory 写法）。

> ⚠️ 合并需要镜像里有 ffmpeg。`Dockerfile.web` 已加 `apk add ffmpeg`（镜像增大约 60MB）。
> 探测会依次尝试 `HG_FFMPEG` → PATH 里的 `ffmpeg` → `/usr/bin/ffmpeg` 等绝对路径，
> 找不到时才提示不可用（并带出具体原因），不会假装成功。
>
> **如果页面提示 ffmpeg 不可用**：
> 1. 先在「下载管理 → 更多 → 重新检测 ffmpeg」看具体报错——临时故障重试即可恢复；
> 2. 若确实没有 ffmpeg，说明当前是旧镜像，重新构建/导入带 ffmpeg 的新镜像即可；
> 3. 也可用环境变量 `HG_FFMPEG` 指向容器内其它 ffmpeg 可执行文件（如挂载进来的），
>    `HG_FFPROBE` 同理。
>
> 高质量模式还需要 ffprobe（Alpine 的 ffmpeg 包自带）；探测不到时会禁用该按钮并说明原因。

**上游没有的能力，页面里如实标注，不假装有：**

- **红果账号登录 / APP 观看记录 / 官方收藏夹**：上游 hongguo-web 没有账号体系，
  这部分代码在桌面版（jackotom/hongguo-drama）的 Electron 主进程里，浏览器访问不到，
  NAS 上跑不起来。账号页只展示本地链路密钥与服务状态。
- **上新日历**：上游只有「今天上新」，收藏页用它代替，并在页面上写明。

### 升级方式

1. 把 `build-image-standalone.yml` 覆盖到仓库的 `.github/workflows/build-image.yml`
2. push 自动触发构建，产出 `hongguo-web-1.4.0-amd64.tar`
3. 极空间导入新镜像，`compose.nas.yaml` 的 `image:` 为 `hongguo-web:1.4.0`（名称固定，导入即覆盖旧的同名镜像）
4. 重新部署（`config/` 目录里的 `config.json` 与 `apikeys.json` 保持不动即可）

### 补丁是怎么打进去的

```
overlay/
├── patch.js                      定点字符串替换，锚点未命中立即失败
├── server/src/service/nfo.js     新增：nfo 与封面生成
├── server/src/service/merge.js   新增：合并整包（ffmpeg concat，无重编码）
├── web/dl-manager.{js,css}       新增：下载管理面板
├── web/hg-skin.{js,css}          新增：侧栏版界面皮肤
└── web/hg-pages.{js,css}         新增：侧栏整页（搜索/记录/收藏/下载/账号）
```

`Dockerfile.web` 里 `COPY overlay /tmp/overlay` + `node patch.js /app`。

workflow 里的 overlay 是**内联**的（`cat > overlay/xxx <<'TAG'`），改完 `overlay/` 后用
`node tools/sync-workflows.js` 重新生成，不要手改 yml（standalone 里内联的 `Dockerfile.web`
也由它一起同步）；`node tools/check-anchors.js` 可在上游升级后先确认 13 个锚点是否仍然唯一命中，
`node tools/test-merge.js` 是不依赖真 ffmpeg 的合并逻辑自测，
`node tools/test-season.js` 校验季目录命名、两份 nfo 模板与已下载扫描/删除。
`patch.js` 的每个锚点都必须**恰好命中一次**，命中失败直接抛错退出 ——
宁可构建失败，也不产出半改半没改的镜像。

---

## 方案 C：用 GitHub Actions 云端构建（最省事，推荐）

**不需要本机或 NAS 上有 Docker。** 让 GitHub 的 ubuntu 机器替你 build 好并导出镜像包，
你下载后直接导入 NAS 即可。

### 1. 准备一个自己的仓库

在 GitHub 新建仓库（公开即可 —— 里面只有一个 Dockerfile，没有敏感信息），
按下面这个路径结构放两个文件：

```
你的仓库/
├── Dockerfile.web
└── .github/
    └── workflows/
        └── build-image.yml
```

命令行上传：

```bash
git init
git add .
git commit -m "init"
git branch -M main
git remote add origin https://github.com/你的用户名/你的仓库.git
git push -u origin main
```

### 2. 触发构建

push 到 `main` 会自动触发。也可以进 **Actions** 页面点 **Run workflow**，
在 `version` 里填别的版本号（比如 `1.3.5`）。

### 3. 下载产物

构建约 1–3 分钟。在运行详情页底部的 **Artifacts** 区域下载
`hongguo-web-1.4.0-amd64`（是个 zip），解压得到：

| 文件 | 用途 |
|---|---|
| `hongguo-web-1.4.0-amd64.tar` | 极空间界面只认 `.tar` 时用这个 |
| `hongguo-web-1.4.0-amd64.tar.gz` | 体积小，命令行 `docker load` 可直接吃 |
| `SHA256SUMS` | 完整性校验 |
| `导入说明.txt` | 步骤速查 |

> 产物保留 30 天，过期重跑一次 workflow 即可。

### 4. 导入 NAS

极空间 → **Docker** → **镜像** → **导入 / 本地导入** → 选 tar 或 tar.gz。

命令行方式：

```bash
docker load -i hongguo-web-1.4.0-amd64.tar.gz
docker images | grep hongguo-web     # 应当看到 hongguo-web:1.4.0
```

然后跳到下面方案 B′ 的 **第 3 步「配置」** 继续。

### workflow 具体做了什么

1. `docker build`（构建时 clone 上游 `v1.4.0` 源码）
2. **冒烟测试**：先跑 `--version`，再起容器轮询 `GET /health`（不通过就打印日志并失败）
3. `docker save` 导出 `.tar`，再 gzip 出一份 `.tar.gz`
4. **回读校验**：`docker rmi` 删掉镜像后重新 `docker load`，确认导出的包真能用
5. 生成 `SHA256SUMS` 与导入说明，上传为 artifact

---

## 方案 B′：sunnysky123/hongguo-web（本地 / NAS 构建）

### 为什么选它

- **下载功能完整**：播放器底部「下载」按钮，可选**起止集号批量下载**；
  失败集可手动重试，成功集不重复下载；已播放过的集命中缓存直接复制
- **不需要 FFmpeg**：签名与 CENC 解密全部是**纯 JS 实现**，零第三方依赖，
  省掉了方案 A 最耗时的那步编译
- **ByteVC2 片源也能下载**：这类分集在线播放会提示不支持，但下载不受影响；
  成品还会自动把容器标签改写成标准 VVC（`bvc2`→`vvc1`），ffmpeg/VLC/mpv 可直接打开
- 容器化极简：无构建步骤，拷源码 + 跑入口脚本即可

### 1. 构建镜像

需要能访问 GitHub 的网络环境（构建时会 clone 源码）。

```bash
cd hongguo-nas-deploy
docker build -f Dockerfile.web -t hongguo-web:1.4.0 .
```

指定其他版本：

```bash
docker build -f Dockerfile.web --build-arg VERSION=1.3.5 -t hongguo-web:1.3.5 .
```

> 换版本时记得同步改 `compose.web.yaml` 里的 `image:` 标签。

### 2. 导出给 NAS（如果不在 NAS 上构建）

```bash
docker save hongguo-web:1.4.0 | gzip > hongguo-web-1.4.0.tar.gz
```

传到 NAS 后在极空间 Docker 里「导入镜像」。

### 3. 配置

```bash
cp .env.web.example .env.web
vi .env.web
```

**必填两项：**

- `ADMIN_TOKEN` —— 用 `openssl rand -hex 32` 生成，别用示例值
- `HONGGUO_DOWNLOADS` —— NAS 上已存在的绝对路径，如 `/vol1/1000/短剧`

**权限**：确认 UID 1000 对下载目录和 `./config` 有读写权限。

### 4. 启动

```bash
docker compose -f compose.web.yaml --env-file .env.web up -d
docker compose -f compose.web.yaml --env-file .env.web logs -f
```

> `compose.web.yaml` 已带 `build:` 段。如果本地还没有 `hongguo-web:1.4.0` 镜像，
> 可以跳过上面的 `docker build`，直接用 `up -d --build` 让 compose 自己构建
> （需要 NAS 能访问 GitHub）。

### 5. 使用

浏览器打开 `http://NAS的IP:8000`

- 播放器底部「集数按钮」右边有**「下载」按钮**（单集播放时隐藏）
- 点击弹出范围选择，默认第一集到最后一集，可改起止集号
- 确认后服务端后台下载，进度卡片显示「已完成 x/y、失败集号」
- 主页右上角「⤓」按钮可随时重新打开进度卡片，角标显示进行中任务数
- 成品在 `HONGGUO_DOWNLOADS/<剧名>/第N集.mp4`

**等价 API：**

```bash
# 启动任务（后台执行，立即返回）
curl -X POST -H "x-api-key: <key>" -H "Content-Type: application/json" \
  -d '{"series_id":"7621200213801176126","start":1,"end":10}' \
  http://NAS的IP:8000/download/task

# 查询进度
curl -H "x-api-key: <key>" "http://NAS的IP:8000/download/task?id=<task_id>"
```

---

## ⚠️ 三个必须持久化的目录

| 挂载 | 内容 | 丢了会怎样 |
|---|---|---|
| `/downloads` | 下载成品 | **丢视频** |
| `/app/server/config` | `apikeys.json` 设备身份与密钥 | **device_id 变化**，短时间身份跳变会被上游判定为异常流量 |
| `/data` | 解密缓存 | 无所谓，可丢 |

**`apikeys.json` 尤其重要** —— 项目 README 明确警告：「请勿随意删除或改动
`apikeys.json` 里的 `device_id`：短时间内身份跳变会被上游判定为异常流量」。

---

## 已知限制

- **仅支持 ver1 解密路径**。若内容为 ver2（AES-GCM），会报「content key 与密文不匹配」
- **仅支持 CENC（AES-128-CTR）**、每样本 8 字节 IV、无 subsample、`moov` 前置的非分片 MP4。
  上游若改成 `cbcs`/`cens`、16 字节 IV 或分片 MP4，会直接报错而不是解出花屏
- **官方取址会被限流**：按「匿名设备身份 + 出口 IP」双重限流。同一 IP 短时间连续取址
  会稳定返回 `200` + 0 字节
- **不要手动加 `iid`**：实测 `device_id` 搭配随机 `iid` 会被风控拦截
- **默认只监听 `127.0.0.1`**：改成 `0.0.0.0` 对外暴露时**必须**设置 `ADMIN_TOKEN`
- 首播需「下载密文 + 离线解密」，单集约 3–14MB，通常十几秒；之后命中缓存秒开
- 批量下载默认顺序执行（每集间隔 500ms，全局单任务队列）；可在「下载管理 → 下载节流」改为并发，并发数默认 1（`HONGGUO_DOWNLOAD_CONCURRENCY`）
- 缓存自动限量：保留最新 30 个成品，最旧自动删除（`HG_CACHE_MAX_FILES`）
- 「仅供技术研究与学习，请勿用于批量抓取或传播受版权保护的内容」

---

## 方案 A：hongguo-drama 官方 Docker（能下载，但要编译）

如果你**坚持要原仓库**，只能自己编译。它不能在线播放，且要编 FFmpeg。

```bash
apt-get update && apt-get install -y build-essential pkg-config nasm curl git python3
git clone https://github.com/jackotom/hongguo-drama.git && cd hongguo-drama

# 编译三个媒体二进制（最耗时，NAS 上可能 20–60 分钟）
bash scripts/build-ffmpeg-source-linux.sh "$PWD/media/ffmpeg" 4
bash scripts/build-librempeg-source.sh "$PWD/media/librempeg" linux-x64 4

# 放到 Dockerfile 期望的位置
mkdir -p build/ffmpeg/linux-x64
cp media/ffmpeg/artifacts/bin/* build/ffmpeg/linux-x64/
cp media/librempeg/artifacts/bin/* build/ffmpeg/linux-x64/

docker build --platform linux/amd64 -t hongguo-drama:8.6 .
```

然后用 `compose.yaml` + `.env.example` 部署。

**它的限制：**不能在线播放、不支持账号登录、固定 720p/1080p 不降档、
单实例、重启后运行中任务标记「中断」需手动重试。

---

## 常用运维

```bash
# 查看日志
docker compose -f compose.web.yaml --env-file .env.web logs -f

# 重启 / 停止
docker compose -f compose.web.yaml --env-file .env.web restart
docker compose -f compose.web.yaml --env-file .env.web down

# 备份（先停服）
docker compose -f compose.web.yaml --env-file .env.web down
tar czf hongguo-backup-$(date +%F).tar.gz ./config
docker compose -f compose.web.yaml --env-file .env.web up -d
```

---

## 文件清单

| 文件 | 用途 |
|---|---|
| `.github/workflows/build-image.yml` | ⭐ 云端构建并导出镜像包（方案 C） |
| `Dockerfile.web` | ⭐ sunnysky123/hongguo-web 容器化 |
| `compose.web.yaml` | ⭐ 配套编排（含 `build:` 段，镜像不存在时自动构建） |
| `.env.web.example` | ⭐ 配套环境变量模板 |
| `compose.yaml` | hongguo-drama 编排（方案 A） |
| `.env.example` | hongguo-drama 环境变量模板（方案 A） |

---

## 项目信息

| | |
|---|---|
| 原仓库（hongguo-drama） | https://github.com/jackotom/hongguo-drama · GPL-3.0 |
| 推荐（sunnysky123/hongguo-web） | https://github.com/sunnysky123/hongguo-web · MIT |
| 不能下载的那个 | https://github.com/yuan71058/hongguo-web |

> `sunnysky123/hongguo-web` 是**第三方项目**，非 hongguo-drama 作者作品。
> 是否使用请自行判断其可信度。
