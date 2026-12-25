import { getState, formatTime, type PlayerSong } from './player';
import { downloadSong } from './song-download';
import { detectInAppBrowser } from '../utils/in-app-browser';

export function bindSongActions(root: HTMLElement, lyrics: Map<string, string>) {
  const dialog = root.querySelector<HTMLDialogElement>('[data-mu-actions]')!;
  const withTime = dialog.querySelector<HTMLInputElement>('[data-with-time]')!;
  const urlInput = dialog.querySelector<HTMLInputElement>('.mu-actions__url')!;
  const qr = dialog.querySelector<HTMLElement>('.mu-actions__qr div')!;
  const qrToggle = dialog.querySelector<HTMLButtonElement>('[data-qr]')!;
  const copyLabel = dialog.querySelector('[data-copy] span')!;
  const status = dialog.querySelector<HTMLElement>('[role="status"]')!;
  const notice = root.querySelector<HTMLElement>('[data-download-notice]')!;
  let song: PlayerSong;
  let time = 0;
  let downloading = false;
  let noticeTimer = 0;

  function link() {
    const url = new URL('/music/', location.origin);
    url.searchParams.set('song', song.id);
    if (withTime.checked) url.searchParams.set('t', String(time));
    return url.href;
  }

  function show(panel: 'more' | 'share') {
    // 切歌后仍操作打开面板时的歌曲。
    if (!dialog.open) {
      const state = getState();
      if (!state.song) return;
      song = state.song;
      time = Math.floor(state.currentTime);
      withTime.checked = false;
      const cover = dialog.querySelector('img')!;
      cover.hidden = !song.cover;
      if (song.cover) cover.src = song.cover;
      dialog.querySelector('h2')!.textContent = song.title;
      dialog.querySelector('header p')!.textContent = song.artist;
      dialog.querySelector('[data-share-time]')!.textContent = formatTime(time);
      dialog.querySelector<HTMLElement>('[data-action="download"]')!.hidden = !song.downloadable;
    }
    dialog.dataset.panel = panel;
    dialog.querySelector('#mu-action-heading')!.textContent = panel === 'share' ? '分享歌曲' : '更多操作';
    for (const section of dialog.querySelectorAll<HTMLElement>('[data-action-panel]')) {
      section.hidden = section.dataset.actionPanel !== panel;
    }
    dialog.querySelector('figure')!.hidden = panel !== 'share';
    qrToggle.setAttribute('aria-expanded', 'false');
    urlInput.hidden = true;
    status.textContent = '';
    if (panel === 'share') updateShare();
    if (!dialog.open) dialog.showModal();
    dialog.scrollTop = 0;
    dialog.querySelector<HTMLButtonElement>('section:not([hidden]) button:not([hidden])')?.focus({ preventScroll: true });
  }

  async function download(target: PlayerSong | null) {
    if (!target?.downloadable || downloading) return;
    if (dialog.open) dialog.close();
    // 微信、QQ、微博、抖音等 App 内置浏览器会拦截 blob / 音频下载：
    // 跳转到携带歌曲 ID 的独立下载页，引导点击右上角「···」用系统浏览器打开后自动下载。
    if (detectInAppBrowser().blocked) {
      const url = new URL('/music/download/', location.origin);
      url.searchParams.set('song', target.id);
      window.location.assign(url.href);
      return;
    }
    downloading = true;
    window.clearTimeout(noticeTimer);
    const buttons = root.querySelectorAll<HTMLButtonElement>('[data-action="download"]');
    for (const button of buttons) button.disabled = true;
    notice.textContent = '正在准备《' + target.title + '》…';
    try {
      await downloadSong(target, lyrics.get(target.id));
      notice.textContent = '已发起下载 · ' + target.title;
    } catch {
      notice.textContent = '下载失败，请稍后重试';
    } finally {
      downloading = false;
      for (const button of buttons) button.disabled = false;
      noticeTimer = window.setTimeout(() => { notice.textContent = ''; }, 3000);
    }
  }

  async function updateShare() {
    status.textContent = '';
    copyLabel.textContent = '复制链接';
    urlInput.value = link();
    qr.replaceChildren();
    try {
      const { default: qrcode } = await import('qrcode-generator');
      const code = qrcode(0, 'M');
      code.addData(link());
      code.make();
      qr.innerHTML = code.createSvgTag({ scalable: true });
    } catch {
      status.textContent = '二维码生成失败，请复制链接';
    }
  }

  withTime.addEventListener('change', updateShare);
  dialog.querySelector('[data-copy]')!.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(link());
      copyLabel.textContent = '已复制';
    } catch {
      urlInput.hidden = false;
      urlInput.select();
      status.textContent = '请手动复制链接';
    }
  });
  qrToggle.addEventListener('click', () => {
    const open = qrToggle.getAttribute('aria-expanded') !== 'true';
    qrToggle.setAttribute('aria-expanded', String(open));
    if (open) qr.scrollIntoView({ block: 'nearest' });
  });

  root.addEventListener('click', (event) => {
    const button = (event.target as Element).closest('button');
    const action = button?.dataset.action;
    if (action === 'download') void download(dialog.open ? song : getState().song);
    if (action === 'more' || action === 'share') show(action);
    if (button?.hasAttribute('data-dismiss')) dialog.close();
    if (event.target === dialog) {
      const rect = dialog.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right ||
          event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
    }
  });
  let startY = 0;
  dialog.addEventListener('touchstart', (event) => {
    startY = dialog.scrollTop || window.matchMedia('(orientation: landscape)').matches
      ? Infinity : event.touches[0]!.clientY;
  }, { passive: true });
  dialog.addEventListener('touchend', (event) => {
    if (event.changedTouches[0]!.clientY - startY > 64) dialog.close();
  });
}
