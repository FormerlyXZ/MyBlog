/**
 * 封面取色 → 毛玻璃底色
 * ============================================================
 * 音乐页那一整块玻璃（.mu-glass）和左下角迷你碟片的小窗（.mp-panel）
 * 用的是同一套变量：
 *
 *   --mu-hue    色相，用来把 daisyUI 的 --bc/--b1/--p 就地换成同色系
 *   --mu-base   玻璃底色（很深，约 15% 亮度）
 *   --mu-base2  渐变另一端（更深）
 *   --mu-glow   左上那团光
 *   --mu-glow2  右下那团光
 *
 *   --mu-flow   竖屏底部流光的两组 RGB 和最大不透明度（0–255）
 *
 * 两边共用同一份取色逻辑，换歌时小窗和音乐页的玻璃会是同一个颜色。
 * ============================================================
 */

import { corsMediaUrl } from '../utils/media';

export interface Palette {
  hue: number;
  base: string;
  base2: string;
  glow: string;
  glow2: string;
  flow: string;
}

export const FALLBACK_PALETTE: Palette = {
  hue: 265,
  base: '28 30 38',
  base2: '16 17 22',
  glow: '96 100 118',
  glow2: '58 64 82',
  flow: '255 255 255 255 255 255 48',
};

/** 取过的封面记下来，同一张图不重复画 canvas */
const paletteCache = new Map<string, Palette | null>();

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function rgbToHue(r: number, g: number, b: number, max: number, min: number): number | null {
  if (max === min) return null;
  const d = max - min;
  let h: number;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return ((h * 60) + 360) % 360;
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let rgb: [number, number, number];
  if (hp < 1) rgb = [c, x, 0];
  else if (hp < 2) rgb = [x, c, 0];
  else if (hp < 3) rgb = [0, c, x];
  else if (hp < 4) rgb = [0, x, c];
  else if (hp < 5) rgb = [x, 0, c];
  else rgb = [c, 0, x];
  const m = l - c / 2;
  return [
    Math.round((rgb[0] + m) * 255),
    Math.round((rgb[1] + m) * 255),
    Math.round((rgb[2] + m) * 255),
  ];
}

const cssRgb = (rgb: [number, number, number]): string => `${rgb[0]} ${rgb[1]} ${rgb[2]}`;

/** 流光沿用玻璃色相，亮度跟随贴近控制区的封面下半部。 */
function flowColors(hue: number, chroma: number, colorShare: number, light: number): string {
  // 大面积淡彩和白底上的小块鲜色都能着色，忽略近灰色偏和零星杂点。
  const broad = (chroma - 0.025) / 0.10;
  const accent = (colorShare - 0.01) / 0.36;
  const strength = Math.sqrt(clamp(Math.max(broad, accent), 0, 1));
  const white = (0.19 + light * 0.12) * (1 - strength);
  // 绿向青色过渡，暖色向浅金过渡。蓝紫保留同色调，降低彩度与亮度。
  const green = clamp(1 - Math.abs(hue - 145) / 65, 0, 1);
  const cool = clamp((80 - Math.abs(hue - 250)) / 40, 0, 1);
  const towardGold = clamp(((50 - hue + 540) % 360) - 180, -26, 26);
  const shift = towardGold * (1 - cool) + 60 * green;
  const sat = 0.46 + 0.12 * green - 0.22 * cool;
  const l = 0.5 + 0.14 * light;
  const primary = hslToRgb(hue, sat, l);
  const secondary = hslToRgb(hue + shift, sat * (0.68 + 0.2 * (1 - strength)), l + 0.03);

  // 分别计算白光和彩光的贡献，避免低彩度封面被重复稀释。
  const tint = (0.56 + 0.09 * green - 0.08 * cool) * strength;
  const opacity = white + tint;
  const colors = [...primary, ...secondary].map(c => Math.round((255 * white + c * tint) / opacity));
  return [...colors, Math.round(opacity * 255)].join(' ');
}

/**
 * 从封面缩略图里取一组颜色。
 *
 * 权重 = 饱和度^1.4 ×（1 - 亮度×0.55）：
 * 浅色 / 灰白色封面里那些深色、饱和的块会被放大，
 * 所以「白色封面 + 一点深蓝」也能调出一块够深、够有颜色的玻璃。
 * 色相用圆周平均取，避免 350° 和 10° 平均成 180°。
 */
function sampleCover(img: HTMLImageElement): Palette | null {
  const N = 28;
  const canvas = document.createElement('canvas');
  canvas.width = N;
  canvas.height = N;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0, N, N);

  let data: Uint8ClampedArray;
  try {
    data = ctx.getImageData(0, 0, N, N).data;
  } catch {
    return null; // 跨域图片画不进 canvas
  }

  let weight = 0;
  let satSum = 0;
  let sinSum = 0;
  let cosSum = 0;
  let pixels = 0;
  let chroma = 0;
  let colorCoverage = 0;
  let lowerLight = 0;
  let lowerPixels = 0;

  for (let i = 0; i < data.length; i += 4) {
    if ((data[i + 3] ?? 0) < 128) continue;
    const r = (data[i] ?? 0) / 255;
    const g = (data[i + 1] ?? 0) / 255;
    const b = (data[i + 2] ?? 0) / 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const l = (max + min) / 2;
    // 等权统计可见色差，限制小面积彩色文字和近黑像素对流光的影响。
    pixels++;
    chroma += Math.min(0.32, max - min);
    // 柔和地统计明显带色的面积，避免压缩或缩放的微小差异改变配色。
    colorCoverage += clamp((max - min - 0.06) / 0.09, 0, 1);
    if (i >= data.length / 2) {
      lowerLight += 0.2126 * r + 0.7152 * g + 0.0722 * b;
      lowerPixels++;
    }
    const s = max === min ? 0 : l > 0.5 ? (max - min) / (2 - max - min) : (max - min) / (max + min);

    const w = s ** 1.4 * (1 - l * 0.55) + 0.003;
    weight += w;
    satSum += s * w;

    const hue = rgbToHue(r, g, b, max, min);
    if (hue !== null) {
      const hw = w * s;
      sinSum += Math.sin((hue * Math.PI) / 180) * hw;
      cosSum += Math.cos((hue * Math.PI) / 180) * hw;
    }
  }

  if (!weight) return null;

  const avgSat = satSum / weight;
  const hue = sinSum || cosSum ? (((Math.atan2(sinSum, cosSum) * 180) / Math.PI) + 360) % 360 : 265;
  // 玻璃底色要「有颜色但很沉」：彩度封顶，亮度压到 15% 左右，
  // 这样白字永远是白的，而且不管封面多花哨都不会变成一块糖果色。
  const sat = clamp(avgSat * 1.05 + 0.08, 0.12, 0.28);

  return {
    hue: Math.round(hue),
    base: cssRgb(hslToRgb(hue, sat, 0.145)),
    base2: cssRgb(hslToRgb(hue, sat * 0.9, 0.09)),
    glow: cssRgb(hslToRgb(hue, Math.min(0.5, sat + 0.12), 0.34)),
    glow2: cssRgb(hslToRgb((hue + 38) % 360, sat * 0.85, 0.28)),
    flow: flowColors(hue, chroma / pixels, colorCoverage / pixels, lowerLight / Math.max(1, lowerPixels)),
  };
}

function writePalette(el: HTMLElement, palette: Palette | null): void {
  const p = palette ?? FALLBACK_PALETTE;
  const style = el.style;
  style.setProperty('--mu-hue', String(p.hue));
  style.setProperty('--mu-base', p.base);
  style.setProperty('--mu-base2', p.base2);
  style.setProperty('--mu-glow', p.glow);
  style.setProperty('--mu-glow2', p.glow2);
  style.setProperty('--mu-flow', p.flow);
}

/**
 * 把某个封面转成玻璃底色，写到 el 的行内样式上。
 *
 * 每次都调用没关系：地址没变就直接返回（迷你小窗跟着 tick 每帧刷，
 * 这里是一行字符串比较）。图片是异步解码的，所以用 dataset 记住
 * 「这张元素现在要哪个封面」，慢一步的旧回调不会覆盖新颜色。
 */
export function applyCoverPalette(el: HTMLElement, url: string): void {
  if (el.dataset.paletteUrl === url) return;
  el.dataset.paletteUrl = url;

  if (!url) {
    writePalette(el, null);
    return;
  }

  const cached = paletteCache.get(url);
  if (cached !== undefined) {
    writePalette(el, cached);
    return;
  }

  const img = new Image();
  img.decoding = 'async';
  if (/^https?:\/\//i.test(url)) img.crossOrigin = 'anonymous';
  img.onload = () => {
    let palette: Palette | null = null;
    try {
      palette = sampleCover(img);
    } catch {
      palette = null;
    }
    paletteCache.set(url, palette);
    if (el.dataset.paletteUrl === url) writePalette(el, palette);
  };
  img.onerror = () => {
    paletteCache.set(url, null);
    if (el.dataset.paletteUrl === url) writePalette(el, null);
  };
  img.src = corsMediaUrl(url);
}
