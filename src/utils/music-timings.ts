/** 仅供 Astro 构建使用。音源或 LRC 被替换后，旧的逐字时间轴自动失效。 */
import { createHash } from 'node:crypto';
import timingData from '../../config/music-timings.json';
import { MUSIC } from './music';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const index = new Map(Object.entries(timingData));
export const timingFiles = new Map<string, string>();
export const timingUrls: Record<string, string> = {};

for (const { songs } of MUSIC.playlists) {
  for (const song of songs) {
    const entry = index.get(song.id);
    if (!entry || !song.lyrics) continue;
    if (sha256(JSON.stringify([song.src, song.lyrics])) !== entry.hash) continue;

    // 校正个别字词后 URL 也会变化，防止 CDN 沿用旧数据。
    const content = JSON.stringify(entry.lines);
    const key = sha256(content).slice(0, 24);
    timingFiles.set(key, content);
    timingUrls[song.id] = `/music/timings/${key}.json`;
  }
}
