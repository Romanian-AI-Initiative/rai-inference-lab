import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { PREVIEW_SECURITY_HEADERS } from './vite.headers.ts'

// Local gateway proxy: keeps browser requests same-origin against the
// loopback-only gateway (127.0.0.1:8787) in dev and preview.
const gatewayProxy = {
  '/api': {
    target: 'http://127.0.0.1:8787',
    changeOrigin: false,
  },
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: gatewayProxy,
  },
  preview: {
    proxy: gatewayProxy,
    headers: PREVIEW_SECURITY_HEADERS,
  },
})
