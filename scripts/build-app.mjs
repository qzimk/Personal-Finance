// 只构建前端那一个文件：web/*.ts → public/app.js（IIFE、单文件、不压缩）。
// 为什么不换文件名或拆 chunk：快照内联按 index.html 里的 <script src="app.js"> 定位，
// 换名字/哈希/多文件都会让离线快照打不开；IIFE 是为了双击 file:// 也能跑。
import path from 'node:path';
import { build } from 'vite';

const ROOT = path.resolve(import.meta.dirname, '..');

await build({
  root: ROOT,
  configFile: false,
  logLevel: 'warn',
  publicDir: false,
  build: {
    outDir: 'public',
    emptyOutDir: false,
    minify: false,
    target: 'es2020',
    lib: {
      entry: path.join(ROOT, 'web', 'main.ts'),
      name: 'PFApp',
      formats: ['iife'],
      fileName: () => 'app.js',
    },
    rollupOptions: { output: { inlineDynamicImports: true, entryFileNames: 'app.js' } },
  },
});

console.log('web/*.ts → public/app.js');
