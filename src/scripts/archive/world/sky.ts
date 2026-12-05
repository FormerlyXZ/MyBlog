/**
 * 天空里"有形状的东西"：太阳圆盘、月亮、星星。
 *
 * 六档光照（world/lighting.ts）只负责颜色与太阳方向，这里把方向和颜色变成
 * 能看见的圆盘——太阳在预设方向上升落，落到地平线以下就换成月亮；
 * 天越黑星越多。全部用 Sprite / Points，跟着相机走，不写深度、不受雾影响。
 */
import * as THREE from 'three';
import { sunPosition, type TimePreset } from './lighting';

const D = Math.PI / 180;

/** 星星：柔和的圆点 + 一点点十字星芒（不然 Points 会是很硬的方点） */
function starTexture(size = 64): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d')!;
  const r = size / 2;
  const grad = g.createRadialGradient(r, r, 0, r, r, r);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.18, 'rgba(236,244,255,0.92)');
  grad.addColorStop(0.42, 'rgba(190,214,255,0.28)');
  grad.addColorStop(1, 'rgba(160,190,255,0)');
  g.fillStyle = grad;
  g.beginPath();
  g.arc(r, r, r, 0, Math.PI * 2);
  g.fill();
  // 十字星芒：两条很淡的细线，只有最亮的星才看得出来
  g.globalCompositeOperation = 'lighter';
  const flare = g.createLinearGradient(0, r, size, r);
  flare.addColorStop(0, 'rgba(255,255,255,0)');
  flare.addColorStop(0.5, 'rgba(230,240,255,0.55)');
  flare.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = flare;
  g.fillRect(0, r - 0.7, size, 1.4);
  const flare2 = g.createLinearGradient(r, 0, r, size);
  flare2.addColorStop(0, 'rgba(255,255,255,0)');
  flare2.addColorStop(0.5, 'rgba(230,240,255,0.42)');
  flare2.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = flare2;
  g.fillRect(r - 0.7, 0, 1.4, size);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/** 太阳：中心亮到边缘透明的暖白圆盘 */
function discTexture(size = 128, core = '#fff9ec', edge = 'rgba(255,214,150,0)', hard = 0.34): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d')!;
  const r = size / 2;
  const grad = g.createRadialGradient(r, r, r * hard, r, r, r);
  grad.addColorStop(0, core);
  grad.addColorStop(0.55, core);
  grad.addColorStop(1, edge);
  g.fillStyle = grad;
  g.beginPath();
  g.arc(r, r, r, 0, Math.PI * 2);
  g.fill();
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/** 月亮：冷白圆盘 + 几块暗斑（免得像个灯泡） */
function moonTexture(size = 128): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d')!;
  const r = size / 2;
  g.fillStyle = 'rgba(0,0,0,0)';
  g.fillRect(0, 0, size, size);
  const grad = g.createRadialGradient(r, r, r * 0.2, r, r, r);
  grad.addColorStop(0, '#f4f7ff');
  grad.addColorStop(0.82, '#dbe6ff');
  grad.addColorStop(1, 'rgba(200,216,255,0)');
  g.fillStyle = grad;
  g.beginPath();
  g.arc(r, r, r, 0, Math.PI * 2);
  g.fill();
  g.globalCompositeOperation = 'source-atop';
  g.fillStyle = 'rgba(160,176,205,0.28)';
  for (const [cx, cy, cr] of [[0.42, 0.38, 0.16], [0.62, 0.55, 0.11], [0.36, 0.62, 0.09]]) {
    g.beginPath();
    g.arc(cx * size, cy * size, cr * size, 0, Math.PI * 2);
    g.fill();
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/** 云：几团叠在一起的软边白斑，贴在远处的天幕上慢慢漂 */
function cloudTexture(size = 512): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size / 2;
  const g = c.getContext('2d')!;
  g.clearRect(0, 0, c.width, c.height);
  const blobs = [
    [0.30, 0.58, 0.20], [0.44, 0.48, 0.24], [0.58, 0.56, 0.22],
    [0.72, 0.60, 0.16], [0.50, 0.62, 0.18], [0.38, 0.64, 0.15],
  ];
  for (const [bx, by, br] of blobs) {
    const x = bx * c.width;
    const y = by * c.height;
    const r = br * c.width;
    const grad = g.createRadialGradient(x, y, r * 0.15, x, y, r);
    grad.addColorStop(0, 'rgba(255,255,255,0.85)');
    grad.addColorStop(0.55, 'rgba(255,255,255,0.42)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, c.width, c.height);
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

export interface Sky {
  group: THREE.Group;
  update(p: TimePreset): void;
  setRadius(r: number): void;
}

export function createSky(scene: THREE.Scene, radius = 3200): Sky {
  const group = new THREE.Group();
  group.name = 'sky_bodies';
  group.renderOrder = -1;

  const sunMat = new THREE.SpriteMaterial({
    map: discTexture(128, '#fffdf4', 'rgba(255,196,120,0)', 0.30),
    transparent: true, depthWrite: false, depthTest: true, fog: false,
    blending: THREE.AdditiveBlending, toneMapped: false,
  });
  const sun = new THREE.Sprite(sunMat);
  sun.name = 'sky_sun';
  sun.scale.setScalar(260);
  group.add(sun);

  const haloMat = new THREE.SpriteMaterial({
    map: discTexture(128, 'rgba(255,226,180,0.55)', 'rgba(255,170,90,0)', 0.02),
    transparent: true, depthWrite: false, depthTest: true, fog: false,
    blending: THREE.AdditiveBlending, toneMapped: false,
  });
  const halo = new THREE.Sprite(haloMat);
  halo.name = 'sky_sun_halo';
  halo.scale.setScalar(1500);
  group.add(halo);

  const moonMat = new THREE.SpriteMaterial({
    map: moonTexture(128),
    transparent: true, depthWrite: false, depthTest: true, fog: false,
    blending: THREE.NormalBlending, toneMapped: false,
  });
  const moon = new THREE.Sprite(moonMat);
  moon.name = 'sky_moon';
  moon.scale.setScalar(170);
  group.add(moon);

  // 星星：软的圆点 + 一层小十字星芒，避免方点；分两档亮度，带轻微冷/暖色差
  const starDot = starTexture(64);
  const band = new THREE.Vector3(0.36, 0.62, -0.7).normalize();

  function makeStars(count: number, size: number) {
    const pos = new Float32Array(count * 3);
    const col = new Float32Array(count * 3);
    const c = new THREE.Color();
    for (let i = 0; i < count; i += 1) {
      // 银河带：靠近本平面时密度更高，读起来像一条淡带
      let u = Math.random();
      let v = Math.random();
      let theta = u * Math.PI * 2;
      let phi = Math.acos(1 - (v * 0.96 + 0.02));
      let x = Math.sin(phi) * Math.cos(theta);
      let y = Math.cos(phi);
      let z = Math.sin(phi) * Math.sin(theta);
      if (Math.random() < 0.45) {
        const d = x * band.x + y * band.y + z * band.z;
        x -= band.x * d * 0.82;
        y -= band.y * d * 0.82;
        z -= band.z * d * 0.82;
        const l = Math.hypot(x, y, z) || 1;
        x /= l; y /= l; z /= l;
      }
      const r = radius * 1.02;
      pos[i * 3] = x * r;
      pos[i * 3 + 1] = Math.max(-0.05, y) * r;
      pos[i * 3 + 2] = z * r;
      c.setHSL(0.58 + (Math.random() - 0.5) * 0.09, 0.35, 0.72 + Math.random() * 0.24);
      col[i * 3] = c.r;
      col[i * 3 + 1] = c.g;
      col[i * 3 + 2] = c.b;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    const m = new THREE.PointsMaterial({
      map: starDot, vertexColors: true, size, sizeAttenuation: false,
      transparent: true, opacity: 0, depthWrite: false, depthTest: true, fog: false,
      blending: THREE.AdditiveBlending, toneMapped: false,
    });
    const pts = new THREE.Points(g, m);
    pts.name = 'sky_stars';
    group.add(pts);
    return m;
  }

  const starSmall = makeStars(1200, 3.2);
  const starBig = makeStars(150, 6.4);

  // 云带：三层不同距/高的 Sprite，黄昏偏暖、夜里偏暗
  const cloudTex = cloudTexture(512);
  const clouds: THREE.Sprite[] = [];
  const CLOUD_ROWS = [
    { el: 13, az: -30, s: 1.0 },
    { el: 19, az: 40, s: 1.25 },
    { el: 10, az: 120, s: 0.85 },
    { el: 24, az: -110, s: 1.1 },
  ];
  for (const row of CLOUD_ROWS) {
    const m = new THREE.SpriteMaterial({
      map: cloudTex, transparent: true, depthWrite: false, depthTest: true,
      fog: false, toneMapped: false, opacity: 0.5,
    });
    const sp = new THREE.Sprite(m);
    sp.name = 'sky_cloud';
    sp.scale.set(2600 * row.s, 780 * row.s, 1);
    clouds.push(sp);
    group.add(sp);
  }

  scene.add(group);

  const v = new THREE.Vector3();
  let R = radius;

  function update(p: TimePreset) {
    const el = p.sunEl;
    const isNight = p.key === 'night';
    // 太阳
    v.copy(sunPosition(p.sunAz, el, R));
    sun.position.copy(v);
    halo.position.copy(v);
    const sunShown = el > -1;
    sun.visible = sunShown;
    halo.visible = sunShown;
    sunMat.color.setHex(p.sun);
    haloMat.color.setHex(p.sun);
    // 太阳越低越红越小，天顶时最亮
    const k = Math.max(0, Math.min(1, (el + 6) / 30));
    sun.scale.setScalar(88 + 30 * k);
    halo.scale.setScalar(420 + 360 * k);
    sunMat.opacity = 0.82 + 0.18 * k;
    haloMat.opacity = 0.10 + 0.12 * k;

    // 月亮：只在主光落到地平线以下时，从对面升起来
    const mel = -el;
    moon.position.copy(sunPosition(p.sunAz + 180, Math.max(mel, 2), R * 0.98));
    moon.visible = mel > 0;
    moonMat.opacity = Math.min(1, Math.max(0, mel / 12));

    const now = performance.now();
    const starBase = isNight ? 0.92 : Math.max(0, Math.min(0.4, (3 - el) / 10));
    const twinkle = 0.94 + 0.06 * Math.sin(now * 0.0011);
    starSmall.opacity = starBase * 0.78 * twinkle;
    starBig.opacity = starBase * twinkle;

    // 云：缓慢横移，颜色跟着天色走
    const warm = new THREE.Color(0xffffff).lerp(new THREE.Color(p.hor), Math.max(0, Math.min(1, 1 - el / 26)));
    clouds.forEach((sp, i) => {
      const row = CLOUD_ROWS[i];
      sp.position.copy(sunPosition(row.az + now * 0.00018 * (1 + i * 0.35), row.el, R * 1.03));
      const m = sp.material as THREE.SpriteMaterial;
      m.color.copy(isNight ? new THREE.Color(0x2a3450) : warm);
      m.opacity = isNight ? 0.22 : 0.5;
    });
  }

  return {
    group,
    update,
    setRadius(r: number) {
      R = r;
    },
  };
}
