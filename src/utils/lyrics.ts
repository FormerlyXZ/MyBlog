import type { LyricLine } from '../scripts/lyric-words';

/* ---------------- LRC 解析 ---------------- */

const TIME_TAG = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
const BILINGUAL_GAP = /\s{2,}/;

/**
 * 解析歌词文本。
 * 支持 [mm:ss.xx] 时间轴（一行多个也可以）、[offset:] 校正，
 * 没有时间轴就当纯文本歌词（只滚动，不高亮）。
 */
export function parseLyrics(raw: string): { lines: LyricLine[]; synced: boolean } {
  const text = (raw || '').replace(/\r\n?/g, '\n').trim();
  if (!text) return { lines: [], synced: false };

  const lines: LyricLine[] = [];
  const timed = new Map<number, LyricLine>();
  let offsetMs = 0;

  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;

    const meta = /^\[(ti|ar|al|by|au|id|la|length|lr|offset|re|tool|ve|#):(.*)\]$/i.exec(line);
    if (meta) {
      if (meta[1]!.toLowerCase() === 'offset') offsetMs = Number(meta[2]) || 0;
      continue;
    }

    const prefix = /^(?:\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\][ \t]*)+/.exec(line)?.[0];
    // 歌手标记后也可能有多个空格，真正的译文分隔符在唱词之后。
    const body = line.slice(prefix?.length ?? 0).replace(/^([^:：\s]+[:：])\s{2,}/, '$1 ');
    const parts = body.split(BILINGUAL_GAP).map((part) => part.trim()).filter(Boolean);
    const [content = '', ...translations] = parts;
    if (!prefix) {
      lines.push({ time: null, text: content, translations });
      continue;
    }
    for (const [, minutes, seconds, fraction = ''] of prefix.matchAll(TIME_TAG)) {
      const ms = (Number(minutes) * 60 + Number(seconds)) * 1000 + Number(fraction.padEnd(3, '0'));
      const existing = timed.get(ms);
      if (!existing) {
        timed.set(ms, { time: ms / 1000, text: content, translations });
      } else if (content && !existing.text) {
        existing.text = content;
        existing.translations = translations;
      } else if (content) {
        const unique = new Set([existing.text, ...(existing.translations ?? []), content, ...translations]);
        unique.delete(existing.text);
        existing.translations = [...unique];
      }
    }
  }

  const synced = timed.size > 0;
  if (synced) {
    lines.push(...timed.values());
    lines.sort((a, b) => (a.time ?? 0) - (b.time ?? 0));
    if (offsetMs) {
      for (const item of lines) {
        if (item.time !== null) item.time = Math.max(0, item.time - offsetMs / 1000);
      }
    }
  }

  return { lines, synced };
}
