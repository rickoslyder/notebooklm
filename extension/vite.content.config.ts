import { defineConfig } from 'vite';
import { resolve } from 'path';

// Dedicated classic-script IIFE build for Chrome MV3 content_scripts.
// MV3 loads content_scripts as classic scripts (not ES modules), so the bundle
// MUST inline all shared dependencies with zero top-level import/export statements.
export default defineConfig({
  base: './',
  build: {
    outDir: 'dist',
    emptyOutDir: false,
    cssCodeSplit: false,
    rollupOptions: {
      input: resolve(__dirname, 'src/content/index.ts'),
      output: {
        format: 'iife',
        name: 'NotebookLMWebImporterContent',
        inlineDynamicImports: true,
        entryFileNames: 'assets/content.js',
        assetFileNames: (assetInfo) => {
          if (assetInfo.name && assetInfo.name.endsWith('.css')) {
            return 'assets/content.css';
          }
          return 'assets/[name].[ext]';
        },
      },
    },
  },
  publicDir: false,
});
