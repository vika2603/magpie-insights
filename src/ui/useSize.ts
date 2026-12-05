import { useLayoutEffect, useState } from "react";

/** The element's width and, unless `withHeight` is false, height, following its resizes; 0 until it is measured. */
export function useSize(el: HTMLElement | null, withHeight = true): { w: number; h: number } {
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    if (!el) return;
    const update = () => {
      const w = el.clientWidth;
      const h = withHeight ? el.clientHeight : 0;
      setSize((s) => (s.w === w && s.h === h ? s : { w, h }));
    };
    update();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, [el, withHeight]);
  return size;
}
