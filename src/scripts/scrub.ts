/**
 * 进度条 / 音量条的拖动小工具
 * ------------------------------------------------------------
 * 迷你碟片和音乐页都要用，所以单独放一份。
 * 用 Pointer Events（鼠标、触屏、手写笔一套逻辑）。
 */

export function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/**
 * 把一个元素变成「按住拖动出 0~1 的比例」的滑条。
 *
 * 注意 onRatio 在拖动过程中会连续触发 —— 只用来**画**（更新进度填充、
 * 时间文字、歌词预览），真正 setCurrentTime 要等到 onEnd，
 * 否则每移动一像素就解一次码，烫手。
 *
 * @param el        可拖动的元素（要有确定宽度）
 * @param onRatio   比例变化时回调（按下、移动都会触发）
 * @param options   onStart 标记「正在拖」；onEnd 拿到松手时的最终比例
 */
export function bindScrubber(
  el: HTMLElement,
  onRatio: (ratio: number) => void,
  options: { onStart?: () => void; onEnd?: (ratio: number) => void } = {},
): void {
  let dragging = false;
  let activePointerId: number | null = null;
  let activeTouchId: number | null = null;
  let last = 0;

  const isIgnoredTarget = (target: EventTarget | null): boolean =>
    Boolean(target instanceof Element && target.closest('[data-scrub-ignore]'));

  const ratioOfX = (clientX: number): number => {
    const rect = el.getBoundingClientRect();
    if (!rect.width) return 0;
    return clamp01((clientX - rect.left) / rect.width);
  };

  const updateX = (clientX: number): void => {
    const next = ratioOfX(clientX);
    if (Math.abs(next - last) < 0.0001) return;
    last = next;
    onRatio(last);
  };

  const findTouch = (list: TouchList): Touch | null => {
    if (activeTouchId === null) return list[0] ?? null;
    for (let i = 0; i < list.length; i += 1) {
      if (list[i]!.identifier === activeTouchId) return list[i]!;
    }
    return null;
  };

  const onPointerMove = (event: PointerEvent): void => {
    if (!dragging || activePointerId === null || event.pointerId !== activePointerId) return;
    if (!document.contains(el)) {
      finishDrag();
      return;
    }
    updateX(event.clientX);
  };

  const onPointerEnd = (event: PointerEvent): void => {
    if (!dragging || activePointerId === null || event.pointerId !== activePointerId) return;
    finishDrag();
  };

  const onPointerCancel = (event: PointerEvent): void => {
    if (!dragging || activePointerId === null || event.pointerId !== activePointerId) return;
    // 部分移动端浏览器在触摸刚开始时会误触发 pointercancel，若触摸仍在进行则交由 touch 事件接管
    if (activeTouchId !== null) {
      activePointerId = null;
      return;
    }
    finishDrag();
  };

  const onTouchMove = (event: TouchEvent): void => {
    if (!dragging) return;
    if (!document.contains(el)) {
      finishDrag();
      return;
    }
    if (event.cancelable) event.preventDefault();
    const touch = findTouch(event.touches) ?? findTouch(event.changedTouches);
    if (touch) updateX(touch.clientX);
  };

  const onTouchEnd = (event: TouchEvent): void => {
    if (!dragging) return;
    const touch = findTouch(event.changedTouches);
    if (!touch && event.touches.length > 0) return;
    if (touch) updateX(touch.clientX);
    finishDrag();
  };

  const detachWindow = (): void => {
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerEnd);
    window.removeEventListener('pointercancel', onPointerCancel);
    window.removeEventListener('touchmove', onTouchMove);
    window.removeEventListener('touchend', onTouchEnd);
    window.removeEventListener('touchcancel', onTouchEnd);
  };

  const attachWindow = (): void => {
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerEnd);
    window.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('touchmove', onTouchMove, { passive: false });
    window.addEventListener('touchend', onTouchEnd);
    window.addEventListener('touchcancel', onTouchEnd);
  };

  const startDrag = (clientX: number): void => {
    dragging = true;
    attachWindow();
    options.onStart?.();
    last = ratioOfX(clientX);
    onRatio(last);
  };

  const finishDrag = (): void => {
    if (!dragging) return;
    const pointerId = activePointerId;
    dragging = false;
    activePointerId = null;
    activeTouchId = null;
    detachWindow();
    if (pointerId !== null) {
      try {
        if (el.hasPointerCapture(pointerId)) el.releasePointerCapture(pointerId);
      } catch {
        /* 触屏或已脱离文档时忽略 */
      }
    }
    options.onEnd?.(last);
  };

  el.addEventListener('pointerdown', (event) => {
    if (dragging || isIgnoredTarget(event.target)) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (event.cancelable) event.preventDefault();
    activePointerId = event.pointerId;
    if (event.pointerType !== 'touch') {
      try {
        el.setPointerCapture(event.pointerId);
      } catch {
        /* 部分浏览器不允许捕获，由 window 监听兜底 */
      }
    }
    startDrag(event.clientX);
  });

  el.addEventListener(
    'touchstart',
    (event) => {
      if (isIgnoredTarget(event.target)) return;
      const touch = event.changedTouches[0];
      if (!touch) return;
      if (event.cancelable) event.preventDefault();
      if (dragging) {
        if (activeTouchId === null) activeTouchId = touch.identifier;
        return;
      }
      activeTouchId = touch.identifier;
      startDrag(touch.clientX);
    },
    { passive: false },
  );
}
