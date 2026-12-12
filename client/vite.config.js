import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Headers de seguridad del front. La API ya los manda con helmet; estos cubren
// la app (index.html y los assets). Si se sirve con Nginx, van en su config.
const headersSeguridad = {
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
}

// CSP solo para el build (vite preview / producción): en desarrollo el HMR de
// Vite inyecta scripts inline y la rompería. Las imágenes del catálogo pueden
// venir de cualquier https; la API va por el mismo origen (/api).
const csp = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: blob: https:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ')

const proxyApi = {
  '/api': {
    target: 'http://localhost:3000',
    changeOrigin: true,
  },
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  preview: {
    headers: { ...headersSeguridad, 'Content-Security-Policy': csp },
    proxy: proxyApi,
  },
  server: {
    headers: headersSeguridad,
    proxy: {
      '/api': {
        target: 'http://localhost:3000',
        changeOrigin: true,
      },
    },
  },
})
