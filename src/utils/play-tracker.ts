export const PLAY_THRESHOLD_SECONDS = 30;
const RETRY_RESET_SECONDS = 20;

export interface PlayTrackerOptions {
  /** 上报一次有效播放（实际听满阈值秒数） */
  report: (id: string) => Promise<unknown>;
  /** 墙钟读取函数（默认 Date.now，避免移动端锁屏时 performance.now 停走） */
  now?: () => number;
  /** 累计收听阈值（秒），默认 30 秒 */
  threshold?: number;
}

/**
 * 统计歌曲有效播放次数：实际收听累计满 30 秒即上报播放量 +1（不限登录状态）。
 *
 * 规则与边界处理：
 * - 只累加音频实际前进的时间，快进、拖动进度条、等待缓冲和暂停不计入。
 * - 使用 Date.now() 而非 performance.now() 作为墙钟上限：iOS Safari / 微信等
 *   移动端锁屏后台播放时，单调时钟可能随休眠暂停，墙钟仍能正常计时，同时依旧
 *   能拦住瞬间快进跳转。
 * - 在 pause / waiting / stalled / ended / visibilitychange / pagehide 时先结算
 *   未入账片段，避免移动端后台节流 timeupdate 导致整首听完却漏记。
 * - 一首歌播完（ended，含单曲循环）或切歌后重置计数，下次听满 30 秒再计 +1。
 */
export function createPlayTracker(
  audio: HTMLAudioElement,
  currentId: () => string | null,
  options: PlayTrackerOptions,
) {
  const { report: send } = options;
  const now = options.now ?? (() => Date.now());
  const threshold = options.threshold ?? PLAY_THRESHOLD_SECONDS;

  let id: string | null = null;
  let listened = 0;
  let position = 0;
  let clock = 0;
  let active = false;
  let reported = false;
  let attempt = 0;

  function baseline(isActive: boolean) {
    position = audio.currentTime;
    clock = now();
    active = isActive;
  }

  function reset() {
    attempt++;
    id = currentId();
    listened = 0;
    reported = false;
    baseline(false);
  }

  function submit(songId: string) {
    reported = true;
    const version = attempt;
    void send(songId).catch(() => {
      if (version === attempt) {
        // 网络波动时继续听一小段再重试，避免每次 timeupdate 连续发请求。
        listened = Math.min(listened, RETRY_RESET_SECONDS);
        reported = false;
      }
    });
  }

  function sample(allowPaused = false) {
    const activeId = currentId();
    if (id !== activeId) {
      reset();
      if (!activeId) return;
    }
    if (reported || !id || audio.seeking) return;

    const playingNow = !audio.paused && !audio.ended && audio.readyState >= 2;
    if (!allowPaused && !playingNow) {
      active = false;
      return;
    }
    if (!active) {
      if (playingNow) baseline(true);
      return;
    }

    const mediaDelta = audio.currentTime - position;
    const wallDelta = (now() - clock) / 1000;
    const rate = Number.isFinite(audio.playbackRate) && audio.playbackRate > 0 ? audio.playbackRate : 1;
    // 给 5% 计时器抖动宽容度，既不因细微误差少算，也完全拦住快进。
    const step = mediaDelta > 0 && wallDelta > 0 ? Math.min(mediaDelta, wallDelta * rate * 1.05) : 0;

    baseline(playingNow);
    listened += step;
    if (listened < threshold) return;
    submit(id);
  }

  // 断线重载同一首时保留已累计的秒数和上报状态。
  audio.addEventListener('loadstart', () => {
    if (id !== currentId()) reset();
    else baseline(false);
  });
  audio.addEventListener('playing', () => {
    if (id !== currentId()) reset();
    baseline(true);
  });
  audio.addEventListener('timeupdate', () => sample(false));
  audio.addEventListener('pause', () => {
    sample(true);
    active = false;
  });
  audio.addEventListener('waiting', () => {
    sample(true);
    active = false;
  });
  audio.addEventListener('stalled', () => {
    sample(true);
    active = false;
  });
  audio.addEventListener('seeking', () => {
    active = false;
  });
  audio.addEventListener('seeked', () => {
    if (id !== currentId()) reset();
    baseline(!audio.paused && !audio.ended && audio.readyState >= 2);
  });
  audio.addEventListener('ended', () => {
    sample(true);
    reset();
  });

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && !audio.paused) sample(false);
    });
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', () => {
      if (!audio.paused) sample(true);
    });
  }
}
