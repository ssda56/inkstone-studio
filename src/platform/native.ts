import { App as CapApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import { Haptics, ImpactStyle } from '@capacitor/haptics';
import { Keyboard } from '@capacitor/keyboard';
import { Share } from '@capacitor/share';
import { StatusBar, Style } from '@capacitor/status-bar';
import type { NativeBridge, ThemeMode } from './types';

function triggerBrowserDownload(fileName: string, mimeType: string, data: Blob | string): void {
  const blob = data instanceof Blob ? data : new Blob([data], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function blobToBase64(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export const nativeBridge: NativeBridge = {
  get isNative(): boolean {
    return Capacitor.isNativePlatform();
  },

  async syncSystemBars(theme: ThemeMode): Promise<void> {
    const bgColor = theme === 'cobalt' ? '#EBF1F8' : '#0B1210';
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute('content', bgColor);
    }
    if (!Capacitor.isNativePlatform()) return;
    await StatusBar.setBackgroundColor({ color: bgColor });
    await StatusBar.setStyle({ style: theme === 'cobalt' ? Style.Light : Style.Dark });
  },

  async shareFile({ fileName, mimeType, data }): Promise<void> {
    if (!Capacitor.isNativePlatform()) {
      triggerBrowserDownload(fileName, mimeType, data);
      return;
    }
    const cachePath = `exports/${Date.now()}-${fileName}`;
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
      title: fileName,
      url: uri,
    });
  },

  async saveBackupToExternal({ fileName, data }): Promise<void> {
    await this.shareFile({ fileName, mimeType: 'application/zip', data });
  },

  async hapticLight(): Promise<void> {
    if (!Capacitor.isNativePlatform()) return;
    await Haptics.impact({ style: ImpactStyle.Light });
  },

  onKeyboardChange(cb): () => void {
    if (!Capacitor.isNativePlatform()) {
      const vv = window.visualViewport;
      if (!vv) return () => {};
      const handler = () => {
        const delta = Math.max(0, Math.round(window.innerHeight - vv.height));
        cb({ visible: delta > 120, height: delta });
      };
      vv.addEventListener('resize', handler);
      return () => vv.removeEventListener('resize', handler);
    }

    let showHandle: { remove: () => Promise<void> } | null = null;
    let hideHandle: { remove: () => Promise<void> } | null = null;
    void Keyboard.addListener('keyboardWillShow', (info) => {
      cb({ visible: true, height: info.keyboardHeight });
    }).then((h) => {
      showHandle = h;
    });
    void Keyboard.addListener('keyboardWillHide', () => {
      cb({ visible: false, height: 0 });
    }).then((h) => {
      hideHandle = h;
    });
    return () => {
      void showHandle?.remove();
      void hideHandle?.remove();
    };
  },

  onBackButton(cb): () => void {
    if (!Capacitor.isNativePlatform()) return () => {};
    let handle: { remove: () => Promise<void> } | null = null;
    void CapApp.addListener('backButton', () => {
      const consumed = cb();
      if (!consumed) {
        void CapApp.exitApp();
      }
    }).then((h) => {
      handle = h;
    });
    return () => {
      void handle?.remove();
    };
  },

  onAppBackground(cb): () => void {
    if (!Capacitor.isNativePlatform()) {
      const handler = () => {
        if (document.visibilityState === 'hidden') cb();
      };
      document.addEventListener('visibilitychange', handler);
      return () => document.removeEventListener('visibilitychange', handler);
    }
    let handle: { remove: () => Promise<void> } | null = null;
    void CapApp.addListener('appStateChange', ({ isActive }) => {
      if (!isActive) cb();
    }).then((h) => {
      handle = h;
    });
    return () => {
      void handle?.remove();
    };
  },
};
