import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

const env = (globalThis as any).process?.env ?? {};
const apiTarget = env.VITE_API_PROXY_TARGET || 'http://127.0.0.1:18080';
const wsTarget = env.VITE_WS_PROXY_TARGET || 'ws://127.0.0.1:18080';

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [vue()],
  server: {
    port: 3000,
    host: '0.0.0.0',
    proxy: {
      '/api': apiTarget,
      '/ws': { target: wsTarget, ws: true },
    },
  },
  test: {
    environment: 'node',
  },
} as any);
