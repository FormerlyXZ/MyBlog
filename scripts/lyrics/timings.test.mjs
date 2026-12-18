import test from 'node:test';
import assert from 'node:assert/strict';
import { fillUncertain, interpolate, makeTimings } from './timings.mjs';
import { parseLyrics } from '../../src/utils/lyrics.ts';
import { attachWordTimings } from '../../src/scripts/lyric-words.ts';

test('歌手前缀后的空格不把唱词拆成译文，逐字位置与前端一致', () => {
  const { lines } = parseLyrics('[00:01]刘：  星空  sky\n[00:03]合：星空');
  assert.deepEqual(lines[0], { time: 1, text: '刘： 星空', translations: ['sky'] });
  const aligned = { duration: 6, lines: lines.map(({ text, time }) => ({
    text, lrc: time, issues: [], units: [[text.slice(0, -1), time, time + .5, .9], ['空', time + .5, time + 1, .9]],
  })) };
  attachWordTimings(lines, makeTimings(lines, aligned));
  assert.deepEqual(lines.map(l => l.words.map(w => w[0])), [[4, 1], [3, 1]]);
});

test('保留可靠的起点，两处不确定区间分别均分', () => {
  const units = [
    ['A ', 1, 1.2, .9], ['B ', 1.1, 1.2, .01], ['C ', 2, 2.1, .9],
    ['D ', 2.1, 2.4, .9, 500], ['E', 2.4, 2.7, .05],
  ];
  assert.deepEqual(interpolate(units, 1000, 2900), [
    [2, 1000, 1500], [2, 1500, 2000], [2, 2000, 2300], [2, 2300, 2600], [1, 2600, 2900],
  ]);
});

test('没有可用锚点时按单词均分，尾词不延伸到间奏，署名不参与', () => {
  const row = { lrc: 4, text: 'new day', issues: ['句中长停顿'], units: [
    ['new ', 4, 4.2, .01], ['day', 22, 22.8, .04],
  ] };
  const parsed = [{ time: 0, text: '作词' }, { time: 4, text: row.text }];
  assert.deepEqual(makeTimings(parsed, { lines: [row], duration: 35 }), {
    4000: [[4, 4000, 4800], [3, 4800, 5600]],
  });
});

test('补齐片段遵守前后句的实际播放边界', () => {
  const parsed = [{ time: 1, text: '前' }, { time: 2, text: '中间' }, { time: 3, text: '后' }];
  const existing = { 1000: [[1, 1000, 2200]], 2000: 2050, 3000: [[1, 2800, 3200]] };
  const row = { lrc: 2, text: '中间', units: [['中', 2, 2.1, .1], ['间', 3, 3.1, .1]] };
  const result = fillUncertain(parsed, { lines: [row], duration: 4 }, existing);
  assert.deepEqual(result[2000], [[1, 2200, 2500], [1, 2500, 2800]]);
});

test('过门中误识别的首字从后续稳定字头倒推，保留其余时间', () => {
  const row = { lrc: 1, text: '古：一二三四五', issues: ['句中长停顿'], units: [
    ['古：一', 1, 1.3, .01], ['二', 5, 5.25, .9], ['三', 5.25, 5.5, .9],
    ['四', 5.5, 5.75, .9], ['五', 5.75, 6, .9],
  ] };
  const result = makeTimings([{ time: 1, text: row.text }], { lines: [row], duration: 7 });
  assert.deepEqual(result[1000].map(w => w[1]), [4750, 5000, 5250, 5500, 5750]);
});

test('慢合唱按可靠字头分段补齐，不把数秒间隔挤到句首', () => {
  const row = { lrc: 1, text: '合：一二三四', issues: ['句中长停顿', '人声线索少'], units: [
    ['合：一', 1, 1.4, .06, 0], ['二', 4, 4.5, .07, 0],
    ['三', 8, 8.5, .04, 500], ['四', 10, 11, .08, 0],
  ] };
  const result = makeTimings([{ time: 1, text: row.text }], { lines: [row], duration: 17 });
  assert.deepEqual(result[1000], [[3, 1000, 4000], [1, 4000, 7000], [1, 7000, 10000], [1, 10000, 11000]]);
});
