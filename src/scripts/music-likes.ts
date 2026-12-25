import {
  ApiError,
  clearSession,
  getSession,
  onAuthChange,
  promptLogin,
  request,
  showToast,
  type LoginPromptOptions,
} from '../utils/site';

const liked = new Set<string>();
const listeners = new Set<() => void>();
let loading: Promise<void> | undefined;
let loaded = false;
let busy = false;
let generation = 0;

export function isLiked(id: string) {
  return liked.has(id);
}

export function onLikesChange(callback: () => void) {
  listeners.add(callback);
  return () => listeners.delete(callback);
}

function notify() {
  for (const callback of listeners) callback();
}

async function ensureLikes() {
  if (loaded) return;
  const version = generation;
  loading ??= request<{ ids: string[] }>('/api/music/likes', { withToken: true })
    .then(({ ids }) => {
      if (generation !== version) return;
      for (const id of ids) liked.add(id);
      loaded = true;
      notify();
    })
    .catch((error) => {
      if (generation === version) {
        loading = undefined;
        if (error instanceof ApiError && error.status === 401) clearSession();
      }
      throw error;
    });
  await loading;
}

function reset() {
  generation++;
  liked.clear();
  loading = undefined;
  loaded = false;
  notify();
  if (getSession()) void ensureLikes().catch(() => { /* 点击时重试 */ });
}

onAuthChange(reset);
window.addEventListener('storage', (event) => {
  if (!event.key || event.key === 'melodyxz-user') reset();
});
reset();

export async function requireLikes(prompt?: LoginPromptOptions) {
  try {
    if (!getSession()) {
      const session = await promptLogin(
        prompt ?? {
          title: '登录后喜欢歌曲',
          message: '听歌无需登录，但喜欢歌曲需要登录 GitHub 账号以保存你的收藏。是否现在去登录？',
        },
      );
      if (!session) return false;
    }
    await ensureLikes();
    return loaded;
  } catch (error) {
    showToast(error instanceof Error ? error.message : '读取喜欢列表失败');
    return false;
  }
}

async function toggleLike(id: string) {
  if (busy) return;
  busy = true;
  const next = !liked.has(id);
  let version = generation;
  try {
    if (!await requireLikes() || liked.has(id) === next) return;
    version = generation;
    const result = await request<{ liked: boolean }>('/api/music/like', {
      method: 'POST', withToken: true, body: { id, liked: next },
    });
    if (version !== generation) return;
    if (result.liked) liked.add(id);
    else liked.delete(id);
    notify();
  } catch (error) {
    if (version !== generation) return;
    if (error instanceof ApiError && error.status === 401) clearSession();
    showToast(error instanceof Error ? error.message : '保存失败，请稍后重试');
  } finally {
    busy = false;
  }
}

export function bindHeart(button: HTMLButtonElement, currentId: () => string | null) {
  function render() {
    const id = currentId();
    const active = Boolean(id && liked.has(id));
    const label = active ? '取消喜欢' : '喜欢这首歌';
    button.title = label;
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-pressed', String(active));
  }
  button.addEventListener('click', () => {
    const id = currentId();
    if (id) void toggleLike(id);
  });
  render();
  return render;
}
