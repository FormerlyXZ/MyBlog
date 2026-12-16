/**
 * 城门漫游（/archive/）—— 归档文章的 3D 展廊。
 *
 * 结构：
 *   1. 门外（城楼 + 江面），点「推开城门」两扇门向内开，镜头推进门洞；
 *   2. 长廊里每榀左右各挂一幅画，一幅画 = 一篇文章（画布贴图由标题/日期/封面现画）；
 *   3. 滚轮/方向键前行，鼠标悬停高亮，点击进入文章。
 *
 * 场景装配全部走 src/scripts/archive/world/，这里不重复加载逻辑。
 */
import * as THREE from 'three';
import { onBeforeSwap, onPageLoad } from '../pageload';
import { corsMediaUrl } from '../../utils/media';
import { createWater } from './water';
import { createWorld, UNITS } from './world/index';
import { applyTimeAt, hourToSlider, type TimePreset } from './world/lighting';
import { createSky } from './world/sky';
import { connectRiverfront } from './world/riverfront';
import { bindCityClock, localMinute } from './clock';
import { bindCityArticle } from './article';

interface Post {
  id: string;
  title: string;
  desc: string;
  url: string;
  dateISO: string;
  dateLabel: string;
  words: string;
  cover: string;
  tags: string[];
  chapters?: { title: string; url: string }[];
}

// ClientRouter 会复用脚本，每次进入归档都要为新画布创建独立的场景和滚动状态。
let unmountCity: (() => void) | undefined;
onBeforeSwap(() => {
  unmountCity?.();
  unmountCity = undefined;
});
onPageLoad(() => {
  const canvas = document.querySelector<HTMLCanvasElement>('[data-city-canvas]');
  if (canvas) unmountCity = mountCity(canvas);
});

function mountCity(canvas: HTMLCanvasElement) {
  const controller = new AbortController();
  const { signal } = controller;
  let animationFrame = 0;
  const DATA: { posts: Post[]; title: string } = JSON.parse(
    document.getElementById('city-data')!.textContent || '{"posts":[]}',
  );

  const elTitle = document.querySelector<HTMLElement>('[data-city-title]')!;
  const elDate = document.querySelector<HTMLElement>('[data-city-date]')!;
  const elNo = document.querySelector<HTMLElement>('[data-city-no]')!;
  const elMeta = document.querySelector<HTMLElement>('[data-city-meta]')!;
  const elEnter = document.querySelector<HTMLElement>('[data-city-enter]')!;
  const elHint = document.querySelector<HTMLElement>('[data-city-hint]')!;
  const elLoading = document.querySelector<HTMLElement>('[data-city-loading]')!;
  const btnOpen = document.querySelector<HTMLButtonElement>('[data-city-open]')!;
  const elTime = document.querySelector<HTMLElement>('[data-city-time]')!;

  // ---------------------------------------------------------------- 渲染器
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, matchMedia('(max-width: 640px)').matches ? 1.25 : 1.45));
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.shadowMap.autoUpdate = false;

  /** 画布尺寸跟着元素走（sticky 舞台的高度不一定是 innerHeight） */
  function sizeToCanvas(): void {
    const w = canvas.clientWidth || innerWidth;
    const h = canvas.clientHeight || innerHeight;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    water.setSize(w, h);
  }

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(52, 1, 0.1, 12000);
  camera.layers.enable(1);
  camera.position.set(0, 2.6, 9.5);
  const sky = createSky(scene, 3200);

  const sun = new THREE.DirectionalLight(0xffb066, 3.4);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1536, 1536);
  sun.shadow.camera.near = 5;
  sun.shadow.camera.far = 320;
  const d = 40;
  Object.assign(sun.shadow.camera, { left: -d, right: d, top: d, bottom: -d });
  sun.shadow.bias = -0.0008;
  scene.add(sun);
  const hemi = new THREE.HemisphereLight(0x9fc0e8, 0x6b5a44, 0.85);
  scene.add(hemi);

  const water = createWater({ y: -1.2, size: 1400, resolution: 0.4, reflectionInterval: 55, fogScale: 0.45 });
  scene.add(water.mesh);
  // One constant point-light layout keeps the shader programs stable during entry.
  const lights = Array.from({ length: 5 }, () => new THREE.PointLight(0xffae68, 0, 8, 2));
  scene.add(...lights);
  canvas.style.visibility = 'hidden';
  sizeToCanvas();
  const canvasObserver = new ResizeObserver(sizeToCanvas);
  canvasObserver.observe(canvas);

  // ---------------------------------------------------------------- 时间
  const handles = { sun, hemi, renderer, scene, water };
  let sceneMinute = localMinute();
  let preset: TimePreset = applyTimeAt(handles, hourToSlider(sceneMinute / 60));
  let riverfront: ReturnType<typeof connectRiverfront> | undefined;

  function setMinute(minute: number): void {
    sceneMinute = minute;
    preset = applyTimeAt(handles, hourToSlider(minute / 60));
    riverfront?.setHour(minute / 60);
    water.setPreset({ sunDir: sun.position });
    renderer.shadowMap.needsUpdate = true;
    Object.assign(water.mesh, { forceUpdate: true });
    sky.update(preset);
    if (interior) applyInteriorFog();
  }

  // ---------------------------------------------------------------- 室内雾
  // 长廊一次铺 216 m，靠雾把它"吃"掉：只看得到前面 ~50 m，尽头永远在雾里。
  let interior = false;
  let savedFog: { color: number; near: number; far: number } | null = null;

  function applyInteriorFog(): void {
    const f = scene.fog as THREE.Fog | null;
    if (!f) return;
    f.color.setHex(0x2a1d16);
    f.near = 14;
    f.far = 92;
  }

  function setInterior(on: boolean): void {
    if (interior === on) return;
    interior = on;
    const f = scene.fog as THREE.Fog | null;
    if (!f) return;
    if (on) {
      savedFog = { color: f.color.getHex(), near: f.near, far: f.far };
      applyInteriorFog();
    } else if (savedFog) {
      f.color.setHex(savedFog.color);
      f.near = savedFog.near;
      f.far = savedFog.far;
    }
  }

  const stopClock = bindCityClock(setMinute);

  // ---------------------------------------------------------------- 画作
  const TUNNEL_START = 3.905;
  const BAY_LEN = 6;
  const CORRIDOR_Y = 0.88;
  const PER_BAY = 2;
  const BAYS = Math.ceil(DATA.posts.length / PER_BAY) + 15;

  const SERIF = '"Songti SC", "Noto Serif CJK SC", "Source Han Serif SC", "SimSun", Georgia, serif';
  const MONO = '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  const SANS = '"PingFang SC", "Noto Sans SC", "Microsoft YaHei", sans-serif';

  function wrapLines(g: CanvasRenderingContext2D, text: string, maxW: number, maxLines: number): string[] {
    const out: string[] = [];
    let line = '';
    for (const ch of [...text]) {
      if (ch === '\n') { out.push(line); line = ''; if (out.length >= maxLines) return out; continue; }
      if (g.measureText(line + ch).width > maxW && line) {
        out.push(line);
        line = '';
        if (out.length >= maxLines) return out;
      }
      line += ch;
    }
    if (line) out.push(line);
    return out.slice(0, maxLines);
  }

  function drawCover(g: CanvasRenderingContext2D, img: HTMLImageElement, x: number, y: number, w: number, h: number): void {
    const s = Math.max(w / img.width, h / img.height);
    const dw = img.width * s;
    const dh = img.height * s;
    g.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
  }

  /**
   * 一幅画 = 一张展览海报：上半封面、下半标题/日期/字数/摘要（与现网 archive-hall 一致）。
   * 返回 canvas，封面载入后再调一次重绘。
   */
  function drawPoster(c: HTMLCanvasElement, post: Post, index: number, cover?: HTMLImageElement): void {
    const W = c.width;
    const H = c.height;
    const g = c.getContext('2d')!;
    const px = 54;
    const pw = W - px * 2;
    const ph = 560;

    g.clearRect(0, 0, W, H);
    // 纸底
    g.fillStyle = '#f2ecdd';
    g.fillRect(0, 0, W, H);
    let seed = (index + 1) * 9301;
    const rnd = () => ((seed = (seed * 9301 + 49297) % 233280) / 233280);
    for (let i = 0; i < 6000; i++) {
      g.fillStyle = rnd() > 0.5 ? 'rgba(255,255,255,0.35)' : 'rgba(120,102,74,0.05)';
      g.fillRect(rnd() * W, rnd() * H, 1, 1);
    }

    // 封面
    g.save();
    g.beginPath();
    g.rect(px, 54, pw, ph);
    g.clip();
    if (cover) {
      drawCover(g, cover, px, 54, pw, ph);
    } else {
      const grad = g.createLinearGradient(px, 54, px + pw, 54 + ph);
      grad.addColorStop(0, '#3d4a5c');
      grad.addColorStop(0.55, '#6d7a86');
      grad.addColorStop(1, '#2a3038');
      g.fillStyle = grad;
      g.fillRect(px, 54, pw, ph);
    }
    // 封面压暗（压字用）
    const shade = g.createLinearGradient(0, 54 + ph * 0.45, 0, 54 + ph);
    shade.addColorStop(0, 'rgba(8,10,14,0)');
    shade.addColorStop(1, 'rgba(8,10,14,0.72)');
    g.fillStyle = shade;
    g.fillRect(px, 54 + ph * 0.45, pw, ph * 0.55);

    // 封面左下：栏目；右上：序号
    g.fillStyle = 'rgba(246,240,226,0.92)';
    g.font = `500 26px ${MONO}`;
    g.textAlign = 'left';
    g.textBaseline = 'alphabetic';
    g.fillText((post.tags[0] || '随笔').toUpperCase(), px + 34, 54 + ph - 40);
    g.font = `700 132px ${SERIF}`;
    g.textAlign = 'right';
    g.fillStyle = 'rgba(246,240,226,0.88)';
    g.fillText(String(index + 1).padStart(2, '0'), px + pw - 30, 54 + 150);
    g.restore();

    // 金色细边
    g.strokeStyle = 'rgba(168,136,78,0.75)';
    g.lineWidth = 2;
    g.strokeRect(px - 8, 54 - 8, pw + 16, ph + 16);

    // 标题
    let y = 54 + ph + 86;
    g.textAlign = 'left';
    g.fillStyle = '#15130f';
    g.font = `600 62px ${SERIF}`;
    const lines = wrapLines(g, post.title, pw, 3);
    lines.forEach((l, i) => g.fillText(l, px, y + i * 72));
    y += (lines.length - 1) * 72;

    // 分隔
    y += 52;
    g.strokeStyle = 'rgba(90,74,50,0.35)';
    g.lineWidth = 2;
    g.beginPath();
    g.moveTo(px, y);
    g.lineTo(px + pw, y);
    g.stroke();

    // 元信息
    y += 40;
    g.fillStyle = '#6b5c43';
    g.font = `500 24px ${MONO}`;
    g.fillText(`${post.dateLabel}  ·  ${post.words} 字`, px, y);

    // 摘要
    if (post.desc) {
      y += 52;
      g.fillStyle = '#4a4438';
      g.font = `400 27px ${SANS}`;
      wrapLines(g, post.desc, pw, 2).forEach((l, i) => g.fillText(l, px, y + i * 40));
    }
  }

  function paintingTexture(post: Post, index: number): THREE.CanvasTexture {
    const c = document.createElement('canvas');
    c.width = 900;
    c.height = 1200;
    drawPoster(c, post, index);
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 8;
    // 封面异步载入后重绘（与现网一致：先出字形，再补封面）
    // 跨域图床地址必须带 crossOrigin + CORS 缓存标，否则画进 canvas 后 WebGL 上传纹理会报 SecurityError
    if (post.cover) {
      const img = new Image();
      img.decoding = 'async';
      if (/^https?:\/\//i.test(post.cover)) img.crossOrigin = 'anonymous';
      img.onload = () => {
        if (signal.aborted) return;
        try {
          drawPoster(c, post, index, img);
          t.needsUpdate = true;
        } catch {
          /* 兜底：跨域被拒时保留已绘制的文字海报，不中断 WebGL 渲染 */
        }
      };
      img.src = corsMediaUrl(post.cover);
    }
    return t;
  }

  interface Painting {
    mesh: THREE.Mesh;
    frame: THREE.Mesh;
    index: number;
    busy: boolean;
    target: number;
  }

  const paintings: Painting[] = [];

  const FRAME_GEO = new THREE.BoxGeometry(1.72, 2.12, 0.07);
  const FRAME_MAT = new THREE.MeshStandardMaterial({ color: 0x201a16, roughness: 0.55, metalness: 0.1 });
  // 3:4 海报
  const PLANE_GEO = new THREE.PlaneGeometry(1.46, 1.95);

  /** 每篇文章一张画布贴图，按帖号缓存：走廊无限循环时反复复用，不重复画 */
  const posterCache = new Map<number, THREE.Texture>();
  function posterFor(index: number): THREE.Texture {
    const n = DATA.posts.length;
    if (!n) return new THREE.Texture();
    const key = ((index % n) + n) % n;
    let t = posterCache.get(key);
    if (!t) {
      t = paintingTexture(DATA.posts[key], key);
      posterCache.set(key, t);
    }
    return t;
  }

  /** 在某一榀的左墙挂两幅画（slot 0 靠门、1 靠里） */
  function hangPainting(bayGroup: THREE.Group, slot: number): Painting {
    const x = -2.28;
    const y = CORRIDOR_Y + 2.15;
    const z = slot === 0 ? 1.35 : -1.35;

    const frame = new THREE.Mesh(FRAME_GEO, FRAME_MAT);
    frame.position.set(x, y, z);
    frame.rotation.y = Math.PI / 2;
    frame.castShadow = true;
    bayGroup.add(frame);

    const mat = new THREE.MeshStandardMaterial({
      map: posterFor(0),
      roughness: 0.78,
      metalness: 0.0,
      emissive: new THREE.Color(0xffffff),
      emissiveIntensity: 0,
    });
    const mesh = new THREE.Mesh(PLANE_GEO, mat);
    mesh.position.set(x + 0.045, y, z);
    mesh.rotation.y = Math.PI / 2;
    bayGroup.add(mesh);

    const p: Painting = { mesh, frame, index: -1, busy: false, target: 0 };
    paintings.push(p);
    return p;
  }

  /** 给一幅画换上第 index 篇文章；没有这篇文章就把画和画框一起收起来 */
  function assignPainting(p: Painting, index: number): void {
    const n = DATA.posts.length;
    if (index < 0 || index >= n) {
      p.index = -1;
      p.mesh.visible = false;
      p.frame.visible = false;
      p.mesh.userData = {};
      return;
    }
    p.index = index;
    p.mesh.visible = true;
    p.frame.visible = true;
    const mat = p.mesh.material as THREE.MeshStandardMaterial;
    mat.map = posterFor(index);
    mat.needsUpdate = true;
    p.mesh.userData = { post: DATA.posts[index], index };
  }

  // ---------------------------------------------------------------- 相机：外景航拍 → 城门 → 长廊
  const FLIGHT_SEC = 15;
  const ENTER_SEC = 3.6;

  const GATE_CAM = new THREE.Vector3(0, 3.6, 9.4);
  const GATE_LOOK = new THREE.Vector3(0, 3.0, 0.4);
  const IN_CAM = new THREE.Vector3(0.9, CORRIDOR_Y + 2.15, -5.2);
  /** 室内视线：相机略靠右、朝左前方约 26° */
  const IN_DIR = new THREE.Vector3(-Math.sin(Math.PI * 46 / 180), -0.02, -Math.cos(Math.PI * 46 / 180)).normalize();
  const IN_LOOK = IN_CAM.clone().addScaledVector(IN_DIR, 12);
  /** 左墙位置（与画作贴墙的 x 一致） */
  const ROOM_WALL = -2.28;
  /** 特写机位/注视点（点击画后平滑插值过去） */
  /** 开场俯视小镇的注视点（城楼与石桥之间） */
  const TOWN_LOOK = new THREE.Vector3(8, 59, 34);

  /** 无人机航线：左前高处 → 落到河面 → 顺流穿过桥洞 → 抬升对准城门 */
  const flightPos = new THREE.CatmullRomCurve3([
    new THREE.Vector3(-122, 108, 175),
    new THREE.Vector3(-92, 60, 116),
    new THREE.Vector3(-78, 28, 82),
    new THREE.Vector3(-68, 15, 60),
    new THREE.Vector3(-60, 11, 45),
    new THREE.Vector3(-54, 8.5, 36),
    new THREE.Vector3(-48, 4.2, 31),
    new THREE.Vector3(-38, 1.6, 28),
    new THREE.Vector3(-26, 1.15, 26),
    new THREE.Vector3(-14, 1.05, 23),
    new THREE.Vector3(-9, 2.4, 17),
    new THREE.Vector3(-4, 3.4, 12),
    new THREE.Vector3(0, 2.8, 9.6),
    GATE_CAM.clone(),
  ], false, 'catmullrom', 0.35);

  // 一条时间轴 u：0–1 航拍，1–U_IN 推门入廊，之后按米数在长廊里走
  const U_ENTER = 0.16;
  const U_IN = 1 + U_ENTER;
  const M_PER_U = 40;
  const FLIGHT_SHARE = 0.55;
  const PAINTING_CLEARANCE = 0.08;
  const MAX_ARCHIVE_TRAVEL = 6;
  const CURTAIN_OPAQUE_AT = 0.88;

  const track = document.querySelector<HTMLElement>('[data-city-track]')!;
  const stage = document.querySelector<HTMLElement>('[data-city]')!;
  const curtain = document.querySelector<HTMLElement>('[data-city-curtain]')!;
  const lookAt = new THREE.Vector3();
  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  const doorMeshes: THREE.Mesh[] = [];
  const narrow = matchMedia('(max-width: 640px)');
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const clock = new THREE.Clock();

  const ease = (x: number): number => x * x * (3 - 2 * x);
  let u = 0;
  let progress = 0;
  let trackTop = 0;
  let scrollDistance = 1;
  let archiveRevealDistance = 1;
  let archiveProgress = 0;
  let galleryDistance = 1;
  let archiveCovered = false;
  let autoEntry: { elapsed: number } | null = null;
  let doorProgress = 0;
  let world: Awaited<ReturnType<typeof createWorld>>;
  let focus: Painting | null = null;
  let hovered: Painting | null = null;
  let pointerOverCanvas = false;
  let returnAim: { target: THREE.Vector3; z: number } | null = null;

  interface ViewPose {
    position: THREE.Vector3;
    rotation: THREE.Quaternion;
    fov: number;
  }
  const poseCamera = new THREE.PerspectiveCamera();
  let transition: { from: ViewPose; to: ViewPose; elapsed: number; seconds: number } | null = null;
  const article = bindCityArticle(
    step => { if (focus) focusOn(paintings[focus.index + step]); },
    () => closeFocus(),
  );

  function readProgress(): void {
    const offset = scrollY - trackTop;
    progress = THREE.MathUtils.clamp(offset / scrollDistance, 0, 1);
    const reveal = offset - scrollDistance;
    const fade = THREE.MathUtils.clamp(reveal / archiveRevealDistance, 0, 1);
    if (archiveProgress !== fade) {
      archiveProgress = fade;
      curtain.style.opacity = String(THREE.MathUtils.smoothstep(fade, 0, CURTAIN_OPAQUE_AT));
      stage.inert = fade >= CURTAIN_OPAQUE_AT;
    }
    const covered = reveal >= archiveRevealDistance - 0.5;
    if (covered !== archiveCovered) {
      archiveCovered = covered;
      stage.toggleAttribute('data-covered', covered);
    }
  }

  function measureTrack(): void {
    const rect = track.getBoundingClientRect();
    trackTop = rect.top + scrollY;
    scrollDistance = Math.max(1, rect.height - canvas.clientHeight);
    archiveRevealDistance = Math.max(1, rect.height - scrollDistance);
    readProgress();
  }

  function uForProgress(p: number): number {
    if (Math.abs(p - FLIGHT_SHARE) * scrollDistance < 1) return U_IN;
    if (p <= FLIGHT_SHARE) return (p / FLIGHT_SHARE) * U_IN;
    return U_IN + ((p - FLIGHT_SHARE) / (1 - FLIGHT_SHARE)) * galleryDistance / M_PER_U;
  }

  function routeTarget(): number {
    const galleryEnd = uForProgress(progress);
    if (archiveProgress === 0 || reduceMotion.matches) return galleryEnd;
    // Keep walking at the gallery's scroll pace as the archive rises over the stage.
    const metersPerPixel = galleryDistance / ((1 - FLIGHT_SHARE) * scrollDistance);
    const archiveTravel = Math.min(MAX_ARCHIVE_TRAVEL, archiveRevealDistance * metersPerPixel);
    return galleryEnd + archiveProgress * archiveTravel / M_PER_U;
  }

  function syncScroll(value: number): void {
    const p = value <= U_IN
      ? value / U_IN * FLIGHT_SHARE
      : FLIGHT_SHARE + (value - U_IN) * M_PER_U / galleryDistance * (1 - FLIGHT_SHARE);
    scrollTo({ top: trackTop + p * scrollDistance, behavior: 'instant' });
    readProgress();
  }

  function focusWorldZ(p: Painting): number {
    return (p.mesh.parent?.position.z ?? 0) + p.mesh.position.z;
  }

  function photoTarget(painting: Painting): THREE.Vector3 {
    return new THREE.Vector3(ROOM_WALL + 0.06, CORRIDOR_Y + 2.15, focusWorldZ(painting));
  }

  function snapshot(camera: THREE.PerspectiveCamera): ViewPose {
    return { position: camera.position.clone(), rotation: camera.quaternion.clone(), fov: camera.fov };
  }

  function aim(position: THREE.Vector3, target: THREE.Vector3, fov: number): ViewPose {
    poseCamera.position.copy(position);
    poseCamera.lookAt(target);
    poseCamera.fov = fov;
    return snapshot(poseCamera);
  }

  function animateTo(pose: ViewPose, seconds: number): void {
    transition = { from: snapshot(camera), to: pose, elapsed: 0, seconds };
  }

  function focusPose(painting: Painting): ViewPose {
    const target = photoTarget(painting);
    const position = new THREE.Vector3(1.55, CORRIDOR_Y + 2.15, target.z);
    if (narrow.matches) target.y -= 0.71;
    else target.z -= 1.02;
    return aim(position, target, narrow.matches ? 52 : 43);
  }

  function focusOn(painting?: Painting): void {
    if (!painting) return;
    autoEntry = null;
    if (u < U_IN) {
      u = U_IN;
      syncScroll(u);
    }
    focus = painting;
    paintHover(null);
    article.show(DATA.posts[painting.index], painting.index, paintings.length);
    animateTo(focusPose(painting), 0.74);
  }

  function closeFocus(): void {
    if (!focus) return;
    const target = photoTarget(focus);
    const previous = paintings[focus.index - 1];
    const z = previous ? Math.min(IN_CAM.z, focusWorldZ(previous)) : IN_CAM.z;
    focus = null;
    article.hide();
    canvas.focus({ preventScroll: true });
    returnAim = { target, z };
    u = U_IN + (IN_CAM.z - z) / M_PER_U;
    syncScroll(u);
    animateTo(aim(new THREE.Vector3(IN_CAM.x, IN_CAM.y, z), target, 52), 0.68);
  }

  function moveTo(value: number): void {
    autoEntry = null;
    syncScroll(value);
  }

  function stopAutoEntry(): void {
    if (!autoEntry) return;
    autoEntry = null;
    syncScroll(u);
  }

  function advanceRoute(dt: number): void {
    if (focus) return;
    if (autoEntry) {
      autoEntry.elapsed += dt;
      const ramp = THREE.MathUtils.smoothstep(autoEntry.elapsed, 0, 0.55);
      // Keep exterior flight and the shorter doorway push on separate durations.
      const speed = u < 1 ? 1 / FLIGHT_SEC : U_ENTER / ENTER_SEC;
      u = Math.min(U_IN, u + ramp * speed * dt);
      if (u >= U_IN) {
        autoEntry = null;
        syncScroll(U_IN);
      }
      return;
    }
    const target = routeTarget();
    u = THREE.MathUtils.damp(u, target, 6, dt);
    if (Math.abs(target - u) < 1e-5) u = target;
  }

  function placeRouteCamera(entering: number): void {
    let fov = 52;
    if (u < 1) {
      const k = ease(u);
      fov += 7 * (1 - THREE.MathUtils.smoothstep(u, 0.02, 0.25));
      camera.position.copy(flightPos.getPointAt(k));
      flightPos.getPointAt(Math.min(1, k + 0.12), lookAt);
      lookAt.y += 1.1;
      if (k < 0.16) lookAt.lerp(TOWN_LOOK, 1 - ease(k / 0.16));
      if (riverfront?.millLook) {
        const approach = THREE.MathUtils.smoothstep(k, 0.61, 0.71);
        const leave = 1 - THREE.MathUtils.smoothstep(k, 0.778, 0.84);
        lookAt.lerp(riverfront.millLook, 0.68 * approach * leave);
      }
      if (k > 0.82) lookAt.lerp(GATE_LOOK, ease((k - 0.82) / 0.18));
      returnAim = null;
    } else if (u < U_IN) {
      const k = ease(entering);
      camera.position.lerpVectors(GATE_CAM, IN_CAM, k);
      lookAt.lerpVectors(GATE_LOOK, IN_LOOK, k);
      returnAim = null;
    } else {
      let z = IN_CAM.z - (u - U_IN) * M_PER_U;
      if (returnAim && Math.abs(z - returnAim.z) < 0.015) z = returnAim.z;
      camera.position.set(IN_CAM.x, IN_CAM.y, z);
      lookAt.copy(camera.position).addScaledVector(IN_DIR, 12);
      if (returnAim) {
        const drift = Math.abs(z - returnAim.z);
        if (drift >= 2.8) returnAim = null;
        else {
          const direction = returnAim.target.clone().sub(camera.position).normalize();
          direction.multiplyScalar(12).add(camera.position);
          lookAt.lerp(direction, 1 - THREE.MathUtils.smoothstep(drift, 0.0, 2.8));
        }
      }
    }
    camera.lookAt(lookAt);
    setFov(fov);
  }

  function setFov(fov: number): void {
    if (Math.abs(camera.fov - fov) < 0.01) return;
    camera.fov = fov;
    camera.updateProjectionMatrix();
  }

  function placeCamera(dt: number, entering: number): void {
    if (transition) {
      const { from, to, seconds } = transition;
      transition.elapsed += dt;
      const t = ease(Math.min(1, transition.elapsed / seconds));
      camera.position.lerpVectors(from.position, to.position, t);
      camera.quaternion.slerpQuaternions(from.rotation, to.rotation, t);
      setFov(THREE.MathUtils.lerp(from.fov, to.fov, t));
      if (t === 1) transition = null;
    } else if (!focus) {
      placeRouteCamera(entering);
    }
  }

  function pick(x: number, y: number): Painting | null {
    if (u < U_IN && doorProgress < 0.52 || progress >= 1) return null;
    const rect = canvas.getBoundingClientRect();
    pointer.set((x - rect.left) * 2 / rect.width - 1, 1 - (y - rect.top) * 2 / rect.height);
    raycaster.setFromCamera(pointer, camera);
    const hit = raycaster.intersectObjects(paintingMeshes, false)[0];
    if (!hit) return null;
    if (u < U_IN && camera.position.z > -TUNNEL_START) {
      const { origin, direction } = raycaster.ray;
      for (const z of [0, -TUNNEL_START]) {
        const distance = (z - origin.z) / direction.z;
        if (distance > 0 && Math.abs(origin.x + direction.x * distance) > 1.86) return null;
      }
      if (raycaster.intersectObjects(doorMeshes, false).some(door => door.distance < hit.distance)) return null;
    }
    return paintings[hit.object.userData.index] ?? null;
  }

  function paintHover(p: Painting | null): void {
    if (hovered === p) return;
    if (hovered) hovered.target = 0;
    if (p) p.target = 1;
    hovered = p;
    canvas.style.cursor = p ? 'pointer' : '';
    elMeta.hidden = !p || !!focus;
    if (p && !focus) {
      const post = DATA.posts[p.index];
      elNo.textContent = `${p.index + 1} / ${DATA.posts.length}`;
      elTitle.textContent = post.title;
      elDate.textContent = `${post.dateLabel} · ${post.words}字`;
    }
  }

  let pointerX = 0, pointerY = 0;
  const paintingMeshes: THREE.Mesh[] = [];
  const wideForest: THREE.Group[] = [];

  function prepareReflectionLayers(): void {
    const alpine = world.unitRoots.get('arc_alpine_forest');
    alpine?.traverse(object => { if (object instanceof THREE.Mesh) object.layers.set(1); });
    world.unitRoots.get('arc_hinterland')?.traverse(object => {
      if (object.userData.foliage_sector) {
        object.traverse(plant => { if (plant instanceof THREE.Mesh) plant.layers.set(1); });
      }
    });
  }

  async function boot(): Promise<void> {
    world = await createWorld(scene, {
      signal,
      corridor: BAYS, corridorVisible: false, corridorVault: true, corridorLights: false,
      units: UNITS.filter(unit => unit !== 'arc_interior').concat('arc_hinterland', 'arc_riverfront', 'arc_alpine_forest'),
    });
    signal.throwIfAborted();
    const riverRoot = world.unitRoots.get('arc_riverfront');
    if (riverRoot) riverfront = connectRiverfront(riverRoot, water, scene, lights);
    for (const key of ['arc_hinterland', 'arc_alpine_forest']) {
      const root = world.unitRoots.get(key);
      if (root) wideForest.push(root);
    }
    prepareReflectionLayers();
    for (const root of world.doors.roots) {
      root.traverse(object => { if (object instanceof THREE.Mesh) doorMeshes.push(object); });
    }
    for (let index = 0; index < DATA.posts.length; index++) {
      const bay = world.corridor.bays[Math.floor(index / PER_BAY)];
      const painting = hangPainting(bay.group, index % PER_BAY);
      assignPainting(painting, index);
      paintingMeshes.push(painting.mesh);
      renderer.initTexture(posterFor(index));
    }
    const last = paintings.at(-1);
    // Align the archive reveal with the far edge of the last frame.
    if (last) galleryDistance = IN_CAM.z - focusWorldZ(last) + FRAME_GEO.parameters.width / 2 + PAINTING_CLEARANCE;
    setMinute(sceneMinute);
    measureTrack();
    u = routeTarget();

    // Warm the gallery from a real entry pose before revealing the canvas.
    const warmCamera = camera.clone();
    warmCamera.position.copy(IN_CAM);
    warmCamera.lookAt(IN_LOOK);
    world.corridor.group.visible = true;
    for (const root of wideForest) root.visible = false;
    riverfront?.update(0, false, warmCamera.position);
    updateGalleryLights(warmCamera.position.z);
    await renderer.compileAsync(scene, warmCamera);
    signal.throwIfAborted();
    renderer.render(scene, warmCamera);

    world.corridor.group.visible = false;
    for (const root of wideForest) root.visible = true;
    placeRouteCamera(0);
    riverfront?.update(0, true, camera.position);
    renderer.shadowMap.needsUpdate = true;
    await renderer.compileAsync(scene, camera);
    signal.throwIfAborted();
    renderer.render(scene, camera);

    canvas.style.visibility = '';
    elLoading.hidden = true;
    elTime.hidden = false;

    Object.assign(window, { __ready: true, __city: {
      open() { btnOpen.click(); },
      walkTo(m: number) { moveTo(U_IN + m / M_PER_U); },
      skip() { moveTo(1); },
      focusInfo() { return focus ? { index: focus.index, z: focusWorldZ(focus), cam: camera.position.toArray() } : null; },
      camInfo() { return { u, travel: Math.max(0, (u - U_IN) * M_PER_U), pos: camera.position.toArray(), rot: [camera.rotation.x, camera.rotation.y], fov: camera.fov }; },
      setDir(yawDeg: number, pitch: number) {
        const angle = yawDeg * Math.PI / 180;
        IN_DIR.set(-Math.sin(angle), pitch, -Math.cos(angle)).normalize();
      },
      probe(name: string) {
        const node = scene.getObjectByName(name);
        if (!node) return null;
        const box = new THREE.Box3().setFromObject(node);
        return { min: box.min.toArray(), max: box.max.toArray() };
      },
      hit(nx = 0, ny = 0) {
        const ray = new THREE.Raycaster();
        ray.setFromCamera(new THREE.Vector2(nx, ny), camera);
        const meshes: THREE.Mesh[] = [];
        scene.traverseVisible(object => { if (object instanceof THREE.Mesh) meshes.push(object); });
        const hit = ray.intersectObjects(meshes, false)[0];
        return hit ? { name: hit.object.name, point: hit.point.toArray(), dist: hit.distance } : null;
      },
      sweep(steps = 160) {
        const ray = new THREE.Raycaster();
        const from = new THREE.Vector3(), to = new THREE.Vector3(), delta = new THREE.Vector3();
        const meshes: THREE.Mesh[] = [];
        scene.traverse(object => { if (object instanceof THREE.Mesh) meshes.push(object); });
        const hits: { t: number; obj: string; d: number }[] = [];
        for (let i = 0; i < steps && hits.length < 24; i++) {
          flightPos.getPointAt(i / steps, from);
          flightPos.getPointAt((i + 1) / steps, to);
          delta.subVectors(to, from);
          ray.far = delta.length() + 0.5;
          ray.set(from, delta.normalize());
          const hit = ray.intersectObjects(meshes, false)[0];
          if (hit) hits.push({ t: i / steps, obj: hit.object.name, d: hit.distance });
        }
        return hits;
      },
      phase() { return u < 1 ? 'flight' : u < U_IN ? 'enter' : 'inside'; },
      progress() { return u; },
      camera, renderer, scene, paintings, world,
    } });
  }

  function updateGalleryLights(z: number): void {
    for (const lamp of lights) {
      lamp.distance = 13;
      lamp.color.setHex(0xffd2a0);
    }
    world.corridor.updateLights(z, lights);
  }

  btnOpen.addEventListener('click', () => {
    if (u < 1 && !autoEntry) autoEntry = { elapsed: 0 };
  });

  addEventListener('scroll', () => {
    readProgress();
    if (focus) syncScroll(u);
    else if (autoEntry) autoEntry = null;
  }, { passive: true, signal });
  addEventListener('resize', () => {
    measureTrack();
    if (focus) animateTo(focusPose(focus), 0.35);
  }, { signal });
  const trackObserver = new ResizeObserver(measureTrack);
  trackObserver.observe(track);
  addEventListener('wheel', event => {
    if (event.target instanceof Element && event.target.closest('[data-city-article-body]')) return;
    stopAutoEntry();
    if (focus) event.preventDefault();
  }, { passive: false, signal });
  canvas.addEventListener('touchstart', stopAutoEntry, { passive: true });
  addEventListener('keydown', event => {
    if (event.key === 'Escape' && focus) closeFocus();
    else if (['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End', ' '].includes(event.key)
      && event.target instanceof Element && !event.target.closest('.city-hud')) stopAutoEntry();
  }, { signal });

  canvas.addEventListener('pointermove', event => {
    pointerOverCanvas = event.pointerType === 'mouse';
    pointerX = event.clientX;
    pointerY = event.clientY;
  });
  canvas.addEventListener('pointerleave', () => { pointerOverCanvas = false; });
  canvas.addEventListener('click', event => {
    const painting = pick(event.clientX, event.clientY);
    if (painting && painting !== focus) focusOn(painting);
  });
  canvas.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || focus || u < U_IN && doorProgress < 0.52) return;
    const rect = canvas.getBoundingClientRect();
    const center = pick(rect.left + rect.width / 2, rect.top + rect.height / 2);
    if (center) focusOn(center);
    else if (u >= U_IN) {
      const next = paintings.find(painting => focusWorldZ(painting) <= camera.position.z);
      focusOn(next);
    }
  });

  function tick(): void {
    animationFrame = requestAnimationFrame(tick);
    const elapsed = clock.getDelta();
    const dt = Math.min(elapsed, 0.1);
    advanceRoute(dt);
    const entering = THREE.MathUtils.clamp((u - 1) / U_ENTER, 0, 1);
    if (archiveProgress >= CURTAIN_OPAQUE_AT) {
      placeCamera(dt, entering);
      return;
    }
    const exterior = entering === 0;
    doorProgress = ease(Math.min(1, entering / 0.57));
    world.doors.setProgress(doorProgress);
    world.corridor.group.visible = !exterior;
    setInterior(!exterior);
    elEnter.hidden = !exterior || !!autoEntry;
    elHint.hidden = exterior || !!focus || archiveProgress > 0;

    placeCamera(dt, entering);
    camera.updateMatrixWorld();
    for (const root of wideForest) root.visible = exterior;
    riverfront?.update(Math.min(elapsed, 0.25), exterior, camera.position);
    if (!exterior) updateGalleryLights(camera.position.z);
    water.update(Math.min(elapsed, 0.25));

    paintHover(pointerOverCanvas && !focus ? pick(pointerX, pointerY) : null);
    if (world.corridor.group.visible) {
      for (const painting of paintings) {
        const mat = painting.mesh.material as THREE.MeshStandardMaterial;
        mat.emissiveIntensity = THREE.MathUtils.damp(mat.emissiveIntensity, painting.target * 0.22, 8, dt);
      }
    }
    renderer.render(scene, camera);
  }

  boot().then(tick).catch((err) => {
    if (signal.aborted) return;
    console.error('[city] boot failed', err);
    elLoading.textContent = '场景加载失败，请刷新重试';
  });

  return () => {
    // 必须在路由恢复下一页滚动位置前，解除画作特写对窗口滚动的锁定。
    controller.abort();
    cancelAnimationFrame(animationFrame);
    stopClock();
    canvasObserver.disconnect();
    trackObserver.disconnect();
    Reflect.deleteProperty(window, '__city');
    Reflect.deleteProperty(window, '__ready');
    water.dispose();
    scene.environment?.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
  };
}
