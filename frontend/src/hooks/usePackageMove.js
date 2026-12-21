import { useEffect, useRef, useState } from 'react';

export default function usePackageMove(playerId, move) {
  const [held, setHeld] = useState(null);
  const [hover, setHover] = useState('');
  const last = useRef(null);
  const drag = useRef(null);

  function cancel() {
    cancelAnimationFrame(drag.current?.frame);
    drag.current = null;
    last.current = null;
    setHeld(null);
    setHover('');
  }

  useEffect(() => { cancel(); }, [playerId]);
  useEffect(() => {
    if (!held) return;
    const escape = event => { if (event.key === 'Escape') cancel(); };
    window.addEventListener('keydown', escape);
    window.addEventListener('blur', cancel);
    return () => {
      cancelAnimationFrame(drag.current?.frame);
      window.removeEventListener('keydown', escape);
      window.removeEventListener('blur', cancel);
    };
  }, [held]);

  const under = (x, y) => document.elementFromPoint(x, y)?.closest('[data-package-key]')?.dataset.packageKey || '';
  function track() {
    const point = drag.current;
    if (!point || !point.moved) return;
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
        if (!twice && held?.record._id !== record._id) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { x: event.clientX, y: event.clientY, panel: event.currentTarget.closest('.student-modal') };
        setHeld({ record, source });
      },
      onPointerMove(event) {
        const point = drag.current;
        if (!point || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
        if (!point.moved && Math.hypot(point.x - event.clientX, point.y - event.clientY) < 5) return;
        point.x = event.clientX;
        point.y = event.clientY;
        point.moved = true;
        if (!point.frame) track();
      },
      onPointerCancel() {
        // A touch scroll cancels pointer capture. Keep the session selected for tap-to-drop.
        if (drag.current) {
          cancelAnimationFrame(drag.current.frame);
          drag.current = null;
          setHover('');
        }
      },
      onPointerUp(event) {
        if (!drag.current) return;
        if (!drag.current.moved) { drag.current = null; return; }
        const cycle = under(event.clientX, event.clientY);
        cancel();
        if (cycle && cycle !== source) move(record, cycle);
      }
    })
  };
}
