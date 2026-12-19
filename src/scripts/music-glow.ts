import { FALLBACK_PALETTE } from './cover-palette';
import { getAnalyser } from './player';
import { clamp01 } from './scrub';

// 两侧沿壁攀升，越贴边越晚落下。中间保留横向流动和逆向的小波纹。
function surface(x: number, time: number) {
  const side = 2 * x - 1;
  const wall = side * side;
  const t = time - 0.75 * wall * wall;
  const u = x + 0.09 * Math.sin(4.3 * x - 0.71 * t) + 0.06 * Math.sin(0.53 * t);
  const wave =
    0.19 * Math.cos(6.4 * u - 0.96 * t)
    + 0.12 * Math.sin(9.1 * x + 0.76 * t - 1.1)
    + 0.05 * Math.cos(14.2 * x - 0.44 * t + 0.8);
  const pull = 0.22 * Math.sin(1.06 * t + 0.6 * Math.cos(0.39 * t)) + 0.085 * Math.sin(1.83 * t + 0.8);
  const lift = 0.32 + side * pull + 0.075 * Math.cos(1.75 * t);
  return 0.24 + wave * (1 - 0.62 * wall) + wall * lift;
}

// 音乐只改变流动速度。强弱决定基础速度，超过近期平均值的重音再推一把。
function createFlowSpeed() {
  let bins = new Uint8Array(0);
  let average = 0;
  let speed = 0.8;

  return (dt: number) => {
    const analyser = getAnalyser();
    let target = 0.85;
    if (analyser?.context.state === 'running') {
      if (bins.length !== analyser.frequencyBinCount) bins = new Uint8Array(analyser.frequencyBinCount);
      analyser.getByteFrequencyData(bins);
      const binHz = analyser.context.sampleRate / analyser.fftSize;
      const split = Math.round(180 / binHz);
      const end = Math.min(bins.length, Math.round(3000 / binHz));
      let bass = 0;
      let mid = 0;
      for (let i = 1; i < split; i++) bass = Math.max(bass, bins[i]!);
      for (let i = split; i < end; i++) mid = Math.max(mid, bins[i]!);

      const energy = 0.6 * bass + 0.4 * mid;
      if (!average) average = energy;
      average += (energy - average) * (1 - Math.exp(-dt / 950));
      const level = clamp01((energy - 65) / 115);
      const accent = clamp01((energy - average) / 14);
      target = 0.32 + 0.62 * level + 1.85 * accent * Math.sqrt(level);
    }
    speed += (target - speed) * (1 - Math.exp(-dt / (target > speed ? 80 : 230)));
    return speed;
  };
}

/** 低分辨率画布由浏览器平滑放大，开销与屏幕像素密度无关。 */
export function createMusicGlow(canvas: HTMLCanvasElement, player: HTMLElement) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const { width, height } = canvas;
  const frame = ctx.createImageData(width, height);
  const pixels = frame.data;
  const flowSpeed = createFlowSpeed();
  let lastTime = 0;
  let t = 0;
  let colorTime = 0;

  // 直接复用毛玻璃的两种取色，换歌时让新颜色渐渐渗入。
  let palette = '';
  let target: number[] = [];
  let colors: number[] = [];
  const update = (now: number) => {
    const dt = Math.min(64, now - lastTime);
    if (dt < 1000 / 60 - 1) return;
    lastTime = now;
    t += dt * flowSpeed(dt) / 1000;
    colorTime += dt / 1000;

    const primary = player.style.getPropertyValue('--mu-glow') || FALLBACK_PALETTE.glow;
    const secondary = player.style.getPropertyValue('--mu-glow2') || FALLBACK_PALETTE.glow2;
    const key = primary + ' ' + secondary;
    if (key !== palette) {
      palette = key;
      target = key.trim().split(/\s+/).map((v, i) => Number(v) * (i < 3 ? 1.78 : 2.24));
      if (!colors.length) colors = target.slice();
    }
    const blend = 1 - Math.exp(-dt / 350);
    for (let i = 0; i < colors.length; i++) colors[i] += (target[i]! - colors[i]!) * blend;

    for (let col = 0; col < width; col++) {
      const x = col / (width - 1);
      const crest = surface(x, t);
      const base = 0.1 + 0.8 * surface(x, t - 1.1);
      const mix = 0.5 + 0.46 * Math.sin(4.6 * x + 0.55 * colorTime);
      const r = colors[0]! + (colors[3]! - colors[0]!) * mix;
      const g = colors[1]! + (colors[4]! - colors[1]!) * mix;
      const b = colors[2]! + (colors[5]! - colors[2]!) * mix;

      for (let row = 0; row < height; row++) {
        // 从底边向上，底部拖后一点。用平滑衰减代替一条清晰的液面边缘。
        const y = 1 - row / (height - 1);
        const h = crest + (base - crest) * (1 - y) ** 2;
        const f = clamp01(0.5 + (h - y) / 0.86);
        const alpha = f * f * (3 - 2 * f);
        const i = 4 * (row * width + col);
        pixels[i] = r;
        pixels[i + 1] = g;
        pixels[i + 2] = b;
        pixels[i + 3] = 170 * alpha * (1 - y * 0.88);
      }
    }
    ctx.putImageData(frame, 0, 0);
  };

  return { update };
}
