/**
 * PGS（Blu-ray 图形字幕，MKV 里的 S_HDMV/PGS）解码：一个显示集 → RGBA 位图。
 * 零依赖，浏览器与 Node 共用（player.js 叠加显示；测试脚本在 Node 里出图校验）。
 *
 * 显示集 = 若干段：PCS（合成：画布尺寸 + 各对象的摆放/裁剪）、WDS（窗口，渲染用不到）、
 * PDS（调色板）、ODS（对象位图，行程编码）、END（80）。段头 = 类型(1) + 长度(2)。
 * 位图是整幅画面坐标（通常 1920×1080），由上层随视频画面等比缩放。
 *
 * 字段布局以 FFmpeg libavcodec/pgssubdec.c 为准：
 *   PDS：调色板号(1) 版本(1) + 若干 [颜色号, Y, Cr, Cb, 透明度]
 *   ODS：对象号(2) 版本(1) 序列描述(1)，首段再带 [长度(3，含宽高 4 字节) 宽(2) 高(2)]
 *   PCS：宽(2) 高(2) 帧率(1) 合成号(2) 状态(1) 调色板更新(1) 调色板号(1) 对象数(1)
 *        + 每对象 [对象号(2) 窗口号(1) 标志(1：0x80 裁剪 / 0x40 强制) x(2) y(2) (裁剪 x y w h)]
 *
 * 每个块通常就是一个完整的显示集；「清屏」是只含空合成（0 个对象）的显示集。
 * 同一 epoch 内调色板/对象可跨显示集复用（如调色板更新），epoch 起点处清空。
 */

const SEG_PDS = 0x14, SEG_ODS = 0x15, SEG_PCS = 0x16, SEG_END = 0x80;
const MAX_OBJECT_PIXELS = 4096 * 2176;   // 位图尺寸合理性上限（超 4K 一线即判非法，防畸形数据触发巨量分配）

const u8 = (b, p) => b[p];
const u16 = (b, p) => (b[p] << 8) | b[p + 1];

// 只读 PCS 段：判断一个块是「显示」还是「清屏」、画布多大、是否自带位图（不解位图）。
// hasData=false 的是「调色板更新」之类的显示集：复用上一显示集的对象，解码时要先把前一块喂给解码器
export function pgsBlockInfo(block) {
  let p = 0;
  let info = null;
  let hasData = false;
  while (p + 3 <= block.length) {
    const type = u8(block, p), size = u16(block, p + 1), start = p + 3;
    if (size === 0xffff) break;
    if (type === SEG_PCS && !info) {
      if (size < 11) return null;
      info = { width: u16(block, start), height: u16(block, start + 2), count: u8(block, start + 10) };
    } else if (type === SEG_ODS && (size < 4 || (start + 4 <= block.length && (u8(block, start + 3) & 0x80)))) {
      hasData = true;   // 带首段 ODS（含宽高与位图）
    }
    if (type === SEG_END) break;
    p = start + size;
  }
  if (info) info.hasData = hasData;
  return info;
}

function parsePcs(b) {
  if (b.length < 11) return null;
  const n = u8(b, 10);
  const objs = [];
  let p = 11;
  for (let i = 0; i < n; i++) {
    if (p + 8 > b.length) break;
    const flags = u8(b, p + 3);
    const o = { id: u16(b, p), x: u16(b, p + 4), y: u16(b, p + 6), forced: (flags & 0x40) !== 0, crop: null };
    p += 8;
    if (flags & 0x80) {
      if (p + 8 > b.length) break;
      o.crop = { x: u16(b, p), y: u16(b, p + 2), w: u16(b, p + 4), h: u16(b, p + 6) };
      p += 8;
    }
    objs.push(o);
  }
  return {
    width: u16(b, 0), height: u16(b, 2), number: u16(b, 5), state: u8(b, 7) >> 6,
    paletteUpdate: (u8(b, 8) & 0x80) !== 0, paletteId: u8(b, 9), objects: objs,
  };
}

// PGS 行程编码（按行书写，行尾有标记）：
//   非 0 字节 = 该颜色的 1 个像素
//   00 flags：长度 = flags & 0x3f；flags & 0x40 → 其后再跟 8 位（合成 14 位长度）；
//             flags & 0x80 → 其后再跟 1 字节颜色，否则颜色为 0（透明）
//   00 00    = 行结束标记（像素按行连续填充，直接继续即可）
function rleDecode(data, w, h) {
  const n = w * h;
  const out = new Uint8Array(n);
  let p = 0, i = 0;
  while (i < n && p < data.length) {
    let c = data[p++], run = 1;
    if (c === 0) {
      if (p >= data.length) break;
      const flags = data[p++];
      run = flags & 0x3f;
      if (flags & 0x40) {
        if (p >= data.length) break;
        run = (run << 8) | data[p++];
      }
      if (flags & 0x80) {
        if (p >= data.length) break;
        c = data[p++];
      }
    }
    if (run === 0) continue;   // 行结束标记
    if (run > n - i) run = n - i;
    out.fill(c, i, i + run);
    i += run;
  }
  return out;
}

// 调色板 → RGB 查找表（每条调色板算一次，避免逐像素浮点运算）
// YCbCr（BT.709 窄范围，蓝光规格）→ RGB。字幕以白/灰为主，矩阵差异只影响彩色描边
function buildLut(pal) {
  const lut = new Uint8Array(1024);
  for (let e = 0; e < 256; e++) {
    if (pal[e * 4 + 3] === 0) continue;
    const yy = 1.164 * (pal[e * 4] - 16);
    const cr = pal[e * 4 + 1] - 128, cb = pal[e * 4 + 2] - 128;
    lut[e * 4] = Math.max(0, Math.min(255, Math.round(yy + 1.793 * cr)));
    lut[e * 4 + 1] = Math.max(0, Math.min(255, Math.round(yy - 0.213 * cb - 0.533 * cr)));
    lut[e * 4 + 2] = Math.max(0, Math.min(255, Math.round(yy + 2.112 * cb)));
    lut[e * 4 + 3] = pal[e * 4 + 3];
  }
  return lut;
}

// 索引位图 + 调色板 → 裁剪后的 RGBA（透明处保持 0）
function toRgba(idx, w, h, crop, lut) {
  let x0 = 0, y0 = 0, cw = w, ch = h;
  if (crop) {
    x0 = Math.min(w, crop.x); y0 = Math.min(h, crop.y);
    cw = Math.max(0, Math.min(w - x0, crop.w)); ch = Math.max(0, Math.min(h - y0, crop.h));
  }
  const rgba = new Uint8ClampedArray(cw * ch * 4);
  let o = 0;
  for (let y = 0; y < ch; y++) {
    let s = (y0 + y) * w + x0;
    for (let x = 0; x < cw; x++, o += 4, s++) {
      const k = idx[s] * 4;
      if (lut[k + 3] === 0) continue;
      rgba[o] = lut[k]; rgba[o + 1] = lut[k + 1]; rgba[o + 2] = lut[k + 2]; rgba[o + 3] = lut[k + 3];
    }
  }
  return { rgba, width: cw, height: ch };
}

export class PgsDecoder {
  constructor() {
    this.palettes = new Map();   // paletteId → Uint8Array(1024)：Y, Cr, Cb, T（下标即颜色号）
    this.objects = new Map();    // objectId → { width, height, parts:[Uint8Array] }
  }

  /** 解一个块（一个显示集）。返回 null = 清屏 / 无法解析；否则 { width, height, forced, objects:[{ x, y, width, height, rgba }] } */
  decode(block) {
    let p = 0;
    let pcs = null;
    const palettes = [];
    const objects = [];
    const partial = new Map();
    while (p + 3 <= block.length) {
      const type = u8(block, p), size = u16(block, p + 1), start = p + 3;
      if (size === 0xffff) break;
      const end = Math.min(block.length, start + size);
      const seg = block.subarray(start, end);
      if (type === SEG_PCS) {
        if (!pcs) pcs = parsePcs(seg);
      } else if (type === SEG_PDS) {
        if (seg.length >= 2) {
          const pal = new Uint8Array(1024);
          for (let q = 2; q + 5 <= seg.length; q += 5) {
            const c = seg[q] * 4;   // [颜色号, Y, Cr, Cb, 透明度]
            pal[c] = seg[q + 1]; pal[c + 1] = seg[q + 2]; pal[c + 2] = seg[q + 3]; pal[c + 3] = seg[q + 4];
          }
          palettes.push({ id: seg[0], pal });
        }
      } else if (type === SEG_ODS) {
        if (seg.length >= 4) {
          const id = u16(seg, 0), seq = seg[3];
          if (seq & 0x80) partial.set(id, { width: u16(seg, 7), height: u16(seg, 9), parts: [seg.subarray(11)] });
          else if (partial.has(id)) partial.get(id).parts.push(seg.subarray(4));
          if (seq & 0x40) {
            const o = partial.get(id);
            if (o) objects.push({ id, width: o.width, height: o.height, data: o.parts.length === 1 ? o.parts[0] : concat(o.parts) });
            partial.delete(id);
          }
        }
      } else if (type === SEG_END) {
        break;
      }
      p = start + size;
    }
    if (!pcs) return null;
    // epoch 起点/切换（状态非「正常」）：此前 epoch 的调色板与对象不再有效
    if (pcs.state !== 0) { this.palettes.clear(); this.objects.clear(); }
    for (const { id, pal } of palettes) this.palettes.set(id, pal);
    for (const o of objects) {
      if (o.width && o.height && o.width <= pcs.width && o.height <= pcs.height && o.width * o.height <= MAX_OBJECT_PIXELS) this.objects.set(o.id, o);
    }
    if (!pcs.objects.length) return null;   // 清屏
    const pal = this.palettes.get(pcs.paletteId);
    if (!pal) return null;
    const lut = buildLut(pal);
    const out = [];
    let forced = true;
    for (const po of pcs.objects) {
      const obj = this.objects.get(po.id);
      if (!obj) { forced = false; continue; }
      const idx = rleDecode(obj.data, obj.width, obj.height);
      const bmp = toRgba(idx, obj.width, obj.height, po.crop, lut);
      out.push({ x: po.x, y: po.y, width: bmp.width, height: bmp.height, rgba: bmp.rgba });
      if (!po.forced) forced = false;
    }
    if (!out.length) return null;
    return { width: pcs.width, height: pcs.height, forced, objects: out };
  }
}

function concat(parts) {
  let n = 0;
  for (const b of parts) n += b.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const b of parts) { out.set(b, o); o += b.length; }
  return out;
}
