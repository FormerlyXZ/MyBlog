/**
 * 全站音乐播放器（单例）
 * ============================================================
 * 一个页面只有一个 <audio>，左下角碟片和 /music/ 页面共用它。
 *
 * 几个关键约定：
 *   ① 播放状态放模块级变量里，不依赖 DOM —— 换页时 DOM 会换，模块不会。
 *   ② 碟片那一块用 transition:persist 固定在 <body> 里，换页时不重建，
 *      所以音乐能一直播下去（这也是「边看文章边听歌」的前提）。
 *   ③ 数据来自 BaseLayout 里那一小段 <script id="mp-data">，
 *      只有元信息、没有歌词，体积很小；歌词只在 /music/ 页面另带一份。
 *   ④ 所有状态变化都往外抛事件：
 *        change  结构变了（换歌 / 播放状态 / 模式 / 音量）→ UI 整块重画
 *        tick    时间走了 → UI 只更新进度
 * ============================================================
 */

import { onPageLoad } from './pageload';
import { isLiked, onLikesChange } from './music-likes';
import { trackPlays } from './music-plays';
import { createPlayback } from './music-recovery';
import { showToast } from '../utils/site';

/* ---------------- 类型 ---------------- */

export type PlayMode = 'list' | 'one' | 'shuffle';

export interface PlayerSong {
  downloadable?: boolean;
  id: string;
  title: string;
  artist: string;
  album?: string;
  src: string;
  cover?: string;
  duration?: number;
  lyrics?: string;
}

export interface PlayerPlaylist {
  id: string;
  name: string;
  description?: string;
  cover?: string;
  songs: PlayerSong[];
}

export interface ResumeHint {
  songId: string;
  time: number;
}

export interface PlayerSnapshot {
  playlists: PlayerPlaylist[];
  playlistId: string | null;
  playlist: PlayerPlaylist | null;
  songId: string | null;
  song: PlayerSong | null;
  playing: boolean;
  mode: PlayMode;
  volume: number;
  muted: boolean;
  currentTime: number;
  /** 音频真实时长（没加载出来时退回元信息里的 duration，可能是 0） */
  duration: number;
  /** 浏览器阻止了自动播放 */
  blocked: boolean;
  /** 切歌后当前曲目存在可恢复的历史播放位置，供进度条气泡提示 */
  resumeHint: ResumeHint | null;
}

export interface MusicEventDetail {
  type: 'change' | 'tick';
  state: PlayerSnapshot;
}

const STORAGE_KEY = 'melodyxz-music';
const HISTORY_STORAGE_KEY = 'melodyxz-music-positions';
const HISTORY_POSITIONS_MAX = 60;
const HISTORY_MIN_SEC = 3;
const HISTORY_END_MARGIN = 3;
const EVENT = 'melodyxz:music';
const DATA_ID = 'mp-data';

/* ---------------- 模块级状态 ---------------- */

let playlists: PlayerPlaylist[] = [];
let playlistId: string | null = null;
let songId: string | null = null;
let mode: PlayMode = 'list';
let volume = 0.8;
let muted = false;
let blocked = false;

let audio: HTMLAudioElement | null = null;
let playback: ReturnType<typeof createPlayback> | null = null;
const failedSongs = new Set<string>();
let backgroundFailure = '';
let audioSongId: string | null = null;
let audioMetaReady = false;
let switchingAudio = false;
let ready = false;

/** 当前歌曲的续播位置或用户指定的跳转位置，元数据就绪后再应用 */
let pendingSeek: number | null = null;
/** 切歌后展示在进度条上的历史播放位置提示 */
let resumeHint: ResumeHint | null = null;
/** 每首歌的历史播放位置（songId -> { t: 秒数, at: 时间戳 }） */
const songPositions = new Map<string, { t: number; at: number }>();

/** 随机播放用的洗牌队列 */
let shuffleBag: string[] = [];
let likedQueue = false;

export function likedSongs() {
  return playlists.flatMap((list) => list.songs.filter((song) => isLiked(song.id)));
}

function playbackList() {
  const list = currentPlaylist();
  return likedQueue && list ? { ...list, songs: likedSongs() } : list;
}

function useLikedQueue(value: boolean) {
  if (likedQueue === value) return;
  likedQueue = value;
  shuffleBag = [];
  history = [];
}

/**
 * 播放历史（最近放过的歌，越靠后越新）。
 *
 * 只服务于「上一首」：随机播放时没有「前一首」这个概念，只能靠它退回去 ——
 * 上一首放的是哪首，按回去就回到哪首，绝对不能重新随机一首新的。
 * 列表循环用不着它（按索引 ±1 走，首尾相接），但照样记着：
 * 万一听一半切到随机，还能接着退。
 */
let history: string[] = [];
const HISTORY_MAX = 60;

const listeners = new Set<(detail: MusicEventDetail) => void>();

/* ---------------- 小工具 ---------------- */

export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0:00';
  const total = Math.floor(seconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function readData(): void {
  if (ready) return;
  const node = document.getElementById(DATA_ID);
  if (!node) return;
  try {
    const parsed = JSON.parse(node.textContent || '{}') as { playlists?: PlayerPlaylist[] };
    playlists = Array.isArray(parsed.playlists)
      ? parsed.playlists.filter((item) => item && Array.isArray(item.songs) && item.songs.length)
      : [];
  } catch {
    playlists = [];
  }
  if (!playlists.length) return;

  ready = true;
  playlistId = playlists[0]?.id ?? null;
  songId = playlists[0]?.songs[0]?.id ?? null;
}

function currentPlaylist(): PlayerPlaylist | null {
  return playlists.find((item) => item.id === playlistId) ?? playlists[0] ?? null;
}

function currentSong(): PlayerSong | null {
  const list = currentPlaylist();
  if (!list) return null;
  return list.songs.find((item) => item.id === songId) ?? list.songs[0] ?? null;
}

export function findSong(id: string): PlayerSong | null {
  for (const list of playlists) {
    const found = list.songs.find((item) => item.id === id);
    if (found) return found;
  }
  return null;
}

export function findPlaylistOf(songIdValue: string): PlayerPlaylist | null {
  return playlists.find((list) => list.songs.some((song) => song.id === songIdValue)) ?? null;
}

function snapshot(): PlayerSnapshot {
  const playlist = currentPlaylist();
  const song = currentSong();
  const activeAudio = Boolean(audio && audioSongId === song?.id && audioMetaReady);
  return {
    playlists,
    playlistId: playlist?.id ?? null,
    playlist,
    songId: song?.id ?? null,
    song,
    // 正在淡出的那 240ms 里就算「已经暂停」了：图标立刻翻过来，别等声音收完
    playing: Boolean(audio && (!audio.paused || playback?.pending) && !audio.ended && !fadeAfter),
    mode,
    volume,
    muted,
    currentTime: pendingSeek ?? (activeAudio ? audio!.currentTime : 0),
    duration:
      (activeAudio && Number.isFinite(audio!.duration) ? audio!.duration : 0) ||
      song?.duration ||
      0,
    blocked,
    resumeHint: resumeHint && resumeHint.songId === song?.id ? resumeHint : null,
  };
}

export function getState(): PlayerSnapshot {
  return snapshot();
}

export function subscribe(fn: (detail: MusicEventDetail) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emit(type: 'change' | 'tick'): void {
  const detail: MusicEventDetail = { type, state: snapshot() };
  for (const fn of listeners) {
    try {
      fn(detail);
    } catch {
      /* 单个订阅者出错不影响别人 */
    }
  }
  window.dispatchEvent(new CustomEvent<MusicEventDetail>(EVENT, { detail }));
}

/* ---------------- 持久化 ---------------- */

interface StoredState {
  playlistId?: string | null;
  songId?: string | null;
  currentTime?: number;
  playing?: boolean;
  mode?: PlayMode;
  volume?: number;
  muted?: boolean;
}

let lastSavedTime = 0;

function persistSongPositions(): void {
  try {
    const entries = Array.from(songPositions.entries())
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, HISTORY_POSITIONS_MAX);
    const data: Record<string, { t: number; at: number }> = {};
    for (const [id, item] of entries) data[id] = item;
    localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(data));
  } catch {
    /* 隐私模式写不进去，忽略 */
  }
}

function loadSongPositions(): void {
  try {
    const raw = localStorage.getItem(HISTORY_STORAGE_KEY);
    if (!raw) return;
    const data = JSON.parse(raw) as Record<string, { t?: number; at?: number }>;
    for (const [id, item] of Object.entries(data)) {
      if (!findSong(id)) continue;
      if (typeof item?.t === 'number' && Number.isFinite(item.t) && item.t >= HISTORY_MIN_SEC) {
        songPositions.set(id, {
          t: item.t,
          at: typeof item.at === 'number' && Number.isFinite(item.at) ? item.at : 0,
        });
      }
    }
  } catch {
    /* 坏数据忽略 */
  }
}

function clearSongPosition(id: string | null): void {
  if (!id || !songPositions.delete(id)) return;
  persistSongPositions();
}

function recordSongPosition(id: string | null, time: number, duration?: number, ended = false): void {
  if (!id) return;
  const nearEnd = Boolean(duration && duration > HISTORY_END_MARGIN && time >= duration - HISTORY_END_MARGIN);
  if (ended || nearEnd) {
    clearSongPosition(id);
    return;
  }
  if (!Number.isFinite(time) || time < HISTORY_MIN_SEC) return;
  songPositions.set(id, { t: Math.round(time * 10) / 10, at: Date.now() });
  persistSongPositions();
}

function getSongPosition(id: string, duration?: number): number | null {
  const entry = songPositions.get(id);
  if (!entry) return null;
  if (duration && duration > HISTORY_END_MARGIN && entry.t >= duration - HISTORY_END_MARGIN) {
    clearSongPosition(id);
    return null;
  }
  return entry.t >= HISTORY_MIN_SEC ? entry.t : null;
}

function save(): void {
  const { currentTime, duration, playing } = snapshot();
  lastSavedTime = currentTime;
  if (songId) {
    if (audio?.ended) clearSongPosition(songId);
    else if (currentTime >= HISTORY_MIN_SEC) recordSongPosition(songId, currentTime, duration, false);
  }
  try {
    const payload: StoredState = {
      playlistId,
      songId,
      currentTime: audio?.ended ? 0 : currentTime,
      playing,
      mode,
      volume,
      muted,
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    /* 隐私模式写不进去，忽略 */
  }
}

/** 只在上次正在播放且歌曲仍在歌单里时请求自动续播。 */
function restore(): boolean {
  loadSongPositions();
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return false;
    const data = JSON.parse(raw) as StoredState;
    if (data.mode === 'list' || data.mode === 'one' || data.mode === 'shuffle') mode = data.mode;
    if (typeof data.volume === 'number' && data.volume >= 0 && data.volume <= 1) volume = data.volume;
    if (typeof data.muted === 'boolean') muted = data.muted;

    const owner = typeof data.songId === 'string' ? findPlaylistOf(data.songId) : null;
    if (owner && data.songId) {
      playlistId = owner.id;
      songId = data.songId;
      const time = data.currentTime;
      // 歌单时长按整秒取整，允许最后不足一秒的误差。
      const duration = currentSong()?.duration;
      if (typeof time === 'number' && Number.isFinite(time) && time > 0 && (!duration || time < duration + 1)) {
        pendingSeek = time;
        recordSongPosition(data.songId, time, duration, false);
      }
      return data.playing === true;
    }
    if (typeof data.playlistId === 'string' && playlists.some((item) => item.id === data.playlistId)) {
      playlistId = data.playlistId;
      songId = currentPlaylist()?.songs[0]?.id ?? null;
    }
  } catch {
    /* 坏数据当没有 */
  }
  return false;
}

/* ---------------- 频谱（给律动可视化用） ---------------- */

let audioContext: AudioContext | null = null;
let analyserNode: AnalyserNode | null = null;
/** 音量衰减放在分析器**后面**：分析器读到的是没有经过音量衰减的原始信号 */
let volumeGain: GainNode | null = null;
/** 元素接进音频图之后才有：它才是「元素已被 Web Audio 接管」的唯一凭据 */
let sourceNode: MediaElementAudioSourceNode | null = null;
let graphFailed = false;
/** 这一次加载退回原生出声，换歌后重新尝试接入音频图 */
let mediaCorsBlocked = false;
/** 当前真正写进音频链的音量（元素音量 / 增益节点二选一，读的时候别去碰 DOM） */
let appliedVolume = 1;

/**
 * 统一入口：把「应该多大声」写进音频链。
 * 音频图建好之后走增益节点，元素自身的 volume 固定为 1 ——
 * 这样律动条读到的频谱跟用户把音量拖到 1% 还是 100% 完全无关。
 */
function applyGain(value: number): void {
  const level = Math.max(0, Math.min(1, value));
  appliedVolume = level;
  if (sourceNode && volumeGain && audioContext) {
    const now = audioContext.currentTime;
    // 直接赋值会「咔」一声，用极短斜坡把跳变收掉
    volumeGain.gain.cancelScheduledValues(now);
    volumeGain.gain.setTargetAtTime(level, now, 0.008);
    return;
  }
  if (audio) audio.volume = level;
}

/**
 * 建「分析器 → 增益 → 扬声器」这条后半段音频链，并让上下文跑起来。
 * 只允许在**用户手势**里调用（浏览器只给手势开 AudioContext），
 * 否则上下文会一直是 suspended，声音反而出不来。
 *
 * 这里**故意不接音频元素**——为什么，见 connectSource()。
 */
function ensureContext(): AudioContext | null {
  if (graphFailed) return null;
  if (audioContext) return audioContext;

  const Ctor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) {
    graphFailed = true;
    return null;
  }

  try {
    const ctx = new Ctor();
    const analyser = ctx.createAnalyser();

    // fftSize 跟着声卡采样率走：有些设备默认 192kHz，
    // 固定 2048 会让低频只用得到最前面十几个频点，律动就很钝。
    const rate = ctx.sampleRate || 44100;
    let size = 1024;
    while (size < 32768 && rate / size > 26) size *= 2;
    analyser.fftSize = size;
    // 平滑交给可视化那边自己做（快起慢落），这里不能太"黏"，否则鼓点全糊掉
    analyser.smoothingTimeConstant = 0.5;
    // 上界给到 0dB：留足动态范围，重音才不会被削平成一条顶边的直线
    analyser.minDecibels = -90;
    analyser.maxDecibels = 0;

    // 分析器 → 增益 → 扬声器
    const gain = ctx.createGain();
    gain.gain.value = appliedVolume;
    analyser.connect(gain);
    gain.connect(ctx.destination);

    audioContext = ctx;
    analyserNode = analyser;
    volumeGain = gain;
  } catch {
    graphFailed = true;
    audioContext = null;
    analyserNode = null;
    volumeGain = null;
    return null;
  }

  return audioContext;
}

/**
 * 把 <audio> 元素接进音频图。**只在元素真的开始出声之后**才调用。
 *
 * 为什么不能提前接：createMediaElementSource() 会接管元素的输出，而元素加载的是
 * 跨域音频（picture.melodyxz.top）。跨域且没拿到 CORS 授权时，规范要求
 * MediaElementAudioSourceNode 输出**整段静音**——表现就是进度条、歌词、时长全都
 * 正常，就是没有声音。等 playing 事件到了再接，说明这次加载确实按 CORS 通过了
 * （元素上写了 crossorigin="anonymous"、R2 也回了 Access-Control-Allow-Origin），
 * 这时接管才安全。
 */
function connectSource(): void {
  if (sourceNode || graphFailed || mediaCorsBlocked) return;
  if (!audioContext || !analyserNode) return;
  const el = audio;
  if (!el) return;

  try {
    const node = audioContext.createMediaElementSource(el);
    node.connect(analyserNode);
    // 接管之后元素音量锁死在 1，音量统一交给增益节点，频谱读数才不受音量影响
    el.volume = 1;
    if (volumeGain) volumeGain.gain.value = appliedVolume;
    sourceNode = node;
  } catch {
    // 接不上就干脆别接管，让元素自己出声（只是没有频谱律动）
    graphFailed = true;
    sourceNode = null;
    el.volume = appliedVolume;
  }
}

/** 律动可视化读的就是这个；还没接管元素时返回 null，别让它读出一片静音 */
export function getAnalyser(): AnalyserNode | null {
  return sourceNode ? analyserNode : null;
}

/** 用户点了播放 / 暂停时调用：确保音频上下文建好并且跑起来 */
export function resumeAudioGraph(): void {
  const ctx = ensureContext();
  if (ctx && ctx.state !== 'running') void ctx.resume().catch(() => {});
  // 已经在播（暂停后继续、或上次的自动恢复）就当场接管，别等下一个 playing 事件
  if (audio && !audio.paused && audio.readyState >= 2) connectSource();
}

/* ---------------- 播放控制 ---------------- */

/* ---- 暂停 / 继续时的音量淡出淡入 ----
   直接 pause() 是「啪」一下断掉，继续播放又是「啪」一下冒出来。
   这里用 volume 走一小段曲线把声音收掉 / 涨起来：耳朵几乎听不出是渐变，
   但断点不再刺耳。音量滑块的值（volume）始终不动，只是临时动一下增益。 */

const FADE_OUT_MS = 240;
const FADE_IN_MS = 300;

/** 此刻「应该」是多大声（把静音算进去）；渐变一律以它为目标 */
function targetVolume(): number {
  return muted ? 0 : volume;
}

let fadeToken = 0;
let fadeTimer = 0;
/** 淡出之后要做的事（暂停）：被新的操作打断就作废，不然按两次播放会自己停 */
let fadeAfter: (() => void) | null = null;

/** 掐掉正在跑的渐变；返回原本「淡出结束后要做的事」 */
function stopFade(): (() => void) | null {
  fadeToken += 1;
  window.clearInterval(fadeTimer);
  fadeTimer = 0;
  const after = fadeAfter;
  fadeAfter = null;
  return after;
}

/** 从当前音量平滑走到 target（两端慢中间快），到点后执行 after */
function fadeVolume(target: number, ms: number, after?: () => void): void {
  const el = audio;
  if (!el) {
    after?.();
    return;
  }

  stopFade();
  const token = fadeToken;
  const from = appliedVolume;
  fadeAfter = after ?? null;

  if (ms <= 0 || Math.abs(target - from) < 0.002) {
    applyGain(target);
    const run = fadeAfter;
    fadeAfter = null;
    run?.();
    return;
  }

  const startedAt = performance.now();
  const tick = window.setInterval(() => {
    if (!audio || token !== fadeToken) {
      window.clearInterval(tick);
      return;
    }
    const t = Math.min(1, (performance.now() - startedAt) / ms);
    // smoothstep：起步和收尾都很轻，听不出是「拉杆」
    const eased = t * t * (3 - 2 * t);
    applyGain(from + (target - from) * eased);
    if (t < 1) return;

    window.clearInterval(tick);
    fadeTimer = 0;
    applyGain(target);
    const run = fadeAfter;
    fadeAfter = null;
    run?.();
  }, 16);
  fadeTimer = tick;
}

/** 暂停：声音先淡掉，淡完再真的 pause()，然后把音量摆回原值备用 */
function fadeOutAndPause(): void {
  const el = audio;
  if (!el) return;
  playback?.cancel();
  if (el.paused) {
    applyGain(targetVolume());
    save();
    emit('change');
    return;
  }
  fadeVolume(0, FADE_OUT_MS, () => {
    audio?.pause();
    applyGain(targetVolume());
  });
  // 声音还在收，但界面上已经当它停了
  emit('change');
}

/** 继续播放：先把音量压到 0，等 play() 真的起来再淡进来 */
function fadeInAndPlay(): void {
  const el = audio;
  if (!el) return;

  stopFade();
  applyGain(0);
  blocked = false;
  emit('change');

  playback?.play(() => fadeVolume(targetVolume(), FADE_IN_MS));
}

function reloadAudio(allowNative: boolean): void {
  const el = audio!;
  const song = currentSong()!;
  pendingSeek ??= audioMetaReady ? el.currentTime : 0;
  // 连接过 Web Audio 的元素不能去掉跨域授权，否则会出现进度正常却完全静音。
  mediaCorsBlocked = allowNative && !sourceNode && /^https?:\/\//i.test(song.src);
  if (mediaCorsBlocked) el.removeAttribute('crossorigin');
  else el.crossOrigin = 'anonymous';
  stopFade();
  applyGain(targetVolume());
  audioMetaReady = false;
  // 只有失败重试才绕过可能失效的浏览器或边缘缓存。
  const src = audioSrc(song.src);
  el.src = `${src}${src.includes('?') ? '&' : '?'}retry=${Date.now().toString(36)}`;
}

function skipFailedSong(reason: string): void {
  const song = currentSong()!;
  failedSongs.add(song.id);
  const list = playbackList();
  // 连续三首失败更像是整条线路有问题，别把歌单从头跳到尾。
  const canSkip = list && mode !== 'one' && failedSongs.size < 3 &&
    list.songs.some(item => !failedSongs.has(item.id));
  const title = song.title.length > 22 ? song.title.slice(0, 21) + '…' : song.title;
  const message = `《${title}》${reason}，${canSkip ? '已跳过' : '已暂停，点击播放重试'}`;
  if (document.hidden) backgroundFailure = message;
  else showToast(message, 'music');
  if (canSkip) {
    next({ skipFailed: true });
    return;
  }
  audio!.pause();
  stopFade();
  applyGain(targetVolume());
  save();
  emit('change');
}

function ensureAudio(): HTMLAudioElement | null {
  if (audio) return audio;
  audio = document.querySelector<HTMLAudioElement>('[data-mp-audio]');
  if (!audio) return null;
  trackPlays(audio, () => audioSongId);
  playback = createPlayback(audio, {
    reload: reloadAudio,
    failed: skipFailedSong,
    stable: () => failedSongs.clear(),
    offline: () => showToast('网络已断开，恢复后将从原处续播', 'music'),
    blocked() {
      blocked = true;
      applyGain(targetVolume());
      save();
      emit('change');
    },
  });

  applyGain(targetVolume());

  audio.addEventListener('timeupdate', () => {
    if (!audioMetaReady) return;
    if (resumeHint && resumeHint.songId === songId && audio!.currentTime >= resumeHint.time) {
      resumeHint = null;
      emit('change');
    }
    emit('tick');
    updateMediaPosition();
    if (!audio!.paused && audio!.duration - audio!.currentTime <= 20) prepareNext();
    // 后台进程可能直接被系统回收，播放中每隔约 5 秒留一次进度。
    if (!audio!.paused && pendingSeek === null && Math.abs(audio!.currentTime - lastSavedTime) >= 5) save();
  });
  audio.addEventListener('loadedmetadata', () => {
    audioMetaReady = true;
    if (pendingSeek !== null) {
      // 音源可能已被替换，过期的进度不能让新音源一加载就跳到结尾。
      const target = pendingSeek >= audio!.duration ? 0 : pendingSeek;
      pendingSeek = null;
      audio!.currentTime = target;
    }
    if (resumeHint && resumeHint.songId === songId && Number.isFinite(audio!.duration)) {
      if (resumeHint.time >= audio!.duration - HISTORY_END_MARGIN) {
        clearSongPosition(songId);
        resumeHint = null;
      }
    }
    emit('change');
  });
  audio.addEventListener('play', () => {
    blocked = false;
    save();
    emit('change');
    syncMediaSession();
  });
  // 真的出声了才接管元素：跨域音频拿不到 CORS 时接管 = 整段静音，见 connectSource()
  audio.addEventListener('playing', () => {
    connectSource();
    if (prepared?.dataset.id === audioSongId) prepared = null;
  });
  audio.addEventListener('pause', () => {
    if (switchingAudio) return;
    save();
    emit('change');
  });
  audio.addEventListener('seeked', () => {
    if (switchingAudio || !audioMetaReady) return;
    save();
  });
  audio.addEventListener('ended', () => {
    if (!audio!.ended || audio!.error) return;
    playback?.cancel();
    failedSongs.clear();
    clearSongPosition(songId);
    if (resumeHint?.songId === songId) resumeHint = null;
    if (mode === 'one') {
      audio!.currentTime = 0;
      playback?.play();
      return;
    }
    next();
  });

  return audio;
}

/**
 * 跨域音频要接进 Web Audio 图就必须过 CORS。而边缘（EdgeOne）是按「URL」缓存的、
 * 不看 Vary —— 它存的是**首个回源请求**那个 Origin 的 Access-Control-Allow-Origin，
 * 早先留下的旧副本更是压根没有这个头。所以带上版本号重新回源取一份干净的。
 *
 * 本地开发必须用另一个标签：否则 127.0.0.1 的 ACAO 会被写进边缘缓存，
 * 线上反而拿不到授权（缓存 key 里没有 Origin，两边会撞在一起）。
 * 哪天 CORS 配置再变，把版本号 +1 即可。
 */
const MEDIA_CORS_TAG = location.hostname.endsWith('melodyxz.top')
  ? 'cors=3'
  : `dev=3&o=${encodeURIComponent(location.origin)}`;

function audioSrc(url: string): string {
  try {
    const parsed = new URL(url, location.href);
    if (parsed.origin === location.origin) return url; // 同源不用打标
    const sep = url.includes('?') ? '&' : '?';
    return `${url}${sep}${MEDIA_CORS_TAG}`;
  } catch {
    return url;
  }
}

function loadSong(
  id: string,
  options: { autoplay?: boolean; remember?: boolean; startAt?: number; skipFailed?: boolean } = {},
): void {
  const el = ensureAudio();
  const song = findSong(id);
  if (!el || !song) return;
  playback?.cancel();
  if (!options.skipFailed) failedSongs.clear();

  const { autoplay = true, remember = true } = options;
  const owner = findPlaylistOf(id);
  const previous = songId;
  const switching = Boolean(previous && previous !== id);

  if (switching) {
    const prevSong = findSong(previous!);
    const prevTime =
      pendingSeek ?? (audio && audioSongId === previous && audioMetaReady ? audio.currentTime : 0);
    const prevDuration =
      (audio && audioSongId === previous && audioMetaReady && Number.isFinite(audio.duration)
        ? audio.duration
        : 0) ||
      prevSong?.duration ||
      0;
    recordSongPosition(previous!, prevTime, prevDuration, Boolean(audio?.ended));
    pendingSeek = null;
  }

  if (options.startAt !== undefined) {
    pendingSeek = options.startAt;
    resumeHint = null;
  } else if (switching) {
    const saved = getSongPosition(id, song.duration);
    resumeHint = saved !== null ? { songId: id, time: saved } : null;
  }

  if (owner) playlistId = owner.id;
  songId = id;
  blocked = false;

  // 换到另一首才记历史；「上一首」退回来的时候不要再记一遍（否则按两下原地打转）
  if (remember && previous && previous !== id) {
    if (history[history.length - 1] !== previous) history.push(previous);
    if (history.length > HISTORY_MAX) history.shift();
  }

  // 换歌：上一首没走完的淡入淡出不该落到这一首身上
  stopFade();
  applyGain(targetVolume());

  if (audioSongId !== id || el.error) {
    switchingAudio = true;
    audioSongId = id;
    audioMetaReady = false;
    // 上一首要是因为 CORS 降级过，换歌时重新给一次机会
    mediaCorsBlocked = false;
    el.pause();
    el.setAttribute('crossorigin', 'anonymous');
    // play() 获准时会自行加载。自动续播被拦时，等用户点击再请求音频。
    el.preload = autoplay ? 'none' : 'auto';
    el.src = audioSrc(song.src);
    try {
      el.currentTime = 0;
    } catch {
      /* 未加载元数据时部分浏览器禁止写 currentTime */
    }
    switchingAudio = false;
  } else if (options.startAt !== undefined && el.readyState > 0) {
    pendingSeek = null;
    el.currentTime = options.startAt < el.duration ? options.startAt : 0;
  }

  syncMediaSession();
  save();
  emit('change');

  if (autoplay) playback?.play();
}

export function playSong(id: string, fromLikes = false): void {
  useLikedQueue(fromLikes);
  resumeAudioGraph();
  loadSong(id, { autoplay: true });
}

/** 点一下当前这首：暂停 / 继续；还没加载就加载它 */
export function toggle(): void {
  const el = ensureAudio();
  const song = currentSong();
  if (!el || !song) return;

  resumeAudioGraph();

  if (audioSongId !== song.id) {
    loadSong(song.id, { autoplay: true });
    return;
  }

  // 正在淡出 → 说明是想继续（按了两下），别再把它停掉
  const fadingOut = fadeAfter !== null;
  if (playback?.pending) {
    fadeOutAndPause();
  } else if (el.paused || fadingOut || el.error) {
    stopFade();
    failedSongs.clear();
    if (el.error) reloadAudio(false);
    fadeInAndPlay();
  } else {
    fadeOutAndPause();
  }
}

export function pause(): void {
  if (!audio) return;
  fadeOutAndPause();
}

function nextId(consume: boolean, skipFailed = false): string | null {
  const songs = playbackList()?.songs;
  if (!songs?.length) return null;
  if (songs.length === 1) return songs[0]!.id;
  if (mode !== 'shuffle') {
    const index = songs.findIndex(item => item.id === songId);
    for (let step = 1; step <= songs.length; step++) {
      const id = songs[(index + step) % songs.length]!.id;
      if (!skipFailed || !failedSongs.has(id)) return id;
    }
    return null;
  }
  // 预读和实际切歌看同一份洗牌结果，预读不消费队列。
  if (skipFailed) shuffleBag = shuffleBag.filter(id => !failedSongs.has(id));
  while (shuffleBag[0] === songId) shuffleBag.shift();
  if (!shuffleBag.length) {
    shuffleBag = songs.map(item => item.id)
      .filter(id => id !== songId && (!skipFailed || !failedSongs.has(id)));
    for (let i = shuffleBag.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [shuffleBag[i], shuffleBag[j]] = [shuffleBag[j]!, shuffleBag[i]!];
    }
  }

  return (consume ? shuffleBag.shift() : shuffleBag[0]) ?? null;
}

let prepared: HTMLAudioElement | null = null;

/** 仅在曲末预读下一首元数据。独立元素不参与播放、计数或错误重试。 */
function prepareNext() {
  if (mode === 'one' || !navigator.onLine || audio!.readyState < 3 || audio!.seeking) return;
  const { connection } = navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } };
  if (connection?.saveData || connection?.effectiveType?.includes('2g')) return;
  const id = nextId(false);
  if (!id || id === songId || prepared?.dataset.id === id) return;
  const song = findSong(id);
  if (!song) return;
  prepared = new Audio();
  prepared.dataset.id = id;
  prepared.crossOrigin = 'anonymous';
  prepared.preload = 'metadata';
  prepared.src = audioSrc(song.src);
}

export function next(options: { skipFailed?: boolean } = {}): void {
  const id = nextId(true, options.skipFailed);
  if (id) loadSong(id, { skipFailed: options.skipFailed, startAt: id === songId ? 0 : undefined });
}

export function prev(): void {
  const playlist = playbackList();
  if (!playlist || !playlist.songs.length) return;
  if (playlist.songs.length === 1 || (likedQueue && !isLiked(songId!))) {
    loadSong(playlist.songs[playlist.songs.length - 1]!.id, { startAt: 0 });
    return;
  }

  /* 随机播放：上一首 = 真的退回到上一首（历史栈顶），不是再随机一首。
     这里不套「听超过 3 秒先从头放」那条 —— 随机模式下历史里明明有上一首，
     按上一首却原地重放会让人以为按坏了。历史空（刚进页面 / 只听过这一首）
     才退化成「从头再来」。 */
  if (mode === 'shuffle') {
    let back = history.pop();
    while (back && likedQueue && !isLiked(back)) back = history.pop();
    if (back) {
      loadSong(back, { autoplay: true, remember: false });
      return;
    }
    const el = ensureAudio();
    if (el && audioSongId === songId) {
      el.currentTime = 0;
      if (el.paused) playback?.play();
    }
    return;
  }

  /* 列表循环：按「上一首」就是换上一首 —— 第 1 首的上一首是最后一首（下标取模，首尾相接）。
     以前这里套了一条「已经放了 3 秒以上就先把这首从头放」的规则，结果听了一会儿
     （尤其是在全屏里听）按上一首只会把当前这首重播，看着像按钮坏了，所以去掉了。
     只有歌单里就一首歌的时候没有「上一首」可退，才退化成从头再来。 */
  const index = playlist.songs.findIndex((item) => item.id === songId);
  const safeIndex = index < 0 ? 0 : index;
  const target = playlist.songs[(safeIndex - 1 + playlist.songs.length) % playlist.songs.length];
  if (target) loadSong(target.id, { autoplay: true });
}

export function seek(seconds: number): void {
  const el = ensureAudio();
  if (!el || !Number.isFinite(seconds)) return;
  const target = Math.max(0, seconds);
  const song = currentSong();
  resumeHint = null;

  // 这首歌还没加载过（刚进页面、一直没按播放）：先把音源挂上，
  // 位置记在 pendingSeek 里，metadata 到了再真跳 —— 否则点歌词没反应。
  if (song && audioSongId !== song.id) {
    pendingSeek = target;
    loadSong(song.id, { autoplay: false });
    emit('change');
    return;
  }

  // 元数据还没到（readyState = HAVE_NOTHING）时 currentTime 是写不进去的
  if (el.readyState === 0 || !audioMetaReady) {
    pendingSeek = target;
    el.preload = 'auto';
    save();
    emit('change');
    return;
  }

  pendingSeek = null;
  el.currentTime = Math.min(target, Number.isFinite(el.duration) ? el.duration : target);
  save();
  emit('change');
}

export function applyResumeHint(): void {
  if (!resumeHint || resumeHint.songId !== songId) return;
  const target = resumeHint.time;
  resumeHint = null;
  seek(target);
}

export function dismissResumeHint(): void {
  if (!resumeHint) return;
  resumeHint = null;
  emit('change');
}

export function setVolume(value: number): void {
  volume = Math.max(0, Math.min(1, value));
  if (muted && volume > 0) muted = false;
  // 用户亲手拖音量：正在跑的渐变立刻作废，听手感（淡出没走完的暂停照样执行）
  const after = stopFade();
  if (audio) applyGain(targetVolume());
  after?.();
  save();
  emit('change');
}

export function toggleMute(): void {
  muted = !muted;
  const after = stopFade();
  if (audio) applyGain(targetVolume());
  after?.();
  save();
  emit('change');
}

export function setMode(value: PlayMode): void {
  mode = value;
  shuffleBag = [];
  save();
  emit('change');
}

export function cycleMode(): PlayMode {
  const order: PlayMode[] = ['list', 'one', 'shuffle'];
  setMode(order[(order.indexOf(mode) + 1) % order.length]!);
  return mode;
}

export function setPlaylist(id: string, options: { autoplay?: boolean } = {}): void {
  const playlist = playlists.find((item) => item.id === id);
  if (!playlist || !playlist.songs.length) return;
  playlistId = id;
  useLikedQueue(false);
  shuffleBag = [];
  const first = playlist.songs[0]!;
  loadSong(first.id, { autoplay: options.autoplay ?? false });
}

/* ---------------- 系统媒体控件（锁屏 / 耳机按键） ---------------- */

let mediaSessionBound = false;

function syncMediaSession(): void {
  const session = navigator.mediaSession;
  if (!session) return;
  const song = currentSong();
  if (!song) return;

  try {
    session.metadata = new MediaMetadata({
      title: song.title,
      artist: song.artist,
      album: song.album || currentPlaylist()?.name || '',
      artwork: song.cover ? [{ src: song.cover, sizes: '512x512', type: 'image/jpeg' }] : [],
    });
  } catch {
    /* 老浏览器不支持就用默认的 */
  }

  if (mediaSessionBound) return;
  mediaSessionBound = true;

  const handlers: Array<[MediaSessionAction, () => void]> = [
    ['play', () => toggle()],
    ['pause', () => pause()],
    ['nexttrack', () => next()],
    ['previoustrack', () => prev()],
  ];

  for (const [action, handler] of handlers) {
    try {
      session.setActionHandler(action, handler);
    } catch {
      /* 不支持某个动作就跳过 */
    }
  }
}

function updateMediaPosition(): void {
  const session = navigator.mediaSession;
  if (!session || !audio || typeof session.setPositionState !== 'function') return;
  if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
  try {
    session.setPositionState({
      duration: audio.duration,
      position: Math.min(audio.currentTime, audio.duration),
      playbackRate: audio.playbackRate || 1,
    });
  } catch {
    /* 部分浏览器在暂停时调用会抛错，忽略 */
  }
}

/* ---------------- 初始化 ---------------- */

let started = false;

/** 播放器是否已经「上线」（有歌、有音频元素、数据读到） */
export function isReady(): boolean {
  return ready;
}

function openSharedSong(): boolean {
  if (!document.querySelector('[data-music-page]')) return false;
  const url = new URL(location.href);
  const id = url.searchParams.get('song');
  const song = id && findSong(id);
  if (!song) return false;
  const time = Number(url.searchParams.get('t'));
  useLikedQueue(false);
  const validTime = Number.isFinite(time) && time > 0 && (!song.duration || time < song.duration + 1);
  loadSong(song.id, { startAt: validTime ? time : 0 });
  // 链接只定位一次，后续刷新沿用用户最新的播放进度。
  url.searchParams.delete('song');
  url.searchParams.delete('t');
  window.history.replaceState(window.history.state, '', url);
  return true;
}

function start(): void {
  if (started) {
    openSharedSong();
    return;
  }
  readData();
  if (!ready) return;
  started = true;

  const resume = restore();
  ensureAudio();
  onLikesChange(() => {
    if (likedQueue) {
      shuffleBag = [];
      if (!likedSongs().length) useLikedQueue(false);
    }
    emit('change');
  });

  // 暂停和跳转已经单独保存。闲置标签页退出时不要覆盖其他页面的新进度。
  const saveIfPlaying = () => {
    if (audio && !audio.paused) save();
  };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return saveIfPlaying();
    if (backgroundFailure) {
      showToast(backgroundFailure, 'music');
      backgroundFailure = '';
    }
    if (sourceNode && audioContext && audioContext.state !== 'running' && !audio?.paused) {
      void audioContext.resume().catch(() => {});
    }
  });
  window.addEventListener('pagehide', saveIfPlaying);

  // 暂停时只显示上次进度，等用户按播放才加载音源。
  if (openSharedSong()) return;
  if (resume && songId) loadSong(songId);
  else emit('change');
}

/**
 * 组件里直接调用一次即可：内部做了幂等，ClientRouter 换页重复调用没副作用。
 */
export function setupPlayer(): void {
  onPageLoad(start);
}

/* 模块被 import 的瞬间也尝试启动一次 */
setupPlayer();
