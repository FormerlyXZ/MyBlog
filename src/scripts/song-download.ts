import { API_BASE } from '../consts';
import type { PlayerSong } from './player';

function assetUrl(song: PlayerSong, file: 'audio' | 'cover'): URL {
  const params = new URLSearchParams({ song: song.id, file });
  let url = new URL('/api/music/download?' + params, API_BASE);
  // 本地预览读取当前歌库的公开资源，避免依赖尚未发布的 Worker 与线上目录。
  if (location.hostname === 'localhost' || location.hostname === '127.0.0.1') {
    url = new URL(file === 'audio' ? song.src : song.cover!, location.href);
    if (url.origin !== location.origin) url.searchParams.set('local-download', location.host);
  }
  return url;
}

/** 原始音频直链（独立下载页在客户端打包失败时的兜底下载入口）。 */
export function directAudioDownloadUrl(song: PlayerSong): string {
  return assetUrl(song, 'audio').href;
}

async function fetchAsset(song: PlayerSong, file: 'audio' | 'cover', signal: AbortSignal) {
  const response = await fetch(assetUrl(song, file), { signal });
  if (!response.ok) throw new Error(file === 'audio' ? '音频读取失败' : '封面读取失败');
  return response.blob();
}

/** MP4 的 covr 只接受 JPEG 和 PNG。WebP 等其他封面在下载时转为 PNG。 */
async function artwork(cover: Blob) {
  if (!['image/jpeg', 'image/png'].includes(cover.type)) {
    const bitmap = await createImageBitmap(cover);
    try {
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('无法转换封面');
      context.drawImage(bitmap, 0, 0);
      cover = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('无法转换封面')), 'image/png');
      });
    } finally {
      bitmap.close();
    }
  }
  return { type: 'Cover (front)', format: cover.type, data: new Uint8Array(await cover.arrayBuffer()) };
}

export async function downloadSong(song: PlayerSong, lyrics: string | undefined) {
  if (!song.downloadable) throw new Error('歌曲未开放下载');
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 120000);
  try {
    const [audio, picture, { updateBuffer }] = await Promise.all([
      fetchAsset(song, 'audio', controller.signal),
      song.cover ? fetchAsset(song, 'cover', controller.signal).then(artwork) : undefined,
      import('music-metadata'),
    ]);
    // 保留原始音频帧和其他标签，写入完整 LRC（含逐行时间戳）。
    const tagged = await updateBuffer(new Uint8Array(await audio.arrayBuffer()), {
      title: song.title,
      artist: song.artist,
      album: song.album,
      lyrics: lyrics || undefined,
      picture: picture && [picture],
    });
    const blob = new Blob([tagged as Uint8Array<ArrayBuffer>], { type: audio.type });
    const rawExt = new URL(song.src, location.href).pathname.split('.').pop();
    const extension = rawExt && /^[a-z0-9]{1,8}$/i.test(rawExt) ? rawExt : 'm4a';
    const anchor = document.createElement('a');
    anchor.download = (song.artist + ' - ' + song.title).replace(/[\\/:*?"<>|]/g, '_') + '.' + extension;
    anchor.href = URL.createObjectURL(blob);
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(anchor.href), 60000);
  } finally {
    window.clearTimeout(timer);
    controller.abort();
  }
}
