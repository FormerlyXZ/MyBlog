/**
 * 增量生成逐字时间轴。默认只报告需要处理的歌曲，--write 才会下载音频和写文件。
 * 用法和模型依赖见 scripts/lyrics/README.md。
 */
import { appendFileSync, readFileSync, existsSync, writeFileSync, renameSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import { parseLyrics } from '../src/utils/lyrics.ts';
import { makeTimings, serializeTimings, sourceHash } from './lyrics/timings.mjs';
import { isInstrumental, planBatches, timingDigest } from './lyrics/batches.mjs';

const { values } = parseArgs({
  options: {
    write: { type: 'boolean' },
    plan: { type: 'boolean' },
    batch: { type: 'string' },
    song: { type: 'string' },
    language: { type: 'string', default: 'auto' },
    audio: { type: 'string' },
  },
});
const worker = values.batch !== undefined;
if ((worker || values.plan) && (values.write || values.song || (worker && values.plan))) {
  throw new Error('--batch 和 --plan 是独立的 CI 模式，不能与 --write 或 --song 混用');
}
if (values.audio && !values.song) throw new Error('--audio 需要同时指定 --song 对应的歌曲 ID');
if (!['auto', 'zh', 'ja', 'yue'].includes(values.language)) throw new Error('语言选项支持 auto、zh、ja、yue');
if (values.language !== 'auto' && !values.song) throw new Error('指定语言时请同时指定 --song');

const root = resolve(import.meta.dirname, '..');
const config = join(root, 'config/music.json');
const output = join(root, 'config/music-timings.json');
const lab = join(root, 'uploads/lyric-lab');
const python = process.env.LYRIC_PYTHON || join(lab, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const model = process.env.LYRIC_MODEL || join(lab, 'mms.onnx');
const original = readFileSync(config, 'utf8');
const songs = JSON.parse(original).playlists.flatMap((p) => p.songs);
const before = existsSync(output) ? readFileSync(output, 'utf8') : '{}';
const timings = JSON.parse(before);
let selected = songs;
const results = [];
if (values.plan || worker) {
  const groups = planBatches(songs, timings, process.env.LYRIC_PREVIEW === 'true');
  if (values.plan) {
    const batches = groups.map((group, index) => {
      console.log('分组', index, group.seconds, '秒', group.songs.map(s => s.title).join(' / '));
      return index;
    });
    console.log('待处理', groups.flatMap(group => group.songs).length, '首，分组', batches.length);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'batches=' + JSON.stringify(batches) + '\n');
    process.exit(0);
  }
  if (!/^[0-3]$/.test(values.batch) || !groups[values.batch]) throw new Error('无效的任务分组');
  selected = groups[values.batch].songs;
}

async function align(song, lines) {
  const temp = mkdtempSync(join(tmpdir(), 'blog-lyrics-'));
  try {
    const audio = values.audio ? resolve(values.audio) : join(temp, 'song.m4a');
    if (!values.audio) {
      const url = new URL(song.src);
      if (url.origin !== 'https://picture.melodyxz.top' || !url.pathname.startsWith('/music/')) {
        throw new Error('站外音源请使用 --audio 指定本地音频');
      }
      const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(150000) });
      if (!response.ok) throw new Error('音频下载失败 HTTP ' + response.status);
      writeFileSync(audio, new Uint8Array(await response.arrayBuffer()));
    }

    const result = spawnSync(python, ['-B', '-X', 'utf8', join(root, 'scripts/lyrics/align.py'), audio, model], {
      encoding: 'utf8', input: JSON.stringify({ lines, artist: song.artist, language: values.language }), maxBuffer: 8 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr.trim() || '对齐失败');
    const aligned = JSON.parse(result.stdout);
    if (song.duration && Math.abs(aligned.duration - song.duration) > 2) throw new Error('音频时长与配置不符');
    const words = makeTimings(lines, aligned);
    const count = Object.keys(words).length;
    if (!count) throw new Error('未得到可靠的时间轴，保留原歌词');
    console.log('  逐字显示 ' + count + ' / ' + aligned.lines.length + ' 句');
    return words;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (values.song && !songs.some((s) => s.id === values.song)) throw new Error('没有找到此歌曲 ID');
let pending = 0, updated = 0, skipped = 0;
for (const song of selected) {
  if (values.song && song.id !== values.song) continue;
  const hash = sourceHash(song);
  if (!worker && !values.song && timings[song.id]?.hash === hash) continue;
  const parsed = parseLyrics(song.lyrics || '');
  if (!parsed.synced) {
    console.log('缺少带时间轴的歌词，跳过', song.title);
    skipped++;
    continue;
  }
  if (!values.song && isInstrumental(parsed.lines)) {
    console.log('纯音乐，跳过', song.title);
    continue;
  }
  console.log(song.title, song.id);
  pending++;
  if (!values.write && !worker) continue;
  if (pending === 1) {
    if (!existsSync(python) || !existsSync(model)) throw new Error('未安装对齐环境，请查看 scripts/lyrics/README.md');
    const digest = createHash('sha256').update(readFileSync(model)).digest('hex');
    if (digest !== '3949a7957375d802a9f813ef2a26315a44a30cd65da647f9405f82cd9f55d42a') {
      throw new Error('MMS_FA 模型校验失败，请核对版本');
    }
  }
  try {
    const lines = await align(song, parsed.lines);
    if (worker) {
      results.push({ id: song.id, hash, lines, before: timingDigest(timings[song.id]) });
      const file = 'batch-' + values.batch + '.json';
      writeFileSync(file + '.tmp', JSON.stringify(results));
      renameSync(file + '.tmp', file);
    } else {
      timings[song.id] = { hash, lines };
    }
    updated++;
  } catch (error) {
    console.error(song.title, error.message);
    process.exitCode = 1;
  }
}

if (updated && !worker) {
  if (original !== readFileSync(config, 'utf8') || before !== (existsSync(output) ? readFileSync(output, 'utf8') : '{}')) {
    throw new Error('运行时音乐库或时间轴已被修改，取消写入');
  }
  const ordered = Object.fromEntries(songs.filter((s) => timings[s.id]).map((s) => [s.id, timings[s.id]]));
  const file = output + '.' + process.pid + '.tmp';
  writeFileSync(file, serializeTimings(ordered), { flag: 'wx' });
  renameSync(file, output);
}
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'pending=' + pending + '\n');
console.log('待处理 ' + pending + ' 首，已更新 ' + updated + ' 首，缺少 LRC ' + skipped + ' 首。');
