// node --test worker/music.test.mjs — 不连接 GitHub、KV 或 R2。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from './src/index.js';

const song = { id: 'song-甲:乙', downloadable: true, title: '乙', artist: '甲',
  src: 'https://picture.melodyxz.top/music/%E4%B9%99.m4a', cover: 'https://picture.melodyxz.top/music/cover.jpg' };

function fixture(t) {
  const records = new Map();
  const kv = {
    async get(key, type) {
      const value = records.get(key)?.value ?? null;
      return type === 'json' ? JSON.parse(value) : value;
    },
    async put(key, value, options) { records.set(key, { value, ...options }); },
    async delete(key) { records.delete(key); },
    async list({ prefix }) {
      const keys = [...records].filter(([name]) => name.startsWith(prefix))
        .map(([name, { metadata }]) => ({ name, metadata }));
      return { keys, list_complete: true };
    },
  };
  const env = {
    BLOG_KV: kv, OWNER_LOGINS: 'owner', MUSIC_CATALOG: 'https://blog.test/music/catalog.json',
    MEDIA_BUCKET: { async get(key) { return { body: key }; } },
  };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === env.MUSIC_CATALOG) return Response.json([song, { ...song, id: 'disabled', downloadable: false }]);
    assert.equal(url, 'https://api.github.com/user');
    const login = options.headers.authorization.split(' ')[1];
    return Response.json({ login, id: login === 'owner' ? 1 : 2 });
  });
  return async (path, login, body, ip = '127.0.0.1') => {
    const headers = { 'cf-connecting-ip': ip };
    if (login) headers.authorization = 'Bearer ' + login;
    const req = new Request('https://worker.test/api/' + path, {
      method: body ? 'POST' : 'GET', headers, body: JSON.stringify(body),
    });
    return worker.fetch(req, env);
  };
}

test('喜欢按用户隔离，重复喜欢只计一次，只有站长能看到汇总', async t => {
  const call = fixture(t);
  const data = { id: song.id, liked: true };
  assert.equal((await call('music/like', null, data)).status, 401);
  assert.equal((await call('music/likes')).status, 401);
  assert.equal((await call('music/stats', 'reader')).status, 403);
  assert.equal((await call('music/stats')).status, 401);
  for (const user of ['reader', 'reader', 'owner']) {
    assert.deepEqual(await (await call('music/like', user, data)).json(), { ok: true, liked: true });
  }
  assert.equal((await (await call('music/stats', 'owner')).json()).songs[0].likes, 2);
  await call('music/like', 'reader', { ...data, liked: false });
  assert.deepEqual((await (await call('music/likes', 'reader')).json()).ids, []);
  assert.deepEqual((await (await call('music/likes', 'owner')).json()).ids, [song.id]);
  assert.deepEqual((await (await call('music/stats', 'owner')).json()).songs, [{ id: song.id, likes: 1, plays: 0 }]);
  assert.equal((await (await call('site')).json()).likes, 0);
});

test('播放不要求登录且按每次听满30秒计数，访客不能读取汇总，文章统计不受影响', async t => {
  const call = fixture(t);
  assert.equal((await call('music/play', null, { id: 'missing' })).status, 404);
  for (const ip of ['1', '1', '2']) {
    assert.deepEqual(await (await call('music/play', null, { id: song.id }, ip)).json(), { ok: true });
  }
  const report = await (await call('music/stats', 'owner')).json();
  assert.equal(report.daily.length, 14);
  assert.equal(report.daily.at(-1).plays, 3);
  assert.equal(report.songs[0].plays, 3);
  assert.equal((await (await call('stats', 'owner')).json()).totalViews, 0);
});

test('仅从已允许下载的歌曲解析 R2 对象', async t => {
  const call = fixture(t);
  const url = 'music/download?song=' + encodeURIComponent(song.id) + '&file=';
  assert.equal((await call('music/download?song=disabled&file=audio')).status, 403);
  assert.equal((await call(url + 'other')).status, 404);
  assert.equal(await (await call(url + 'cover')).text(), 'music/cover.jpg');
  const audio = await call(url + 'audio');
  assert.equal(audio.headers.get('content-type'), 'audio/mp4');
  assert.match(audio.headers.get('content-disposition'), /^attachment/);
  assert.equal(await audio.text(), 'music/乙.m4a');
});
