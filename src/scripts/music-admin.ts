import Sortable from 'sortablejs';
import { onBeforeSwap, onPageLoad } from './pageload';
import { getEditSession, onEditAuthChange, showToast } from '../utils/site';
import { commitFiles, getFile, putFile } from '../utils/github';
import { importMedia, musicMediaName, playlistCoverName, uploadFile, uploadImage } from '../utils/media';
import { readMusicTags, type EmbeddedMusic } from '../utils/music-file';
import { openMediaDialog } from './media-dialog';
import { registerPanelWriter, setPanelStatus, type StatusKind } from './panel-save';

const MUSIC_PATH = 'config/music.json';
const MAX_AUDIO_BYTES = 90 * 1024 * 1024;

interface DraftSong {
  downloadable: boolean;
  id: string;
  title: string;
  artist: string;
  album: string;
  src: string;
  cover: string;
  duration: number;
  lyrics: string;
  audioFile?: File;
  coverFile?: File;
}

interface DraftPlaylist {
  id: string;
  name: string;
  description: string;
  cover: string;
  coverFile?: File;
  songs: DraftSong[];
}

interface Editor {
  dialog: HTMLDialogElement;
  playlist: DraftPlaylist;
  original?: DraftSong;
  song: DraftSong;
  audioName: string;
  remoteFile?: File;
  tags?: EmbeddedMusic;
  audioPreview?: string;
  audioPreviewFile?: File;
  coverPreview?: string;
  busy: boolean;
  request: AbortController;
}

let playlists: DraftPlaylist[] = [];
let activePlaylistId: string | undefined;
let editor: Editor | undefined;
let sortable: Sortable | undefined;
let visibleCovers: string[] = [];
let fileSha: string | undefined;
let dirty = false;
let loading = false;
let loaded = false;
let busy = false;

const musicNote = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" aria-hidden="true"><path d="M9 18V6l11-2v12M9 18a3 2 0 1 1-3-2c1.7 0 3 .9 3 2Zm11-2a3 2 0 1 1-3-2c1.7 0 3 .9 3 2Z"/></svg>';
const grip = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="9" cy="6" r="1.4"/><circle cx="15" cy="6" r="1.4"/><circle cx="9" cy="12" r="1.4"/><circle cx="15" cy="12" r="1.4"/><circle cx="9" cy="18" r="1.4"/><circle cx="15" cy="18" r="1.4"/></svg>';
const pencil = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" aria-hidden="true"><path d="m14.5 5.5 4 4M4 20l4.5-1 11-11a2.8 2.8 0 0 0-4-4l-11 11L4 20Z"/></svg>';

function q<T extends HTMLElement = HTMLElement>(selector: string): T | null {
  return document.querySelector<T>(selector);
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function uid(prefix: string): string {
  return prefix + '-' + crypto.randomUUID();
}

function setStatus(text: string, kind: StatusKind = 'idle'): void {
  setPanelStatus('music', text, kind);
}

function markDirty(): void {
  dirty = true;
  setStatus('有未提交的更改', 'dirty');
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '—';
  const total = Math.round(seconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function fileName(url: string): string {
  const name = url.split(/[?#]/)[0]?.split('/').pop() ?? '';
  try { return decodeURIComponent(name); }
  catch { return name; }
}

function audioMime(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  return ({
    flac: 'audio/flac', mp3: 'audio/mpeg', m4a: 'audio/mp4', alac: 'audio/mp4',
    aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg', opus: 'audio/ogg',
    aiff: 'audio/aiff', wma: 'audio/x-ms-wma', ape: 'audio/ape',
  } as Record<string, string>)[ext] ?? '';
}

function fallbackTags(name: string): EmbeddedMusic {
  const base = name.replace(/\.[^\.]+$/, '');
  const [title, ...artists] = base.split(/\s+[-–—]\s+/);
  return { title: title?.trim(), artist: artists.join(' - ').trim() };
}

function selectedPlaylist(): DraftPlaylist | undefined {
  return playlists.find((playlist) => playlist.id === activePlaylistId) ?? playlists[0];
}

function normalizeSong(raw: Record<string, unknown>): DraftSong {
  return {
    id: String(raw.id || uid('song')),
    downloadable: raw.downloadable === true,
    title: String(raw.title ?? ''),
    artist: String(raw.artist ?? ''),
    album: String(raw.album ?? ''),
    src: String(raw.src ?? ''),
    cover: String(raw.cover ?? ''),
    duration: Math.max(0, Number(raw.duration) || 0),
    lyrics: String(raw.lyrics ?? ''),
  };
}

function normalizePlaylist(raw: Record<string, unknown>): DraftPlaylist {
  return {
    id: String(raw.id || uid('list')),
    name: String(raw.name ?? ''),
    description: String(raw.description ?? ''),
    cover: String(raw.cover ?? ''),
    songs: Array.isArray(raw.songs) ? raw.songs.filter((item) => item && typeof item === 'object').map(normalizeSong) : [],
  };
}

async function load(): Promise<void> {
  if (loading || busy || !getEditSession()) return;
  loading = true;
  setStatus('正在读取…', 'busy');
  try {
    const file = await getFile(MUSIC_PATH);
    const parsed = file ? JSON.parse(file.text) : { playlists: [] };
    if (!Array.isArray(parsed.playlists)) throw new Error('音乐库配置缺少歌单数组');
    playlists = parsed.playlists.filter((item: unknown) => item && typeof item === 'object').map(normalizePlaylist);
    fileSha = file?.sha;
    loaded = true;
    dirty = false;
    render();
    setStatus('已同步', 'saved');
  } catch (error) {
    const box = q('[data-ma-playlists]');
    if (box && !loaded) box.innerHTML = '<p class="ma-empty">读取音乐库失败，请从仓库重新读取。</p>';
    setStatus('读取失败', 'error');
    showToast(error instanceof Error ? error.message : '音乐库读取失败');
  } finally {
    loading = false;
  }
}

function art(url: string, file?: File): string {
  if (file) {
    url = URL.createObjectURL(file);
    visibleCovers.push(url);
  }
  return `<span class="ma-art">${url ? `<img src="${escapeHtml(url)}" alt="" loading="lazy" draggable="false">` : musicNote}</span>`;
}

function cleanRows(): void {
  sortable?.destroy();
  sortable = undefined;
  for (const url of visibleCovers) URL.revokeObjectURL(url);
  visibleCovers = [];
}

function songRow(song: DraftSong): string {
  const title = escapeHtml(song.title || '未命名曲目');
  const subtitle = [song.artist, song.album].filter(Boolean).map(escapeHtml).join(' · ');
  return `<li class="ma-track" data-id="${escapeHtml(song.id)}">
    <button type="button" class="ma-grip config-icon-btn" data-ma-grip aria-label="调整《${title}》的顺序" aria-keyshortcuts="ArrowUp ArrowDown" title="拖动排序，或用上、下方向键">${grip}</button>
    ${art(song.cover, song.coverFile)}
    <button type="button" class="ma-track__title" data-ma-edit>
      <strong>${title}</strong>${subtitle ? `<span>${subtitle}</span>` : ''}
    </button>
    <span class="ma-track__time">${formatDuration(song.duration)}</span>
    <button type="button" class="config-icon-btn ma-track__edit" data-ma-edit aria-label="编辑《${title}》" title="编辑歌曲">${pencil}</button>
  </li>`;
}

function render(): void {
  const box = q('[data-ma-playlists]');
  const select = q<HTMLSelectElement>('[data-ma-playlist]');
  if (!box || !select) return;
  cleanRows();
  const playlist = selectedPlaylist();
  activePlaylistId = playlist?.id;
  select.replaceChildren(...playlists.map(({ name, id }) => new Option(name || '未命名歌单', id)));
  if (playlist) select.value = playlist.id;
  const switcher = select.closest('label');
  if (switcher) switcher.hidden = !playlist;
  const migrate = q<HTMLButtonElement>('[data-ma-migrate]');
  if (migrate) migrate.hidden = !playlists.some((list) => list.cover.startsWith('/') ||
    list.songs.some((song) => song.src.startsWith('/') || song.cover.startsWith('/')));

  if (!playlist) {
    box.innerHTML = '<p class="ma-empty">新建一个歌单，就可以添加歌曲。</p>';
    return;
  }
  box.innerHTML = `<div class="ma-listhead">
    ${art(playlist.cover, playlist.coverFile)}
    <div><h2>${escapeHtml(playlist.name || '未命名歌单')}</h2><p>${playlist.songs.length} 首歌曲</p></div>
    <div class="ma-listhead__actions">
      <button type="button" class="btn-pill" data-ma-playlist-settings>歌单设置</button>
      <button type="button" class="btn-pill btn-pill--active" data-ma-add-song>添加歌曲</button>
    </div>
  </div>
  <div class="ma-listsettings" data-ma-list-settings hidden>
    <label>歌单名<input class="input-pill" data-ma-playlist-field="name" value="${escapeHtml(playlist.name)}"></label>
    <label>简介<input class="input-pill" data-ma-playlist-field="description" value="${escapeHtml(playlist.description)}"></label>
    <div class="ma-editor__actions">
      <button type="button" class="btn-pill" data-ma-playlist-cover>上传歌单封面</button>
      <button type="button" class="btn-pill" data-ma-playlist-cover-pick>从图床选</button>
      <input type="file" accept="image/*" data-ma-playlist-file hidden>
      <button type="button" class="btn-pill ma-danger" data-ma-remove-playlist>删除歌单</button>
    </div>
  </div>
  ${playlist.songs.length ? `
    <p class="ma-sort-hint">拖动左侧手柄排序，或聚焦手柄后按 ↑ / ↓。</p>
    <ol class="ma-tracks" data-ma-tracks>${playlist.songs.map(songRow).join('')}</ol>
  ` : '<p class="ma-empty">歌单是空的。选一首歌开始吧。</p>'}`;
  const list = box.querySelector<HTMLElement>('[data-ma-tracks]');
  if (!list) return;
  sortable = Sortable.create(list, {
    handle: '[data-ma-grip]', forceFallback: true, fallbackOnBody: true,
    delay: 180, delayOnTouchOnly: true, touchStartThreshold: 5, fallbackTolerance: 2,
    animation: matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 190,
    easing: 'cubic-bezier(.2,.7,.25,1)', ghostClass: 'ma-track--ghost',
    fallbackClass: 'ma-track--dragging', scrollSensitivity: 145, scrollSpeed: 16,
    onEnd({ oldIndex, newIndex }) {
      if (oldIndex === undefined || newIndex === undefined || oldIndex === newIndex) return;
      const [moved] = playlist.songs.splice(oldIndex, 1);
      if (moved) playlist.songs.splice(newIndex, 0, moved);
      markDirty();
    },
  });
}

function field<T extends HTMLInputElement | HTMLTextAreaElement = HTMLInputElement>(state: Editor, name: string): T {
  return state.dialog.querySelector<T>(`[name="${name}"]`)!;
}

function editorStatus(state: Editor, text: string, isError = false): void {
  const node = state.dialog.querySelector<HTMLElement>('[data-ma-editor-status]')!;
  node.textContent = text;
  node.classList.toggle('is-error', isError);
}

// 音频标签本身可能已丢字。标出原文位置供核对，不自动猜字或阻止上传。
function updateLyricWarning(state: Editor): void {
  const warning = state.dialog.querySelector<HTMLButtonElement>('[data-ma-lyric-warning]')!;
  const text = field(state, 'lyrics').value;
  const index = text.indexOf('\uFFFD');
  warning.hidden = index < 0;
  warning.textContent = index < 0 ? '' : '歌词第 ' + text.slice(0, index).split('\n').length + ' 行有乱码，点击定位';
}

function setEditorBusy(state: Editor, value: boolean): void {
  state.busy = value;
  state.dialog.querySelector<HTMLElement>('.ma-editor__body')!.inert = value;
  state.dialog.querySelector<HTMLButtonElement>('[data-ma-apply]')!.disabled = value;
}

function updateAssetPreview(state: Editor): void {
  const { song, dialog } = state;
  if (state.audioPreviewFile !== song.audioFile) {
    if (state.audioPreview) URL.revokeObjectURL(state.audioPreview);
    state.audioPreview = song.audioFile ? URL.createObjectURL(song.audioFile) : undefined;
    state.audioPreviewFile = song.audioFile;
  }
  if (state.coverPreview) URL.revokeObjectURL(state.coverPreview);
  state.coverPreview = song.coverFile ? URL.createObjectURL(song.coverFile) : undefined;
  const cover = state.coverPreview || song.cover;
  dialog.querySelector('[data-ma-preview-cover]')!.innerHTML =
    cover ? `<img src="${escapeHtml(cover)}" alt="">` : musicNote;
  dialog.querySelector('[data-ma-audio-name]')!.textContent = state.audioName || '还未选择音频';
  const audio = dialog.querySelector<HTMLAudioElement>('[data-ma-preview-audio]')!;
  const audioSrc = state.audioPreview || song.src;
  if ((audio.getAttribute('src') || '') !== audioSrc) {
    if (audioSrc) audio.src = audioSrc;
    else { audio.removeAttribute('src'); audio.load(); }
  }
  audio.hidden = !audioSrc;
  const compression = dialog.querySelector<HTMLInputElement>('[data-ma-compress]')!;
  compression.disabled = !(song.audioFile || state.remoteFile);
  if (compression.disabled) compression.checked = false;
}

function openEditor(playlist: DraftPlaylist, song?: DraftSong): void {
  const dialog = q<HTMLDialogElement>('[data-ma-editor]');
  if (!dialog || dialog.open || busy || loading) return;
  const state: Editor = {
    dialog, playlist, original: song, song: song ? { ...song } : normalizeSong({}),
    audioName: song?.audioFile?.name || fileName(song?.src || ''),
    busy: false, request: new AbortController(),
  };
  editor = state;
  dialog.querySelector<HTMLFormElement>('form')!.reset();
  dialog.querySelector('[data-ma-editor-title]')!.textContent = song ? '编辑歌曲' : '添加歌曲';
  dialog.querySelector('[data-ma-apply]')!.textContent = song ? '应用更改' : '添加到歌单';
  dialog.querySelector<HTMLButtonElement>('[data-ma-apply]')!.disabled = false;
  dialog.querySelector<HTMLButtonElement>('[data-ma-use-tags]')!.hidden = true;
  const oldDelete = dialog.querySelector('[data-ma-remove-song]');
  oldDelete?.remove();
  if (song) {
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'btn-pill ma-danger';
    remove.dataset.maRemoveSong = '';
    remove.textContent = '移出歌单';
    dialog.querySelector('.ma-editor__footer')?.prepend(remove);
  }
  for (const name of ['title', 'artist', 'album', 'lyrics'] as const) field(state, name).value = state.song[name];
  updateLyricWarning(state);
  field(state, 'duration').value = state.song.duration ? String(Math.round(state.song.duration)) : '';
  dialog.querySelector<HTMLInputElement>('[data-ma-download]')!.checked = state.song.downloadable;
  editorStatus(state, '');
  updateAssetPreview(state);
  dialog.showModal();
  field(state, 'title').focus();
}

function closeEditor(): void {
  const state = editor;
  if (!state) return;
  editor = undefined;
  state.request.abort();
  const audio = state.dialog.querySelector<HTMLAudioElement>('[data-ma-preview-audio]');
  audio?.pause();
  audio?.removeAttribute('src');
  audio?.load();
  if (state.audioPreview) URL.revokeObjectURL(state.audioPreview);
  if (state.coverPreview) URL.revokeObjectURL(state.coverPreview);
  state.dialog.close();
}

function applyTags(state: Editor, tags: EmbeddedMusic, overwrite: boolean): void {
  for (const key of ['title', 'artist', 'album', 'lyrics'] as const) {
    const target = field(state, key);
    if (tags[key] && (overwrite || !target.value.trim())) target.value = tags[key];
  }
  updateLyricWarning(state);
  if (tags.duration && Number.isFinite(tags.duration)) field(state, 'duration').value = String(Math.round(tags.duration));
  if (tags.cover && (overwrite || (!state.song.cover && !state.song.coverFile))) {
    state.song.cover = '';
    state.song.coverFile = tags.cover;
  }
}

async function takeAudio(state: Editor, input: File | { url: string; name: string; type: string; size: number }): Promise<void> {
  const local = input instanceof File;
  const name = input.name;
  const mime = input.type.startsWith('audio/') ? input.type : audioMime(name);
  if (!mime || (local && input.size === 0)) {
    editorStatus(state, '请选择有效的音频文件。', true);
    return;
  }
  if (local && input.size > MAX_AUDIO_BYTES) {
    editorStatus(state, '此文件超过图床的 90 MB 上传上限。请先在本地压缩。', true);
    return;
  }

  state.song.audioFile = local ? (input.type === mime ? input : new File([input], name, { type: mime })) : undefined;
  state.song.src = local ? '' : input.url;
  state.dialog.querySelector<HTMLInputElement>('[data-ma-download]')!.checked = false;
  state.audioName = name;
  state.remoteFile = undefined;
  state.tags = undefined;
  state.dialog.querySelector<HTMLButtonElement>('[data-ma-use-tags]')!.hidden = true;
  field(state, 'duration').value = '';
  setEditorBusy(state, true);
  editorStatus(state, '正在读取音频标签…');
  updateAssetPreview(state);
  try {
    let metadataFile = state.song.audioFile;
    if (!metadataFile && !local) {
      if (input.size > MAX_AUDIO_BYTES) throw new Error('音频过大，已保留图床链接，请手动填写歌曲信息。');
      // 与播放器使用带 Origin 的缓存版本，避免在图床缓存中读到缺少 CORS 的响应。
      const url = new URL(input.url, location.href);
      url.searchParams.set('metadata', '1');
      const response = await fetch(url, { signal: state.request.signal });
      if (!response.ok) throw new Error('无法读取图床里的音频标签。');
      metadataFile = new File([await response.blob()], name, { type: mime });
      state.remoteFile = metadataFile;
    }
    if (!metadataFile) return;
    const tags = await readMusicTags(metadataFile);
    if (editor !== state) return;
    state.tags = tags;
    const fallback = fallbackTags(name);
    applyTags(state, { ...tags, title: tags.title || fallback.title, artist: tags.artist || fallback.artist }, !state.original);
    const embedded = Boolean(tags.cover || tags.lyrics || tags.title || tags.artist || tags.album);
    state.dialog.querySelector<HTMLButtonElement>('[data-ma-use-tags]')!.hidden = !embedded;
    const found = [tags.cover && '封面', tags.lyrics && '歌词'].filter(Boolean).join('、');
    editorStatus(state, found ? `已读取内嵌${found}` : '已读取音频，可手动填写封面和歌词。');
  } catch {
    if (editor !== state) return;
    applyTags(state, fallbackTags(name), false);
    editorStatus(state, '未能读取内嵌信息，可手动填写。', true);
  } finally {
    if (editor === state) {
      setEditorBusy(state, false);
      updateAssetPreview(state);
    }
  }
}

async function pickAsset(state: Editor, kind: 'audio' | 'cover'): Promise<void> {
  const result = await openMediaDialog({
    mode: 'pick', folder: 'music', kind: kind === 'audio' ? 'audio' : 'image',
    title: kind === 'audio' ? '选择音频' : '选择封面',
  });
  const file = result?.files[0];
  if (!file || editor !== state) return;
  if (kind === 'audio') {
    await takeAudio(state, file);
  } else {
    state.song.cover = result.url;
    state.song.coverFile = undefined;
    updateAssetPreview(state);
  }
}

async function submitEditor(state: Editor): Promise<void> {
  const { song, original, playlist, dialog } = state;
  if (state.busy) return;
  if (!song.src && !song.audioFile) {
    editorStatus(state, '请先选择一段音频。', true);
    dialog.querySelector<HTMLButtonElement>('[data-ma-choose="audio"]')?.focus();
    return;
  }
  for (const name of ['title', 'artist', 'album', 'lyrics'] as const) song[name] = field(state, name).value.trim();
  if (!song.title) {
    field(state, 'title').value = '';
    field(state, 'title').reportValidity();
    return;
  }
  song.duration = Math.max(0, Number(field(state, 'duration').value) || 0);
  song.downloadable = dialog.querySelector<HTMLInputElement>('[data-ma-download]')!.checked;
  const source = song.audioFile || state.remoteFile;

  if (source && dialog.querySelector<HTMLInputElement>('[data-ma-compress]')?.checked) {
    setEditorBusy(state, true);
    editorStatus(state, '准备压缩…');
    try {
      const { compressMusic } = await import('../utils/music-file');
      const compressed = await compressMusic(source, { ...song, cover: song.coverFile }, (percent) => {
        if (editor === state) editorStatus(state, `正在压缩 ${percent}%`);
      }, state.request.signal);
      if (editor !== state) return;
      if (compressed.size > MAX_AUDIO_BYTES) throw new Error('压缩后的音频仍超过 90 MB。');
      song.audioFile = compressed;
      song.src = '';
    } catch (error) {
      if (editor === state) editorStatus(state, error instanceof Error ? error.message : '压缩失败，可以上传原文件。', true);
      return;
    } finally {
      if (editor === state) setEditorBusy(state, false);
    }
  }

  if (original && Object.entries(song).every(([key, value]) => original[key as keyof DraftSong] === value)) {
    closeEditor();
    return;
  }
  if (original) Object.assign(original, song);
  else playlist.songs.push(song);
  const id = song.id;
  closeEditor();
  markDirty();
  render();
  q<HTMLElement>(`[data-ma-tracks] [data-id="${CSS.escape(id)}"] .ma-track__title`)?.focus({ preventScroll: true });
}

function payload(): string {
  return JSON.stringify({ playlists: playlists.map(({ songs, name, description, cover, id }) => ({
    id,
    name: name.trim() || '未命名歌单',
    description: description.trim() || undefined,
    cover: cover || undefined,
    songs: songs.map((song) => ({
      id: song.id, title: song.title.trim() || '未命名曲目', artist: song.artist.trim() || '未知艺术家',
      downloadable: song.downloadable,
      album: song.album.trim() || undefined, src: song.src, cover: song.cover || undefined,
      duration: song.duration > 0 ? Math.round(song.duration) : undefined, lyrics: song.lyrics.trim() || undefined,
    })),
  })) }, null, 2) + '\n';
}

async function checkRevision(): Promise<void> {
  if ((await getFile(MUSIC_PATH))?.sha !== fileSha) {
    throw new Error('仓库里的音乐库已更新，请核对后从仓库重新读取。');
  }
}

async function save(): Promise<void> {
  if (!dirty || busy || loading || !getEditSession()) return;
  busy = true;
  setStatus('正在检查音乐库…', 'busy');
  try {
    await checkRevision();
    for (const playlist of playlists) {
      if (playlist.coverFile) {
        setStatus(`正在上传 ${playlist.name} 的封面…`, 'busy');
        playlist.cover = (await uploadImage(playlist.coverFile, {
          folder: 'music',
          name: playlistCoverName(playlist.name),
        })).url;
        playlist.coverFile = undefined;
      }
      for (const song of playlist.songs) {
        if (song.audioFile) {
          const name = song.title;
          setStatus(`正在上传《${name}》…`, 'busy');
          song.src = (await uploadFile(song.audioFile, {
            folder: 'music',
            name: musicMediaName(song.title, song.artist, 'audio'),
            onProgress: ({ percent }) => setStatus(`上传《${name}》${percent ?? 0}%`, 'busy'),
          })).url;
          song.audioFile = undefined;
        }
        if (song.coverFile) {
          setStatus(`正在上传《${song.title}》的封面…`, 'busy');
          song.cover = (await uploadImage(song.coverFile, {
            folder: 'music',
            name: musicMediaName(song.title, song.artist, 'cover'),
          })).url;
          song.coverFile = undefined;
        }
      }
    }
    setStatus('正在提交…', 'busy');
    const response = await putFile(MUSIC_PATH, payload(), 'music: 更新音乐库', fileSha);
    fileSha = response.sha;
    dirty = false;
    setStatus('已提交，等待部署', 'saved');
    showToast('音乐库已提交');
  } catch (error) {
    setStatus('提交失败，可重试', 'error');
    showToast(error instanceof Error ? error.message : '音乐库提交失败');
  } finally {
    busy = false;
    render();
  }
}

async function migrateToHost(): Promise<void> {
  if (busy || loading || !getEditSession()) return;
  if (dirty) { showToast('请先提交当前更改，再迁移旧文件'); return; }
  const jobs: Array<{ path: string; apply: (url: string) => void }> = [];
  for (const playlist of playlists) {
    if (playlist.cover.startsWith('/')) jobs.push({ path: playlist.cover, apply: (url) => { playlist.cover = url; } });
    for (const song of playlist.songs) {
      if (song.cover.startsWith('/')) jobs.push({ path: song.cover, apply: (url) => { song.cover = url; } });
      if (song.src.startsWith('/')) jobs.push({ path: song.src, apply: (url) => { song.src = url; } });
    }
  }
  if (!jobs.length || !window.confirm(`把 ${jobs.length} 个旧文件搬到图床并从仓库移除？`)) return;

  busy = true;
  const section = q('[data-music-admin]');
  if (section) section.inert = true;
  const moved = new Map<string, string>();
  try {
    await checkRevision();
    for (const { path } of jobs) {
      if (moved.has(path)) continue;
      setStatus(`正在搬运 ${moved.size + 1}/${jobs.length}…`, 'busy');
      const key = 'music/' + fileName(path).replace(/[?#%&\\\s]+/g, '-').slice(-116);
      const { url } = await importMedia(new URL(path, location.origin).href, key);
      moved.set(path, url);
    }
    await checkRevision();
    for (const job of jobs) job.apply(moved.get(job.path)!);
    try {
      await commitFiles([
        { path: MUSIC_PATH, text: payload() },
        ...[...moved.keys()].map((path) => ({ path: 'public' + path, remove: true })),
      ], 'music: 迁移旧文件到图床');
    } catch (error) {
      for (const job of jobs) job.apply(job.path);
      throw error;
    }
  } catch (error) {
    setStatus('迁移失败', 'error');
    showToast(error instanceof Error ? error.message : '迁移失败');
    return;
  } finally {
    busy = false;
    if (section) section.inert = false;
    render();
  }
  await load();
  showToast('已将旧文件迁移到图床');
}

function bindRoot(section: HTMLElement): void {
  section.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof Element) || busy || loading) return;
    const playlist = selectedPlaylist();
    if (target.closest('[data-ma-add-playlist]')) {
      if (!loaded) { showToast('请先读取音乐库'); return; }
      const next: DraftPlaylist = { id: uid('list'), name: `歌单 ${playlists.length + 1}`, description: '', cover: '', songs: [] };
      playlists.push(next);
      activePlaylistId = next.id;
      markDirty();
      render();
      q<HTMLButtonElement>('[data-ma-playlist-settings]')?.click();
      return;
    }
    if (target.closest('[data-ma-migrate]')) { void migrateToHost(); return; }
    if (!playlist) return;
    if (target.closest('[data-ma-add-song]')) openEditor(playlist);
    if (target.closest('[data-ma-playlist-settings]')) {
      const settings = q('[data-ma-list-settings]');
      if (settings) {
        settings.hidden = !settings.hidden;
        if (!settings.hidden) settings.querySelector('input')?.focus();
      }
    }
    if (target.closest('[data-ma-playlist-cover]')) q<HTMLInputElement>('[data-ma-playlist-file]')?.click();
    if (target.closest('[data-ma-playlist-cover-pick]')) {
      void openMediaDialog({
        mode: 'pick',
        folder: 'music',
        kind: 'image',
        hint: '选一张歌单封面',
      }).then((picked) => {
        if (!picked) return;
        playlist.cover = picked.url;
        playlist.coverFile = undefined;
        markDirty();
        render();
      });
    }
    if (target.closest('[data-ma-remove-playlist]') && window.confirm(`删除「${playlist.name}」及歌单里的歌曲？`)) {
      playlists = playlists.filter((list) => list !== playlist);
      markDirty();
      render();
    }
    if (target.closest('[data-ma-edit]')) {
      const id = target.closest<HTMLElement>('[data-id]')?.dataset.id;
      const song = playlist.songs.find((song) => song.id === id);
      if (song) openEditor(playlist, song);
    }
  });

  section.addEventListener('input', (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || !input.dataset.maPlaylistField) return;
    const playlist = selectedPlaylist();
    if (!playlist) return;
    if (input.dataset.maPlaylistField === 'description') playlist.description = input.value;
    else {
      playlist.name = input.value;
      const heading = q('.ma-listhead h2');
      const option = q<HTMLSelectElement>('[data-ma-playlist]')?.selectedOptions[0];
      if (heading) heading.textContent = playlist.name || '未命名歌单';
      if (option) option.text = playlist.name || '未命名歌单';
    }
    markDirty();
  });

  section.addEventListener('change', (event) => {
    const input = event.target;
    if (input instanceof HTMLSelectElement && input.hasAttribute('data-ma-playlist')) {
      activePlaylistId = input.value;
      render();
    }
    if (input instanceof HTMLInputElement && input.hasAttribute('data-ma-playlist-file')) {
      const playlist = selectedPlaylist();
      const cover = input.files?.[0];
      if (playlist && cover?.type.startsWith('image/')) {
        playlist.coverFile = cover;
        markDirty();
        render();
      }
    }
  });

  section.addEventListener('keydown', (event) => {
    if (!['ArrowUp', 'ArrowDown'].includes(event.key) || !(event.target instanceof HTMLElement)) return;
    const handle = event.target.closest<HTMLButtonElement>('[data-ma-grip]');
    const row = handle?.closest<HTMLElement>('[data-id]');
    const list = row?.parentElement;
    const playlist = selectedPlaylist();
    if (!handle || !row || !list || !playlist || busy) return;
    event.preventDefault();
    const start = playlist.songs.findIndex(({ id }) => id === row.dataset.id);
    const end = start + (event.key === 'ArrowUp' ? -1 : 1);
    if (start < 0 || end < 0 || end >= playlist.songs.length) return;
    const other = list.children[end];
    const song = playlist.songs[start]!;
    playlist.songs.splice(start, 1);
    playlist.songs.splice(end, 0, song);
    if (end < start) other?.before(row);
    else other?.after(row);
    handle.focus({ preventScroll: true });
    row.scrollIntoView({ block: 'nearest' });
    dirty = true;
    setStatus(`已将《${song.title}》移到第 ${end + 1} 首，待提交`, 'dirty');
  });
}

function bindEditor(dialog: HTMLDialogElement): void {
  const lyricsField = dialog.querySelector<HTMLTextAreaElement>('textarea[name="lyrics"]')!;
  lyricsField.addEventListener('input', () => {
    if (editor) updateLyricWarning(editor);
  });
  dialog.querySelector('[data-ma-lyric-warning]')?.addEventListener('click', () => {
    const match = /\uFFFD+/.exec(lyricsField.value);
    if (!match) return;
    lyricsField.focus();
    lyricsField.setSelectionRange(match.index, match.index + match[0].length);
  });
  const audio = dialog.querySelector<HTMLAudioElement>('[data-ma-preview-audio]');
  audio?.addEventListener('loadedmetadata', () => {
    if (!editor || editor.dialog !== dialog || !Number.isFinite(audio.duration) || audio.duration <= 0) return;
    const duration = field(editor, 'duration');
    if (!duration.value) duration.value = String(Math.round(audio.duration));
  });
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    closeEditor();
  });
  dialog.addEventListener('submit', (event) => {
    event.preventDefault();
    if (editor) void submitEditor(editor);
  });
  dialog.addEventListener('click', (event) => {
    const target = event.target;
    const state = editor;
    if (!(target instanceof Element) || !state) return;
    if (target.closest('[data-ma-cancel]')) { closeEditor(); return; }
    if (state.busy) return;
    const choose = target.closest<HTMLElement>('[data-ma-choose]')?.dataset.maChoose;
    if (choose) dialog.querySelector<HTMLInputElement>(`[data-ma-editor-file="${choose}"]`)?.click();
    const picker = target.closest<HTMLElement>('[data-ma-picker]')?.dataset.maPicker;
    if (picker === 'audio' || picker === 'cover') void pickAsset(state, picker);
    if (target.closest('[data-ma-clear-cover]')) {
      state.song.cover = '';
      state.song.coverFile = undefined;
      updateAssetPreview(state);
    }
    if (target.closest('[data-ma-use-tags]') && state.tags) {
      applyTags(state, state.tags, true);
      updateAssetPreview(state);
      editorStatus(state, '已应用音频内嵌信息');
    }
    if (target.closest('[data-ma-remove-song]') && state.original && window.confirm('确定将这首歌移出歌单？')) {
      state.playlist.songs = state.playlist.songs.filter((song) => song !== state.original);
      closeEditor();
      markDirty();
      render();
      q<HTMLElement>('[data-ma-add-song]')?.focus();
    }
  });
  dialog.addEventListener('change', async (event) => {
    const input = event.target;
    const state = editor;
    if (!(input instanceof HTMLInputElement) || !state || !input.dataset.maEditorFile) return;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    if (input.dataset.maEditorFile === 'audio') await takeAudio(state, file);
    if (input.dataset.maEditorFile === 'cover') {
      if (!file.type.startsWith('image/')) { editorStatus(state, '请选择图片作为封面。', true); return; }
      state.song.coverFile = file;
      state.song.cover = '';
      updateAssetPreview(state);
    }
    if (input.dataset.maEditorFile === 'lrc') {
      try {
        const lyrics = await file.text();
        if (editor === state) {
          lyricsField.value = lyrics;
          updateLyricWarning(state);
        }
      } catch {
        if (editor === state) editorStatus(state, '歌词文件读取失败。', true);
      }
    }
  });
}

onPageLoad(() => {
  const section = q('[data-music-admin]');
  const dialog = q<HTMLDialogElement>('[data-ma-editor]');
  if (!section || !dialog || section.dataset.bound) return;
  section.dataset.bound = '1';
  bindRoot(section);
  bindEditor(dialog);
  if (loaded) render();
  else if (getEditSession()) void load();
});

onEditAuthChange(() => {
  if (q('[data-music-admin]') && getEditSession() && !dirty) void load();
});

onBeforeSwap(() => {
  closeEditor();
  cleanRows();
});

registerPanelWriter('music', { save, reload: load, isDirty: () => dirty });
