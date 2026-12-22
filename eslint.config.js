import js from '@eslint/js';
import tseslint from 'typescript-eslint';

// 静态检查只做「能立刻抓住真问题」的那一档：
// 未使用的变量（曾经有个 editWmodeStored 只写不读，人工 review 三年没发现）、
// 未定义的全局、重复声明、不可达代码。风格交给 Prettier，不在这里争。
export default [
  {
    ignores: ['node_modules/**', 'dist/**', 'public/vendor/**', 'public/app.js', 'tests/tools/out/**', 'src-tauri/**', 'artifacts/**', 'data/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['web/**/*.ts'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        window: 'readonly', document: 'readonly', localStorage: 'readonly', navigator: 'readonly',
        location: 'readonly', fetch: 'readonly', console: 'readonly', setTimeout: 'readonly',
        clearTimeout: 'readonly', setInterval: 'readonly', clearInterval: 'readonly',
        requestAnimationFrame: 'readonly', cancelAnimationFrame: 'readonly', getComputedStyle: 'readonly',
        ResizeObserver: 'readonly', MutationObserver: 'readonly', NodeFilter: 'readonly',
        AbortController: 'readonly', Blob: 'readonly', URL: 'readonly', URLSearchParams: 'readonly',
        File: 'readonly', FormData: 'readonly', TextEncoder: 'readonly', TextDecoder: 'readonly',
        CustomEvent: 'readonly', Event: 'readonly', KeyboardEvent: 'readonly', DragEvent: 'readonly',
        echarts: 'readonly', Chart: 'readonly', d3: 'readonly', structuredClone: 'readonly',
        crypto: 'readonly', performance: 'readonly', devicePixelRatio: 'readonly', innerWidth: 'readonly',
        innerHeight: 'readonly', matchMedia: 'readonly',
      },
    },
    rules: {
      // 类型层已经报了未使用（tsc noUnusedLocals），这里只补「赋值了但从未读」的语义告警
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { args: 'none', varsIgnorePattern: '^_', caughtErrors: 'none' }],
      // 这批代码是「先用起来再收紧类型」的迁移成果，显式 any 是过渡手段，不当作错误
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-expressions': 'off',
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-constant-condition': ['error', { checkLoops: false }],
      'prefer-const': 'off',
      eqeqeq: 'off',
      // 下面几条是 ESLint 10 新默认里偏风格的一档：在既有解析器代码里大量误报（正则里的 \- \/ 转义、
      // 表格文本里的全角空格、catch 后抛业务错误没挂 cause），改它们只会制造噪音，不抓真问题
      'no-useless-escape': 'off',
      'no-irregular-whitespace': 'off',
      'preserve-caught-error': 'off',
    },
  },
  {
    files: ['core/**/*.js', 'hosts/**/*.js', 'public/src/**/*.js', 'server/**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        window: 'readonly', document: 'readonly', localStorage: 'readonly', navigator: 'readonly',
        console: 'readonly', fetch: 'readonly', process: 'readonly', Buffer: 'readonly',
        setTimeout: 'readonly', clearTimeout: 'readonly', URL: 'readonly', TextEncoder: 'readonly',
        TextDecoder: 'readonly', AbortController: 'readonly', Blob: 'readonly', File: 'readonly',
        FormData: 'readonly', performance: 'readonly', structuredClone: 'readonly',
        echarts: 'readonly', Chart: 'readonly', d3: 'readonly', getComputedStyle: 'readonly',
        ResizeObserver: 'readonly', MutationObserver: 'readonly', NodeFilter: 'readonly',
        requestAnimationFrame: 'readonly', location: 'readonly', devicePixelRatio: 'readonly',
        innerWidth: 'readonly', innerHeight: 'readonly', __dirname: 'readonly', globalThis: 'readonly',
        indexedDB: 'readonly', createImageBitmap: 'readonly', OffscreenCanvas: 'readonly',
      },
    },
    rules: {
      // JS 侧用基础规则即可：TypeScript 版规则会把 Express 的 (req, res) 签名当未使用参数报错
      'no-unused-vars': ['error', { args: 'none', varsIgnorePattern: '^_', caughtErrors: 'none' }],
      '@typescript-eslint/no-unused-vars': 'off',
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-constant-condition': ['error', { checkLoops: false }],
      'prefer-const': 'off',
      eqeqeq: 'off',
      'no-useless-escape': 'off',
      'no-irregular-whitespace': 'off',
      'preserve-caught-error': 'off',
    },
  },
];
