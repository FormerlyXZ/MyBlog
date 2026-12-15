import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeBatches, planBatches, timingDigest } from './batches.mjs';
import { sourceHash } from './timings.mjs';

const song = (id, duration = 100, lyrics = '[00:01]歌') => ({ id, src: id + '.m4a', duration, lyrics });
const result = (s, previous) => ({
  id: s.id, hash: sourceHash(s), before: timingDigest(previous), lines: { 1000: [[1, 1000, 1200]] },
});

test('只分配可对齐的新歌，不误跳过含纯音乐提示的演唱歌曲', () => {
  const done = song('done');
  const songs = [done, song('a', 1, '无时间戳'), song('b', 1, '[00:01.580]纯音乐，请欣赏'),
    song('c', 1, '[00:00]Instrumental'), song('d', 1, '[00:00]纯音乐\n[00:01]歌')];
  const current = { done: result(done) };
  assert.deepEqual(planBatches(songs, current), [{ songs: [songs[4]], seconds: 1 }]);
  assert.deepEqual(planBatches(songs.slice(0, 4), current), []);
  assert.equal(planBatches([{ ...done, src: 'new' }], current).length, 1);
});

test('时长均衡，最多四组，不遗漏也不重复，测速只取最后十首', () => {
  const songs = Array.from({ length: 12 }, (_, i) => song(String(i), i + 1));
  const groups = planBatches(songs, {});
  assert.deepEqual(groups.map(g => g.seconds), [21, 20, 19, 18]);
  assert.deepEqual(new Set(groups.flatMap(g => g.songs)), new Set(songs));
  const preview = planBatches(songs, Object.fromEntries(songs.map(s => [s.id, result(s)])), true);
  assert.deepEqual(new Set(preview.flatMap(g => g.songs)), new Set(songs.slice(-10)));
});

test('计算期间新增、删除、改词、换音源或手工校正，仅合并仍匹配的结果', () => {
  const [a, b, c, d, e, f] = 'abcdef'.split('').map(id => song(id));
  const old = { hash: 'old', lines: { 1000: 900 } };
  const current = { a: old, e: { ...old, lines: { 1000: 950 } }, f: result(f) };
  const latest = [f, { ...e }, { ...d, lyrics: '改词' }, { ...c, src: 'new' }, { ...a, title: '改名' }];
  const results = [a, b, c, d, e].map(s => result(s, s === a || s === e ? old : undefined));
  const { timings, updated } = mergeBatches(latest, current, results);
  assert.equal(updated, 1);
  assert.deepEqual(timings, { ...current, a: { hash: sourceHash(a), lines: results[0].lines } });
  assert.equal(mergeBatches(latest, timings, results).updated, 0);
  assert.equal(current.a, old);
});

test('部分成功后只补缺失项，保留新生成和已有的时间轴', () => {
  const songs = [song('a'), song('b'), song('c')];
  const { timings } = mergeBatches(songs, { c: result(songs[2]) }, [result(songs[0])]);
  assert.deepEqual(planBatches(songs, timings), [{ songs: [songs[1]], seconds: 100 }]);
  assert.equal(mergeBatches(songs, timings, [result(songs[0], timings.a)]).updated, 0);
});
