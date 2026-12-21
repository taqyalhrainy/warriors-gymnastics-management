import { useEffect, useRef, useState } from 'react';

export default function usePackageMove(playerId, move) {
  const [held, setHeld] = useState(null);
  const [hover, setHover] = useState('');
  const last = useRef(null);
  const drag = useRef(null);

  function stopTracking() {
    const point = drag.current;
    if (!point) return;
    cancelAnimationFrame(point.frame);
    point.preview?.remove();
    drag.current = null;
  }

  function cancel() {
    stopTracking();
    last.current = null;
    setHeld(null);
    setHover('');
  }

  useEffect(() => {
    cancel();
    const escape = event => { if (event.key === 'Escape') cancel(); };
    window.addEventListener('keydown', escape);
    window.addEventListener('blur', cancel);
    return () => {
      stopTracking();
      window.removeEventListener('keydown', escape);
      window.removeEventListener('blur', cancel);
    };
  }, [playerId]);

  function lift(point) {
    const bounds = point.row.getBoundingClientRect();
    point.offsetX = point.x - bounds.left;
    point.offsetY = point.y - bounds.top;
    const preview = point.row.cloneNode(true);
    preview.removeAttribute('data-session');
    preview.setAttribute('aria-hidden', 'true');
    preview.inert = true;
    preview.classList.add('session-drag-preview');
    preview.style.width = bounds.width + 'px';
    point.preview = document.body.appendChild(preview);
    setHeld({ record: point.record, source: point.source });
  }

  const under = (x, y) => document.elementFromPoint(x, y)?.closest('[data-package-key]')?.dataset.packageKey || '';
  function track() {
    const point = drag.current;
    if (!point?.preview) return;
    point.preview.style.transform = `translate3d(${point.x - point.offsetX}px, ${point.y - point.offsetY}px, 0) rotate(-1deg)`;
    const rect = point.panel.getBoundingClientRect();
    if (point.y < rect.top + 48) point.panel.scrollTop -= 10;
    if (point.y > rect.bottom - 48) point.panel.scrollTop += 10;
    setHover(under(point.x, point.y));
    point.frame = requestAnimationFrame(track);
  }

  return {
    held,
    target: cycle => ({
      'data-package-key': cycle.records || held?.source === cycle.key ? undefined : cycle.key,
      'data-drop': held && !cycle.records && held.source !== cycle.key
        ? (hover === cycle.key ? 'over' : 'ready') : undefined
    }),
    choose(cycle) {
      if (!held) return false;
      if (!cycle.records && held.source !== cycle.key) move(held.record, cycle.key);
      cancel();
      return true;
    },
    row: (record, source, disabled) => disabled ? {} : ({
      tabIndex: 0,
      'data-session': held?.record._id === record._id ? 'held' : 'idle',
      onKeyDown(event) {
        if (event.target === event.currentTarget && event.key === 'Enter') setHeld({ record, source });
      },
      onPointerDown(event) {
        if (!event.isPrimary || event.button !== 0 || event.target.closest('button')) return;
        const now = performance.now();
        const twice = last.current?.id === record._id && now - last.current.time < 450;
        last.current = { id: record._id, time: now };
        const row = event.currentTarget;
        row.setPointerCapture(event.pointerId);
        drag.current = { x: event.clientX, y: event.clientY, panel: row.closest('.student-modal'), row, record, source };
        if (twice) setHeld({ record, source });
      },
      onPointerMove(event) {
        const point = drag.current;
        if (!point || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
        if (!point.preview) {
          if (Math.hypot(point.x - event.clientX, point.y - event.clientY) < 3) return;
          lift(point);
        }
        point.x = event.clientX;
        point.y = event.clientY;
        if (!point.frame) track();
      },
      onLostPointerCapture() {
        if (drag.current) cancel();
      },
      onPointerCancel: cancel,
      onPointerUp(event) {
        if (!drag.current) return;
        if (!drag.current.preview) { stopTracking(); return; }
        const cycle = under(event.clientX, event.clientY);
        cancel();
        if (cycle && cycle !== source) move(record, cycle);
      }
    })
  };
}
