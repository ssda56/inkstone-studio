import { useEffect } from 'react';
import { BookOpen, Moon, Plus, ShieldCheck, Smartphone, Sun } from 'lucide-react';
import { safeOpenDatabase } from '@/platform/db';
import { recordDiagnostic } from '@/platform/diagnostics';
import { nativeBridge } from '@/platform/native';
import { useUiStore } from '@/store/uiStore';

export function App() {
  const theme = useUiStore((s) => s.theme);
  const activeScreen = useUiStore((s) => s.activeScreen);
  const dbSafeMode = useUiStore((s) => s.dbSafeMode);
  const toggleTheme = useUiStore((s) => s.toggleTheme);
  const setActiveScreen = useUiStore((s) => s.setActiveScreen);
  const setKeyboardState = useUiStore((s) => s.setKeyboardState);
  const setDbSafeMode = useUiStore((s) => s.setDbSafeMode);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    void nativeBridge.syncSystemBars(theme);
  }, [theme]);

  useEffect(() => {
    void safeOpenDatabase().then((res) => {
      if (!res.ok) {
        setDbSafeMode(true, res.errorMessage);
        void recordDiagnostic('error', 'storage', `DB open failed: ${res.errorMessage ?? 'unknown'}`);
      }
    });

    const unsubKeyboard = nativeBridge.onKeyboardChange(({ visible, height }) => {
      setKeyboardState(visible, height);
    });

    const unsubBack = nativeBridge.onBackButton(() => {
      if (useUiStore.getState().activeScreen === 'editor') {
        useUiStore.getState().setActiveScreen('library');
        return true;
      }
      return false;
    });

    return () => {
      unsubKeyboard();
      unsubBack();
    };
  }, [setDbSafeMode, setKeyboardState]);

  return (
    <div className="safe-pt safe-pb flex min-h-full flex-col bg-desk text-ink transition-colors duration-200">
      <header className="flex items-center justify-between border-b border-rule px-4 py-3">
        <div className="flex items-center gap-2.5">
          <img src="/brand-mark.svg" alt="Inkstone" className="h-7 w-7" />
          <div className="leading-tight">
            <div className="font-display text-base tracking-[0.12em]">INKSTONE</div>
            <div className="text-[11px] text-ink-3">
              {theme === 'cobalt' ? '青花 · 日间稿纸' : '墨玉 · 夜间夜读'}
            </div>
          </div>
        </div>

        <button
          type="button"
          onClick={toggleTheme}
          aria-label="切换青花/墨玉主题"
          className="flex h-9 w-9 items-center justify-center rounded-full bg-wash text-ink-2 transition hover:text-tint active:scale-95"
        >
          {theme === 'cobalt' ? <Moon className="h-4 w-4" /> : <Sun className="h-4 w-4" />}
        </button>
      </header>

      {dbSafeMode && (
        <div className="mx-4 mt-3 rounded-xl border border-seal/40 bg-paper px-3.5 py-2.5 text-xs text-seal">
          数据库升级或打开异常，已进入只读安全模式（未清空任何本地数据），请先导出备份。
        </div>
      )}

      <main className="mx-auto flex w-full max-w-xl flex-1 flex-col gap-4 px-4 py-5">
        {activeScreen === 'library' ? (
          <>
            <section className="paper-sheet rounded-2xl p-5">
              <div className="mb-2 flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 rounded-full bg-tint-soft px-2.5 py-0.5 text-xs font-medium text-tint">
                  <Smartphone className="h-3.5 w-3.5" />
                  Phase 0 · 移动端骨架就绪
                </span>
                <span className="text-[11px] text-ink-3">
                  {nativeBridge.isNative ? 'Android 原生容器' : 'Web 调试模式'}
                </span>
              </div>

              <h1 className="font-display text-xl leading-snug text-ink">
                一纸青花墨玉，纯端侧离线写作
              </h1>
              <p className="mt-2 text-sm leading-relaxed text-ink-2">
                当前已完成 Capacitor 7 Android 工程基线、12 表 Dexie Schema、双境 Design Tokens
                与云端 JDK 21 自动出包工作流，可用于验证真机安装与覆盖升级。
              </p>

              <div className="mt-4 flex flex-wrap gap-2 text-xs text-ink-3">
                <span className="inline-flex items-center gap-1 rounded-lg bg-wash px-2.5 py-1">
                  <ShieldCheck className="h-3.5 w-3.5 text-tint" />
                  纯端侧离线
                </span>
                <span className="inline-flex items-center gap-1 rounded-lg bg-wash px-2.5 py-1">
                  <BookOpen className="h-3.5 w-3.5 text-tint" />
                  单层笔记本 + 标签
                </span>
              </div>
            </section>

            <button
              type="button"
              onClick={() => setActiveScreen('editor')}
              className="mt-auto flex items-center justify-center gap-2 rounded-xl bg-tint px-4 py-3 text-sm font-medium text-white shadow-sm transition active:scale-[0.99]"
            >
              <Plus className="h-4 w-4" />
              进入稿纸视图（骨架预览）
            </button>
          </>
        ) : (
          <section className="paper-sheet flex flex-1 flex-col rounded-2xl p-5">
            <div className="mb-3 flex items-center justify-between border-b border-rule pb-2.5">
              <button
                type="button"
                onClick={() => setActiveScreen('library')}
                className="rounded-lg bg-wash px-3 py-1 text-xs font-medium text-ink-2"
              >
                ← 返回文稿库
              </button>
              <span className="text-xs text-ink-3">CodeMirror 6 · Phase 2 接入</span>
            </div>
            <article className="reading-prose flex-1 text-[15px]">
              <h2 className="mb-2 text-lg">砚台移动版 · 稿纸占位</h2>
              <p>
                Phase 1 将接入 SaveCoordinator 串行保存与崩溃恢复仓，Phase 2 将在此处挂载
                CodeMirror 6 视口级 Live Preview、中文 IME 保护与软键盘吸顶快捷栏。
              </p>
            </article>
          </section>
        )}
      </main>
    </div>
  );
}
