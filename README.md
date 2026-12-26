# Inkstone Mobile (`inkstone-studio`)

> **📥 [下载 Inkstone Mobile Debug #5 APK（Android 7+）](https://github.com/ssda56/inkstone-studio/releases/download/mobile-debug-5/Inkstone-Mobile-debug-5.apk)**
>
> 本安装包为 **Debug 测试版，非正式版**，真机运行仍**待验证**。下载后请在手机上打开 APK，按系统提示安装；若与已安装版本的签名不同，请先备份数据，**勿直接卸载**现有版本。

> 纯端侧离线青花 / 墨玉双境 Markdown 移动写作工作台（React 19 + TypeScript + Vite + Tailwind + Zustand + CodeMirror 6 + Capacitor 7 Android）

设计灵感来自开源桌面写作工作台 [Inkstone](https://github.com/gkutrde/inkstone)（MIT License），面向 Android 手机端独立重写，聚焦单手交互、防丢稿崩溃恢复、中文输入法稳定体验与完全离线运行。

- 完整工程架构见 [ARCHITECTURE.md](ARCHITECTURE.md)
- AI 协作与代码审核红线见 [AGENTS.md](AGENTS.md)

## 核心特性（规划与落地范围）

- **纯端侧离线双层存储**：Android 真机通过 `@capacitor/filesystem` 落真实 `.md` + `assets/` 图片，Dexie (IndexedDB) 管理元数据、恢复仓、轮转快照、待提交日志与可重建索引；Web 调试态自动降级为纯 IndexedDB。
- **CodeMirror 6 Live Preview + 一键纯阅读态**：类 Obsidian Mobile 视口级实时渲染，光标进入展开源码、移开恢复排版，保护中文 IME 组合输入；阅读态按需懒加载 KaTeX 与 Mermaid。
- **单层笔记本 + 双源标签**：默认含收件箱与废纸篓，标签与 YAML Frontmatter / 行内 `#标签` 双向同步。
- **青花 / 墨玉双境主题**：浅蓝釉色瓷白日间与 OLED 友好深墨绿夜间，同步沉浸式更新 Android 系统状态栏。
- **全套端侧离线导出**：Markdown (`.md`)、全内联禁外链单文件 HTML (`.html`)、Word (`.docx`)、青花/墨玉长图 (`.png`，超限自动分图)、整库安全备份恢复 (`.zip`)。

## 本地开发（无需安装 Android Studio / JDK）

仅需 Node.js 22+ 与 npm：

```powershell
npm install
npm run dev -- --host
```

手机连接同一 Wi-Fi 打开终端显示的局域网地址即可实时热更新调试。

## 质量门禁

```powershell
npm run typecheck
npm run lint
npm run test
npm run build
npx cap sync android
```

## 真机验收状态：待验证

截至当前功能分支，以下真机项均**尚未完成真机实测，全部为待验证**。即使自动化测试、浏览器 E2E（Playwright Chromium 390×844）与 `npx cap sync android` 全部通过，也只能说明对应自动化检查或 Capacitor 工程同步已完成，**不能替代真机验收**，也不代表 APK 已成功构建、安装、升级或在真机运行通过。

以下清单对应 [ARCHITECTURE.md §7.3](ARCHITECTURE.md) 的全部 7 项真机验收必测项：

- [ ] **待验证**：中文输入法连续输入与长句拼音联想（无吞字、无光标跳动）
- [ ] **待验证**：10 万字长文滚动、编辑与搜索流畅度
- [ ] **待验证**：软键盘弹出/收起与吸顶快捷栏贴合（无重复叠高）及系统返回手势单层消费
- [ ] **待验证**：连续输入与写盘瞬间强杀 App，重启后草稿自动恢复或冲突双副本保留
- [ ] **待验证**：飞行模式完全离线运行（编辑、阅读、KaTeX/Mermaid、全套 5 种导出：Markdown、HTML、DOCX、PNG 长图、整库 ZIP）
- [ ] **待验证**：相同签名递增 `versionCode` 的第二个 APK 覆盖升级（既有文稿与设置零丢失）
- [ ] **待验证**：整库 ZIP 导出至外部存储并清空/重装后完整恢复，以及 DOCX 在真实 Word/WPS 中打开核验

> 真机实测完成前，不得将上述项目改为已通过；后续实测请记录机型、Android 版本、APK 版本与可复核的结果。

## 云端自动构建 Android APK

推送代码到 GitHub 后，`.github/workflows/android-apk.yml` 会自动使用 Node 22 + Temurin JDK 21 运行全部前端门禁、同步 Capacitor Android 工程并产出可安装的 `.apk` 安装包（配置 Release Keystore Secrets 后自动产出签名发布包）。

## 开源协议

[MIT License](LICENSE.txt)
