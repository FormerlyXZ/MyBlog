/**
 * 归档场景的运行时装配：把 public/models/archive/ 下的 GLB 单元、船、城门两扇、
 * 长廊模块按世界坐标摆进一个 three.Scene。
 *
 * 所有 GLB 的世界坐标已经烘进顶点（导出时 export_apply=True、原点不动），
 * 所以普通单元**不要**再设 position；只有模块化的长廊套件（canonical 帧、原点居中）
 * 需要按位置摆放 —— 这正是"随文章数自动平铺"的接口。
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';

export const BASE = '/models/archive/';

/** 11 个整场单元（顺序 = 导出顺序，影响不了渲染，只是加载进度好看） */
export const UNITS = [
  'arc_tower', 'arc_gate', 'arc_bridge', 'arc_ground', 'arc_town',
  'arc_trees', 'arc_reeds', 'arc_props', 'arc_far', 'arc_interior', 'arc_misc',
];

/** 三艘船：GLB 已带世界泊位，翻转只转根节点的子节点 */
const BOATS = [
  { file: 'arc_boat_pax_lod0.glb', flip: false },
  { file: 'arc_boat_wu_lod0.glb', flip: false },
  { file: 'arc_boat_wu_lod0.glb', flip: true },
];

// ---------------------------------------------------------------- 长廊模块
/** 6m 一榀的实心开间（three 坐标：x ±2.8、y 0…4.40、z ±3） */
export const BAY_LEN = 6;
/** 券洞起点（城门内侧）与地坪高度：与 Blender 的 y 3.905 / z 0.88 对齐 */
export const TUNNEL_START = 3.905;
export const CORRIDOR_Y = 0.88;
/** 模块地板抬多少：避开与券洞石地面的 z-fighting */
export const FLOOR_LIFT = 0.004;
/**
 * 室内地坪最终高度。券洞石地面/门槛石（属于 arc_gate 合并网格，拆不开）顶面约 0.88–0.92，
 * 黑大理石地板必须压在它上面，所以取 0.93；走廊墙体/踢脚从 0.88 起，遮住 5 cm 看不出来。
 */
export const FLOOR_TOP = CORRIDOR_Y + 0.05;

export interface CorridorOptions {
  bays: number;
  base?: string;
  withEntry?: boolean;
  withVault?: boolean;
  withEnd?: boolean;
  withFloor?: boolean;
  withCarpet?: boolean;
  lights?: boolean;
  withLamps?: boolean;
}

/** 一榀可回收的开间：group 挂在 corridor.group 下，z 是它相对长廊起点的位置 */
export interface Bay {
  group: THREE.Group;
  /** 回收时给外部挂画用：这一榀当前的序号（0 = 最靠近门） */
  slot: number;
}

/** 长廊：entry（券洞门套）+ N 榀开间 + 尽头房间；返回 Group，可用 setBays() 重建 */
export class Corridor {
  readonly group = new THREE.Group();
  /** 首尾相接用的开间列表；walk 时把跑出镜头的开间搬回远端 */
  readonly bays: Bay[] = [];
  private loader: GLTFLoader;
  private base: string;
  private opts: CorridorOptions;
  private cache = new Map<string, THREE.Group>();
  private tex?: Promise<THREE.Texture>;
  private current = -1;
  private cap?: THREE.Mesh;
  private lights: THREE.PointLight[] = [];

  constructor(loader: GLTFLoader, base = BASE, opts: CorridorOptions = { bays: 3 }) {
    this.loader = loader;
    this.base = base;
    this.opts = opts;
    this.group.name = 'corridor';
  }

  private load(file: string, dir = 'corridor/'): Promise<THREE.Group> {
    const key = dir + file;
    const hit = this.cache.get(key);
    if (hit) return Promise.resolve(hit.clone(true));
    return new Promise((res, rej) => {
      this.loader.load(this.base + dir + file, (g) => {
        tuneBlackTile(g.scene);
        this.cache.set(key, g.scene);
        res(g.scene.clone(true));
      }, undefined, rej);
    });
  }

  /** 整条长廊的黑大理石地面（一张平面，避免逐榀接缝与 z-fighting） */
  private async floorSlab(bays: number): Promise<THREE.Mesh> {
    const W = 4.6;                                   // 与开间内净宽一致
    const frontZ = -0.02;                            // 从门线内侧开始，别在门外悬空
    // 多铺几榀：开间会往回搬（无尽长廊），地面是静止的，得留出余量
    const backZ = -(0.15 + BAY_LEN * (bays + 6) + 0.4);
    const depth = frontZ - backZ;
    const geo = new THREE.PlaneGeometry(W, depth);
    const tex = (await this.floorTexture()).clone();
    tex.needsUpdate = true;
    tex.repeat.set(W / 6, depth / 6);
    const mat = new THREE.MeshStandardMaterial({
      map: tex,
      color: 0xffffff,
      roughness: 0.15,
      metalness: 0.06,
      envMapIntensity: 0.22,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'corridor_floor_black';
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.set(0, FLOOR_TOP, (frontZ + backZ) / 2);
    mesh.receiveShadow = true;
    return mesh;
  }

  /** 黑大理石瓷砖贴图（Blender 里 6 m 一格，2048²） */
  private floorTexture(): Promise<THREE.Texture> {
    if (!this.tex) {
      this.tex = new Promise((res, rej) => {
        new THREE.TextureLoader().load(`${this.base}tex/M_TILE_BLACK_6M.png`, (t) => {
          t.wrapS = t.wrapT = THREE.RepeatWrapping;
          t.colorSpace = THREE.SRGBColorSpace;
          t.anisotropy = 8;
          res(t);
        }, undefined, rej);
      });
    }
    return this.tex;
  }

  /** 按开间数重建（幂等）：bays=0 时只剩入口门套 */
  async setBays(bays: number): Promise<number> {
    const n = Math.max(0, Math.floor(bays));
    if (n === this.current) return this.current;
    this.bays.length = 0;
    for (const c of [...this.group.children]) {
      this.group.remove(c);
      c.traverse((o: any) => { if (o.isMesh && !o.userData.keepGeom) o.geometry?.dispose?.(); });
    }

    // 门套压在门扇内侧（z=-0.15），让大理石 + 黑瓷砖从门口就开始
    if (this.opts.withEntry) {
      const entry = await this.load('arc_entry.glb');
      entry.position.set(0, CORRIDOR_Y, -0.15);
      this.group.add(entry);
    }
    if (this.opts.withVault) this.group.add(await this.load('arc_gate_transition.glb'));
    // 室内地面：整条廊子铺一张黑大理石瓷砖（从门洞外 0.6 m 一直铺到尽头），
    // 不再依赖逐榀模块地板——模块地板与券洞石地面共面会 z-fighting，看起来发灰
    if (this.opts.withFloor) {
      this.group.add(await this.floorSlab(n));
    }
    for (let i = 0; i < n; i += 1) {
      const z = -(TUNNEL_START + BAY_LEN * (i + 0.5));
      const group = new THREE.Group();
      group.name = `bay_${i}`;
      group.position.set(0, 0, z);
      this.group.add(group);
      this.bays.push({ group, slot: i });

      const bay = await this.load('arc_bay_6m_solid_lod0.glb');
      bay.position.set(0, CORRIDOR_Y, 0);
      group.add(bay);
      if (this.opts.withCarpet) {
        const carpet = await this.load('arc_corridor_carpet_6m.glb');
        carpet.position.set(0, FLOOR_TOP + 0.006, 0);
        group.add(carpet);
      }
      // 每榀一盏吊灯（模块 GLB 不带灯带：吊灯是独立 prop，复制进每榀；GLB 里烘的
      // punctual 光强度是按 Blender 的 candela 烘的，运行时删掉，改用下面的点光）
      if (this.opts.withLamps !== false) {
        const lamp = await this.load('prop_pendant_lamp.glb', 'props/');
        lamp.position.set(0, CORRIDOR_Y + 4.28, 0);
        lamp.traverse((o: any) => { if (o.isLight) o.visible = false; });
        group.add(lamp);
      }
      // 吊灯点光改用池子（见下），这里不再每榀一盏
    }
    // 尽头：不装建模房间，用一块柔白的"雾口"收光——长廊于是没入白雾，
    // 视觉上无尽延伸（与 06 文档 §12 的"无尽式"一致）
    const capZ = -(0.15 + BAY_LEN * n);
    const capGeo = new THREE.PlaneGeometry(9.4, 8.2);
    const capMat = farCapMaterial();
    const capMaterial = this.opts.withVault ? capMat.clone() : capMat;
    if (this.opts.withVault) {
      capMaterial.fog = true;
      capMaterial.toneMapped = true;
    }
    const cap = new THREE.Mesh(capGeo, capMaterial);
    cap.name = 'corridor_far_cap';
    cap.position.set(0, CORRIDOR_Y + 2.15, capZ + 0.05);
    this.group.add(cap);
    this.cap = cap;

    // 灯光池：36 榀全开点光会拖垮前向渲染，只保留离相机最近的 6 盏
    if (this.opts.lights !== false) {
      for (let i = 0; i < 6; i += 1) {
        const light = new THREE.PointLight(0xffd2a0, 9, 13, 2);
        light.name = `corridor_light_${i}`;
        this.group.add(light);
        this.lights.push(light);
      }
    }
    this.current = n;
    return n;
  }

  /** 把 6 盏点光挪到离相机最近的 6 榀吊灯位置 */
  updateLights(cameraZ: number, lights = this.lights): void {
    if (!lights.length || !this.bays.length) return;
    const near = [...this.bays].sort(
      (a, b) => Math.abs(a.group.position.z - cameraZ) - Math.abs(b.group.position.z - cameraZ),
    );
    for (let i = 0; i < lights.length; i += 1) {
      const bay = near[i];
      const l = lights[i];
      if (!bay) { l.visible = false; continue; }
      l.visible = true;
      l.position.set(0, CORRIDOR_Y + 3.15, bay.group.position.z);
      const d = Math.abs(bay.group.position.z - cameraZ);
      l.intensity = 9 * Math.max(0, 1 - d / 26);
    }
  }

  /**
   * 无尽长廊的"跑步机"：把整排开间向相机的 +z 方向推 dz 米（相机不动），
   * 已经越过相机的开间搬回队尾，尽头雾口跟着后退。地面与门套不参与位移。
   * 回调里给搬走的开间重挂画（内容按 index 递增，帖子取模）。
   */
  advance(dz: number, cameraZ: number, onRecycle?: (bay: Bay) => void): number {
    if (!this.bays.length) return 0;
    let moved = 0;
    for (const bay of this.bays) bay.group.position.z += dz;
    // 往前走：越过相机的开间搬到队尾（纵深方向——z 更小）
    for (const bay of this.bays) {
      if (bay.group.position.z > cameraZ + BAY_LEN * 0.9) {
        const minZ = Math.min(...this.bays.map((b) => b.group.position.z));
        bay.group.position.z = minZ - BAY_LEN;
        onRecycle?.(bay);
        moved += 1;
      }
    }
    // 倒退：最深的一榀搬到相机前方，补上身后的空档
    for (let guard = 0; guard < 64; guard += 1) {
      const maxZ = Math.max(...this.bays.map((b) => b.group.position.z));
      if (maxZ > cameraZ - BAY_LEN * 0.9) break;
      const deep = this.bays.reduce((a, b) => (a.group.position.z < b.group.position.z ? a : b));
      deep.group.position.z = maxZ + BAY_LEN;
      onRecycle?.(deep);
      moved += 1;
    }
    if (moved && this.cap) {
      const minZ = Math.min(...this.bays.map((b) => b.group.position.z));
      this.cap.position.z = minZ - BAY_LEN * 0.5;
    }
    return moved;
  }

  /** 把整排开间恢复到初始位置（调试 / 重置用） */
  resetBays(): void {
    this.bays.forEach((bay, i) => {
      bay.group.position.z = -(TUNNEL_START + BAY_LEN * (i + 0.5));
    });
    if (this.cap) this.cap.position.z = -(0.15 + BAY_LEN * this.current) + 0.05;
  }
}

let capMat: THREE.MeshBasicMaterial | null = null;
/** 柔白雾口：中心最亮、四周透明，长廊尽头看起来是被光雾吃掉而不是撞墙 */
function farCapMaterial(): THREE.MeshBasicMaterial {
  if (capMat) return capMat;
  const S = 256;
  const c = document.createElement('canvas');
  c.width = S;
  c.height = S;
  const g = c.getContext('2d')!;
  const grad = g.createRadialGradient(S / 2, S * 0.56, S * 0.02, S / 2, S * 0.56, S * 0.52);
  grad.addColorStop(0, 'rgba(255,251,242,0.98)');
  grad.addColorStop(0.30, 'rgba(255,249,238,0.80)');
  grad.addColorStop(0.62, 'rgba(250,243,231,0.34)');
  grad.addColorStop(1, 'rgba(248,240,228,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, S, S);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  capMat = new THREE.MeshBasicMaterial({
    map: tex,
    transparent: true,
    depthWrite: false,
    fog: false,
    toneMapped: false,
    side: THREE.DoubleSide,
  });
  return capMat;
}

/** 长廊模块里 6m 一格的贴图（黑白瓷砖、木天花、地毯）按米缩放，别拉花 */
export const CORRIDOR_MODULE_TILE = 6;

/**
 * 黑瓷砖：材质本身够黑，但高光会整片反射天光/白墙，看起来发灰（像一层膜）。
 * 抛光黑石要"暗、亮、透"：粗糙度压到很低、少量金属感、环境反射收一点。
 */
function tuneBlackTile(root: THREE.Object3D): void {
  root.traverse((o: any) => {
    if (!o.isMesh) return;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of mats) {
      if (!m || !/TILE_BLACK/.test(m.name || '')) continue;
      m.envMapIntensity = 0.5;
      m.roughness = 0.09;
      m.metalness = 0.22;
      if (m.color) m.color.multiplyScalar(0.55);
      m.needsUpdate = true;
    }
  });
}

// ---------------------------------------------------------------- 城门两扇
export interface DoorPair {
  roots: THREE.Group[];
  setOpen(open: boolean): void;
  setProgress(progress: number): void;
  update(dt: number): void;
  readonly isOpen: boolean;
}

/** 门扇：GLB 的 pivot 在铰链上（∓1.95, −0.152, 0.90），这里再包一层 holder 兜底 */
export async function loadDoors(loader: GLTFLoader, base = BASE): Promise<DoorPair> {
  const roots: THREE.Group[] = [];
  for (const side of ['L', 'R'] as const) {
    const g = await new Promise<THREE.Group>((res, rej) =>
      loader.load(base + `scene/arc_gate_door_${side}_lod0.glb`, (r) => res(r.scene), undefined, rej));
    g.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(g);
    const hinge = new THREE.Vector3(side === 'L' ? box.min.x : box.max.x, box.min.y, (box.min.z + box.max.z) / 2);
    const holder = new THREE.Group();
    holder.position.copy(hinge);
    g.position.sub(hinge);
    holder.add(g);
    holder.userData.side = side;
    roots.push(holder);
  }
  let target = 0;
  let t = 0;
  let open = false;
  function pose() {
    for (const root of roots) {
      const side = root.userData.side === 'L' ? 1 : -1;
      // 78° leaves the open leaves clear of the stone jambs.
      root.rotation.y = side * t * Math.PI * 0.4334;
    }
  }
  return {
    roots,
    get isOpen() { return open; },
    setOpen(v: boolean) { open = v; target = v ? 1 : 0; },
    setProgress(progress: number) {
      t = target = THREE.MathUtils.clamp(progress, 0, 1);
      open = t > 0;
      pose();
    },
    update(dt: number) {
      if (t === target) return;
      t += (target - t) * Math.min(1, dt * 4);
      pose();
    },
  };
}

// ---------------------------------------------------------------- 整场
export interface WorldStats {
  units: number;
  tris: number;
  draws: number;
}

export interface World {
  doors: DoorPair;
  corridor: Corridor;
  unitRoots: ReadonlyMap<string, THREE.Group>;
  stats: WorldStats;
  setWireframe(on: boolean): void;
  update(dt: number): void;
  readonly manifest: any;
}

export interface WorldOptions {
  signal?: AbortSignal;
  base?: string;
  units?: string[];
  boats?: boolean;
  doors?: boolean;
  corridor?: number | false;
  corridorVisible?: boolean;
  corridorVault?: boolean;
  corridorLights?: boolean;
  onUnit?(loaded: number, total: number, key: string): void;
}

export async function createWorld(scene: THREE.Scene, opts: WorldOptions = {}): Promise<World> {
  const base = opts.base ?? BASE;
  const draco = new DRACOLoader().setDecoderPath(base + 'draco/');
  const loader = new GLTFLoader().setDRACOLoader(draco);
  try {
    const world = await loadWorld(scene, opts, base, loader);
    // 等正在解码的任务结束再释放 Worker，避免中途终止使加载 Promise 一直挂起。
    opts.signal?.throwIfAborted();
    opts.signal?.addEventListener('abort', () => draco.dispose(), { once: true });
    return world;
  } catch (err) {
    draco.dispose();
    throw err;
  }
}

async function loadWorld(scene: THREE.Scene, opts: WorldOptions, base: string, loader: GLTFLoader): Promise<World> {
  const units = opts.units ?? UNITS;
  const load = (url: string) => new Promise<THREE.Group>((res, rej) => loader.load(url, (g) => res(g.scene), undefined, rej));

  // manifest 不缓存；各单元按 manifest.build 加查询串，换模型后不会被浏览器旧缓存顶掉
  const manifest = await fetch(base + 'scene/manifest.json', { cache: 'no-cache', signal: opts.signal }).then((r) => r.json());
  const bust = manifest.build ? `?b=${manifest.build}` : '';
  const gltfs = await Promise.all(units.map((k) => load(base + `scene/${k}_lod0.glb` + bust)));
  opts.signal?.throwIfAborted();
  const unitRoots = new Map<string, THREE.Group>();

  gltfs.forEach((g, i) => {
    function setShadows(object: THREE.Object3D, forest = false): void {
      const foliage = forest || object.userData.foliage_sector === true;
      if (object instanceof THREE.Mesh) {
        object.castShadow = !foliage;
        object.receiveShadow = !foliage;
      }
      for (const child of object.children) setShadows(child, foliage);
    }
    setShadows(g);
    unitRoots.set(units[i], g);
    scene.add(g);
    opts.onUnit?.(i + 1, units.length, units[i]);
  });

  if (opts.boats !== false) {
    for (const b of BOATS) {
      opts.signal?.throwIfAborted();
      const g = await load(base + b.file + bust);
      const root = g.children[0];
      if (b.flip && root) root.rotation.y = Math.PI;
      g.traverse((o: any) => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });
      scene.add(g);
    }
  }

  opts.signal?.throwIfAborted();
  const doors = opts.doors === false
    ? ({ roots: [], isOpen: false, setOpen() {}, setProgress() {}, update() {} } satisfies DoorPair)
    : await loadDoors(loader, base);
  doors.roots.forEach((r) => scene.add(r));

  const corridor = new Corridor(loader, base, {
    bays: 6,
    withEntry: !opts.corridorVault,
    withVault: opts.corridorVault,
    lights: opts.corridorLights,
    withFloor: true,
    withCarpet: true,
    withEnd: false,
  });
  if (opts.corridor !== false) {
    opts.signal?.throwIfAborted();
    await corridor.setBays(typeof opts.corridor === 'number' ? opts.corridor : 6);
    corridor.group.visible = opts.corridorVisible ?? true;
    scene.add(corridor.group);
  }

  const tris = manifest.units?.reduce(
    (total: number, unit: { key: string; tris: number }) => total + (unitRoots.has(unit.key) ? unit.tris : 0), 0,
  ) ?? manifest.total_tris ?? 0;
  const stats: WorldStats = { units: units.length, tris, draws: 0 };

  return {
    doors,
    corridor,
    unitRoots,
    stats,
    manifest,
    setWireframe(on: boolean) {
      scene.traverse((o: any) => {
        const m = o.material;
        if (!o.isMesh || !m) return;
        (Array.isArray(m) ? m : [m]).forEach((mat: any) => { if ('wireframe' in mat) mat.wireframe = on; });
      });
    },
    update(dt: number) {
      doors.update(dt);
    },
  };
}
