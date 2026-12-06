import { defineConfig } from 'vite'

export default defineConfig({
  base: './',
  server: { fs: { strict: true, deny: ['**/.env*', '**/.git/**'] } },
  build: { sourcemap: false, target: 'es2022', modulePreload: { polyfill: false }, assetsInlineLimit: 0 },
})
