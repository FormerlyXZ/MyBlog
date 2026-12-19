import assert from 'node:assert/strict';
import test from 'node:test';
import { createPlayback } from '../src/scripts/music-recovery.ts';

function setup(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  globalThis.window = Object.assign(new EventTarget(), { setTimeout, clearTimeout });
  globalThis.document = new EventTarget();
  Object.defineProperty(navigator, 'onLine', { configurable: true, writable: true, value: true });
  t.after(() => {
    delete navigator.onLine;
    delete globalThis.window;
    delete globalThis.document;
  });
  const audio = Object.assign(new EventTarget(), {
    src: 'https://example.org/music.m4a',
    currentTime: 0,
    paused: false,
    play: async () => {},
  });
  const events = [];
  const playback = createPlayback(audio, {
    reload(native) { audio.error = null; events.push(native ? 'native' : 'reload'); },
    failed: reason => events.push(reason),
    blocked: () => events.push('blocked'),
    stable: () => events.push('stable'),
    offline: () => events.push('offline'),
  });
  const fail = code => {
    audio.error = { code };
    audio.dispatchEvent(new Event('error'));
  };
  return { audio, playback, events, fail, tick: ms => t.mock.timers.tick(ms) };
}

test('短暂错误先重载原曲，重复错误事件不消耗额外次数，暂停取消重试', t => {
  const { playback, fail, events, tick } = setup(t);
  playback.play();
  fail(2);
  fail(2);
  tick(500);
  assert.deepEqual(events, ['reload']);
  fail(2);
  playback.cancel();
  tick(60000);
  assert.deepEqual(events, ['reload']);
});

test('断网后等待，恢复网络时只重载一次', t => {
  const { playback, fail, events, tick } = setup(t);
  playback.play();
  navigator.onLine = false;
  fail(4);
  tick(3600000);
  assert.deepEqual(events, ['offline']);
  navigator.onLine = true;
  window.dispatchEvent(new Event('online'));
  window.dispatchEvent(new Event('pageshow'));
  assert.deepEqual(events, ['offline', 'reload']);
});

test('长时间等待时若缓冲自行恢复，不再打断播放', t => {
  const { audio, playback, events, tick } = setup(t);
  playback.play();
  tick(12000);
  assert.ok(playback.pending);
  audio.currentTime = 1;
  audio.dispatchEvent(new Event('timeupdate'));
  tick(1000);
  assert.deepEqual(events, []);
  tick(11000);
  assert.ok(playback.pending);
  tick(500);
  assert.deepEqual(events, ['reload']);
});

test('播放器真正前进四秒后再重置重试次数', t => {
  const { audio, playback, events, fail, tick } = setup(t);
  playback.play();
  fail(4);
  tick(500);
  audio.currentTime = 120;
  audio.dispatchEvent(new Event('timeupdate'));
  assert.deepEqual(events, ['reload']);
  tick(4200);
  audio.currentTime += 4.2;
  audio.dispatchEvent(new Event('timeupdate'));
  fail(4);
  tick(500);
  assert.deepEqual(events, ['reload', 'stable', 'reload']);
});

test('重试耗尽才诊断 HTTP 错误，拒绝自动播放不跳歌', async t => {
  const { audio, playback, events, fail, tick } = setup(t);
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }));
  playback.play();
  fail(4);
  tick(500);
  fail(4);
  tick(1800);
  fail(4);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ['reload', 'native', '音频文件不存在']);
  audio.error = null;
  audio.play = async () => { throw new DOMException('blocked', 'NotAllowedError'); };
  playback.play();
  await new Promise(resolve => setImmediate(resolve));
  tick(30000);
  assert.equal(events.at(-1), 'blocked');
});

test('旧歌曲的诊断即使晚到也不能跳过新歌', async t => {
  const { playback, events, fail, tick, audio } = setup(t);
  const pending = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', () => pending.promise);
  playback.play();
  fail(4);
  tick(500);
  fail(4);
  tick(1800);
  fail(4);
  audio.error = null;
  playback.play();
  pending.resolve(new Response(null, { status: 403 }));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ['reload', 'native']);
});
