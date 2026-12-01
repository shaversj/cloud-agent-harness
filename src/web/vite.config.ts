import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

export default defineConfig({
  build: {
    outDir: 'dist/web',
    rolldownOptions: {
      checks: { moduleLevelDirective: false },
    },
    lib: {
      entry: fileURLToPath(new URL('./conversation.tsx', import.meta.url)),
      formats: ['es'],
      fileName: () => 'conversation.js',
    },
  },
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
})
