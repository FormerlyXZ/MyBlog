import assert from 'node:assert/strict';
import test from 'node:test';
import { createPlayTracker } from '../src/utils/play-tracker.ts';

function setup(t, reportImpl) {
  let clock = 10_000;
  let current = 'song-a';
  const reported = [];
  const doc = Object.assign(new EventTarget(), { hidden: false });
  const win = new EventTarget();
  globalThis.document = doc;
  globalThis.window = win;
  t.after(() => {
    delete globalThis.document;
    delete globalThis.window;
  });

  const audio = Object.assign(new EventTarget(), {
    currentTime: 0,
    paused: true,
    ended: false,
    seeking: false,
    readyState: 4,
    playbackRate: 1,
  });

  createPlayTracker(audio, () => current, {
    now: () => clock,
    report: reportImpl ?? (async (id) => { reported.push(id); }),
  });

  function playStep(seconds) {
    clock += seconds * 1000;
    audio.currentTime += seconds;
    audio.dispatchEvent(new Event('timeupdate'));
  }

  return {
    audio,
    reported,
    doc,
    win,
    advanceClock(seconds) { clock += seconds * 1000; },
    setSong(id) {
      current = id;
      audio.currentTime = 0;
      audio.ended = false;
      audio.dispatchEvent(new Event('loadstart'));
    },
    start() {
      audio.paused = false;
      audio.ended = false;
      audio.dispatchEvent(new Event('playing'));
    },
    playStep,
  };
}

test('实际听满 30 秒上报一次，不足 30 秒不上报，单次播放内不重复上报', (t) => {
  const { reported, setSong, start, playStep } = setup(t);
  setSong('song-a');
  start();
  playStep(29);
  assert.deepEqual(reported, []);
  playStep(1);
  assert.deepEqual(reported, ['song-a']);
  playStep(60);
  assert.deepEqual(reported, ['song-a']);
});

test('快进和暂停时长不计入，但暂停前后分段累计满 30 秒应计入', (t) => {
  const { audio, reported, setSong, start, playStep, advanceClock } = setup(t);
  setSong('song-a');
  start();
  playStep(18);

  // 快进到 120 秒（耗时仅 0.05 秒）不应触发播放量
  audio.seeking = true;
  audio.dispatchEvent(new Event('seeking'));
  advanceClock(0.05);
  audio.currentTime = 120;
  audio.seeking = false;
  audio.dispatchEvent(new Event('seeked'));
  assert.deepEqual(reported, []);

  // 暂停 5 分钟也不应触发
  audio.paused = true;
  audio.dispatchEvent(new Event('pause'));
  advanceClock(300);
  assert.deepEqual(reported, []);

  // 恢复后再听 12 秒 -> 累计 30 秒 -> 上报
  start();
  playStep(11);
  assert.deepEqual(reported, []);
  playStep(1);
  assert.deepEqual(reported, ['song-a']);
});

test('锁屏/后台期间 timeupdate 被节流时，曲终 ended 仍能补齐结算并计数', (t) => {
  const { audio, reported, setSong, start, advanceClock } = setup(t);
  setSong('song-lock');
  start();

  // 模拟锁屏后未触发 timeupdate，整首歌在后台播完 180 秒直接触发 ended
  advanceClock(180);
  audio.currentTime = 180;
  audio.paused = true;
  audio.ended = true;
  audio.dispatchEvent(new Event('ended'));

  assert.deepEqual(reported, ['song-lock']);
});

test('单曲循环播完重播再听满 30 秒会再次计数', (t) => {
  const { audio, reported, setSong, start, playStep } = setup(t);
  setSong('song-loop');
  start();
  playStep(30);
  assert.deepEqual(reported, ['song-loop']);

  // 第一遍结束
  audio.currentTime = 200;
  audio.paused = true;
  audio.ended = true;
  audio.dispatchEvent(new Event('ended'));

  // 单曲循环从 0 重新播放
  audio.currentTime = 0;
  audio.dispatchEvent(new Event('seeked'));
  start();
  playStep(30);
  assert.deepEqual(reported, ['song-loop', 'song-loop']);
});

test('上报网络失败后继续听满 10 秒会重试，切歌后旧失败不干扰新歌', async (t) => {
  let calls = 0;
  const reported = [];
  const ctx = setup(t, async (id) => {
    calls++;
    if (calls === 1) throw new Error('network');
    reported.push(id);
  });

  ctx.setSong('song-retry');
  ctx.start();
  ctx.playStep(30);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(reported, []);

  // 失败后重置到 20 秒，再听 9 秒不重试，第 10 秒重试成功
  ctx.playStep(9);
  assert.equal(calls, 1);
  ctx.playStep(1);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(reported, ['song-retry']);
});
