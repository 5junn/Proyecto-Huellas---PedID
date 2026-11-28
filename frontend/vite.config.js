import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'

export default defineConfig(({ mode }) => {
  const { VITE_API_URL } = loadEnv(mode, process.cwd(), 'VITE_')
  const apiOrigin = (VITE_API_URL?.trim() || 'http://127.0.0.1:4000').replace(/\/+$/, '').replace(/\/api$/, '')

  return {
    plugins: [react()],
    server: {
      host: true,
      port: 5173,
      proxy: { '/api': { target: apiOrigin, changeOrigin: true } },
    },
  }
})
