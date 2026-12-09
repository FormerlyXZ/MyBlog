import { readFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { imageMetadata } from 'astro/assets/utils';

const postsDir = fileURLToPath(new URL('../src/content/posts/', import.meta.url));
const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
const sizes = new Map();

function isWithin(directory, file) {
  const rel = relative(directory, file);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function publicImageSize(src) {
  if (typeof src !== 'string' || !src.startsWith('/') || src.startsWith('//')) return;
  let file;
  try {
    file = resolve(publicDir, `.${decodeURIComponent(src.split(/[?#]/, 1)[0])}`);
  } catch {
    return;
  }
  if (!isWithin(publicDir, file)) return;

  if (!sizes.has(file)) {
    sizes.set(file, readFile(file).then((data) => imageMetadata(data, src)).catch(() => null));
  }
  return sizes.get(file);
}

async function addImageAttributes(node, ctx) {
  const { src, width, height, loading, decoding, fetchPriority } = node.properties ?? {};
  if (width == null && height == null) {
    const size = await publicImageSize(src);
    if (!size) return;
    ctx.setProperty(node, 'width', size.width);
    ctx.setProperty(node, 'height', size.height);
  } else if (width == null || height == null) {
    return;
  }

  // 有原始宽高才能在延迟加载时预留空间；尊重作者指定的加载策略。
  if (loading == null && fetchPriority !== 'high') ctx.setProperty(node, 'loading', 'lazy');
  if (decoding == null) ctx.setProperty(node, 'decoding', 'async');
}

/** 文章中的插图按需下载，本地插图在 HTML 里预留原始宽高比。 */
export default function markdownPostImages({ fileURL }) {
  if (fileURL?.protocol !== 'file:' || !isWithin(postsDir, fileURLToPath(fileURL))) return;
  return {
    name: 'post-image-loading',
    element: {
      filter: ['img'],
      visit: addImageAttributes,
    },
  };
}
