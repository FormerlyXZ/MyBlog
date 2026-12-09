/**
 * 目录树轨迹（圆点 / 虚线 / 实线 / 箭头）
 * ============================================================
 * 目标效果（对齐参考稿）：
 *   · 一棵树：文章标题 → 一级标题（一、二、…）→ 二级标题（1、2、…）
 *   · 没读到的部分：虚线 + 空心圆；读过的部分：主色实线 + 实心圆
 *   · 一个箭头沿着这条轨迹走，走到哪一节就自动展开哪一节
 *     往上滑就自动缩回去 —— 默认始终只有「当前这一支」是展开的
 *
 * 头部两个开关（状态存 localStorage，两棵树共享）：
 *   · 自动收起：开 = 手风琴（过了就折叠）；关 = 展开过的保持展开
 *   · 展开全部 / 收起全部
 *
 * **三份目录共用这一个脚本**（同一页可以同时有三棵树，状态天然同步）：
 *   · sidebar  左侧栏粘性卡（桌面）
 *   · inline   正文顶部折叠卡（竖屏）
 *   · float    竖屏悬浮窗：inline 卡整体滑出视口之后，把同一棵树钉在屏幕顶部，
 *              纸飞机钉在窗口正中，可以滚轮 / 手指上下翻，也能收起成一颗小胶囊
 *
 * 几个关键实现决定：
 *
 * ① 轨迹只有一根 SVG 曲线
 *    整棵树画一根 path：父圆点竖直下来，到子圆点处用一段圆角拐弯。
 *    下面垫一条虚线（ghost）表示「还没走到」，上面盖一条同形状的实线（fill），
 *    用 stroke-dashoffset 让它一点点「长」出来 —— 只改一个数字，不重排。
 *
 * ② 箭头用「整条路径的百分比」定位
 *    滚动位置 → 落在哪两个节点之间 → 换算成路径长度百分比 p；
 *    同一条路径上用弹簧平滑进度；分支切换后直接对齐到新路径上的阅读位置。
 *
 * ③ 目录按章节切换布局
 *    分支只在当前章节或目录开关变化时重排一次；滚动帧复用轨迹和窗口尺寸。
 *    纸飞机继续沿着路径缓动，折叠的分支从布局和键盘导航里一起移除。
 */
import { onPageLoad, onBeforeSwap } from './pageload';
import { TocBranchMotion, type TocMotionFrame, type TocMotionRow } from './toc-motion';

/** 判定线：视口顶部往下多少像素算「读到这里」 */
const OFFSET = 140;
/** 正文滚动超过这个速度时，目录直接跟到当前章节（px/ms）。 */
const BRANCH_MOTION_SCROLL_LIMIT = 2.4;
/** 箭头「几何中心」在 svg 里的坐标：箭头永远以这里为轴心旋转 */
const ARROW_CX = 9;
const ARROW_CY = 10.5;
/** 45° 折角的小圆角半径 */
const CORNER = 3.2;
const desktop = window.matchMedia('(min-width: 1024px)');

/* -------------------------------------------------------------------
 * 弹簧参数（晚到一点点 + 速度曲线下降，**不过冲**）
 * -------------------------------------------------------------------
 * 半隐式欧拉积分，按小步长反复迭代，所以跟屏幕刷新率无关。
 *   stiffness 越大 → 追得越快（ω = √k，ω 越小「晚到」越明显）
 *   damping   取 2ζ√k：ζ略大于 1 = 临界阻尼，
 *             表现为「速度一路平滑下降、刚好停在目标上」，绝不回弹。
 */
/** 位置弹簧：文章到点了，箭头再滑一小段减速抵达（ω≈11，ζ≈1.03） */
const POS_SPRING = { stiffness: 125, damping: 23 };
/** 朝向弹簧：掉头同样是减速收住，一点不摆回来（ω≈13，ζ≈1.11） */
const ROT_SPRING = { stiffness: 170, damping: 29 };
/** 弹簧收敛阈值 */
const SPRING_EPS = 0.0006;
/** 单帧最大积分步长（秒） */
const STEP = 1 / 240;

interface Spring {
  value: number;
  velocity: number;
}
/* -------------------------------------------------------------------
 * 目录窗口（长目录的「跟随」策略）
 * -------------------------------------------------------------------
 * 问题：目录很长的时候（最典型的就是「展开全部」之后），整棵树比一屏还高，
 *       纸飞机跟着阅读位置往下走，走到某处就掉出网页底部 —— 眼睛跟丢了。
 *
 * 做法：把树关进一个「窗口」——
 *   · 头部（标题 + 两个开关）和底部阅读进度留在窗口**外面**，永远固定不动
 *   · 窗口高度 = min(树高, 卡片到窗口底部还剩多少地方)
 *   · 纸飞机越过 pinY 之后，树整体往上滑同样的距离（目录往上走）
 *     → 纸飞机贴住 pinY 不动，后面的小节一行行从下面顶上来
 *   · 反过来往上滑时位移回收，滑到 0 就恢复成「整棵树摊开」的原样
 *
 * 树没超过一屏时窗口高度 = 树高、位移 = 0，也就是完全不触发，行为和以前一样。
 */
/** 向下翻文章时纸飞机在上 1/4；向上翻时在下 1/4 */
const PIN_RATIO_DOWN = 0.25;
const PIN_RATIO_UP = 0.75;
/** 窗口底部给页面留的空隙 */
const PIN_GAP = 16;
/** 窗口最矮多高（窗口太矮时目录就没法看了，宁可让卡片略微超出屏幕） */
const PIN_MIN = 240;

/* -------------------------------------------------------------------
 * 竖屏悬浮目录（顶部那张折叠卡滑出视口之后接管）
 * -------------------------------------------------------------------
 * 窗口高度 = min(树高, 视口 36%)，夹在 [FLOAT_WINDOW_MIN, FLOAT_WINDOW_MAX]：
 *   · 树短 → 窗口贴着树高，卡片不大、底下不留白；
 *   · 树长 → 固定成一条窗口，正文还能剩 2/3 屏往下读。
 *
 * 窗口里纸飞机钉在**正中**（FLOAT_PIN_RATIO），文章往下滚 = 目录内容往上滑，
 * 和横屏侧栏「长目录」的观感一致，但居中更容易一眼扫到「现在读到哪」。
 *
 * 滚轮 / 手指压在这个窗口上时**只滑目录、页面一格都不动**（滑到顶/底也只是停住）——
 * 并且和正文那套（scripts/smooth-wheel.ts）一样做指数平滑：滚轮一格是一百多像素的
 * 跳变，直接贴上去就是「一格一顿」，换成每帧朝目标追一段才有惯性。
 * 松手后停在原地，等文章翻到**下一节**（或点了某一行）再平滑回到跟随状态。
 */
const FLOAT_PIN_RATIO = 0.5;
const FLOAT_WINDOW_RATIO = 0.36;
const FLOAT_WINDOW_MIN = 176;
const FLOAT_WINDOW_MAX = 352;
/**
 * 滚轮翻目录的时间常数（毫秒）。和 smooth-wheel.ts 的 TAU 取同一个量级，
 * 于是「滚正文」和「滚目录」是同一只手感：指数逼近 1 - e^(-dt/τ)，与帧率无关。
 */
const FLOAT_WHEEL_TAU = 105;
/** 手动翻目录后回中的时间常数（毫秒）：比滚轮慢一档，看得出来是在「自己回去」 */
const FLOAT_RETURN_TAU = 240;
/** 顶部内联卡的下边缘要滑到视口上方这么多像素才露面（和收起线留一点滞回） */
const FLOAT_SHOW_GAP = 10;
/** 导航胶囊露出来时，悬浮窗往下让的空隙（px） */
const NAV_CLEARANCE = 8;
/** 导航胶囊的 top 偏移（layout.css 里 .nav-shell 的 top: 0.75rem） */
const NAV_TOP = 12;
/** 悬浮窗展开/收起记在哪个 key 上 */
const FLOAT_KEY = 'melodyxz-toc-float';

/* -------------------------------------------------------------------
 * 全局偏好：目录的展开策略
 * -------------------------------------------------------------------
 *   auto    手风琴（默认）：只展开「正在读的那一节」，过了就折叠
 *   manual  手动：读到就展开，但**不会自动折叠**（往上滑也保持展开）
 *           行尾小箭头 / 「展开全部」「收起全部」都能直接干预
 */
type TocMode = 'auto' | 'manual';

const MODE_KEY = 'melodyxz-toc-mode';

let mode: TocMode = 'auto';
try {
  if (localStorage.getItem(MODE_KEY) === 'manual') mode = 'manual';
} catch {
  /* 隐私模式：用默认值 */
}

/** manual 模式下展开着的分支（slug 集合） */
const manualOpen = new Set<string>();
let branchRevision = 0;

/** 点了「收起全部」之后，停在当前这一节期间不再自动展开 */
let pauseOpenForSlug: string | null = null;

/* -------------------------------------------------------------------
 * 悬浮窗的「展开 / 收起」偏好（跨文章记住）
 * ------------------------------------------------------------------- */
function readFloatOpen(): boolean {
  try {
    return localStorage.getItem(FLOAT_KEY) !== '0';
  } catch {
    return true;
  }
}

function persistFloatOpen(open: boolean): void {
  try {
    localStorage.setItem(FLOAT_KEY, open ? '1' : '0');
  } catch {
    /* 隐私模式：只影响下次 */
  }
}

/** 滚轮一格换算成多少像素（同 smooth-wheel.ts 的换算） */
function wheelPx(event: WheelEvent, page: number): number {
  if (event.deltaMode === 1) return event.deltaY * 33;
  if (event.deltaMode === 2) return event.deltaY * page;
  return event.deltaY;
}

interface NodeGeo {
  index: number;
  /** <li>；根节点没有 li，直接用 <a> */
  item: HTMLElement;
  link: HTMLElement;
  dot: HTMLElement;
  /** 行尾小箭头（有子项才有） */
  caret: HTMLElement | null;
  slug: string;
  isRoot: boolean;
  /** 自己下面有没有折叠盒子（= 有没有子标题） */
  hasBranch: boolean;
  /** 对应标题在文档里的绝对 Y */
  anchor: number;
  /** 父节点下标（-1 表示顶层） */
  parent: number;
  /** 相对轨迹左上角的圆点坐标 */
  x: number;
  y: number;
  /** 沿路径累计长度 */
  cum: number;
  /** cum / total，0~1 */
  norm: number;
  /** 当前是否被折叠盒子裁掉 */
  drawn: boolean;
}

interface RailSegment {
  x: number;
  y: number;
  dx: number;
  dy: number;
  start: number;
  end: number;
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function setClass(element: HTMLElement, name: string, enabled: boolean): void {
  if (element.classList.contains(name) !== enabled) element.classList.toggle(name, enabled);
}

function lastAnchorAtOrBefore(nodes: NodeGeo[], y: number): number {
  let low = 0;
  let high = nodes.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (nodes[middle]!.anchor <= y) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

class TocTree {
  private tree: HTMLElement;
  private rail: SVGSVGElement;
  private ghost: SVGPathElement;
  private fill: SVGPathElement;
  private playhead: HTMLElement;
  private arrow: SVGElement;
  private paperPath: SVGPathElement | null = null;
  private viewport: HTMLElement | null;
  private foldable: HTMLElement | null;
  private card: HTMLElement | null;
  /** 移动端折叠卡：自己有限高 + 内滚动，不参与「目录窗口」 */
  private inline: boolean;
  /** 目录窗口的可用高度（缓存；0 = 还没算） */
  private pinRoomH = 0;
  private pinInnerH = -1;
  /** 导航收起状态；变化时可用高度要重算，否则窗口不会跟着让位 */
  private pinNavHidden = false;
  /** 目录窗口的几何缓存：滚动帧里不再量 footer / tree */
  private pinFootH = 0;
  private pinTreeH = 0;
  private pinGeomDirty = true;
  private pinFootEl: HTMLElement | null = null;
  /** 手动拖动目录叠上去的位移（相对自动跟随；只在长目录的窗口里生效） */
  private pinOffset = 0;
  /** 鼠标正按着目录拖动；此时不要把手动位移让位给自动跟随 */
  private panning = false;
  /** 当前钉住比例：下滑 0.25 / 上滑 0.75，方向切换时缓动过去 */
  private pinRatio = PIN_RATIO_DOWN;
  private pinAnimRaf = 0;
  private pinAnimFrom = PIN_RATIO_DOWN;
  private pinAnimTo = PIN_RATIO_DOWN;
  private pinAnimStart = 0;
  /** 拖动偏移回正时的缓动 */
  private pinOffsetRaf = 0;
  private pinOffsetFrom = 0;
  private pinOffsetStart = 0;
  /** 当前窗口最多能滑多少；拖动时用来夹住 pinOffset */
  private pinMaxShift = 0;
  /** 上一帧纸飞机在树坐标系里的高度，拖动时用它重算窗口 */
  private lastArrowY = 0;
  /** 拖动刚结束时短暂吞掉 click，别让长按拖动变成跳转 */
  private suppressClickUntil = 0;
  private foldBtn: HTMLButtonElement | null;
  private autoBtn: HTMLButtonElement | null;
  private expandBtn: HTMLButtonElement | null;

  private nodes: NodeGeo[] = [];
  private motionRows: TocMotionRow[] = [];
  private branchMotion: TocBranchMotion | null = null;
  private beforeBranchChange: TocMotionFrame | null = null;
  private anchors: NodeGeo[] = [];
  private drawnAnchors: NodeGeo[] = [];
  private segments: RailSegment[] = [];
  /** 轨迹与飞机使用同一份线段和累计长度 */
  private svgLength = 0;

  /* ---- 竖屏悬浮窗（variant="float" 才有） ---- */
  /** 这棵树是不是悬浮窗里的那一份 */
  private float = false;
  /** 悬浮窗的整条带子（.toc-float） */
  private floatWrap: HTMLElement | null = null;
  /** 悬浮窗里的面板本身（.toc-float__panel） */
  private floatPanel: HTMLElement | null = null;
  /** 顶部那张内联卡：它的下边缘滑出视口 = 该放悬浮窗了 */
  private inlineCard: HTMLElement | null = null;
  /** 悬浮窗现在露着没有 */
  private floatShown = false;
  /** 悬浮窗是展开的还是一颗小胶囊 */
  private floatOpen = true;
  /** 自动跟随算出来的位移（树坐标系里，纸飞机居中 → 需要往上滑多少） */
  private floatAutoShift = 0;
  /** 窗口最多能滑多少（树高 - 窗口高） */
  private floatMaxShift = 0;
  /** 手动翻目录叠上去的额外位移（相对自动跟随；回中时衰减到 0） */
  private floatOffset = 0;
  /** 手动位移的**目标**：滚轮/手指每来一格加到这里，floatOffset 每帧朝它追 */
  private floatOffsetTarget = 0;
  /** 是否正在把手动位移收回到自动跟随（用更慢的那条时间常数） */
  private floatReturning = false;
  /** 上一次事件里手指的 Y（触屏滑目录用） */
  private touchY = 0;
  private touchActive = false;
  /** 写进根元素的那条 scroll-padding-top（0 = 没写） */
  private floatPadH = 0;
  /** 导航胶囊占位的高度（= 写进 --toc-float-y 的那个值） */
  private floatNavY = 0;
  /** 上一次广播出去的「悬浮目录展开着」状态（只在变化时通知导航，避免刷屏） */
  private floatHoldFlag = false;
  /* ---- 收起态那颗胶囊的阅读进度 ---- */
  /** 胶囊的进度填充条 */
  private pillFill: HTMLElement | null = null;
  /** 胶囊里的百分比数字 */
  private pillPct: HTMLElement | null = null;
  /** 正文的进度区间（绝对 Y）：只在 resize / 正文变高时重量 */
  private proseStart = 0;
  private proseEnd = 1;
  private proseMeasured = false;
  private lastPct = -1;
  /** 导航胶囊的显隐观察者（露出来时要给悬浮窗让位） */
  private navObserver: MutationObserver | null = null;

  /** 沿轨迹的位置（0~1），弹簧驱动 → 自带惯性 */
  private position: Spring = { value: 0, velocity: 0 };
  private targetP = 0;
  /** 箭头朝向（deg，连续累加），弹簧驱动 → 掉头有惯性 */
  private rotation: Spring = { value: 0, velocity: 0 };
  private started = false;
  private lastTick = 0;
  private lastActiveIndex = -2;
  private stateRevision = -1;

  private raf = 0;
  private geoDirty = true;
  private anchorsDirty = true;
  private ready = false;

  private observer: ResizeObserver | null = null;

  /** 真正在滚的容器（找不到就是 null；几何变化时重新找） */
  private scroller: HTMLElement | null = null;

  constructor(tree: HTMLElement) {
    this.tree = tree;
    this.rail = tree.querySelector<SVGSVGElement>('[data-toc-rail]')!;
    this.ghost = tree.querySelector<SVGPathElement>('[data-toc-rail-ghost]')!;
    this.fill = tree.querySelector<SVGPathElement>('[data-toc-rail-fill]')!;
    this.playhead = tree.querySelector<HTMLElement>('[data-toc-playhead]')!;
    this.arrow = tree.querySelector<SVGElement>('.toc-playhead__arrow')!;
    this.paperPath = tree.querySelector<SVGPathElement>('[data-toc-paper-path]');
    this.viewport = tree.closest('[data-toc-viewport]');
    this.foldable = tree.closest('[data-toc-foldable]');

    const card = tree.closest<HTMLElement>('[data-toc]');
    this.card = card;
    this.float = card?.dataset.tocVariant === 'float';
    this.inline = !this.float && Boolean(tree.closest('.toc-card--inline'));
    this.foldBtn = card?.querySelector<HTMLButtonElement>('[data-toc-fold]') ?? null;
    this.autoBtn = card?.querySelector<HTMLButtonElement>('[data-toc-auto]') ?? null;
    this.expandBtn = card?.querySelector<HTMLButtonElement>('[data-toc-expand]') ?? null;

    if (this.float && card) {
      this.floatWrap = card;
      this.floatPanel = card.querySelector<HTMLElement>('.toc-float__panel');
      this.pillFill = card.querySelector<HTMLElement>('[data-toc-float-fill]');
      this.pillPct = card.querySelector<HTMLElement>('[data-toc-float-pct-value]');
      // 同一篇文章里最多只有一张内联卡（TOC.astro 才会带这个标记）
      this.inlineCard = document.querySelector<HTMLElement>('[data-toc-inline-card]');
      this.floatOpen = readFloatOpen();
      card.dataset.tocOpen = this.floatOpen ? '1' : '0';
    }

    this.collect();
    if (this.viewport) this.branchMotion = new TocBranchMotion(this.tree, this.viewport, this.rail);
    this.bind();
  }

  // ---------------------------------------------------------------
  // 收集节点 & 绑事件
  // ---------------------------------------------------------------

  private collect(): void {
    const nodes: NodeGeo[] = [];
    const indexOf = new Map<HTMLElement, number>();

    /**
     * 按**文档顺序**收所有圆点（不是按 a[data-toc-link] 收）：
     * 系列文章的侧栏里，章节列表是普通链接（不带圆点、不进轨迹），
     * 只有「当前这一章」那一行才带圆点、作为整棵树的根 ——
     * 这样轨迹的起点就正好落在正在读的那一章上。
     */
    for (const dot of this.tree.querySelectorAll<HTMLElement>('[data-toc-dot]')) {
      const link = dot.closest<HTMLElement>('a');
      if (!link) continue;

      const isRoot = link.hasAttribute('data-toc-root');
      const item = isRoot ? link : (link.closest('[data-toc-item]') as HTMLElement | null) ?? link;
      const parentItem = (link.closest('.toc-branch')?.parentElement as HTMLElement | null) ?? null;
      const parent = parentItem ? (indexOf.get(parentItem) ?? -1) : -1;
      const hasBranch = Boolean(item.querySelector(':scope > [data-toc-branch]'));

      indexOf.set(item, nodes.length);
      nodes.push({
        index: nodes.length,
        item,
        link,
        dot,
        caret: hasBranch ? item.querySelector<HTMLElement>(':scope > [data-toc-caret]') : null,
        slug: link.dataset.tocLink ?? '',
        isRoot,
        hasBranch,
        anchor: Number.POSITIVE_INFINITY,
        parent,
        x: 0,
        y: 0,
        cum: 0,
        norm: 0,
        drawn: true,
      });
    }

    this.nodes = nodes;
    const seriesRows = Array.from(this.tree.querySelectorAll<HTMLElement>('.toc-series-link'), (link) => ({
      item: link.parentElement ?? link,
      link,
      caret: null,
      y: Number.NaN,
      drawn: true,
    }));
    this.motionRows = [...nodes, ...seriesRows];
  }

  private bind(): void {
    // 点目录：平滑滚动 + URL 同步（不新增历史记录）
    for (const node of this.nodes) {
      node.link.addEventListener('click', (event) => {
        event.preventDefault();

        if (node.isRoot) {
          window.scrollTo({ top: 0, behavior: 'smooth' });
          try {
            history.replaceState(null, '', location.pathname + location.search);
          } catch {
            /* 忽略 */
          }
          return;
        }

        const target = document.getElementById(node.slug);
        if (!target) return;
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        try {
          history.replaceState(null, '', `#${node.slug}`);
        } catch {
          /* 忽略 */
        }
      });

      // 行尾小箭头：手动展开 / 收起这一支
      node.caret?.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        toggleBranch(node.slug, this);
      });
    }

    this.autoBtn?.addEventListener('click', () => {
      setMode(mode === 'auto' ? 'manual' : 'auto', this);
    });

    this.expandBtn?.addEventListener('click', () => {
      setAllOpen(!this.isAllOpen(), this);
    });

    if (this.inline && this.foldable) {
      this.foldable.inert = this.foldable.classList.contains('is-collapsed');
    }
    this.foldBtn?.addEventListener('click', () => {
      if (!this.foldable) return;
      const collapsed = this.foldable.classList.toggle('is-collapsed');
      this.foldBtn?.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      this.foldBtn?.setAttribute('aria-label', collapsed ? '展开目录' : '收起目录');
      this.foldable.inert = collapsed;
      invalidateAllAnchors();
      this.requestUpdate();
    });
    if (this.inline) {
      this.foldable?.addEventListener('transitionend', (event) => {
        if (event.target === this.foldable && event.propertyName === 'grid-template-rows') {
          invalidateAllAnchors();
        }
      });
    }

    /* ---------- 悬浮窗自己的那几个开关 ---------- */
    if (this.float) {
      const wrap = this.floatWrap;
      const panel = this.floatPanel;

      wrap?.querySelector('[data-toc-float-fold]')?.addEventListener('click', () => {
        this.setFloatOpen(false);
      });
      wrap?.querySelector('[data-toc-float-pill]')?.addEventListener('click', () => {
        this.setFloatOpen(true);
      });

      if (panel) {
        // 滚轮压在窗口上：只滑目录，页面一格都不动（见 onFloatWheel）
        panel.addEventListener('wheel', this.onFloatWheel, { passive: false });
        // 触屏同理：手指在窗口上上下拖 = 滑目录
        panel.addEventListener('touchstart', this.onFloatTouchStart, { passive: true });
        panel.addEventListener('touchmove', this.onFloatTouchMove, { passive: false });
        panel.addEventListener('touchend', this.onFloatTouchEnd, { passive: true });
        panel.addEventListener('touchcancel', this.onFloatTouchEnd, { passive: true });
      }

      // 导航胶囊露出来 / 收起来：悬浮窗跟着上下让位（两边一起动才不打架）
      if (typeof MutationObserver !== 'undefined') {
        const shell = document.querySelector<HTMLElement>('[data-nav-shell]');
        if (shell) {
          this.navObserver = new MutationObserver(() => this.syncNavOffset());
          this.navObserver.observe(shell, { attributes: true, attributeFilter: ['class'] });
        }
      }
      // 竖屏 ↔ 横屏 / 窗口缩放：导航高度会变（手机上那颗比桌面矮一截）
      window.addEventListener('resize', this.onFloatResize, { passive: true });
      this.syncNavOffset();
    }

    if (typeof ResizeObserver !== 'undefined') {
      let width = -1;
      let height = -1;
      this.observer = new ResizeObserver(([entry]) => {
        if (!entry) return;
        const { width: nextWidth, height: nextHeight } = entry.contentRect;
        if (width === nextWidth && height === nextHeight) return;
        // 分支切换在 update 中已经重建。这里补上独立的尺寸变化（字体、断点等）。
        const borderHeight = entry.borderBoxSize[0]?.blockSize ?? nextHeight;
        if (width !== nextWidth || Math.abs(borderHeight - this.pinTreeH) > 0.5) {
          this.geoDirty = true;
          this.pinGeomDirty = true;
          this.pinRoomH = 0;
          this.scroller = null;
          onScroll();
        }
        width = nextWidth;
        height = nextHeight;
      });
      this.observer.observe(this.tree);
    }

    if (!this.inline && !this.float && this.viewport) {
      this.bindPan(this.viewport);
    }
  }

  /**
   * 长按左键拖动目录窗口（只给鼠标；触屏已经有原生滚动/悬浮窗手势）。
   * 按下 280ms 内移动超过 6px 视为普通点击，不进入拖动。
   */
  private bindPan(viewport: HTMLElement): void {
    // 触屏有原生滚动/悬浮窗手势，这里只接管鼠标
    if (window.matchMedia('(pointer: coarse)').matches) return;

    let pressTimer = 0;
    let pressed = false;
    let pending = false;
    let active = false;
    let startY = 0;
    let startOffset = 0;

    // 目录里的链接默认是原生可拖拽的；长按拖动还没进入拖动状态时，
    // 浏览器会先把 <a> 拽出来，导致目录本身完全不动。
    for (const link of viewport.querySelectorAll<HTMLAnchorElement>('a')) {
      link.draggable = false;
    }

    const clearTimer = (): void => {
      if (pressTimer) window.clearTimeout(pressTimer);
      pressTimer = 0;
      viewport.classList.remove('is-pressing');
    };

    const startDragging = (): void => {
      if (active) return;
      pending = false;
      active = true;
      this.cancelPinOffsetAnim();
      this.panning = true;
      clearTimer();
      viewport.classList.add('is-dragging');
      this.suppressClickUntil = performance.now() + 700;
    };

    const finish = (): void => {
      pressed = false;
      window.removeEventListener('mousemove', onMove);
      clearTimer();
      if (!active) {
        pending = false;
        return;
      }
      active = false;
      pending = false;
      this.panning = false;
      viewport.classList.remove('is-dragging');
      this.suppressClickUntil = performance.now() + 320;
      this.updatePin(this.lastArrowY);
    };

    const onMove = (event: MouseEvent): void => {
      if (!pressed || (!pending && !active)) return;
      const dy = event.clientY - startY;

      if (pending) {
        if (Math.abs(dy) <= 6) return;
        // 真实鼠标很难“纹丝不动”地按满 280ms：
        // 只要按下后移动超过 6px，就立即进入拖动。
        startDragging();
      }

      if (!active) return;
      event.preventDefault();
      this.pinOffset = clamp(startOffset - dy, -this.pinMaxShift, this.pinMaxShift);
      this.suppressClickUntil = performance.now() + 260;
      this.updatePin(this.lastArrowY);
    };

    const onUp = (): void => {
      finish();
    };

    // 用 mouse 事件而不是 pointer 事件：window 上的 mousemove 不受
    // 指针捕获/指针离开目录窗口影响，Chrome / Edge 的真实鼠标更稳。
    viewport.addEventListener(
      'mousedown',
      (event) => {
        if (event.button !== 0) return;
        // 始终拦住原生选择 / 链接拖拽；短目录虽然不能平移，也不该被拽出链接
        event.preventDefault();
        if (this.pinMaxShift <= 1) return;

        pressed = true;
        pending = true;
        startY = event.clientY;
        startOffset = this.pinOffset;
        viewport.classList.add('is-pressing');
        pressTimer = window.setTimeout(() => {
          if (pending) startDragging();
        }, 280);
        window.addEventListener('mousemove', onMove, { passive: false });
        window.addEventListener('mouseup', onUp, { once: true });
      },
      { capture: true },
    );

    viewport.addEventListener(
      'click',
      (event) => {
        if (performance.now() < this.suppressClickUntil) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if ((event.target as Element | null)?.closest('a')) {
          this.cancelPinOffsetAnim();
          this.pinOffset = 0;
          this.updatePin(this.lastArrowY);
        }
      },
      true,
    );

    viewport.addEventListener('dragstart', (event) => {
      // 只要指针落在这个目录窗口里，就不允许原生 HTML5 拖拽抢走手势；
      // 真正的长按拖动由上面的 pointer 逻辑接管。
      event.preventDefault();
      event.stopPropagation();
    });
  }

  destroy(): void {
    this.branchMotion?.clear();
    this.observer?.disconnect();
    this.observer = null;
    this.navObserver?.disconnect();
    this.navObserver = null;
    window.removeEventListener('resize', this.onFloatResize);
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    if (this.pinAnimRaf) cancelAnimationFrame(this.pinAnimRaf);
    this.pinAnimRaf = 0;
    this.cancelPinOffsetAnim();
    if (this.float && this.floatPadH) {
      document.documentElement.classList.remove('toc-float-open');
      document.documentElement.style.removeProperty('--toc-float-pad');
      this.floatPadH = 0;
    }
  }

  // ---------------------------------------------------------------
  // 几何：圆点坐标 + 轨迹路径
  // ---------------------------------------------------------------

  private measure(): void {
    this.geoDirty = false;

    const base = this.rail.getBoundingClientRect();
    if (base.width < 2 || base.height < 2) {
      this.ready = false;
      this.playhead.classList.add('is-hidden');
      return;
    }
    this.ready = true;
    this.pinTreeH = this.tree.offsetHeight;

    for (const node of this.nodes) {
      node.drawn = node.parent < 0 || (
        this.nodes[node.parent]!.drawn && this.nodes[node.parent]!.item.classList.contains('is-open')
      );
      if (!node.drawn) continue;
      const rect = node.dot.getBoundingClientRect();
      node.x = rect.left + rect.width / 2 - base.left;
      node.y = rect.top + rect.height / 2 - base.top;
    }

    const parts: string[] = [];
    const segments: RailSegment[] = [];
    let length = 0;
    let x = 0;
    let y = 0;
    const lineTo = (nextX: number, nextY: number) => {
      const dx = nextX - x;
      const dy = nextY - y;
      const end = length + Math.hypot(dx, dy);
      if (end === length) return;
      segments.push({ x, y, dx, dy, start: length, end });
      parts.push(`L ${nextX.toFixed(2)} ${nextY.toFixed(2)}`);
      length = end;
      x = nextX;
      y = nextY;
    };
    let prev: NodeGeo | null = null;
    for (const node of this.nodes) {
      if (!node.drawn) continue;

      if (!prev) {
        x = node.x;
        y = node.y;
        parts.push(`M ${x.toFixed(2)} ${y.toFixed(2)}`);
        node.cum = 0;
        prev = node;
        continue;
      }

      const dy = node.y - prev.y;
      const dx = node.x - prev.x;
      const adx = Math.abs(dx);

      if (adx >= 0.6 && dy > adx + CORNER + 2) {
        /**
         * 分级：竖向下来 → 小圆角 → 正负 45° 斜线直接扎进子圆点。
         * （不画大圆弧：45° 折线的「树杈」感更利落，也和箭头跟着线走向 45° 呼应）
         *   斜线横向走 adx，纵向也走 adx，所以合流点 = (prev.x, node.y - adx)
         */
        const dirX = dx > 0 ? 1 : -1;
        const cy = node.y - adx; // 45° 段的起点（在竖向轨道上）

        const cornerTop = cy - CORNER;
        lineTo(prev.x, cornerTop);
        // 圆角只有几像素。把它细分成线段，绘制与采样共用缓存。
        const bx = prev.x + 0.7071 * CORNER * dirX;
        const by = cy + 0.7071 * CORNER;
        for (let step = 1; step <= 4; step += 1) {
          const t = step / 4;
          const u = 1 - t;
          lineTo(prev.x + (bx - prev.x) * t * t, u * u * cornerTop + 2 * u * t * cy + t * t * by);
        }
      }
      lineTo(node.x, node.y);
      node.cum = length;
      prev = node;
    }

    for (const node of this.nodes) {
      if (!node.drawn) continue;
      node.norm = length > 0 ? node.cum / length : 0;
    }

    this.paintPaper(base);
    setClass(this.playhead, 'is-hidden', length === 0);
    const d = parts.join(' ');
    this.ghost.setAttribute('d', d);
    this.fill.setAttribute('d', d);
    this.segments = segments;
    this.svgLength = length;

    // 实线段：先铺满整条路径，再用 dashoffset 把它「缩」成 p 的比例
    this.fill.style.strokeDasharray = `${this.svgLength} ${this.svgLength}`;

    this.pinGeomDirty = true;
  }

  /**
   * 把整棵树的所有文字行并成一个封闭轮廓，垫在轨道/箭头/文字下面。
   * 行与行之间的空白也算纸面，只按「最长的那一行」向外探出；
   * 边缘再加一点确定性抖动，形成撕纸海岸线。
   */
  private paintPaper(base: DOMRect): void {
    const path = this.paperPath;
    if (!path) return;

    const texts = Array.from(
      this.tree.querySelectorAll<HTMLElement>('.toc-text, .toc-series-text'),
    );
    if (!texts.length) {
      path.setAttribute('d', '');
      return;
    }

    type Band = { top: number; bottom: number; left: number; right: number };
    const bands: Band[] = [];
    let top = Number.POSITIVE_INFINITY;
    let bottom = Number.NEGATIVE_INFINITY;

    for (const text of texts) {
      if (text.closest('.toc-node:not(.is-open) > .toc-branch')) continue;
      const rect = text.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) continue;
      const textTop = rect.top - base.top;
      const textBottom = rect.bottom - base.top;
      const textLeft = rect.left - base.left;
      const textRight = rect.right - base.left;
      // 左边界贴着分叉点/圆点，虚线内收 45° 时撕口也跟着凹进去
      const node = text.closest<HTMLElement>('.toc-node');
      const dot = node?.querySelector<HTMLElement>('.toc-dot');
      const dotRect = dot?.getBoundingClientRect();
      // 第 0 级（文章名）不在 .toc-node 里，必须单独认它的圆点，
      // 否则纸面左边界会从标题文字算起，树线起点就露在纸外。
      const rootDot = text
        .closest<HTMLElement>('.toc-link--root')
        ?.querySelector<HTMLElement>('.toc-dot');
      const rootDotRect = rootDot?.getBoundingClientRect();
      const chapter = text.closest<HTMLElement>('.toc-series-row');
      const chapterNum = chapter?.querySelector<HTMLElement>('.toc-series-num');
      const numRect = chapterNum?.getBoundingClientRect();
      const seriesDot = chapter?.querySelector<HTMLElement>('.toc-dot');
      const seriesDotRect = seriesDot?.getBoundingClientRect();
      const markerRect = dotRect ?? rootDotRect ?? seriesDotRect ?? numRect;
      const rowLeft = markerRect
        ? markerRect.left - base.left - 12
        : textLeft - 10;
      top = Math.min(top, textTop - 10);
      bottom = Math.max(bottom, textBottom + 10);
      bands.push({
        top: textTop - 10,
        bottom: textBottom + 10,
        left: rowLeft,
        right: textRight + 10,
      });
    }

    if (!Number.isFinite(top) || !Number.isFinite(bottom)) {
      path.setAttribute('d', '');
      return;
    }

    // 扫一遍所有高度断点，每个区间取「覆盖它的文字行里最右的那条」，
    // 行间空白自然沿用相邻行的宽度，不会被挖出一个洞。
    const ys = Array.from(new Set(bands.flatMap((b) => [b.top, b.bottom]))).sort(
      (a, b) => a - b,
    );
    const spans: Band[] = [];
    bands.sort((a, b) => a.top - b.top);
    let bandIndex = 0;
    let active: Band[] = [];
    for (let i = 0; i < ys.length - 1; i += 1) {
      const y0 = ys[i]!;
      const y1 = ys[i + 1]!;
      if (y1 - y0 < 0.1) continue;
      const mid = (y0 + y1) / 2;
      active = active.filter((band) => band.bottom >= mid);
      while (bandIndex < bands.length && bands[bandIndex]!.top <= mid) {
        const band = bands[bandIndex++]!;
        if (band.bottom >= mid) active.push(band);
      }
      if (!active.length) continue;
      const left = Math.min(...active.map((b) => b.left));
      const right = Math.max(...active.map((b) => b.right));
      const last = spans[spans.length - 1];
      if (
        last &&
        Math.abs(last.left - left) < 0.2 &&
        Math.abs(last.right - right) < 0.2 &&
        Math.abs(last.bottom - y0) < 1
      ) {
        last.bottom = y1;
      } else {
        spans.push({ top: y0, bottom: y1, left, right });
      }
    }

    if (!spans.length) {
      path.setAttribute('d', '');
      return;
    }

    // 确定性抖动：每次重绘同一棵树，撕口形状不变，不会“呼吸”
    let seed = 0x9e3779b9;
    const rand = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const jitter = (amp: number): number => (rand() * 2 - 1) * amp;
    const fmt = (n: number): string => n.toFixed(1);
    // 手机屏小，纸面轮廓可以更粗：采样更稀、平滑更少，路径点约再降一半
    const compact = window.matchMedia('(max-width: 767px)').matches;

    const points: Array<[number, number]> = [];
    const leftTop = spans[0]!.left;
    const leftBottom = spans[spans.length - 1]!.left;
    const rightTop = spans[0]!.right;
    const rightBottom = spans[spans.length - 1]!.right;

    // 顶边：从左往右，带小锯齿（隔得稀一点，减少路径点数）
    const topStep = compact ? 28 : 20;
    for (let x = leftTop; x < rightTop; x += topStep) {
      points.push([x, top + jitter(3.4)]);
    }
    points.push([rightTop, top + jitter(2.2)]);

    // 右边：每一段文字行的右端，局部再细分，让海岸线有起伏
    for (const span of spans) {
      if (compact) {
        points.push([span.right + jitter(3), span.top + jitter(1.8)]);
        points.push([span.right + jitter(3), span.bottom + jitter(1.8)]);
      } else {
        const mid = (span.top + span.bottom) / 2;
        points.push([span.right + jitter(3), span.top + jitter(1.8)]);
        points.push([span.right + jitter(3.4), mid]);
        points.push([span.right + jitter(3), span.bottom + jitter(1.8)]);
      }
    }

    // 底边：从右往左
    const bottomStep = compact ? 28 : 20;
    for (let x = rightBottom; x > leftBottom; x -= bottomStep) {
      points.push([x, bottom + jitter(3.4)]);
    }
    points.push([leftBottom + jitter(2), bottom + jitter(2.3)]);

    // 左边：从下往上，逐段贴着树线分叉的位置，深一层就内凹一截
    for (let i = spans.length - 1; i >= 0; i -= 1) {
      const span = spans[i]!;
      const mid = (span.top + span.bottom) / 2;
      points.push([span.left + jitter(2.6), span.bottom + jitter(1.4)]);
      points.push([span.left + jitter(3), mid]);
      points.push([span.left + jitter(2.6), span.top + jitter(1.4)]);

      const prev = spans[i - 1];
      if (prev) {
        const dx = span.left - prev.left;
        if (Math.abs(dx) > 1.2) {
          // 45° 内收：撕口和树线一起斜切进去
          const notchY = span.top - Math.abs(dx);
          points.push([
            prev.left + jitter(2.4),
            Math.max(prev.bottom + 0.8, notchY + jitter(1.2)),
          ]);
        }
      }
    }

    // 海岸线不能是直尺画的：先把折角「切」圆一次，再给每个点加一点风化的毛边
    const smoothPasses = compact ? 0 : 1;
    let contour = points;
    for (let pass = 0; pass < smoothPasses; pass += 1) {
      const next: Array<[number, number]> = [];
      for (let i = 0; i < contour.length; i += 1) {
        const a = contour[i]!;
        const b = contour[(i + 1) % contour.length]!;
        next.push([a[0] * 0.75 + b[0] * 0.25, a[1] * 0.75 + b[1] * 0.25]);
        next.push([a[0] * 0.25 + b[0] * 0.75, a[1] * 0.25 + b[1] * 0.75]);
      }
      contour = next;
    }

    const d = contour
      .map(([x, y], i) => `${i === 0 ? 'M' : 'L'} ${fmt(x + jitter(2.2))} ${fmt(y + jitter(2.2))}`)
      .join(' ');
    path.setAttribute('d', `${d} Z`);
  }

  // ---------------------------------------------------------------
  // 滚动位置 → 状态 / 箭头目标
  // ---------------------------------------------------------------

  private refreshAnchors(): void {
    this.anchorsDirty = false;
    const scrollY = window.scrollY;
    const prose = document.querySelector<HTMLElement>('.prose-blog');
    const proseTop = prose ? prose.getBoundingClientRect().top + scrollY : scrollY;

    for (const node of this.nodes) {
      if (node.isRoot) {
        node.anchor = proseTop - 160;
        continue;
      }
      const el = document.getElementById(node.slug);
      node.anchor = el ? el.getBoundingClientRect().top + scrollY : Number.POSITIVE_INFINITY;
    }

    // 保险：锚点必须单调不减，否则算出来的进度会来回跳
    this.anchors = this.nodes.filter((node) => Number.isFinite(node.anchor));
    let last = Number.NEGATIVE_INFINITY;
    for (const node of this.anchors) {
      if (node.anchor < last) node.anchor = last;
      last = node.anchor;
    }
  }

  update(animateBranches = true): void {
    if (this.float && this.syncFloat() && !this.floatOpen) this.syncPillProgress();

    if (!this.isVisible()) {
      if (this.raf) cancelAnimationFrame(this.raf);
      this.raf = 0;
      if (this.started) {
        this.branchMotion?.clear();
        this.started = false;
        this.geoDirty = true;
        this.stateRevision = -1;
      }
      return;
    }

    const anchorsChanged = this.anchorsDirty;
    if (anchorsChanged) this.refreshAnchors();
    const s = window.scrollY + this.readLine();
    const activeChanged = this.syncState(s, animateBranches);
    const geometryChanged = this.geoDirty;
    const beforeBranchChange = this.beforeBranchChange;
    this.beforeBranchChange = null;
    if (geometryChanged) {
      // 圆点要按最终排版量，先移除上一次开合留在行上的临时位移。
      this.branchMotion?.clear();
      this.measure();
    }
    if (!this.ready) return;

    if (geometryChanged || anchorsChanged) {
      this.drawnAnchors = this.anchors.filter((node) => node.drawn);
    }
    if (activeChanged && this.inline && this.lastActiveIndex >= 0) {
      this.scrollIntoViewport(this.nodes[this.lastActiveIndex]!);
    }
    this.computeTarget(s);
    // 路径换了以后同一个百分比指向另一个节点，直接把飞机落到新路径的阅读位置。
    if (geometryChanged) {
      if (this.raf) cancelAnimationFrame(this.raf);
      this.raf = 0;
      this.started = false;
    }
    this.ensureLoop();
    if (beforeBranchChange) this.branchMotion?.play(beforeBranchChange, this.motionRows);
  }

  private isVisible(): boolean {
    if (this.float) return this.floatShown && this.floatOpen;
    if (this.inline) {
      if (this.foldable?.inert || !this.card) return false;
      const rect = this.card.getBoundingClientRect();
      return rect.width > 0 && rect.bottom > 0 && rect.top < window.innerHeight;
    }
    return desktop.matches;
  }

  /**
   * 收起态那颗胶囊的阅读进度（底色从左往右长）
   * ---------------------------------------------------------------
   * 算法和 scripts/reading-bar.ts 一模一样（正文页底部那颗进度条），
   * 这样两颗的百分比永远一致：
   *   起点 = 正文顶端；终点 = 正文底部快要触到视口底部那会儿
   * 正文区间只在 resize / 正文变高时重量，滚动时只写 transform（+ 数字变了才改文本）。
   */
  private syncPillProgress(): void {
    if (!this.float) return;
    const fill = this.pillFill;
    if (!fill) return;

    if (!this.proseMeasured) this.measureProse();

    const span = Math.max(1, this.proseEnd - this.proseStart);
    const p = clamp((window.scrollY - this.proseStart) / span, 0, 1);
    fill.style.transform = `scaleX(${p.toFixed(4)})`;

    const pct = Math.round(p * 100);
    if (pct !== this.lastPct) {
      this.lastPct = pct;
      if (this.pillPct) this.pillPct.textContent = String(pct);
    }
  }

  private measureProse(): void {
    this.proseMeasured = true;
    const prose = document.querySelector<HTMLElement>('.prose-blog');
    if (!prose) {
      this.proseStart = 0;
      this.proseEnd = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
      return;
    }
    const rect = prose.getBoundingClientRect();
    this.proseStart = rect.top + window.scrollY;
    this.proseEnd = Math.max(
      this.proseStart + 1,
      this.proseStart + rect.height - window.innerHeight + 160,
    );
  }

  /**
   * 「读到这儿了」那条判定线的位置
   * ---------------------------------------------------------------
   * 平时就是视口顶部往下 OFFSET（140px）。
   * 悬浮窗露着的时候它盖住了正文顶部好几百像素 —— 那一段其实看不见，
   * 判定线要挪到面板下边缘，否则高亮/纸飞机总比眼睛看到的慢一节。
   */
  private readLine(): number {
    if (!this.float) return OFFSET;
    if (!this.floatShown || !this.floatOpen) return OFFSET;
    return this.floatPadH ? Math.max(OFFSET, this.floatPadH) : OFFSET;
  }

  /** 高亮 / 展开 / 折叠：只在状态真的变了时才写 DOM */
  private syncState(s: number, animateBranches: boolean): boolean {
    const last = lastAnchorAtOrBefore(this.anchors, s);
    const activeIdx = this.anchors[last]?.index ?? -1;
    const activeChanged = activeIdx !== this.lastActiveIndex;
    if (!activeChanged && this.stateRevision === branchRevision) return false;

    const ancestors = new Set<number>();
    let cursor = activeIdx >= 0 ? this.nodes[activeIdx]!.parent : -1;
    while (cursor >= 0) {
      ancestors.add(cursor);
      cursor = this.nodes[cursor]!.parent;
    }

    // 手动模式下：读到哪一节就自动展开哪一节，但**不再自动折叠**
    // （这就是「自动收起：关」的意思 —— 往上滑也不会把看过的收回去）
    const activeSlug = activeIdx >= 0 ? this.nodes[activeIdx]!.slug : null;
    if (mode === 'manual' && pauseOpenForSlug !== activeSlug) {
      const openBranch = (index: number) => {
        const node = this.nodes[index];
        if (!node?.hasBranch || manualOpen.has(node.slug)) return;
        manualOpen.add(node.slug);
        branchRevision++;
      };
      openBranch(activeIdx);
      ancestors.forEach(openBranch);
    }
    this.stateRevision = branchRevision;

    const branchChanges: Array<{ node: NodeGeo; open: boolean }> = [];

    for (let i = 0; i < this.nodes.length; i += 1) {
      const node = this.nodes[i]!;
      const isActive = i === activeIdx;
      const isAncestor = ancestors.has(i);
      const passed = node.isRoot || (i <= activeIdx && Number.isFinite(node.anchor));

      // classList.toggle(force) 即使状态没变也会写一次属性；
      // 长目录在滚动帧里每帧 3 次 × N 行会把 style recalc 顶满。
      const item = node.item;
      if (item.classList.contains('is-active') !== isActive) item.classList.toggle('is-active', isActive);
      if (item.classList.contains('is-ancestor') !== isAncestor) item.classList.toggle('is-ancestor', isAncestor);
      if (item.classList.contains('is-passed') !== passed) item.classList.toggle('is-passed', passed);

      if (!node.hasBranch) continue;

      // auto：当前这一节（以及它的父级）展开，其他支折叠
      // manual：只看 manualOpen
      const shouldOpen = mode === 'auto' ? isActive || isAncestor : manualOpen.has(node.slug);

      if (shouldOpen !== node.item.classList.contains('is-open')) {
        branchChanges.push({ node, open: shouldOpen });
      }
    }

    if (activeChanged) {
      const changed = this.lastActiveIndex !== -2; // 首次落位不算「换了一节」
      this.lastActiveIndex = activeIdx;
      // 换到另一节了 → 悬浮窗结束「手动翻目录」，目标归零，平滑回到跟随状态
      if (this.float && changed && this.floatOffsetTarget !== 0) {
        this.floatOffsetTarget = 0;
        this.floatReturning = true;
      }
    }

    if (branchChanges.length) {
      if (animateBranches && this.started) {
        this.beforeBranchChange = this.branchMotion?.capture(this.motionRows) ?? null;
      }
      for (const { node, open } of branchChanges) {
        node.item.classList.toggle('is-open', open);
        node.caret?.setAttribute('aria-expanded', String(open));
      }
      this.geoDirty = true;
      this.refreshHeader();
    }
    return activeChanged;
  }

  /** 「展开全部」用的：所有带子项的 slug */
  getBranchSlugs(): string[] {
    return this.nodes.filter((n) => n.hasBranch).map((n) => n.slug);
  }

  /** 当前展开着的分支 slug（切到手动模式时接管用） */
  getOpenSlugs(): string[] {
    return this.nodes
      .filter((n) => n.hasBranch && n.item.classList.contains('is-open'))
      .map((n) => n.slug);
  }

  /** 是否已经「全部展开」 */
  isAllOpen(): boolean {
    const branches = this.nodes.filter((n) => n.hasBranch);
    if (!branches.length) return false;
    return branches.every((n) => n.item.classList.contains('is-open'));
  }

  /** 同步头部两个开关按钮的显示状态 */
  refreshHeader(): void {
    const allOpen = this.isAllOpen();
    // 全是同级标题（没有任何可折叠的分支）时，两个开关都没有意义，直接藏起来
    const hasBranches = this.nodes.some((n) => n.hasBranch);

    if (this.autoBtn) {
      const on = mode === 'auto';
      this.autoBtn.hidden = !hasBranches;
      this.autoBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
      this.autoBtn.title = on
        ? '自动收起：开（只展开正在读的那一节）'
        : '自动收起：关（展开后保持，不自动折叠）';
    }

    if (this.expandBtn) {
      this.expandBtn.hidden = !hasBranches;
      this.expandBtn.setAttribute('aria-pressed', allOpen ? 'true' : 'false');
      const label = allOpen ? '收起全部' : '展开全部';
      this.expandBtn.title = label;
      this.expandBtn.setAttribute('aria-label', label);
    }
  }

  /**
   * 目标位置 p：s 落在哪两个「画出来的、且有真实锚点的节点」之间。
   * 跨页章节没有锚点，只当路标画线，不参与插值（否则中间会算出 Infinity 跳跃）。
   */
  private computeTarget(s: number): void {
    const drawn = this.drawnAnchors;
    if (!drawn.length) {
      this.targetP = 0;
      return;
    }

    const j = Math.max(0, lastAnchorAtOrBefore(drawn, s));
    const current = drawn[j]!;
    const next = drawn[j + 1];

    if (!next) {
      // 最后一节：一路走到文章底部，轨迹才会画满
      const doc = document.documentElement;
      const maxScroll = Math.max(0, doc.scrollHeight - window.innerHeight);
      const span = Math.max(1, maxScroll + OFFSET - current.anchor);
      const t = clamp((s - current.anchor) / span, 0, 1);
      this.targetP = current.norm + (1 - current.norm) * t;
      return;
    }

    const span = next.anchor - current.anchor;
    const t = span > 1 ? clamp((s - current.anchor) / span, 0, 1) : 1;
    this.targetP = current.norm + (next.norm - current.norm) * t;
  }

  // ---------------------------------------------------------------
  // 箭头 / 实线的弹簧动画
  // ---------------------------------------------------------------

  /** 半步进弹簧积分（按小步长迭代，和刷新率无关） */
  private integrate(spring: Spring, target: number, cfg: { stiffness: number; damping: number }, dt: number): boolean {
    const steps = Math.min(16, Math.max(1, Math.ceil(dt / STEP)));
    const h = dt / steps;

    for (let i = 0; i < steps; i += 1) {
      const accel = (target - spring.value) * cfg.stiffness - spring.velocity * cfg.damping;
      spring.velocity += accel * h;
      spring.value += spring.velocity * h;
    }

    if (Math.abs(target - spring.value) < SPRING_EPS && Math.abs(spring.velocity) < SPRING_EPS) {
      spring.value = target;
      spring.velocity = 0;
      return false;
    }
    return true;
  }

  private ensureLoop(): void {
    if (this.raf) return;

    if (!this.started) {
      // 首次：直接落位，不要从 0 弹过来
      this.started = true;
      this.position = { value: this.targetP, velocity: 0 };
      const sample = this.samplePath();
      this.rotation = { value: sample ? this.continuousAngle(sample.angle) : 0, velocity: 0 };
      this.lastTick = performance.now();
      this.apply(sample);
      return;
    }

    const sample = this.samplePath();
    const settled =
      Math.abs(this.targetP - this.position.value) < SPRING_EPS &&
      Math.abs(this.position.velocity) < SPRING_EPS &&
      (sample === null ||
        (Math.abs(this.continuousAngle(sample.angle) - this.rotation.value) < 0.02 &&
          Math.abs(this.rotation.velocity) < 0.02));
    // 悬浮窗手动翻的位置还在往回收 / 还在追滚轮：这一小段也要逐帧跑
    const easing = this.float && this.floatOffset !== this.floatOffsetTarget;

    if (settled && !easing) {
      this.syncWindow(sample?.y ?? 0);
      return;
    }
    this.raf = requestAnimationFrame(this.tick);
  }

  private tick = (): void => {
    this.raf = 0;

    const now = performance.now();
    const dt = Math.min(0.05, Math.max(0.001, (now - this.lastTick) / 1000));
    this.lastTick = now;

    // ① 沿轨迹的位置（弹簧 → 轻微跟手惯性）
    let moving = this.integrate(this.position, this.targetP, POS_SPRING, dt);

    // ② 朝向（弹簧 → 掉头时回弹一下）
    const sample = this.samplePath();
    if (sample) {
      const target = this.continuousAngle(sample.angle);
      if (this.integrate(this.rotation, target, ROT_SPRING, dt)) moving = true;
    }

    // ③ 悬浮窗的手动位移：每帧朝目标追一段（同 smooth-wheel 的指数逼近）
    //    · 滚轮：target 一格一格加，这里追过去 → 有惯性、不「哒哒」跳
    //    · 回中：换到下一节时 target 归零，同一条平滑顺手把位置送回自动跟随
    if (this.float && this.floatOffset !== this.floatOffsetTarget) {
      const tau = this.floatReturning ? FLOAT_RETURN_TAU : FLOAT_WHEEL_TAU;
      const gap = this.floatOffsetTarget - this.floatOffset;
      if (Math.abs(gap) < 0.4) {
        this.floatOffset = this.floatOffsetTarget;
        this.floatReturning = false;
      } else {
        this.floatOffset += gap * (1 - Math.exp(-(dt * 1000) / tau));
      }
      moving = true;
    }

    this.apply(sample);
    if (moving) this.raf = requestAnimationFrame(this.tick);
  };

  /** 轨迹当前点 + 切线方向（deg，已含「往上滑反 180°」） */
  private samplePath(): { x: number; y: number; angle: number } | null {
    if (!this.svgLength) return null;

    const len = clamp(this.position.value, 0, 1) * this.svgLength;
    const span = Math.min(1.2, this.svgLength / 2);
    const p0 = this.pointOnRail(Math.max(0, len - span));
    const p1 = this.pointOnRail(Math.min(this.svgLength, len + span));
    const point = this.pointOnRail(len);
    const sign = scrollDir === 'up' ? -1 : 1;
    const dx = p1.x - p0.x;
    const dy = p1.y - p0.y;
    const angle = Math.hypot(dx, dy) < 1e-3
      ? (sign === 1 ? 0 : 180)
      : (Math.atan2(-dx * sign, dy * sign) * 180) / Math.PI;
    return { ...point, angle };
  }

  private pointOnRail(length: number): { x: number; y: number } {
    let low = 0;
    let high = this.segments.length - 1;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.segments[middle]!.end < length) low = middle + 1;
      else high = middle;
    }
    const segment = this.segments[low]!;
    const ratio = (length - segment.start) / (segment.end - segment.start);
    return { x: segment.x + segment.dx * ratio, y: segment.y + segment.dy * ratio };
  }

  /**
   * 把 -180~180 的角度接到「离当前角度最近」的连续角度上。
   * 掉头（差值接近 180°）时固定走**顺时针**（角度取正），观感统一；
   * 只有 45° 分级这种小角度变化才按最近的走法。
   */
  private continuousAngle(raw: number): number {
    const base = this.rotation.value;
    let delta = ((((raw - base) % 360) + 540) % 360) - 180;

    // 差值超过 90° = 这次是掉头：一律顺时针（+180 而不是 -180）
    if (Math.abs(delta) > 90) delta = Math.abs(delta);

    return base + delta;
  }

  private apply(sample: ReturnType<TocTree['samplePath']>): void {
    if (!this.svgLength) {
      this.syncWindow(0);
      return;
    }

    const len = clamp(this.position.value, 0, 1) * this.svgLength;
    this.fill.style.strokeDashoffset = `${this.svgLength - len}`;

    if (!sample) {
      this.syncWindow(0);
      return;
    }

    /**
     * 位置：**箭头的几何中心压在轨迹点上**（盒子位置与朝向无关）。
     * 于是掉头时盒子一动不动，是纯粹的「绕自身中心转」；
     * 而尖端沿着轨迹线超前半个箭身高，永远落在线上（45° 分级时也一样）。
     */
    const boxX = (sample.x - ARROW_CX).toFixed(2);
    const boxY = (sample.y - ARROW_CY).toFixed(2);

    this.arrow.style.transform = `translate3d(${boxX}px, ${boxY}px, 0) rotate(${this.rotation.value.toFixed(
      2,
    )}deg)`;

    // 箭头落到哪儿了 —— 目录窗口据此决定要不要把整棵树往上滑
    this.syncWindow(sample.y);
  }

  /** 纸飞机走到 arrowY 了：让所在的「窗口」重新摆一次（侧栏 / 悬浮窗各有各的算法） */
  private syncWindow(arrowY: number): void {
    this.lastArrowY = arrowY;
    if (this.float) this.updateFloat(arrowY);
    else this.updatePin(arrowY);
  }

  private cancelPinOffsetAnim(): void {
    if (this.pinOffsetRaf) cancelAnimationFrame(this.pinOffsetRaf);
    this.pinOffsetRaf = 0;
  }

  /**
   * 拖动结束后开始翻文章：把人工位移缓动回 0，而不是瞬间弹回。
   * 只在「长到需要拖动」的窗口里才有 pinOffset，短目录本来就不会受影响。
   */
  releasePanOffset(): void {
    // 内联/悬浮窗口根本没有 pinOffset，别为它们起 320ms 的动画
    if (this.inline || this.float) return;
    if (this.panning || this.pinOffset === 0 || this.pinOffsetRaf) return;

    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      this.pinOffset = 0;
      this.updatePin(this.lastArrowY);
      return;
    }

    const duration = 320;
    const from = this.pinOffset;
    this.pinOffsetFrom = from;
    this.pinOffsetStart = performance.now();

    const step = (now: number): void => {
      const t = clamp((now - this.pinOffsetStart) / duration, 0, 1);
      const eased = 1 - Math.pow(1 - t, 3);
      this.pinOffset = this.pinOffsetFrom * (1 - eased);
      this.updatePin(this.lastArrowY);

      if (t < 1) {
        this.pinOffsetRaf = requestAnimationFrame(step);
      } else {
        this.pinOffset = 0;
        this.pinOffsetRaf = 0;
      }
    };

    this.pinOffsetRaf = requestAnimationFrame(step);
  }

  /** 量一次窗口几何（footer 高度 / 树高），滚动帧里复用 */
  private refreshPinGeometry(card: HTMLElement): void {
    this.pinFootEl ??= card.querySelector<HTMLElement>('.toc-foot');
    const foot = this.pinFootEl;
    const height = foot ? foot.getBoundingClientRect().height : 0;
    if (height !== this.pinFootH) this.pinRoomH = 0;
    this.pinFootH = height;
    this.pinGeomDirty = false;
  }

  /**
   * 目录窗口：长目录不把纸飞机丢到网页外面
   * ---------------------------------------------------------------
   * arrowY 是纸飞机在**树坐标系**里的绝对高度（和位移无关，所以不会自激）。
   * 判定链：
   *   ① 可用高度 room = 卡片粘住后，窗口底部到视口顶端还剩多少（再减掉阅读进度条）
   *   ② 窗口高度 windowH = min(树高, room) —— 树没超过一屏时 windowH 就等于树高
   *   ③ 位移 shift = clamp(箭头 - windowH × 方向比例, 0, 树高 - windowH)
   *      向下翻：箭头钉在窗口上 1/4；向上翻：钉在下 1/4
   *      下限 0：还没越过 pinY 就一点都不滑（保持「整棵树摊开」的原样）
   *      上限「树高 - windowH」：滑到底部时正好把最后一段露完，不会滑过头留白
   *   ④ 位移直接贴上去（不过渡）：纸飞机和树在同一帧里移动，
   *      于是纸飞机稳稳钉在 pinY 上，往上走的是目录本身，看起来就是「目录在滑」
   */
  private updatePin(arrowY: number): void {
    const viewport = this.viewport;
    const card = this.card;
    // 悬浮窗由 updateFloat 全权负责，绝不能套用侧栏的窗口算法
    if (this.float) return;
    // 移动端折叠卡由 CSS 限高，使用原生内滚动条。
    if (!viewport || !card || this.inline || !desktop.matches || !this.ready) return;

    // 目录的位置和尺寸只在布局或导航显隐变化时重算。
    if (this.pinGeomDirty) this.refreshPinGeometry(card);
    const footH = this.pinFootH;
    const room = this.pinRoom(footH, viewport);
    const treeH = this.pinTreeH;

    const windowH = Math.min(treeH, room);
    const maxShift = Math.max(0, treeH - windowH);
    const pinned = maxShift > 1;

    const height = pinned ? `${Math.round(windowH)}px` : '';
    if (viewport.style.maxHeight !== height) viewport.style.maxHeight = height;
    setClass(viewport, 'is-pinned', pinned);
    setClass(viewport, 'is-pannable', pinned);
    if (pinned) {
      if (viewport.title !== '长按拖动查看目录') viewport.title = '长按拖动查看目录';
    } else if (viewport.hasAttribute('title')) {
      viewport.removeAttribute('title');
    }

    this.pinMaxShift = maxShift;
    if (maxShift <= 1) this.pinOffset = 0;
    else this.pinOffset = clamp(this.pinOffset, -maxShift, maxShift);

    let shift = 0;
    if (pinned) {
      const autoShift = clamp(arrowY - windowH * this.pinRatio, 0, maxShift);
      shift = clamp(autoShift + this.pinOffset, 0, maxShift);
    }

    this.tree.style.transform = shift > 0.4 ? `translate3d(0, ${(-shift).toFixed(2)}px, 0)` : '';

    // 上下各有没露完的半行 → 让 CSS 在那一侧补一条淡出，看起来像被窗口裁住而不是断掉
    setClass(viewport, 'is-clipped-top', pinned && shift > 0.5);
    setClass(viewport, 'is-clipped-bottom', pinned && shift < maxShift - 0.5);
  }

  /**
   * 目录窗口的可用高度（缓存：只有视口尺寸 / 布局变了才重算）
   * ---------------------------------------------------------------
   * 必须按「卡片粘住之后」的顶端坐标算，而不是当前坐标：
   * 页面顶部还没粘住（横幅还占着一屏）、卡片在很下面，
   * 拿当前坐标算出来的可用高度会随着滚动一路变大 ——
   * 于是目录卡边滚边「长高」，看着像 bug。
   * 粘住之后顶端是固定的，可用高度也就是一个常量。
   */
  private pinRoom(footH: number, viewport: HTMLElement): number {
    const navHidden = !!document.querySelector('.nav-shell.is-hidden');
    if (!this.pinRoomH || this.pinInnerH !== window.innerHeight || this.pinNavHidden !== navHidden) {
      const rect = viewport.getBoundingClientRect();
      if (rect.width < 40) return 0;
      const top = this.stuckTop(rect);
      this.pinRoomH = clamp(
        window.innerHeight - top - footH - PIN_GAP,
        PIN_MIN,
        Math.max(PIN_MIN, window.innerHeight - 120),
      );
      this.pinInnerH = window.innerHeight;
      this.pinNavHidden = navHidden;
    }
    return this.pinRoomH;
  }

  /** 目录视口顶端「粘住之后」在屏幕上的固定坐标（找不到粘性父级就用当前坐标） */
  private stuckTop(viewportRect: DOMRect): number {
    const card = this.card;
    if (!card) return viewportRect.top;

    let holder = card.parentElement;
    while (holder && holder !== document.body) {
      if (getComputedStyle(holder).position === 'sticky') break;
      holder = holder.parentElement;
    }
    if (!holder) return viewportRect.top;

    const stickyTop = Number.parseFloat(getComputedStyle(holder).top);
    if (!Number.isFinite(stickyTop)) return viewportRect.top;

    const cardRect = card.getBoundingClientRect();
    // 两个布局常量（和滚动无关）：卡片相对粘性层的偏移、视口相对卡片顶端的偏移
    const inHolder = cardRect.top - holder.getBoundingClientRect().top;
    const inCard = viewportRect.top - cardRect.top;
    return stickyTop + inHolder + inCard;
  }

  /** 方向变了：让钉住比例从 1/4 缓动到 3/4（或反向），不要瞬间跳 50% */
  private animatePinRatio(): void {
    // 1/4 ↔ 3/4 只属于侧栏；悬浮窗有自己的 0.5 比例，别在这里改它
    if (this.float) return;
    const target = scrollDir === 'up' ? PIN_RATIO_UP : PIN_RATIO_DOWN;
    if (Math.abs(target - this.pinRatio) < 0.0001) return;

    if (this.pinAnimRaf) {
      cancelAnimationFrame(this.pinAnimRaf);
      this.pinAnimRaf = 0;
    }

    if (this.pinMaxShift <= 1 || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      this.pinRatio = target;
      this.updatePin(this.lastArrowY);
      return;
    }

    const duration = 380;
    this.pinAnimFrom = this.pinRatio;
    this.pinAnimTo = target;
    this.pinAnimStart = performance.now();

    const step = (now: number): void => {
      const t = clamp((now - this.pinAnimStart) / duration, 0, 1);
      const eased = 1 - Math.pow(1 - t, 3);
      this.pinRatio = this.pinAnimFrom + (this.pinAnimTo - this.pinAnimFrom) * eased;
      this.updatePin(this.lastArrowY);

      if (t < 1) {
        this.pinAnimRaf = requestAnimationFrame(step);
      } else {
        this.pinRatio = this.pinAnimTo;
        this.pinAnimRaf = 0;
      }
    };

    this.pinAnimRaf = requestAnimationFrame(step);
  }

  /** 滚动方向变了：箭头原地掉头（位置不动，只让朝向弹簧去追） */
  refreshDirection(): void {
    // 1/4 ↔ 3/4 的缓动只属于侧栏窗口；内联卡片不需要这层 RAF
    if (!this.inline && !this.float) this.animatePinRatio();
  }

  // ---------------------------------------------------------------
  // 竖屏悬浮窗
  // ---------------------------------------------------------------

  /**
   * 悬浮窗要不要露面
   * ---------------------------------------------------------------
   * 判据只有一条：顶部那张内联卡（竖屏里正文顶上那张折叠目录）的**下边缘**
   * 已经滑到视口上方 —— 这时它已经彻底看不见了，悬浮窗才接上。
   * 上下各留一条线做滞回（FLOAT_SHOW_GAP），临界位置来回抖也不会闪。
   *
   * 宽屏使用侧栏目录，可以直接跳过悬浮窗的几何计算。
   */
  private syncFloat(): boolean {
    if (!this.floatPanel || desktop.matches) {
      this.setFloatShown(false);
      return false;
    }

    const card = this.inlineCard;
    // 卡片刚滑出视口时 bottom ≈ 0：再用两条线区分「该露」和「该收」
    const bottom = card ? card.getBoundingClientRect().bottom : -window.innerHeight;
    const shown = this.floatShown ? bottom <= 0 : bottom < -FLOAT_SHOW_GAP;
    this.setFloatShown(shown);

    return shown;
  }

  private setFloatShown(shown: boolean): void {
    if (shown === this.floatShown) return;
    this.floatShown = shown;
    const wrap = this.floatWrap;
    if (!wrap) return;
    wrap.dataset.tocShown = shown ? '1' : '0';

    if (shown) {
      // 刚露面：从「自动跟随」重新开始，别把上一轮手动翻的位置带进来
      this.floatOffset = 0;
      this.floatOffsetTarget = 0;
      this.floatReturning = false;
      this.lastActiveIndex = -2;
      this.started = false;
      this.syncNavOffset();
    }
    // 露面 / 收起都要重算「跳转时让开多少」（面板高度这时候可能还没量出来，
    // 下一帧 updateFloat 里会再补一次）
    this.syncScrollPadding();
  }

  /** 导航胶囊现在露着没有 → 悬浮窗往下让位（两边一起动，才不会叠在一起） */
  private syncNavOffset(): void {
    const wrap = this.floatWrap;
    if (!wrap) return;

    const shell = document.querySelector<HTMLElement>('[data-nav-shell]');
    if (!shell) {
      this.floatNavY = 0;
      wrap.style.setProperty('--toc-float-y', '0px');
      this.syncScrollPadding();
      return;
    }

    // offsetHeight 不含 transform：导航收起（translateY(-120%)）时它照样报真实高度
    const hidden = shell.classList.contains('is-hidden');
    const y = hidden ? 0 : shell.offsetHeight + NAV_TOP + NAV_CLEARANCE;
    this.floatNavY = y;
    wrap.style.setProperty('--toc-float-y', `${Math.round(y)}px`);
    // 让位的距离变了 → 点目录跳转时该让开的高度也跟着变
    this.syncScrollPadding();
  }

  /**
   * 悬浮窗的窗口与位移
   * ---------------------------------------------------------------
   * 比侧栏那套简单一档（它只需要管一屏之内的事）：
   *   ① 窗口高 = min(树高, 视口 36%)，夹在 [176, 352] —— 树短就贴树高，不留白
   *   ② 位移 = clamp(箭头 - 窗口高 × 0.5, 0, 树高 - 窗口高)
   *      下限 0：还没读到中间就一点都不滑；上限：滑到底正好露完最后一段
   *   ③ 再叠上用户手动翻出来的 floatOffset（滚轮 / 手指），一起夹在同样的范围里
   *   ④ 位移直接贴上去（不过渡）：纸飞机和树在同一帧里动，
   *      于是纸飞机稳稳钉在窗口正中，往上走的是目录内容本身
   */
  private updateFloat(arrowY: number): void {
    const viewport = this.viewport;
    if (!viewport) return;

    // 收起成小胶囊了：看不见就别算（展开时 requestUpdate 会立刻补一次）
    if (!this.floatOpen) return;
    const treeH = this.pinTreeH;
    const maxH = clamp(window.innerHeight * FLOAT_WINDOW_RATIO, FLOAT_WINDOW_MIN, FLOAT_WINDOW_MAX);
    const windowH = Math.min(treeH, maxH);
    const maxShift = Math.max(0, treeH - windowH);
    const pinned = maxShift > 1;

    const height = `${Math.round(windowH)}px`;
    if (viewport.style.maxHeight !== height) {
      viewport.style.maxHeight = height;
      // 窗口高度变了（分支展开 / 折叠、换屏）：跳转让开的高度跟着改
      this.syncScrollPadding();
    }
    setClass(viewport, 'is-pinned', pinned);

    const auto = pinned ? clamp(arrowY - windowH * FLOAT_PIN_RATIO, 0, maxShift) : 0;
    this.floatAutoShift = auto;
    this.floatMaxShift = maxShift;

    const shift = clamp(auto + this.floatOffset, 0, maxShift);
    this.tree.style.transform = shift > 0.4 ? `translate3d(0, ${(-shift).toFixed(2)}px, 0)` : '';

    // 上下各有没露完的半行 → 让 CSS 在那一侧补一条淡出
    setClass(viewport, 'is-clipped-top', pinned && shift > 0.5);
    setClass(viewport, 'is-clipped-bottom', pinned && shift < maxShift - 0.5);
  }

  /**
   * 把一次纵向位移（像素）加到窗口上（滚轮 / 手指共用）
   * ---------------------------------------------------------------
   * 只改**目标**，真正的位移由 tick 里的指数平滑一帧帧追过去 ——
   * 滚轮一格是 100~120px 的跳变，直接贴上去就是「一格一顿」；
   * 手指（touchmove）来的本来就是连续小位移，那就不用再缓一次，直接跟手。
   *
   * 返回 true = 位置真的动了；false = 已经在头 / 尾（或者根本没得滑）。
   * 撞到边界就不再往那个方向叠，免得松手后要「往回摇」半天。
   */
  private scrollFloat(delta: number, smooth = true): boolean {
    if (!delta || !this.floatShown || !this.floatOpen) return false;

    const maxShift = this.floatMaxShift;
    if (maxShift <= 1) return false;

    const current = clamp(this.floatAutoShift + this.floatOffsetTarget, 0, maxShift);
    const next = clamp(current + delta, 0, maxShift);
    if (Math.abs(next - current) < 0.5) return false;

    this.floatOffsetTarget = next - this.floatAutoShift;
    this.floatReturning = false;
    if (smooth) this.ensureLoop();
    else {
      this.floatOffset = this.floatOffsetTarget;
      this.updateFloat(this.lastArrowY);
    }
    return true;
  }

  private onFloatWheel = (event: WheelEvent): void => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey) return;
    // 横向为主的滚轮（触控板横扫、Shift + 滚轮）不插手
    if (Math.abs(event.deltaY) < Math.abs(event.deltaX) * 0.5) return;
    if (!this.floatShown || !this.floatOpen) return;
    // 树本来就比窗口矮：没什么可翻的，这一格算页面的
    if (this.floatMaxShift <= 1) return;

    /**
     * 指针压在悬浮窗上，滚轮就**只归目录**：滑到顶 / 滑到底也只是停住，
     * 不再把这一格甩给页面 —— 读者在翻目录时正文突然跟着动一下很难受。
     * 想接着读，把指针挪出窗口（窗口只占屏幕顶部约 1/3）再滚就行。
     */
    event.preventDefault();
    const page = this.viewport?.clientHeight ?? window.innerHeight;
    this.scrollFloat(wheelPx(event, page), true);
  };

  private onFloatTouchStart = (event: TouchEvent): void => {
    const touch = event.touches[0];
    if (!touch) return;
    this.touchY = touch.clientY;
    this.touchActive = this.floatShown && this.floatOpen;
  };

  private onFloatTouchMove = (event: TouchEvent): void => {
    if (!this.touchActive) return;
    const touch = event.touches[0];
    if (!touch) return;

    /**
     * 手指压在展开的悬浮目录上：**这一整段手势都归目录**。
     * -----------------------------------------------------------
     * 以前只在 scrollFloat() 真的动了的时候 preventDefault，
     * 目录滑到头（或者树比窗口还短、根本没得滑）时就把这一下让给了浏览器 ——
     * 浏览器一看面板不是滚动容器，就把手势转给页面，正文跟着滚起来，
     * 手机上看着像「摸着目录、动的是文章」。
     * 滚轮那边一直是「压上来就吃掉」（见 onFloatWheel），这里对齐成同一套。
     */
    event.preventDefault();

    // 手指往上推 → 内容往上滚（同原生）；跟手，不再做一次平滑
    const delta = this.touchY - touch.clientY;
    this.touchY = touch.clientY;
    this.scrollFloat(delta, false);
  };

  private onFloatTouchEnd = (): void => {
    this.touchActive = false;
  };

  /** 视口尺寸变了：导航高度 / 安全区都可能变，让位距离重算一次 */
  private onFloatResize = (): void => {
    this.proseMeasured = false;
    this.syncNavOffset();
  };

  /** 展开 / 收起悬浮窗（状态记住，下次还按这个来） */
  private setFloatOpen(open: boolean): void {
    if (open === this.floatOpen) return;
    this.floatOpen = open;
    persistFloatOpen(open);

    const wrap = this.floatWrap;
    if (wrap) {
      wrap.dataset.tocOpen = open ? '1' : '0';
      wrap
        .querySelector('[data-toc-float-fold]')
        ?.setAttribute('aria-expanded', open ? 'true' : 'false');
      wrap
        .querySelector('[data-toc-float-pill]')
        ?.setAttribute('aria-expanded', open ? 'true' : 'false');
    }

    // 展开时让树重新量一遍（收起期间几何没动过，但分支/窗口可能已经变了）
    if (open) this.geoDirty = true;
    this.syncScrollPadding();
    this.requestUpdate();
  }

  /**
   * 点目录跳转时，标题不能落在悬浮窗底下
   * ---------------------------------------------------------------
   * 正文标题只写了 `scroll-margin-top: 导航高 + 1rem`（prose.css），
   * 那是给「没有悬浮窗」的情况留的位置。悬浮窗一露，它正好盖住正文顶部 ——
   * 于是给 <html> 挂一个 .toc-float-open，让 CSS 把标题的 scroll-margin-top
   * 换成 --toc-float-pad（= 面板下边缘 + 一点空隙），点哪一节都停在窗下面。
   *
   * 用 offsetTop / offsetHeight 而不是 getBoundingClientRect：
   * 后者算的是「这一刻画到屏幕上的位置」，而悬浮窗出场那 380ms 还在
   * translateY(-130%) 往回滑 —— 拿它算出来是个负数（= 无效值，直接被丢掉）。
   * offsetTop / offsetHeight 不含 transform，动画中途也是最终位置。
   */
  private syncScrollPadding(): void {
    const root = document.documentElement;
    const panel = this.floatPanel;
    const holding = Boolean(panel && this.floatShown && this.floatOpen);

    // ① 先把 html 上的标记改好
    if (panel && this.floatShown && this.floatOpen) {
      const pad = Math.round(this.floatNavY + panel.offsetTop + panel.offsetHeight) + 12;
      if (pad !== this.floatPadH) {
        this.floatPadH = pad;
        root.style.setProperty('--toc-float-pad', `${pad}px`);
      }
      root.classList.add('toc-float-open');
    } else {
      root.classList.remove('toc-float-open');
      root.style.removeProperty('--toc-float-pad');
      this.floatPadH = 0;
    }

    /**
     * ② 再广播「悬浮目录正展开着」。
     * 导航现在是「滚过 Banner 标题就收起」（scripts/nav.ts），
     * 目录展开期间导航要是正好收起，顶部那条带子会空出来，
     * 所以这个 class 仍然由 css 用来决定目录让位多少，
     * 事件则留给需要同步重算的地方。顺序不能反：先写 class，再发事件。
     */
    if (holding !== this.floatHoldFlag) {
      this.floatHoldFlag = holding;
      document.dispatchEvent(new CustomEvent('melodyxz:toc-float'));
    }
  }

  /** 目录自己滚一下，让当前这一节始终露在可视区里 */
  private scrollIntoViewport(node: NodeGeo): void {
    const scroller = this.scroller ?? this.findScroller(node.link);
    if (!scroller) return;

    const box = scroller.getBoundingClientRect();
    if (box.height < 60) return; // 收起了 / 不可见

    const rect = node.link.getBoundingClientRect();
    if (rect.top >= box.top + 6 && rect.bottom <= box.bottom - 6) return;

    const delta = rect.top - box.top - box.height * 0.36;
    scroller.scrollTo({ top: Math.max(0, scroller.scrollTop + delta), behavior: 'smooth' });
  }

  /**
   * 找「真正在滚」的那个容器。
   * 普通文章是目录卡自己的 .toc-viewport；
   * 系列文章（合成目录）把视口撑开、由外层侧栏统一滚动，
   * 这时要滚的是侧栏，不然活动项跑到可视区外面去了。
   */
  private findScroller(from: HTMLElement): HTMLElement | null {
    let el: HTMLElement | null = this.viewport ?? from.parentElement;
    while (el && el !== this.tree) {
      if (el.scrollHeight > el.clientHeight + 2 && /(auto|scroll)/.test(getComputedStyle(el).overflowY)) {
        this.scroller = el;
        return el;
      }
      el = el.parentElement;
    }
    return null;
  }

  /** 正文高度变了（图片加载完等）→ 标题的绝对位置、胶囊进度都要重算 */
  invalidateAnchors(): void {
    this.anchorsDirty = true;
    this.proseMeasured = false;
  }

  requestUpdate(): void {
    this.update();
    this.refreshHeader();
  }

  invalidateViewport(widthChanged: boolean): void {
    this.pinRoomH = 0;
    this.proseMeasured = false;
    if (widthChanged) {
      this.pinGeomDirty = true;
      this.geoDirty = true;
      this.invalidateAnchors();
    }
  }

  activeSlug(): string | null {
    return this.nodes[this.lastActiveIndex]?.slug ?? null;
  }
}

// -------------------------------------------------------------------
// 生命周期
// -------------------------------------------------------------------

const trees = new Set<TocTree>();
let scrollRaf = 0;
let cleanupListeners: (() => void) | null = null;

/** 上一次的滚动位置：用来判断「往下滑还是往上滑」 */
let lastScrollY = 0;
let lastScrollFrame = 0;
/** 箭头朝向（下滑 = 朝下，上滑 = 调头朝上） */
let scrollDir: 'down' | 'up' = 'down';

function onScroll(): void {
  if (scrollRaf) return;
  scrollRaf = requestAnimationFrame((now) => {
    scrollRaf = 0;

    // 先判方向：小于 1.5px 的抖动不触发调头，避免箭头来回抽搐
    const y = window.scrollY;
    const delta = y - lastScrollY;
    lastScrollY = y;
    const frameTime = clamp(now - lastScrollFrame, 8, 34);
    lastScrollFrame = now;
    if (Math.abs(delta) > 1.5) {
      const next: 'down' | 'up' = delta > 0 ? 'down' : 'up';
      if (next !== scrollDir) {
        scrollDir = next;
        // 方向变了：箭头原地掉头（位置不动，只翻朝向）
        for (const tree of trees) tree.refreshDirection();
      }
    }

    // 开始翻文章 = 长按拖动结束：把人工位移让回自动跟随
    for (const tree of trees) tree.releasePanOffset();

    // 快速滑过一串标题时直接跟到当前章节，避免连续启动和取消开合动画。
    const animateBranches = Math.abs(delta) < frameTime * BRANCH_MOTION_SCROLL_LIMIT;
    for (const tree of trees) tree.update(animateBranches);
  });
}

function teardown(): void {
  for (const tree of trees) tree.destroy();
  trees.clear();
  cleanupListeners?.();
  cleanupListeners = null;
  if (scrollRaf) cancelAnimationFrame(scrollRaf);
  scrollRaf = 0;
}

function persistMode(): void {
  try {
    localStorage.setItem(MODE_KEY, mode);
  } catch {
    /* 忽略 */
  }
}

/** 切到手动模式前，把「当前展开着的」接管过来，画面不会突然一缩 */
function adoptOpenBranches(tree: TocTree): void {
  for (const slug of tree.getOpenSlugs()) manualOpen.add(slug);
}

function refreshAll(): void {
  branchRevision++;
  for (const tree of trees) tree.requestUpdate();
}

/** 自动收起（手风琴）开 / 关 */
function setMode(next: TocMode, tree: TocTree): void {
  if (mode === next) return;
  if (next === 'manual') adoptOpenBranches(tree);
  mode = next;
  pauseOpenForSlug = null;
  persistMode();
  refreshAll();
}

/** 手动展开 / 收起某一支 */
function toggleBranch(slug: string, tree: TocTree): void {
  if (mode !== 'manual') {
    adoptOpenBranches(tree);
    mode = 'manual';
    persistMode();
  }
  if (manualOpen.delete(slug)) {
    // 允许手动收起当前分支；读到下一节时再恢复按阅读位置展开。
    pauseOpenForSlug = tree.activeSlug();
  } else {
    manualOpen.add(slug);
  }
  refreshAll();
}

/** 展开全部 / 收起全部 */
function setAllOpen(open: boolean, tree: TocTree): void {
  mode = 'manual';
  persistMode();
  manualOpen.clear();

  if (open) {
    pauseOpenForSlug = null;
    for (const slug of tree.getBranchSlugs()) manualOpen.add(slug);
  } else {
    // 收起全部：停在当前这一节期间不再自动展开，滚到下一节才恢复
    pauseOpenForSlug = tree.activeSlug();
  }

  refreshAll();
}

function invalidateAllAnchors(): void {
  for (const tree of trees) tree.invalidateAnchors();
  onScroll();
}

function initToc(): void {
  const els = [...document.querySelectorAll<HTMLElement>('[data-toc-tree]')];
  if (!els.length) {
    teardown();
    return;
  }

  // ⚠ onPageLoad 在首屏会触发两次（DOMContentLoaded + astro:page-load）：
  //   同一批元素重复 init 会让每个按钮挂上两份 click 监听，
  //   点一下 = 切换两次 = 看起来「没反应」。所以这里做一次幂等判断。
  if (trees.size && els.every((el) => el.dataset.tocReady === '1')) {
    for (const tree of trees) tree.requestUpdate();
    return;
  }

  teardown();

  // 换了一篇文章：上一页记下的手动展开状态不再适用
  manualOpen.clear();
  pauseOpenForSlug = null;
  lastScrollY = window.scrollY;
  lastScrollFrame = performance.now();
  scrollDir = 'down';

  for (const el of els) {
    el.dataset.tocReady = '1';
    trees.add(new TocTree(el));
  }

  window.addEventListener('scroll', onScroll, { passive: true });
  let viewportWidth = window.innerWidth;
  const onResize = () => {
    const width = window.innerWidth;
    for (const tree of trees) tree.invalidateViewport(width !== viewportWidth);
    viewportWidth = width;
    onScroll();
  };
  window.addEventListener('resize', onResize, { passive: true });
  window.addEventListener('orientationchange', onResize, { passive: true });

  // 正文里图片/字体加载完会改动标题位置 —— 拿正文的高度变化当信号，重算锚点
  let proseObserver: ResizeObserver | null = null;
  const prose = document.querySelector<HTMLElement>('.prose-blog');
  if (prose && typeof ResizeObserver !== 'undefined') {
    proseObserver = new ResizeObserver(invalidateAllAnchors);
    proseObserver.observe(prose);
    const article = prose.closest('article');
    if (article) proseObserver.observe(article);
    const banner = document.querySelector<HTMLElement>('.banner');
    if (banner) proseObserver.observe(banner);
  }

  cleanupListeners = () => {
    window.removeEventListener('scroll', onScroll);
    window.removeEventListener('resize', onResize);
    window.removeEventListener('orientationchange', onResize);
    proseObserver?.disconnect();
    proseObserver = null;
  };

  for (const tree of trees) tree.requestUpdate();
}

onBeforeSwap(teardown);
onPageLoad(initToc);
