interface Article {
  title: string;
  desc: string;
  url: string;
  dateLabel: string;
  words: string;
  chapters?: { title: string; url: string }[];
}

export function bindCityArticle(onStep: (step: number) => void, onClose: () => void) {
  const panel = document.querySelector<HTMLElement>('[data-city-article]')!;
  const title = panel.querySelector<HTMLElement>('[data-city-article-title]')!;
  const body = panel.querySelector<HTMLElement>('[data-city-article-body]')!;
  const description = panel.querySelector<HTMLElement>('[data-city-article-description]')!;
  const meta = panel.querySelector<HTMLElement>('[data-city-article-meta]')!;
  const chapters = panel.querySelector<HTMLElement>('[data-city-chapters]')!;
  const list = panel.querySelector<HTMLElement>('[data-city-chapter-list]')!;
  const read = panel.querySelector<HTMLAnchorElement>('[data-city-read]')!;
  const previous = panel.querySelector<HTMLButtonElement>('[data-city-prev]')!;
  const next = panel.querySelector<HTMLButtonElement>('[data-city-next]')!;
  const position = panel.querySelector<HTMLElement>('[data-city-article-position]')!;
  previous.addEventListener('click', () => onStep(-1));
  next.addEventListener('click', () => onStep(1));
  panel.querySelector('[data-city-close]')!.addEventListener('click', onClose);
  return {
    show(post: Article, index: number, total: number) {
      const opening = panel.hidden;
      panel.hidden = false;
      title.textContent = post.title;
      description.textContent = post.desc;
      description.hidden = !post.desc;
      meta.textContent = `${post.dateLabel} · ${post.words}字`;
      read.href = post.url;
      previous.disabled = index === 0;
      next.disabled = index === total - 1;
      position.textContent = `${index + 1} / ${total}`;
      list.replaceChildren(...(post.chapters ?? []).map(chapter => {
        const li = document.createElement('li');
        const link = document.createElement('a');
        link.href = chapter.url;
        link.textContent = chapter.title;
        li.append(link);
        return li;
      }));
      chapters.hidden = !list.childElementCount;
      body.scrollTop = 0;
      if (opening || document.activeElement === previous && previous.disabled || document.activeElement === next && next.disabled) {
        title.focus({ preventScroll: true });
      }
    },
    hide() { panel.hidden = true; },
  };
}
