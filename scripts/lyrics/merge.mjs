import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mergeBatches } from './batches.mjs';
import { serializeTimings } from './timings.mjs';

const folder = process.argv[2];
const preview = process.env.LYRIC_PREVIEW === 'true';
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const songs = read('config/music.json').playlists.flatMap(p => p.songs);
const output = 'config/music-timings.json';
const results = readdirSync(folder).filter(f => /^batch-[0-3]\.json$/.test(f))
  .sort().flatMap(f => read(join(folder, f)));
if (!results.length) throw new Error('未收到任何分组结果');

const { timings, updated } = mergeBatches(songs, read(output), results, preview);
console.log(preview ? '只读测试' : '合并时间轴', '收到', results.length, '首，可合并', updated, '首。');
if (!preview && updated) writeFileSync(output, serializeTimings(timings));
