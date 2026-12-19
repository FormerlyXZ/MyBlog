import { request } from '../utils/site';

/** 只累加音频实际前进的时间。快进、等待缓冲和暂停不贡献播放时长。 */
export function trackPlays(audio: HTMLAudioElement, currentId: () => string | null) {
  let id: string | null = null;
  let listened = 0;
  let position = 0;
  let clock = 0;
  let reported = false;
  let attempt = 0;

  function baseline() {
    position = audio.currentTime;
    clock = performance.now();
  }
  function reset() {
    attempt++;
    id = currentId();
    listened = 0;
    reported = false;
    baseline();
  }
  // 断线重载同一首时保留已累计的秒数和上报状态。
  audio.addEventListener('loadstart', () => {
    if (id !== currentId()) reset();
    else baseline();
  });
  audio.addEventListener('playing', baseline);
  audio.addEventListener('seeked', baseline);
  audio.addEventListener('ended', reset);
  audio.addEventListener('timeupdate', () => {
    if (id !== currentId()) reset();
    if (reported || !id || audio.seeking || audio.paused || audio.readyState < 2) return;
    const step = Math.min(audio.currentTime - position, (performance.now() - clock) / 1000);
    baseline();
    listened += Math.max(0, step);
    if (listened < 30) return;
    reported = true;
    const version = attempt;
    void request('/api/music/play', { method: 'POST', body: { id } }).catch(() => {
      if (version === attempt) {
        // 网络故障时继续听一段再重试，避免每次 timeupdate 都发请求。
        listened = 20;
        reported = false;
      }
    });
  });
}
