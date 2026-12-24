# AGENTS.md

Standing operating orders and code-review gates for AI coding assistants and contributors working on `inkstone-studio` (砚台移动版 / Inkstone Mobile). Keep changes scoped, preserve unrelated work, and align strictly with:

- [README.md](README.md): project overview, local Web/LAN debugging, verification commands, and cloud APK workflow.
- [ARCHITECTURE.md](ARCHITECTURE.md): authoritative blueprint covering the pure on-device offline architecture, `SaveCoordinator` serial commit & crash recovery protocol, 12-table Dexie + Filesystem schema, CodeMirror 6 viewport-only Live Preview, 5-format offline exporters, Capacitor 7 Android bridge, and Phase 0–4 roadmap.

## Before Editing

1. Run `git status --short` and preserve unrelated working-tree changes.
2. Read the owning module and the relevant section of [ARCHITECTURE.md](ARCHITECTURE.md) before modifying code.
3. Never introduce schema, storage, editor, or native-bridge changes that contradict `ARCHITECTURE.md` without updating `ARCHITECTURE.md` first.

## Local Environment Baseline

- **Host OS & Shell**: Windows with PowerShell 7 (`pwsh.exe`) as primary shell and Windows PowerShell 5.1 as fallback. Write verification commands as standalone lines without POSIX-only syntax (`export`, `rm -rf`, `cat <<'EOF'`).
- **Zero Local Android Toolchain Policy**: Local development requires ONLY **Node.js 22**, **npm**, **Git**, and a modern browser. **Never require or assume local Android Studio, JDK, Android SDK, or Gradle.** Run `npx cap add android` / `npx cap sync android` via Node.js locally, and delegate Android APK compilation/signing to GitHub Actions (Node 22 + **Temurin JDK 21**, `compileSdk 35`, `targetSdk 35`, `minSdk 24`).
- **Frontend & Mobile Stack**: React 19 + TypeScript 5 + Vite 6 + Tailwind CSS 3 + Zustand 5 + Lucide + CodeMirror 6 + Dexie 4 + Capacitor 7 (`com.inkstone.mobile`).
- **Git & Line Endings**: Enforce `LF` line endings via `.gitattributes`.

## Core Rules

- **Pure On-Device Offline**: Zero runtime backend dependency. All scripts, fonts, KaTeX styles, and Mermaid bundles must be packaged inside the app. Release builds MUST NOT include any `server.url` dev-server address in `capacitor.config.ts`.
- **Module Boundaries**:
  - `src/features/`: UI screens, sheets, and user interactions only. NEVER import `@capacitor/*` directly and NEVER write files bypassing `SaveCoordinator`.
  - `src/editor/`: CodeMirror 6 Live Preview, IME protection, keyboard toolbar, and reading renderer.
  - `src/core/`: `SaveCoordinator`, vault/tag/search services, unified Markdown config, SHA-256 helper, and offline exporters.
  - `src/platform/`: Dexie DB, `StorageAdapter` (Web & Capacitor), `NativeBridge`, and redacted diagnostics.
- **Offline Hash Fallback**: `crypto.subtle` is unavailable over LAN HTTP (`http://192.168.x.x`). Always hash via `src/core/hash.ts` (Web Crypto with automatic `@noble/hashes/sha256` fallback), never call `crypto.subtle` directly.
- **No Destructive DB Recovery**: NEVER call `Dexie.delete()` (or drop/wipe tables) to recover from a schema migration error. Write explicit forward `version(n).upgrade()` migrations; on upgrade failure, enter read-only safe mode and prompt export.
- **Diagnostic Log Redaction**: `src/platform/diagnostics.ts` may log error codes, module sources, stacks, and opaque IDs, but MUST NEVER log note body text, note titles, or clipboard contents.

## Subsystem Constraints (Code Review Gates)

### 1. `SaveCoordinator` & Storage Consistency (`src/core/saveCoordinator.ts`, `src/platform/`)
- **Single Write Path**: All body mutations (typing, find/replace-all, YAML tag edits, snapshot rollback) MUST go through `SaveCoordinator`.
- **Per-Note Serial Queue & Revision Ordering**: Maintain a strict per-note serial commit queue ordered by monotonic `revision`, using SHA-256 to skip no-op disk writes.
- **Crash-Safe Commit Order**: Lock `(content, revision, hash)` → write `pending_writes` → write temp file & verify hash → safely swap target `.md` → commit Dexie transaction (`notes`, `note_tags`, `note_assets`, throttled `snapshots`) → clear `pending_writes` → clear `recovery_drafts` **ONLY if `draft.revision <= committedRevision`**.
- **Continuous Typing Safeguards**:
  - Recovery draft: 800ms idle debounce + **3s max-wait**; records `baseHash` and `revision`.
  - Formal save: 2.5s idle debounce + **15s max-wait**; explicit flush on note switch, navigate back, reading-mode switch, and best-effort flush on app background.
  - Rotating snapshots: create only when content changed and `>= 2 min` since last auto snapshot; keep latest 10 auto snapshots per note; always create a `pre-restore` snapshot before rollback.
- **Startup Self-Healing**: Inspect `pending_writes` and leftover `.tmp` files first (repair index if file already swapped), then inspect `recovery_drafts` (`baseHash === diskHash` auto-recover; `contentHash === diskHash` deduplicate; ambiguous conflict keeps both copies for user choice — never silently overwrite).

### 2. Editor & Mobile UX (`src/editor/`, `src/features/`)
- **No Body in Zustand**: Live editing text stays inside the CodeMirror 6 instance; Zustand holds only UI state, metadata, and save status.
- **Viewport-Only Live Preview**: `ViewPlugin` MUST iterate ONLY `view.visibleRanges` via Lezer `syntaxTree`; never regex-scan the full document. Reveal raw Markdown syntax whenever selection/cursor intersects a line/node.
- **Chinese IME Protection**: While `view.composing === true`, never rewrite the composition range or fire heavy decoration/draft writes; flush deferred updates on `compositionend`.
- **Single Keyboard Layout Source**: Never stack `@capacitor/keyboard` height on top of an already-resized Android WebView (`adjustResize`). Support Edge-to-Edge safe areas (`env(safe-area-inset-*)`) and sync system bar icon contrast on `cobalt`/`jade` theme toggle.
- **Single-Layer Back Button State Machine**: Android back consumes at most one layer per press (`close sheet/modal` → `dismiss keyboard` → `flush & leave editor` → `double-back exit on library`), with debounce to prevent multi-layer exits.

### 3. Notebooks, Tags, Shared Assets & Search (`src/core/`)
- **Single-Level Notebooks + Dual-Source Tags**: Track `note_tags.source` as `yaml | inline | both`. Removing a YAML tag must preserve all other YAML fields and comments; removing an inline tag requires locating/confirming with the user first.
- **Shared Asset Ref-Counting**: Images are linked N:M via `note_assets`. Before deleting a physical image file, verify zero references across both `note_assets` and `snapshots.assetRefsJson`. Validate/rewrite relative paths on move or export.
- **Batched Cancellable Search**: Run offline search in non-blocking batches with `queryId`/`AbortSignal` cancellation for stale queries; escape all match snippets before highlighting.

### 4. Offline Exporters & ZIP Security (`src/core/exporters/`)
- **Version-Locked Export**: Capture an immutable `(content, assetRefs)` snapshot at click time; continued typing during export must not mutate the in-flight export.
- **Strict Offline HTML**: Inline local images (data URI), bundled fonts/KaTeX CSS, and DOMPurify-sanitized static Mermaid SVGs; inject strict CSP blocking both scripts and external network requests (`default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:`).
- **PNG Canvas Budget**: Automatically split tall long-image exports at paragraph boundaries when exceeding mobile WebView canvas height/memory budgets.
- **ZIP Import Safety**: Validate schema version, reject Zip-Slip path traversal, enforce uncompressed size limits (Zip Bomb guard), verify file integrity, import in stages without corrupting the existing vault on failure, and keep copies on name collision.

### 5. Native Packaging & Verification Discipline
- Fixed `appId: 'com.inkstone.mobile'`, consistent signing keystore via GitHub Secrets, monotonic `versionCode` for in-place APK upgrades.
- Browser simulation (`390×844`) is necessary but **never substitutes for real-device verification**; mark untested real-device checklist items explicitly as `待验证`.

## Verification Gates

Run the narrowest relevant check during development, and run the full gate before handoff (run separately on PowerShell 5.1; `&&` requires PowerShell 7):

```powershell
npm run typecheck
npm run lint
npm run test
npm run build
npx cap sync android
```

Report explicitly if any check cannot run; never silently skip it.
