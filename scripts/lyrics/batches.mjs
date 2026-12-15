import { createHash } from 'node:crypto';
import { parseLyrics } from '../../src/utils/lyrics.ts';
import { sourceHash } from './timings.mjs';

export function isInstrumental(lines) {
  const texts = lines.map(line => line.text.trim()).filter(Boolean);
  return texts.length > 0 && texts.every(text =>
    /^(?:纯音乐(?:请欣赏)?|純音樂(?:請欣賞)?|instrumental)$/i.test(text.replace(/[\s\p{P}]/gu, '')));
}

// 把长歌优先分给当前总时长最短的一组。各运行器从同一提交独立算出相同的分组。
export function planBatches(songs, timings, preview = false) {
  const pending = (preview ? songs.slice(-10) : songs).filter(song => {
    if (!preview && timings[song.id]?.hash === sourceHash(song)) return false;
    const { synced, lines } = parseLyrics(song.lyrics);
    return synced && !isInstrumental(lines);
  });
  const seconds = song => Number(song.duration) || 240;
  const groups = Array.from({ length: Math.min(4, pending.length) }, () => ({ songs: [], seconds: 0 }));
  for (const song of pending.sort((a, b) => seconds(b) - seconds(a))) {
    const group = groups.reduce((a, b) => a.seconds <= b.seconds ? a : b);
    group.songs.push(song);
    group.seconds += seconds(song);
  }
  return groups;
}

// 连同原时间轴一起校验，避免覆盖计算期间站长手工校正的字词。
export function timingDigest(entry) {
  return createHash('sha256').update(JSON.stringify(entry ?? null)).digest('hex');
}

export function mergeBatches(songs, timings, results, preview = false) {
  const current = new Map(songs.map(song => [song.id, song]));
  const merged = new Map(Object.entries(timings));
  let updated = 0;
  for (const { id, hash, lines, before } of results) {
    const song = current.get(id);
    const existing = merged.get(id);
    if (!song || sourceHash(song) !== hash || timingDigest(existing) !== before ||
        (!preview && existing?.hash === hash)) continue;
    merged.set(id, { hash, lines });
    updated++;
  }
  return { timings: Object.fromEntries(merged), updated };
}
