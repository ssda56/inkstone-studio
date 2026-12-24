import { App as CapApp } from '@capacitor/app';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import { Haptics, ImpactStyle } from '@capacitor/haptics';
import { Keyboard } from '@capacitor/keyboard';
import { Share } from '@capacitor/share';
import { StatusBar, Style } from '@capacitor/status-bar';
import { blobToUint8Array } from './storageShared';
import type { NativeBridge, ThemeMode } from './types';

export interface KeyboardLayoutInfo {
  visible: boolean;
  /** Effective keyboard overlap NOT already handled by WebView resize; never stacks twice. */
  height: number;
}

/**
 * Single-source keyboard height calculator (ARCHITECTURE.md §4.5, AGENTS.md Single Keyboard Layout Source).
 * Android adjustResize shrinks window.innerHeight by `viewportShrink`. If WebView already shrank by the keyboard height,
 * `height` is 0 so overlays/toolbars never add keyboard height a second time.
 */
export function computeEffectiveKeyboardOffset(
  reportedKeyboardHeight: number,
  baselineViewportHeight: number,
  currentInnerHeight: number,
  tolerancePx = 32,
): KeyboardLayoutInfo {
  const reported = Math.max(0, Math.round(reportedKeyboardHeight));
  const shrink = Math.max(0, Math.round(baselineViewportHeight - currentInnerHeight));
  if (reported === 0) {
    return { visible: false, height: 0 };
  }
  if (shrink >= reported - tolerancePx) {
    // WebView already resized by the keyboard (adjustResize): do NOT stack keyboard height again.
    return { visible: true, height: 0 };
  }
  return { visible: true, height: Math.max(0, reported - shrink) };
}

export interface BackButtonLayers {
  hasOverlay?: () => boolean;
  closeOverlay?: () => boolean | void;
  isKeyboardVisible?: () => boolean;
  hideKeyboard?: () => void;
  isInEditor?: () => boolean;
  exitEditor?: () => void | Promise<void>;
  onSingleBackOnHome?: () => void;
  exitApp?: () => void;
}

/**
 * Creates a single-layer Android back dispatcher with debounce.
 * Priority per press: overlay/sheet -> dismiss keyboard -> flush & leave editor -> double-back within 2s exit on home.
 */
export function createBackButtonHandler(
  getLayers: () => BackButtonLayers,
  options?: { minIntervalMs?: number; exitWindowMs?: number; now?: () => number },
): () => boolean {
  const minIntervalMs = options?.minIntervalMs ?? 450;
  const exitWindowMs = options?.exitWindowMs ?? 2000;
  const nowFn = options?.now ?? (() => Date.now());
  let lastConsumeAt = -Infinity;
  let lastHomeBackAt = -Infinity;

  return (): boolean => {
    const now = nowFn();
    if (now - lastConsumeAt < minIntervalMs) {
      // Debounce: consume this event so one gesture never exits multiple layers.
      return true;
    }
    const layers = getLayers();

    if (layers.hasOverlay?.()) {
      const closed = layers.closeOverlay?.();
      if (closed !== false) {
        lastConsumeAt = now;
        lastHomeBackAt = -Infinity;
        return true;
      }
    }

    if (layers.isKeyboardVisible?.()) {
      layers.hideKeyboard?.();
      lastConsumeAt = now;
      lastHomeBackAt = -Infinity;
      return true;
    }

    if (layers.isInEditor?.()) {
      lastConsumeAt = now;
      lastHomeBackAt = -Infinity;
      void layers.exitEditor?.();
      return true;
    }

    // Library home: 2-second double-back exit.
    if (now - lastHomeBackAt <= exitWindowMs) {
      lastConsumeAt = now;
      lastHomeBackAt = -Infinity;
      layers.exitApp?.();
      return false;
    }
    lastHomeBackAt = now;
    lastConsumeAt = now;
    layers.onSingleBackOnHome?.();
    return true;
  };
}

function triggerBrowserDownload(fileName: string, mimeType: string, data: Blob | string): void {
  if (typeof document === 'undefined') return;
  const blob = data instanceof Blob ? data : new Blob([data], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName.replace(/[\\/:*?"<>|]/g, '_');
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = await blobToUint8Array(blob);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function sanitizeExportFileName(name: string): string {
  return name.replace(/[\\/:*?"<>|\r\n]/g, '_').replace(/^\.+/, '').slice(0, 120) || 'export';
}

const systemBars = registerPlugin<{ sync(options: { theme: ThemeMode }): Promise<void> }>('InkstoneSystemBars');

export const nativeBridge: NativeBridge = {
  get isNative(): boolean {
    return Capacitor.isNativePlatform();
  },

  async syncSystemBars(theme: ThemeMode): Promise<void> {
    const bgColor = theme === 'cobalt' ? '#EBF1F8' : '#0B1210';
    const iconStyle = theme === 'cobalt' ? Style.Light : Style.Dark;
    if (typeof document !== 'undefined') {
      document.documentElement.setAttribute('data-theme', theme);
      const metaTheme = document.querySelector('meta[name="theme-color"]');
      if (metaTheme) metaTheme.setAttribute('content', bgColor);
    }
    if (!Capacitor.isNativePlatform()) return;
    try {
      await systemBars.sync({ theme });
    } catch {
      // Older native shells still support the StatusBar plugin.
    }
    try {
      await StatusBar.setBackgroundColor({ color: bgColor });
    } catch {
      // Ignore unsupported platform calls.
    }
    try {
      await StatusBar.setStyle({ style: iconStyle });
    } catch {
      // Ignore unsupported platform calls.
    }
  },

  async shareFile({ fileName, mimeType, data }): Promise<void> {
    const safeName = sanitizeExportFileName(fileName);
    if (!Capacitor.isNativePlatform()) {
      triggerBrowserDownload(safeName, mimeType, data);
      return;
    }
    const cachePath = `exports/${Date.now()}-${safeName}`;
    if (data instanceof Blob) {
      const base64 = await blobToBase64(data);
      await Filesystem.writeFile({
        path: cachePath,
        data: base64,
        directory: Directory.Cache,
        recursive: true,
      });
    } else {
      await Filesystem.writeFile({
        path: cachePath,
        data,
        directory: Directory.Cache,
        encoding: Encoding.UTF8,
        recursive: true,
      });
    }
    const { uri } = await Filesystem.getUri({ path: cachePath, directory: Directory.Cache });
    await Share.share({
      title: safeName,
      dialogTitle: '分享 / 导出文稿',
      url: uri,
    });
  },

  async saveBackupToExternal({ fileName, data }): Promise<void> {
    const safeName = sanitizeExportFileName(fileName);
    if (!Capacitor.isNativePlatform()) {
      triggerBrowserDownload(safeName, 'application/zip', data);
      return;
    }
    // Persist inside app data backup folder first (no storage permission needed), then open system share/save sheet.
    const persistentPath = `inkstone-backups/${Date.now()}-${safeName}`;
    const base64 = await blobToBase64(data);
    await Filesystem.writeFile({
      path: persistentPath,
      data: base64,
      directory: Directory.Data,
      recursive: true,
    });
    await this.shareFile({ fileName: safeName, mimeType: 'application/zip', data });
  },

  async hapticLight(): Promise<void> {
    if (!Capacitor.isNativePlatform()) return;
    try {
      await Haptics.impact({ style: ImpactStyle.Light });
    } catch {
      // Ignore unsupported haptics.
    }
  },

  onKeyboardChange(cb): () => void {
    if (typeof window === 'undefined') return () => {};
    let baselineHeight = window.innerHeight || window.screen?.height || 800;
    let currentReported = 0;
    let disposed = false;
    let lastKey = '';

    const emit = (reported: number) => {
      if (disposed) return;
      currentReported = Math.max(0, Math.round(reported));
      const info = computeEffectiveKeyboardOffset(currentReported, baselineHeight, window.innerHeight);
      const key = `${info.visible}:${info.height}`;
      if (key !== lastKey) {
        lastKey = key;
        cb(info);
      }
    };

    if (!Capacitor.isNativePlatform()) {
      const vv = window.visualViewport;
      const handler = () => {
        const vvHeight = vv ? vv.height : window.innerHeight;
        const delta = Math.max(0, Math.round(baselineHeight - vvHeight));
        if (delta <= 100) baselineHeight = Math.max(baselineHeight, window.innerHeight);
        emit(delta > 120 ? delta : 0);
      };
      vv?.addEventListener('resize', handler);
      window.addEventListener('resize', handler);
      return () => {
        disposed = true;
        vv?.removeEventListener('resize', handler);
        window.removeEventListener('resize', handler);
      };
    }

    const handles: Array<{ remove: () => Promise<void> }> = [];
    void Keyboard.addListener('keyboardWillShow', (info) => emit(info.keyboardHeight)).then((h) => {
      if (disposed) void h.remove();
      else handles.push(h);
    });
    void Keyboard.addListener('keyboardDidShow', (info) => {
      emit(info.keyboardHeight);
    }).then((h) => {
      if (disposed) void h.remove();
      else handles.push(h);
    });
    const onHide = () => {
      baselineHeight = Math.max(baselineHeight, window.innerHeight);
      emit(0);
    };
    void Keyboard.addListener('keyboardWillHide', onHide).then((h) => {
      if (disposed) void h.remove();
      else handles.push(h);
    });
    void Keyboard.addListener('keyboardDidHide', onHide).then((h) => {
      if (disposed) void h.remove();
      else handles.push(h);
    });
    return () => {
      disposed = true;
      for (const h of handles) void h.remove();
    };
  },

  onBackButton(cb): () => void {
    if (!Capacitor.isNativePlatform()) return () => {};
    let handle: { remove: () => Promise<void> } | null = null;
    let disposed = false;
    void CapApp.addListener('backButton', () => {
      const consumed = cb();
      if (!consumed) {
        void CapApp.exitApp();
      }
    }).then((h) => {
      if (disposed) void h.remove();
      else handle = h;
    });
    return () => {
      disposed = true;
      void handle?.remove();
    };
  },

  onAppBackground(cb): () => void {
    if (typeof document === 'undefined') return () => {};
    if (!Capacitor.isNativePlatform()) {
      const handler = () => {
        if (document.visibilityState === 'hidden') cb();
      };
      document.addEventListener('visibilitychange', handler);
      return () => document.removeEventListener('visibilitychange', handler);
    }
    let handle: { remove: () => Promise<void> } | null = null;
    let disposed = false;
    void CapApp.addListener('appStateChange', ({ isActive }) => {
      if (!isActive) cb();
    }).then((h) => {
      if (disposed) void h.remove();
      else handle = h;
    });
    return () => {
      disposed = true;
      void handle?.remove();
    };
  },
};