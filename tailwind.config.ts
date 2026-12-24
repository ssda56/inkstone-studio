import type { Config } from 'tailwindcss';

const config: Config = {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        desk: 'var(--desk)',
        paper: 'var(--paper)',
        ink: 'var(--ink)',
        'ink-2': 'var(--ink-2)',
        'ink-3': 'var(--ink-3)',
        tint: 'var(--tint)',
        'tint-soft': 'var(--tint-soft)',
        seal: 'var(--seal)',
        rule: 'var(--rule)',
        wash: 'var(--wash)',
      },
      fontFamily: {
        display: ['var(--font-display)'],
        reading: ['var(--font-reading)'],
        ui: ['var(--font-ui)'],
        mono: ['var(--font-mono)'],
      },
    },
  },
  plugins: [],
};

export default config;
