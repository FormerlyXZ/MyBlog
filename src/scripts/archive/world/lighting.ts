/**
 * 六档光照的运行时版本（Blender 侧真值表见 assets-src/archive/tools/p5_light.py §20）。
 *
 * 单位约定：
 *   - 颜色都是 sRGB hex，和 p5_light.PRESETS 一一对应；
 *   - sunAz 是 three 空间的方位角（0 = +x，逆时针），以「黄昏」为基准平移；
 *   - 雾用线性 THREE.Fog：近处不糊、远处才起雾（06 §34.1）。远山推到 1–4km 后，
 *     fogFar 必须跟着放大，否则山会被雾整片吃掉。
 */
import * as THREE from 'three';

export type TimeKey = 'dawn' | 'morning' | 'noon' | 'dusk' | 'blue' | 'night';

export interface TimePreset {
  key: TimeKey;
  label: string;
  sunAz: number;
  sunEl: number;
  sun: number;
  sunW: number;
  top: number;
  hor: number;
  glow: number;
  fog: number;
  fogNear: number;
  fogFar: number;
  exposure: number;
  hemi: number;
  hemiSky: number;
  hemiGround: number;
  env: number;
  /** 灯笼 / 窗纸 / 灯泡的自发光倍率 */
  lantern: number;
  water: { deep: number; shallow: number; fog: number; fogDensity: number; spec: number };
}

const D = Math.PI / 180;

/** 由方位角 / 高度角求太阳位置（半径 r 的天球上一点） */
export function sunPosition(azDeg: number, elDeg: number, r = 220): THREE.Vector3 {
  const az = azDeg * D;
  const el = elDeg * D;
  return new THREE.Vector3(Math.cos(el) * Math.cos(az) * r, Math.sin(el) * r, Math.cos(el) * Math.sin(az) * r);
}

/** Blender 方位角 → three 方位角：黄昏（-62°）对齐到预览页一直在用的 128.7° */
const azToThree = (az: number) => 128.7 + (az + 62);

export const TIME_ORDER: TimeKey[] = ['dawn', 'morning', 'noon', 'dusk', 'blue', 'night'];

/** 每档在一天里的钟点：拖动进度条时用它换算显示时间 */
export const TIME_HOURS: Record<TimeKey, number> = {
  dawn: 5.4, morning: 8.2, noon: 12.0, dusk: 17.6, blue: 19.4, night: 21.8,
};

export const PRESETS: Record<TimeKey, TimePreset> = {
  dawn: {
    key: 'dawn', label: '鱼肚白', sunAz: azToThree(-95), sunEl: 2.5,
    sun: 0xffd9c8, sunW: 0.9,
    top: 0x2b3a55, hor: 0xe8b7a6, glow: 0xf6c2a8,
    fog: 0xcfd6dd, fogNear: 60, fogFar: 3200,
    exposure: 0.98, hemi: 1.2, hemiSky: 0xa8c0da, hemiGround: 0x6a5a4a, env: 1.1,
    lantern: 0.45, water: { deep: 0x22282c, shallow: 0x4a4f52, fog: 0xcfd6dd, fogDensity: 0.006, spec: 260 },
  },
  morning: {
    key: 'morning', label: '晨光', sunAz: azToThree(-80), sunEl: 12,
    sun: 0xffd7a0, sunW: 2.1,
    top: 0x7fb7e6, hor: 0xf3e3c8, glow: 0xffe3b0,
    fog: 0xdfe7ee, fogNear: 100, fogFar: 5200,
    exposure: 0.94, hemi: 1.05, hemiSky: 0xa9cbea, hemiGround: 0x6f5f4c, env: 1.2,
    lantern: 0.0, water: { deep: 0x1d2a2c, shallow: 0x4f6460, fog: 0xdfe7ee, fogDensity: 0.0042, spec: 620 },
  },
  noon: {
    key: 'noon', label: '正午', sunAz: azToThree(-30), sunEl: 65,
    sun: 0xfff6e8, sunW: 2.5,
    top: 0x4a8fd6, hor: 0xdbe9f5, glow: 0xffffff,
    fog: 0xe6edf2, fogNear: 160, fogFar: 7000,
    exposure: 0.88, hemi: 1.15, hemiSky: 0xbfdcf5, hemiGround: 0x77705f, env: 1.15,
    lantern: 0.0, water: { deep: 0x14332f, shallow: 0x3f6d63, fog: 0xe6edf2, fogDensity: 0.0035, spec: 1100 },
  },
  dusk: {
    key: 'dusk', label: '黄昏', sunAz: azToThree(-62), sunEl: 20,
    sun: 0xffb066, sunW: 3.4,
    top: 0x5b7fa8, hor: 0xffcf9a, glow: 0xff7a4d,
    fog: 0xdfc4a6, fogNear: 120, fogFar: 4800,
    exposure: 1.05, hemi: 0.85, hemiSky: 0x9fc0e8, hemiGround: 0x6b5a44, env: 0.9,
    lantern: 0.3, water: { deep: 0x16211e, shallow: 0x3b4a42, fog: 0xe6c8aa, fogDensity: 0.0042, spec: 900 },
  },
  blue: {
    key: 'blue', label: '蓝调', sunAz: azToThree(-55), sunEl: 4,
    sun: 0xff9a5c, sunW: 0.5,
    top: 0x0e1b33, hor: 0x33415e, glow: 0xc25a3a,
    fog: 0x1a2436, fogNear: 70, fogFar: 3000,
    exposure: 1.12, hemi: 0.55, hemiSky: 0x5f7ba8, hemiGround: 0x2a2a30, env: 0.7,
    lantern: 1.0, water: { deep: 0x0a1119, shallow: 0x1d2a38, fog: 0x1a2436, fogDensity: 0.007, spec: 1500 },
  },
  night: {
    key: 'night', label: '夜', sunAz: azToThree(120), sunEl: 42,
    sun: 0xbcd2ff, sunW: 0.6,
    top: 0x050b18, hor: 0x0d1830, glow: 0x2a3a5e,
    fog: 0x0a1220, fogNear: 60, fogFar: 2600,
    exposure: 1.28, hemi: 0.35, hemiSky: 0x4a6a96, hemiGround: 0x141418, env: 0.55,
    lantern: 0.75, water: { deep: 0x070c14, shallow: 0x111c2a, fog: 0x0a1220, fogDensity: 0.0052, spec: 1800 },
  },
};

const hex = (n: number) => '#' + n.toString(16).padStart(6, '0');

/** 竖直渐变天空：上 = top、地平线 = hor、地平线下一档 = glow（当作环境光照用）。
 *  每次重建一张小 canvas 纹理：复用同一张 canvas 时，部分 WebGL 实现不会重传纹理。 */
let skyTex: THREE.CanvasTexture | null = null;
function skyTexture(p: TimePreset): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 4;
  c.height = 256;
  const ctx = c.getContext('2d')!;
  const g = ctx.createLinearGradient(0, 0, 0, 256);
  g.addColorStop(0.0, hex(p.top));
  g.addColorStop(0.52, hex(p.hor));
  g.addColorStop(0.78, hex(p.glow));
  g.addColorStop(1.0, hex(p.fog));
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 4, 256);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.mapping = THREE.EquirectangularReflectionMapping;
  if (skyTex) skyTex.dispose();
  skyTex = t;
  return t;
}

export interface TimeHandles {
  sun: THREE.DirectionalLight;
  hemi: THREE.HemisphereLight;
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  water?: { setPreset(p: any): void };
}

/** 一次把整个场景的六档参数刷一遍（天空 / 雾 / 太阳 / 半球光 / 曝光 / 水 / 自发光） */
export function applyTime(h: TimeHandles, key: TimeKey): TimePreset {
  return applyPreset(h, PRESETS[key]);
}

/** 两个预设之间线性插值：颜色按 sRGB 过渡，角度/强度直接线性 */
function lerpPreset(a: TimePreset, b: TimePreset, t: number): TimePreset {
  const num = (x: number, y: number) => x + (y - x) * t;
  const col = (x: number, y: number) => new THREE.Color(x).lerp(new THREE.Color(y), t).getHex();
  const sun = new THREE.Color(a.sun).lerp(new THREE.Color(b.sun), t).getHex();
  return {
    key: t < 0.5 ? a.key : b.key,
    label: t < 0.5 ? a.label : b.label,
    sunAz: num(a.sunAz, b.sunAz),
    sunEl: num(a.sunEl, b.sunEl),
    sun,
    sunW: num(a.sunW, b.sunW),
    top: col(a.top, b.top),
    hor: col(a.hor, b.hor),
    glow: col(a.glow, b.glow),
    fog: col(a.fog, b.fog),
    fogNear: num(a.fogNear, b.fogNear),
    fogFar: num(a.fogFar, b.fogFar),
    exposure: num(a.exposure, b.exposure),
    hemi: num(a.hemi, b.hemi),
    hemiSky: col(a.hemiSky, b.hemiSky),
    hemiGround: col(a.hemiGround, b.hemiGround),
    env: num(a.env, b.env),
    lantern: num(a.lantern, b.lantern),
    water: {
      deep: col(a.water.deep, b.water.deep),
      shallow: col(a.water.shallow, b.water.shallow),
      fog: col(a.water.fog, b.water.fog),
      fogDensity: num(a.water.fogDensity, b.water.fogDensity),
      spec: num(a.water.spec, b.water.spec),
    },
  };
}

/** 连续 24 小时：t ∈ [0,1] 对应 00:00–24:00，在六档关键帧之间插值（夜间绕回清晨） */
export function applyTimeAt(h: TimeHandles, t: number): TimePreset {
  return applyPreset(h, presetAtHour(t * 24));
}

/** 档位 → 进度条位置 */
export function timeToSlider(key: TimeKey): number {
  return TIME_HOURS[key] / 24;
}

/** 进度条 → 钟点 */
export function sliderToHour(t: number): number {
  return Math.max(0, Math.min(24, t * 24));
}

/** 钟点 → 进度条位置 */
export function hourToSlider(hour: number): number {
  return Math.max(0, Math.min(1, hour / 24));
}

function presetAtHour(hour: number): TimePreset {
  const hours = TIME_ORDER.map((k) => TIME_HOURS[k]);
  const first = hours[0];
  const last = hours[hours.length - 1];
  const wrapSpan = 24 - last + first;

  if (hour < first || hour >= last) {
    const from = hour < first ? hour + 24 : hour;
    const f = (from - last) / wrapSpan;
    return lerpPreset(PRESETS.night, PRESETS.dawn, Math.max(0, Math.min(1, f)));
  }
  let i = 0;
  while (i < hours.length - 2 && hour >= hours[i + 1]) i += 1;
  const f = (hour - hours[i]) / (hours[i + 1] - hours[i]);
  return lerpPreset(PRESETS[TIME_ORDER[i]], PRESETS[TIME_ORDER[i + 1]], f);
}

function applyPreset(h: TimeHandles, p: TimePreset): TimePreset {
  // 天空 + 环境
  const sky = skyTexture(p);
  h.scene.background = sky;
  h.scene.environment = sky;
  h.scene.environmentIntensity = p.env;

  // 雾
  h.scene.fog = new THREE.Fog(p.fog, p.fogNear, p.fogFar);

  // 太阳
  h.sun.position.copy(sunPosition(p.sunAz, p.sunEl));
  h.sun.color.setHex(p.sun);
  h.sun.intensity = p.sunW;

  // 半球光
  h.hemi.color.setHex(p.hemiSky);
  h.hemi.groundColor.setHex(p.hemiGround);
  h.hemi.intensity = p.hemi;

  // 曝光
  h.renderer.toneMappingExposure = p.exposure;

  // 水面
  h.water?.setPreset({
    deep: p.water.deep,
    shallow: p.water.shallow,
    sunColor: p.sun,
    fogColor: p.water.fog,
    fogDensity: p.water.fogDensity,
    specPower: p.water.spec,
    specStrength: 1.9,
    wave: 0.26,
    reflDistort: 0.032,
  });

  // 自发光材质：灯笼 / 窗纸 / 灯泡（以第一次记录的 originalEmissiveIntensity 为 1 倍）
  h.scene.traverse((o: any) => {
    const m = o.material;
    if (!o.isMesh || !m) return;
    const mats = Array.isArray(m) ? m : [m];
    for (const mat of mats) {
      if (!mat || !mat.emissiveIntensity) continue;
      if (!/GLOW|LANTERN|PAPER|BULB|SHADE_LIT/i.test(mat.name || '')) continue;
      if (mat.userData.baseEmissive === undefined) mat.userData.baseEmissive = mat.emissiveIntensity;
      mat.emissiveIntensity = mat.userData.baseEmissive * (0.08 + 0.92 * p.lantern);
    }
  });

  return p;
}
