import { copyText } from '../utils/clipboard';
import { detectInAppBrowser } from '../utils/in-app-browser';
import { directAudioDownloadUrl, downloadSong } from './song-download';
import type { PlayerSong } from './player';

interface DownloadPayload {
  songs?: PlayerSong[];
}

function readSongs(): PlayerSong[] {
  const node = document.getElementById('music-download-data');
  if (!node?.textContent) return [];
  try {
    const parsed = JSON.parse(node.textContent) as DownloadPayload;
    return Array.isArray(parsed.songs) ? parsed.songs : [];
  } catch {
    return [];
  }
}

function showPanel(name: 'inapp' | 'browser' | 'error') {
  for (const panel of document.querySelectorAll<HTMLElement>('[data-dl-panel]')) {
    panel.hidden = panel.dataset.dlPanel !== name;
  }
}

function init(): void {
  const songs = readSongs();
  const params = new URLSearchParams(location.search);
  const id = params.get('song') || '';
  const song = songs.find((item) => item.id === id) ?? null;

  const songHead = document.querySelector<HTMLElement>('[data-dl-song]');
  const coverImg = document.querySelector<HTMLImageElement>('[data-dl-cover]');
  const coverFallback = document.querySelector<HTMLElement>('[data-dl-cover-fallback]');
  const backdropCover = document.querySelector<HTMLElement>('[data-dl-backdrop]');
  const titleEl = document.querySelector<HTMLElement>('[data-dl-title]');
  const artistEl = document.querySelector<HTMLElement>('[data-dl-artist]');
  const errorText = document.querySelector<HTMLElement>('[data-dl-error-text]');
  const corner = document.querySelector<HTMLElement>('[data-dl-corner]');

  const backHref = song ? '/music/?' + new URLSearchParams({ song: song.id }) : '/music/';
  for (const link of document.querySelectorAll<HTMLAnchorElement>('[data-dl-back]')) {
    link.href = backHref;
  }

  if (!song || !song.downloadable) {
    if (songHead) songHead.hidden = true;
    if (corner) corner.hidden = true;
    if (errorText) {
      errorText.textContent = song
        ? `《${song.title}》暂未开放下载，你可以返回音乐页在线收听。`
        : '链接缺少有效的歌曲参数或歌曲不存在，请返回音乐页重新选择。';
    }
    showPanel('error');
    return;
  }

  document.title = `下载《${song.title}》 · 音乐`;
  if (titleEl) titleEl.textContent = song.title;
  if (artistEl) {
    artistEl.textContent = [song.artist, song.album].filter(Boolean).join(' · ');
  }
  if (song.cover) {
    if (coverImg) {
      coverImg.src = song.cover;
      coverImg.alt = `${song.title} 封面`;
      coverImg.hidden = false;
    }
    if (coverFallback) coverFallback.hidden = true;
    if (backdropCover) backdropCover.style.backgroundImage = `url("${song.cover}")`;
  }

  const env = detectInAppBrowser();

  if (env.blocked) {
    document.body.classList.add('is-inapp');
    if (corner) corner.hidden = false;
    showPanel('inapp');

    const appTitle = document.querySelector<HTMLElement>('[data-dl-app-title]');
    const step1 = document.querySelector<HTMLElement>('[data-dl-step-1]');
    const step2 = document.querySelector<HTMLElement>('[data-dl-step-2]');
    const cornerText = document.querySelector<HTMLElement>('[data-dl-corner-text]');

    if (appTitle) appTitle.textContent = `当前处于${env.name}内置浏览器，无法直接下载`;
    if (env.os === 'desktop') {
      if (cornerText) cornerText.textContent = '点右上角用默认浏览器打开';
      if (step1) step1.innerHTML = '点击窗口顶部 <strong>「···」</strong> 或 <strong>「用默认浏览器打开」</strong> 图标';
      if (step2) step2.innerHTML = '使用系统默认浏览器打开当前下载页';
    } else if (env.os === 'ios') {
      if (cornerText) cornerText.textContent = '点击右上角 ···';
      if (step1) step1.innerHTML = '点击右上角 <strong>「···」</strong> 菜单按钮';
      if (step2) step2.innerHTML = '选择 <strong>「在默认浏览器中打开」</strong>（Safari）';
    } else {
      if (cornerText) cornerText.textContent = '点击右上角 ···';
      if (step1) step1.innerHTML = '点击右上角 <strong>「···」</strong> 菜单按钮';
      if (step2) step2.innerHTML = '选择 <strong>「在浏览器打开」</strong>';
    }

    const copyBtn = document.querySelector<HTMLButtonElement>('[data-dl-copy]');
    const copyLabel = copyBtn?.querySelector('span');
    const urlInput = document.querySelector<HTMLInputElement>('[data-dl-url]');
    const copyHint = document.querySelector<HTMLElement>('[data-dl-copy-hint]');
    if (urlInput) urlInput.value = location.href;

    copyBtn?.addEventListener('click', async () => {
      const ok = await copyText(location.href);
      if (ok) {
        if (copyLabel) copyLabel.textContent = '已复制下载页链接';
        if (copyHint) {
          copyHint.textContent = '已复制链接，直接粘贴到 Safari / Chrome 等系统浏览器打开即可自动下载';
          copyHint.hidden = false;
        }
      } else if (urlInput) {
        urlInput.hidden = false;
        urlInput.focus();
        urlInput.select();
        if (copyHint) {
          copyHint.textContent = '自动复制受限，请长按上方链接手动复制后在浏览器中打开';
          copyHint.hidden = false;
        }
      }
    });
    return;
  }

  // 普通系统浏览器：自动发起带封面与歌词的完整下载，同时提供手动重试与原始音频兜底。
  if (corner) corner.hidden = true;
  showPanel('browser');

  const statusBox = document.querySelector<HTMLElement>('[data-dl-status]');
  const statusText = document.querySelector<HTMLElement>('[data-dl-status-text]');
  const triggerBtn = document.querySelector<HTMLButtonElement>('[data-dl-trigger]');
  const triggerLabel = triggerBtn?.querySelector('span');
  const rawLink = document.querySelector<HTMLAnchorElement>('[data-dl-raw]');

  if (rawLink) rawLink.href = directAudioDownloadUrl(song);

  let busy = false;
  async function startDownload(auto: boolean) {
    if (busy || !song) return;
    busy = true;
    if (triggerBtn) triggerBtn.disabled = true;
    if (triggerLabel) triggerLabel.textContent = '正在准备下载…';
    if (statusBox) statusBox.dataset.state = 'loading';
    if (statusText) statusText.textContent = `正在为《${song.title}》写入封面与歌词…`;

    try {
      await downloadSong(song, song.lyrics);
      if (statusBox) statusBox.dataset.state = 'done';
      if (statusText) {
        statusText.textContent = auto
          ? '已发起下载！如果手机浏览器拦截了自动保存，请点击下方按钮手动下载。'
          : '已发起下载，请在浏览器的下载列表中查看。';
      }
      if (triggerLabel) triggerLabel.textContent = '重新下载（含封面与歌词）';
    } catch {
      if (statusBox) statusBox.dataset.state = 'error';
      if (statusText) {
        statusText.textContent = '自动打包下载失败，请点击下方按钮重试，或改用下方「直接下载原始音频」。';
      }
      if (triggerLabel) triggerLabel.textContent = '重试下载（含封面与歌词）';
    } finally {
      busy = false;
      if (triggerBtn) triggerBtn.disabled = false;
    }
  }

  triggerBtn?.addEventListener('click', () => {
    void startDownload(false);
  });

  void startDownload(true);
}

init();
