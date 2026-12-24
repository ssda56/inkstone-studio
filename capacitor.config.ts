import type { CapacitorConfig } from '@capacitor/cli';

/**
 * Release builds MUST NOT configure server.url so the APK runs 100% offline.
 */
const config: CapacitorConfig = {
  appId: 'com.inkstone.mobile',
  appName: 'Inkstone',
  webDir: 'dist',
  android: {
    backgroundColor: '#EBF1F8',
    allowMixedContent: false,
  },
  plugins: {
    Keyboard: {
      resize: 'native',
      resizeOnFullScreen: true,
    },
    StatusBar: {
      overlaysWebView: false,
      style: 'LIGHT',
      backgroundColor: '#EBF1F8',
    },
  },
};

export default config;
