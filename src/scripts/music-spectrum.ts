import { getAnalyser, type PlayerSnapshot } from './player';

// 1080 个 SVG 单位对应 1.08 倍封面宽度，保留约每张封面 60 根柱子的密度。
const COUNT = 66;
const STEP = 1080 / COUNT;

export function createSpectrum(path: SVGPathElement) {
  const levels = new Float32Array(COUNT);
  const averages = new Float32Array(COUNT);
  const edges = new Uint16Array(COUNT + 1);
  let bins = new Uint8Array(0);
  let lastSong: string | null = null;
  let lastTime = 0;
  let opacity = 0;

  function clear() {
    levels.fill(0);
    averages.fill(0);
    opacity = 0;
    lastTime = 0;
    path.removeAttribute('d');
  }

  function update(now: number, state: PlayerSnapshot) {
    if (state.songId !== lastSong) {
      clear();
      lastSong = state.songId;
    }
    const analyser = state.playing ? getAnalyser() : null;
    const live = analyser?.context.state === 'running';
    if (!live && !opacity) return;
    if (now - lastTime < 1000 / 60 - 1) return;
    const dt = Math.min(64, now - lastTime);
    lastTime = now;

    if (live) {
      if (bins.length !== analyser.frequencyBinCount) {
        bins = new Uint8Array(analyser.frequencyBinCount);
        const binHz = analyser.context.sampleRate / analyser.fftSize;
        // 按对数划分 32 Hz 到 14 kHz，低频相邻柱允许共享采样点。
        for (let i = 0; i <= COUNT; i++) {
          const hz = 32 * (14000 / 32) ** (i / COUNT);
          edges[i] = Math.min(bins.length - 1, Math.max(1, Math.round(hz / binHz)));
        }
      }
      analyser.getByteFrequencyData(bins);
    }

    let peak = 0;
    const rise = 1 - Math.exp(-dt / 30);
    const fall = 1 - Math.exp(-dt / 112);
    const follow = 1 - Math.exp(-dt / 550);
    for (let i = 0; i < COUNT; i++) {
      let value = 0;
      if (live) {
        const start = edges[i]!;
        const end = Math.max(start + 1, edges[i + 1]!);
        for (let j = start; j < end; j++) value = Math.max(value, bins[j]!);
      }
      // 分析器的 0–255 对应 -90 到 0 dB。适度补偿高频，平方后保留强弱反差。
      const power = Math.min(1, Math.max(0, (value - 65 + 38 * i / COUNT) / 155)) ** 2;
      peak = Math.max(peak, power);
      // 持续的和声稍微收低，突出各频段相对前半秒突然增强的部分。
      const average = opacity ? averages[i]! : power;
      averages[i] = average + (power - average) * follow;
      const level = Math.min(1, power * 0.85 + Math.max(0, power - average) * 1.7);
      const prev = levels[i]!;
      levels[i] = prev + (level - prev) * (level > prev ? rise : fall);
    }

    const target = Math.min(1, peak * 8);
    opacity += (target - opacity) * (target > opacity ? rise : fall);
    if (opacity < 0.02 && !target) {
      clear();
      return;
    }

    // 相邻频段加权，让峰值自然散开。每帧只更新一条路径。
    let d = '';
    for (let i = 0; i < COUNT; i++) {
      let sum = 0;
      for (let k = -3; k <= 3; k++) sum += (levels[i + k] ?? 0) * (4 - Math.abs(k));
      const height = 3 + 47 * sum / 16;
      d += `M${((i + 0.5) * STEP).toFixed(1)} 56v-${height.toFixed(1)}`;
    }
    path.setAttribute('d', d);
    path.style.opacity = opacity.toFixed(2);
  }

  return { update, clear };
}
