/** 原 LRC 毫秒时间 → 按原文顺序排列的 [UTF-16 长度, 起点毫秒, 终点毫秒]。 */
type Word = [length: number, start: number, end: number];
/** 数字仅校正句首毫秒，适用于原 LRC 有明显时差但缺少可靠逐字位置的句子。 */
export type WordTimings = Record<string, Word[] | number>;

export interface LyricLine {
  time: number | null;
  text: string;
  translations?: string[];
  words?: Word[];
}

export function attachWordTimings(lines: LyricLine[], timings?: WordTimings): void {
  if (!timings) return;
  for (const line of lines) {
    if (line.time === null) continue;
    const words = timings[Math.round(line.time * 1000)];
    if (typeof words === 'number' && Number.isSafeInteger(words) && words >= 0) {
      line.time = words / 1000;
      continue;
    }
    if (!Array.isArray(words) || !words.length) continue;
    let length = 0;
    let last = 0;
    const valid = words.every((unit) => {
      if (!Array.isArray(unit) || unit.length !== 3 || !unit.every(Number.isSafeInteger)) return false;
      const [size, start, end] = unit;
      if (!(size > 0 && start >= last && end > start)) return false;
      length += size;
      last = end;
      return true;
    });
    if (!valid || length !== line.text.length) continue;
    line.words = words;
    line.time = words[0]![1] / 1000;
  }
  // 两种精度交界时，让已对齐的尾音唱完再显示下一句，避免裁掉最后几个字。
  for (let i = 1; i < lines.length; i++) {
    const prev = lines[i - 1]?.words?.at(-1);
    const line = lines[i]!;
    if (!prev || line.words || line.time === null) continue;
    const end = prev[2] / 1000;
    if (end > line.time && end <= (lines[i + 1]?.time ?? Infinity)) line.time = end;
  }
}

/** 只拆正在播放的原文。切句后恢复文本节点，不给整首歌常驻几千个 span。 */
export function highlightWords(line: LyricLine, ...targets: (Element | null | undefined)[]) {
  const words = line.words;
  if (!words) return null;
  const rows = targets.filter((el): el is Element => !!el);
  const spans = rows.map((row) => {
    const fragment = document.createDocumentFragment();
    let offset = 0;
    const elements = words.map(([length]) => {
      const text = line.text.slice(offset, offset + length);
      offset += length;
      const span = document.createElement('span');
      span.className = 'mu-word';
      // 同行歌手名保留原样，进度只扫过实际唱出的字词。
      const prefix = offset === length ? text.match(/^[^：:]+[：:]\s*/)?.[0] ?? '' : '';
      const sung = text.slice(prefix.length).trimEnd();
      span.textContent = sung;
      // 词间空格参与正常换行，不占用扫光时长。
      fragment.append(prefix, span, text.slice(prefix.length + sung.length));
      return span;
    });
    row.replaceChildren(fragment);
    return elements;
  });

  const progress = words.map(() => 0);
  return {
    sync(seconds: number) {
      const ms = seconds * 1000;
      words.forEach(([, start, end], i) => {
        const percent = Math.round(100 * Math.max(0, Math.min(1, (ms - start) / (end - start))));
        if (progress[i] === percent) return;
        progress[i] = percent;
        for (const row of spans) row[i]!.style.setProperty('--mu-sung', percent + '%');
      });
    },
    spansFor(target: Element | null | undefined): HTMLSpanElement[] | null {
      if (!target) return null;
      const index = rows.indexOf(target);
      return index >= 0 ? spans[index]! : null;
    },
    clear() {
      for (const row of rows) row.textContent = line.text;
    },
  };
}
