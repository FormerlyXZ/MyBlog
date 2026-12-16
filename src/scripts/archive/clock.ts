const DAY = 24 * 60;

export function localMinute(): number {
  const now = new Date();
  return now.getHours() * 60 + now.getMinutes();
}

export function bindCityClock(onTime: (minute: number) => void) {
  const dial = document.querySelector<HTMLElement>('[data-city-dial]')!;
  const display = document.querySelector<HTMLButtonElement>('[data-city-clock]')!;
  let minute = localMinute();
  let pending = 0;
  let pointer: number | null = null;

  function update(value: number) {
    minute = ((value % DAY) + DAY) % DAY;
    const format = (n: number) => String(n).padStart(2, '0');
    const time = `${format(Math.floor(minute / 60))}:${format(minute % 60)}`;
    display.textContent = time;
    dial.style.setProperty('--clock-angle', `${minute / DAY * 360}deg`);
    dial.setAttribute('aria-valuenow', String(minute));
    dial.setAttribute('aria-valuetext', time);
    if (!pending) pending = requestAnimationFrame(() => { pending = 0; onTime(minute); });
  }
  function pointAt(event: PointerEvent) {
    const rect = dial.getBoundingClientRect();
    const x = event.clientX - rect.left - rect.width / 2;
    const y = event.clientY - rect.top - rect.height / 2;
    if (Math.hypot(x, y) < 6) return;
    update(Math.round(Math.atan2(x, -y) / (2 * Math.PI) * DAY));
  }
  dial.addEventListener('pointerdown', (event) => {
    if (!event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    dial.focus();
    pointer = event.pointerId;
    dial.setPointerCapture(pointer);
    pointAt(event);
  });
  dial.addEventListener('pointermove', event => { if (event.pointerId === pointer) pointAt(event); });
  dial.addEventListener('lostpointercapture', () => { pointer = null; });
  dial.addEventListener('keydown', (event) => {
    const offsets: Record<string, number> = { ArrowLeft: -5, ArrowDown: -5, ArrowRight: 5, ArrowUp: 5, PageDown: -60, PageUp: 60 };
    if (event.key === 'Home') update(0);
    else if (event.key === 'End') update(DAY - 1);
    else if (event.key in offsets) update(minute + offsets[event.key]);
    else return;
    event.preventDefault();
  });
  display.addEventListener('click', () => update(localMinute()));
  update(minute);
  return () => cancelAnimationFrame(pending);
}
