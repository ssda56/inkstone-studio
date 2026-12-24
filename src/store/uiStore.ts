import { create } from 'zustand';
import { nativeBridge } from '@/platform/native';
import type { ThemeMode } from '@/platform/types';
import type { ToastTone } from '@/features/common/format';
import {
  clampFontSize,
  clampLineHeight,
  DEFAULT_FONT_SIZE,
  DEFAULT_LINE_HEIGHT,
  isThemeMode,
  PREFERENCE_KEYS,
  writePreference,
  type StoredPreferences,
} from './preferences';

export type ActiveScreen = 'library' | 'editor';
export type SheetKind = 'more' | 'outline' | 'find' | 'history' | 'export' | 'tags';

export interface DialogRequest {
  id: string;
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  secondaryLabel?: string;
  tone?: 'default' | 'danger';
  onConfirm: () => void | Promise<void>;
  onSecondary?: () => void | Promise<void>;
}

export interface NotebookDialogState {
  mode: 'create' | 'edit';
  notebookId?: string;
}

export interface ToastMessage {
  id: number;
  message: string;
  tone: ToastTone;
}

interface UiState {
  theme: ThemeMode;
  fontSize: number;
  lineHeight: number;
  activeScreen: ActiveScreen;
  keyboardVisible: boolean;
  /** Effective overlap NOT already handled by the resized WebView; never stacks twice. */
  keyboardHeight: number;
  dbSafeMode: boolean;
  dbSafeModeError: string | null;
  appReady: boolean;
  bootstrapWarning: string | null;
  settingsOpen: boolean;
  activeSheet: SheetKind | null;
  dialog: DialogRequest | null;
  dialogBusy: boolean;
  notebookDialog: NotebookDialogState | null;
  toast: ToastMessage | null;

  setTheme: (theme: ThemeMode) => void;
  toggleTheme: () => void;
  hydratePreferences: (prefs: StoredPreferences) => void;
  setFontSize: (size: number) => void;
  setLineHeight: (height: number) => void;
  setActiveScreen: (screen: ActiveScreen) => void;
  setKeyboardState: (visible: boolean, height: number) => void;
  setDbSafeMode: (safeMode: boolean, errorMessage?: string) => void;
  setAppReady: (ready: boolean) => void;
  setBootstrapWarning: (warning: string | null) => void;
  setSettingsOpen: (open: boolean) => void;
  openSheet: (sheet: SheetKind) => void;
  closeSheet: () => void;
  openDialog: (request: Omit<DialogRequest, 'id'>) => void;
  closeDialog: () => void;
  finishDialog: () => void;
  setDialogBusy: (busy: boolean) => void;
  openNotebookDialog: (state: NotebookDialogState) => void;
  closeNotebookDialog: () => void;
  showToast: (message: string, tone?: ToastTone) => void;
  dismissToast: () => void;
}

const THEME_STORAGE_KEY = 'inkstone.mobile.theme';

function loadInitialTheme(): ThemeMode {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (isThemeMode(saved)) return saved;
  } catch {
    // Ignore storage access errors in restricted environments.
  }
  return 'cobalt';
}

function applyThemeToDom(theme: ThemeMode): void {
  document.documentElement.setAttribute('data-theme', theme);
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore storage access errors.
  }
  void nativeBridge.syncSystemBars(theme);
}

let toastSeq = 0;
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let dialogSeq = 0;

export const useUiStore = create<UiState>((set, get) => {
  const initialTheme = loadInitialTheme();
  return {
    theme: initialTheme,
    fontSize: DEFAULT_FONT_SIZE,
    lineHeight: DEFAULT_LINE_HEIGHT,
    activeScreen: 'library',
    keyboardVisible: false,
    keyboardHeight: 0,
    dbSafeMode: false,
    dbSafeModeError: null,
    appReady: false,
    bootstrapWarning: null,
    settingsOpen: false,
    activeSheet: null,
    dialog: null,
    dialogBusy: false,
    notebookDialog: null,
    toast: null,

    setTheme: (theme) => {
      applyThemeToDom(theme);
      set({ theme });
      void writePreference(PREFERENCE_KEYS.theme, theme);
    },

    toggleTheme: () => {
      const next: ThemeMode = get().theme === 'cobalt' ? 'jade' : 'cobalt';
      applyThemeToDom(next);
      void nativeBridge.hapticLight();
      set({ theme: next });
      void writePreference(PREFERENCE_KEYS.theme, next);
    },

    hydratePreferences: (prefs) => {
      const current = get();
      const nextTheme = isThemeMode(prefs.theme) ? prefs.theme : current.theme;
      if (nextTheme !== current.theme || document.documentElement.getAttribute('data-theme') !== nextTheme) {
        applyThemeToDom(nextTheme);
      }
      set({
        theme: nextTheme,
        ...(prefs.fontSize !== undefined ? { fontSize: clampFontSize(prefs.fontSize) } : {}),
        ...(prefs.lineHeight !== undefined ? { lineHeight: clampLineHeight(prefs.lineHeight) } : {}),
      });
    },

    setFontSize: (size) => {
      const value = clampFontSize(size);
      set({ fontSize: value });
      void writePreference(PREFERENCE_KEYS.fontSize, value);
    },

    setLineHeight: (height) => {
      const value = clampLineHeight(height);
      set({ lineHeight: value });
      void writePreference(PREFERENCE_KEYS.lineHeight, value);
    },

    setActiveScreen: (activeScreen) =>
      set({ activeScreen, ...(activeScreen === 'editor' ? { settingsOpen: false, notebookDialog: null } : {}) }),

    setKeyboardState: (keyboardVisible, keyboardHeight) =>
      set({ keyboardVisible, keyboardHeight: Math.max(0, Math.round(keyboardHeight)) }),

    setDbSafeMode: (dbSafeMode, errorMessage) =>
      set({ dbSafeMode, dbSafeModeError: errorMessage ?? null }),

    setAppReady: (appReady) => set({ appReady }),
    setBootstrapWarning: (bootstrapWarning) => set({ bootstrapWarning }),

    setSettingsOpen: (settingsOpen) =>
      set({ settingsOpen, ...(settingsOpen ? { activeSheet: null } : {}) }),

    openSheet: (activeSheet) => set({ activeSheet }),
    closeSheet: () => {
      if (get().activeSheet !== null) set({ activeSheet: null });
    },

    openDialog: (request) =>
      set({ dialog: { ...request, id: `dialog-${++dialogSeq}` }, dialogBusy: false }),
    closeDialog: () => {
      if (get().dialogBusy) return;
      set({ dialog: null });
    },
    finishDialog: () => set({ dialog: null, dialogBusy: false }),
    setDialogBusy: (dialogBusy) => set({ dialogBusy }),

    openNotebookDialog: (notebookDialog) => set({ notebookDialog }),
    closeNotebookDialog: () => set({ notebookDialog: null }),

    showToast: (message, tone = 'info') => {
      if (toastTimer !== null) clearTimeout(toastTimer);
      const id = ++toastSeq;
      set({ toast: { id, message, tone } });
      toastTimer = setTimeout(() => {
        if (get().toast?.id === id) set({ toast: null });
      }, tone === 'error' ? 4200 : 2600);
    },

    dismissToast: () => {
      if (toastTimer !== null) clearTimeout(toastTimer);
      set({ toast: null });
    },
  };
});
