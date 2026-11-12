import { useEffect, useLayoutEffect } from 'react';

/** Scroll position of each page (by its address), for this app session. */
const positions = new Map<string, number>();

/**
 * Remembers how far each page was scrolled and, when `restore` is on, puts
 * the user back there on returning. Pages that load content late (images,
 * the 3D viewer) are retried for a moment until the page is tall enough.
 */
export function useScrollMemory(restore: boolean): void {
  useEffect(() => {
    let frame = 0;
    const onScroll = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => positions.set(window.location.hash, window.scrollY));
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  const hash = typeof window === 'undefined' ? '' : window.location.hash;
  useLayoutEffect(() => {
    if (!restore) return;
    const target = positions.get(hash) ?? 0;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout>;
    const apply = () => {
      window.scrollTo(0, target);
      if (Math.abs(window.scrollY - target) > 2 && ++tries < 20) timer = setTimeout(apply, 50);
    };
    apply();
    return () => clearTimeout(timer);
  }, [hash, restore]);
}
