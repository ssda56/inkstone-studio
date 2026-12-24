import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  isNative: true,
  sync: vi.fn(),
  keyboardListeners: {} as Record<string, Array<(info?: { keyboardHeight: number }) => void>>,
  backListeners: [] as Array<() => void>,
  appStateListeners: [] as Array<(s: { isActive: boolean }) => void>,
  statusBarBg: vi.fn(),
  statusBarStyle: vi.fn(),
  share: vi.fn(),
  haptics: vi.fn(),
  writeFile: vi.fn().mockResolvedValue({ uri: 'file:///cache/out' }),
  getUri: vi.fn().mockResolvedValue({ uri: 'file:///cache/out' }),
  exitApp: vi.fn(),
}));

vi.mock('@capacitor/core', () => ({
  registerPlugin: () => ({ sync: mockState.sync }),
  Capacitor: {
    isNativePlatform: () => mockState.isNative,
    convertFileSrc: (uri: string) => `http://localhost/_capacitor_file_${uri}`,
  },
}));
vi.mock('@capacitor/status-bar', () => ({
  StatusBar: { setBackgroundColor: mockState.statusBarBg, setStyle: mockState.statusBarStyle },
  Style: { Dark: 'DARK', Light: 'LIGHT', Default: 'DEFAULT' },
}));
vi.mock('@capacitor/keyboard', () => ({
  Keyboard: {
    addListener: (event: string, cb: (info?: { keyboardHeight: number }) => void) => {
      (mockState.keyboardListeners[event] ??= []).push(cb);
      return Promise.resolve({ remove: async () => {
        mockState.keyboardListeners[event] = (mockState.keyboardListeners[event] ?? []).filter((f) => f !== cb);
      } });
    },
    hide: vi.fn(),
  },
}));
vi.mock('@capacitor/share', () => ({ Share: { share: mockState.share } }));
vi.mock('@capacitor/haptics', () => ({ Haptics: { impact: mockState.haptics }, ImpactStyle: { Light: 'LIGHT' } }));
vi.mock('@capacitor/filesystem', () => ({
  Directory: { Data: 'DATA', Cache: 'CACHE', Documents: 'DOCUMENTS' },
  Encoding: { UTF8: 'utf8' },
  Filesystem: { writeFile: mockState.writeFile, getUri: mockState.getUri },
}));
vi.mock('@capacitor/app', () => ({
  App: {
    addListener: (event: string, cb: (arg?: unknown) => void) => {
      if (event === 'backButton') mockState.backListeners.push(cb as () => void);
      if (event === 'appStateChange') mockState.appStateListeners.push(cb as (s: { isActive: boolean }) => void);
      return Promise.resolve({ remove: async () => {} });
    },
    exitApp: mockState.exitApp,
  },
}));

import { computeEffectiveKeyboardOffset, createBackButtonHandler, nativeBridge } from '@/platform/native';

describe('NativeBridge and keyboard/back contracts', () => {
  beforeEach(() => {
    mockState.isNative = true;
    mockState.keyboardListeners = {};
    mockState.backListeners = [];
    mockState.appStateListeners = [];
    vi.clearAllMocks();
    mockState.writeFile.mockResolvedValue({ uri: 'file:///cache/out' });
    mockState.getUri.mockResolvedValue({ uri: 'file:///cache/out' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('computeEffectiveKeyboardOffset never stacks keyboard height on top of an adjustResize-shrunk WebView', () => {
    // Keyboard 300px reported, innerHeight already shrunk from 800 to 500 -> offset height must be 0.
    expect(computeEffectiveKeyboardOffset(300, 800, 500)).toEqual({ visible: true, height: 0 });
    // Partial resize (200px shrunk out of 300px keyboard) -> only remaining 100px offset.
    expect(computeEffectiveKeyboardOffset(300, 800, 600)).toEqual({ visible: true, height: 100 });
    // Non-resized overlay mode (innerHeight unchanged) -> full 300px offset.
    expect(computeEffectiveKeyboardOffset(300, 800, 800)).toEqual({ visible: true, height: 300 });
    // Hidden keyboard.
    expect(computeEffectiveKeyboardOffset(0, 800, 800)).toEqual({ visible: false, height: 0 });
  });

  it('native onKeyboardChange respects adjustResize via innerHeight and deduplicates identical callbacks', async () => {
    const originalInnerHeight = window.innerHeight;
    Object.defineProperty(window, 'innerHeight', { value: 800, writable: true, configurable: true });
    const cb = vi.fn();
    const unsub = nativeBridge.onKeyboardChange(cb);
    await new Promise((r) => setTimeout(r, 10));

    // adjustResize mode: innerHeight shrinks simultaneously with keyboardWillShow.
    Object.defineProperty(window, 'innerHeight', { value: 500, writable: true, configurable: true });
    for (const fn of mockState.keyboardListeners['keyboardWillShow'] ?? []) fn({ keyboardHeight: 300 });
    for (const fn of mockState.keyboardListeners['keyboardDidShow'] ?? []) fn({ keyboardHeight: 300 });
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenLastCalledWith({ visible: true, height: 0 });

    for (const fn of mockState.keyboardListeners['keyboardWillHide'] ?? []) fn();
    expect(cb).toHaveBeenLastCalledWith({ visible: false, height: 0 });
    unsub();
    Object.defineProperty(window, 'innerHeight', { value: originalInnerHeight, writable: true, configurable: true });
  });

  it('createBackButtonHandler consumes single layer in priority order with debounce and 2s double-exit', () => {
    let now = 10_000;
    let overlay = true;
    let keyboard = true;
    let screen: 'editor' | 'library' = 'editor';
    const actions: string[] = [];
    const handler = createBackButtonHandler(() => ({
      hasOverlay: () => overlay,
      closeOverlay: () => { actions.push('closeOverlay'); overlay = false; },
      isKeyboardVisible: () => keyboard,
      hideKeyboard: () => { actions.push('hideKeyboard'); keyboard = false; },
      isInEditor: () => screen === 'editor',
      exitEditor: () => { actions.push('exitEditor'); screen = 'library'; },
      onSingleBackOnHome: () => { actions.push('toastExit'); },
      exitApp: () => { actions.push('exitApp'); },
    }), { now: () => now });

    expect(handler()).toBe(true); // closes overlay only
    now += 500;
    expect(handler()).toBe(true); // hides keyboard only (debounce window 450ms passed)
    expect(handler()).toBe(true); // immediate extra event is debounced (consumed, no extra layer)
    expect(actions).toEqual(['closeOverlay', 'hideKeyboard']);

    now += 500;
    expect(handler()).toBe(true); // leaves editor
    expect(actions[2]).toBe('exitEditor');

    now += 500;
    expect(handler()).toBe(true); // first back on home -> prompt
    now += 2100; // > 2s window expired
    expect(handler()).toBe(true); // does not exit
    now += 1000;
    expect(handler()).toBe(false); // second back within 2s -> allow exit
    expect(actions[actions.length - 1]).toBe('exitApp');
  });

  it('syncSystemBars uses dark icons for light cobalt background and light icons for dark jade background', async () => {
    await nativeBridge.syncSystemBars('cobalt');
    expect(mockState.statusBarBg).toHaveBeenCalledWith({ color: '#EBF1F8' });
    expect(mockState.statusBarStyle).toHaveBeenCalledWith({ style: 'LIGHT' });
    expect(mockState.sync).toHaveBeenCalledWith({ theme: 'cobalt' });
    await nativeBridge.syncSystemBars('jade');
    expect(mockState.sync).toHaveBeenCalledWith({ theme: 'jade' });
    expect(mockState.statusBarBg).toHaveBeenCalledWith({ color: '#0B1210' });
    expect(mockState.statusBarStyle).toHaveBeenCalledWith({ style: 'DARK' });
  });

  it('syncSystemBars degrades gracefully when the native system-bars plugin rejects', async () => {
    const rejection = Object.assign(new Error('SYSTEM_BARS_UNAVAILABLE'), { code: 'SYSTEM_BARS_UNAVAILABLE' });
    mockState.sync.mockRejectedValueOnce(rejection);
    await expect(nativeBridge.syncSystemBars('cobalt')).resolves.toBeUndefined();
    expect(mockState.statusBarBg).toHaveBeenCalledWith({ color: '#EBF1F8' });
    expect(mockState.statusBarStyle).toHaveBeenCalledWith({ style: 'LIGHT' });
  });

  it('shareFile writes to Directory.Cache and invokes Share.share on native; saveBackupToExternal persists backup', async () => {
    mockState.share.mockResolvedValue({});
    await nativeBridge.shareFile({ fileName: '测试笔记.md', mimeType: 'text/markdown', data: '# 内容' });
    expect(mockState.writeFile).toHaveBeenCalled();
    expect(mockState.share).toHaveBeenCalled();
    await nativeBridge.saveBackupToExternal({ fileName: 'backup.zip', data: new Blob(['zipdata']) });
    expect(mockState.writeFile).toHaveBeenCalledWith(expect.objectContaining({ directory: 'DATA' }));
  });

  it('onAppBackground fires on appStateChange isActive=false on native', async () => {
    const cb = vi.fn();
    const unsub = nativeBridge.onAppBackground(cb);
    await new Promise((r) => setTimeout(r, 10));
    for (const fn of mockState.appStateListeners) fn({ isActive: false });
    expect(cb).toHaveBeenCalledTimes(1);
    for (const fn of mockState.appStateListeners) fn({ isActive: true });
    expect(cb).toHaveBeenCalledTimes(1);
    unsub();
  });
});
