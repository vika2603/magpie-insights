import { useEffect, useLayoutEffect, useRef } from "react";

/**
 * Pinned columns: name, total and change stay in view while the cells scroll sideways. Where the second and third
 * columns stick follows the widths of the first two header cells, which a ResizeObserver reports as they change; it
 * watches them again whenever the header row is drawn anew. Returns the ref for the table.
 */
export function usePinnedColumns() {
  const tableRef = useRef<HTMLTableElement | null>(null);
  const pinRef = useRef<{ ro: ResizeObserver | null; cells: Element[] }>({ ro: null, cells: [] });
  useLayoutEffect(() => {
    const cells = tableRef.current?.tHead?.rows[0]?.cells;
    const pin = pinRef.current;
    if (!cells || cells.length < 2 || typeof ResizeObserver === "undefined") return;
    if (cells[0] === pin.cells[0] && cells[1] === pin.cells[1]) return;
    pin.ro?.disconnect();
    pin.ro = new ResizeObserver(() => {
      const head = tableRef.current?.tHead?.rows[0]?.cells;
      const box = tableRef.current?.closest<HTMLElement>(".tbl");
      if (!head || head.length < 2 || !box) return;
      const a = head[0].getBoundingClientRect().width;
      box.style.setProperty("--aa-pin1", `${a}px`);
      box.style.setProperty("--aa-pin2", `${a + head[1].getBoundingClientRect().width}px`);
    });
    pin.cells = [cells[0], cells[1]];
    for (const el of pin.cells) pin.ro.observe(el);
  });
  useEffect(() => () => pinRef.current.ro?.disconnect(), []);
  return tableRef;
}
