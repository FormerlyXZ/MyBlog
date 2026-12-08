import type { ILyricsTag, IPicture } from 'music-metadata';

export interface EmbeddedMusic {
  title?: string;
  artist?: string;
  album?: string;
  duration?: number;
  lyrics?: string;
  cover?: File;
}

const lrcTag = /(?:^|[\r\n])\s*\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/;

function lyricTimestamp(milliseconds: number): string {
  const minutes = String(Math.floor(milliseconds / 60000)).padStart(2, '0');
  const seconds = String(Math.floor(milliseconds / 1000) % 60).padStart(2, '0');
  return `[${minutes}:${seconds}.${String(Math.floor(milliseconds) % 1000).padStart(3, '0')}]`;
}

function syncedText(lyrics: ILyricsTag): string {
  return lyrics.syncText.map(({ text, timestamp }) => {
    const timed = lyrics.timeStampFormat === 2 && timestamp !== undefined && timestamp >= 0;
    return (timed ? lyricTimestamp(timestamp) : '') + text;
  }).join('\n');
}

export async function readMusicTags(file: File): Promise<EmbeddedMusic> {
  const { parseBlob, selectCover } = await import('music-metadata');
  const { common, native, format } = await parseBlob(file, { duration: true });
  const cover = selectCover(common.picture);
  const nativeLyrics = Object.values(native).flat()
    .filter(({ id }) => /(?:^|:)(?:LYRICS|UNSYNCEDLYRICS|LYRICSUNSYNCED|LRC|USLT|ULT|©lyr|WM\/Lyrics)$/i.test(id))
    .map(({ value }) => {
      if (typeof value === 'string') return value;
      return value && typeof value === 'object' && 'text' in value && typeof value.text === 'string' ? value.text : '';
    })
    .filter(Boolean);
  const lyrics = nativeLyrics.find((text) => lrcTag.test(text))
    ?? common.lyrics?.filter((entry) => entry.timeStampFormat === 2 && entry.syncText.length).map(syncedText).filter(Boolean).join('\n')
    ?? nativeLyrics[0];
  const fallbackLyrics = common.lyrics?.map((entry) => entry.text || syncedText(entry)).filter(Boolean).join('\n');
  const picture = cover && /^image\/(?:jpeg|png|webp|gif|bmp|avif)$/i.test(cover.format)
    ? new File([Uint8Array.from(cover.data)], 'cover.' + cover.format.split('/')[1], { type: cover.format })
    : undefined;
  return {
    title: common.title,
    artist: common.artist || common.artists?.join('、'),
    album: common.album,
    duration: format.duration,
    lyrics: (lyrics || nativeLyrics[0] || fallbackLyrics)?.trim(),
    cover: picture,
  };
}

export async function compressMusic(
  file: File,
  tags: { title: string; artist: string; album: string; lyrics: string; cover?: File },
  progress: (percent: number) => void,
  signal: AbortSignal,
): Promise<File> {
  const [media, { updateBuffer }] = await Promise.all([import('mediabunny'), import('music-metadata')]);
  signal.throwIfAborted();
  const context = new AudioContext({ sampleRate: 44100 });
  let audio: AudioBuffer;
  try {
    audio = await context.decodeAudioData(await file.arrayBuffer());
  } catch {
    throw new Error('浏览器无法解码这段音频。可以取消压缩，上传原文件。');
  } finally {
    await context.close();
  }

  signal.throwIfAborted();
  const { sampleRate, numberOfChannels } = audio;
  const quality = new media.Quality({ bitrate: numberOfChannels === 1 ? 128000 : 256000 });
  if (!await media.canEncodeAudio('aac', { sampleRate, numberOfChannels, quality })) {
    const { registerAacEncoder } = await import('@mediabunny/aac-encoder');
    registerAacEncoder();
  }
  signal.throwIfAborted();

  const output = new media.Output({ target: new media.BufferTarget(), format: new media.Mp4OutputFormat() });
  const source = new media.AudioBufferSource({ codec: 'aac', quality });
  output.addAudioTrack(source);
  const cancel = () => { void output.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    await output.start();
    // Feed short blocks so encoding yields between blocks and can be canceled.
    const blockSize = sampleRate * 2;
    for (let offset = 0; offset < audio.length; offset += blockSize) {
      signal.throwIfAborted();
      const block = new AudioBuffer({
        length: Math.min(blockSize, audio.length - offset), sampleRate, numberOfChannels,
      });
      for (let channel = 0; channel < numberOfChannels; channel++) {
        block.getChannelData(channel).set(audio.getChannelData(channel).subarray(offset, offset + block.length));
      }
      await source.add(block);
      progress(Math.round((offset + block.length) * 98 / audio.length));
    }
    source.close();
    await output.finalize();
  } catch (error) {
    await output.cancel().catch(() => {});
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
  }

  signal.throwIfAborted();
  const cover = tags.cover;
  const picture: IPicture[] | undefined = cover && /image\/(jpeg|png)/i.test(cover.type) ? [{
    format: cover.type, data: new Uint8Array(await cover.arrayBuffer()), type: 'Cover (front)',
  }] : undefined;
  const buffer = output.target.buffer;
  if (!buffer) throw new Error('未能生成压缩后的音频。');
  const tagged = await updateBuffer(new Uint8Array(buffer), {
    title: tags.title, artist: tags.artist, album: tags.album, lyrics: tags.lyrics, picture,
  });
  return new File([Uint8Array.from(tagged)], file.name.replace(/\.[^.]+$/, '') + '.m4a', { type: 'audio/mp4' });
}
