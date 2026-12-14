/**
 * 音乐页交互
 * ============================================================
 * 只做五件事：
 *   ① 把播放器状态画到唱机 / 控制条上（数据在 scripts/player.ts）
 *   ② 渲染播放列表（多歌单切换 + 搜索 + 悬停预览封面）
 *   ③ 解析并滚动歌词（时间轴跟随 + 拖拽跳转 + 点亮当前句）
 *   ④ 从封面里取色，喂给整块毛玻璃
 *   ⑤ 全屏播放、歌词页与播放列表
 * ============================================================
 */

import { onBeforeSwap, onPageLoad } from './pageload';
import { applyCoverPalette } from './cover-palette';
import { bindScrubber, clamp01 } from './scrub';
import { getSession } from '../utils/site';
import { bindHeart, requireLikes } from './music-likes';
import { bindSongActions } from './song-actions';
import { parseLyrics } from '../utils/lyrics';
import { attachWordTimings, highlightWords, type LyricLine, type WordTimings } from './lyric-words';
import {
  applyResumeHint,
  cycleMode,
  dismissResumeHint,
  formatTime,
  getState,
  likedSongs,
  next,
  playSong,
  prev,
  seek,
  setPlaylist,
  setVolume,
  subscribe,
  toggle,
  toggleMute,
  type PlayerSnapshot,
  type PlayerSong,
} from './player';

const MODE_META = {
  list: { selector: '.mp-mode-list', label: '列表循环' },
  one: { selector: '.mp-mode-one', label: '单曲循环' },
  shuffle: { selector: '.mp-mode-shuffle', label: '随机播放' },
} as const;

/* ---------------- 模块状态 ---------------- */

let root: HTMLElement | null = null;
let stage: HTMLElement | null = null;
let spin: HTMLElement | null = null;
let listEl: HTMLElement | null = null;
let playlistsEl: HTMLElement | null = null;
let filterInput: HTMLInputElement | null = null;
let tabsEl: HTMLElement | null = null;

let lyricsBox: HTMLElement | null = null;
let lyricsViewport: HTMLElement | null = null;
let lyricsInner: HTMLElement | null = null;
let jumpBtn: HTMLButtonElement | null = null;
let jumpLabel: HTMLElement | null = null;
let followBtn: HTMLButtonElement | null = null;
let bgLayers: Array<HTMLElement | null> = [null, null];

/** 全屏播放页那条 3 行歌词预览（一列迷你歌词 + 自己的位移） */
let lyricBarEl: HTMLElement | null = null;
let barViewport: HTMLElement | null = null;
let barInner: HTMLElement | null = null;
let barEls: HTMLElement[] = [];
let barTextEls: HTMLElement[] = [];
let barShift = 0;

/* ---- 全屏歌词预览条横向滚动（长句跟随逐字或时间进度滑动，不再截断成省略号） ---- */
let barScrollIndex = -1;
let barScrollContainerW = 0;
let barScrollMax = 0;
let barScrollX = 0;
let barWordMetrics: Array<{ left: number; width: number }> | null = null;

/* ---- 全屏：0 正常 / 1 全屏播放 / 2 全屏歌词 / 3 纯歌词 ---- */
type FsStage = 0 | 1 | 2 | 3;
type FsMode = 'none' | 'web' | 'native';
let fsStage: FsStage = 0;
let fsMode: FsMode = 'none';
let fsPrevView: 'list' | 'lyrics' = 'list';
let fsScroll: { x: number; y: number } | null = null;
let sheet: HTMLDialogElement | null = null;

let unsubscribe: (() => void) | null = null;
let globalBound = false;

let currentView: 'list' | 'lyrics' = 'list';
let activeFilter = '';
let onlyLiked = false;
let renderHeart: (() => void) | undefined;
let listKey = '';
let scrubbing = false;

/* ---- 进度条历史播放位置气泡 ---- */
let historyMarkEl: HTMLElement | null = null;
let historyTipEl: HTMLElement | null = null;
let historyTimeEl: HTMLElement | null = null;
let historyTipTimer = 0;
let historyTipHovered = false;
let historyTipKey = '';
let historyTipRatio = 0;
const HISTORY_TIP_MS = 8000;

/** 歌词：按歌曲 id 存原始文本（来自页面那份带歌词的 payload） */
const lyricsBySong = new Map<string, string>();
let timingUrls: Record<string, string> = {};
let timingRequest: AbortController | null = null;
let wordHighlight: ReturnType<typeof highlightWords> = null;

let lyricLines: LyricLine[] = [];
let lyricEls: HTMLElement[] = [];
/** 每一句在 inner 坐标系里的纵向中心，换行 / 换字号后重算 */
let lyricCenters: number[] = [];
let lyricActive = -1;
let activeEl: HTMLElement | null = null;
let lyricsForSong: string | null = null;

/* ---- 滚动：只记「整块该挪到哪」，句子各自的错峰归位在 moveBlock 里做 ---- */
let shift = 0;
let frameRaf = 0;
let lastFrame = 0;
/** 上一帧看到的播放时间：用来认出「不是唱过去的，是跳过去的」 */
let lastTick = -1;
/** 相邻两帧播放时间差超过这么多秒 = 跳转（拖进度条 / 快进 / 切后台回来），不是正常播放 */
const SEEK_JUMP = 1.5;

/* ---- 手动拖拽 ---- */
let manual = false;
let focusIndex = 0;
let dragPointer: number | null = null;
let dragArmed = false;
let dragActive = false;
let dragStartY = 0;
let dragStartX = 0;
let dragOrigin = 0;
/** 按下的时刻：短促 + 位移小的一律算「点」，不算拖 */
let dragStartAt = 0;

/** 走这么多像素才算真的在拖歌词（触屏点一下常会带几像素滑动，别当成拖） */
const DRAG_START = 12;
/** 位移小于这个、用时又短 —— 一律当「点」 */
const TAP_SLOP = 24;
const TAP_MS = 700;

/** 拖完不操作的话，过一会儿自己回到正在唱的那句 */
let manualTimer = 0;
const MANUAL_HOLD = 5200;

/* ---- 字号 ---- */
const LYRIC_SIZES = [1.35, 1.6, 1.875, 2.2, 2.6];
const LYRIC_SIZE_KEY = 'melodyxz-lyric-size';
let sizeIndex = 2;

/** 页面是不是还挂在文档里（换页之后旧引用就不该再响应全局事件） */
function isMounted(): boolean {
  return Boolean(root && document.contains(root));
}

/* ---------------- 数据 ---------------- */

function readPageData(): void {
  if (lyricsBySong.size) return;
  const node = document.getElementById('music-page-data');
  if (!node) return;
  try {
    const parsed = JSON.parse(node.textContent || '{}') as {
      timingUrls?: Record<string, string>;
      playlists?: Array<{ songs?: Array<{ id?: string; lyrics?: string }> }>;
    };
    timingUrls = parsed.timingUrls ?? {};
    for (const playlist of parsed.playlists ?? []) {
      for (const song of playlist.songs ?? []) {
        if (song?.id && song.lyrics) lyricsBySong.set(song.id, song.lyrics);
      }
    }
  } catch {
    /* 数据坏了就当作没有歌词 */
  }
}

function q<T extends Element>(selector: string): T | null {
  return root ? root.querySelector<T>(selector) : null;
}

/* ---------------- 封面取色 → 毛玻璃底色 ---------------- */

/* 取色逻辑在 scripts/cover-palette.ts —— 左下角迷你小窗用的是同一份，
   两边玻璃才会是同一个颜色。 */
let lastCover = '';

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/* ---------------- 渲染 ---------------- */

/** 两张模糊封面叠着淡入淡出，换歌时底色不会「啪」地跳一下 */
let bgFlip = false;
function crossfadeBackdrop(url: string): void {
  const [a, b] = bgLayers;
  if (!a || !b) return;
  bgFlip = !bgFlip;
  const nextLayer = bgFlip ? b : a;
  const prevLayer = bgFlip ? a : b;
  nextLayer.style.backgroundImage = url ? `url("${url}")` : '';
  nextLayer.classList.toggle('is-on', Boolean(url));
  prevLayer.classList.remove('is-on');
}

function renderCovers(song: PlayerSong | null, playlistCover?: string): void {
  if (!root) return;
  const url = song?.cover || playlistCover || '';
  root.toggleAttribute('data-mu-has-cover', Boolean(url));
  if (url) root.style.setProperty('--cover', `url("${url}")`);
  else root.style.removeProperty('--cover');

  if (url !== lastCover) {
    lastCover = url;
    crossfadeBackdrop(url);
    applyCoverPalette(root, url);
  }
}

function renderProgress(state: PlayerSnapshot): void {
  if (scrubbing) return;

  const duration = state.duration || 0;
  const ratio = duration > 0 ? clamp01(state.currentTime / duration) : 0;
  const pct = `${Math.round(ratio * 1000) / 10}%`;

  const track = q<HTMLElement>('[data-mu-seek]');
  if (track) track.style.setProperty('--val', pct);

  const current = q<HTMLElement>('[data-mu-current]');
  if (current) current.textContent = formatTime(state.currentTime);

  const total = q<HTMLElement>('[data-mu-total]');
  if (total) total.textContent = formatTime(duration);
}

function clearHistoryTipTimer(): void {
  window.clearTimeout(historyTipTimer);
  historyTipTimer = 0;
}

function scheduleHistoryTipHide(ms = HISTORY_TIP_MS): void {
  clearHistoryTipTimer();
  if (historyTipHovered) return;
  historyTipTimer = window.setTimeout(() => {
    historyTipTimer = 0;
    if (!isMounted() || historyTipHovered) return;
    dismissResumeHint();
  }, ms);
}

function positionHistoryTip(ratio = historyTipRatio): void {
  const track = q<HTMLElement>('[data-mu-seek]');
  if (!track || !historyTipEl || historyTipEl.hidden) return;
  const trackW = track.clientWidth;
  const tipW = historyTipEl.offsetWidth;
  if (!trackW || !tipW) return;

  const rawX = clamp01(ratio) * trackW;
  const half = tipW / 2;
  const minCenter = Math.min(half, trackW / 2);
  const maxCenter = Math.max(minCenter, trackW - half);
  const centerX = clamp(rawX, minCenter, maxCenter);
  const arrowX = clamp(rawX - (centerX - half), 14, Math.max(14, tipW - 14));

  historyTipEl.style.setProperty('--tip-x', `${centerX.toFixed(1)}px`);
  historyTipEl.style.setProperty('--arrow-x', `${arrowX.toFixed(1)}px`);
}

function renderHistoryHint(state: PlayerSnapshot): void {
  const track = q<HTMLElement>('[data-mu-seek]');
  if (!track || !historyMarkEl || !historyTipEl) return;

  const hint = state.resumeHint && state.resumeHint.songId === state.songId ? state.resumeHint : null;
  const duration = state.duration || 0;
  const valid = Boolean(hint && duration > 0 && hint.time > 0 && hint.time < duration);

  if (!valid || !hint) {
    historyMarkEl.hidden = true;
    historyTipEl.hidden = true;
    historyTipKey = '';
    clearHistoryTipTimer();
    return;
  }

  const ratio = clamp01(hint.time / duration);
  historyTipRatio = ratio;
  track.style.setProperty('--history-pos', `${(ratio * 100).toFixed(2)}%`);
  if (historyTimeEl) historyTimeEl.textContent = formatTime(hint.time);

  const key = `${hint.songId}:${Math.round(hint.time)}`;
  historyMarkEl.hidden = false;
  historyTipEl.hidden = false;
  positionHistoryTip(ratio);

  if (key !== historyTipKey) {
    historyTipKey = key;
    scheduleHistoryTipHide();
  }
}

function renderControls(state: PlayerSnapshot): void {
  const modeBtn = q<HTMLElement>('[data-mu-mode]');
  if (modeBtn) {
    for (const [key, value] of Object.entries(MODE_META)) {
      q<HTMLElement>(value.selector)?.classList.toggle('is-shown', key === state.mode);
    }
    const label = MODE_META[state.mode].label;
    modeBtn.title = `播放模式：${label}`;
    modeBtn.setAttribute('aria-label', `播放模式：${label}`);
  }

  const silent = state.muted || state.volume === 0;
  q<HTMLElement>('[data-mu-mute]')?.classList.toggle('is-on', silent);
  q<HTMLElement>('.mp-vol-on')?.classList.toggle('is-shown', !silent);
  q<HTMLElement>('.mp-vol-off')?.classList.toggle('is-shown', silent);

  const volPct = `${Math.round((silent ? 0 : state.volume) * 100)}%`;
  q<HTMLElement>('[data-mu-volume]')?.style.setProperty('--val', volPct);
  const volFill = q<HTMLElement>('[data-mu-volume-fill]');
  if (volFill) volFill.style.width = volPct;
}

function renderNowPlaying(state: PlayerSnapshot): void {
  const title = q<HTMLElement>('[data-mu-title]');
  const songTitle = state.song?.title ?? '挑一首歌开始';
  if (title) title.textContent = songTitle;
  const lyricsTitle = q<HTMLElement>('[data-mu-lyrics-title]');
  if (lyricsTitle) lyricsTitle.textContent = songTitle;

  const artist = q<HTMLElement>('[data-mu-artist]');
  if (artist) artist.textContent = state.song?.artist ?? '';

  const album = q<HTMLElement>('[data-mu-album]');
  if (album) {
    const value = state.song?.album ?? '';
    album.textContent = value;
    album.hidden = !value;
  }

  renderHeart?.();
  const download = q<HTMLElement>('.mu-tools [data-action="download"]');
  if (download) download.hidden = !state.song?.downloadable;

  stage?.classList.toggle('is-playing', state.playing);
  root?.classList.toggle('is-playing', state.playing);
}

function renderPlaylists(state: PlayerSnapshot): void {
  if (!playlistsEl) return;
  if (state.playlists.length <= 1) {
    playlistsEl.hidden = true;
    playlistsEl.innerHTML = '';
    return;
  }
  playlistsEl.hidden = false;
  playlistsEl.innerHTML = state.playlists
    .map(
      (playlist) => `
        <button type="button" class="mu-playlist${playlist.id === state.playlistId ? ' is-active' : ''}" data-playlist="${escapeAttr(playlist.id)}">
          <span>${escapeHtml(playlist.name)}</span>
          <span class="mu-playlist__count">${playlist.songs.length}</span>
        </button>`,
    )
    .join('');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeAttr(value: string): string {
  return escapeHtml(value).replace(/'/g, '&#39;');
}

function renderList(state: PlayerSnapshot): void {
  if (!listEl) return;
  if (onlyLiked && !getSession()) onlyLiked = false;
  q('[data-mu-liked]')?.setAttribute('aria-pressed', String(onlyLiked));
  const songs = onlyLiked ? likedSongs() : state.playlist?.songs ?? [];
  const keyword = activeFilter.trim().toLowerCase();
  const visible = keyword
    ? songs.filter((song) =>
        `${song.title} ${song.artist} ${song.album ?? ''}`.toLowerCase().includes(keyword),
      )
    : songs;

  for (const count of root?.querySelectorAll('[data-mu-count]') ?? []) {
    count.textContent = String(visible.length);
  }
  const key = JSON.stringify([state.playlistId, keyword, onlyLiked && songs.map((song) => song.id)]);
  if (key === listKey) {
    // 只是换了当前播放的歌：更新高亮就行，别整块重画（避免打断悬停预览）
    for (const row of listEl.querySelectorAll<HTMLElement>('[data-song]')) {
      const active = row.dataset.song === state.songId;
      row.classList.toggle('is-active', active);
      if (active) row.setAttribute('aria-current', 'true');
      else row.removeAttribute('aria-current');
    }
    return;
  }
  listKey = key;

  if (!visible.length) {
    listEl.innerHTML = '<div class="mu-empty">' +
      (onlyLiked && !songs.length ? '还没有喜欢的歌，点一下播放器的爱心试试' : '没有匹配的歌') + '</div>';
    return;
  }

  listEl.innerHTML = visible
    .map((song, index) => {
      const active = song.id === state.songId;
      const cover = song.cover
        ? `<img src="${escapeAttr(song.cover)}" alt="" loading="lazy" decoding="async">`
        : '<svg class="h-4 w-4 text-base-content/30" viewBox="0 0 24 24" fill="currentColor"><path d="M12 3a9 9 0 100 18 9 9 0 000-18zm0 2.2a6.8 6.8 0 110 13.6 6.8 6.8 0 010-13.6zM12 9.4a2.6 2.6 0 100 5.2 2.6 2.6 0 000-5.2z"/></svg>';

      return `
        <button type="button" class="mu-song${active ? ' is-active' : ''}" data-song="${escapeAttr(song.id)}"${active ? ' aria-current="true"' : ''}${song.cover ? ` data-cover="${escapeAttr(song.cover)}"` : ''}>
          <span class="mu-song__index">
            <span class="mu-song__num">${index + 1}</span>
            <svg class="mu-song__current" aria-hidden="true" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z" /></svg>
          </span>
          <span class="mu-song__cover">${cover}</span>
          <span class="mu-song__body">
            <span class="mu-song__title" title="${escapeAttr(song.title)}"><span>${escapeHtml(song.title)}</span></span>
            <span class="mu-song__artist">${escapeHtml(song.artist)}</span>
          </span>
          <span class="mu-song__time">${song.duration ? formatTime(song.duration) : '--:--'}</span>
        </button>`;
    })
    .join('');
  updateSongTitles();
}

const portraitPhone = () => window.matchMedia('(max-width: 767px) and (orientation: portrait)').matches;
const desktopPlayer = window.matchMedia('(min-width: 1024px)');
const portrait = window.matchMedia('(orientation: portrait)');

function updateSongTitles(): void {
  if (!listEl?.clientWidth || !portraitPhone()) return;
  const titles = Array.from(listEl.querySelectorAll<HTMLElement>('.mu-song__title'));
  const distances = titles.map((title) => (title.firstElementChild?.scrollWidth ?? 0) - title.clientWidth);
  titles.forEach((title, index) => {
    const distance = distances[index] ?? 0;
    title.classList.toggle('is-overflowing', distance > 1);
    if (distance > 1) {
      title.style.setProperty('--title-shift', `${-distance}px`);
      title.style.setProperty('--title-duration', `${Math.max(2.2, distance / 32 + 1)}s`);
    }
  });
}

/* ---------------- 歌词 ---------------- */

function lyricInner({ text, translations = [] }: LyricLine): string {
  return (
    `<span class="mu-lyric__row">${escapeHtml(text || '♪')}</span>` +
    translations.map((line) => `<span class="mu-lyric__row mu-lyric__row--tr">${escapeHtml(line)}</span>`).join('')
  );
}

/* ---- 几何 ---- */

function measureLyrics(): void {
  lyricCenters = lyricEls.map((el) => el.offsetTop + el.offsetHeight / 2);
}

/** 让第 index 句停在视口正中间需要的位移 */
function centreShift(index: number): number {
  const height = lyricsViewport?.clientHeight ?? 0;
  const centre = lyricCenters[index];
  if (!height || centre === undefined || !Number.isFinite(centre)) return 0;
  return Math.round(height / 2 - centre);
}

/** 当前应该跟着谁：手动拖拽时跟焦点句，否则跟正在唱的那句（没开始就第一句） */
function followIndex(): number {
  if (manual) return focusIndex;
  if (lyricActive >= 0) return lyricActive;
  return focusIndex >= 0 ? focusIndex : 0;
}

function applyShift(): void {
  if (!lyricsInner) return;
  if (lyricsBox?.classList.contains('is-plain')) {
    lyricsInner.style.transform = 'none';
    return;
  }
  lyricsInner.style.transform = `translate3d(0, ${shift.toFixed(2)}px, 0)`;
  updateJumpPill();
}

/**
 * 位移方式。
 * `auto` —— 按跨度自己挑：正常播放一句一句往上挪时走错峰；
 * `glide` —— 这一趟是「跳」过去的（点 / 拖进度条、跳到这句、快进），
 *           不管距离多小都走丝滑滑行，绝不错峰（好几屏的位移套错峰会像被甩出去）。
 */
type MoveMode = 'auto' | 'glide';

function realign(animate: boolean, mode: MoveMode = 'auto'): void {
  measureLyrics();
  moveBlock(centreShift(followIndex()), animate, mode);
}

/* ---- 丝滑滑行：跨度好几屏的位移不走错峰，整块按缓动曲线滑过去 ----
   拖进度条、点「跳到这句」跳到很远的地方时，要挪的距离可能有好几屏：
   硬跳会「嗖」一下闪过去，硬套错峰又会像被一把甩出去。
   这里改成容器自己带一条「两端慢、中间快」的曲线滑到位，
   眼睛能顺着看清最后落在哪一句。大歌词和竖屏那条预览共用这一套。 */

interface Glide {
  raf: number;
  active: boolean;
  /** 正在滑向哪儿：同一个目标就别重开（每帧重开会原地打转） */
  target: number;
}

const lyricGlide: Glide = { raf: 0, active: false, target: 0 };
const barGlide: Glide = { raf: 0, active: false, target: 0 };

/** 缓动曲线：两端慢、中间快（ease-in-out-cubic），t ∈ [0, 1] */
function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
}

function stopGlide(glide: Glide): void {
  if (glide.raf) cancelAnimationFrame(glide.raf);
  glide.raf = 0;
  glide.active = false;
}

function stopGlides(): void {
  stopGlide(lyricGlide);
  stopGlide(barGlide);
}

/** 正在滑向同一处 —— 这趟不用重开 */
function glidingTo(glide: Glide, target: number): boolean {
  return glide.active && Math.abs(glide.target - target) < 0.5;
}

/** 距离越远走得越久，但封在 420~1100ms：再远也不至于等半天 */
function glideDuration(distance: number): number {
  return Math.round(clamp(Math.abs(distance) * 1.35, 420, 1100));
}

function glideShift(glide: Glide, from: number, to: number, commit: (value: number) => void): void {
  stopGlide(glide);
  if (!isMounted()) {
    commit(to);
    return;
  }

  const ms = glideDuration(to - from);
  const startedAt = performance.now();
  glide.active = true;
  glide.target = to;

  const step = (): void => {
    if (!glide.active || !isMounted()) {
      stopGlide(glide);
      return;
    }
    const t = Math.min(1, (performance.now() - startedAt) / ms);
    commit(from + (to - from) * easeInOutCubic(t));
    if (t >= 1) {
      commit(to);
      stopGlide(glide);
      return;
    }
    glide.raf = requestAnimationFrame(step);
  };
  glide.raf = requestAnimationFrame(step);
}

/** 拖动进度条松手后：歌词跟着换到「新位置」—— 这是跳，一律滑行，不走错峰 */
function settleAfterSeek(): void {
  if (!isMounted()) return;
  if (currentView === 'lyrics' || fsStage >= 2) realign(true, 'glide');
  if (fsStage === 1) {
    syncLyricBar(true, 'glide');
    syncBarScroll(getState().currentTime, true);
  }
}

/* ---- 位移：容器 + 错峰归位 ----
   整块用容器的一个 transform 挪到位（拖动时一次写入，最省）；
   换句时每行先被「按在原地」，再按离当前句的距离依次出发归零，
   看上去就是一句跟着一句滑上去，而不是整块弹一下。
   大歌词和竖屏那条 3 行预览用的是同一套，参数只是各自的节点和视口。 */

/** 清掉行内位移 / 延迟，并把这一帧的过渡关掉，避免「归零」也被动画走一遍 */
function clearLineStagger(inner: HTMLElement | null, els: HTMLElement[]): void {
  if (!inner) return;
  inner.classList.add('is-instant');
  for (const el of els) {
    el.style.transform = '';
    el.style.removeProperty('--mu-line-delay');
  }
  void inner.offsetHeight;
  inner.classList.remove('is-instant');
}

/**
 * 容器已经挪到位了，这里让每一句「先留在原地、再按离当前句越远出发越晚」归零。
 * @param delta 整块刚挪的距离（px）
 * @param anchor 当前句的下标（错峰以它为圆心）
 */
function staggerLines(
  inner: HTMLElement | null,
  els: HTMLElement[],
  viewportHeight: number,
  delta: number,
  anchor: number,
): void {
  if (!inner || !els.length) return;

  const lineHeight = els[0]?.offsetHeight || 60;
  const maxLines = Math.max(4, Math.ceil(viewportHeight / lineHeight / 2) + 3);
  const offset = `translate3d(0, ${(-delta).toFixed(2)}px, 0)`;

  // 第一步：关掉过渡，把离得近的句子反向推到「原地不动」的位置。
  // （不能直接推，--mu-line-delay 会让这一步也变成延迟动画，就白推了）
  inner.classList.add('is-instant');
  for (let i = 0; i < els.length; i += 1) {
    const el = els[i]!;
    if (Math.abs(i - anchor) >= maxLines) {
      el.style.transform = '';
      el.style.removeProperty('--mu-line-delay');
      continue;
    }
    el.style.setProperty('--mu-line-delay', '0s');
    el.style.transform = offset;
  }
  void inner.offsetHeight; // 让「原地不动」先落地
  inner.classList.remove('is-instant');

  // 第二步：开过渡，按「离当前句越远出发越晚」收回去
  for (let i = 0; i < els.length; i += 1) {
    const el = els[i]!;
    if (!el.style.transform) continue;
    el.style.setProperty('--mu-line-delay', `${Math.abs(i - anchor) * 26}ms`);
    el.style.transform = 'translate3d(0, 0px, 0)';
  }
}

function resetLineOffset(): void {
  clearLineStagger(lyricsInner, lyricEls);
}

/**
 * 整块挪到 next。
 * @param mode `glide`：这次是跳过来的，不管距离多小都滑过去（不走错峰）
 */
function moveBlock(next: number, animate: boolean, mode: MoveMode = 'auto'): void {
  const delta = next - shift;
  // 没挪：如果正有一趟滑行朝这儿走，就让它自己走完
  if (Math.abs(delta) < 0.5) return;

  const hasLines = Boolean(lyricsInner && lyricEls.length);
  const viewportHeight = lyricsViewport?.clientHeight || 600;

  // ① 瞬移：首次渲染 / resize / 换字号 —— 这一帧不允许任何动画
  if (!animate) {
    stopGlide(lyricGlide);
    shift = next;
    applyShift();
    if (hasLines) resetLineOffset();
    return;
  }

  // ② 整块带缓动曲线滑过去，三种情况：
  //    · mode==='glide'：点 / 拖进度条跳过来的，跳多远都滑
  //    · 跨度太大（一屏多）：错峰只适合「一句一句往上挪」，套错峰会像被甩出去
  //    · 上一趟滑行还没滑完：半路改成错峰会被甩一下，让它接着滑
  const jumpLimit = Math.max(280, viewportHeight * 1.15);
  const glideIt = mode === 'glide' || lyricGlide.active || Math.abs(delta) > jumpLimit;
  if (glideIt) {
    if (glidingTo(lyricGlide, next)) return;
    // 行内那一套反向位移先作废，这一趟只让容器动
    if (hasLines && lyricEls.some((el) => Boolean(el.style.transform))) resetLineOffset();
    glideShift(lyricGlide, shift, next, (value) => {
      shift = value;
      applyShift();
    });
    return;
  }

  // ③ 正常播放往下唱：容器一次性挪到位，每一句再按离当前句的远近依次归零
  stopGlide(lyricGlide);
  shift = next;
  applyShift();

  if (!hasLines) return;
  staggerLines(
    lyricsInner,
    lyricEls,
    viewportHeight,
    delta,
    lyricActive >= 0 ? lyricActive : focusIndex,
  );
}

/* ---- 点亮当前句 ---- */

function setActive(index: number, mode: MoveMode = 'auto'): void {
  wordHighlight?.clear();
  wordHighlight = null;
  if (activeEl) activeEl.classList.remove('is-active');

  lyricActive = index;
  activeEl = index >= 0 ? lyricEls[index] ?? null : null;

  for (let i = 0; i < lyricEls.length; i += 1) {
    lyricEls[i]!.classList.toggle('is-past', index >= 0 && i < index);
  }

  if (activeEl) activeEl.classList.add('is-active');

  // 拖进度条的那几帧先按兵不动：位置等松手后统一滑过去（见 settleAfterSeek）
  if (!scrubbing) syncLyricBar(true, mode);

  // 高亮句字重会变，行高跟着动：重新量一遍再决定滚到哪
  if (manual) updateJumpPill();
  else if (!scrubbing && currentView === 'lyrics') realign(true, mode);
}

/**
 * 按播放时间决定谁是「正在唱的那句」。
 * 换句时更新排版，句内只同步正在唱的字词。
 * @param mode 'glide' 表示这次换句是「跳」出来的（快进 / 拖迷你进度条），走滑行
 */
function syncActive(time: number, mode: MoveMode = 'auto'): void {
  if (!lyricEls.length) return;

  let active = -1;
  for (let i = 0; i < lyricLines.length; i += 1) {
    const line = lyricLines[i]!;
    // 普通 LRC 保留原来的提前量。逐字句按实际起点切换，避免截断上句尾音。
    const lead = line.words || lyricLines[i - 1]?.words ? 0 : 0.12;
    if (line.time !== null && line.time <= time + lead) active = i;
  }

  if (active !== lyricActive) setActive(active, mode);
  // 时间轴可能在这句播放途中才加载完。
  if (!wordHighlight && activeEl && lyricLines[active]?.words) {
    wordHighlight = highlightWords(
      lyricLines[active]!,
      activeEl.querySelector('.mu-lyric__row'),
      barTextEls[active],
    );
    if (fsStage === 1 && !desktopPlayer.matches) measureBarScroll();
  }
  wordHighlight?.sync(time);
  if (fsStage === 1 && !desktopPlayer.matches && !scrubbing) {
    syncBarScroll(time, mode === 'glide');
  }
}

/* ---- 全屏播放页：歌名下方的那 3 行歌词 ----
   它其实就是一列迷你歌词：整首词都渲染进一个 3 行高的视口，
   换句时容器一次性挪到位、每一行再按错峰归零 —— 跟大歌词同一套手感。 */

/** 一句歌词在预览条里只留原文（双语的译文不占地方） */
function barText(index: number): string {
  return lyricLines[index]?.text ?? '';
}

/**
 * 让第 index 句停在预览条里的位置。
 * 不是正中间 —— 往上抬半行，这样下面能多露一句「还没唱到的」，跟着唱更顺手。
 */
function barCentreShift(index: number): number {
  const height = barViewport?.clientHeight ?? 0;
  const el = barEls[index];
  if (!height || !el) return 0;
  const bias = Math.round((el.offsetHeight || 26) * 0.5);
  return Math.round(height / 2 - bias - (el.offsetTop + el.offsetHeight / 2));
}

function applyBarShift(): void {
  if (barInner) barInner.style.transform = `translate3d(0, ${barShift.toFixed(2)}px, 0)`;
}

function resetBarScroll(index?: number): void {
  const targetIndex = index ?? barScrollIndex;
  if (targetIndex >= 0) {
    const lineEl = barEls[targetIndex];
    const textEl = barTextEls[targetIndex];
    lineEl?.classList.remove('is-overflowing', 'has-fade-left', 'has-fade-right');
    if (textEl) textEl.style.transform = '';
  }
  barScrollIndex = -1;
  barScrollContainerW = 0;
  barScrollMax = 0;
  barScrollX = 0;
  barWordMetrics = null;
}

/** 测量当前激活行在预览条里是否超长；超长时缓存字词位置，供每帧零回流横向滚动。 */
function measureBarScroll(): void {
  if (fsStage !== 1 || desktopPlayer.matches || lyricActive < 0) return;
  const lineEl = barEls[lyricActive];
  const textEl = barTextEls[lyricActive];
  if (!lineEl || !textEl) return;

  if (barScrollIndex !== lyricActive && barScrollIndex >= 0) {
    resetBarScroll(barScrollIndex);
  }

  const containerW = lineEl.clientWidth;
  if (!containerW) return;

  const overflow = Math.max(0, textEl.scrollWidth - containerW);
  const overflowing = overflow > 2;
  lineEl.classList.toggle('is-overflowing', overflowing);

  barScrollIndex = lyricActive;
  barScrollContainerW = containerW;
  barScrollMax = overflowing ? overflow : 0;

  if (!overflowing) {
    barScrollX = 0;
    barWordMetrics = null;
    textEl.style.transform = '';
    lineEl.classList.remove('has-fade-left', 'has-fade-right');
    return;
  }

  // 切到 inline-block 后用实际渲染宽再校验一次，并缓存每个逐字 span 的偏移
  const realOverflow = Math.max(0, textEl.scrollWidth - containerW);
  barScrollMax = realOverflow > 2 ? realOverflow : 0;
  const spans = wordHighlight?.spansFor(textEl) ?? null;
  barWordMetrics = spans?.length
    ? spans.map((span) => ({ left: span.offsetLeft, width: span.offsetWidth }))
    : null;
}

function syncBarScroll(time: number, instant = false): void {
  if (fsStage !== 1 || desktopPlayer.matches || lyricActive < 0) return;

  const lineChanged = barScrollIndex !== lyricActive;
  if (lineChanged || (barScrollContainerW === 0 && (barViewport?.clientWidth ?? 0) > 0)) {
    measureBarScroll();
  }
  if (barScrollMax <= 0) return;

  const lineEl = barEls[lyricActive];
  const textEl = barTextEls[lyricActive];
  const line = lyricLines[lyricActive];
  if (!lineEl || !textEl || !line) return;

  let targetX = 0;
  if (line.words && barWordMetrics && barWordMetrics.length === line.words.length) {
    const ms = time * 1000;
    let headX = 0;
    for (let i = 0; i < line.words.length; i += 1) {
      const [, start, end] = line.words[i]!;
      const metric = barWordMetrics[i]!;
      if (ms < start) break;
      if (ms >= end) {
        headX = metric.left + metric.width;
      } else {
        const frac = (ms - start) / Math.max(1, end - start);
        headX = metric.left + metric.width * frac;
        break;
      }
    }
    targetX = clamp(headX - barScrollContainerW * 0.46, 0, barScrollMax);
  } else {
    const start = line.time ?? 0;
    let end = getState().duration || start + 6;
    for (let i = lyricActive + 1; i < lyricLines.length; i += 1) {
      if (lyricLines[i]!.time !== null) {
        end = lyricLines[i]!.time!;
        break;
      }
    }
    const lineDur = Math.max(0.8, end - start);
    const holdIn = Math.min(0.65, lineDur * 0.14);
    const scrollSpan = Math.max(0.5, Math.min(lineDur * 0.76, Math.max(2.2, barScrollMax / 38 + 1.1)));
    targetX = barScrollMax * clamp01((time - start - holdIn) / scrollSpan);
  }

  if (instant || lineChanged) {
    barScrollX = targetX;
  } else {
    const diff = targetX - barScrollX;
    barScrollX = Math.abs(diff) < 0.25 ? targetX : barScrollX + diff * 0.18;
  }

  textEl.style.transform = `translate3d(${-barScrollX.toFixed(2)}px, 0, 0)`;
  lineEl.classList.toggle('has-fade-left', barScrollX > 2);
  lineEl.classList.toggle('has-fade-right', barScrollX < barScrollMax - 2);
}

function markBarActive(index: number): void {
  if (barScrollIndex >= 0 && barScrollIndex !== index) resetBarScroll(barScrollIndex);
  for (let i = 0; i < barEls.length; i += 1) {
    barEls[i]!.classList.toggle('is-active', i === index);
    barEls[i]!.classList.toggle('is-past', index >= 0 && i < index);
  }
}

/** 换歌：整条重画 */
function renderLyricBar(): void {
  if (!lyricBarEl || !barInner) return;

  resetBarScroll();
  const has = lyricLines.length > 0;
  lyricBarEl.classList.toggle('is-empty', !has);
  if (!has) {
    barInner.innerHTML = '';
    barEls = [];
    barTextEls = [];
    barShift = 0;
    return;
  }

  barInner.innerHTML = lyricLines
    .map(
      (_line, index) =>
        `<span class="mu-bar-line" data-bl="${index}"><span class="mu-bar-line__text">${escapeHtml(barText(index) || '♪')}</span></span>`,
    )
    .join('');
  barEls = Array.from(barInner.querySelectorAll<HTMLElement>('[data-bl]'));
  barTextEls = Array.from(barInner.querySelectorAll<HTMLElement>('.mu-bar-line__text'));

  markBarActive(lyricActive);
  measureBarScroll();
  barShift = barCentreShift(lyricActive >= 0 ? lyricActive : 0);
  applyBarShift();
  clearLineStagger(barInner, barEls);
}

/** 换句 / 重新布局：跟大歌词一样，正常播放错峰挪一格，跳转过来的走滑行 */
function syncLyricBar(animate: boolean, mode: MoveMode = 'auto'): void {
  if (!barInner || !barEls.length) return;

  markBarActive(lyricActive);
  measureBarScroll();

  const next = barCentreShift(lyricActive >= 0 ? lyricActive : 0);
  const delta = next - barShift;
  if (Math.abs(delta) < 0.5) return;

  // 布局刚变 / 跳转 / 跳了很远：不做错峰，交给滑行
  const jumpLimit = Math.max(120, (barViewport?.clientHeight ?? 90) * 4);
  const glideIt = animate && (mode === 'glide' || barGlide.active || Math.abs(delta) > jumpLimit);

  if (!animate || glideIt) {
    if (glideIt && glidingTo(barGlide, next)) return;
    clearLineStagger(barInner, barEls);
    if (glideIt) {
      glideShift(barGlide, barShift, next, (value) => {
        barShift = value;
        applyBarShift();
      });
      return;
    }
    stopGlide(barGlide);
    barShift = next;
    applyBarShift();
    return;
  }

  stopGlide(barGlide);
  barShift = next;
  applyBarShift();

  staggerLines(
    barInner,
    barEls,
    barViewport?.clientHeight ?? 90,
    delta,
    lyricActive >= 0 ? lyricActive : 0,
  );
}

/* ---- 拖拽 / 跳转 ---- */

function clampShift(value: number): number {
  const height = lyricsViewport?.clientHeight ?? 0;
  if (!height || !lyricCenters.length) return value;
  const first = lyricCenters[0] ?? 0;
  const last = lyricCenters[lyricCenters.length - 1] ?? first;
  const slack = height * 0.3;
  const edgeA = height / 2 - first + slack;
  const edgeB = height / 2 - last - slack;
  const lo = Math.min(edgeA, edgeB);
  const hi = Math.max(edgeA, edgeB);
  return Math.max(lo, Math.min(hi, value));
}

function nearestLineIndex(): number {
  const height = lyricsViewport?.clientHeight ?? 0;
  if (!height || !lyricCenters.length) return lyricActive >= 0 ? lyricActive : 0;
  const centre = height / 2 - shift;
  let best = 0;
  let bestDist = Number.POSITIVE_INFINITY;
  for (let i = 0; i < lyricCenters.length; i += 1) {
    const dist = Math.abs((lyricCenters[i] ?? 0) - centre);
    if (dist < bestDist) {
      bestDist = dist;
      best = i;
    }
  }
  return best;
}

function setManual(value: boolean): void {
  if (manual === value) {
    if (!value) updateJumpPill();
    return;
  }
  manual = value;
  lyricsBox?.classList.toggle('is-manual', value);
  if (followBtn) followBtn.hidden = !value;
  if (!value) window.clearTimeout(manualTimer);

  if (!value) {
    lyricEls[focusIndex]?.classList.remove('is-focus');
    focusIndex = lyricActive >= 0 ? lyricActive : 0;
  }
  updateJumpPill();
}

/** 拖完不操作就自己回到正在唱的那句（点过「跳到这句」或「回到当前」就不用等） */
function armManualTimer(): void {
  window.clearTimeout(manualTimer);
  manualTimer = window.setTimeout(() => {
    if (!manual || !isMounted()) return;
    setManual(false);
    realign(true);
  }, MANUAL_HOLD);
}

function enterManual(index: number): void {
  for (const el of lyricsInner?.querySelectorAll<HTMLElement>('.is-focus, .is-hover') ?? []) {
    el.classList.remove('is-focus', 'is-hover');
  }
  manual = true;
  lyricsBox?.classList.add('is-manual');
  if (followBtn) followBtn.hidden = false;

  focusIndex = index;
  lyricEls[index]?.classList.add('is-focus');
  moveBlock(centreShift(index), true);
  updateJumpPill();
  armManualTimer();
}

/** 浮在右侧的「跳到这句」按钮：位置跟着句子走，字号跟着拖拽实时更新 */
function updateJumpPill(): void {
  if (!jumpBtn) return;

  const index = manual ? focusIndex : -1;
  const line = index >= 0 ? lyricLines[index] : undefined;
  const show = Boolean(line && line.time !== null && index !== lyricActive);

  jumpBtn.hidden = !show;
  if (!show) return;

  const centre = lyricCenters[index] ?? 0;
  jumpBtn.style.setProperty('--jump-top', `${Math.round(centre + shift)}px`);
  if (jumpLabel) jumpLabel.textContent = `跳到 ${formatTime(line!.time ?? 0)}`;
}

function jumpToLine(index: number): void {
  const line = lyricLines[index];
  if (!line || line.time === null) return;
  setManual(false);
  seek(line.time);
  lyricActive = -1;
  // 「跳到这句」是跳，不是唱到：走滑行
  moveBlock(centreShift(index), true, 'glide');
  updateJumpPill();
}

function bindLyricsDrag(): void {
  const viewport = lyricsViewport;
  if (!viewport) return;

  viewport.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    // 先记起点，走够 DRAG_START 才算拖。
    dragArmed = true;
    dragActive = false;
    dragPointer = event.pointerId;
    dragStartY = event.clientY;
    dragStartX = event.clientX;
    dragStartAt = performance.now();
    dragOrigin = shift;
    window.clearTimeout(manualTimer);
  });

  viewport.addEventListener('pointermove', (event) => {
    if (!dragArmed || event.pointerId !== dragPointer) return;

    const dy = event.clientY - dragStartY;
    if (!dragActive) {
      if (Math.abs(dy) < DRAG_START) return;
      // 明显是横着划的，不当拖拽
      if (Math.abs(event.clientX - dragStartX) > Math.abs(dy) * 1.6) return;
      dragActive = true;
      viewport.setPointerCapture(event.pointerId);
      lyricsBox?.classList.add('is-dragging');
      // 手动了：正在跑的滑行 / 错峰全作废，位置由手指说了算
      stopGlides();
      resetLineOffset();
    }

    shift = clampShift(dragOrigin + dy);
    applyShift();

    // 拖到哪句就点亮哪句，松手才「着陆」
    const index = nearestLineIndex();
    if (index !== focusIndex) {
      lyricEls[focusIndex]?.classList.remove('is-hover');
      focusIndex = index;
      lyricEls[index]?.classList.add('is-hover');
    }
    updateJumpPill();
  });

  const finish = (event: PointerEvent): void => {
    if (event.pointerId !== dragPointer) return;

    // 允许轻触带一点位移，排除横划以及浏览器取消的手势。
    const travel = Math.hypot(event.clientX - dragStartX, event.clientY - dragStartY);
    const quick = performance.now() - dragStartAt < TAP_MS;
    const isTap = event.type === 'pointerup' && travel < TAP_SLOP && (!dragActive || quick);

    const wasDrag = dragActive;
    dragArmed = false;
    dragActive = false;
    dragPointer = null;

    if (viewport.hasPointerCapture(event.pointerId)) {
      viewport.releasePointerCapture(event.pointerId);
    }
    lyricsBox?.classList.remove('is-dragging');

    if (isTap) {
      // 被当成拖拽抖了两下：位置悄悄归位，别留在半路上
      if (wasDrag) {
        for (const el of lyricsInner?.querySelectorAll<HTMLElement>('.is-hover') ?? []) {
          el.classList.remove('is-hover');
        }
        realign(true);
      }
      if (fsStage === 2) leaveLyricsFullscreen();
      return;
    }

    if (!wasDrag) return;
    for (const el of lyricsInner?.querySelectorAll<HTMLElement>('.is-hover') ?? []) {
      el.classList.remove('is-hover');
    }
    enterManual(nearestLineIndex());
  };

  viewport.addEventListener('pointerup', finish);
  viewport.addEventListener('pointercancel', finish);
}

/* ---- 渲染 / 排版 ---- */

async function loadWordTimings(url: string, lines: LyricLine[]): Promise<void> {
  const request = new AbortController();
  timingRequest = request;
  try {
    const response = await fetch(url, { signal: request.signal });
    if (!response.ok) return;
    const timings: WordTimings = await response.json();
    if (request.signal.aborted || lines !== lyricLines || !isMounted()) return;
    attachWordTimings(lines, timings);
    lines.forEach((line, index) => {
      if (line.words) lyricEls[index]!.dataset.time = String(line.time);
    });
    if (!dragActive && !scrubbing) syncActive(getState().currentTime);
  } catch {
    // 切歌、离线或文件缺失时继续使用原 LRC。
  } finally {
    if (timingRequest === request) timingRequest = null;
  }
}

function renderLyrics(song: PlayerSong | null): void {
  if (!lyricsInner) return;

  timingRequest?.abort();
  stopGlides();
  // 换歌了：上一首的时间留在 lastTick 里，会被当成「跳转」，先清掉
  lastTick = -1;
  lyricsForSong = song?.id ?? null;
  lyricLines = [];
  lyricEls = [];
  lyricCenters = [];
  lyricActive = -1;
  activeEl = null;
  wordHighlight = null;
  setManual(false);
  focusIndex = 0;

  const raw = song ? lyricsBySong.get(song.id) ?? song.lyrics ?? '' : '';
  const parsed = parseLyrics(raw);

  if (!parsed.lines.length) {
    lyricsInner.innerHTML = `
      <div class="mu-lyrics__empty">
        <svg class="h-7 w-7 opacity-40" viewBox="0 0 24 24" fill="currentColor"><path d="M9 18.5a2.5 2.5 0 11-2.5-2.5c.17 0 .34.02.5.05V6.2l10-2.2v9.5a2.5 2.5 0 11-2.5-2.5c.17 0 .34.02.5.05V7.2l-5 1.1v10.2z"/></svg>
        <span>这首歌还没有歌词<br>在「站点配置 → 音乐库」里可以贴上 LRC 或上传 .lrc 文件</span>
      </div>`;
    lyricsBox?.classList.remove('is-plain');
    shift = 0;
    applyShift();
    if (jumpBtn) jumpBtn.hidden = true;
    renderLyricBar();
    return;
  }

  lyricLines = parsed.lines;
  const url = song && timingUrls[song.id];
  if (url && parsed.synced) void loadWordTimings(url, lyricLines);

  // 句子本身不再是按钮：点它不跳，只有右侧「跳到这句」才跳
  lyricsInner.innerHTML = parsed.lines
    .map((line, index) => {
      const timeAttr = line.time !== null ? ` data-time="${line.time}"` : '';
      return `<span class="mu-lyric"${timeAttr} data-line="${index}">${lyricInner(line)}</span>`;
    })
    .join('');

  lyricEls = Array.from(lyricsInner.querySelectorAll<HTMLElement>('[data-line]'));

  // 没有时间轴 → 让歌词区可以自由滚动，不做自动跟随
  lyricsBox?.classList.toggle('is-plain', !parsed.synced);

  // 新歌默认把第一句摆到正中间
  measureLyrics();
  shift = centreShift(0);
  applyShift();
  resetLineOffset();
  updateJumpPill();
  renderLyricBar();
}

/** 现在有没有「活着的歌词」需要逐帧盯时间轴：右侧歌词视图，或全屏播放页的预览条 */
function lyricsLive(): boolean {
  return currentView === 'lyrics' || fsStage === 1;
}

function syncFrameLoop(): void {
  if (!isMounted()) {
    stopFrameLoop();
    return;
  }
  if (lyricsLive()) startFrameLoop();
  else stopFrameLoop();
}

function startFrameLoop(): void {
  if (frameRaf) return;
  lastFrame = 0;
  frameRaf = requestAnimationFrame(frame);
}

function stopFrameLoop(): void {
  if (!frameRaf) return;
  cancelAnimationFrame(frameRaf);
  frameRaf = 0;
}

function frame(): void {
  frameRaf = requestAnimationFrame(frame);
  if (!isMounted() || !lyricsLive()) {
    stopFrameLoop();
    return;
  }

  const state = getState();

  /* 每一帧都记一遍播放时间：两帧之间时间突然跳了一大截，说明这不是唱过去的，
     而是跳过去的（拖进度条、按左右键快进、切后台回来）—— 这种位移走滑行。 */
  const jumped = lastTick >= 0 && Math.abs(state.currentTime - lastTick) > SEEK_JUMP;
  lastTick = state.currentTime;

  if (dragActive) return;
  if (!scrubbing) syncActive(state.currentTime, jumped ? 'glide' : 'auto');
}

/* ---------------- 字号 ---------------- */

function applyLyricSize(persist: boolean): void {
  const size = LYRIC_SIZES[clamp(sizeIndex, 0, LYRIC_SIZES.length - 1)] ?? 1.875;
  root?.style.setProperty('--mu-lyric-size', `${size}rem`);
  if (persist) {
    try {
      localStorage.setItem(LYRIC_SIZE_KEY, String(sizeIndex));
    } catch {
      /* 隐私模式 */
    }
  }
  if (currentView === 'lyrics') requestAnimationFrame(() => realign(false));
}

function readLyricSize(): void {
  try {
    const raw = localStorage.getItem(LYRIC_SIZE_KEY);
    const value = raw === null ? NaN : Number(raw);
    if (Number.isFinite(value)) sizeIndex = clamp(value, 0, LYRIC_SIZES.length - 1);
  } catch {
    /* 读不到就用默认 */
  }
  applyLyricSize(false);
}

/* ---------------- 视图切换 ---------------- */

function switchView(view: 'list' | 'lyrics'): void {
  currentView = view;
  if (tabsEl) tabsEl.style.setProperty('--tab-index', view === 'lyrics' ? '1' : '0');

  for (const tab of root?.querySelectorAll<HTMLElement>('[data-mu-tab]') ?? []) {
    const isActive = tab.dataset.muTab === view;
    tab.classList.toggle('is-active', isActive);
    tab.setAttribute('aria-selected', isActive ? 'true' : 'false');
  }

  for (const panel of root?.querySelectorAll<HTMLElement>('[data-mu-view]') ?? []) {
    panel.hidden = fsStage === 0 && panel.dataset.muView !== view;
  }

  if (view === 'lyrics') {
    // 隐藏时高度都是 0，显示出来这一帧才量得到真正的行高
    requestAnimationFrame(() => {
      realign(false);
      syncActive(getState().currentTime);
    });
  }
  if (view === 'list') updateSongTitles();

  syncFrameLoop();
}

/* ---------------- 全屏 ---------------- */

type FullscreenDocument = Document & {
  webkitFullscreenElement?: Element | null;
  webkitFullscreenEnabled?: boolean;
  webkitExitFullscreen?: () => Promise<void> | void;
};
type FullscreenElement = HTMLElement & {
  webkitRequestFullscreen?: () => Promise<void> | void;
};

function getNativeFullscreenElement(): Element | null {
  const doc = document as FullscreenDocument;
  return doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
}

function supportsNativeFullscreen(): boolean {
  const doc = document as FullscreenDocument;
  const el = root as FullscreenElement | null;
  const enabled = doc.fullscreenEnabled ?? doc.webkitFullscreenEnabled;
  if (enabled === false) return false;
  return Boolean(el && (el.requestFullscreen || el.webkitRequestFullscreen));
}

function syncFullscreenButtons(): void {
  const webBtn = q<HTMLButtonElement>('[data-mu-fs="web"]');
  const nativeBtn = q<HTMLButtonElement>('[data-mu-fs="native"]');
  const nativeSupported = supportsNativeFullscreen();
  const isWeb = fsStage > 0 && fsMode === 'web';
  const isNative = fsStage > 0 && fsMode === 'native';

  if (webBtn) {
    webBtn.classList.toggle('is-on', isWeb);
    webBtn.setAttribute('aria-pressed', String(isWeb));
    const label = isWeb ? '退出网页全屏' : isNative ? '切换为网页全屏' : '网页全屏';
    webBtn.title = label;
    webBtn.setAttribute('aria-label', label);
  }
  if (nativeBtn) {
    nativeBtn.hidden = !nativeSupported;
    nativeBtn.classList.toggle('is-on', isNative);
    nativeBtn.setAttribute('aria-pressed', String(isNative));
    const label = isNative ? '退出原生全屏' : isWeb ? '切换为原生全屏' : '原生全屏';
    nativeBtn.title = label;
    nativeBtn.setAttribute('aria-label', label);
  }
}

async function requestNativeFullscreen(): Promise<boolean> {
  const el = root as FullscreenElement | null;
  if (!el) return false;
  if (getNativeFullscreenElement() === el) return true;
  if (getNativeFullscreenElement()) return false;
  try {
    if (el.requestFullscreen) {
      await el.requestFullscreen({ navigationUI: 'hide' });
    } else if (el.webkitRequestFullscreen) {
      await el.webkitRequestFullscreen();
      return true;
    } else {
      return false;
    }
    if (getNativeFullscreenElement() === el && (root !== el || fsStage === 0 || fsMode !== 'native')) {
      await releaseNativeFullscreen();
      return false;
    }
    return getNativeFullscreenElement() === el;
  } catch {
    /* 不支持 / 被拒绝都没关系：降级保留网页全屏 */
    return false;
  }
}

async function releaseNativeFullscreen(): Promise<void> {
  const doc = document as FullscreenDocument;
  if (!getNativeFullscreenElement()) return;
  try {
    if (doc.exitFullscreen) await doc.exitFullscreen();
    else if (doc.webkitExitFullscreen) await doc.webkitExitFullscreen();
  } catch {
    /* 已经退出来了 */
  }
}

function layoutFullscreenControls(desktop: boolean): void {
  const dock = q('[data-mu-fs-controls]');
  const playerPage = q('[data-mu-player-page]');
  const now = q('.mu-now');
  const volume = q('.mu-subcontrols');
  const controls = q('.mu-controls');
  const mode = q('[data-mu-mode]');
  const queue = q('[data-mu-queue]');
  if (!dock || !playerPage || !now || !volume || !controls || !mode || !queue) return;
  if (desktop === (now.parentElement === dock)) return;

  if (desktop) {
    dock.prepend(now);
    dock.append(volume);
    volume.prepend(mode);
    volume.append(queue);
  } else {
    playerPage.insertBefore(now, lyricBarEl);
    stage?.append(volume);
    controls.prepend(mode);
    controls.append(queue);
  }
}

function setFsStage(next: FsStage): void {
  if (!root) return;
  const desktop = next > 0 && desktopPlayer.matches;
  if (desktop) next = 1;
  fsStage = next;
  root.dataset.muFsm = String(next);
  const on = next > 0;
  const showingLyrics = desktop || next >= 2;
  syncFullscreenButtons();
  layoutFullscreenControls(desktop);
  const tools = q('.mu-tools');
  if (tools) {
    if (next === 0 || (desktop && !portrait.matches)) q('.mu-subcontrols')?.prepend(tools);
    else if (portrait.matches) q('.mu-now')?.append(tools);
    else q('.mu-controls')?.prepend(tools);
  }
  q('[data-mu-player-page]')?.toggleAttribute('inert', next >= 2);
  q('[data-mu-full-lyrics]')?.toggleAttribute('inert', !showingLyrics);
  q('[data-mu-fs-ctl]')?.toggleAttribute('inert', next === 3);
  const more = q<HTMLButtonElement>('[data-mu-fs-more]');
  if (more) {
    const label = next === 3 ? '显示播放控制' : '隐藏播放控制';
    more.title = label;
    more.setAttribute('aria-label', label);
    more.setAttribute('aria-pressed', String(next === 3));
  }
  document.documentElement.classList.toggle('mu-fs-lock', on);
  document.body.classList.toggle('mu-fs-open', on);

  if (on) {
    requestAnimationFrame(() => {
      if (!isMounted() || fsStage === 0) return;
      positionHistoryTip();
      if (fsStage === 1 && !desktopPlayer.matches) {
        syncLyricBar(false);
        syncActive(getState().currentTime);
        syncBarScroll(getState().currentTime, true);
        return;
      }
      realign(false);
      syncActive(getState().currentTime);
    });
  } else {
    requestAnimationFrame(() => {
      if (isMounted()) positionHistoryTip();
    });
  }
  syncFrameLoop();
}

async function enterFullscreen(mode: 'web' | 'native'): Promise<void> {
  if (!root) return;
  if (fsStage > 0) {
    if (mode === fsMode) {
      await exitFullscreen();
      return;
    }
    if (mode === 'native') {
      fsMode = 'native';
      syncFullscreenButtons();
      const ok = await requestNativeFullscreen();
      if (!ok && fsStage > 0 && fsMode === 'native') {
        fsMode = 'web';
        syncFullscreenButtons();
      }
      return;
    }
    /* 从原生全屏切回网页全屏：退出系统全屏但保留播放器全屏 */
    fsMode = 'web';
    syncFullscreenButtons();
    if (getNativeFullscreenElement() === root) await releaseNativeFullscreen();
    return;
  }

  const slot = root.parentElement;
  if (slot) slot.style.minHeight = `${slot.getBoundingClientRect().height}px`;
  fsScroll = { x: window.scrollX, y: window.scrollY };
  fsPrevView = currentView;
  fsMode = mode;
  setFsStage(1);
  const list = q('[data-mu-view="list"]');
  const lyrics = q('[data-mu-view="lyrics"]');
  if (list) sheet?.append(list);
  if (lyrics) q('[data-mu-full-lyrics]')?.append(lyrics);
  switchView('lyrics');
  if (mode === 'native') {
    const ok = await requestNativeFullscreen();
    if (!ok && fsStage > 0 && fsMode === 'native') {
      fsMode = 'web';
      syncFullscreenButtons();
    }
  }
}

async function exitFullscreen(fromNative = false): Promise<void> {
  if (!root || fsStage === 0) return;
  const player = root;
  const scroll = fsScroll;
  const prevMode = fsMode;
  q<HTMLDialogElement>('[data-mu-actions]')?.close();
  fsScroll = null;
  fsMode = 'none';
  sheet?.close();
  const side = q('[data-mu-side]');
  const list = q('[data-mu-view="list"]');
  const lyrics = q('[data-mu-view="lyrics"]');
  if (list && lyrics) side?.append(list, lyrics);
  setFsStage(0);
  switchView(fsPrevView);
  player.parentElement?.style.removeProperty('min-height');
  const focusBtn =
    q<HTMLElement>(prevMode === 'native' ? '[data-mu-fs="native"]' : '[data-mu-fs="web"]') ??
    q<HTMLElement>('[data-mu-fs="web"]');
  focusBtn?.focus({ preventScroll: true });
  if (scroll) window.scrollTo({ left: scroll.x, top: scroll.y, behavior: 'instant' });
  if (!fromNative && getNativeFullscreenElement() === player) await releaseNativeFullscreen();
  if (!scroll) return;
  requestAnimationFrame(() => {
    if (root === player && isMounted() && fsStage === 0) {
      window.scrollTo({ left: scroll.x, top: scroll.y, behavior: 'instant' });
    }
  });
}

/** 在全屏歌词中切换播放控制的显示状态。 */
function toggleLyricsFullscreen(): void {
  if (fsStage === 2) setFsStage(3);
  else if (fsStage === 3) setFsStage(2);
}

/** 从歌词预览进入全屏歌词。 */
function openLyricsFullscreen(): void {
  if (fsStage !== 1 || desktopPlayer.matches) return;
  setFsStage(2);
  q<HTMLElement>('[data-mu-lyrics-back]')?.focus({ preventScroll: true });
}

function leaveLyricsFullscreen(): void {
  setFsStage(1);
  lyricBarEl?.focus({ preventScroll: true });
}

function openPlaylist(): void {
  if (fsStage === 0) {
    switchView('list');
    q('[data-mu-side]')?.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    return;
  }
  if (!sheet || sheet.open) return;
  sheet.showModal();
  q('[data-mu-queue]')?.setAttribute('aria-expanded', 'true');
  updateSongTitles();
  const current = listEl?.querySelector<HTMLElement>('[aria-current]');
  if (current && listEl) listEl.scrollTo({ top: current.offsetTop, behavior: 'instant' });
}

/* ---------------- 总渲染 ---------------- */

function render(state: PlayerSnapshot): void {
  renderCovers(state.song, state.playlist?.cover);
  renderNowPlaying(state);
  renderProgress(state);
  renderHistoryHint(state);
  renderControls(state);
  renderPlaylists(state);
  renderList(state);

  if (state.songId !== lyricsForSong) {
    renderLyrics(state.song);
    syncActive(state.currentTime);
  }
}

/* ---------------- 绑定 ---------------- */

function bind(): void {
  if (!root) return;

  stage = q<HTMLElement>('[data-mu-stage]');
  spin = q<HTMLElement>('[data-mu-spin]');
  listEl = q<HTMLElement>('[data-mu-list]');
  playlistsEl = q<HTMLElement>('[data-mu-playlists]');
  filterInput = q<HTMLInputElement>('[data-mu-filter]');
  tabsEl = q<HTMLElement>('[data-mu-tabs]');

  lyricsBox = q<HTMLElement>('[data-mu-lyrics]');
  lyricsViewport = q<HTMLElement>('[data-mu-lyrics-viewport]');
  lyricsInner = q<HTMLElement>('[data-mu-lyrics-inner]');
  jumpBtn = q<HTMLButtonElement>('[data-mu-jump]');
  jumpLabel = q<HTMLElement>('[data-mu-jump-label]');
  followBtn = q<HTMLButtonElement>('[data-mu-follow]');
  lyricBarEl = q<HTMLElement>('[data-mu-lyricbar]');
  barViewport = q<HTMLElement>('[data-mu-lb-viewport]');
  barInner = q<HTMLElement>('[data-mu-lb-inner]');
  historyMarkEl = q<HTMLElement>('[data-mu-history-mark]');
  historyTipEl = q<HTMLElement>('[data-mu-history-tip]');
  historyTimeEl = q<HTMLElement>('[data-mu-history-time]');
  sheet = q<HTMLDialogElement>('[data-mu-queue-dialog]');
  bgLayers = [
    q<HTMLElement>('[data-mu-bg="a"]'),
    q<HTMLElement>('[data-mu-bg="b"]'),
  ];

  /* 播放控制 */
  renderHeart = bindHeart(root.querySelector('[data-music-heart]')!, () => getState().songId);
  bindSongActions(root, lyricsBySong);
  q<HTMLElement>('[data-mu-play]')?.addEventListener('click', () => toggle());
  q<HTMLElement>('[data-mu-prev]')?.addEventListener('click', () => prev());
  q<HTMLElement>('[data-mu-next]')?.addEventListener('click', () => next());
  q<HTMLElement>('[data-mu-mode]')?.addEventListener('click', () => cycleMode());
  q<HTMLElement>('[data-mu-mute]')?.addEventListener('click', () => toggleMute());

  q<HTMLElement>('[data-mu-fs="web"]')?.addEventListener('click', () => {
    void enterFullscreen('web');
  });
  q<HTMLElement>('[data-mu-fs="native"]')?.addEventListener('click', () => {
    void enterFullscreen('native');
  });
  syncFullscreenButtons();
  lyricBarEl?.addEventListener('click', openLyricsFullscreen);
  q('[data-mu-lyrics-back]')?.addEventListener('click', leaveLyricsFullscreen);
  q('[data-mu-fs-more]')?.addEventListener('click', toggleLyricsFullscreen);
  q('[data-mu-queue]')?.addEventListener('click', openPlaylist);
  q('[data-mu-queue-close]')?.addEventListener('click', () => sheet?.close());
  sheet?.addEventListener('click', (event) => {
    if (event.target !== sheet || !sheet) return;
    const { top, left, right, bottom } = sheet.getBoundingClientRect();
    if (event.clientY < top || event.clientY > bottom || event.clientX < left || event.clientX > right) sheet.close();
  });
  sheet?.addEventListener('close', () => {
    if (!sheet?.open) q('[data-mu-queue]')?.setAttribute('aria-expanded', 'false');
  });

  /* 标签切换 */
  for (const tab of root.querySelectorAll<HTMLElement>('[data-mu-tab]')) {
    tab.addEventListener('click', () => {
      const view = tab.dataset.muTab === 'lyrics' ? 'lyrics' : 'list';
      switchView(view);
    });
  }

  /* 历史播放位置气泡交互 */
  q<HTMLElement>('[data-mu-history-jump]')?.addEventListener('click', (event) => {
    event.stopPropagation();
    clearHistoryTipTimer();
    historyTipHovered = false;
    applyResumeHint();
    settleAfterSeek();
  });
  q<HTMLElement>('[data-mu-history-close]')?.addEventListener('click', (event) => {
    event.stopPropagation();
    clearHistoryTipTimer();
    historyTipHovered = false;
    dismissResumeHint();
  });
  historyTipEl?.addEventListener('pointerenter', (event) => {
    if (event.pointerType !== 'mouse') return;
    historyTipHovered = true;
    clearHistoryTipTimer();
  });
  historyTipEl?.addEventListener('pointerleave', (event) => {
    if (event.pointerType !== 'mouse') return;
    historyTipHovered = false;
    if (!historyTipEl?.hidden) scheduleHistoryTipHide(2600);
  });

  /* 进度条：拖动中只画，松手才真正跳（否则每一像素都在重新解码） */
  const seekTrack = q<HTMLElement>('[data-mu-seek]');
  const progressWrap = q<HTMLElement>('[data-mu-progress]');
  if (seekTrack) {
    bindScrubber(
      seekTrack,
      (ratio) => {
        const state = getState();
        const duration = state.duration || 0;
        seekTrack.style.setProperty('--val', `${Math.round(ratio * 1000) / 10}%`);
        const current = q<HTMLElement>('[data-mu-current]');
        if (current) current.textContent = formatTime(ratio * duration);
        // 歌词先跟着预览：拖着进度条就能看到落到哪一句
        if (lyricsLive()) syncActive(ratio * duration);
      },
      {
        onStart: () => {
          scrubbing = true;
          progressWrap?.classList.add('is-scrubbing');
        },
        onEnd: (ratio) => {
          scrubbing = false;
          progressWrap?.classList.remove('is-scrubbing');
          const duration = getState().duration || 0;
          seek(Math.max(0, ratio * duration));
          // 松手才挪歌词：跨度小照旧错峰，调得很远就沿缓动曲线滑过去
          settleAfterSeek();
        },
      },
    );
  }

  /* 音量（本地音量，实时改没问题） */
  const volumeTrack = q<HTMLElement>('[data-mu-volume]');
  if (volumeTrack) bindScrubber(volumeTrack, (ratio) => setVolume(ratio));

  /* 歌词拖拽 / 跳到这句 / 回到当前 / 字号 */
  bindLyricsDrag();

  jumpBtn?.addEventListener('click', () => jumpToLine(focusIndex));
  followBtn?.addEventListener('click', () => {
    setManual(false);
    realign(true);
  });

  for (const btn of root.querySelectorAll<HTMLElement>('[data-mu-size]')) {
    btn.addEventListener('click', () => {
      const step = Number(btn.dataset.muSize) || 0;
      sizeIndex = clamp(sizeIndex + step, 0, LYRIC_SIZES.length - 1);
      applyLyricSize(true);
    });
  }

  /* 搜索 */
  q('[data-mu-liked]')?.addEventListener('click', async () => {
    if (!onlyLiked && !await requireLikes()) return;
    onlyLiked = !onlyLiked;
    renderList(getState());
  });
  filterInput?.addEventListener('input', () => {
    activeFilter = filterInput?.value ?? '';
    listKey = '';
    render(getState());
  });

  /* 歌单切换 / 点歌（点歌词句子**不**跳播，只有右侧「跳到这句」才跳） */
  root.addEventListener('click', (event) => {
    const target = event.target as HTMLElement | null;
    if (!target) return;

    const playlistBtn = target.closest<HTMLElement>('[data-playlist]');
    if (playlistBtn?.dataset.playlist) {
      onlyLiked = false;
      setPlaylist(playlistBtn.dataset.playlist, { autoplay: true });
      listKey = '';
      return;
    }

    const songBtn = target.closest<HTMLElement>('[data-song]');
    if (songBtn?.dataset.song) {
      playSong(songBtn.dataset.song, onlyLiked);
    }
  });

  /* 悬停列表里的歌：唱片先给你看一眼它的封面 */
  root.addEventListener('pointerover', (event) => {
    const target = event.target as HTMLElement | null;
    const row = target?.closest<HTMLElement>('[data-song]');
    if (!row || !spin) return;
    const cover = row.dataset.cover;
    if (!cover) return;
    if (row.contains(event.relatedTarget as Node | null)) return;
    spin.style.setProperty('--cover-preview', `url("${cover}")`);
    spin.classList.add('is-previewing');
  });

  root.addEventListener('pointerout', (event) => {
    const target = event.target as HTMLElement | null;
    const row = target?.closest<HTMLElement>('[data-song]');
    if (!row || !spin) return;
    if (row.contains(event.relatedTarget as Node | null)) return;
    spin.classList.remove('is-previewing');
  });

  /* 窗口尺寸变了，行高跟着变，重新对一次中 */
  let resizeTimer = 0;
  window.addEventListener('resize', () => {
    updateSongTitles();
    positionHistoryTip();
    if (fsStage === 1) {
      syncLyricBar(false);
      syncBarScroll(getState().currentTime, true);
    }
    if (currentView !== 'lyrics') return;
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => realign(false), 120);
  });

  /* 歌词块 / 歌词视口的高度变了（字体后加载、换字号、行内换行、旁边唱机长高把
     右栏一起撑高）都要重新对中，否则「居中」会慢慢偏掉几十像素 */
  if (lyricsInner && 'ResizeObserver' in window) {
    let measurePending = false;
    const observer = new ResizeObserver(() => {
      if (measurePending || dragActive || currentView !== 'lyrics') return;
      measurePending = true;
      requestAnimationFrame(() => {
        measurePending = false;
        if (isMounted() && currentView === 'lyrics' && !dragActive) realign(false);
      });
    });
    observer.observe(lyricsInner);
    if (lyricsViewport) observer.observe(lyricsViewport);
  }

  /* 快捷键：空格 播放/暂停，左右 快退/快进，m 静音
     （全局只绑一次；页面被换掉之后 isMounted() 为 false，自然失效） */
  if (!globalBound) {
    globalBound = true;

    portrait.addEventListener('change', () => {
      if (isMounted() && fsStage > 0) setFsStage(fsStage);
    });
    desktopPlayer.addEventListener('change', () => {
      if (isMounted() && fsStage > 0) setFsStage(fsStage);
    });

    document.addEventListener('keydown', (event) => {
      if (!isMounted()) return;
      if (sheet?.open || q<HTMLDialogElement>('[data-mu-actions]')?.open) return;

      if (event.key === 'Escape' && fsStage > 0) {
        event.preventDefault();
        if (fsStage >= 2) leaveLyricsFullscreen();
        else void exitFullscreen();
        return;
      }

      const target = event.target as HTMLElement | null;
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;

      if (event.code === 'Space') {
        if (target?.closest('button, a')) return; // 按钮自己会处理
        event.preventDefault();
        toggle();
      } else if (event.key === 'ArrowRight') {
        const state = getState();
        event.preventDefault();
        seek(Math.min((state.currentTime || 0) + 5, state.duration || 0));
      } else if (event.key === 'ArrowLeft') {
        const state = getState();
        event.preventDefault();
        seek(Math.max((state.currentTime || 0) - 5, 0));
      } else if (event.key.toLowerCase() === 'm') {
        toggleMute();
      }
    });

    /* 用户按 Esc / 系统手势退出原生全屏时，面板也要跟着回到正常页面 */
    const onNativeFullscreenChange = () => {
      if (!isMounted()) return;
      if (!getNativeFullscreenElement() && fsStage > 0 && fsMode === 'native') {
        void exitFullscreen(true);
      }
    };
    document.addEventListener('fullscreenchange', onNativeFullscreenChange);
    document.addEventListener('webkitfullscreenchange', onNativeFullscreenChange);

    /* 手动拖过歌词之后，点到歌词区以外就收回跟随（不用等计时器） */
    document.addEventListener('pointerdown', (event) => {
      if (!manual || !isMounted()) return;
      const target = event.target as Node | null;
      if (target && lyricsBox?.contains(target)) return;
      if (target && (target as HTMLElement).closest?.('[data-mu-jump], [data-mu-follow]')) return;
      setManual(false);
      realign(true);
    });
  }

  if (document.fonts?.ready) {
    void document.fonts.ready.then(() => {
      updateSongTitles();
      if (currentView === 'lyrics') realign(false);
      if (fsStage === 1) {
        syncLyricBar(false);
        syncBarScroll(getState().currentTime, true);
      }
    });
  }
}

/* ---------------- 生命周期 ---------------- */

function init(): void {
  const el = document.querySelector<HTMLElement>('[data-music-page]');
  if (!el) return;

  root = el;
  readPageData();

  // 换页回来时全屏状态应该是干净的（模块状态跨页面存活，这里显式复位）
  fsStage = 0;
  fsMode = 'none';
  el.dataset.muFsm = '0';
  syncFullscreenButtons();
  stopGlides();
  /* 拖拽 / 拖进度条的状态也不能跨页残留：要是拖到一半换页了，
     scrubbing / dragActive 会一直停在 true，回来之后歌词就再也不跟着走了 */
  scrubbing = false;
  dragArmed = false;
  dragActive = false;
  dragPointer = null;
  manual = false;
  lastTick = -1;
  document.documentElement.classList.remove('mu-fs-lock');
  document.body.classList.remove('mu-fs-open');

  /* ---- 换页回来：DOM 是新的，模块里的「已经画过了」标记还留着 ----
     换页时 JS 模块不重载，而这一页的列表 / 歌词 DOM 是重建的：
       · listKey        还是上一轮的 key → renderList 只去改高亮，列表永远是空的
       · lyricsForSong  还是上一首的 id  → renderLyrics 被跳过，歌词没了
       · lastCover / bgFlip 还停在上一张封面 → 毛玻璃背景那两层不会被点亮
     所以每次进页面先把这几个缓存清掉，让它按「全新的一页」重画一遍。
     （刷新之所以能救回来，就是因为刷新会把模块一起重置。） */
  listKey = '';
  lyricsForSong = null;
  lastCover = '';
  bgFlip = false;
  activeFilter = '';
  historyTipKey = '';
  historyTipHovered = false;
  clearHistoryTipTimer();
  resetBarScroll();
  if (filterInput) filterInput.value = '';

  if (el.dataset.muBound !== '1') {
    el.dataset.muBound = '1';
    bind();
    readLyricSize();
    unsubscribe?.();
    unsubscribe = subscribe(({ type, state }) => {
      if (type === 'tick') {
        renderProgress(state);
        // 歌词靠自己的 rAF 循环刷新（每帧），这里不再逐句比时间
        return;
      }
      render(state);
    });
  }

  render(getState());
  // 回到音乐页时停在离开前那个标签页（列表 / 歌词），别又跳回列表
  switchView(currentView);
}

/**
 * 换页时清掉订阅与动画，避免旧页面的 DOM 被继续操作。
 *
 * 注册在**模块顶层**：onBeforeSwap 的回调现在是持久的（每次换页都执行），
 * 放进 init() 里会每进一次音乐页就多积一个，越积越多。
 * 这里的清理全是 null 安全 / 幂等的，不在音乐页时执行也无害。
 */
onBeforeSwap(() => {
  timingRequest?.abort();
  unsubscribe?.();
  unsubscribe = null;
  stopFrameLoop();
  stopGlides();
  clearHistoryTipTimer();
  historyTipHovered = false;
  historyTipKey = '';
  resetBarScroll();
  // 全屏 / 滚动锁不能带到下一个页面
  fsStage = 0;
  fsMode = 'none';
  fsScroll = null;
  sheet?.close();
  sheet = null;
  q<HTMLDialogElement>('[data-mu-actions]')?.close();
  renderHeart = undefined;
  document.documentElement.classList.remove('mu-fs-lock');
  document.body.classList.remove('mu-fs-open');
  if (root && getNativeFullscreenElement() === root) void releaseNativeFullscreen();
});

onPageLoad(init);
