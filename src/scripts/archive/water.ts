// 运河水面 —— 平面反射 + 双层法线滚动 + 菲涅尔 + 太阳碎金
// 文档依据：03-threejs运行时方案 §5A.3、06 §20/§22（rough 0.07 / IOR 1.33 / 波纹 scale 2.2 / strength 0.18）
//
// 反射用 three 自带的 Reflector 只作为"渲染到贴图 + 斜裁剪近平面"的机器：
// 它构造时把 textureMatrix 这个 Matrix4 实例交给材质 uniform，之后每帧就地
// 更新（set/multiply），所以替换材质时只要把同一个实例塞进自己的 uniform，
// 投影坐标就一直是新鲜的；反射贴图从 getRenderTarget() 拿。
import * as THREE from 'three';
import { Reflector } from 'three/addons/objects/Reflector.js';

export interface WaterPreset {
  deep: THREE.ColorRepresentation;
  shallow: THREE.ColorRepresentation;
  /** 太阳/天空方向（世界坐标，从水面指向光源） */
  sunDir: THREE.Vector3;
  sunColor: THREE.ColorRepresentation;
  fogColor: THREE.ColorRepresentation;
  fogDensity: number;
  /** 波纹强度，文档 0.18 对应 normalScale≈0.18 */
  wave: number;
  /** 反射扰动（屏幕 uv 偏移量） */
  reflDistort: number;
  /** 碎金高光 */
  specPower: number;
  specStrength: number;
}

export interface WaterHandle {
  mesh: THREE.Mesh;
  update(dt: number): void;
  setPreset(p: Partial<WaterPreset>): void;
  setSize(width: number, height: number): void;
  setSurface(surface: THREE.Mesh): void;
  setWaterwheel(position: THREE.Vector3): void;
  dispose(): void;
}

/** 可平铺的值噪声 → 法线图（256²），两套频率在 shader 里各滚一次 */
function makeNormalTexture(size = 256): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);

  const hash = (ix: number, iy: number, period: number) => {
    const x = ((ix % period) + period) % period;
    const y = ((iy % period) + period) % period;
    let h = x * 374761393 + y * 668265263;
    h = (h ^ (h >> 13)) * 1274126177;
    h = h ^ (h >> 16);
    return (h & 0xffff) / 0xffff;
  };
  const smooth = (t: number) => t * t * (3 - 2 * t);
  const valueNoise = (x: number, y: number, period: number) => {
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const fx = smooth(x - ix);
    const fy = smooth(y - iy);
    const a = hash(ix, iy, period);
    const b = hash(ix + 1, iy, period);
    const c = hash(ix, iy + 1, period);
    const d = hash(ix + 1, iy + 1, period);
    return (a + (b - a) * fx) + ((c + (d - c) * fx) - (a + (b - a) * fx)) * fy;
  };

  const periods = [8, 16, 32, 64];
  const amps = [0.5, 0.26, 0.15, 0.09];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let v = 0;
      for (let o = 0; o < periods.length; o++) {
        const p = periods[o];
        v += amps[o] * valueNoise((x / size) * p, (y / size) * p, p);
      }
      height[y * size + x] = v;
    }
  }

  const at = (x: number, y: number) => height[(((y % size) + size) % size) * size + (((x % size) + size) % size)];
  const strength = 5.0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (at(x + 1, y) - at(x - 1, y)) * strength;
      const dy = (at(x, y + 1) - at(x, y - 1)) * strength;
      const nx = -dx;
      const ny = -dy;
      const nz = 1.0;
      const len = Math.hypot(nx, ny, nz);
      const i = (y * size + x) * 4;
      data[i + 0] = Math.round((nx / len * 0.5 + 0.5) * 255);
      data[i + 1] = Math.round((ny / len * 0.5 + 0.5) * 255);
      data[i + 2] = Math.round((nz / len * 0.5 + 0.5) * 255);
      data[i + 3] = 255;
    }
  }

  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

const VERT = /* glsl */ `
uniform mat4 textureMatrix;
varying vec4 vProj;
varying vec3 vWorld;
varying vec2 vRiverUV;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorld = wp.xyz;
  vRiverUV = uv;
  vProj = textureMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const FRAG = /* glsl */ `
uniform sampler2D tReflect;
uniform sampler2D tNormal;
uniform vec3 deepColor;
uniform vec3 shallowColor;
uniform vec3 sunDir;
uniform vec3 sunColor;
uniform vec3 fogColor;
uniform float fogDensity;
uniform float time;
uniform float wave;
uniform float reflDistort;
uniform float specPower;
uniform float specStrength;
uniform vec2 waterwheel;
uniform float riverLength;

varying vec4 vProj;
varying vec3 vWorld;
varying vec2 vRiverUV;

void main() {
  // Accumulated distance along the channel keeps motion aligned through the bends.
  float bank = abs(vRiverUV.y * 2.0 - 1.0);
  float currentSpeed = mix(0.96, 0.31, smoothstep(0.58, 0.99, bank));
  vec2 channel = vec2(vRiverUV.x * riverLength, (vRiverUV.y - 0.5) * 25.2);
  vec2 advected = channel - vec2(time * currentSpeed, 0.0);
  vec2 primary = riverLength > 0.0 ? advected : vWorld.xz + vec2(time * 0.113, time * 0.078);
  vec2 secondary = riverLength > 0.0 ? channel - vec2(time * currentSpeed * 1.29, 0.0) : vWorld.xz - vec2(time * 0.024, time * 0.045);
  vec2 n1 = texture2D(tNormal, primary * vec2(0.103, 0.148)).xy * 2.0 - 1.0;
  vec2 n2 = texture2D(tNormal, secondary * vec2(0.226, 0.342)).xy * 2.0 - 1.0;
  vec2 n3 = texture2D(tNormal, vWorld.xz * 0.760 + vec2(time * 0.0210, time * 0.0170)).xy * 2.0 - 1.0;
  vec3 N = normalize(vec3((n1.x * 0.55 + n2.x * 0.30 + n3.x * 0.15) * wave,
                          1.0,
                          (n1.y * 0.55 + n2.y * 0.30 + n3.y * 0.15) * wave));
  vec2 millFlow = vWorld.xz - waterwheel;
  vec2 wake = millFlow - vec2(1.8, 0.0);
  float wakeDistance = length(wake * vec2(0.31, 1.45));
  float wakeStrength = (1.0 - smoothstep(0.35, 3.7, wakeDistance)) * smoothstep(-1.7, 0.6, millFlow.x);
  float wakePhase = (wakeDistance * 8.5 + wake.x * 1.2) - time * 4.2 + n1.x * 0.65;
  N = normalize(N + vec3(wake.x * 0.04, 0.0, wake.y * 0.075) *
                cos(wakePhase) * wakeStrength);

  vec3 V = normalize(cameraPosition - vWorld);
  float ndv = clamp(dot(N, V), 0.0, 1.0);

  // 菲涅尔：正下方看是水色，掠射看是天空/反射（水的 F0≈0.02，这里略抬高一点让白天不发灰）
  float fres = pow(1.0 - ndv, 5.0);
  float F = 0.05 + 0.95 * fres;

  // 反射贴图（投影坐标，按法线扰动）
  vec2 proj = vProj.xy / max(vProj.w, 0.0001);
  proj += N.xz * reflDistort;
  vec3 refl = texture2D(tReflect, clamp(proj, 0.001, 0.999)).rgb;
  // 水不是镜子：把反射压暗、偏水色一点
  refl = mix(refl, refl * vec3(0.72, 0.86, 0.84), 0.55);

  vec3 base = mix(deepColor, shallowColor, clamp(fres * 1.6, 0.0, 1.0));
  vec3 col = mix(base, refl, clamp(F, 0.0, 1.0));
  // 天光兜底：正下方看时不要死黑
  col = mix(col, fogColor, 0.055 * (1.0 - F));
  col = mix(col, mix(shallowColor, fogColor, 0.25),
            wakeStrength * smoothstep(0.79, 0.99, sin(wakePhase)) * (0.11 + 0.22 * F));
  if (riverLength > 0.0) {
    float bands = texture2D(tNormal, primary * vec2(0.072, 0.49)).x;
    float breakup = texture2D(tNormal, secondary * vec2(0.29, 0.38)).y;
    float movingLines = smoothstep(0.53, 0.72, bands) * smoothstep(0.43, 0.61, breakup);
    float quietShore = 1.0 - smoothstep(0.91, 1.0, bank);
    col = mix(col, mix(shallowColor, fogColor, 0.33), movingLines * quietShore * (0.12 + 0.07 * F));
  }

  // 太阳碎金：高频闪烁，细碎而不是一块光斑
  vec3 H = normalize(sunDir + V);
  float spec = pow(max(dot(N, H), 0.0), specPower);
  float g1 = texture2D(tNormal, vWorld.xz * 2.60 + vec2(time * 0.055, -time * 0.041)).x;
  float g2 = texture2D(tNormal, vWorld.xz * 4.30 - vec2(time * 0.031, time * 0.047)).y;
  float glint = smoothstep(0.52, 0.92, g1 * 0.62 + g2 * 0.52);
  spec *= glint;
  col += sunColor * spec * specStrength;

  // 与场景雾一致
  float dist = length(cameraPosition - vWorld);
  float fogF = 1.0 - exp(-fogDensity * fogDensity * dist * dist);
  col = mix(col, fogColor, clamp(fogF, 0.0, 1.0));

  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export function createWater(opts: {
  y?: number;
  size?: number;
  resolution?: number;
  reflectionInterval?: number;
  fogScale?: number;
} = {}): WaterHandle {
  const y = opts.y ?? -1.2;
  const size = opts.size ?? 1600;
  const fogScale = opts.fogScale ?? 1;

  const res = opts.resolution ?? 0.5;
  const interval = opts.reflectionInterval ?? 0;
  const reflector = new Reflector(new THREE.PlaneGeometry(size, size), {
    clipBias: 0.0035,
    textureWidth: Math.max(256, Math.round(innerWidth * res)),
    textureHeight: Math.max(256, Math.round(innerHeight * res)),
    color: 0x000000,
    multisample: interval ? 0 : 2,
  });
  reflector.rotation.x = -Math.PI / 2;
  reflector.position.y = y;
  if (interval) {
    const reflect = reflector.onBeforeRender.bind(reflector);
    let last = -Infinity;
    reflector.onBeforeRender = (...args) => {
      const now = performance.now();
      if (now - last < interval && !reflector.forceUpdate) return;
      last = now;
      reflect(...args);
    };
  }

  const rt = reflector.getRenderTarget();
  const textureMatrix = reflector.material.uniforms.textureMatrix.value as THREE.Matrix4;

  const normalMap = makeNormalTexture(256);
  const uniforms = {
    tReflect: { value: rt.texture },
    tNormal: { value: normalMap },
    textureMatrix: { value: textureMatrix },
    deepColor: { value: new THREE.Color(0x0e1614) },
    shallowColor: { value: new THREE.Color(0x2b3630) },
    sunDir: { value: new THREE.Vector3(0.4, 0.5, 0.76).normalize() },
    sunColor: { value: new THREE.Color(0xffb066) },
    fogColor: { value: new THREE.Color(0xe6c8aa) },
    fogDensity: { value: 0.0042 * fogScale },
    time: { value: 0 },
    wave: { value: 0.26 },
    reflDistort: { value: 0.032 },
    specPower: { value: 900 },
    specStrength: { value: 1.9 },
    waterwheel: { value: new THREE.Vector2(100000, 100000) },
    riverLength: { value: 0 },
  };

  const material = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: VERT,
    fragmentShader: FRAG,
    fog: false,
    side: THREE.FrontSide,
  });
  // Reflector 的 onBeforeRender 会写它自己构造时的 material.uniforms，
  // 换材质后不再需要——把 onBeforeRender 里的渲染照旧保留：
  // 它的闭包只依赖 renderTarget/textureMatrix/virtualCamera，因此仍然工作。
  reflector.material = material;
  reflector.name = 'water';

  let t = 0;
  return {
    mesh: reflector,
    update(dt: number) {
      t += dt;
      uniforms.time.value = t;
    },
    setSurface(surface: THREE.Mesh) {
      surface.updateWorldMatrix(true, false);
      reflector.updateWorldMatrix(true, false);
      const geometry = surface.geometry.clone();
      const local = reflector.matrixWorld.clone().invert().multiply(surface.matrixWorld);
      geometry.applyMatrix4(local);
      geometry.computeBoundingSphere();
      reflector.geometry.dispose();
      reflector.geometry = geometry;
      uniforms.riverLength.value = geometry.hasAttribute('uv') ? (surface.userData.river_length ?? 0) : 0;
      surface.visible = false;
    },
    setWaterwheel(position: THREE.Vector3) {
      uniforms.waterwheel.value.set(position.x, position.z);
    },
    setPreset(p: Partial<WaterPreset>) {
      if (p.deep !== undefined) uniforms.deepColor.value.set(p.deep);
      if (p.shallow !== undefined) uniforms.shallowColor.value.set(p.shallow);
      if (p.sunDir !== undefined) uniforms.sunDir.value.copy(p.sunDir).normalize();
      if (p.sunColor !== undefined) uniforms.sunColor.value.set(p.sunColor);
      if (p.fogColor !== undefined) uniforms.fogColor.value.set(p.fogColor);
      if (p.fogDensity !== undefined) uniforms.fogDensity.value = p.fogDensity * fogScale;
      if (p.wave !== undefined) uniforms.wave.value = p.wave;
      if (p.reflDistort !== undefined) uniforms.reflDistort.value = p.reflDistort;
      if (p.specPower !== undefined) uniforms.specPower.value = p.specPower;
      if (p.specStrength !== undefined) uniforms.specStrength.value = p.specStrength;
    },
    setSize(width: number, height: number) {
      const w = Math.max(256, Math.round(width * res));
      const h = Math.max(256, Math.round(height * res));
      if (w === rt.width && h === rt.height) return;
      rt.setSize(w, h);
      reflector.forceUpdate = true;
    },
    dispose() {
      rt.dispose();
      normalMap.dispose();
      material.dispose();
      reflector.geometry.dispose();
    },
  };
}
