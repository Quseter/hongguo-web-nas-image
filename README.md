# hongguo-web-nas-image

红果短剧网页版（`sunnysky123/hongguo-web` v1.4.0）的**定制增强版**容器镜像构建仓库，产出可直接导入极空间 x86 NAS 的 `tar.gz` 镜像包。

镜像名固定为 `hongguo-web:1.4.0`。

## 这个仓库是什么

上游项目零第三方依赖、纯 JS、无构建步骤。本仓库用「上游源码 + overlay 定点补丁」的方式做定制：

- **不改上游源码**：构建时从 GitHub 浅克隆 `v1.4.0` 标签。
- **overlay/patch.js**：对上游源码做定点打补丁（锚点唯一命中，改了上游会报错而不是静默失效）。
- **overlay/**：所有新增/替换的源码文件（下载管理、NFO、合并、看门狗、界面皮肤等）。

这样上游升级时只需改 `VERSION`，补丁命中失败会立刻暴露，不会悄悄跑旧代码。

## 目录结构

```
.
├── .github/workflows/build-image.yml   # 云端构建 workflow（约 180 行）
├── Dockerfile.web                       # 镜像定义：clone 上游 → COPY overlay → 打补丁 → 构建
├── config.json                          # 容器内默认配置（api/upstream/runtime）
├── compose.yaml / compose.web.yaml / compose.nas.yaml
├── .env.example / .env.web.example
├── overlay/
│   ├── patch.js                         # 补丁入口：add() 新增文件 / patch() 定点替换
│   ├── server/src/service/
│   │   ├── app-source.js                # 取流恢复：空响应时换匿名身份重试
│   │   ├── download.js                  # 下载任务：顺序、限流、校验、熔断续下
│   │   ├── nfo.js                       # 季目录规划 + 下载版/合并版 NFO 与海报
│   │   ├── merge.js                     # 合并（多选串行队列、进度、ffmpeg 探测/归一化）
│   │   ├── verify.js                    # 逐集 ffprobe/解码校验，坏集清缓存重下
│   │   ├── watchdog.js                  # 独立看门狗，卡死时重启进程
│   │   └── library.js                   # 收藏/观看记录落盘到 /data/library.json
│   └── server/src/util/
│       └── log.js                       # 日志落盘 /data/logs/app.log，支持轮转
│   └── web/
│       ├── hg-skin.js / .css            # 侧栏版界面皮肤
│       ├── hg-pages.js / .css           # 搜索/详情/下载管理/摇一摇整页
│       └── dl-manager.js / .css         # 下载管理面板
├── tools/                               # 本地校验脚本（check-anchors / test-*）
└── DEPLOY.md                            # 详细部署说明（极空间 NAS 导入、compose、配置项）
```

## 构建镜像

### 云端（推荐）

在 Actions 页面点 **Run workflow**，或 `push` 到 `main`（源码有改动时自动触发）。

流程：`checkout 本仓库` → `docker build`（Dockerfile 内 clone 上游 + 打补丁）→ 冒烟测试 → `docker save` 导出 tar/tar.gz → 发 Release。

产物在两个地方：
- Actions 运行详情页底部的 artifact；
- Release `v1.4.0` 的公开直链（`hongguo-web-1.4.0-amd64.tar.gz`）。

### 本地

需要 Docker（buildx 或直接 docker build）：

```bash
docker build -f Dockerfile.web --build-arg VERSION=1.4.0 -t hongguo-web:1.4.0 .
docker save hongguo-web:1.4.0 -o hongguo-web-1.4.0-amd64.tar
gzip -9 -k -f hongguo-web-1.4.0-amd64.tar
```

导入 NAS 与启动 compose 的步骤见 [DEPLOY.md](DEPLOY.md)。

## 修改功能

1. 改 `overlay/` 里对应的源码文件；
2. 如果改的是对上游文件的定点替换，改 `overlay/patch.js` 里的 `patch()` 锚点；
3. 本地校验锚点唯一命中：

   ```bash
   git clone --depth 1 --branch v1.4.0 https://github.com/sunnysky123/hongguo-web.git /tmp/upstream
   node tools/check-anchors.js /tmp/upstream
   ```

4. push 到 `main`，workflow 自动构建新镜像。

**注意**：`overlay/patch.js` 的锚点必须与上游 v1.4.0 严格匹配。上游文件变动导致锚点不命中时，`patch.js` 会报错退出，构建失败——这是保护机制，不要绕过。

## 定制功能一览

- 侧栏版界面（发现 / 搜索 / 详情 / 摇一摇 / 下载管理整页）
- 下载管理：批量下载、顺序/限流、进度、失败重试、删除
- 季目录与 NFO：下载内容写到 `/downloads/<剧名>/<剧名 第NN季>/`，含 `tvshow.nfo`、`season.nfo` 与当季封面 `poster.jpg`；集号按整部剧最大集号补零
- 合并：多选季目录按 FIFO 串行合并，带进度条；成片写到 `/local/<剧名>/<剧名 S01E季号>.mp4`，不污染下载目录
- 合并版 NFO：从下载版 `tvshow.nfo` 复制字段，`<title>` 追加`（整季合并）`，并复制 `poster.jpg`
- 下载质量：逐集 ffprobe/短解码校验，坏集清缓存重下；上游熔断时整任务暂停冷却并自动续下
- 取流恢复：空响应时重置匿名设备身份重试，对标桌面版，规避 `device_id` 判重导致的 0 字节响应
- 合并编码：探测视频/音频签名，按需归一化；音轨优先 copy，避免无声和二次转码画质损失
- 看门狗：15 秒探测 `/health`，连续失败重启进程；合并另有文件增长停滞检测
- 记录持久化：收藏/观看/黑名单/搜索历史落盘到 `/data/library.json`
- 日志落盘到 `/data/logs/app.log`，支持轮转，方便极空间直接查看
- ffmpeg 自动探测，合并无需手动启用；`compose.nas.yaml` 默认以 `user: "0:0"` 运行，规避新建目录 root 属主导致的 `EACCES`

## 许可与致谢

定制补丁部分可自由使用。上游项目 `sunnysky123/hongguo-web`（MIT）。
