const STALL_MS = 12_000;
const RETRY_DELAYS = [500, 1800];

// 浏览器会把 404、跨域失败和格式不支持都归为 MEDIA_ERR_SRC_NOT_SUPPORTED。
// 只在反复失败后检查响应，服务器不支持分段时也不下载整首。
async function failureReason(src: string, code: number, signal: AbortSignal): Promise<string> {
  if (!code) return '缓冲超时';
  if (code === 3) return '音频解码失败';
  if (code === 1) return '加载被中断';
  try {
    const response = await fetch(src, { headers: { Range: 'bytes=0-0' }, signal });
    void response.body?.cancel().catch(() => {});
    const status = response.status;
    if (status === 404 || status === 410) return '音频文件不存在';
    if (status === 401 || status === 403) return '音频访问被拒绝';
    if (status === 429) return '请求过于频繁';
    if (!response.ok) return `音频服务异常（${status}）`;
    if (code === 4) return '音频格式不支持或文件损坏';
  } catch {
    return '网络或音频访问异常';
  }
  return '音频传输中断';
}

interface PlaybackHandlers {
  reload: (allowNative: boolean) => void;
  failed: (reason: string) => void;
  blocked: () => void;
  stable: () => void;
  offline: () => void;
}

/** 与同一个持久化 audio 一起存活。换歌、暂停都会使旧的异步回调失效。 */
export function createPlayback(audio: HTMLAudioElement, handlers: PlaybackHandlers) {
  let generation = 0;
  let active = false;
  let pending = false;
  let offline = false;
  let retries = 0;
  let timer = 0;
  let probe: AbortController | null = null;
  let position = 0;
  let lastProgress = 0;
  let played = 0;

  function cancel() {
    generation++;
    window.clearTimeout(timer);
    probe?.abort();
    probe = null;
    active = pending = offline = false;
    retries = 0;
  }

  function waitForNetwork() {
    window.clearTimeout(timer);
    pending = offline = true;
    handlers.offline();
  }

  function reload(native: boolean) {
    if (!navigator.onLine) return waitForNetwork();
    generation++;
    pending = offline = false;
    handlers.reload(native);
    attempt();
  }

  async function recover(code: number) {
    if (!active || pending) return;
    pending = true;
    window.clearTimeout(timer);
    if (!navigator.onLine) return waitForNetwork();
    const delay = RETRY_DELAYS[retries];
    if (delay !== undefined) {
      timer = window.setTimeout(() => {
        retries++;
        reload(code === 4 && retries === RETRY_DELAYS.length);
      }, delay);
      return;
    }

    const token = generation;
    const controller = new AbortController();
    probe = controller;
    timer = window.setTimeout(() => controller.abort(), 3000);
    const reason = await failureReason(audio.src, code, controller.signal);
    if (token !== generation || probe !== controller) return;
    if (!navigator.onLine) return waitForNetwork();
    cancel();
    handlers.failed(reason);
  }

  function progress() {
    if (!active || audio.paused || audio.error || audio.seeking || audio.currentTime === position) return;
    const now = Date.now();
    // 只累计实际前进的时间，长时间卡顿或拖动进度条都不能重置重试额度。
    const delta = Math.min(audio.currentTime - position, (now - lastProgress) / 1000);
    position = audio.currentTime;
    lastProgress = now;
    if (played < 4) {
      played += Math.max(0, delta);
      if (played >= 4) {
        retries = 0;
        handlers.stable();
      }
    }
    if (pending) {
      // 缓冲自行恢复，取消计划中的重载。
      probe?.abort();
      probe = null;
      pending = offline = false;
      window.clearTimeout(timer);
      timer = window.setTimeout(check, STALL_MS);
    }
  }

  function check() {
    if (!active || pending) return;
    progress();
    const remaining = STALL_MS - (Date.now() - lastProgress);
    if (remaining <= 0) void recover(audio.error?.code ?? 0);
    else timer = window.setTimeout(check, remaining);
  }

  function wake() {
    if (!active) return;
    if (offline && navigator.onLine) {
      retries = 0;
      reload(false);
    } else if (!pending) {
      window.clearTimeout(timer);
      check();
    }
  }

  function attempt(onPlaying?: () => void) {
    active = true;
    const token = generation;
    lastProgress = Date.now();
    played = 0;
    position = audio.currentTime;
    timer = window.setTimeout(check, STALL_MS);
    void audio.play().then(() => {
      if (token === generation) onPlaying?.();
    }, (error: DOMException) => {
      if (token !== generation || pending) return;
      if (error.name === 'NotAllowedError') {
        cancel();
        handlers.blocked();
      } else if (error.name !== 'AbortError' || audio.error) {
        void recover(audio.error?.code ?? 4);
      }
    });
  }

  audio.addEventListener('error', () => {
    if (audio.error) void recover(audio.error.code);
  });
  audio.addEventListener('waiting', () => {
    if (active && !pending && !navigator.onLine) waitForNetwork();
  });
  audio.addEventListener('timeupdate', progress);
  audio.addEventListener('pause', () => {
    if (audio.paused && !audio.error && !pending) cancel();
  });
  window.addEventListener('online', wake);
  window.addEventListener('pageshow', wake);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) wake();
  });

  return {
    play(onPlaying?: () => void) {
      cancel();
      attempt(onPlaying);
    },
    cancel,
    get pending() { return pending; },
  };
}
