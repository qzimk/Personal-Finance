// Node 侧视觉通道注入（测试用）：直接调生产宿主 hosts/node.js 的 install()。
// 不在测试里另写一份引擎/渲染器/解码器——两份装配一旦漂移，就会出现「测试全绿、装到设备上读不出」，
// 而这条通道恰恰只能靠真引擎验。
import { install } from '../../hosts/node.js';
import { setUnrarWasm, setCMapUrl } from '../../core/scan.js';

export function installNodeOcr() {
  install({ setUnrarWasm, setCMapUrl });
}
