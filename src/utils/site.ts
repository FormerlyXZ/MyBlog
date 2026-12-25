/**
 * 前台与 Cloudflare Worker 打交道的小工具库
 * 负责：GitHub 登录弹窗、令牌存取、点赞/阅读数/统计接口调用、小提示条。
 *
 * 令牌存在 localStorage 里（key: melodyxz-user），只含 read:user 权限，
 * 只用来点赞和看统计，不碰后台编辑器（后台令牌是编辑器自己保管的）。
 */

import { API_BASE } from '../consts';

export interface Viewer {
  /** 后端 /api/me 返回的用户 id */
  id: number;
  /** GitHub 用户名 */
  login: string;
  /** 昵称（没设置就是用户名） */
  name: string;
  /** 头像图片地址 */
  avatar: string;
}

export interface Session extends Viewer {
  /** GitHub access token（read:user） */
  token: string;
  /** 登录时间戳 */
  at: number;
}

const STORAGE_KEY = 'melodyxz-user';
const EDIT_KEY = 'melodyxz-edit';
const AUTH_EVENT = 'melodyxz:auth';
const EDIT_EVENT = 'melodyxz:edit-auth';

// ---------------------------------------------------------------------------
// 会话存取
// ---------------------------------------------------------------------------

/** 读本机保存的登录会话，没有或格式不对返回 null */
export function getSession(): Session | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw) as Partial<Session>;
    if (!data || typeof data.token !== 'string' || !data.token) return null;
    if (typeof data.login !== 'string' || !data.login) return null;
    return {
      id: Number(data.id) || 0,
      login: data.login,
      name: typeof data.name === 'string' ? data.name : data.login,
      avatar: typeof data.avatar === 'string' ? data.avatar : '',
      token: data.token,
      at: Number(data.at) || 0,
    };
  } catch {
    return null;
  }
}

function saveSession(session: Session): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
  } catch {
    /* 隐私模式下写不进去，忽略即可 */
  }
}

/** 退出登录 */
export function clearSession(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {}
  dispatchAuthChange();
}

/** 登录状态变化时通知页面上的组件（页头、点赞按钮等） */
export function onAuthChange(callback: () => void): void {
  window.addEventListener(AUTH_EVENT, callback);
}

function dispatchAuthChange(): void {
  window.dispatchEvent(new CustomEvent(AUTH_EVENT));
}

// ---------------------------------------------------------------------------
// 写作会话（repo 权限，只在站长自己的浏览器里）
// ---------------------------------------------------------------------------
//
// 两套令牌互不干扰：
//   melodyxz-user  read:user   点赞、看统计（所有访客）
//   melodyxz-edit  repo        写文章、改配置、编辑相册（只有站长）
//
// 安全约定：只存本机 localStorage、退出即删、不发给任何第三方域名。

/** 读写作会话（没有就是 null） */
export function getEditSession(): Session | null {
  try {
    const raw = localStorage.getItem(EDIT_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw) as Partial<Session>;
    if (!data || typeof data.token !== 'string' || !data.token) return null;
    if (typeof data.login !== 'string' || !data.login) return null;
    return {
      id: Number(data.id) || 0,
      login: data.login,
      name: typeof data.name === 'string' ? data.name : data.login,
      avatar: typeof data.avatar === 'string' ? data.avatar : '',
      token: data.token,
      at: Number(data.at) || 0,
    };
  } catch {
    return null;
  }
}

function saveEditSession(session: Session): void {
  try {
    localStorage.setItem(EDIT_KEY, JSON.stringify(session));
  } catch {
    /* 忽略 */
  }
}

/** 退出写作会话 */
export function clearEditSession(): void {
  try {
    localStorage.removeItem(EDIT_KEY);
  } catch {}
  window.dispatchEvent(new CustomEvent(EDIT_EVENT));
}

/** 写作会话变化时通知页面 */
export function onEditAuthChange(callback: () => void): void {
  window.addEventListener(EDIT_EVENT, callback);
}

// ---------------------------------------------------------------------------
// 接口调用
// ---------------------------------------------------------------------------

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = 'ApiError';
  }
}

interface RequestOptions {
  method?: 'GET' | 'POST';
  body?: unknown;
  /** 是否带上登录令牌 */
  withToken?: boolean;
  /** 页面卸载或切后台时保持请求继续完成（如播放上报） */
  keepalive?: boolean;
}

export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body, withToken = false, keepalive = false } = options;
  const headers: Record<string, string> = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';

  if (withToken) {
    const session = getSession();
    if (session) headers.authorization = `Bearer ${session.token}`;
  }

  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 15000);

  let response: Response;
  try {
    response = await fetch(API_BASE + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
      keepalive,
    });
  } catch (error) {
    window.clearTimeout(timer);
    if ((error as Error).name === 'AbortError') {
      throw new ApiError(0, '请求超时，请检查网络后重试');
    }
    throw new ApiError(0, '连不上服务，请检查网络后重试');
  }
  window.clearTimeout(timer);

  let data: any = null;
  try {
    data = await response.json();
  } catch {
    /* 非 JSON 响应 */
  }

  if (!response.ok || (data && data.ok === false)) {
    const message = (data && typeof data.message === 'string' && data.message) || '服务暂时不可用，请稍后再试';
    throw new ApiError(response.status, message);
  }
  return data as T;
}

export interface MetaResult {
  likes: number;
  views: number;
  liked: boolean;
}

interface MetaResponse {
  ok: boolean;
  viewer: { login: string } | null;
  items: Record<string, { likes: number; views: number; liked: boolean }>;
}

/** 批量读取点赞数、阅读数、我是否点过赞 */
export async function fetchMeta(paths: string[]): Promise<Record<string, MetaResult>> {
  if (!paths.length) return {};
  const query = new URLSearchParams({ paths: paths.join(',') });
  const data = await request<MetaResponse>(`/api/meta?${query.toString()}`, { withToken: true });
  const result: Record<string, MetaResult> = {};
  for (const path of paths) {
    const item = data.items && data.items[path];
    if (item) result[path] = { likes: item.likes, views: item.views, liked: item.liked };
  }
  return result;
}

/** 点赞 / 取消点赞 */
export async function sendLike(path: string, action: 'like' | 'unlike'): Promise<{ liked: boolean; count: number }> {
  return request<{ ok: boolean; liked: boolean; count: number }>('/api/like', {
    method: 'POST',
    body: { path, action },
    withToken: true,
  });
}

/** 上报一次阅读（后端按 IP 30 分钟去重，同一人反复刷新不会重复计数） */
export async function sendView(path: string): Promise<{ counted: boolean; count: number }> {
  return request<{ ok: boolean; counted: boolean; count: number }>('/api/view', {
    method: 'POST',
    body: { path },
  });
}

export interface StatsPayload {
  ok: boolean;
  viewer: { login: string; name: string; avatar: string };
  totalViews: number;
  todayViews: number;
  totalLikes: number;
  posts: Array<{ path: string; views: number; likes: number }>;
  daily: Array<{ date: string; views: number }>;
  generatedAt: string;
}

/** 站长统计（只有站长账号能拿到数据，不是站长会抛 403） */
export async function fetchStats(): Promise<StatsPayload> {
  return request<StatsPayload>('/api/stats', { withToken: true });
}

/** 登录后取自己的信息 */
async function fetchMe(token: string): Promise<Viewer> {
  const response = await fetch(`${API_BASE}/api/me`, {
    headers: { accept: 'application/json', authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw new ApiError(response.status, '登录验证失败，请重试');
  const data = await response.json();
  if (!data || data.ok === false || !data.viewer) throw new ApiError(response.status, '登录验证失败，请重试');
  return {
    id: Number(data.viewer.id) || 0,
    login: String(data.viewer.login || ''),
    name: String(data.viewer.name || data.viewer.login || ''),
    avatar: String(data.viewer.avatar || ''),
  };
}

// ---------------------------------------------------------------------------
// GitHub 登录弹窗
// ---------------------------------------------------------------------------

let loginPromise: Promise<Session> | null = null;
let editLoginPromise: Promise<Session> | null = null;

interface PopupOptions {
  /** OAuth scope：read:user 给点赞，repo 给写作 */
  scope: string;
  /** 弹窗 name（同一个 name 会复用同一个窗口） */
  popupName: string;
}

/**
 * 打开 GitHub 授权弹窗，成功后返回会话（不写本地存储，由调用方决定存哪个 key）。
 *
 * 几个容易出错的细节都在这里处理掉了：
 * - 弹窗每 400ms 会被"敲门"一次，授权页只回一次结果，我们只处理第一条
 * - 授权页会把令牌交出来，然后稍后自动关窗；关窗可能和"正在处理令牌"撞车，
 *   所以关窗检测要留 4 秒宽限，等令牌处理完再判定失败
 */
function openOAuthPopup({ scope, popupName }: PopupOptions): Promise<Session> {
  return new Promise<Session>((resolve, reject) => {
    let popup: Window | null = null;
    try {
      popup = window.open(
        `${API_BASE}/auth?provider=github&scope=${encodeURIComponent(scope)}`,
        popupName,
        'width=560,height=720,menubar=no,toolbar=no,location=yes,status=no',
      );
    } catch {
      popup = null;
    }

    if (!popup) {
      reject(new ApiError(0, '登录窗口被浏览器拦截了，请允许弹出窗口后重试'));
      return;
    }

    let done = false; // Promise 是否已经结束
    let processing = false; // 是否已收到"登录结果"并正在处理
    let ticks = 0;
    let graceTimer: number | undefined;

    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      window.clearInterval(knockTimer);
      if (graceTimer !== undefined) window.clearTimeout(graceTimer);
      window.removeEventListener('message', onMessage);
      try {
        popup?.close();
      } catch {}
      fn();
    };

    // 每 400ms 向授权页"敲门"，它收到后才会把登录结果交回来
    const knockTimer = window.setInterval(() => {
      ticks += 1;
      if (ticks > 900) {
        finish(() => reject(new ApiError(0, '登录超时，请重试')));
        return;
      }
      if (processing) return;

      if (popup?.closed) {
        // 弹窗关了，但登录结果可能还在路上（授权页回传后会自动关窗）
        if (graceTimer === undefined) {
          graceTimer = window.setTimeout(() => {
            if (!done && !processing) {
              finish(() => reject(new ApiError(0, '登录窗口已关闭，没有完成登录')));
            }
          }, 4000);
        }
        return;
      }

      try {
        popup?.postMessage('authorizing:github', API_BASE);
      } catch {}
    }, 400);

    const onMessage = async (event: MessageEvent) => {
      if (done || event.origin !== API_BASE) return;
      const data = event.data;
      if (typeof data !== 'string') return;

      if (data.startsWith('authorization:github:error:')) {
        if (processing) return;
        processing = true;
        let message = 'GitHub 登录失败，请重试';
        try {
          const payload = JSON.parse(data.slice('authorization:github:error:'.length));
          if (payload && typeof payload.error === 'string' && payload.error) message = payload.error;
        } catch {}
        finish(() => reject(new ApiError(0, message)));
        return;
      }

      if (!data.startsWith('authorization:github:success:')) return;
      if (processing) return; // 只处理第一条成功消息，避免重复请求
      processing = true;

      let payload: { token?: string } = {};
      try {
        payload = JSON.parse(data.slice('authorization:github:success:'.length));
      } catch {}
      if (!payload.token) {
        finish(() => reject(new ApiError(0, '没有拿到登录令牌，请重试')));
        return;
      }

      try {
        const viewer = await fetchMe(payload.token);
        const session: Session = { ...viewer, token: payload.token, at: Date.now() };
        finish(() => resolve(session));
      } catch (error) {
        finish(() => reject(error instanceof Error ? error : new ApiError(0, '登录验证失败')));
      }
    };

    window.addEventListener('message', onMessage);
  });
}

/**
 * 前台 GitHub 登录（read:user，点赞 / 看统计用）。
 * 同一时间只允许一个登录流程。
 */
export function openLogin(): Promise<Session> {
  if (loginPromise) return loginPromise;

  loginPromise = openOAuthPopup({ scope: 'read:user', popupName: 'melodyxz-site-login' })
    .then((session) => {
      saveSession(session);
      dispatchAuthChange();
      return session;
    })
    .finally(() => {
      loginPromise = null;
    });

  return loginPromise;
}

export interface LoginPromptOptions {
  /** 弹窗标题 */
  title?: string;
  /** 说明文案 */
  message?: string;
  /** 确认按钮文字 */
  confirmText?: string;
  /** 取消按钮文字 */
  cancelText?: string;
}

const GITHUB_ICON_SVG =
  '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="currentColor">' +
  '<path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"></path>' +
  '</svg>';

let loginPromptPromise: Promise<Session | null> | null = null;

/**
 * 未登录用户触发需要登录的操作（如点赞 / 喜欢）时，先弹出「是否登录」确认框。
 *
 * 关键细节：
 * - 用户点「去登录」时在点击事件里**同步**调用 openLogin()，确保 Safari / iOS 等
 *   浏览器不会把异步 microtask 之后的 window.open 当作弹窗拦截。
 * - 用户点「暂不登录」/ 遮罩 / Esc 时返回 null（不抛错、不弹失败提示）。
 * - 原生全屏下把 <dialog> 挂进 fullscreenElement，避免被浏览器顶层遮住。
 */
export function promptLogin(options: LoginPromptOptions = {}): Promise<Session | null> {
  const existing = getSession();
  if (existing) return Promise.resolve(existing);
  if (loginPromptPromise) return loginPromptPromise;

  const {
    title = '需要登录 GitHub',
    message = '使用 GitHub 账号登录后即可点赞并同步记录，是否现在去登录？',
    confirmText = '去登录',
    cancelText = '暂不登录',
  } = options;

  let dialog = document.querySelector<HTMLDialogElement>('[data-login-prompt]');
  if (!dialog) {
    dialog = document.createElement('dialog');
    dialog.className = 'login-prompt';
    dialog.setAttribute('data-login-prompt', '');
    dialog.setAttribute('aria-labelledby', 'login-prompt-title');
    dialog.setAttribute('aria-describedby', 'login-prompt-desc');
    dialog.innerHTML =
      '<div class="login-prompt__body">' +
      '<div class="login-prompt__head">' +
      `<span class="login-prompt__badge" aria-hidden="true">${GITHUB_ICON_SVG}</span>` +
      '<div class="login-prompt__text">' +
      '<h2 id="login-prompt-title" class="login-prompt__title"></h2>' +
      '<p id="login-prompt-desc" class="login-prompt__desc"></p>' +
      '</div>' +
      '</div>' +
      '<div class="login-prompt__actions">' +
      '<button type="button" class="login-prompt__btn login-prompt__btn--cancel" data-lp-cancel></button>' +
      `<button type="button" class="login-prompt__btn login-prompt__btn--confirm" data-lp-confirm>${GITHUB_ICON_SVG}<span></span></button>` +
      '</div>' +
      '</div>';
  }

  const titleEl = dialog.querySelector<HTMLElement>('#login-prompt-title')!;
  const descEl = dialog.querySelector<HTMLElement>('#login-prompt-desc')!;
  const cancelBtn = dialog.querySelector<HTMLButtonElement>('[data-lp-cancel]')!;
  const confirmBtn = dialog.querySelector<HTMLButtonElement>('[data-lp-confirm]')!;
  const confirmLabel = confirmBtn.querySelector('span')!;

  titleEl.textContent = title;
  descEl.textContent = message;
  cancelBtn.textContent = cancelText;
  confirmLabel.textContent = confirmText;

  const parent =
    document.fullscreenElement ??
    (document as Document & { webkitFullscreenElement?: Element }).webkitFullscreenElement ??
    document.body;
  if (dialog.parentElement !== parent) parent.appendChild(dialog);

  const activeDialog = dialog;
  loginPromptPromise = new Promise<Session | null>((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      cancelBtn.removeEventListener('click', onCancelClick);
      confirmBtn.removeEventListener('click', onConfirmClick);
      activeDialog.removeEventListener('click', onBackdropClick);
      activeDialog.removeEventListener('cancel', onDialogCancel);
      activeDialog.removeEventListener('close', onDialogClose);
      document.removeEventListener('astro:before-swap', onSwap);
    };

    const finish = (task: Promise<Session | null>) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (activeDialog.open) activeDialog.close();
      task.then(resolve, reject);
    };

    const onCancelClick = () => finish(Promise.resolve(null));
    const onConfirmClick = () => {
      // 在点击回调内同步调 openLogin()，保住用户手势上下文不被浏览器拦弹窗。
      const task = openLogin();
      finish(task);
    };
    const onBackdropClick = (event: MouseEvent) => {
      if (event.target !== activeDialog) return;
      const rect = activeDialog.getBoundingClientRect();
      if (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      ) {
        finish(Promise.resolve(null));
      }
    };
    const onDialogCancel = (event: Event) => {
      event.preventDefault();
      finish(Promise.resolve(null));
    };
    const onDialogClose = () => {
      if (!settled) finish(Promise.resolve(null));
    };
    const onSwap = () => finish(Promise.resolve(null));

    cancelBtn.addEventListener('click', onCancelClick);
    confirmBtn.addEventListener('click', onConfirmClick);
    activeDialog.addEventListener('click', onBackdropClick);
    activeDialog.addEventListener('cancel', onDialogCancel);
    activeDialog.addEventListener('close', onDialogClose);
    document.addEventListener('astro:before-swap', onSwap);

    if (!activeDialog.open) activeDialog.showModal();
    confirmBtn.focus({ preventScroll: true });
  }).finally(() => {
    loginPromptPromise = null;
  });

  return loginPromptPromise;
}

/**
 * 写作授权（repo 权限，写文章 / 改配置 / 编辑相册用）。
 * 与点赞登录完全独立：用另一个弹窗名字、另一个 localStorage key。
 */
export function openEditLogin(): Promise<Session> {
  if (editLoginPromise) return editLoginPromise;

  editLoginPromise = openOAuthPopup({ scope: 'repo', popupName: 'melodyxz-edit-login' })
    .then((session) => {
      saveEditSession(session);
      window.dispatchEvent(new CustomEvent(EDIT_EVENT));
      dispatchAuthChange();
      return session;
    })
    .finally(() => {
      editLoginPromise = null;
    });

  return editLoginPromise;
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

let toastTimer: number | undefined;

/** 页面底部弹一条简短提示，3 秒后自动消失 */
export function showToast(message: string, variant?: 'music'): void {
  let toast = document.getElementById('melodyxz-toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'melodyxz-toast';
    toast.className = 'melodyxz-toast';
    toast.setAttribute('role', 'status');
    toast.setAttribute('aria-live', 'polite');
  }
  // 原生全屏和模态弹窗在浏览器顶层，body 下的提示会被挡住。
  const parent = document.querySelector('dialog[open]') ?? document.fullscreenElement ??
    (document as Document & { webkitFullscreenElement?: Element }).webkitFullscreenElement ?? document.body;
  if (toast.parentElement !== parent) parent.appendChild(toast);
  toast.textContent = message;
  toast.classList.toggle('is-music', variant === 'music');
  toast.classList.add('is-visible');
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toast?.classList.remove('is-visible');
  }, 3200);
}
