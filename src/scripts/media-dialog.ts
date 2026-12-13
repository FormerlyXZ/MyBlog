/**
 * 媒体库（图床）面板逻辑
 * ============================================================
 * 一套代码装在两个地方：
 *   · <MediaDialog /> —— 编辑器里弹出来的选图窗（pick / insert / manage）
 *   · /media/ 独立页 —— 完整管理台，多一列分类侧栏
 *
 * 能做的事：
 *   上传（拖放 / 粘贴 / 选择，可选压缩、可选画质）
 *   浏览（面包屑 + 分类侧栏 + 筛选 + 分页）
 *   管理（新建 / 改名 / 删除 文件夹与文件，复制链接，大图预览，批量操作）
 *
 * 目录是虚拟的：R2 的 key 里带 / 就等于目录，建空目录写一个 0 字节占位。
 * 所有写操作都要站长令牌，Worker 再验一次 OWNER_LOGINS。
 * ============================================================
 */

import { ApiError, getEditSession, openEditLogin, showToast } from '../utils/site';
import { describeCompression, formatBytes } from '../utils/imaging';
import { fileThumbnail } from '../utils/file-thumb';
import {
  MEDIA_FOLDERS,
  createFolder,
  deleteFolder,
  deleteMedia,
  listMedia,
  mediaStats,
  mediaUrl,
  moveMedia,
  renameFolder,
  uploadFile,
  uploadImage,
  type MediaFile,
  type MediaStats,
  type UploadProgress,
} from '../utils/media';

/* ============================================================
   对外接口
   ============================================================ */

export type MediaMode = 'pick' | 'insert' | 'manage';

export interface MediaDialogOptions {
  mode?: MediaMode;
  /** 打开时进到哪个目录，如 'posts'；留空进根目录 */
  folder?: string;
  /** 最多选几个（pick 默认 1，insert 默认 0 = 不限） */
  maxSelect?: number;
  /** 状态栏里的提示语 */
  hint?: string;
  /** 标题栏文字，默认「媒体库」 */
  title?: string;
  kind?: 'audio' | 'image';
}

export interface MediaPick {
  files: MediaFile[];
  /** 和 files 一一对应的公网地址 */
  urls: string[];
  /** 第一个的地址（选一张时直接用这个） */
  url: string;
}

/** 画质档位：决定压缩的长边、质量、目标体积 */
const QUALITY_PRESETS = {
  high: { maxSide: 3200, quality: 0.9, targetBytes: 700 * 1024, maxBytes: 3 * 1024 * 1024 },
  standard: { maxSide: 2560, quality: 0.8, targetBytes: 320 * 1024, maxBytes: 1.5 * 1024 * 1024 },
  tiny: { maxSide: 1920, quality: 0.68, targetBytes: 120 * 1024, maxBytes: 500 * 1024 },
} as const;

type QualityKey = keyof typeof QUALITY_PRESETS;
type SortKey =
  | 'uploaded-desc'
  | 'uploaded-asc'
  | 'name-asc'
  | 'name-desc'
  | 'type-asc'
  | 'size-desc'
  | 'size-asc';
type TypeFilter = 'all' | 'image' | 'audio' | 'video' | 'other';
type ViewMode = 'grid' | 'list';

const SORT_KEYS = new Set<SortKey>([
  'uploaded-desc',
  'uploaded-asc',
  'name-asc',
  'name-desc',
  'type-asc',
  'size-desc',
  'size-asc',
]);

/** 记住上次的上传选项与查看方式，下次打开不用重设 */
const PREFS_KEY = 'melodyxz-media-prefs';

interface Prefs {
  compress: boolean;
  quality: QualityKey;
  sort: SortKey;
  view: ViewMode;
}

function readPrefs(): Prefs {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (raw) {
      const data = JSON.parse(raw) as Partial<Prefs>;
      const quality: QualityKey =
        data.quality && data.quality in QUALITY_PRESETS ? data.quality : 'standard';
      const sort: SortKey =
        data.sort && SORT_KEYS.has(data.sort) ? data.sort : 'uploaded-desc';
      const view: ViewMode = data.view === 'list' ? 'list' : 'grid';
      return { compress: data.compress !== false, quality, sort, view };
    }
  } catch {
    /* 忽略 */
  }
  return { compress: true, quality: 'standard', sort: 'uploaded-desc', view: 'grid' };
}

function writePrefs(prefs: Prefs): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* 忽略 */
  }
}

/* ============================================================
   状态
   ============================================================ */

interface State {
  mode: MediaMode;
  maxSelect: number;
  /** 当前目录前缀，不带结尾斜杠；'' = 根目录 */
  folder: string;
  files: MediaFile[];
  folders: { name: string; prefix: string }[];
  cursor: string | null;
  /** 已选 key，按点选顺序排列（插入正文时保持这个顺序） */
  selected: string[];
  search: string;
  typeFilter: TypeFilter;
  /**
   * 批量选择模式。
   * 关着的时候点图片 = 直接看大图；开着的时候点图片 = 勾选，
   * 底栏的复制 / 删除才对多选生效。
   */
  batch: boolean;
  prefs: Prefs;
  loading: boolean;
  busy: boolean;
  uploading: boolean;
  stats: MediaStats | null;
  hint: string;
  kind?: MediaDialogOptions['kind'];
  /** 预览当前看的是第几个（在 state.files 里的下标） */
  previewIndex: number;
}

const state: State = {
  mode: 'manage',
  maxSelect: 0,
  folder: '',
  files: [],
  folders: [],
  cursor: null,
  selected: [],
  search: '',
  typeFilter: 'all',
  batch: false,
  prefs: readPrefs(),
  loading: false,
  busy: false,
  uploading: false,
  stats: null,
  hint: '',
  previewIndex: -1,
};

/** 当前打开的弹窗在 await 什么：关窗时给它 null */
let settle: ((value: MediaPick | null) => void) | null = null;

/* ============================================================
   DOM 小工具
   ============================================================ */

function panel(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-media-root]');
}

/** 先在本面板里找，找不到再退回整个文档（dialog 元素本身在面板外面） */
function $<T extends HTMLElement>(selector: string): T | null {
  return (panel()?.querySelector<T>(selector) ?? document.querySelector<T>(selector)) as T | null;
}

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** 图标仓库：从 <template data-media-icons> 里克隆，和静态图标同源 */
let iconCache: Map<string, string> | null = null;

function icon(name: string): HTMLElement {
  if (!iconCache) {
    iconCache = new Map();
    const template = document.querySelector<HTMLTemplateElement>('template[data-media-icons]');
    if (template) {
      for (const span of template.content.querySelectorAll<HTMLElement>('[data-icon]')) {
        const key = span.dataset.icon;
        if (key) iconCache.set(key, span.innerHTML);
      }
    }
  }
  const span = h('span', 'inline-flex shrink-0 items-center justify-center');
  span.innerHTML = iconCache.get(name) ?? '';
  return span;
}

/* ============================================================
   渲染：状态条
   ============================================================ */

function setStatus(text: string): void {
  const node = $('[data-media-status]');
  if (node) node.textContent = text;
}

function isImage(file: MediaFile): boolean {
  if (file.type) return file.type.startsWith('image/');
  return /\.(webp|jpe?g|png|gif|avif|svg|bmp)$/i.test(file.name);
}

/* ============================================================
   渲染：面包屑
   ============================================================ */

function renderCrumbs(): void {
  const nav = $('[data-media-crumbs]');
  if (!nav) return;
  nav.replaceChildren();

  const segments = state.folder ? state.folder.split('/') : [];

  const crumb = (label: string, target: string, isLast: boolean): HTMLElement => {
    const button = h('button', 'btn-pill flex-none px-2.5 py-1 text-[0.6875rem]', label);
    button.type = 'button';
    if (isLast) button.classList.add('btn-pill--active');
    button.addEventListener('click', () => void goTo(target));
    return button;
  };

  nav.append(crumb('全部', '', segments.length === 0));

  let path = '';
  segments.forEach((segment, index) => {
    const chevron = h('span', 'flex-none text-base-content/25');
    chevron.append(icon('chevron'));
    nav.append(chevron);

    path = path ? `${path}/${segment}` : segment;
    nav.append(crumb(segment, path, index === segments.length - 1));
  });
}

/* ============================================================
   渲染：分类侧栏（只有独立页才有）
   ============================================================ */

function renderSide(): void {
  const side = $('[data-media-side]');
  if (!side) return;
  side.replaceChildren();

  const counts = new Map<string, number>();
  for (const folder of state.stats?.folders ?? []) counts.set(folder.name, folder.files);

  const heading = h('p', 'px-2 py-1 text-[0.625rem] font-bold tracking-wide text-base-content/35 uppercase', '分类');
  side.append(heading);

  const item = (
    label: string,
    prefix: string,
    count: number,
    options: { hint?: string; dimmed?: boolean; manageable?: boolean } = {},
  ): HTMLElement => {
    const row = h('div', 'media-side__row group');
    const button = h('button', 'media-side__item');
    button.type = 'button';
    if (prefix === state.folder) button.classList.add('is-active');
    if (options.dimmed) button.classList.add('is-dim');
    if (options.hint) button.title = options.hint;

    button.append(icon(prefix ? 'folderOpen' : 'folder'));
    button.append(h('span', 'min-w-0 flex-1 truncate text-left', label));
    button.append(h('span', 'flex-none text-[0.625rem] tabular-nums opacity-55', String(count)));
    button.addEventListener('click', () => void goTo(prefix));

    row.append(button);

    // 一级目录才给改名 / 删除（子目录在面包屑里点进去后同样能操作）
    if (options.manageable) {
      const ops = h('span', 'media-side__ops');
      const rename = h('button', 'media-op h-5 w-5');
      rename.type = 'button';
      rename.title = '重命名分类';
      rename.setAttribute('aria-label', '重命名分类');
      rename.append(icon('rename'));
      rename.addEventListener('click', (event) => {
        event.stopPropagation();
        askRenameFolder(prefix);
      });

      const remove = h('button', 'media-op media-op--danger h-5 w-5');
      remove.type = 'button';
      remove.title = '删除分类（连同里面的文件）';
      remove.setAttribute('aria-label', '删除分类');
      remove.append(icon('trash'));
      remove.addEventListener('click', (event) => {
        event.stopPropagation();
        void askDeleteFolder(prefix);
      });

      ops.append(rename, remove);
      row.append(ops);
    }

    return row;
  };

  const total = state.stats?.files ?? 0;
  side.append(item('全部文件', '', total, { hint: '图床里的所有文件' }));

  const known = new Set<string>();
  for (const [name] of counts) {
    if (!name) continue;
    known.add(name);
    side.append(item(name, name, counts.get(name) ?? 0, { manageable: true }));
  }

  // 预设分类：还没建出来的也显示成「0」，让人知道该往哪传
  const presets = MEDIA_FOLDERS.filter((folder) => !known.has(folder.key));
  if (presets.length) {
    side.append(
      h('p', 'mt-2 px-2 py-1 text-[0.625rem] font-bold tracking-wide text-base-content/35 uppercase', '推荐分类'),
    );
    for (const preset of presets) {
      side.append(item(preset.key, preset.key, 0, { hint: preset.hint, dimmed: true }));
    }
  }
}

/* ============================================================
   渲染：用量
   ============================================================ */

function renderUsage(): void {
  const text = $('[data-media-usage]');
  const bar = $<HTMLElement>('[data-media-usage-bar]');
  if (!state.stats) {
    if (text) text.textContent = '用量统计中…';
    if (bar) bar.style.width = '0%';
    return;
  }

  const { bytes, files, byType, quotaBytes } = state.stats;
  const ratio = quotaBytes > 0 ? Math.min(1, bytes / quotaBytes) : 0;
  if (bar) {
    bar.style.width = `${(ratio * 100).toFixed(2)}%`;
    bar.classList.toggle('bg-primary/70', ratio < 0.85);
    bar.classList.toggle('bg-error/70', ratio >= 0.85);
  }
  if (text) {
    text.textContent =
      `已用 ${formatBytes(bytes)} / ${formatBytes(quotaBytes)} · ${files} 个文件` +
      `（图片 ${byType.image} · 音频 ${byType.audio} · 视频 ${byType.video} · 其它 ${byType.other}）`;
  }
}

/* ============================================================
   渲染：底栏选中态
   ============================================================ */

function renderSelection(): void {
  const label = $('[data-media-selected]');
  if (label) {
    if (!state.selected.length) {
      label.textContent = state.hint || '未选择';
    } else if (state.selected.length === 1) {
      const file = state.files.find((item) => item.key === state.selected[0]);
      label.textContent = `已选 1 个：${file?.name ?? state.selected[0]}`;
    } else {
      label.textContent = `已选 ${state.selected.length} 个`;
    }
  }

  const empty = state.selected.length === 0;
  for (const selector of ['[data-media-act="copy"]', '[data-media-act="delete"]', '[data-media-act="cover"]', '[data-media-act="confirm"]']) {
    const button = $<HTMLButtonElement>(selector);
    if (button) button.disabled = empty;
  }

  syncSelectAllUi();
}

/* ============================================================
   全选 / 取消全选
   ============================================================ */

/**
 * 「全选」这一次会选中的那些 key（受选图场景的「最多选几个」限制）
 * ------------------------------------------------------------
 * 当前目录里所有文件；pick 模式只要 1 张、insert 模式有 maxSelect 上限时，
 * 最多只取前 N 张 —— 判定「是不是已经全选了」也用这同一份，两边不会打架。
 */
const zhCollator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

const TYPE_ORDER: Record<Exclude<TypeFilter, 'all'>, number> = {
  image: 0,
  audio: 1,
  video: 2,
  other: 3,
};

function typeGroupOf(file: MediaFile): Exclude<TypeFilter, 'all'> {
  const kind = previewKindOf(file);
  if (kind === 'image') return 'image';
  if (kind === 'audio') return 'audio';
  if (kind === 'video') return 'video';
  return 'other';
}

function formatUploaded(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function visibleFolders(): { name: string; prefix: string }[] {
  const keyword = state.search.trim().toLowerCase();
  const list = keyword
    ? state.folders.filter((folder) => folder.name.toLowerCase().includes(keyword))
    : [...state.folders];
  const dir = state.prefs.sort === 'name-desc' ? -1 : 1;
  return list.sort((a, b) => dir * zhCollator.compare(a.name, b.name));
}

function visibleFiles(): MediaFile[] {
  const keyword = state.search.trim().toLowerCase();
  const list = state.files.filter((file) => {
    if (state.kind && previewKindOf(file) !== state.kind) return false;
    if (!state.kind && state.typeFilter !== 'all' && typeGroupOf(file) !== state.typeFilter) {
      return false;
    }
    if (keyword && !file.name.toLowerCase().includes(keyword)) return false;
    return true;
  });

  const sort = state.prefs.sort;
  return list.sort((a, b) => {
    switch (sort) {
      case 'uploaded-asc': {
        const diff = (a.uploaded || '').localeCompare(b.uploaded || '');
        return diff !== 0 ? diff : zhCollator.compare(a.name, b.name);
      }
      case 'name-asc':
        return zhCollator.compare(a.name, b.name);
      case 'name-desc':
        return zhCollator.compare(b.name, a.name);
      case 'type-asc': {
        const gDiff = TYPE_ORDER[typeGroupOf(a)] - TYPE_ORDER[typeGroupOf(b)];
        if (gDiff !== 0) return gDiff;
        const eDiff = extOf(a.name).localeCompare(extOf(b.name));
        if (eDiff !== 0) return eDiff;
        return zhCollator.compare(a.name, b.name);
      }
      case 'size-desc':
        return b.size - a.size || zhCollator.compare(a.name, b.name);
      case 'size-asc':
        return a.size - b.size || zhCollator.compare(a.name, b.name);
      case 'uploaded-desc':
      default: {
        const diff = (b.uploaded || '').localeCompare(a.uploaded || '');
        return diff !== 0 ? diff : zhCollator.compare(a.name, b.name);
      }
    }
  });
}

function selectAllTargets(): string[] {
  const limit = state.mode === 'pick' ? 1 : state.maxSelect;
  const keys = visibleFiles().map((file) => file.key);
  return limit > 0 ? keys.slice(0, limit) : keys;
}

/** 当前这页文件是不是已经全选上了（空目录不算） */
function allSelected(): boolean {
  const target = selectAllTargets();
  return target.length > 0 && target.every((key) => state.selected.includes(key));
}

/**
 * 「全选」按钮的双态
 * ------------------------------------------------------------
 * 它现在是个开关：已经全选上了就换成「取消全选」、底色染成主色 ——
 * 点一下只能选上、再点一下原地不动，那这个按钮就废了一半。
 */
function syncSelectAllUi(): void {
  const button = $<HTMLButtonElement>('[data-media-selectall]');
  if (!button) return;
  const on = allSelected();
  button.setAttribute('aria-pressed', on ? 'true' : 'false');
  button.classList.toggle('btn-pill--active', on);
  const text = button.querySelector<HTMLElement>('span');
  if (text) text.textContent = on ? '取消全选' : '全选';
  button.title = on ? '取消当前目录的全部选中' : '选中当前目录的所有文件';
}

/* ============================================================
   渲染：网格
   ============================================================ */

function renderGrid(): void {
  const grid = $('[data-media-grid]');
  const empty = $('[data-media-empty]');
  const more = $('[data-media-more]');
  if (!grid) return;

  const isList = state.prefs.view === 'list';
  grid.classList.toggle('media-grid--list', isList);
  grid.replaceChildren();

  const folders = visibleFolders();
  const files = visibleFiles();

  for (const folder of folders) grid.append(renderFolderTile(folder.name, folder.prefix, isList));
  files.forEach((file, index) => grid.append(renderFileTile(file, index, isList)));

  const total = folders.length + files.length;
  if (empty) {
    empty.classList.toggle('hidden', total > 0);
    empty.classList.toggle('flex', total === 0);
  }
  const hasFilter = Boolean(state.search.trim() || state.kind || state.typeFilter !== 'all');
  const title = $('[data-media-empty-title]');
  if (title) title.textContent = hasFilter ? '这一页没有匹配的文件' : '这个目录还是空的';

  if (more) {
    more.classList.toggle('hidden', !state.cursor);
    more.classList.toggle('flex', Boolean(state.cursor));
  }

  renderSelection();
}

/**
 * 目录卡片
 * ------------------------------------------------------------
 * 和文件卡片一样是 `figure[role=button]`（不是 <button>）：卡片右上角要塞
 * 重命名 / 删除两个按钮，套在 <button> 里是非法嵌套，点了也没反应。
 * 以前目录卡片只有「点进去」一条路，删目录的入口只在左侧分类栏里
 * （而且只有一级目录、窄屏上那栏整个不显示）—— 所以管理台里基本删不掉。
 * R2 没有真正的目录，删目录就是把这个前缀下的对象一起删，走 Worker 的
 * /api/media/folder/delete；点下去先弹一次确认框。
 */
function renderFolderTile(name: string, prefix: string, isList = false): HTMLElement {
  // list 回来的 prefix 带结尾的 /，改名 / 删除要的是不带 / 的目录名（Worker 会再洗一遍）
  const dir = prefix.replace(/\/+$/, '');
  const tile = h('figure', 'media-folder media-tile text-left');
  tile.tabIndex = 0;
  tile.dataset.folder = dir;
  tile.title = dir;
  tile.setAttribute('role', 'button');
  tile.setAttribute('aria-label', `打开分类 ${name}`);

  const face = h('span', 'media-folder__face');
  face.append(icon('folder'));

  /* 悬浮操作：重命名 / 删除（删除会连同里面的文件一起删，点下去先问一遍） */
  const makeOps = (cls: string) => {
    const ops = h('span', cls);
    ops.append(
      tileOp('rename', 'rename', '重命名分类', () => askRenameFolder(dir)),
      tileOp('delete', 'trash', '删除分类（连同里面的文件）', () => void askDeleteFolder(dir), true),
    );
    return ops;
  };

  if (isList) {
    const info = h('span', 'media-tile__info');
    info.append(
      h('span', 'media-tile__name truncate font-medium text-base-content/80', name),
      h('span', 'media-tile__meta', '文件夹'),
    );
    tile.append(face, info, makeOps('media-tile__row-ops'));
  } else {
    face.append(makeOps('media-tile__ops'));
    tile.append(face, h('span', 'truncate px-0.5 text-[0.6875rem] font-medium text-base-content/70', name));
  }

  const open = (): void => void goTo(dir);
  tile.addEventListener('click', open);
  tile.addEventListener('keydown', (event) => {
    // 卡片里的两个小按钮有自己的键盘处理，别让 Enter 顺带把目录也打开
    if (event.target !== tile) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      open();
    }
  });
  return tile;
}

/**
 * 卡片右上角那颗小圆按钮（文件和目录共用）
 * hover / 聚焦时才浮出来，位置和样式见 media.css 的 .media-tile__ops / .media-op
 */
function tileOp(
  name: string,
  iconName: string,
  label: string,
  handler: () => void,
  danger = false,
): HTMLButtonElement {
  const button = h('button', `media-op${danger ? ' media-op--danger' : ''}`);
  button.type = 'button';
  button.dataset.mediaOp = name;
  button.title = label;
  button.setAttribute('aria-label', label);
  button.append(icon(iconName));
  button.addEventListener('click', (event) => {
    // 别让点击冒到卡片上（卡片自己是「打开目录 / 预览大图」）
    event.stopPropagation();
    handler();
  });
  return button;
}

function renderFileTile(file: MediaFile, fileIndex: number, isList = false): HTMLElement {
  const tile = h('figure', 'media-tile');
  tile.dataset.key = file.key;
  tile.tabIndex = 0;
  tile.setAttribute('role', 'button');
  tile.setAttribute('aria-selected', state.selected.includes(file.key) ? 'true' : 'false');
  const uploadedText = formatUploaded(file.uploaded);
  tile.title = [file.key, formatBytes(file.size), uploadedText].filter(Boolean).join('\n');

  /* --- 缩略图 --- */
  const thumb = h('span', 'media-tile__thumb');
  {
    // 图片直接铺；PDF / 音频 / 视频 / 压缩包这些没有像素的，用现画的文件卡片顶上
    const img = h('img');
    img.src = isImage(file) ? file.url : fileThumbnail(file.name, file.type);
    img.alt = file.name;
    img.loading = 'lazy';
    img.decoding = 'async';
    img.draggable = false;
    thumb.append(img);
  }

  const check = h('span', 'media-tile__check');
  check.append(icon('check'));
  thumb.append(check);

  /* --- 操作按钮：预览 / 复制链接 / 改名 / 删除 --- */
  const makeOps = (cls: string) => {
    const ops = h('span', cls);
    ops.append(
      tileOp('preview', 'zoom', '预览大图', () => openPreview(fileIndex)),
      tileOp('copy', 'link', '复制链接', () => void copyUrls([file.url])),
      tileOp('rename', 'rename', '重命名', () => askRenameFile(file)),
      tileOp('delete', 'trash', '删除', () => void removeFiles([file.key], file.name), true),
    );
    return ops;
  };

  if (isList) {
    const ext = extOf(file.name).toUpperCase() || typeGroupOf(file).toUpperCase();
    const info = h('span', 'media-tile__info');
    const meta = h('span', 'media-tile__meta');
    meta.append(
      h('span', 'media-tile__badge', ext),
      h('span', '', formatBytes(file.size)),
    );
    if (uploadedText) meta.append(h('span', 'media-tile__date', uploadedText));
    info.append(
      h('span', 'media-tile__name truncate font-medium text-base-content/75', file.name),
      meta,
    );
    tile.append(thumb, info, makeOps('media-tile__row-ops'));
  } else {
    thumb.append(makeOps('media-tile__ops'));
    tile.append(
      thumb,
      h('span', 'truncate px-0.5 text-[0.6875rem] font-medium text-base-content/70', file.name),
      h('span', 'px-0.5 text-[0.625rem] text-base-content/40', formatBytes(file.size)),
    );
  }

  tile.addEventListener('click', () => {
    // 图床页平时点图片 = 看大图；开了批量选择才是勾选
    if (state.mode === 'manage' && !state.batch) {
      openPreview(fileIndex);
      return;
    }
    toggleSelect(file.key);
  });
  tile.addEventListener('dblclick', () => {
    // 管理模式下单击已经是预览了，双击没有额外含义
    if (state.mode === 'manage') return;
    // 选图场景双击 = 选中并直接确认
    toggleSelect(file.key, true);
    void confirmPick();
  });
  tile.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (state.mode === 'manage' && !state.batch) {
        openPreview(fileIndex);
        return;
      }
      toggleSelect(file.key);
    }
  });

  return tile;
}

function paintSelection(): void {
  const grid = $('[data-media-grid]');
  if (grid) {
    for (const tile of grid.querySelectorAll<HTMLElement>('.media-tile[data-key]')) {
      const key = tile.dataset.key ?? '';
      tile.setAttribute('aria-selected', state.selected.includes(key) ? 'true' : 'false');
    }
  }
  renderSelection();
}

/* ============================================================
   预览大图
   ============================================================ */

/* ============================================================
   预览：按文件类型换内容
   ============================================================ */

/**
 * 预览器种类
 *   image    图片，能缩放
 *   video    原生播放器
 *   audio    原生播放器 + 卡片
 *   pdf      浏览器自带阅读器（iframe）
 *   markdown 拉文本现场渲染
 *   office   Word/Excel/PPT —— 浏览器不认，交给微软在线预览
 *   card     其余文件只显示画出来的文件卡片
 */
type PreviewKind = 'image' | 'video' | 'audio' | 'pdf' | 'markdown' | 'office' | 'office-frame' | 'card';

let previewKind: PreviewKind = 'image';

/** 当前是不是能缩放的预览（图片 / 文件卡片） */
function zoomablePreview(): boolean {
  return previewKind === 'image' || previewKind === 'card' || previewKind === 'office';
}

const VIDEO_EXT = new Set(['mp4', 'webm', 'mov', 'm4v', 'ogv', 'mkv']);
const AUDIO_EXT = new Set(['mp3', 'm4a', 'wav', 'flac', 'aac', 'ogg', 'opus', 'oga']);
const OFFICE_EXT = new Set(['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp']);

function extOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot === -1 ? '' : name.slice(dot + 1).toLowerCase();
}

function previewKindOf(file: MediaFile): PreviewKind {
  const ext = extOf(file.name);
  const type = (file.type || '').toLowerCase();

  if (isImage(file)) return 'image';
  if (type.startsWith('video/') || VIDEO_EXT.has(ext)) return 'video';
  if (type.startsWith('audio/') || AUDIO_EXT.has(ext)) return 'audio';
  if (type === 'application/pdf' || ext === 'pdf') return 'pdf';
  if (ext === 'md' || ext === 'markdown') return 'markdown';
  if (OFFICE_EXT.has(ext) || /officedocument|msword|ms-excel|ms-powerpoint/.test(type)) {
    return 'office';
  }
  return 'card';
}

/** 只亮一个子视图，其余全收起 */
function showViewer(target: HTMLElement | null): void {  for (const node of document.querySelectorAll<HTMLElement>('[data-media-preview-viewer] > *')) {
    node.classList.add('hidden');
    node.classList.remove('flex');
  }
  if (!target) return;
  target.classList.remove('hidden');
  // 音频卡片是 flex 纵向布局，其余元素不需要
  if (target.hasAttribute('data-media-preview-audio')) target.classList.add('flex');
}

/** 每次换文件自增，回来发现对不上就把结果丢掉（防止慢请求覆盖新内容） */
let markdownToken = 0;

/** 换内容 / 关窗之前，把还在占资源的东西停掉 */
function stopPreviewMedia(): void {
  const video = $<HTMLVideoElement>('[data-media-preview-video]');
  if (video) {
    video.pause();
    video.removeAttribute('src');
    video.load();
  }
  const audio = $<HTMLAudioElement>('[data-media-preview-audio-el]');
  if (audio) {
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
  }
  // iframe 置空才是真的卸载，光删 src 属性有些浏览器会把文档留着
  const frame = $<HTMLIFrameElement>('[data-media-preview-frame]');
  if (frame) frame.src = 'about:blank';

  markdownToken += 1;
  const body = $('[data-media-preview-markdown-body]');
  if (body) body.replaceChildren();
}

/* ---- Markdown：fetch 文本 → marked 渲染 ---- */

/**
 * 取文本。
 * EdgeOne 缓存里早先存下的对象没有 CORS 头，直接 fetch 会被浏览器拦掉，
 * 所以失败以后再加个随机参数逼一次回源 —— 回源的响应是带 CORS 的。
 */
async function fetchText(url: string): Promise<string> {
  try {
    const plain = await fetch(url, { credentials: 'omit' });
    if (plain.ok) return await plain.text();
  } catch {
    /* 大概率是缺 CORS 的老缓存，下面重试 */
  }
  const bust = `${url}${url.includes('?') ? '&' : '?'}v=${Date.now().toString(36)}`;
  const fresh = await fetch(bust, { credentials: 'omit' });
  if (!fresh.ok) throw new ApiError(fresh.status, `读不到文件（HTTP ${fresh.status}）`);
  return await fresh.text();
}

async function loadMarkdown(file: MediaFile): Promise<void> {
  const token = ++markdownToken;
  const body = $<HTMLElement>('[data-media-preview-markdown-body]');
  if (!body) return;

  body.innerHTML = '<p class="text-sm text-base-content/50">正在读取…</p>';
  try {
    const text = await fetchText(file.url);
    if (token !== markdownToken) return;
    // marked 只在真的要看 Markdown 时才拉，平时不进首屏包
    const { marked } = await import('marked');
    if (token !== markdownToken) return;
    body.innerHTML = await marked.parse(text);
  } catch (error) {
    if (token !== markdownToken) return;
    body.innerHTML = '';
    const tip = h(
      'p',
      'text-sm leading-relaxed text-base-content/60',
      error instanceof Error ? error.message : '读取失败',
    );
    body.append(tip);
  }
}

function openPreview(index: number): void {
  const files = visibleFiles();
  if (index < 0 || index >= files.length) return;
  state.previewIndex = index;
  const file = files[index];
  const box = $<HTMLElement>('[data-media-preview]');
  const img = $<HTMLImageElement>('[data-media-preview-img]');
  if (!box || !img) return;

  stopPreviewMedia();
  resetPreviewZoom();

  const kind = previewKindOf(file);
  previewKind = kind;

  const name = $('[data-media-preview-name]');
  const meta = $('[data-media-preview-meta]');
  const zoomLabel = $<HTMLElement>('[data-media-preview-zoom]');
  const officeButton = $<HTMLElement>('[data-media-preview-office]');

  if (name) name.textContent = file.name;
  if (meta) {
    // 不用 MIME 的 subtype：office 那串 vnd.openxmlformats-… 长得离谱，把信息栏撑成两行
    const parts = [formatBytes(file.size), extOf(file.name).toUpperCase(), file.key];
    meta.textContent = parts.filter(Boolean).join(' · ');
  }

  // 百分比按钮只对图片和文件卡片有意义
  const zoomable = kind === 'image' || kind === 'card' || kind === 'office';
  if (zoomLabel) {
    zoomLabel.classList.toggle('hidden', !zoomable);
    zoomLabel.classList.toggle('inline-flex', zoomable);
  }
  if (officeButton) {
    officeButton.classList.toggle('hidden', kind !== 'office');
    officeButton.classList.toggle('inline-flex', kind === 'office');
  }

  switch (kind) {
    case 'image':
      showViewer(img);
      img.classList.remove('is-placeholder');
      img.src = file.url;
      img.alt = file.name;
      break;

    case 'video': {
      const video = $<HTMLVideoElement>('[data-media-preview-video]');
      showViewer(video);
      if (video) video.src = file.url;
      break;
    }

    case 'audio': {
      const card = $<HTMLElement>('[data-media-preview-audio]');
      const art = $<HTMLImageElement>('[data-media-preview-audio-art]');
      const label = $('[data-media-preview-audio-name]');
      const player = $<HTMLAudioElement>('[data-media-preview-audio-el]');
      showViewer(card);
      if (art) art.src = fileThumbnail(file.name, file.type);
      if (label) label.textContent = file.name;
      if (player) player.src = file.url;
      break;
    }

    case 'pdf': {
      const frame = $<HTMLIFrameElement>('[data-media-preview-frame]');
      showViewer(frame);
      if (frame) frame.src = file.url;
      break;
    }

    case 'markdown':
      showViewer($('[data-media-preview-markdown]'));
      void loadMarkdown(file);
      break;

    // office 和其余文件：先摆文件卡片，office 额外给个在线预览按钮
    default:
      showViewer(img);
      img.classList.add('is-placeholder');
      img.src = fileThumbnail(file.name, file.type);
      img.alt = file.name;
      break;
  }

  box.classList.remove('hidden');
  box.classList.add('flex');

  const prev = $<HTMLElement>('[data-media-preview-prev]');
  const next = $<HTMLElement>('[data-media-preview-next]');
  if (prev) prev.style.visibility = index > 0 ? 'visible' : 'hidden';
  if (next) next.style.visibility = index < files.length - 1 ? 'visible' : 'hidden';
}

function closePreview(): void {
  const box = $<HTMLElement>('[data-media-preview]');
  if (box) {
    box.classList.add('hidden');
    box.classList.remove('flex');
  }
  state.previewIndex = -1;
  stopPreviewMedia();
  resetPreviewZoom();
}

function stepPreview(delta: number): void {
  const files = visibleFiles();
  const next = state.previewIndex + delta;
  if (next < 0 || next >= files.length) return;
  openPreview(next);
}

/* ============================================================
   预览缩放：滚轮 / 双指 / 放大后拖动
   ============================================================ */

const ZOOM_MIN = 1;
const ZOOM_MAX = 8;

/** 当前缩放倍数与平移量（屏幕像素） */
let zoomScale = 1;
let zoomX = 0;
let zoomY = 0;

function previewImg(): HTMLImageElement | null {
  return document.querySelector<HTMLImageElement>('[data-media-preview-img]');
}

/**
 * 缩放时把平移量夹在「图片边缘刚好贴住容器」的范围内，
 * 免得放大后一拖就飞到看不见的地方。
 */
function clampZoom(): void {
  const img = previewImg();
  if (!img || zoomScale <= 1) {
    zoomScale = Math.max(ZOOM_MIN, zoomScale);
    zoomX = 0;
    zoomY = 0;
    return;
  }
  // offsetWidth 是布局尺寸，不受 transform 影响，正好当基准用
  const limitX = (img.offsetWidth * (zoomScale - 1)) / 2;
  const limitY = (img.offsetHeight * (zoomScale - 1)) / 2;
  zoomX = Math.min(limitX, Math.max(-limitX, zoomX));
  zoomY = Math.min(limitY, Math.max(-limitY, zoomY));
}

function applyZoom(): void {
  const img = previewImg();
  if (!img) return;
  img.style.transform =
    zoomScale === 1 && !zoomX && !zoomY
      ? ''
      : `translate(${zoomX.toFixed(2)}px, ${zoomY.toFixed(2)}px) scale(${zoomScale.toFixed(3)})`;
  img.classList.toggle('is-zoomed', zoomScale > 1);

  const label = $('[data-media-preview-zoom]');
  if (label) label.textContent = `${Math.round(zoomScale * 100)}%`;
}

function resetPreviewZoom(): void {
  zoomScale = 1;
  zoomX = 0;
  zoomY = 0;
  applyZoom();
}

/**
 * 缩放到指定倍数。
 * 给了 anchor（屏幕坐标）就以它为不动点 —— 鼠标指着哪儿，放大的就是哪儿。
 */
function zoomPreviewTo(nextScale: number, anchor?: { x: number; y: number }): void {
  const img = previewImg();
  if (!img) return;

  const scale = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, nextScale));
  if (Math.abs(scale - zoomScale) < 0.001) return;

  const ratio = scale / zoomScale;
  if (anchor) {
    // 屏幕坐标 = 布局中心 + 平移量 + 局部偏移 × 倍数
    const rect = img.getBoundingClientRect();
    const centreX = rect.left + rect.width / 2 - zoomX;
    const centreY = rect.top + rect.height / 2 - zoomY;
    zoomX = zoomX * ratio + (anchor.x - centreX) * (1 - ratio);
    zoomY = zoomY * ratio + (anchor.y - centreY) * (1 - ratio);
  }

  zoomScale = scale;
  clampZoom();
  applyZoom();
}

function zoomByStep(factor: number, anchor?: { x: number; y: number }): void {
  zoomPreviewTo(zoomScale * factor, anchor);
}

/** 两个触点的距离 / 中点（双指缩放用） */
function touchDistance(touches: TouchList): number {
  const dx = touches[0].clientX - touches[1].clientX;
  const dy = touches[0].clientY - touches[1].clientY;
  return Math.hypot(dx, dy) || 1;
}

function touchMidpoint(touches: TouchList): { x: number; y: number } {
  return {
    x: (touches[0].clientX + touches[1].clientX) / 2,
    y: (touches[0].clientY + touches[1].clientY) / 2,
  };
}

function bindPreviewZoom(): void {
  const box = $('[data-media-preview]');
  const stage = $('[data-media-preview-stage]');
  const img = previewImg();
  if (!box || !stage || !img) return;

  /**
   * 预览层原本在 <main>（z-index: 10 的层叠上下文）里，
   * 再高的 z-index 也顶不过导航栏（50）—— 滚轮在页面顶部会滚到导航上，
   * 页面就跟着动了。挪到 body 底下才能真的盖住一切。
   * 编辑器里的弹窗是 <dialog>（top layer），挪出去反而会沉到它下面，所以不挪。
   */
  if (!box.closest('dialog') && box.parentElement !== document.body) {
    document.body.append(box);
  }

  /* ---- 桌面：滚轮缩放（只动图片，页面不滚） ---- */
  box.addEventListener(
    'wheel',
    (event) => {
      // 图片 / 文件卡片：整层都用来缩放，页面绝不跟着滚
      if (zoomablePreview()) {
        event.preventDefault();
        zoomByStep(event.deltaY < 0 ? 1.15 : 1 / 1.15, { x: event.clientX, y: event.clientY });
        return;
      }
      // 文档类：面板内部自己滚（放行），其余地方照样拦住，页面不动
      const scroller = (event.target as HTMLElement | null)?.closest?.(
        '[data-media-preview-scroll]',
      );
      if (!scroller) event.preventDefault();
    },
    { passive: false },
  );

  /* ---- 桌面：放大后按住拖 ---- */
  let dragging: { x: number; y: number; tx: number; ty: number } | null = null;
  img.addEventListener('pointerdown', (event) => {
    if (zoomScale <= 1 || event.pointerType === 'touch') return;
    dragging = { x: event.clientX, y: event.clientY, tx: zoomX, ty: zoomY };
    img.classList.add('is-dragging');
    img.setPointerCapture(event.pointerId);
  });
  img.addEventListener('pointermove', (event) => {
    if (!dragging) return;
    zoomX = dragging.tx + (event.clientX - dragging.x);
    zoomY = dragging.ty + (event.clientY - dragging.y);
    clampZoom();
    applyZoom();
  });
  const endDrag = (event: PointerEvent): void => {
    if (!dragging) return;
    dragging = null;
    img.classList.remove('is-dragging');
    if (img.hasPointerCapture(event.pointerId)) img.releasePointerCapture(event.pointerId);
  };
  img.addEventListener('pointerup', endDrag);
  img.addEventListener('pointercancel', endDrag);

  /* ---- 双击：1× ↔ 2.5× ---- */
  img.addEventListener('dblclick', (event) => {
    if (zoomScale > 1) {
      resetPreviewZoom();
      return;
    }
    zoomPreviewTo(2.5, { x: event.clientX, y: event.clientY });
  });

  /* ---- 手机：双指缩放 + 放大后单指拖动 ---- */
  let pinch: { distance: number; scale: number } | null = null;
  let pan: { x: number; y: number; tx: number; ty: number } | null = null;

  stage.addEventListener(
    'touchstart',
    (event) => {
      if (event.touches.length === 2) {
        pinch = { distance: touchDistance(event.touches), scale: zoomScale };
        pan = null;
      } else if (event.touches.length === 1 && zoomScale > 1) {
        pan = { x: event.touches[0].clientX, y: event.touches[0].clientY, tx: zoomX, ty: zoomY };
      }
    },
    { passive: true },
  );

  stage.addEventListener(
    'touchmove',
    (event) => {
      if (event.touches.length === 2) {
        if (!pinch) return; // 第二根手指是中途按下来的，这一下不缩放
        event.preventDefault();
        zoomPreviewTo(
          pinch.scale * (touchDistance(event.touches) / pinch.distance),
          touchMidpoint(event.touches),
        );
        return;
      }
      if (event.touches.length === 1 && pan) {
        event.preventDefault();
        zoomX = pan.tx + (event.touches[0].clientX - pan.x);
        zoomY = pan.ty + (event.touches[0].clientY - pan.y);
        clampZoom();
        applyZoom();
      }
    },
    { passive: false },
  );

  const endTouch = (event: TouchEvent): void => {
    if (event.touches.length < 2) pinch = null;
    if (event.touches.length === 0) pan = null;
  };
  stage.addEventListener('touchend', endTouch);
  stage.addEventListener('touchcancel', endTouch);

  /* ---- 状态栏那个百分比：点一下回到 100% ---- */
  $('[data-media-preview-zoom]')?.addEventListener('click', () => resetPreviewZoom());
}

/* ============================================================
   选择
   ============================================================ */

function toggleSelect(key: string, onlyKey = false): void {
  if (onlyKey) {
    state.selected = [key];
    paintSelection();
    return;
  }

  const index = state.selected.indexOf(key);
  if (index !== -1) {
    state.selected.splice(index, 1);
  } else {
    // pick 模式和设了上限的场景：选新的就顶掉最老的
    const limit = state.mode === 'pick' ? 1 : state.maxSelect;
    if (limit > 0 && state.selected.length >= limit) {
      state.selected = limit === 1 ? [key] : [...state.selected.slice(1), key];
    } else {
      state.selected.push(key);
    }
  }
  paintSelection();
}

function selectedFiles(): MediaFile[] {
  return state.selected
    .map((key) => state.files.find((file) => file.key === key))
    .filter((file): file is MediaFile => Boolean(file && (!state.kind || previewKindOf(file) === state.kind)));
}

/* ============================================================
   加载
   ============================================================ */

async function loadListing(options: { append?: boolean } = {}): Promise<void> {
  if (state.loading) return;
  state.loading = true;
  setStatus('读取目录…');
  try {
    const cursor = options.append ? state.cursor ?? undefined : undefined;
    const listing = await listMedia(state.folder, cursor);
    if (options.append) {
      state.files = [...state.files, ...listing.files];
      state.folders = [...state.folders, ...listing.folders];
    } else {
      state.files = listing.files;
      state.folders = listing.folders;
      // 换目录了，之前选中的东西已经不在这里，清掉免得删错
      state.selected = state.selected.filter((key) => state.files.some((file) => file.key === key));
    }
    state.cursor = listing.cursor;
    renderCrumbs();
    renderSide();
    renderGrid();
    setStatus('');
  } catch (error) {
    setStatus('');
    showToast(error instanceof Error ? error.message : '读取图床失败');
  } finally {
    state.loading = false;
  }
}

async function loadStats(): Promise<void> {
  try {
    state.stats = await mediaStats();
  } catch {
    state.stats = null;
  }
  renderUsage();
  renderSide();
}

async function refreshAll(): Promise<void> {
  await Promise.all([loadListing(), loadStats()]);
}

async function goTo(prefix: string): Promise<void> {
  state.folder = prefix.replace(/^\/+|\/+$/g, '');
  state.cursor = null;
  state.search = '';
  const search = $<HTMLInputElement>('[data-media-search]');
  if (search) search.value = '';
  hideInputRow();
  closePreview();
  await loadListing();
}

/* ============================================================
   上传灯箱
   ============================================================ */

function uploaderBox(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-media-uploader]');
}

/** 灯箱盖住了面包屑，所以把「传到哪」写在灯箱里 */
function syncUploaderTarget(): void {
  const node = document.querySelector<HTMLElement>('[data-media-uploader-target]');
  if (node) node.textContent = state.folder ? `${state.folder}/` : '根目录';
}

function setUploaderBusy(busy: boolean): void {
  const box = uploaderBox();
  if (!box) return;
  box.dataset.state = busy ? 'busy' : 'idle';

  const progress = box.querySelector<HTMLElement>('[data-media-uploader-progress]');
  if (progress) progress.hidden = !busy;

  const zone = box.querySelector<HTMLButtonElement>('[data-media-uploader-zone]');
  if (zone) zone.disabled = busy;

  if (!busy) {
    const bar = box.querySelector<HTMLElement>('[data-media-uploader-bar]');
    if (bar) {
      bar.style.width = '0%';
      bar.classList.remove('is-indeterminate');
    }
    const text = box.querySelector<HTMLElement>('[data-media-uploader-text]');
    if (text) text.textContent = '';
  }
}

function openUploader(): void {
  const box = uploaderBox();
  if (!box) {
    // 页面里没装灯箱（老版本标记）→ 退回直接开系统选文件
    $<HTMLInputElement>('[data-media-file-input]')?.click();
    return;
  }

  syncUploaderTarget();
  syncPrefsUi();
  setUploaderBusy(false);
  box.classList.remove('is-drag', 'hidden');
  box.classList.add('flex');
  box.querySelector<HTMLElement>('[data-media-uploader-zone]')?.focus();
}

function closeUploader(): void {
  const box = uploaderBox();
  if (!box) return;
  box.classList.add('hidden');
  box.classList.remove('flex', 'is-drag');
  if (box.dataset.state === 'busy') setUploaderBusy(false);
}

function uploaderOpen(): boolean {
  const box = uploaderBox();
  return Boolean(box && !box.classList.contains('hidden'));
}

/**
 * 上传进度同时喂给两处：
 *   · 工具条状态行（灯箱关掉时唯一的反馈）
 *   · 灯箱里的进度条（灯箱开着时眼睛盯着那儿）
 */
function paintUploadProgress(percents: number[], done: number, total: number, label: string): void {
  const average = percents.length
    ? percents.reduce((sum, value) => sum + value, 0) / percents.length
    : -1;
  const overall = total
    ? Math.min(100, Math.round(((done + Math.max(0, average) / 100) / total) * 100))
    : 0;

  setStatus(`上传中 ${done}/${total} · ${label}`);

  const bar = document.querySelector<HTMLElement>('[data-media-uploader-bar]');
  if (bar) {
    if (average < 0) {
      bar.classList.add('is-indeterminate');
    } else {
      bar.classList.remove('is-indeterminate');
      bar.style.width = `${overall}%`;
    }
  }
  const text = document.querySelector<HTMLElement>('[data-media-uploader-text]');
  if (text) {
    text.textContent = `上传中 ${done}/${total}${average >= 0 ? ` · ${Math.round(overall)}%` : ''}${
      label ? ` · ${label}` : ''
    }`;
  }
}

/* ============================================================
   上传
   ============================================================ */

async function handleFiles(fileList: FileList | File[]): Promise<void> {
  if (state.uploading || state.busy) return;
  const files = Array.from(fileList);
  if (!files.length) return;

  // 整批进同一个目录：当前在子目录就传这里，在根目录就按内容挑 posts / files。
  // 一批文件散到两个目录里对使用者来说太莫名其妙了。
  const hasImage = files.some((file) => file.type.startsWith('image/'));
  const target = state.folder || (hasImage ? 'posts' : 'files');

  state.uploading = true;
  setUploaderBusy(true);
  const uploaded: MediaFile[] = [];
  let finished = 0;

  /**
   * 并发上传。
   * 从国内往 Cloudflare 传是「按连接掐」的（单条 20–30KB/s），
   * 所以 2–3 路一起传能明显缩短一批图的总时间；再多也没用，反而都变慢。
   */
  const CONCURRENCY = Math.min(3, files.length);
  const queue = files.map((file, index) => ({ file, index }));
  const progress = new Map<number, number>();

  const report = (label: string): void => {
    paintUploadProgress([...progress.values()], finished, files.length, label);
  };

  const worker = async (): Promise<void> => {
    for (;;) {
      const task = queue.shift();
      if (!task) return;
      const { file, index } = task;

      const onProgress = (info: UploadProgress): void => {
        progress.set(index, info.percent ?? 0);
        report(file.name);
      };

      try {
        if (state.prefs.compress && file.type.startsWith('image/')) {
          const result = await uploadImage(file, {
            folder: target,
            ...QUALITY_PRESETS[state.prefs.quality],
            onProgress,
          });
          uploaded.push({
            key: result.key,
            name: result.key.split('/').pop() ?? result.key,
            url: result.url,
            size: result.size,
            uploaded: new Date().toISOString(),
            type: result.type,
            width: result.width,
            height: result.height,
          });
          if (result.recompressed) {
            setStatus(`${file.name} · ${describeCompression(result)}`);
          }
        } else {
          const result = await uploadFile(file, { folder: target, onProgress });
          uploaded.push({
            key: result.key,
            name: result.key.split('/').pop() ?? result.key,
            url: result.url,
            size: result.size,
            uploaded: new Date().toISOString(),
            type: result.type,
          });
        }
      } catch (error) {
        showToast(`${file.name}：${error instanceof Error ? error.message : '上传失败'}`);
      } finally {
        finished += 1;
        progress.delete(index);
        report('');
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  } finally {
    state.uploading = false;
    setUploaderBusy(false);
  }

  if (!uploaded.length) {
    setStatus('');
    closeUploader();
    return;
  }

  // 传完自动选中新文件：选图场景直接变成「可以用这张了」
  state.selected = uploaded.map((file) => file.key);
  if (state.folder !== target) {
    // 在根目录传的图跑进了分类里，直接跟过去，别让人对着空目录发呆
    await goTo(target);
    state.selected = uploaded.map((file) => file.key);
    paintSelection();
  } else {
    await refreshAll();
  }
  setStatus(`已上传 ${uploaded.length} 个文件 → ${target}/`);
  showToast(`已上传 ${uploaded.length} 个文件`);
  closeUploader();
}

/* ============================================================
   文件 / 目录操作
   ============================================================ */

function folderOf(key: string): string {
  const index = key.lastIndexOf('/');
  return index === -1 ? '' : key.slice(0, index);
}

function askRenameFile(file: MediaFile): void {
  showInputRow({
    label: '重命名',
    value: file.name,
    submit: async (value) => {
      const next = value.trim().replace(/^\/+/g, '');
      if (!next) throw new Error('文件名不能为空');
      if (next === file.name) {
        hideInputRow();
        return;
      }
      const dir = folderOf(file.key);
      const target = dir ? `${dir}/${next}` : next;
      state.busy = true;
      setStatus('重命名中…');
      try {
        await moveMedia(file.key, target);
        hideInputRow();
        showToast('已重命名');
        await refreshAll();
      } finally {
        state.busy = false;
        setStatus('');
      }
    },
  });
}

function askRenameFolder(prefix: string): void {
  const parent = folderOf(prefix);
  showInputRow({
    label: '重命名分类',
    value: prefix.slice(parent ? parent.length + 1 : 0),
    submit: async (value) => {
      const name = value.trim().replace(/^\/+|\/+$/g, '');
      if (!name) throw new Error('分类名不能为空');
      const target = parent ? `${parent}/${name}` : name;
      if (target === prefix) {
        hideInputRow();
        return;
      }
      state.busy = true;
      setStatus('搬文件中…');
      try {
        const result = await renameFolder(prefix, target);
        hideInputRow();
        showToast(`已改名，搬了 ${result.moved}/${result.total} 个对象`);
        if (state.folder === prefix || state.folder.startsWith(`${prefix}/`)) {
          state.folder = state.folder.replace(prefix, target);
        }
        await refreshAll();
      } finally {
        state.busy = false;
        setStatus('');
      }
    },
  });
}

async function askDeleteFolder(prefix: string): Promise<void> {
  // 一级目录能从用量统计里拿到文件数；子目录拿不到就说得含糊一点，别写「0 个」
  const name = prefix.replace(/\/+$/, '');
  const count = state.stats?.folders.find((folder) => folder.name === name)?.files;
  const what = typeof count === 'number' && count > 0 ? `里面的 ${count} 个文件` : '里面的所有文件';
  const ok = window.confirm(
    `删除分类「${name}」？\n\n` +
      `${what}（含子目录）会一起删掉，不能撤销。\n` +
      `已经引用这些文件的文章会出现裂图。\n\n` +
      `只想清空内容、保留分类的话，进去把文件一个个删掉就行。`,
  );
  if (!ok) return;

  state.busy = true;
  setStatus('删除分类中…');
  try {
    const deleted = await deleteFolder(name);
    showToast(`已删除分类 ${name}（${deleted} 个文件）`);
    if (state.folder === name || state.folder.startsWith(`${name}/`)) {
      state.folder = '';
    }
    await refreshAll();
  } catch (error) {
    showToast(error instanceof Error ? error.message : '删除分类失败');
  } finally {
    state.busy = false;
    setStatus('');
  }
}

async function removeFiles(keys: string[], name: string): Promise<void> {
  const what = keys.length === 1 ? name : `${keys.length} 个文件`;
  const ok = window.confirm(
    `删除${what}？这个操作不能撤销。\n\n注意：已经引用它的文章会出现裂图。`,
  );
  if (!ok) return;

  state.busy = true;
  setStatus('删除中…');
  try {
    const deleted = await deleteMedia(keys);
    state.selected = state.selected.filter((key) => !keys.includes(key));
    closePreview();
    showToast(`已删除 ${deleted} 个文件`);
    await refreshAll();
  } catch (error) {
    showToast(error instanceof Error ? error.message : '删除失败');
  } finally {
    state.busy = false;
    setStatus('');
  }
}

async function copyUrls(urls: string[]): Promise<void> {
  if (!urls.length) return;
  const text = urls.join('\n');
  try {
    await navigator.clipboard.writeText(text);
    showToast(urls.length === 1 ? '链接已复制' : `已复制 ${urls.length} 个链接`);
    return;
  } catch {
    /* 剪贴板被拒（非 https / 用户拒绝）→ 退回老办法 */
  }
  const area = h('textarea');
  area.value = text;
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.append(area);
  area.select();
  try {
    document.execCommand('copy');
    showToast('链接已复制');
  } catch {
    showToast('复制失败，请手动选中链接');
  }
  area.remove();
}

/* ============================================================
   输入行（新建文件夹 / 重命名共用）
   ============================================================ */

interface InputRowOptions {
  label: string;
  value?: string;
  placeholder?: string;
  submit: (value: string) => Promise<void>;
}

let inputRowSubmit: ((value: string) => Promise<void>) | null = null;

function showInputRow(options: InputRowOptions): void {
  const row = $<HTMLFormElement>('[data-media-input-row]');
  const label = $('[data-media-input-label]');
  const field = $<HTMLInputElement>('[data-media-input-field]');
  if (!row || !label || !field) return;

  label.textContent = options.label;
  field.value = options.value ?? '';
  field.placeholder = options.placeholder ?? '';
  row.classList.remove('hidden');
  row.classList.add('flex');

  inputRowSubmit = options.submit;
  field.focus();
  field.select();
}

function hideInputRow(): void {
  const row = $<HTMLFormElement>('[data-media-input-row]');
  const field = $<HTMLInputElement>('[data-media-input-field]');
  if (row) {
    row.classList.add('hidden');
    row.classList.remove('flex');
  }
  if (field) field.value = '';
  inputRowSubmit = null;
}

/* ============================================================
   模式 / 打开 / 关闭
   ============================================================ */

function applyMode(): void {
  const cover = $<HTMLButtonElement>('[data-media-act="cover"]');
  const confirm = $<HTMLButtonElement>('[data-media-act="confirm"]');

  if (confirm) {
    const show = state.mode !== 'manage';
    confirm.classList.toggle('hidden', !show);
    confirm.classList.toggle('inline-flex', show);
    const span = confirm.querySelector('span');
    if (span) span.textContent = state.mode === 'pick' ? '用这张' : '插入正文';
  }
  if (cover) {
    const show = state.mode === 'pick';
    cover.classList.toggle('hidden', !show);
    cover.classList.toggle('inline-flex', show);
  }

  // 「批量选择」只有图床页（manage）才给：选图场景本来就是点一下就选中
  const batchButton = $<HTMLButtonElement>('[data-media-batch]');
  if (batchButton) {
    const show = state.mode === 'manage';
    batchButton.classList.toggle('hidden', !show);
    batchButton.classList.toggle('inline-flex', show);
  }
  if (state.mode !== 'manage') state.batch = false;
  syncBatchUi();
}

/** 批量选择按钮 / 根节点状态 / 全选按钮的显示，统一在这儿对齐 */
function syncBatchUi(): void {
  const root = panel();
  if (root) root.dataset.mediaBatchMode = state.batch ? '1' : '0';

  const button = $<HTMLButtonElement>('[data-media-batch]');
  if (button) {
    button.classList.toggle('btn-pill--active', state.batch);
    button.setAttribute('aria-pressed', state.batch ? 'true' : 'false');
  }

  // 「全选」在批量模式下才有意义；选图场景一直显示
  const selectAll = $<HTMLButtonElement>('[data-media-selectall]');
  if (selectAll) {
    const show = state.mode !== 'manage' || state.batch;
    selectAll.classList.toggle('hidden', !show);
    selectAll.classList.toggle('inline-flex', show);
  }
}

function setBatch(on: boolean): void {
  state.batch = on;
  if (!on) state.selected = [];
  syncBatchUi();
  paintSelection();
}

export async function openMediaDialog(options: MediaDialogOptions = {}): Promise<MediaPick | null> {
  const dialog = document.querySelector<HTMLDialogElement>('[data-media-dialog]');
  if (!dialog) {
    showToast('页面里没有媒体库组件（缺少 <MediaDialog />）');
    return null;
  }

  bindOnce();

  state.mode = options.mode ?? 'manage';
  state.maxSelect = options.maxSelect ?? (state.mode === 'pick' ? 1 : 0);
  state.hint = options.hint ?? '';
  state.kind = options.kind;
  state.typeFilter = 'all';
  state.folder = (options.folder ?? '').replace(/^\/+|\/+$/g, '');
  state.selected = [];
  state.batch = false;
  state.search = '';
  state.cursor = null;
  state.files = [];
  state.folders = [];

  const title = $('[data-media-title]');
  if (title) {
    title.textContent =
      options.title ??
      (state.mode === 'pick' ? '选一张图' : state.mode === 'insert' ? '插入图片 / 文件' : '媒体库');
  }

  const search = $<HTMLInputElement>('[data-media-search]');
  if (search) search.value = '';
  hideInputRow();
  closePreview();
  closeUploader();
  applyMode();
  renderCrumbs();
  renderGrid();
  renderSelection();
  syncPrefsUi();

  if (!dialog.open) dialog.showModal();
  void refreshAll();

  return new Promise<MediaPick | null>((resolve) => {
    settle = resolve;
  });
}

function closeWith(value: MediaPick | null): void {
  // 先把 settle 摘下来再关窗：dialog.close() 会派发 close 事件，
  // 那个监听里还会再看一眼 settle，摘晚了就会先被 resolve 成 null。
  const resolve = settle;
  settle = null;
  const dialog = document.querySelector<HTMLDialogElement>('[data-media-dialog]');
  if (dialog?.open) dialog.close();
  resolve?.(value);
}

async function confirmPick(): Promise<void> {
  const files = selectedFiles();
  if (!files.length) {
    showToast('先选一个文件');
    return;
  }
  closeWith({ files, urls: files.map((file) => file.url), url: files[0].url });
}

/* ============================================================
   事件绑定（只绑一次）
   ============================================================ */

function bindOnce(): void {
  const root = panel();
  if (!root || root.dataset.bound === '1') return;
  root.dataset.bound = '1';

  const dialog = document.querySelector<HTMLDialogElement>('[data-media-dialog]');
  if (dialog && dialog.dataset.bound !== '1') {
    dialog.dataset.bound = '1';
    dialog.addEventListener('close', () => {
      const resolve = settle;
      settle = null;
      resolve?.(null);
    });
    // 点 backdrop 关窗（点在 dialog 元素本身上就是 backdrop）
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) closeWith(null);
    });
    dialog.addEventListener('paste', (event) => {
      const items = event.clipboardData?.items;
      if (!items) return;
      const files: File[] = [];
      for (const item of items) {
        if (item.kind === 'file') {
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      }
      if (files.length) {
        event.preventDefault();
        void handleFiles(files);
      }
    });
  }

  $('[data-media-close]')?.addEventListener('click', () => closeWith(null));

  /* ---- 工具条 ---- */
  $('[data-media-upload]')?.addEventListener('click', () => openUploader());

  // 灯箱里的拖放区：点一下就调系统选文件（本身是 <button>，键盘也能触发）
  $('[data-media-uploader-zone]')?.addEventListener('click', () => {
    $<HTMLInputElement>('[data-media-file-input]')?.click();
  });
  $('[data-media-uploader-close]')?.addEventListener('click', () => closeUploader());

  // 点灯箱的黑色背景关掉（点白色卡片本身不算）
  $('[data-media-uploader]')?.addEventListener('click', (event) => {
    if (event.target === uploaderBox()) closeUploader();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !uploaderOpen()) return;
    closeUploader();
    event.stopPropagation();
  });

  /* ---- 灯箱里的拖拽上传 ---- */
  const uploader = uploaderBox();
  if (uploader) {
    let depth = 0;
    const stop = (event: DragEvent): void => {
      if (!event.dataTransfer?.types.includes('Files')) return;
      event.preventDefault();
      event.stopPropagation();
    };
    const clear = (): void => {
      depth = 0;
      uploader.classList.remove('is-drag');
    };

    uploader.addEventListener('dragenter', (event) => {
      stop(event);
      if (uploader.dataset.state === 'busy') return;
      depth += 1;
      uploader.classList.add('is-drag');
    });
    uploader.addEventListener('dragover', (event) => {
      stop(event);
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    });
    uploader.addEventListener('dragleave', (event) => {
      stop(event);
      depth = Math.max(0, depth - 1);
      if (depth === 0) uploader.classList.remove('is-drag');
    });
    uploader.addEventListener('drop', (event) => {
      stop(event);
      clear();
      if (uploader.dataset.state === 'busy') return;
      const files = event.dataTransfer?.files;
      if (files?.length) void handleFiles(files);
    });
  }

  $('[data-media-file-input]')?.addEventListener('change', (event) => {
    const input = event.target as HTMLInputElement;
    if (input.files?.length) void handleFiles(input.files);
    input.value = '';
  });

  $('[data-media-newfolder]')?.addEventListener('click', () => {
    showInputRow({
      label: '新建文件夹',
      placeholder: '例如 gallery（建子目录就写 gallery/2026）',
      submit: async (value) => {
        const name = value.trim().replace(/^\/+|\/+$/g, '');
        if (!name) throw new Error('文件夹名不能为空');
        const target = state.folder ? `${state.folder}/${name}` : name;
        state.busy = true;
        try {
          await createFolder(target);
          hideInputRow();
          showToast(`已创建 ${target}/`);
          await refreshAll();
        } finally {
          state.busy = false;
        }
      },
    });
  });

  $('[data-media-refresh]')?.addEventListener('click', () => void refreshAll());

  $('[data-media-batch]')?.addEventListener('click', () => setBatch(!state.batch));

  /* ---- 全选 / 取消全选（同一个按钮，按当前是否已经全选上切换） ---- */
  $('[data-media-selectall]')?.addEventListener('click', () => {
    state.selected = allSelected() ? [] : selectAllTargets();
    paintSelection();
  });

  $('[data-media-search]')?.addEventListener('input', (event) => {
    state.search = (event.target as HTMLInputElement).value;
    renderGrid();
  });

  $('[data-media-type-filter]')?.addEventListener('change', (event) => {
    const val = (event.target as HTMLSelectElement).value as TypeFilter;
    state.typeFilter = val;
    renderGrid();
  });

  $('[data-media-sort]')?.addEventListener('change', (event) => {
    const val = (event.target as HTMLSelectElement).value as SortKey;
    if (SORT_KEYS.has(val)) {
      state.prefs.sort = val;
      writePrefs(state.prefs);
      renderGrid();
    }
  });

  $('[data-media-view]')?.addEventListener('click', () => {
    state.prefs.view = state.prefs.view === 'list' ? 'grid' : 'list';
    writePrefs(state.prefs);
    syncViewUi();
    renderGrid();
  });

  $('[data-media-loadmore]')?.addEventListener('click', () => void loadListing({ append: true }));

  /* ---- 上传选项 ---- */
  $('[data-media-compress]')?.addEventListener('change', (event) => {
    state.prefs.compress = (event.target as HTMLInputElement).checked;
    writePrefs(state.prefs);
    syncQualityUi();
  });

  $('[data-media-quality]')?.addEventListener('change', (event) => {
    const value = (event.target as HTMLSelectElement).value as QualityKey;
    if (value in QUALITY_PRESETS) {
      state.prefs.quality = value;
      writePrefs(state.prefs);
    }
  });

  /* ---- 输入行 ---- */
  const inputRow = $<HTMLFormElement>('[data-media-input-row]');
  const inputField = $<HTMLInputElement>('[data-media-input-field]');
  inputRow?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!inputRowSubmit || !inputField) return;
    try {
      await inputRowSubmit(inputField.value);
    } catch (error) {
      showToast(error instanceof Error ? error.message : '操作失败');
    }
  });
  inputField?.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      hideInputRow();
    }
  });
  $('[data-media-input-cancel]')?.addEventListener('click', () => hideInputRow());

  /* ---- 底栏动作 ---- */
  $('[data-media-act="copy"]')?.addEventListener('click', () => {
    void copyUrls(selectedFiles().map((file) => file.url));
  });
  $('[data-media-act="delete"]')?.addEventListener('click', () => {
    const files = selectedFiles();
    if (files.length) void removeFiles(files.map((file) => file.key), files[0].name);
  });
  $('[data-media-act="cover"]')?.addEventListener('click', () => void confirmPick());
  $('[data-media-act="confirm"]')?.addEventListener('click', () => void confirmPick());

  /* ---- 预览 ---- */
  $('[data-media-preview-close]')?.addEventListener('click', () => closePreview());
  $('[data-media-preview-prev]')?.addEventListener('click', () => stepPreview(-1));
  $('[data-media-preview-next]')?.addEventListener('click', () => stepPreview(1));
  $('[data-media-preview-copy]')?.addEventListener('click', () => {
    const file = visibleFiles()[state.previewIndex];
    if (file) void copyUrls([file.url]);
  });
  $('[data-media-preview-open]')?.addEventListener('click', () => {
    const file = visibleFiles()[state.previewIndex];
    if (file) window.open(file.url, '_blank', 'noopener');
  });

  // Office 文档：点了才去拉微软的在线阅读器（浏览器自己不会解析 docx/xlsx/pptx）
  $('[data-media-preview-office]')?.addEventListener('click', () => {
    const file = visibleFiles()[state.previewIndex];
    const frame = $<HTMLIFrameElement>('[data-media-preview-frame]');
    if (!file || !frame) return;
    previewKind = 'office-frame';
    frame.src = `https://view.officeapps.live.com/op/embed.aspx?src=${encodeURIComponent(file.url)}`;
    showViewer(frame);
    const label = $('[data-media-preview-zoom]');
    if (label) {
      label.classList.add('hidden');
      label.classList.remove('inline-flex');
    }
    setStatus('正在打开 Office 在线预览…');
  });
  $('[data-media-preview]')?.addEventListener('click', (event) => {
    if (event.target === $('[data-media-preview]')) closePreview();
  });
  bindPreviewZoom();

  document.addEventListener('keydown', (event) => {
    if (state.previewIndex < 0) return;
    if (event.key === 'Escape') {
      closePreview();
      event.stopPropagation();
    } else if (event.key === 'ArrowLeft') {
      stepPreview(-1);
    } else if (event.key === 'ArrowRight') {
      stepPreview(1);
    } else if (event.key === '+' || event.key === '=') {
      event.preventDefault();
      zoomByStep(1.3);
    } else if (event.key === '-' || event.key === '_') {
      event.preventDefault();
      zoomByStep(1 / 1.3);
    } else if (event.key === '0') {
      resetPreviewZoom();
    }
  });

  /* ---- 拖放上传 ---- */
  const drop = $('[data-media-drop]');
  if (drop) {
    let depth = 0;
    const stop = (event: DragEvent): void => {
      event.preventDefault();
      event.stopPropagation();
    };
    drop.addEventListener('dragenter', (event) => {
      stop(event);
      depth += 1;
      drop.classList.add('is-drag');
    });
    drop.addEventListener('dragover', (event) => {
      stop(event);
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    });
    drop.addEventListener('dragleave', (event) => {
      stop(event);
      depth = Math.max(0, depth - 1);
      if (depth === 0) drop.classList.remove('is-drag');
    });
    drop.addEventListener('drop', (event) => {
      stop(event);
      depth = 0;
      drop.classList.remove('is-drag');
      const files = event.dataTransfer?.files;
      if (files?.length) void handleFiles(files);
    });
  }
}

function syncQualityUi(): void {
  const wrap = $('[data-media-quality-wrap]');
  if (wrap) {
    wrap.classList.toggle('hidden', !state.prefs.compress);
    wrap.classList.toggle('flex', state.prefs.compress);
  }
}

function syncViewUi(): void {
  const isList = state.prefs.view === 'list';
  const btn = $<HTMLButtonElement>('[data-media-view]');
  const label = $('[data-media-view-label]');
  const listIcon = $('[data-media-view-icon="list"]');
  const gridIcon = $('[data-media-view-icon="grid"]');
  if (label) label.textContent = isList ? '网格' : '列表';
  if (listIcon) listIcon.classList.toggle('hidden', isList);
  if (gridIcon) gridIcon.classList.toggle('hidden', !isList);
  if (btn) {
    btn.title = isList ? '切回网格视图' : '切换为列表视图';
    btn.setAttribute('aria-pressed', isList ? 'true' : 'false');
  }
}

/** 把记住的上传选项与查看方式写回控件 */
function syncPrefsUi(): void {
  const compressBox = $<HTMLInputElement>('[data-media-compress]');
  if (compressBox) compressBox.checked = state.prefs.compress;
  const qualitySelect = $<HTMLSelectElement>('[data-media-quality]');
  if (qualitySelect) qualitySelect.value = state.prefs.quality;
  const sortSelect = $<HTMLSelectElement>('[data-media-sort]');
  if (sortSelect) sortSelect.value = state.prefs.sort;
  const typeSelect = $<HTMLSelectElement>('[data-media-type-filter]');
  if (typeSelect) {
    typeSelect.value = state.typeFilter;
    typeSelect.classList.toggle('hidden', Boolean(state.kind));
  }
  syncViewUi();
  syncQualityUi();
}

/* ============================================================
   独立管理页（/media/）的入口
   ============================================================ */

/**
 * 初始化独立管理页。
 * 没登录 / 不是站长 → 只显示授权提示，一个请求都不发。
 */
export function initMediaPage(): void {
  const gate = document.querySelector<HTMLElement>('[data-media-gate]');
  const body = document.querySelector<HTMLElement>('[data-media-page]');
  const login = document.querySelector<HTMLElement>('[data-media-login]');

  const render = (): void => {
    const session = getEditSession();
    const ready = Boolean(session);
    if (gate) gate.classList.toggle('hidden', ready);
    if (gate) gate.classList.toggle('flex', !ready);
    if (body) body.classList.toggle('hidden', !ready);
    if (body) body.classList.toggle('flex', ready);
    if (login && session) {
      login.textContent = `已授权：${session.login}`;
    }
    if (ready && body && body.dataset.loaded !== '1') {
      body.dataset.loaded = '1';
      bindOnce();
      applyMode();
      closeUploader();
      syncPrefsUi();
      renderCrumbs();
      void refreshAll();
    }
  };

  render();

  if (login) {
    login.addEventListener('click', async () => {
      // 注意：openEditLogin 里是同步的 window.open，
      // 前面绝不能有 await（动态 import 也算）——否则会丢掉用户手势，弹窗被浏览器拦掉。
      try {
        await openEditLogin();
        render();
      } catch (error) {
        showToast(error instanceof Error ? error.message : '授权失败');
      }
    });
  }
}

/* ============================================================
   给编辑器用的小工具
   ============================================================ */

/** 把一组文件变成 Markdown 插图（图片）或链接（其它） */
export function mediaMarkdown(files: MediaFile[]): string {
  return files
    .map((file) => {
      const isImg =
        (file.type || '').startsWith('image/') ||
        /\.(webp|jpe?g|png|gif|avif|svg)$/i.test(file.name);
      const alt = file.name.replace(/\.[^.]+$/, '');
      return isImg ? `![${alt}](${file.url})` : `[${file.name}](${file.url})`;
    })
    .join('\n\n');
}

export { mediaUrl };
