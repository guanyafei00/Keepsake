# 系统架构设计与任务拆分说明书：#32 中国本土平台覆盖（微信视频号 + 小红书 + 抖音统一归档）

> 状态：历史设计文档（#32 立项时点），非当前架构的单一事实来源。现行能力以
> [平台能力矩阵](PLATFORM_MATRIX.md) 与代码为准；界面已演进为五工作区（巡检/订阅/任务/档案/系统），
> 文中「设置页」入口与部分计划文件（如 test-embed-browser.js、test-queue-direct.js）未按原计划落地。

---

## Part A: 系统设计 (System Design)

### 1. 技术实现路径 (Implementation Approach)

#### 1.1 核心技术挑战与破局策略
在本土短视频与社交平台（微信视频号、小红书、抖音）的媒体归档中，通用开源工具（如 `yt-dlp`、`gallery-dl`）存在严重水土不服甚至完全不支持的困境：
- **微信视频号 (Channels)**：无公开 Web API，完全依赖微信客户端私有协议或移动端 JS 签名；CDN 直链（`finder.video.qq.com` 等）包含高强度时效 Token 签名，并校验严格的 `Referer`。**破局方案**：采用「真实用户内嵌浏览器 + 网络层拦截」路线。利用 Electron 原生受控窗口与独立会话持久化（`persist:channels`），用户只需在官方页面正常扫码登录一次即可长期免扫码；通过 `webRequest.onBeforeRequest` 拦截播放器发起的真实 CDN 媒体流与签名参数，截获即下载，绕开协议逆向。
- **小红书 (Xiaohongshu)**：平台内容分为「视频笔记」与「多图图文笔记」，网页端具有强反爬逻辑（短链重定向、动态渲染、图片加防盗链与前端水印）。**破局方案**：双轨驱动设计：
  1. *单篇链接提取*：在 `identify.js` 扩展模式放行，`directprobe.js` 启动隐藏受控渲染实例，页面自执行还原真实上下文，从 `window.__INITIAL_STATE__` 或网络流中提取无水印高清图组或 MP4 直链；
  2. *内嵌窗口探索*：提供独立会话分区（`persist:xhs`）的内嵌浏览窗口，支持用户像刷手机一样探索并一键归档。
- **抖音 (Douyin)**：现有 `directprobe.js` 已具备移动端 UA 隐藏窗口探测能力，但归档目录扁平（缺作者子目录），导致媒体库扫描无法正确聚类；且接口契约与异常处理未与新架构对齐。**破局方案**：重构并统一「直连引擎（Direct Engine）」契约，将抖音、快手、小红书、视频号全部统一为标准的多态直连流水线，输出目录统一对齐为 `{outDir}/{site}/{author}/{title}`。

#### 1.2 框架与库选型评估
- **运行时环境**：基于现有的 Electron 33 (Chromium 130 + Node 20)，不引入 Puppeteer、Playwright 等笨重外部无头浏览器，零额外安装依赖。
- **会话分区隔离 (`session.fromPartition`)**：
  - `persist:channels`：专用于微信视频号，隔离 Cookie，免反复扫码。
  - `persist:xhs`：专用于小红书，隔离 Cookie，防止与其他站点串扰。
  - `persist:bilibili-login`：已有 B 站登录会话保持独立。
- **网络流下载传输**：复用 Node.js 内置 `http` / `https` 流式分块下载，配合现有看门狗机制（30 秒磁盘巡检 + 假死超时重试），支持自定义 `Referer`、`User-Agent` 与并发分块。
- **打包归档能力**：小红书图文笔记复用已有 `queue.js` 的 `_maybeCbz` 打包逻辑，利用系统内置 `tar.exe` 零开销打包成漫画格式 `.cbz`。

#### 1.3 架构模式
采用 **管道与过滤器（Pipes and Filters）** 结合 **事件驱动驱动（Event-Driven）** 的分层设计：
1. **识别路由层 (`identify.js`)**：正则模式快速分流，将本土直连站与图文站准确路由给 `direct` 引擎；
2. **内嵌/探针交互层 (`embed_browser.js` & `directprobe.js`)**：负责宿主真实浏览器上下文管理、签名流拦截与 DOM 元数据提取；
3. **调度下载核心层 (`queue.js`)**：统一多态任务调度（单视频直链 vs 多图图文组），处理并发限速、磁盘检测、看门狗重试与持久化；
4. **媒体库资产归档层 (`library.js`)**：按 `{站点}/{作者}/{文件名}` 统一规范归档并建立二级索引。

---

### 2. 文件列表与相对路径 (File List)

| 相对路径 | 模块类型 | 职责与变更说明 |
|---|---|---|
| `app/lib/embed_browser.js` | **新增模块** | 内嵌浏览器管理器：负责微信视频号与小红书独立 Partition 窗口管理、网络层 CDN 直链监听拦截、DOM 元数据提取与悬浮条交互注入 |
| `app/lib/directprobe.js` | **核心改造** | 直连探针：扩展小红书页面解析（提取无水印图组/MP4）、结构化返回 `{ ok, site, kind, url, urls, title, uploader, headers }`，统一抖音作者提取 |
| `app/lib/identify.js` | **核心改造** | 链接识别器：新增小红书长短链（`xiaohongshu.com`, `xhslink.com`）直接放行规则；更新微信视频号引导提示文案与分流 |
| `app/lib/queue.js` | **核心改造** | 下载队列：增强 `runDirect`，支持已截获直链免嗅探直落；支持多图并发下载与目录组织；规范化三平台落地目录格式；与 CBZ 打包联动 |
| `app/lib/library.js` | **适配调整** | 媒体库：适配 `weixin_channels`、`xiaohongshu`、`douyin` 规范化 `{site}/{author}/` 二级目录归拢，避免散落未分类 |
| `app/lib/settings.js` | **功能扩展** | 配置管理：支持本土平台配置项持久化（内嵌窗口状态、会话凭证清理等） |
| `app/main.js` | **生命周期集成** | 主进程总线：注册 `channels:*` 与 `xhs:*` IPC 通道，挂载内嵌窗口管理与队列调度桥接 |
| `app/preload.js` | **安全桥接暴露** | Preload 脚本：暴露 `openChannels`、`openXhs`、`clearNativeSession` 等安全 API 给渲染层 |
| `app/index.html` | **交互界面呈现** | 渲染层 UI：侧边栏/设置页新增视频号与小红书入口、任务卡片站点徽标与图文/视频形态标签呈现 |
| `app/tools/test-china-platforms-unit.js` | **测试用例** | 单元测试：覆盖 identify 分流、directprobe 解析、sanitizeName 文件名安全过滤与路径拼装 |
| `app/tools/test-queue-direct.js`（未落地） | **测试用例（计划）** | 队列测试：覆盖 direct 免探针入队、多图下载、断网看门狗与取消幂等性 |
| `app/tools/test-embed-browser.js`（未落地） | **测试用例（计划）** | 内嵌窗口测试：验证 Partition 隔离、网络监听过滤规则与 Headers 提取 |

---

### 3. 数据结构与接口设计 (Data Structures and Interfaces)

#### 3.1 类图 (Class Diagram)

```mermaid
classDiagram
    direction TB

    class Identify {
        +RegExp[] GALLERY_PATTERNS
        +RegExp[] DIRECT_PATTERNS
        +RegExp[] VIDEO_HINTS
        +RegExp[] ARTICLE_PATTERNS
        +RegExp[] FEED_PATTERNS
        +classify(url: string) ClassifyResult
        +probe(url: string, timeoutMs: number) Promise~ProbeResult~
        +identify(url: string) Promise~IdentifyResult~
        +isFeedUrl(url: string) boolean
    }

    class ClassifyResult {
        +string engine
        +string reason
    }

    class DirectProbeResult {
        +boolean ok
        +string site
        +string kind
        +string url
        +string[] urls
        +string title
        +string uploader
        +string vid
        +Record~string, string~ headers
        +string error
    }

    class DirectProbe {
        +RegExp MEDIA_URL_RE
        +RegExp IMG_RE
        +sanitizeName(s: string, fallback: string) string
        +probe(pageUrl: string, opts: ProbeOptions) Promise~DirectProbeResult~
        -_probeDouyin(win: BrowserWindow) Promise~DirectProbeResult~
        -_probeXiaohongshu(win: BrowserWindow) Promise~DirectProbeResult~
        -_extractXhsState(win: BrowserWindow) Promise~DirectProbeResult~
    }

    class EmbedBrowserManager {
        -BrowserWindow channelsWin
        -BrowserWindow xhsWin
        -Map~string, CapturedMedia~ lastCaptured
        +openChannelsWindow(userData: string) BrowserWindow
        +openXhsWindow(userData: string) BrowserWindow
        +closeWindow(site: string) void
        +getCaptured(site: string) CapturedMedia
        +clearSession(site: string) Promise~boolean~
        -_setupChannelsInterception(win: BrowserWindow) void
        -_setupXhsInterception(win: BrowserWindow) void
        -_injectToolbar(win: BrowserWindow, site: string) void
    }

    class CapturedMedia {
        +string site
        +string kind
        +string mediaUrl
        +string[] mediaUrls
        +string title
        +string uploader
        +string coverUrl
        +Record~string, string~ headers
        +number timestamp
    }

    class DownloadQueue {
        -Map~string, QueueItem~ items
        -string[] order
        -number active
        -number MAX_CONCURRENT
        -number RATE_LIMIT
        +add(url: string, meta: QueueMeta) QueueItem
        +cancel(id: string) boolean
        +retry(id: string) boolean
        +remove(id: string) boolean
        +tick() void
        +run(item: QueueItem) void
        +runDirect(item: QueueItem, done: Function, seq: number) void
        -_downloadDirectStream(url: string, destPath: string, headers: object, item: QueueItem, done: Function) void
        -_downloadDirectImages(urls: string[], destDir: string, headers: object, item: QueueItem, done: Function) void
        -_maybeCbz(item: QueueItem) Promise~void~
    }

    class QueueItem {
        +string id
        +string url
        +string engine
        +string status
        +number progress
        +string title
        +string uploader
        +string filePath
        +number fileCount
        +string error
        +number addedAt
        +DirectPayload _directPayload
        +boolean _wasActive
        +number _runSeq
    }

    class DirectPayload {
        +string site
        +string kind
        +string directUrl
        +string[] directUrls
        +string title
        +string uploader
        +Record~string, string~ headers
    }

    class MediaLibrary {
        +string OUTDIR
        +configure(opts: object) void
        +scan() Promise~LibraryScanResult~
        -walk(dir: string, base: string, out: Array, ctx: object) Promise~void~
        -readArticleEntry(dir: string, rel: string) Promise~object~
    }

    class MainController {
        +createWindow() BrowserWindow
        +registerIpcHandlers() void
        +setupChannelsIPC() void
        +setupXhsIPC() void
        +setupQueueIPC() void
    }

    Identify ..> ClassifyResult : returns
    Identify ..> DirectProbe : delegates direct
    DirectProbe ..> DirectProbeResult : returns
    EmbedBrowserManager ..> CapturedMedia : manages
    EmbedBrowserManager ..> DownloadQueue : enqueues via IPC
    DownloadQueue "1" *-- "many" QueueItem : contains
    QueueItem o-- DirectPayload : optional payload
    MainController --> EmbedBrowserManager : coordinates
    MainController --> DownloadQueue : coordinates
    MediaLibrary ..> QueueItem : indexes output
```

#### 3.2 接口契约定义

##### (1) 直连探测返回对象 (`DirectProbeResult`)
```typescript
interface DirectProbeResult {
  ok: boolean;
  site: 'douyin' | 'kuaishou' | 'xiaohongshu' | 'weixin_channels' | 'direct';
  kind: 'video' | 'images';
  url?: string;                 // 单视频媒体流地址 (MP4)
  urls?: string[];              // 图文图组多图地址列表 (无水印高清图片)
  title: string;                // 标题或描述文本
  uploader: string;             // 作者 / UP主 / 创作者昵称
  vid: string;                  // 视频或笔记唯一 ID (用于文件名与排重)
  coverUrl?: string;            // 封面图片地址
  headers: {
    'User-Agent': string;
    'Referer': string;
    [key: string]: string;
  };
  error?: string;               // 错误信息
}
```

##### (2) 内嵌拦截与预填充载荷 (`DirectPayload`)
```typescript
interface DirectPayload {
  site: 'weixin_channels' | 'xiaohongshu';
  kind: 'video' | 'images';
  directUrl?: string;           // 拦截到的已带有时效签名的媒体直链
  directUrls?: string[];        // 拦截或提取的高清图组
  title: string;
  uploader: string;
  coverUrl?: string;
  headers: Record<string, string>;
}
```

##### (3) IPC 通信通道规范
| IPC 通道名称 | 调用方 | 参数 | 返回值 | 语义说明 |
|---|---|---|---|---|
| `channels:open` | 渲染进程 | `{}` | `{ ok: boolean, reason?: string }` | 打开微信视频号持久化内嵌浏览器 |
| `channels:state` | 渲染进程 | `{}` | `{ isOpen: boolean, hasCaptured: boolean, currentTitle?: string }` | 查询当前视频号窗口与拦截状态 |
| `channels:clearSession` | 渲染进程 | `{}` | `{ ok: boolean }` | 清理视频号 `persist:channels` 会话 Cookie |
| `xhs:open` | 渲染进程 | `{ url?: string }` | `{ ok: boolean, reason?: string }` | 打开小红书持久化内嵌浏览器（可带初始页面） |
| `xhs:state` | 渲染进程 | `{}` | `{ isOpen: boolean, hasCaptured: boolean, currentTitle?: string }` | 查询当前小红书窗口与拦截状态 |
| `xhs:clearSession` | 渲染进程 | `{}` | `{ ok: boolean }` | 清理小红书 `persist:xhs` 会话 Cookie |
| `queue:addDirect` | 内嵌窗口/渲染进程 | `{ payload: DirectPayload }` | `QueueItem` | 快速直链入队（跳过二次嗅探，直接走 direct 引擎） |
| `backup:create` | 渲染进程（备份卡） | `{ include?, label?, keepN? }` | `{ ok, backupDir, createdAt, appVersion, label, include, totals, warnings }` 或 `{ ok:false, reason, warnings }` | 立即备份（整库快照，成功后按保留份数轮转）；失败走本地+远程通知；同一时刻仅允许一个备份/恢复任务 |
| `backup:list` | 渲染进程 | `{ destRoot? }` | `{ ok, destRoot, backups[], warnings }` | 列出备份根（或经授权的外部备份目录）下的备份包，createdAt 倒序；目录不存在返回空列表不建目录 |
| `backup:verify` | 渲染进程 | `{ backupDir }` | `{ ok, errors[], manifest }` | 校验备份包（文件哈希 + DB 完整性 + dbs/files 交叉一致）；仅限备份根内或经授权的外部包 |
| `backup:restore` | 渲染进程（恢复向导） | `{ backupDir, targetUserDataDir, targetOutDir?, overwrite? }` | `{ ok, restored, rollback, warnings }` 或 `{ ok:false, reason }` | 恢复到经目录选择器授权的新位置（禁止与运行中数据目录重叠，不覆盖当前运行数据）；失败通知 |
| `backup:pickDir` | 渲染进程 | `{ purpose: 'backupRoot'\|'restoreSource'\|'restoreTarget' }` | `{ ok, path }` 或 `{ ok:false, reason }` | 主进程目录选择器；restoreSource/restoreTarget 选中路径记入授权集（restoreTarget 拒收运行中数据目录） |
| `backup:setConfig` | 渲染进程 | `{ dir, keepN, includeMedia, includeAsr, includeThumbs }` | `{ ok, backupDir, backupRetentionCount, backupIncludeMedia, backupIncludeAsr, backupIncludeThumbs, effectiveDir }` | 保存备份设置（目录须绝对路径/可写/不与数据目录或下载目录重叠） |
| `backup:progress`（事件） | 主进程 → 渲染进程 | `{ op:'backup'\|'restore', phase, current, total, path }` | — | 备份/恢复进度（节流 ≥100ms，done 时 current=total；path 仅相对路径） |

---

### 4. 核心程序调用时序 (Program Call Flow)

#### 4.1 核心交互时序图 (Sequence Diagram)

```mermaid
sequenceDiagram
    autonumber
    actor User as 用户 (User)
    participant UI as 渲染进程 (index.html / UI)
    participant Main as 主进程 (main.js)
    participant EmbedMgr as 内嵌窗口管理器 (embed_browser.js)
    participant Identify as 链接识别模块 (identify.js)
    participant Probe as 直连探针 (directprobe.js)
    participant Queue as 下载队列 (queue.js)
    participant Disk as 本地文件系统 (outDir)

    %% 场景一：微信视频号内嵌窗口归档
    rect rgb(240, 248, 255)
    note over User, Disk: 【场景一】微信视频号（Channels）内嵌浏览与一键归档
    User->>UI: 点击侧边栏受控浏览入口
    UI->>Main: IPC 调用 channels:open
    Main->>EmbedMgr: openChannelsWindow(userData)
    EmbedMgr->>EmbedMgr: 创建 BrowserWindow (partition: 'persist:channels')
    EmbedMgr->>EmbedMgr: 注册 webRequest.onBeforeRequest 拦截媒体流
    EmbedMgr->>User: 展示视频号官方页面 (首次微信扫码登录，持久保存)
    User->>EmbedMgr: 浏览并播放目标视频
    EmbedMgr->>EmbedMgr: 捕获 finder.video.qq.com 带签名 CDN 视频直链
    EmbedMgr->>EmbedMgr: executeJavaScript 提取 DOM 视频标题、作者(@昵称)
    EmbedMgr->>EmbedMgr: 激活窗口浮条「📥 归档当前视频」
    User->>EmbedMgr: 点击「📥 归档当前视频」
    EmbedMgr->>Main: IPC 发送 queue:addDirect(payload)
    Main->>Queue: queue.add(payload.url, { engine: 'direct', _directPayload })
    Queue->>UI: 推送 queue:snapshot (状态: queued)
    Queue->>Queue: runDirect(item) -> 检测到 _directPayload，跳过二次嗅探
    Queue->>Disk: http/https 流式写入 {outDir}/weixin_channels/{作者}/{标题}.mp4
    Queue->>UI: 实时推送进度 (downloading -> done)
    Queue->>Disk: 写入完成，触发 mediaLibrary 索引与通知
    end

    %% 场景二：小红书单篇链接粘贴归档
    rect rgb(255, 245, 245)
    note over User, Disk: 【场景二】小红书（Xiaohongshu）单篇链接粘贴与探针提取
    User->>UI: 在任务框粘贴小红书链接 (xhslink.com/... 或 explore/...)
    UI->>Main: IPC 调用 link:identify(url)
    Main->>Identify: identify(url)
    Identify->>Identify: DIRECT_PATTERNS 命中 xhs 规则 -> classify 返回 { engine: 'direct' }
    Identify-->>Main: 返回 { engine: 'direct', ok: true }
    Main-->>UI: 识别成功，展示「直连/图文」标识
    User->>UI: 点击「加入队列」
    UI->>Main: IPC 调用 queue:add(url, { engine: 'direct' })
    Main->>Queue: queue.add(url, { engine: 'direct' })
    Queue->>UI: 推送 queue:snapshot (状态: queued)
    Queue->>Queue: runDirect(item) -> 无 _directPayload，调度 dp.probe(url)
    Queue->>Probe: probe(url, { site: 'xiaohongshu' })
    Probe->>Probe: 隐藏 BrowserWindow 访问页面 (跟随短链重定向)
    Probe->>Probe: executeJavaScript 读取 window.__INITIAL_STATE__
    alt 视频笔记
        Probe->>Probe: 提取无水印 MP4 直链、标题、作者
        Probe-->>Queue: 返回 { ok: true, kind: 'video', url, title, uploader, headers }
        Queue->>Disk: 流式下载写入 {outDir}/xiaohongshu/{作者}/{标题} [{id}].mp4
    else 图文笔记
        Probe->>Probe: 提取高清无水印图片组 URL 列表、标题、作者
        Probe-->>Queue: 返回 { ok: true, kind: 'images', urls: [...], title, uploader, headers }
        Queue->>Disk: 并发分块下载图组写入 {outDir}/xiaohongshu/{作者}/{标题} [{id}]/01.jpg...
        opt 开启自动 CBZ 打包
            Queue->>Disk: 调用系统 tar.exe 打包为 {标题}.cbz
        end
    end
    Queue->>UI: 推送 queue:snapshot (状态: done)
    end

    %% 场景三：抖音单篇统一直接归档
    rect rgb(245, 255, 245)
    note over User, Disk: 【场景三】抖音（Douyin）探测与统一目录归档
    User->>UI: 粘贴抖音短链或视频链接 (v.douyin.com / douyin.com/video/...)
    UI->>Main: IPC 触发 queue:add
    Main->>Queue: queue.add(url, { engine: 'direct' })
    Queue->>Probe: probe(url, { site: 'douyin' })
    Probe->>Probe: 移动端 UA + 隐藏窗口播放器网络截获
    Probe->>Probe: DOM 解析提取作者名与视频描述
    Probe-->>Queue: 返回 { ok: true, kind: 'video', url, title, uploader, headers }
    Queue->>Disk: 统一下载写入 {outDir}/douyin/{作者}/{标题} [{id}].mp4
    Queue->>UI: 推送 queue:snapshot (状态: done)
    end
```

#### 4.2 对象生命周期管理说明
1. **内嵌窗口单例生命周期 (`EmbedBrowserManager`)**：
   - 每个平台（视频号/小红书）只保留一个前台窗口单例。如果用户多次点击打开，执行 `win.focus()` 恢复聚焦点，绝不重复创建；
   - 窗口关闭时只销毁界面实体，不清理 session 数据（`persist:` 分区数据由 Chromium 管理在磁盘），确保下次秒开并维持登录态；
   - 窗口关闭时自动注销该窗口上的 `webRequest` 拦截监听器，防止后台网络泄漏与内存占用。
2. **下载队列与直连传输流生命周期 (`DownloadQueue.runDirect`)**：
   - 收到入队时创建标准 `QueueItem`，分配唯一任务编号（如 `txxx`）；
   - 如果携带 `_directPayload`，直接绕过 20-30 秒的隐藏窗口探针流程，耗时从数十秒降为 0 秒；
   - 传输过程：创建 HTTP 请求，挂载 `_directReq` 到任务对象；
   - 取消操作：调用 `it._directReq.destroy()` 并即时回收资源；
   - 完成操作：将产出文件或文件夹登记至 `it._files` 并调用 `source.record`，触发媒体库热更新。

---

### 5. 待明确事项与边界假设 (Anything UNCLEAR)

1. **微信视频号防刷与流分段兜底**：
   - *假设*：当前大部分视频号普通视频均为完整的 MP4 直链分发（带 `token=` 参数），部分超长直播回放或特殊流可能采用 HLS（`.m3u8`）。
   - *应对*：在拦截层优先选择包含 `.mp4` 且码率最高的流；若只探测到分段流（`.m3u8`），给出友好提示“当前视频为切片流，已引导在窗口内观看”，保障主干单视频稳健闭环。
2. **小红书滑块验证码触发态**：
   - *假设*：使用链接直接探测（隐藏窗口）遇到高频请求时，小红书极低概率弹图形验证码。
   - *应对*：单篇探针超时设为 25 秒；若超时未取到内容，提示用户“页面需要安全验证，请在小红书内嵌浏览窗口中浏览并点击一键归档”。
3. **图文笔记与 CBZ 打包联动**：
   - *假设*：小红书图文笔记包含 1~18 张图片不等，直接平铺在根目录会导致用户文件混乱。
   - *应对*：图文笔记统一落入独立的子目录 `{outDir}/xiaohongshu/{作者}/{标题} [{id}]/`，并且如果用户开启了设置中的 `autoCbz`，自动触发已有的 `_maybeCbz` 打包出对应 `.cbz` 文件，与单图/漫画流程天然对齐。

---

## Part B: 任务拆分与项目规划 (Task Decomposition)

### 6. 所需第三方依赖包 (Required Packages)

本特性完全基于 Electron 33 原生底层能力（`BrowserWindow`、`session.webRequest`、`net`/`http`）与系统自带工具，**无需引入任何新的外部 npm 重型运行时依赖**。

- `electron@^33.0.0`：内置窗口管理、网络层拦截与 Session 分区隔离（已有依赖）
- `@mozilla/readability@^0.6.0`：文章引擎抽取（已有依赖）
- Windows 内置 `tar.exe`：CBZ 归档自动打包（0 外部依赖，已有基建）

---

### 7. 工程师有序任务拆分列表 (Task List)

> 遵循架构拆分硬性要求：任务总数严格控制在 **5 个任务** 以内，每个任务涵盖 **至少 3 个相关文件**，第一项为项目基础设施，且任务粒度饱满。

#### 任务 T01：项目基础设施与统一契约（架构适配 + 依赖/配置 + 接口协议定义）
- **任务编号**：`T01`
- **任务名称**：基础设施与契约定义
- **涵盖源码文件**（3 个）：
  1. `app/package.json`（核验 scripts、版本号与依赖边界，声明本土平台扩展项）
  2. `app/preload.js`（定义并暴露本土三大平台相关 IPC 接口契约：`openChannels`、`openXhs`、`clearNativeSession` 等）
  3. `app/lib/identify.js`（链接统一识别：放行小红书多形态链接、更新视频号友好引导与抖音分流模式）
- **前置依赖**：无
- **优先级**：P0
- **工作目标**：打通渲染进程到主进程的新平台契约协议，保证链接识别器在输入端正确分流。

#### 任务 T02：直连引擎与页面嗅探核心层（directprobe 改造 + queue 引擎通用化）
- **任务编号**：`T02`
- **任务名称**：直连引擎与探测解析层统一改造
- **涵盖源码文件**（3 个）：
  1. `app/lib/directprobe.js`（重构探针：支持抖音、小红书单篇图文与视频探测，统一输出规范化 `DirectProbeResult`）
  2. `app/lib/queue.js`（改造 `runDirect`：支持免嗅探直接入队快速落盘、支持小红书图组批量流式下载、规范归档路径）
  3. `app/lib/library.js`（适配媒体库：对齐 `{站点}/{作者}/{文件}` 扫描层级，聚合 `weixin_channels`、`xiaohongshu`、`douyin`）
- **前置依赖**：`T01`
- **优先级**：P0
- **工作目标**：建立完备的直连引擎下载流水线，抹平单视频与图文图组落地差异，统一媒体库归纳结构。

#### 任务 T03：独立持久化内嵌窗口管理模块（微信视频号 + 小红书浏览与媒体流截获）
- **任务编号**：`T03`
- **任务名称**：内嵌浏览器管理器与媒体流拦截器实现
- **涵盖源码文件**（3 个）：
  1. `app/lib/embed_browser.js`（新模块：实现 `persist:channels` 与 `persist:xhs` 窗口单例、`webRequest` 媒体流实时拦截、DOM 信息抽取与浮条交互）
  2. `app/main.js`（主进程桥接：注册 `channels:*` 与 `xhs:*` IPC 处理器，绑定生命周期守护与免探针入队转接）
  3. `app/lib/settings.js`（配置持久化：支持本土平台内嵌窗口偏好与状态标记）
- **前置依赖**：`T01`, `T02`
- **优先级**：P0
- **工作目标**：实现视频号扫码持久化免登、视频流截获与一键归档完整链路；打通小红书内嵌浏览捕获。

#### 任务 T04：交互界面与操作入口集成（导航栏入口 + 浮条控制 + 任务卡片呈现）
- **任务编号**：`T04`
- **任务名称**：UI 交互入口、卡片状态与设置面板集成
- **涵盖源码文件**（3 个）：
  1. `app/index.html`（侧边栏新增视频号与小红书浏览入口，设置页新增登录态管理，任务队列卡片支持对应平台徽章与图文标识）
  2. `app/main.js`（托盘右键菜单增加快捷浏览入口，处理主窗口与内嵌窗口焦点联动与通知中转）
  3. `app/preload.js`（完善双向事件监听通道：`onChannelsEvent`、`onXhsEvent` 等实时状态同步）
- **前置依赖**：`T02`, `T03`
- **优先级**：P1
- **工作目标**：完成前端界面全部视觉入口、交互按钮与卡片样式的无缝融合，提供直观的归档体验。

#### 任务 T05：三平台统一链路集成与自动化回归验证（抖音/小红书/视频号全场景用例）
- **任务编号**：`T05`
- **任务名称**：全链路集成测试与稳定性回归
- **涵盖源码文件**（3 个）：
  1. `app/tools/test-china-platforms-unit.js`（编写单元测试：链接识别路由、DirectProbe 规则匹配、文件名清洗）
  2. `app/tools/test-queue-direct.js`（编写队列测试：直连预载荷直接入队、多图批量下载、看门狗重试与取消幂等性）
  3. `app/tools/test-embed-browser.js`（编写集成测试：会话隔离持久化、网络请求拦截过滤准确率）
- **前置依赖**：`T01`, `T02`, `T03`, `T04`
- **优先级**：P1
- **工作目标**：通过自动化脚本覆盖三大平台的典型用例，验证无内存泄漏、无 Cookie 串扰、无目录归档异常。

---

### 8. 团队共享认知 (Shared Knowledge)

1. **归档目录命名规范**：
   - 微信视频号：`{outDir}/weixin_channels/{作者}/{标题}.mp4`（若作者为空则退化为 `未分类作者`，标题为空用视频时间戳）
   - 小红书视频：`{outDir}/xiaohongshu/{作者}/{标题} [{id}].mp4`
   - 小红书图组：`{outDir}/xiaohongshu/{作者}/{标题} [{id}]/{序号}.jpg`
   - 抖音/快手视频：`{outDir}/douyin/{作者}/{标题} [{id}].mp4`（从旧版单层目录纠正为双层规范目录）
2. **请求头注入铁律**：
   - 微信视频号媒体流必须携带：`Referer: https://channels.weixin.qq.com`，移动/桌面 UA 必须与拦截时所在环境一致；
   - 小红书图片与媒体流必须携带：`Referer: https://www.xiaohongshu.com`；
   - 抖音直链必须携带：移动端 Safari/Chrome UA，防止 CDN 返回 403 Forbidden。
3. **安全与宣传红线（强制执行）**：
   - **“只做不说”**：严禁在 `README.md`、宣传视频、官网推广、Release Notes 中宣传“突破微信风控”、“绕过小红书限制”；
   - 对外产品文案统一表述为“本地受控浏览器与个人媒体备份”；
   - 严禁破解私有通信协议，严禁 Hook 外部微信客户端进程。

---

### 9. 任务依赖图 (Task Dependency Graph)

```mermaid
graph TD
    T01[T01: 基础设施与契约定义<br/>package.json / preload.js / identify.js] --> T02[T02: 直连引擎与探测解析层<br/>directprobe.js / queue.js / library.js]
    T01 --> T03[T03: 内嵌浏览器管理器<br/>embed_browser.js / main.js / settings.js]
    T02 --> T03
    T02 --> T04[T04: UI 交互与卡片呈现<br/>index.html / main.js / preload.js]
    T03 --> T04
    T01 --> T05[T05: 全链路测试与回归验证<br/>3个自动化测试用例]
    T02 --> T05
    T03 --> T05
    T04 --> T05

    classDef p0 fill:#fee2e2,stroke:#dc2626,stroke-width:2px;
    classDef p1 fill:#eff6ff,stroke:#2563eb,stroke-width:2px;
    class T01,T02,T03 p0;
    class T04,T05 p1;
```
