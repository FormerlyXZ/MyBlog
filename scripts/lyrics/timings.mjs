import { createHash } from 'node:crypto';

export function sourceHash(song) {
  return createHash('sha256').update(JSON.stringify([song.src.trim(), song.lyrics?.trim()])).digest('hex');
}

// 慢歌的一句可能包含两个乐句。停顿后仍有多个稳定音节时保留留白，
// 只有一个孤立尾词时不能把它拖到间奏。
function supportedPause({ units, issues }) {
  if (issues.some((issue) => !['句中长停顿', '字词时长过短'].includes(issue))) return false;
  return units.every((word, i) => {
    if (!i || word[1] - units[i - 1][2] <= 1.6) return true;
    return word[1] - units[i - 1][2] <= 3.5 && i + 1 < units.length &&
      Math.max(word[3], units[i + 1][3]) >= 0.3;
  });
}

function locate(row, rows) {
  if (row.issues.includes('两次定位不一致') && row.units.some(([, start, end]) => end - start > 2.2)) return;
  if (row.issues.includes('句中长停顿')) {
    if (supportedPause(row)) return row;
    const repeats = rows.filter((other) => other !== row && other.text === row.text);
    if (row.issues.length === 1 && repeats.some((other) =>
      other.units.length === row.units.length && other.units.every((unit, i) =>
        Math.abs((unit[1] - other.units[0][1]) - (row.units[i][1] - row.units[0][1])) < 0.3
      )
    )) return row;
    return repeats.find((other) => !other.issues.length);
  }
  if (row.issues.includes('句首偏移较大')) return;
  if (row.issues.includes('人声线索少') && row.issues.includes('两次定位不一致')) return;
  return row;
}

const ms = (value) => Math.round(value * 1000);

function wordsFor(row, source) {
  const offset = row.lrc - source.lrc;
  const words = source.units.map(([text, start, end]) => [text.length, ms(start + offset), ms(end + offset)]);
  // 相邻音节粘连时给短音留出可见时间，不改整句的起止点。
  for (const [i, word] of words.entries()) {
    if (word[2] - word[1] >= 60) continue;
    const prev = words[i - 1], next = words[i + 1];
    if (next && next[2] - word[1] >= 160 && next[1] === word[2]) word[2] = next[1] = word[1] + 80;
    else if (prev && word[2] - prev[1] >= 160 && prev[2] === word[1]) word[1] = prev[2] = word[2] - 80;
  }
  return words;
}

/** 写入前按播放器实际解析出的原文、时间和行序核对。 */
export function makeTimings(parsed, aligned) {
  const rows = new Map(aligned.lines.map((row) => [ms(row.lrc), row]));
  const lines = {};
  let boundary = ms(aligned.duration);
  // 从后向前检查，让逐行回退、歌手提示和逐字行的起点始终有序。
  for (let i = parsed.length - 1; i >= 0; --i) {
    const line = parsed[i];
    if (line.time === null) continue;
    const key = ms(line.time);
    const row = rows.get(key);
    const source = row && locate(row, aligned.lines);
    if (source && source.units.map(([text]) => text).join('') === line.text) {
      const words = wordsFor(row, source);
      const first = words[0][1];
      const last = words.at(-1);
      if (first >= 0 && first < boundary && last[1] < boundary && last[2] <= boundary + 300) {
        last[2] = Math.min(last[2], boundary);
        lines[key] = words;
        boundary = first;
        continue;
      }
    }
    // 下一句仅逐行显示时，原 LRC 可能比实际人声早。给上一句尾音留出
    // 最多 1.2 秒，且至少保留该逐行句一半的显示时间。
    const following = parsed[i + 1];
    const next = following ? Math.min(boundary, ms(following.time)) : boundary;
    boundary = key + Math.min(1200, Math.max(0, Math.floor((next - key) / 2)));
  }
  // 前一行采用 LRC 时，不能让后一行提前到它之前。
  let previous = -1;
  for (const line of parsed) {
    if (line.time === null) continue;
    const key = ms(line.time);
    if (lines[key]?.[0][1] <= previous) delete lines[key];
    previous = lines[key]?.[0][1] ?? key;
  }
  return fillUncertain(parsed, aligned, lines);
}

// 两次推理的起点相差较大或声学信号太弱时，不能把这个点当成边界。
function reliable(unit) {
  const [, start, end, score, delta = 0] = unit;
  return score >= 0.2 && delta <= 200 && end - start >= 0.06 && end - start <= 2.2;
}

// 每段只在相邻的可靠起点之间插值。英文单词整体占一个位置，空格不单独计时。
export function interpolate(units, start, end) {
  const n = units.length;
  if (!n || end - start < n) return;
  const step = Math.min(60, Math.floor((end - start) / n));
  const times = [start];
  let left = 0;
  for (let i = 1; i <= n; i++) {
    const right = i === n ? end : ms(units[i][1]);
    if (i < n && (!reliable(units[i]) || right < times[left] + step * (i - left) ||
      right > end - step * (n - i))) continue;
    for (let j = left + 1; j <= i; j++) {
      times[j] = times[left] + Math.round((right - times[left]) * (j - left) / (i - left));
    }
    left = i;
  }
  return units.map(([text], i) => [text.length, times[i], times[i + 1]]);
}

/** 只补演唱原文，跳过作词、编曲、独立歌手标记和译文。 */
export function fillUncertain(parsed, aligned, lines) {
  const rows = new Map(aligned.lines.map((row) => [ms(row.lrc), row]));
  const startAt = (line) => {
    if (!line) return ms(aligned.duration);
    const key = ms(line.time);
    const value = lines[key];
    return Array.isArray(value) ? value[0][1] : value ?? key;
  };
  let previousEnd = 0;
  for (let i = 0; i < parsed.length; i++) {
    const line = parsed[i];
    if (line.time === null) continue;
    const key = ms(line.time);
    const existing = lines[key];
    const row = rows.get(key);
    if (Array.isArray(existing)) {
      previousEnd = existing.at(-1)[2];
      // 整句定位可用，但局部推理不一致时也只替换有疑问的区间。
      if (row?.units.some((u) => u[4] > 200) && !row.issues.includes('句中长停顿')) {
        const units = row.units.map((u, j) => [u[0], existing[j][1] / 1000, existing[j][2] / 1000, 1, u[4]]);
        lines[key] = interpolate(units, existing[0][1], previousEnd) ?? existing;
      }
      continue;
    }
    if (!row?.units.length || row.units.map((u) => u[0]).join('') !== line.text) {
      previousEnd = Math.max(previousEnd, startAt(line));
      continue;
    }
    const units = row.units;
    const next = startAt(parsed[i + 1]);
    const first = units[0], last = units.at(-1);
    const hint = startAt(line);
    const onset = reliable(first) && Math.abs(ms(first[1]) - hint) < 600 ? ms(first[1]) : hint;
    const start = Math.max(previousEnd, Math.min(onset, next - 60 * units.length));
    // 尾奏或长间奏不能被分摊给最后几个字。
    const limit = Math.min(next, start + Math.max(2000, units.length * 850));
    const tail = ms(last[2]);
    const end = reliable(last) && tail > start + units.length * 80 && tail <= limit
      ? tail : Math.min(limit, start + Math.max(1600, units.length * 500));
    const words = interpolate(units, start, end);
    if (words) {
      lines[key] = words;
      previousEnd = end;
    }
  }
  return lines;
}

/** 每句一行，便于在版本库中检查时间轴变化。 */
export function serializeTimings(data) {
  const entries = Object.entries(data).map(([id, { hash, lines }]) => {
    const rows = Object.entries(lines).map(([key, words]) => '      "' + key + '": ' + JSON.stringify(words));
    return '  ' + JSON.stringify(id) + ': {\n    "hash": "' + hash + '",\n    "lines": {\n' + rows.join(',\n') + '\n    }\n  }';
  });
  return '{\n' + entries.join(',\n') + '\n}\n';
}
