# ARCHITECTURE.md — 砚台移动版 (`inkstone-studio`) 工程架构设计说明书

> **项目全称**：Inkstone Studio Mobile — 纯端侧离线青花/墨玉双境 Markdown 移动写作工作台  
> **设计灵感**：独立重写自开源桌面项目 [Inkstone](https://github.com/gkutrde/inkstone)（MIT License），面向 Android 移动端重新设计交互骨架与端侧存储架构  
> **目标形态**：Capacitor 打包 Android APK（纯端侧离线运行，零后端依赖；本机免装 Android Studio / JDK / Android SDK，通过 GitHub Actions 云端自动出包与签名）  
> **文档用途**：作为前端/移动端开发、多 Agent 任务派发、代码审核（Code Review）与 APK 发版的唯一架构基线。

---

## 1. 总体技术栈与工程边界

| 层次 | 技术选型 | 兼容基线与设计理由 |
| :--- | :--- | :--- |
| **前端应用层 (`src/`)** | **React 19 + TypeScript 5 + Vite 6 + Tailwind CSS 3 + Lucide** | 延续团队最成熟技术栈；所有脚本、字体与富内容依赖全部随包离线打包，正式 APK 严禁残留开发服务器地址 |
| **状态管理 (`src/store/`)** | **Zustand 5**（按业务域拆分为 4 个独立 Store） | 仅记录界面状态、选中态、元信息与保存状态；**正文内容绝不进全局 Store**，避免打字触发 React 全树重渲染 |
| **编辑内核 (`src/editor/`)** | **CodeMirror 6 + `@codemirror/lang-markdown` (Lezer)** | **Obsidian Mobile 风格 Live Preview**；增量语法树 + 视口级局部装饰；中文输入法（IME）组合期间不重写组合区 |
| **核心领域层 (`src/core/`)** | **`SaveCoordinator` + 文稿/标签/检索/导出服务** | 统一收口所有正文写入（输入、批量替换、YAML 标签修改、历史回滚），保证版本串行与崩溃恢复一致性 |
| **纯阅读与富内容** | **统一 Markdown 解析内核 + `DOMPurify` + `KaTeX` + `Mermaid`（随包离线懒加载）** | 编辑、阅读与导出共用同一套 Markdown 语法子集与解析约定；公式与图表拆包按需加载，不拖慢首屏 |
| **端侧持久层 (`src/platform/`)** | **`StorageAdapter`（`@capacitor/filesystem` + `Dexie.js` IndexedDB）** | **混合双层纯离线存储**：Android 真机以真实 `.md` + `assets/` 文件为准，IndexedDB 存元数据、草稿、快照、待提交日志与可重建索引；Web 调试态另以 IndexedDB 保存完整正文与图片 Blob |
| **原生容器与桥接** | **Capacitor 7 (`@capacitor/android`) + 6 个官方插件** | 固定包名 `com.inkstone.mobile`；接入 `filesystem` / `share` / `status-bar` / `keyboard` / `haptics` / `app` |
| **哈希与安全降级** | **Web Crypto SHA-256 + 纯 JS 本地哈希降级（`@noble/hashes/sha256`）** | 局域网 HTTP 调试时 `crypto.subtle` 不可用，自动降级为纯 JS SHA-256，绝不阻断保存与快照逻辑 |
| **纯端侧导出管线** | **`docx` + `html-to-image` + `jszip` + `NativeBridge.shareFile()`** | 零后端完成 `.md`、全内联离线 `.html`（禁脚本禁外链 CSP）、`.docx`、青花/墨玉长图 `.png`（超限自动分图）及整库 `.zip` 安全备份恢复 |
| **构建与质量门禁** | **Node 22 + Vitest + Playwright (390×844) + ESLint + `tsc` + GitHub Actions (JDK 21)** | 本机仅需 Node.js / npm / Git / 浏览器；GitHub Actions 使用 **Temurin JDK 21 + Android SDK (compileSdk 35 / targetSdk 35 / minSdk 24, Android 7.0+)** 自动构建并签名 APK |

---

## 2. 系统总体与数据流架构

### 2.1 纯端侧离线架构拓扑

CodeMirror 6 持有正在编辑的正文，Zustand 只记录界面状态和元数据，所有写入统一经由 `SaveCoordinator` 串行提交。Web 与 Android 共用一套保存与业务规则，只有读写与分享方式随平台变化。

```mermaid
flowchart TB
    screens["React 双主屏<br/>文稿库 · 写作与阅读 · Bottom Sheet"]
    editor["CodeMirror 6<br/>编辑正文 · 视口级 Live Preview"]
    state["Zustand<br/>主题 · 选稿 · 元数据 · 保存状态"]
    saver["SaveCoordinator<br/>按篇串行 · 草稿恢复仓 · 快照与回滚"]
    vault["核心领域服务 (core/)<br/>标签同步 · 分批检索 · 离线导出"]
    adapter["StorageAdapter<br/>统一端侧存储接口"]
    bridge["NativeBridge<br/>系统分享/状态栏/键盘/返回键/下载"]
    files["Android 文件系统<br/>真实 .md 正文 · assets/ 图片"]
    dexie["Dexie / IndexedDB<br/>元数据 · 草稿 · 快照 · pending_writes<br/>Web 另存正文与图片 Blob"]

    screens -->|打开文稿| editor
    screens -->|界面状态| state
    screens -->|文库与导出操作| vault
    editor -->|正文与 revision| saver
    vault -->|标签修改与回滚| saver
    saver -->|按篇串行提交| adapter
    vault -->|检索与读稿| adapter
    vault -->|分发导出文件| bridge
    adapter -->|仅 Android| files
    adapter -->|两端共用| dexie
```

**模块边界铁律：**
- `features/` 只负责页面展示与交互，绝不直接调用 `@capacitor/*` 或绕过 `SaveCoordinator` 写文件；
- `editor/` 负责编辑事务、视口 Live Preview、中文 IME 保护与快捷键命令；
- `core/` 负责保存协调、崩溃恢复、标签双向同步、分批搜索与离线导出；
- `platform/` 封装 Dexie、Capacitor Filesystem 及原生插件桥接。
- **所有正文修改走同一条保存路径**：键盘输入、文内批量替换、修改 YAML 标签、历史版本回滚，必须统一交由 `SaveCoordinator` 提交，避免绕过 `revision` 校验直接写盘。
- **导出先锁定版本快照**：点击分享/导出当前文稿时，立即捕获那一刻的正文内容与资源引用快照，不直接读取可能滞后的磁盘旧稿；导出过程中用户继续输入，不影响本次导出结果。

### 2.2 防乱序保存、恢复仓与异常中断恢复流程

Filesystem 与 IndexedDB 无法共享原子事务。`SaveCoordinator` 对**同一文稿维持严格串行队列**，用单调递增的 `revision` 判定新旧，用 SHA-256 判定内容是否变化：

```mermaid
flowchart TD
    IN["1. 正文变更 (输入 / 替换 / 标签 / 回滚)<br/>生成递增 revision"] --> REC{"草稿恢复仓触发?<br/>停顿 800ms 或 连续输入满 3s<br/>(非 IME 组合中)"}
    REC -- 是 --> WREC["2. 写入 recovery_drafts<br/>记录 content + baseHash + revision"]
    IN --> SAVE{"正式保存触发?<br/>停顿 2.5s / 连续输入满 15s /<br/>切稿 / 返回 / 切阅读 / 切后台"}
    SAVE -- 是 --> LOCK["3. SaveCoordinator 固定本次<br/>targetContent + targetRevision + targetHash"]
    LOCK --> DIFF{"targetHash ==<br/>当前已提交磁盘 Hash?"}
    DIFF -- 相同 --> CLN0["跳过写盘; 仅当 recovery.revision <= targetRevision<br/>时清理草稿"]
    DIFF -- 不同 --> PEND["4. 写入 Dexie pending_writes<br/>(记录 noteId, targetRevision, targetHash, tempPath)"]
    PEND --> TMP["5. 写临时文件并读回校验 Hash<br/>(Web 态写入 note_contents 临时记录)"]
    TMP --> SWAP["6. 安全替换目标 .md 原文"]
    SWAP --> IDX["7. Dexie 事务更新 notes / note_tags / note_assets<br/>并按节流规则写入轮转 snapshots"]
    IDX --> CLN["8. 清理本次 pending_writes;<br/>仅当 recovery_drafts.revision <= targetRevision<br/>才清除对应草稿"]
    CLN --> UI["9. 若最新编辑 revision > targetRevision:<br/>界面保持“有待保存修改”，自动续跑下一版"]
```

**保存触发与快照节流矩阵：**

| 机制 | 触发策略 | 关键约束 |
| :--- | :--- | :--- |
| **草稿恢复仓** | 停顿 **800ms**；连续输入最长 **3s** 写一次 | 记录 `baseHash` 与 `revision`；IME 组合期间不写，结束后补写 |
| **正式保存** | 停顿 **2.5s**；连续输入最长 **15s** 提交一次 | 同一篇串行提交；失败保留可恢复版本并提示用户重试 |
| **主动边界保存** | 切稿、返回文稿库、切阅读态 | 主动等待提交；App 切后台时尽力保存，不依赖系统退出回调 |
| **历史快照** | 内容变化且距上次自动快照 **≥ 2 分钟** | 每篇保留最近 **10 份**自动快照；回滚前强制生成 `pre-restore` 快照 |

**启动崩溃恢复与冲突决策规则：**
1. 启动时优先扫描 `pending_writes` 与残留 `.tmp` 文件：
   - 若目标 `.md` 文件哈希已等于 `pending_writes.targetHash` 但索引未更新 → **优先修复 IndexedDB 索引**，清理残留临时文件与 `pending_writes`；
   - 若目标 `.md` 文件未更新 → 清理无效临时文件，保留待恢复草稿。
2. 随后检查 `recovery_drafts`（携带 `baseHash` 与 `revision`）：
   - 草稿内容哈希与磁盘一致 → 去重清除草稿；
   - `draft.baseHash === diskHash` 且内容不同 → 确认为基于当前磁盘版本的未落盘新稿，自动恢复并标记待保存；
   - `draft.baseHash !== diskHash`（无法确认与磁盘版本因果关系） → **绝不静默覆盖**，保留磁盘版与草稿副本交由用户选择或另存副本。

> **核心验收场景（保存中继续输入）**：第 12 版正在写盘，用户继续输入产生第 13 版，且第 13 版已写入 `recovery_drafts`。第 12 版写盘完成后，只能标记第 12 版已提交、不得删除第 13 版草稿，界面仍显示“有待保存修改”并排队提交第 13 版。若此时强杀进程，重启必须找回第 13 版；若无法确认第 13 版与磁盘版本关系，保留两份供用户选择。

---

## 3. 端侧数据模型与存储 Schema 设计

### 3.1 实体关系图 (ER Diagram)

```mermaid
erDiagram
    NOTEBOOKS ||--o{ NOTES : "contains (1:N, 单层)"
    NOTES ||--o{ NOTE_TAGS : "tagged_with"
    NOTES ||--o| NOTE_CONTENTS : "web_body_cache"
    NOTES ||--o| RECOVERY_DRAFTS : "has_unsaved_draft"
    NOTES ||--o| PENDING_WRITES : "in_flight_commit"
    NOTES ||--o{ SNAPSHOTS : "has_rotating_versions"
    NOTES ||--o{ NOTE_ASSETS : "references"
    ASSETS ||--o{ NOTE_ASSETS : "referenced_by (N:M)"
    ASSETS ||--o| ASSET_BLOBS : "web_binary_blob"

    NOTEBOOKS {
        string id PK "UUID 或固定 inbox"
        string name "笔记本名称"
        string slug UK "磁盘目录安全名"
        string color "可选色标"
        int sortOrder "排序权重"
        number createdAt "毫秒时间戳"
        number updatedAt "毫秒时间戳"
    }

    NOTES {
        string id PK "UUID"
        string notebookId FK "所属笔记本 (默认 inbox)"
        string title "提取自首行 H1 或文件名"
        string excerpt "纯文本摘要 (前 160 字)"
        string filePath UK "相对路径: notebooks/<slug>/<id>.md"
        string contentHash "当前已提交磁盘 SHA-256"
        int committedRevision "已提交最新 revision"
        string plainText "去语法纯文本 (可重建搜索索引)"
        int wordCount "中文字 + 英文词统计"
        int readingMinutes "预计阅读分钟数"
        boolean isPinned "置顶标记"
        boolean isTrashed "软删除标记 (废纸篓)"
        number createdAt "毫秒时间戳"
        number updatedAt "毫秒时间戳"
    }

    NOTE_CONTENTS {
        string noteId PK "文稿 ID (仅 Web 调试态使用)"
        string content "完整 Markdown 正文"
        string contentHash "SHA-256"
        number updatedAt "更新时间"
    }

    NOTE_TAGS {
        string id PK "noteId::tag"
        string noteId FK "文稿 ID"
        string tag "归一化标签名"
        string source "yaml | inline | both"
    }

    RECOVERY_DRAFTS {
        string noteId PK "文稿 ID"
        string content "未落盘最新正文"
        string contentHash "草稿 SHA-256"
        string baseHash "编辑起始磁盘 SHA-256"
        int revision "草稿版本号"
        number updatedAt "最后写入时间"
    }

    PENDING_WRITES {
        string noteId PK "文稿 ID (按篇串行最多 1 条)"
        int targetRevision "本次待提交版本号"
        string targetHash "目标正文 SHA-256"
        string baseHash "提交前磁盘 SHA-256"
        string tempPath "临时文件路径"
        string stage "prepared | temp_written | file_swapped"
        number startedAt "开始时间戳"
    }

    SNAPSHOTS {
        string id PK "UUID"
        string noteId FK "文稿 ID"
        string content "历史版本正文"
        string contentHash "SHA-256"
        string assetRefsJson "快照引用的图片 ID 列表"
        string reason "auto | manual | pre-restore"
        number createdAt "快照时间"
    }

    ASSETS {
        string id PK "UUID"
        string fileName UK "如 img-20261224-a1b2.webp"
        string relativePath UK "assets/<fileName>"
        string contentHash "文件 SHA-256 (支持去重复用)"
        string mimeType "image/png | image/jpeg | image/webp"
        int sizeBytes "字节数"
        number createdAt "创建时间"
    }

    NOTE_ASSETS {
        string id PK "noteId::assetId"
        string noteId FK "文稿 ID"
        string assetId FK "图片资产 ID"
        number updatedAt "最近引用时间"
    }

    ASSET_BLOBS {
        string assetId PK "图片资产 ID (仅 Web 调试态使用)"
        blob data "图片二进制 Blob"
        string mimeType "MIME 类型"
    }

    SETTINGS {
        string key PK "theme | fontSize | lineHeight | toolbarOrder ..."
        string valueJson "JSON 序列化值"
        number updatedAt "更新时间"
    }

    DIAGNOSTIC_LOGS {
        int id PK "自增主键 (上限 300 条循环覆盖)"
        string level "info | warn | error"
        string source "editor | saver | storage | native | export | window"
        string message "脱敏摘要日志 (严禁含正文/剪贴板)"
        string stack "可选堆栈"
        number createdAt "时间戳"
    }
```

### 3.2 数据来源分层、迁移安全与业务不变量

1. **数据源权威归属（Source of Truth）**：
   - **Android 端**：`Directory.Data/inkstone-vault/` 下的真实 `.md` 和 `assets/` 文件为正文与图片权威源；Dexie 保存笔记本映射、置顶、标签索引、恢复仓、快照、`pending_writes` 与可重建搜索索引。
   - **Web 调试端**：Dexie 的 `note_contents` 与 `asset_blobs` 作为正文与图片权威源，行为与 Android 端保持 100% 契约一致。
   - **不可推导元数据备份**：笔记本映射、颜色排序、置顶态、废纸篓标记、创建时间等无法从纯 `.md` 正文推导的信息，完整写入整库 ZIP 备份的 `manifest.json`。
2. **数据库迁移安全不变量（严禁清库）**：
   - Dexie Schema 版本升级必须在 `db.version(n).upgrade(tx => ...)` 中编写显式向前迁移函数，并在启动前保留旧版本结构兼容检查。
   - **禁止通过 `Dexie.delete()` 清库来绕过迁移失败**；若迁移异常，App 进入只读安全模式，提示用户先导出原始文件/ZIP 备份并查看脱敏诊断日志，确保用户数据零丢失。
3. **共享图片引用计数与安全清理**：
   - 图片通过 `note_assets` 支持多篇文稿共用（同一张图可按 `contentHash` 复用）。
   - 永久删除文稿或清理孤立图片前，必须同时检查 `note_assets`（其他未彻底删除文稿）与 `snapshots.assetRefsJson`（历史快照引用）；仅当引用计数为 0 时才真正删除物理图片文件。
   - 移动文稿跨笔记本或打包导出时，统一校验并重写图片相对路径，确保图片不裂图。
4. **卸载与数据丢失风险明示**：
   - 应用内私有目录（`Directory.Data`）在卸载 App 或系统「清除应用数据」时会被 Android 一并删除。设置页与备份引导中必须明确提示该风险，并提供**一键将 `.zip` 整库备份保存到应用外部目录或系统分享**的能力。

---

## 4. 核心技术模块与工程细则

### 4.1 工程目录规划 (`d:\new\inkstone-studio/`)

```text
inkstone-studio/
├── .github/
│   └── workflows/
│       └── android-apk.yml          # GitHub Actions (Node 22 + Temurin JDK 21) 自动构建/签名 APK
├── android/                         # Capacitor 7 生成的 Android Gradle 工程 (包名 com.inkstone.mobile)
├── public/
│   └── brand-mark.svg               # 青花瓷盘品牌主标
├── src/
│   ├── main.tsx                     # 应用入口、脱敏异常捕获、启动恢复检查
│   ├── App.tsx                      # 根壳：双境主题注入、双主屏切换、全局返回键注册
│   ├── core/                        # 核心领域层 (两端共用业务规则)
│   │   ├── saveCoordinator.ts       # 按篇串行保存、revision/Hash 校验、恢复仓与崩溃修复
│   │   ├── vaultService.ts          # 笔记本、文稿、置顶、废纸篓、共享图片引用清理
│   │   ├── frontmatter.ts           # YAML Frontmatter 注释保留解析 + 标签 (yaml/inline/both) 同步
│   │   ├── markdownEngine.ts        # 统一编辑/阅读/导出的 Markdown 语法配置与 AST 工具
│   │   ├── searchService.ts         # 分批异步离线检索、取消过期查询、中文安全高亮
│   │   ├── metrics.ts               # 中英混排字数、阅读时长、标题大纲提取
│   │   ├── hash.ts                  # Web Crypto SHA-256 + @noble/hashes 本地降级
│   │   ├── sampleVault.ts           # 首次启动预置示例笔记本与双境引导文稿
│   │   └── exporters/
│   │       ├── exportSnapshot.ts    # 导出前锁定正文与图片引用快照
│   │       ├── exportHtml.ts        # 全内联自包含 HTML (图/字体/公式/静态 SVG + 严苛 CSP)
│   │       ├── exportDocx.ts        # 前端 docx 库原生生成 .docx Blob
│   │       ├── exportImage.ts       # 青花/墨玉长图渲染 + 超尺寸/内存预算自动分图
│   │       └── exportZip.ts         # ZIP 安全校验 (Zip-Slip/大小上限/完整性) + 分阶段导入导出
│   ├── editor/                      # CodeMirror 6 编辑与阅读域
│   │   ├── LivePreviewEditor.tsx    # CM6 封装 (非受控输入，IME 保护，受控外部 flush)
│   │   ├── livePreviewPlugin.ts     # 视口级 ViewPlugin (仅扫 visibleRanges，光标行展开源码)
│   │   ├── widgets/                 # 复选框、水平线、行内 KaTeX、图片缩略卡
│   │   ├── markdownCommands.ts      # 快捷条命令集 (包裹语法、标题、缩进、插图、表格)
│   │   ├── KeyboardToolbar.tsx      # 软键盘吸顶快捷栏 (统一测量，严禁重复叠加键盘高度)
│   │   ├── ReadingView.tsx          # 一键纯阅读态 (DOMPurify + 懒加载 KaTeX/Mermaid)
│   │   └── cmTheme.ts               # 消费青花/墨玉 CSS Variables 的 CM6 主题
│   ├── store/                       # Zustand 分域状态管理 (不存正文)
│   │   ├── vaultStore.ts            # 笔记本、文稿列表、标签筛选、搜索状态
│   │   ├── editorStore.ts           # 当前文稿元信息、模式、脏/保存中状态、大纲、统计
│   │   ├── historyStore.ts          # 轮转快照列表与回滚状态
│   │   └── uiStore.ts               # 青花/墨玉主题、字体字号、Bottom Sheet、安全区与键盘布局态
│   ├── features/                    # 移动端双主屏与抽屉组件
│   │   ├── library/                 # 文稿库主屏 (笔记本胶囊条、标签条、卡片流、搜索、FAB)
│   │   ├── workspace/               # 写作/阅读容器页 (顶栏、冲突解决弹窗、手势返回)
│   │   ├── sheets/                  # Bottom Sheet (大纲/统计、查找替换、历史快照、导出分享)
│   │   └── settings/                # 偏好设置、存储占用、外部备份提醒、脱敏诊断日志面板
│   ├── platform/                    # 平台抽象层 (严格隔离 Dexie 与 Capacitor)
│   │   ├── types.ts                 # StorageAdapter / NativeBridge 契约
│   │   ├── db.ts                    # Dexie 12 表 Schema 与向前迁移脚本
│   │   ├── storageWeb.ts            # Web 纯 IndexedDB 实现
│   │   ├── storageCapacitor.ts      # Android Filesystem + IndexedDB 混合实现
│   │   ├── native.ts                # StatusBar / Keyboard / Share / Haptics / BackButton 桥接
│   │   └── diagnostics.ts           # 脱敏诊断日志收集与复制 (过滤正文与剪贴板)
│   └── theme/
│       ├── tokens.css               # 青花 (cobalt) / 墨玉 (jade) Design Tokens
│       └── typography.css           # 中文书卷排版、代码块、表格、Edge-to-Edge 安全区样式
├── tests/
│   ├── unit/                        # Vitest 单元测试 (保存竞态、恢复、快照、共享图片、ZIP/导出)
│   └── e2e/                         # Playwright 移动端视口 (390×844) 回归测试
├── capacitor.config.ts
├── tailwind.config.ts
├── vite.config.ts
├── tsconfig.json
├── package.json
└── ARCHITECTURE.md
```

### 4.2 CodeMirror 6 Live Preview 与移动端编辑细则

1. **视口局部扫描**：`ViewPlugin` 仅遍历 `view.visibleRanges`，经 `syntaxTree(view.state).iterate({ from, to })` 生成装饰，严禁扫描全文。
2. **光标感知展开**：主选区或光标所在行自动展开原始 Markdown 语法；移开后恢复排版预览。
3. **中文 IME 组合态保护**：
   - `view.composing === true` 时，**严禁重写或替换组合区内的任何文本/装饰**，暂停草稿落盘与重型装饰计算；
   - `compositionend` 触发后，立即补做视口装饰刷新，并补触发在组合期间被推迟的草稿写入或保存任务。
4. **块级重内容降级**：编辑态仅行内渲染复选框、分割线、紧凑图片卡与行内公式；Mermaid 图表与大型公式块在编辑态保持稳定源码块，切入纯阅读态时全量懒加载渲染，避免软键盘弹出时视口抖动。

### 4.3 文稿、标签与离线检索细则

1. **统一 Markdown 语法**：编辑 Live Preview、阅读态、HTML/DOCX 导出共享 `core/markdownEngine.ts` 定义的语法规则（GFM 表格、任务列表、删除线、围栏代码、数学公式、Mermaid 围栏）。
2. **标签来源区分与无损 YAML 编辑**：
   - `note_tags.source` 显式区分 `yaml`（来自 Frontmatter）、`inline`（来自正文 `#标签`）与 `both`；
   - 删除 `yaml` 标签时，精准编辑 Frontmatter 的 `tags` 字段，**保留其他自定义 YAML 字段及注释**；
   - 删除 `inline` 或 `both` 标签时，先在界面提示来源并定位到正文中的行内标签位置，经用户确认后再决定是否移除正文中的 `#标签`，防止误改正文语句。
3. **分批离线检索与取消过期查询**：
   - `searchService.ts` 支持中文子串、标题、正文、标签与笔记本组合筛选，高亮片段经过 HTML 转义防 XSS；
   - 长文库按批次（如每批 40 篇 + `requestIdleCallback` / 微任务让出主线程）异步检索，携带单调 `queryId` / `AbortSignal`，新输入立即取消过期查询，绝不阻塞键盘打字。

### 4.4 全套离线导出与安全备份管线

导出当前文稿前，先经 `exportSnapshot.ts` 锁定点击瞬间的内存正文与引用的图片资产列表：

| 格式 | 核心实现与安全约束 |
| :--- | :--- |
| **Markdown (`.md`)** | 完整保留 YAML Frontmatter 与正文，直接分发分享/下载 |
| **单文件 HTML (`.html`)** | **全离线自包含**：内联本地图片（Base64 Data URI）、内联随包字体/公式样式、Mermaid 渲染为静态 SVG 并经 `DOMPurify` 清洗；注入严苛 CSP（`default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:`），同时禁止脚本与任何外部网络请求 |
| **Word (`.docx`)** | 前端 `docx` 库生成标准 `.docx` Blob 并内嵌本地图片；需在真实 Word / WPS 移动端验证打开与排版效果 |
| **青花/墨玉长图 (`.png`)** | `html-to-image` 离屏渲染 750px 宽书卷稿纸（含双境底色、标题、正文与作者小印）；**当内容高度或像素面积超过移动端 WebView Canvas 安全预算（如单张高度 > 8000px）时，按段落边界自动分图导出多张 PNG**，防止 OOM 闪退 |
| **整库备份与恢复 (`.zip`)** | 打包所有笔记本 `.md`、`assets/` 与 `manifest.json`（含 schemaVersion、笔记本映射、置顶、废纸篓与文件校验和）；**导入前必须先校验版本号、防 Zip-Slip 路径穿越、解压总大小上限（防 Zip Bomb）及文件完整性**，校验通过后再分阶段写入；重名或冲突文稿自动保留副本，导入任何阶段失败均回滚且绝不破坏原有文库 |

### 4.5 Capacitor 原生桥接、安全区与脱敏诊断日志

- **统一键盘高度与安全区测量（禁止重复叠加）**：
  - Android Edge-to-Edge 模式下，统一由 `uiStore` 维护唯一视口布局测量源：检测 WebView 是否已因 `adjustResize` 缩小 `window.innerHeight`，仅在未缩高时采用 `@capacitor/keyboard` 报告的键盘高度，**严禁在 WebView 已缩高后再叠加一次键盘高度**。
- **Edge-to-Edge 与状态栏双境同步**：
  - 全屏适配 `env(safe-area-inset-top/bottom/left/right)`，切换青花/墨玉主题时同步更新 Android 系统状态栏与导航栏背景及图标明暗。
- **返回键单层消费状态机**：
  - 按优先级每次仅消费一层：`关闭弹层/Bottom Sheet` → `收起软键盘` → `保存并返回文稿库` → `首页 2 秒内二次按压退出`，加防抖避免单次手势连续退出多层。
- **诊断日志严格脱敏**：
  - `diagnostics.ts` 记录模块名、错误码、堆栈与非敏感元信息（如 `noteId` 哈希前缀、操作阶段），**严禁记录任何文稿正文、标题明文或剪贴板内容**。

---

## 5. 平台抽象与核心接口契约

```ts
// src/platform/types.ts

export type SaveStage = 'idle' | 'dirty' | 'saving' | 'saved' | 'error';

export interface SaveCoordinator {
  notifyChange(noteId: string, content: string, baseHash: string): number; // 返回递增 revision
  flush(noteId: string, reason: 'auto' | 'manual' | 'switch' | 'background'): Promise<SaveNoteResult>;
  applyExternalMutation(
    noteId: string,
    mutator: (current: string) => string,
    reason: 'replace' | 'tags' | 'restore',
  ): Promise<SaveNoteResult>;
  getLiveSnapshot(noteId: string): { content: string; revision: number } | null;
  recoverOnStartup(): Promise<StartupRecoveryReport>;
}

export interface StorageAdapter {
  readonly mode: 'capacitor' | 'web';

  // 笔记本 (单层)
  listNotebooks(): Promise<NotebookRecord[]>;
  createNotebook(name: string, color?: string): Promise<NotebookRecord>;
  renameNotebook(id: string, name: string): Promise<void>;
  deleteNotebook(id: string, moveNotesToInbox: boolean): Promise<void>;

  // 文稿与安全写盘原语 (由 SaveCoordinator 调用)
  listNotes(filter?: NoteQueryFilter): Promise<NoteMeta[]>;
  readNoteContent(noteId: string): Promise<string>;
  createNote(notebookId: string, initialContent?: string): Promise<NoteMeta>;
  writeTempAndSwap(noteId: string, filePath: string, content: string, expectedHash: string): Promise<void>;
  commitNoteIndexTx(payload: CommitNoteIndexPayload): Promise<void>;
  moveNote(noteId: string, targetNotebookId: string): Promise<void>;
  trashNote(noteId: string): Promise<void>;
  restoreNote(noteId: string): Promise<void>;
  permanentlyDeleteNote(noteId: string): Promise<void>;

  // 待提交日志、恢复仓与轮转快照
  putPendingWrite(record: PendingWriteRecord): Promise<void>;
  listPendingWrites(): Promise<PendingWriteRecord[]>;
  clearPendingWrite(noteId: string): Promise<void>;
  saveRecoveryDraft(draft: RecoveryDraft): Promise<void>;
  getRecoveryDraft(noteId: string): Promise<RecoveryDraft | null>;
  listAllRecoveryDrafts(): Promise<RecoveryDraft[]>;
  clearRecoveryDraftIfRevision(noteId: string, maxRevision: number): Promise<void>;
  listSnapshots(noteId: string): Promise<SnapshotRecord[]>;

  // 共享图片资产 (N:M 引用)
  saveImageAsset(noteId: string, file: Blob, ext: string): Promise<AssetRecord>;
  resolveAssetUrl(relativePath: string): Promise<string>;
  gcUnreferencedAssets(candidateAssetIds: string[]): Promise<number>;
}

export interface NativeBridge {
  readonly isNative: boolean;
  syncSystemBars(theme: 'cobalt' | 'jade'): Promise<void>;
  shareFile(payload: { fileName: string; mimeType: string; data: Blob | string }): Promise<void>;
  saveBackupToExternal(payload: { fileName: string; data: Blob }): Promise<void>;
  hapticLight(): Promise<void>;
  onKeyboardChange(cb: (info: { visible: boolean; height: number }) => void): () => void;
  onBackButton(cb: () => boolean): () => void;
  onAppBackground(cb: () => void): () => void;
}
```

---

## 6. 移动端视觉设计与信息架构（青花 / 墨玉双境）

### 6.1 移动端双主屏 + Bottom Sheet 信息架构

1. **文稿库主屏（Library View）**
   - 顶栏：青花瓷盘小标 + 离线搜索触发栏 + 青花/墨玉一键切换 + 设置入口
   - 横向胶囊条：单层笔记本切换（全部 / 收件箱 / 自定义笔记本 / `+ 新建` / 废纸篓）
   - 标签筛选条：`#标签` 胶囊与计数
   - 主体：瓷白/墨玉纸卡列表（标题、摘要、标签、字数、更新时间、置顶角标）
   - 右下角 FAB：一键新建文稿并进入写作纸面
2. **沉浸写作 / 阅读屏（Editor / Reading View）**
   - 极简顶栏（48px + 安全区）：返回 | 保存状态微点 | 切换阅读/编辑 | `⋯` 唤起功能抽屉
   - 纸面主区：瓷白浮页（青花）或深墨绿夜读纸面（墨玉）
   - 软键盘吸顶快捷栏（仅编辑态）：`#`、`**`、`*`、`- [ ]`、`>`、`` ` ``、链接、插图、缩进/反缩进、撤销/重做、收起键盘
3. **统一 Bottom Sheet 抽屉**
   - **大纲与统计** / **文内查找替换** / **历史快照（对比与回滚）** / **导出与分享（5 种格式）**

### 6.2 双境视觉设计系统（Design Tokens）

通过 `html[data-theme="cobalt" | "jade"]` 声明语义化变量，Tailwind 直接消费这些变量：

| 语义 Token | 青花 · 日间 (`cobalt`) | 墨玉 · 夜间 (`jade`，OLED 友好) | 用途 |
| :--- | :--- | :--- | :--- |
| `--desk` | `#EBF1F8`（浅蓝釉色桌面） | `#0B1210`（深墨夜幕） | 底层画布与文稿库背景 |
| `--paper` | `#FCFDFF`（瓷白稿纸） | `#111B18`（墨绿稿纸） | 写作纸面、卡片与抽屉底色 |
| `--ink` | `#172536`（浓墨） | `#E6EFEA`（玉白） | 标题与主文字 |
| `--ink-2` | `#2F4257`（正文墨） | `#BBD0C6`（柔玉） | 正文与列表内容 |
| `--ink-3` | `#697D93`（淡墨） | `#738C81`（青灰） | 辅助说明、时间与占位符 |
| `--tint` | `#2256A6`（青花钴蓝） | `#4CC99B`（翡翠玉色） | 主按钮、激活态、链接、引用竖线 |
| `--seal` | `#B84A39`（朱砂印） | `#D9B26F`（暖金作者印） | 行内代码点缀、长图印章、重要提示 |
| `--rule` | `rgba(23, 37, 54, 0.09)` | `rgba(230, 239, 234, 0.10)` | 分割线与细边框 |

---

## 7. 交付、CI/CD 打包与验收清单

### 7.1 零本机 JDK 的云端构建与覆盖升级规范

- **本机依赖**：仅需 Node.js 22、npm、Git 与现代浏览器（手机通过同 Wi-Fi 局域网访问 `vite --host` 热更新调试，哈希自动降级 `@noble/hashes/sha256`）。**不要求安装 Android Studio、JDK、Android SDK 或 Gradle。**
- **GitHub Actions (`.github/workflows/android-apk.yml`) 兼容基线**：
  - Node.js 22 + **Temurin JDK 21**（匹配 Capacitor 7 / AGP 要求）+ Android SDK (`compileSdk 35` / `targetSdk 35` / `minSdk 24`，兼容 Android 7.0+）。
  - 固定应用包名 `com.inkstone.mobile` 与同一渠道的签名密钥（Keystore 存于 GitHub Secrets 并离线独立备份），每次出包递增 `versionCode`，确保新 APK 可直接覆盖安装不丢旧数据。
  - 正式构建产物必须移除任何 `server.url` 开发地址，确保完全离线运行。

### 7.2 分阶段实施顺序（Phase 0 → Phase 4）

| 阶段 | 核心目标 | 阶段验收产物 |
| :--- | :--- | :--- |
| **Phase 0 · 云端出包基线** | 初始化 `d:\new\inkstone-studio` 最小可运行骨架（青花/墨玉双境主题壳）+ `npx cap add android` + GitHub Actions (JDK 21) 构建与签名工作流 | 产出第 1 个与第 2 个递增 `versionCode` 的真实 APK，验证真机直接覆盖安装成功 |
| **Phase 1 · 存储与崩溃恢复** | Dexie 12 表 Schema（含迁移保护）、`StorageAdapter`（Web + Capacitor Filesystem）、`SaveCoordinator` 串行提交、恢复仓（800ms/3s）、正式保存（2.5s/15s）、轮转快照与崩溃修复 | 全部保存竞态、中断恢复、快照回滚与共享图片引用清理单测全绿 |
| **Phase 2 · 真机编辑与原生交互** | CM6 视口级 Live Preview、中文 IME 组合保护、软键盘吸顶快捷栏（防重复叠高）、Edge-to-Edge 状态栏同步、返回键单层消费状态机 | 真机中文连续输入、软键盘贴合、返回手势与强杀恢复验收通过 |
| **Phase 3 · 文稿管理与纯阅读态** | 单层笔记本胶囊、YAML/行内标签双向同步、分批可取消中文搜索、Bottom Sheet（大纲/统计/查找替换/快照）、一键纯阅读态（懒加载 KaTeX/Mermaid）、脱敏诊断日志 | 完整写作管理闭环与 Playwright 390×844 E2E 全绿 |
| **Phase 4 · 全套离线导出与备份** | 导出快照锁定、全内联禁外链 HTML、DOCX、超限自动分图 PNG 长图、安全校验 ZIP 整库导出与分阶段导入、卸载风险明示与外部备份 | 全套导出单测 + 真机飞行模式、覆盖升级与整库往返恢复验收通过 |

### 7.3 自动化测试与真机验收红线

- **自动化测试（Vitest + Playwright 390×844）必测项**：
  1. **保存中继续输入**（第 12 版写盘中产生第 13 版，旧提交不得清除第 13 版草稿或误标已保存）；
  2. **写盘失败与索引提交中断**（模拟写盘失败重试、模拟文件已替换但 Dexie 事务中断后的启动自愈）；
  3. **快照轮转与可逆回滚**（满 10 份淘汰最旧、回滚前生成 `pre-restore` 快照）；
  4. **共享图片引用清理**（A/B 两篇共用图片，删 A 不删图，仅当所有文稿与快照均无引用才清理）；
  5. **ZIP 往返恢复与安全拦截**（Zip-Slip 路径拦截、超大小拦截、重名保留副本、失败不破坏原文库）；
  6. **HTML 离线 CSP 校验**与 **诊断日志脱敏校验**（断言日志中绝不出现正文或剪贴板明文）。
- **真机验收必测项**（浏览器模拟**不能**替代真机，未在真机实测通过前一律标注「待验证」）：
  - [ ] 中文输入法连续输入与长句拼音联想（无吞字、无光标跳动）
  - [ ] 10 万字长文滚动、编辑与搜索流畅度
  - [ ] 软键盘弹出/收起与吸顶快捷栏贴合（无重复叠高）及系统返回手势单层消费
  - [ ] 连续输入与写盘瞬间强杀 App，重启后草稿自动恢复或冲突双副本保留
  - [ ] 飞行模式完全离线运行（编辑、阅读、KaTeX/Mermaid、全套 5 种导出）
  - [ ] 相同签名递增 `versionCode` 的第二个 APK 覆盖升级（既有文稿与设置零丢失）
  - [ ] 整库 ZIP 导出至外部存储并清空/重装后完整恢复，以及 DOCX 在真实 Word/WPS 中打开核验
