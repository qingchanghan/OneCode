import { resolve } from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

/**
 * Builds the shared React + TS UI as a standalone HTTPS PWA bundle
 * (`index.html`, `mobile.js`, `mobile.css`) directly into `mobile/pwa/`
 * served by `mobile/relay.py` on `https://relay.paullab.online/`.
 */
export default defineConfig({
  root: resolve(__dirname, 'src/renderer'),
  base: '/',
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@renderer': resolve(__dirname, 'src/renderer'),
      '@shared': resolve(__dirname, 'src/shared')
    }
  },
  build: {
    outDir: resolve(__dirname, '../mobile/pwa'),
    emptyOutDir: true,
    assetsInlineLimit: 120_000,
    cssCodeSplit: false,
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
        entryFileNames: 'mobile.js',
        chunkFileNames: 'mobile-[name].js',
        assetFileNames: (asset) => (asset.name?.endsWith('.css') ? 'mobile.css' : '[name][extname]')
      }
    }
  }
})
