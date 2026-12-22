// 外部环境的类型声明：三方图表库是 <script> 全局变量（离线随包分发，不经过打包），
// 快照与 Tauri 的内建全局由宿主注入。类型只声明到「有这个全局」，具体形状交给各库自己。
declare const echarts: any;
declare const Chart: any;
declare const d3: any;

// DOM 访问的放宽集中在这一处，而不是在几百个调用点上逐个断言：
// 代码里大量 `$('#x')`/`e.target.closest(...)` 取到的元素当场就要读 dataset / style / onclick，
// 逐个 as any 只会把类型噪声铺满业务代码。真正的类型边界在 state.ts（Txn / Panel / StateInfo）。
interface Element {
  style: any;
  dataset: any;
  onclick: any;
  onchange: any;
  oninput: any;
  value: any;
  checked: any;
  disabled: any;
  files: any;
  options: any;
  selectedOptions: any;
  title: any;
  scrollIntoView(arg?: any): void;
}
interface EventTarget {
  closest(sel: string): any;
  value: any;
  checked: any;
  files: any;
  dataset: any;
}
interface Window {
  /** 快照文件内联的数据：有它即只读模式 */
  __SNAPSHOT__?: any;
  /** Tauri 2 注入的内部量：有它即桌面/移动壳 */
  __TAURI_INTERNALS__?: any;
  /** 发布测试桥：几何探针要读的纯函数与配置 */
  __pfProbe?: any;
}
