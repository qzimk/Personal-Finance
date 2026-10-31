// 一次性生成「EXIF 方向」夹具：同一张账单表，先在页面里转成横躺（相当于相机按某个方向拍出的一张竖图），
// 再手工塞一个只含 Orientation=6 的 EXIF APP1 段——真手机照片就是这样存「该转回来」的信息的。
// 最后在浏览器里用 createImageBitmap(blob, {imageOrientation:'from-image'}) 当场验一遍：
// 位图要转回 3000×1860 的正向才允许写盘。Node 侧的 @napi-rs/canvas 不认 EXIF，所以这步只能在浏览器做；
// 夹具提交进仓库后，tests/tools/android-ui.mjs 的照片一节拿它验 WebView 是否同样尊重方向。
import { launch } from './cdp.mjs';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, '..', 'fixtures', 'bill-photo-exif.jpg');
const S = 3;

const b = await launch('about:blank');
try {
  const dataUrl = await b.eval(() => {
    const S = 3;
    const draw = (g, W, H) => {
      g.fillStyle = '#fff'; g.fillRect(0, 0, W, H);
      g.fillStyle = '#000';
      g.font = `${30 * S}px "Microsoft YaHei", sans-serif`;
      g.fillText('招商银行交易流水', 40 * S, 60 * S);
      g.font = `${22 * S}px "Microsoft YaHei", sans-serif`;
      const right = (s, x, y) => g.fillText(s, x * S - g.measureText(s).width, y * S);
      const head = ['交易日期', '摘要', '对方户名', '支出', '收入', '余额'];
      const xs = { date: 40, memo: 230, party: 380 };
      const rights = { expense: 700, income: 830, balance: 980 };
      head.forEach((h, i) => {
        const key = ['date', 'memo', 'party', 'expense', 'income', 'balance'][i];
        if (xs[key] != null) g.fillText(h, xs[key] * S, 130 * S);
        else right(h, rights[key], 130);
      });
      const rows = [
        ['2026-05-03', '工资代发', '某某科技有限公司', '', '3,200.00', '9,200.00'],
        ['2026-05-05', '网络购物', '京东商城', '268.00', '', '8,932.00'],
        ['2026-05-20', '结息', '', '', '52.30', '8,984.30'],
        ['2026-05-26', '消费', '星巴克咖啡', '58.00', '', '8,926.30'],
      ];
      rows.forEach((r, i) => {
        const y = 180 + i * 42;
        g.fillText(r[0], xs.date * S, y * S);
        g.fillText(r[1], xs.memo * S, y * S);
        g.fillText(r[2], xs.party * S, y * S);
        if (r[3]) right(r[3], rights.expense, y);
        if (r[4]) right(r[4], rights.income, y);
        right(r[5], rights.balance, y);
      });
    };

    const W = 1000 * S, H = 620 * S;
    const a = document.createElement('canvas');
    a.width = W; a.height = H;
    draw(a.getContext('2d'), W, H);

    // 逆时针转 90°：竖图（1860×3000）。显示时按 Orientation=6 顺时针转回来，正好还原。
    // 目标像素 (bx,by) ← 源像素 (W-1-by, bx)：源行号取自 bx（必须 <H），源列号取自 W-1-by（必须 <W）——
    // 拿反过就会越界读出黑带，2026-10-30 设备套件红在「未能在照片中定位表头行」正是这份夹具本身躺了 180°。
    const aw = a.getContext('2d').getImageData(0, 0, W, H);
    const bw = H, bh = W; const b_ = document.createElement('canvas');
    b_.width = bw; b_.height = bh;
    const bd = new ImageData(new Uint8ClampedArray(bw * bh * 4), bw, bh);
    const rowBytes = W * 4;
    for (let by = 0; by < bh; by++) {
      const dst = by * bw * 4, srcCol = (W - 1 - by) * 4;
      for (let bx = 0; bx < bw; bx++) {
        const s = bx * rowBytes + srcCol, t = dst + bx * 4;
        bd.data[t] = aw.data[s]; bd.data[t + 1] = aw.data[s + 1];
        bd.data[t + 2] = aw.data[s + 2]; bd.data[t + 3] = aw.data[s + 3];
      }
    }
    b_.getContext('2d').putImageData(bd, 0, 0);
    const b64 = b_.toDataURL('image/jpeg', 0.92).split(',')[1];
    const bin = Uint8Array.from(atob(b64), ch => ch.charCodeAt(0));
    if (bin[0] !== 0xFF || bin[1] !== 0xD8) throw new Error('不是 JPEG');

    // 手写最小 EXIF：APP1 = "Exif\0\0" + TIFF(II) + IFD0 里一个 Orientation=SHORT=6（长度 0x22 含长度字段自身）
    const exif = Uint8Array.from([
      0xFF, 0xE1, 0x00, 0x22,
      0x45, 0x78, 0x69, 0x66, 0x00, 0x00,
      0x49, 0x49, 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00,
      0x01, 0x00,
      0x12, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00, 0x06, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00,
    ]);
    const withExif = new Uint8Array(2 + exif.length + bin.length - 2);
    withExif.set(bin.subarray(0, 2));
    withExif.set(exif, 2);
    withExif.set(bin.subarray(2), 2 + exif.length);

    // 当场自验：按 EXIF 方向解码，位图必须转回正向（3000×1860）。
    // 只查「标题区有墨」不够——整张躺 180° 时左侧也能扫到墨（原本在右的金额列翻到了左边），
    // 2026-10-30 的坏夹具就是这么混过去的。所以要四个方向各钉一处。
    return createImageBitmap(new Blob([withExif], { type: 'image/jpeg' }), { imageOrientation: 'from-image' })
      .then(bmp => {
        if (bmp.width !== W || bmp.height !== H) throw new Error(`EXIF 未生效：${bmp.width}×${bmp.height}`);
        const c = document.createElement('canvas');
        c.width = W; c.height = H;
        const g = c.getContext('2d');
        g.drawImage(bmp, 0, 0);
        const ink = (x, y, w, h) => {
          const d = g.getImageData(x * S, y * S, w * S, h * S).data;
          let n = 0;
          for (let i = 0; i < d.length; i += 4) if (d[i] < 100) n++;
          return n;
        };
        const titleInk = ink(40, 40, 200, 30);
        if (titleInk < 50) throw new Error(`标题区没有墨迹（dark=${titleInk}），旋转方向不对`);
        // 正向下表格只到 y≈310，右下大片是白；躺 180° 时标题会正好落在那里
        const flippedInk = ink(550, 480, 450, 140);
        if (flippedInk > 200) throw new Error(`右下角有 ${flippedInk} 个墨点，整张躺了 180°`);
        // 金额列只在右侧：躺 180° 会跑到左边，纵向位置也换了
        const amountInk = ink(700, 170, 300, 160);
        if (amountInk < 200) throw new Error(`右侧金额列没有墨迹（dark=${amountInk}），方向不对`);
        // 四条边都必须留白：越界读出的黑带会在这里露馅。字从 x≈40、y≈35 起，最右的金额止于 x=980，
        // 所以这几条窄带在正向图里本来就该全白
        const edges = { 上: [0, 0, 1000, 18], 下: [0, 602, 1000, 18], 左: [0, 18, 18, 584], 右: [984, 18, 16, 584] };
        for (const [name, box] of Object.entries(edges)) {
          const n = ink(...box);
          if (n > 20) throw new Error(`${name}边有 ${n} 个墨点，旋转越界读出了黑带`);
        }
        bmp.close();
        let s = '';
        const chunk = 0x8000;
        for (let i = 0; i < withExif.length; i += chunk) {
          s += String.fromCharCode.apply(null, withExif.subarray(i, Math.min(i + chunk, withExif.length)));
        }
        return 'data:image/jpeg;base64,' + btoa(s);
      });
  });
  writeFileSync(OUT, Buffer.from(dataUrl.split(',')[1], 'base64'));
  console.log(`EXIF 照片夹具已生成：${OUT}（1860×3000 存放，Orientation=6，显示为 3000×1860）`);
} finally { b.close(); }
