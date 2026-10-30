// 第三方静态资源清单：前端用 /vendor/<name> 引用，宿主各自把它映射到 node_modules 里的真实文件。
// Express 壳按此表注册路由，Vite 插件按此表在 dev 时代理、build 时拷贝到 dist/vendor/，
// 浏览器内核生成快照时也按同名取文本——三处共用一张表，避免各写一份路径。
export const VENDOR = {
  'echarts.min.js': 'echarts/dist/echarts.min.js',
  'chart.umd.js': 'chart.js/dist/chart.umd.js',
  'd3.min.js': 'd3/dist/d3.min.js',
  'pdf.worker.mjs': 'pdfjs-dist/legacy/build/pdf.worker.mjs',
  'unrar.wasm': 'node-unrar-js/dist/js/unrar.wasm',
};

// pdf.js 解析 CJK PDF 需要的字形映射目录（约 170 个 .bcmap），整目录随包提供
export const CMAPS_DIR = 'pdfjs-dist/cmaps';
export const vendorUrl = name => `/vendor/${name}`;
