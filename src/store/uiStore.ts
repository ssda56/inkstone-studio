import { create } from 'zustand';
import { nativeBridge } from '@/platform/native';
import type { ThemeMode } from '@/platform/types';

export type ActiveScreen = 'library' | 'editor';

interface UiState {
  theme: ThemeMode;
  activeScreen: ActiveScreen;
  keyboardVisible: boolean;
  keyboardHeight: number;
  dbSafeMode: boolean;
  dbSafeModeError: string | null;
  setTheme: (theme: ThemeMode) => void;
  toggleTheme: () => void;
  setActiveScreen: (screen: ActiveScreen) => void;
  setKeyboardState: (visible: boolean, height: number) => void;
  setDbSafeMode: (safeMode: boolean, errorMessage?: string) => void;
}

const THEME_STORAGE_KEY = 'inkstone.mobile.theme';

function loadInitialTheme(): ThemeMode {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'cobalt' || saved === 'jade') return saved;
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

export const useUiStore = create<UiState>((set, get) => {
  const initialTheme = loadInitialTheme();
  return {
    theme: initialTheme,
    activeScreen: 'library',
    keyboardVisible: false,
    keyboardHeight: 0,
    dbSafeMode: false,
    dbSafeModeError: null,

    setTheme: (theme) => {
      applyThemeToDom(theme);
      set({ theme });
    },

    toggleTheme: () => {
      const next: ThemeMode = get().theme === 'cobalt' ? 'jade' : 'cobalt';
      applyThemeToDom(next);
      void nativeBridge.hapticLight();
      set({ theme: next });
    },

    setActiveScreen: (activeScreen) => set({ activeScreen }),

    setKeyboardState: (keyboardVisible, keyboardHeight) =>
      set({ keyboardVisible, keyboardHeight }),

    setDbSafeMode: (dbSafeMode, errorMessage) =>
      set({ dbSafeMode, dbSafeModeError: errorMessage ?? null }),
  };
});
