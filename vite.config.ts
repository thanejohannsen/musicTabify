import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// Served from https://thanejohannsen.github.io/musicTabify/ in production.
export default defineConfig({
  base: '/musicTabify/',
  plugins: [react()],
  worker: { format: 'es' },
  optimizeDeps: { exclude: ['onnxruntime-web'] },
  server: {
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
  },
})
