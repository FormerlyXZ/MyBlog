export interface TocMotionRow {
  item: HTMLElement;
  link: HTMLElement;
  caret: HTMLElement | null;
  /** 圆点相对目录树顶部的位置。没有圆点的章节链接用 NaN。 */
  y: number;
  drawn: boolean;
}

interface RowFrame {
  row: TocMotionRow;
  rect: DOMRect;
  opacity: number;
  className: string;
}

export interface TocMotionFrame {
  top: number;
  left: number;
  rows: Map<TocMotionRow, RowFrame>;
  centers: Map<TocMotionRow, number>;
}

const ROW_LIMIT = 30;
const MOVE_MS = 240;
const EXIT_MS = 150;
const EASE_OUT = 'cubic-bezier(0.22, 1, 0.36, 1)';

/** 在开合前后各取一帧。排版直接落在最终状态，过渡只改行的位移和透明度。 */
export class TocBranchMotion {
  private animations = new Set<Animation>();
  private exits = new Map<TocMotionRow, HTMLElement>();
  private movingRows = new Set<TocMotionRow>();
  private reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  constructor(
    private tree: HTMLElement,
    private viewport: HTMLElement,
    private rail: SVGSVGElement,
  ) {}

  capture(rows: TocMotionRow[]): TocMotionFrame | null {
    if (this.reducedMotion.matches || typeof this.tree.animate !== 'function') return null;

    const viewport = this.viewport.getBoundingClientRect();
    const tree = this.tree.getBoundingClientRect();
    const top = Math.max(0, viewport.top);
    const bottom = Math.min(window.innerHeight, viewport.bottom);
    if (bottom <= top || tree.width === 0) return null;

    const visible = new Map<TocMotionRow, RowFrame>();
    const centers = new Map<TocMotionRow, number>();
    for (const row of rows) {
      if (!row.drawn && !this.exits.has(row)) continue;
      // 正常行用轨迹已缓存的圆点位置筛选，只有视口附近才读真实的矩形。
      const y = tree.top + row.y;
      if (row.drawn && Number.isFinite(y)) centers.set(row, y);
      if (visible.size >= ROW_LIMIT && Number.isFinite(y)) continue;
      if (!this.movingRows.has(row) && !this.exits.has(row) && (y < top - 36 || y > bottom + 36)) continue;

      const exit = this.exits.get(row);
      const rect = (exit ?? row.link).getBoundingClientRect();
      if (row.drawn && !Number.isFinite(y)) centers.set(row, rect.top + rect.height / 2);
      if (visible.size >= ROW_LIMIT || !rect.height || rect.bottom <= top || rect.top >= bottom) continue;

      const fading = exit ?? (this.movingRows.has(row) ? row.link : null);
      visible.set(row, {
        row, rect,
        opacity: fading ? Number(getComputedStyle(fading).opacity) : 1,
        className: exit?.className ?? row.item.className,
      });
    }
    return { top: tree.top, left: tree.left, rows: visible, centers };
  }

  play(before: TocMotionFrame, rows: TocMotionRow[]): void {
    const after = this.capture(rows);
    if (!after) return;

    const previousItems = new Map([...before.rows.values()].map((frame) => [frame.row.item, frame.rect]));
    const currentItems = new Map([...after.rows.values()].map((frame) => [frame.row.item, frame.rect]));
    for (const frame of before.rows.values()) {
      if (!frame.row.drawn) this.playExit(frame, after, this.parentBottom(frame.row.item, currentItems));
    }

    for (const { row, rect } of after.rows.values()) {
      const previous = before.rows.get(row);
      const oldCenter = before.centers.get(row);
      const entered = !previous && oldCenter === undefined;
      const oldTop = previous?.rect.top ?? (oldCenter === undefined
        ? this.parentBottom(row.item, previousItems) ?? rect.top - 9
        : oldCenter - rect.height / 2);
      const delta = oldTop - rect.top;
      const opacity = previous?.opacity ?? (entered ? 0 : 1);
      if (Math.abs(delta) < 1 && opacity > 0.99) continue;

      const movement = [{ transform: `translateY(${delta}px)` }, { transform: 'none' }];
      const keyframes: Keyframe[] = [
        { ...movement[0], opacity },
        { ...movement[1], opacity: 1 },
      ];
      // 先给下一行让位，再显出新标题。标题位置沿用同一条位移曲线。
      if (entered) keyframes.splice(1, 0, { offset: 0.62, opacity: 0 });
      this.movingRows.add(row);
      this.animate(row.link, keyframes, MOVE_MS, 'toc-branch-row', () => this.movingRows.delete(row));
      if (row.caret && Math.abs(delta) >= 1) {
        this.animate(row.caret, movement, MOVE_MS, 'toc-branch-caret');
      }
    }

    if (this.animations.size) {
      // 轨迹已是最终几何，淡入让它在标题滑动的短暂间隔里退到背景。
      this.animate(this.rail, [{ opacity: 0.2 }, { opacity: 1 }], 190, 'toc-branch-rail');
    }
  }

  private parentBottom(item: HTMLElement, positions: Map<HTMLElement, DOMRect>): number | undefined {
    let parent = item.parentElement?.closest<HTMLElement>('[data-toc-item]');
    while (parent) {
      const rect = positions.get(parent);
      if (rect) return rect.bottom;
      parent = parent.parentElement?.closest<HTMLElement>('[data-toc-item]');
    }
  }

  private playExit(frame: RowFrame, after: TocMotionFrame, parentBottom?: number): void {
    const { row, rect, opacity, className } = frame;
    const exit = document.createElement('div');
    exit.className = className;
    exit.classList.add('toc-motion-exit');
    exit.inert = true;
    exit.setAttribute('aria-hidden', 'true');
    if (row.item.dataset.tocLevel) exit.dataset.tocLevel = row.item.dataset.tocLevel;
    if (row.caret) exit.dataset.tocHasChildren = '1';
    Object.assign(exit.style, {
      top: `${rect.top - after.top}px`,
      left: `${rect.left - after.left}px`,
      width: `${rect.width}px`,
    });

    const link = row.link.cloneNode(true) as HTMLElement;
    link.removeAttribute('data-toc-link');
    link.querySelector('[data-toc-dot]')?.removeAttribute('data-toc-dot');
    exit.append(link);
    if (row.caret) {
      const caret = row.caret.cloneNode(true) as HTMLElement;
      caret.removeAttribute('data-toc-caret');
      exit.append(caret);
    }

    this.tree.append(exit);
    this.exits.set(row, exit);
    const travel = parentBottom === undefined ? -8 : Math.max(-65, Math.min(0, parentBottom - rect.top));
    this.animate(exit, [{ opacity }, { transform: `translateY(${travel}px)`, opacity: 0 }], EXIT_MS, 'toc-branch-exit', () => {
      this.exits.delete(row);
      exit.remove();
    });
  }

  private animate(
    element: Element,
    keyframes: Keyframe[],
    duration: number,
    id: string,
    onFinish?: () => void,
  ): void {
    const animation = element.animate(keyframes, { duration, easing: EASE_OUT, id });
    this.animations.add(animation);
    animation.onfinish = () => {
      this.animations.delete(animation);
      onFinish?.();
    };
  }

  clear(): void {
    for (const animation of this.animations) {
      animation.onfinish = null;
      animation.cancel();
    }
    this.animations.clear();
    this.movingRows.clear();
    for (const exit of this.exits.values()) exit.remove();
    this.exits.clear();
  }
}
