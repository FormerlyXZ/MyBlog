import { request } from '../utils/site';
import { createPlayTracker } from '../utils/play-tracker';

/** 所有端（无论是否登录）实际听满 30 秒即上报播放量 +1。 */
export function trackPlays(audio: HTMLAudioElement, currentId: () => string | null) {
  createPlayTracker(audio, currentId, {
    report: (id) => request('/api/music/play', { method: 'POST', body: { id }, keepalive: true }),
  });
}
