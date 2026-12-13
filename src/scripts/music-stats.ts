import { request } from '../utils/site';
import { getState } from './player';

interface MusicStats {
  songs: Array<{ id: string; plays: number; likes: number }>;
  daily: Array<{ date: string; plays: number }>;
  generatedAt: string;
}

export function bindMusicStats(body: HTMLElement, meta: HTMLElement | null, onArticles: () => void) {
  const panel = body.querySelector<HTMLElement>('[data-music-stats]')!;
  const articles = body.querySelector<HTMLElement>('[data-article-stats]')!;
  const status = panel.querySelector<HTMLElement>('[role="status"]')!;
  const results = panel.querySelector<HTMLElement>('[data-music-results]')!;
  const trend = panel.querySelector<HTMLElement>('.st-music-trend')!;
  const list = panel.querySelector('ol')!;
  const search = panel.querySelector('input')!;
  const sort = panel.querySelector('select')!;
  const buttons = body.querySelectorAll<HTMLButtonElement>('[data-section]');
  let version = 0;
  let rows: Array<{ id: string; title: string; artist: string; plays: number; likes: number }> = [];

  function renderRows() {
    const term = search.value.trim().toLowerCase();
    const metric = sort.value === 'likes' ? 'likes' : 'plays';
    const visible = rows.filter((row) => (sort.value !== 'zero' || !row.plays) &&
      (row.title + ' ' + row.artist).toLowerCase().includes(term));
    visible.sort((a, b) => b[metric] - a[metric]);
    list.replaceChildren();
    visible.forEach((song, index) => {
      const row = document.createElement('li');
      const link = document.createElement('a');
      link.className = 'st-music-row';
      link.href = '/music/?' + new URLSearchParams({ song: song.id });
      for (const value of [index + 1, song.title + ' · ' + song.artist, song.plays, song.likes]) {
        const span = document.createElement('span');
        span.textContent = String(value);
        link.append(span);
      }
      row.append(link);
      list.append(row);
    });
    if (!visible.length) {
      const empty = document.createElement('li');
      empty.className = 'p-6 text-center text-sm opacity-70';
      empty.textContent = '没有符合条件的歌曲';
      list.append(empty);
    }
  }

  async function refresh() {
    const current = ++version;
    status.hidden = false;
    status.textContent = '正在载入音乐统计…';
    results.hidden = true;
    try {
      const data = await request<MusicStats>('/api/music/stats', { withToken: true });
      if (version !== current) return;
      if (meta) meta.textContent = '统计时间：' + new Date(data.generatedAt).toLocaleString('zh-CN');
      const counts = new Map(data.songs.map((row) => [row.id, row]));
      rows = getState().playlists.flatMap((playlist) => playlist.songs.map(({ id, title, artist }) => ({
        id, title, artist, plays: counts.get(id)?.plays ?? 0, likes: counts.get(id)?.likes ?? 0,
      })));
      const values = [
        data.songs.reduce((sum, row) => sum + row.plays, 0),
        data.daily.at(-1)?.plays ?? 0,
        data.songs.reduce((sum, row) => sum + row.likes, 0),
        rows.length,
      ];
      panel.querySelectorAll('[data-music-kpi]').forEach((el, index) => {
        el.textContent = values[index]!.toLocaleString('zh-CN');
      });
      const peak = Math.max(1, ...data.daily.map((day) => day.plays));
      trend.replaceChildren();
      for (const day of data.daily) {
        const column = document.createElement('div');
        column.title = day.date + ' · ' + day.plays + ' 次';
        const bar = document.createElement('span');
        bar.style.height = (day.plays / peak * 7) + 'rem';
        const date = document.createElement('time');
        date.dateTime = day.date;
        date.textContent = day.date.slice(5).replace('-', '/');
        column.append(String(day.plays), bar, date);
        trend.append(column);
      }
      renderRows();
      status.hidden = true;
      results.hidden = false;
    } catch (error) {
      if (version === current) status.textContent = error instanceof Error ? error.message : '载入失败，请刷新重试';
    }
  }

  function select(music: boolean) {
    panel.hidden = !music;
    articles.hidden = music;
    for (const button of buttons) button.setAttribute('aria-pressed', String(music === (button.dataset.section === 'music')));
    if (music) void refresh();
    else version++;
  }
  for (const button of buttons) button.addEventListener('click', () => {
    if (button.getAttribute('aria-pressed') === 'true') return;
    select(button.dataset.section === 'music');
    if (panel.hidden) onArticles();
  });
  search.addEventListener('input', renderRows);
  sort.addEventListener('change', renderRows);
  return {
    active: () => !panel.hidden,
    refresh,
    reset() {
      select(false);
      rows = [];
      list.replaceChildren();
      trend.replaceChildren();
      panel.querySelectorAll('[data-music-kpi]').forEach((el) => { el.textContent = '—'; });
      results.hidden = true;
    },
  };
}
