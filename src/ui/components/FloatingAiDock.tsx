import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { t } from "../../shared/i18n";
import { fmtCompact } from "../format";
import type { AiActionItem, AiBridgeActions, AiBridgeSnapshot, AiToolItem } from "../types";
import type { ViewportContext } from "../viewportContext";
import { ChartView } from "./ChartView";
import { MarkdownView } from "./MarkdownView";
import { ChevronIcon } from "./Primitives";

interface FloatingAiDockProps {
  open: boolean;
  hasUnread?: boolean;
  shareVision: boolean;
  viewport: ViewportContext;
  snapshot: AiBridgeSnapshot;
  actions: AiBridgeActions;
  threadsCount: number;
  onOpen: () => void;
  onClose: () => void;
  onToggleVision: () => void;
  onNewThread: () => void;
  onOpenHistory: (btn: HTMLElement) => void;
  onExpandFull: () => void;
}

interface BoxGeom {
  x: number;
  y: number;
  w: number;
  h: number;
  docked: boolean;
  /** 悬浮球相对视口安全区的归一化锚点（0..1），确保在桌面端与手机端之间切换时始终保持相对位置 */
  fabRx: number;
  fabRy: number;
}

type ResizeDir = "w" | "e" | "n" | "s" | "nw" | "ne" | "sw" | "se";

const STORAGE_KEY = "magpie_coai_geom_v3";
const FAB_SIZE = 44;

function isNarrowScreen(): boolean {
  return typeof window !== "undefined" && window.innerWidth <= 680;
}

function fabBounds(): { minX: number; maxX: number; minY: number; maxY: number } {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const padX = vw <= 680 ? 12 : 18;
  const padTop = 52;
  const padBottom = vw <= 680 ? 16 : 20;
  const size = vw <= 680 ? 46 : FAB_SIZE;
  return {
    minX: padX,
    maxX: Math.max(padX, vw - size - padX),
    minY: padTop,
    maxY: Math.max(padTop, vh - size - padBottom),
  };
}

function fabPixelPos(rx: number, ry: number): { x: number; y: number } {
  const b = fabBounds();
  const cx = Math.max(0, Math.min(1, rx));
  const cy = Math.max(0, Math.min(1, ry));
  return {
    x: Math.round(b.minX + cx * (b.maxX - b.minX)),
    y: Math.round(b.minY + cy * (b.maxY - b.minY)),
  };
}

function fabRatioFromPixel(px: number, py: number): { rx: number; ry: number } {
  const b = fabBounds();
  const spanX = b.maxX - b.minX;
  const spanY = b.maxY - b.minY;
  return {
    rx: spanX > 0 ? Math.max(0, Math.min(1, (px - b.minX) / spanX)) : 1,
    ry: spanY > 0 ? Math.max(0, Math.min(1, (py - b.minY) / spanY)) : 1,
  };
}

function clampGeom(g: BoxGeom): BoxGeom {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const minW = Math.min(340, Math.max(260, vw - 16));
  const minH = Math.min(360, Math.max(260, vh - 56));
  const w = Math.max(minW, Math.min(vw - 20, g.w));
  const h = Math.max(minH, Math.min(vh - 56, g.h));
  const x = Math.max(10, Math.min(vw - w - 10, g.x));
  const y = Math.max(44, Math.min(vh - h - 10, g.y));
  const fabRx = Math.max(0, Math.min(1, Number.isFinite(g.fabRx) ? g.fabRx : 1));
  const fabRy = Math.max(0, Math.min(1, Number.isFinite(g.fabRy) ? g.fabRy : 1));
  return { ...g, x, y, w, h, fabRx, fabRy };
}

function loadGeom(): BoxGeom {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const defW = Math.min(430, Math.max(340, vw - 24));
  const defH = Math.min(600, Math.max(420, vh - 96));
  const fallback: BoxGeom = {
    x: Math.max(10, vw - defW - 18),
    y: Math.max(46, vh - defH - 18),
    w: defW,
    h: defH,
    docked: false,
    fabRx: 1,
    fabRy: 1,
  };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const p = JSON.parse(raw);
    return clampGeom({
      x: Number.isFinite(Number(p.x)) ? Number(p.x) : fallback.x,
      y: Number.isFinite(Number(p.y)) ? Number(p.y) : fallback.y,
      w: Number.isFinite(Number(p.w)) ? Number(p.w) : fallback.w,
      h: Number.isFinite(Number(p.h)) ? Number(p.h) : fallback.h,
      docked: Boolean(p.docked),
      fabRx: Number.isFinite(Number(p.fabRx)) ? Number(p.fabRx) : 1,
      fabRy: Number.isFinite(Number(p.fabRy)) ? Number(p.fabRy) : 1,
    });
  } catch {
    return fallback;
  }
}

function saveGeom(g: BoxGeom) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(g));
  } catch {
    /* 沙箱或隐私模式忽略 */
  }
}

function CompactToolRow({ item }: { item: AiToolItem }) {
  const argsText =
    item.args && Object.keys(item.args).length ? `${t("参数：{args}", { args: JSON.stringify(item.args) })}\n\n` : "";
  const body = `${argsText}${item.detail || ""}`.trim();
  if (!body) {
    return (
      <div className="ai-tool">
        <summary>
          <b>{item.label}</b>
          <span>{item.summary}</span>
          <span className="faint">{item.ms}ms</span>
        </summary>
      </div>
    );
  }
  return (
    <details className="ai-tool">
      <summary>
        <b>{item.label}</b>
        <span>{item.summary}</span>
        <span className="faint">{item.ms}ms</span>
      </summary>
      <pre className="ai-tool-body">{body}</pre>
    </details>
  );
}

function CompactActionCard({
  action,
  running,
  busyActionId,
  actions,
}: {
  action: AiActionItem;
  running: boolean;
  busyActionId: string;
  actions: AiBridgeActions;
}) {
  const busyNow = busyActionId === action.actionId || busyActionId === "__batch__";
  let badgeText = t("待确认");
  let badgeKind = "warn";
  switch (action.status) {
    case "done":
      badgeText = t("已执行");
      badgeKind = "ok";
      break;
    case "failed":
      badgeText = t("执行失败");
      badgeKind = "danger";
      break;
    case "canceled":
      badgeText = t("已取消");
      badgeKind = "off";
      break;
  }
  return (
    <div className={`ai-action ${action.status}`}>
      <div className="ai-action-head">
        <span className={`badge ${badgeKind}`}>{badgeText}</span>
        <b>{action.title}</b>
      </div>
      {action.reason && <div className="ai-action-reason">{action.reason}</div>}
      <div className="ai-action-cmd">{action.commandPreview}</div>
      {action.status === "pending" && (
        <div className="ai-action-btns">
          <button
            type="button"
            className="btn-primary"
            disabled={busyNow}
            onClick={() => actions.approveAction(action.actionId, true)}
          >
            {busyNow ? t("执行中…") : t("确认执行")}
          </button>
          <button
            type="button"
            className="text action"
            disabled={busyNow}
            onClick={() => actions.approveAction(action.actionId, false)}
          >
            {t("取消")}
          </button>
        </div>
      )}
      {action.status === "done" && !running && (
        <div className="ai-action-btns">
          <button type="button" className="text" onClick={() => actions.verifyAction(action.title)}>
            {t("让 AI 复查结果")}
          </button>
        </div>
      )}
      {action.output && <div className="ai-action-out">{action.output}</div>}
    </div>
  );
}

export function FloatingAiDock({
  open,
  hasUnread = false,
  shareVision,
  viewport,
  snapshot,
  actions,
  threadsCount,
  onOpen,
  onClose,
  onToggleVision,
  onNewThread,
  onOpenHistory,
  onExpandFull,
}: FloatingAiDockProps) {
  const [geom, setGeom] = useState<BoxGeom>(loadGeom);
  const [isMobile, setIsMobile] = useState<boolean>(isNarrowScreen);
  const [, setVpTick] = useState(0);
  const [fabDragging, setFabDragging] = useState(false);
  const [winDragging, setWinDragging] = useState(false);
  const [snapRight, setSnapRight] = useState(false);
  const [resizing, setResizing] = useState(false);
  const [previewVision, setPreviewVision] = useState(false);
  const [draft, setDraft] = useState("");

  const bodyRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const autoScrollRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const lastForceSeqRef = useRef(snapshot.scrollForceSeq);
  const geomRef = useRef(geom);
  geomRef.current = geom;
  const snapRightRef = useRef(false);
  const fabSuppressUntilRef = useRef(0);
  const activeCleanupRef = useRef<(() => void) | null>(null);

  // 组件卸载时清理进行中的拖拽/缩放监听
  useEffect(() => () => activeCleanupRef.current?.(), []);

  const items = snapshot.thread?.items || [];
  const running = snapshot.running;
  const pendingCount = items.filter((x) => x.role === "action" && x.status === "pending").length;
  const batchBusy = Boolean(snapshot.busyActionId);
  const [pendingBefore, pendingAfter] = t("{n} 项待确认操作").split("{n}");

  // 打开浮窗时确保坐标夹紧在当前视口内（仅桌面非触屏自动聚焦，避免手机端强弹软键盘）
  useEffect(() => {
    if (!open) return;
    setGeom((g) => clampGeom(g));
    const coarse = window.matchMedia?.("(pointer: coarse)").matches || isNarrowScreen();
    if (coarse) return;
    const timer = window.setTimeout(() => {
      try {
        inputRef.current?.focus({ preventScroll: true });
      } catch {
        inputRef.current?.focus();
      }
    }, 60);
    return () => window.clearTimeout(timer);
  }, [open]);

  // 窗口缩放或桌面/手机切换时按相对比例实时重算悬浮球像素坐标，保持相对位置不漂移
  useEffect(() => {
    const onResize = () => {
      setIsMobile(isNarrowScreen());
      setVpTick((n) => n + 1);
      setGeom((g) => clampGeom(g));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // 自适应输入框高度
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(110, Math.max(24, el.scrollHeight))}px`;
  }, [draft, open]);

  // 流式跟底（向上滚动自动解锁）
  useLayoutEffect(() => {
    const sc = bodyRef.current;
    if (!sc) return;
    if (snapshot.scrollForceSeq !== lastForceSeqRef.current) {
      lastForceSeqRef.current = snapshot.scrollForceSeq;
      autoScrollRef.current = true;
    }
    if (autoScrollRef.current) {
      sc.scrollTop = sc.scrollHeight;
      lastScrollTopRef.current = sc.scrollTop;
    }
  }, [items.length, snapshot.streamText, snapshot.statusText, running, snapshot.scrollForceSeq, open]);

  const handleScroll = () => {
    const sc = bodyRef.current;
    if (!sc) return;
    const cur = sc.scrollTop;
    const dist = sc.scrollHeight - cur - sc.clientHeight;
    if (cur < lastScrollTopRef.current - 2) autoScrollRef.current = false;
    else if (dist < 24) autoScrollRef.current = true;
    lastScrollTopRef.current = cur;
  };

  const openNearFab = () => {
    setGeom((g) => {
      if (g.docked) return clampGeom(g);
      const pos = fabPixelPos(g.fabRx, g.fabRy);
      const onRight = g.fabRx >= 0.5;
      const targetX = onRight ? pos.x + FAB_SIZE - g.w : pos.x;
      const targetY = pos.y + FAB_SIZE - g.h;
      const next = clampGeom({ ...g, x: targetX, y: targetY });
      saveGeom(next);
      return next;
    });
    onOpen();
  };

  /* -------------------- 1) 圆形悬浮球：全屏任意拖动（相对视口比例记忆） / 轻点展开 -------------------- */

  const onFabDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    activeCleanupRef.current?.();
    const el = e.currentTarget;
    const pid = e.pointerId;
    const startX = e.clientX;
    const startY = e.clientY;
    const orig = fabPixelPos(geomRef.current.fabRx, geomRef.current.fabRy);
    let moved = false;
    try {
      el.setPointerCapture(pid);
    } catch {
      /* ignore */
    }

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pid) return;
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!moved && dx * dx + dy * dy > 25) {
        moved = true;
        setFabDragging(true);
      }
      if (!moved) return;
      const nextRatio = fabRatioFromPixel(orig.x + dx, orig.y + dy);
      setGeom((g) => ({ ...g, fabRx: nextRatio.rx, fabRy: nextRatio.ry }));
    };

    const finish = (ev?: PointerEvent) => {
      if (ev && ev.pointerId !== pid) return;
      cleanup();
      try {
        el.releasePointerCapture(pid);
      } catch {
        /* ignore */
      }
      setFabDragging(false);
      if (moved) {
        fabSuppressUntilRef.current = Date.now() + 180;
        saveGeom(geomRef.current);
      }
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      if (activeCleanupRef.current === cleanup) activeCleanupRef.current = null;
    };

    activeCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  };

  const onFabClick = () => {
    if (Date.now() < fabSuppressUntilRef.current) return;
    openNearFab();
  };

  /* -------------------- 2) 浮窗标题栏：上下左右拖动 + 停靠脱离 + 右缘吸附展开 -------------------- */

  const onHeadDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest("button")) return;
    e.preventDefault();
    activeCleanupRef.current?.();
    const el = e.currentTarget;
    const pid = e.pointerId;
    const g0 = geomRef.current;
    const startX = e.clientX;
    const startY = e.clientY;
    const origX = g0.docked ? window.innerWidth - g0.w - 10 : g0.x;
    const origY = g0.docked ? 46 : g0.y;
    const origW = g0.w;
    let detached = !g0.docked;
    snapRightRef.current = false;
    setSnapRight(false);
    setWinDragging(true);
    try {
      el.setPointerCapture(pid);
    } catch {
      /* ignore */
    }

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pid) return;
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!detached) {
        if (dx * dx + dy * dy < 36) return;
        detached = true;
      }
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const curH = geomRef.current.h;
      const nx = Math.max(10, Math.min(vw - origW - 10, origX + dx));
      const ny = Math.max(44, Math.min(vh - curH - 10, origY + dy));
      setGeom((g) => ({ ...g, docked: false, x: nx, y: ny }));
      const shouldSnap = ev.clientX >= vw - 28 || nx + origW >= vw - 14;
      if (shouldSnap !== snapRightRef.current) {
        snapRightRef.current = shouldSnap;
        setSnapRight(shouldSnap);
      }
    };

    const finish = (ev?: PointerEvent) => {
      if (ev && ev.pointerId !== pid) return;
      cleanup();
      try {
        el.releasePointerCapture(pid);
      } catch {
        /* ignore */
      }
      setWinDragging(false);
      const shouldDock = snapRightRef.current;
      snapRightRef.current = false;
      setSnapRight(false);
      if (shouldDock) {
        setGeom((g) => {
          const next = { ...g, docked: true };
          saveGeom(next);
          return next;
        });
      } else {
        saveGeom(geomRef.current);
      }
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      if (activeCleanupRef.current === cleanup) activeCleanupRef.current = null;
    };

    activeCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  };

  /* -------------------- 3) 四边/四角调尺寸 -------------------- */

  const onResizeDown = (dir: ResizeDir) => (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    activeCleanupRef.current?.();
    const el = e.currentTarget;
    const pid = e.pointerId;
    const startX = e.clientX;
    const startY = e.clientY;
    const orig = geomRef.current;
    setResizing(true);
    try {
      el.setPointerCapture(pid);
    } catch {
      /* ignore */
    }

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pid) return;
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      let { x, y, w, h } = orig;

      if (dir.includes("w")) {
        const maxW = orig.docked ? Math.min(780, vw - 24) : orig.x + orig.w - 10;
        const nextW = Math.max(340, Math.min(maxW, orig.w - dx));
        if (!orig.docked) x = orig.x + (orig.w - nextW);
        w = nextW;
      }
      if (dir.includes("e") && !orig.docked) {
        const maxW = vw - orig.x - 10;
        w = Math.max(340, Math.min(maxW, orig.w + dx));
      }
      if (dir.includes("n") && !orig.docked) {
        const maxH = orig.y + orig.h - 44;
        const nextH = Math.max(360, Math.min(maxH, orig.h - dy));
        y = orig.y + (orig.h - nextH);
        h = nextH;
      }
      if (dir.includes("s") && !orig.docked) {
        const maxH = vh - orig.y - 10;
        h = Math.max(360, Math.min(maxH, orig.h + dy));
      }
      setGeom((g) => ({ ...g, x, y, w, h }));
    };

    const finish = (ev?: PointerEvent) => {
      if (ev && ev.pointerId !== pid) return;
      cleanup();
      try {
        el.releasePointerCapture(pid);
      } catch {
        /* ignore */
      }
      setResizing(false);
      saveGeom(geomRef.current);
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      if (activeCleanupRef.current === cleanup) activeCleanupRef.current = null;
    };

    activeCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  };

  const toggleDocked = () => {
    setGeom((g) => {
      const next = clampGeom({ ...g, docked: !g.docked });
      saveGeom(next);
      return next;
    });
  };

  const handleSubmit = () => {
    if (running) return;
    const text = draft.trim();
    if (!text) return;
    setDraft("");
    autoScrollRef.current = true;
    actions.send(text);
  };

  if (!open) {
    const fabPos = fabPixelPos(geom.fabRx, geom.fabRy);
    let tipTitle = t("共视 AI（{label}）· 点击展开，按住拖动", { label: viewport.label });
    if (running) {
      tipTitle = t("正在分析：{status} · 点击查看", { status: snapshot.statusText || t("思考中…") });
    } else if (hasUnread) {
      tipTitle = t("共视 AI 已完成分析 · 点击查看结果");
    }
    return (
      <button
        type="button"
        id="coai-fab"
        className={`coai-fab${fabDragging ? " dragging" : ""}${running ? " is-running" : ""}`}
        style={{ left: fabPos.x, top: fabPos.y }}
        title={tipTitle}
        aria-label={running ? t("共视 AI 正在分析，点击展开") : t("打开共视 AI")}
        onPointerDown={onFabDown}
        onClick={onFabClick}
      >
        {running && <span className="coai-fab-ring" aria-hidden="true" />}
        {!running && hasUnread && <span className="coai-fab-unread" aria-hidden="true" />}
        <svg viewBox="0 0 20 20" width="19" height="19" aria-hidden="true">
          <path
            d="M4.2 5.2A2.2 2.2 0 0 1 6.4 3h7.2a2.2 2.2 0 0 1 2.2 2.2v6.6a2.2 2.2 0 0 1-2.2 2.2H9.6l-3.3 2.6a.6.6 0 0 1-.97-.47V14H6.4a2.2 2.2 0 0 1-2.2-2.2V5.2Z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
          <circle cx="8" cy="8.6" r="1" fill="currentColor" />
          <circle cx="12" cy="8.6" r="1" fill="currentColor" />
        </svg>
      </button>
    );
  }

  let winLayoutClass = "";
  let winStyle: { left?: number; top?: number; width: number; height?: number } | undefined;
  if (isMobile) {
    winLayoutClass = " mobile-sheet";
  } else if (geom.docked) {
    winLayoutClass = " docked";
    winStyle = { width: geom.w };
  } else {
    winStyle = { left: geom.x, top: geom.y, width: geom.w, height: geom.h };
  }

  return (
    <>
      {isMobile && <div className="coai-backdrop" onClick={onClose} />}
      {!isMobile && snapRight && <div className="coai-snap-hint" style={{ width: geom.w }} />}
      <aside
        id="coai-win"
        className={`coai-win${winLayoutClass}${winDragging ? " dragging" : ""}${resizing ? " resizing" : ""}`}
        style={winStyle}
        aria-label={t("共视 AI 悬浮窗")}
      >
        {isMobile && <div className="coai-sheet-handle" onClick={onClose} aria-hidden="true" />}
        {!isMobile && (
          <>
            <div className="coai-rh coai-rh-w" onPointerDown={onResizeDown("w")} />
            {!geom.docked &&
              (["e", "n", "s", "nw", "ne", "sw", "se"] as ResizeDir[]).map((dir) => (
                <div key={dir} className={`coai-rh coai-rh-${dir}`} onPointerDown={onResizeDown(dir)} />
              ))}
          </>
        )}

        <div className="coai-head" onPointerDown={isMobile ? undefined : onHeadDown}>
          {!isMobile && (
            <span className="coai-head-grip" aria-hidden="true">
              <svg viewBox="0 0 12 12" width="11" height="11">
                <circle cx="3.5" cy="3.5" r="1" fill="currentColor" />
                <circle cx="8.5" cy="3.5" r="1" fill="currentColor" />
                <circle cx="3.5" cy="8.5" r="1" fill="currentColor" />
                <circle cx="8.5" cy="8.5" r="1" fill="currentColor" />
              </svg>
            </span>
          )}
          <span className="coai-head-title" title={snapshot.thread?.title || t("共视 AI")}>
            {snapshot.thread?.title || t("共视 AI")}
          </span>
          <div className="coai-head-btns">
            {threadsCount > 0 && (
              <button
                type="button"
                className="coai-icon-btn"
                title={t("切换历史对话")}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => onOpenHistory(e.currentTarget)}
              >
                {t("历史 ({n})", { n: threadsCount })}
              </button>
            )}
            {items.length > 0 && (
              <button type="button" className="coai-icon-btn" title={t("开启新对话")} onClick={onNewThread}>
                +
              </button>
            )}
            {!isMobile && (
              <button
                type="button"
                className={`coai-icon-btn${geom.docked ? " on" : ""}`}
                title={geom.docked ? t("切回自由悬浮窗") : t("停靠到右侧展开")}
                onClick={toggleDocked}
              >
                <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
                  <rect
                    x="2"
                    y="2.5"
                    width="12"
                    height="11"
                    rx="2"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.4"
                  />
                  <path d="M9.5 2.5v11" stroke="currentColor" strokeWidth="1.4" />
                </svg>
              </button>
            )}
            <button type="button" className="coai-icon-btn" title={t("在全屏 AI 助手页继续")} onClick={onExpandFull}>
              <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
                <path
                  d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5 9 7M2.5 13.5 7 9"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
            <button type="button" className="coai-icon-btn" title={t("收起为悬浮球")} onClick={onClose}>
              ×
            </button>
          </div>
        </div>

        <div className={`coai-vision${shareVision ? "" : " paused"}`}>
          <div className="coai-vision-row">
            <i className="coai-vision-dot" aria-hidden="true" />
            <span className="coai-vision-label" title={viewport.summary}>
              <b>{shareVision ? t("正在共视") : t("已暂停共视")}</b>
              {viewport.label}
            </span>
            {shareVision && (
              <button type="button" className="coai-vision-toggle" onClick={() => setPreviewVision((v) => !v)}>
                {previewVision ? t("收起") : t("所见")}
              </button>
            )}
            <button type="button" className="coai-vision-toggle" onClick={onToggleVision}>
              {shareVision ? t("暂停") : t("开启")}
            </button>
          </div>
          {shareVision && previewVision && <div className="coai-vision-preview">{viewport.summary}</div>}
        </div>

        <div className="coai-body" ref={bodyRef} onScroll={handleScroll}>
          {!items.length && !running ? (
            <div className="coai-empty">
              <div className="coai-empty-tip">
                {shareVision
                  ? t("正和你一起看着「{view}」的整页数据，直接提问或选一项开始：", { view: viewport.viewName })
                  : t("已暂停共享当前屏幕视野，你仍可以直接提问或调工具查全量账本。")}
              </div>
              {viewport.suggestions.map((s) => (
                <button
                  key={s.title}
                  type="button"
                  className="coai-suggest"
                  onClick={() => {
                    autoScrollRef.current = true;
                    actions.send(s.prompt);
                  }}
                >
                  <span>{s.title}</span>
                  <span aria-hidden="true">↗</span>
                </button>
              ))}
            </div>
          ) : (
            <div className="ai-stream">
              {items.map((item, idx) => {
                if (item.role === "user") {
                  return (
                    <div key={idx} className="ai-msg-user">
                      {item.text}
                    </div>
                  );
                }
                if (item.role === "tool") {
                  return <CompactToolRow key={idx} item={item} />;
                }
                if (item.role === "visual") {
                  return <ChartView key={idx} visual={item} />;
                }
                if (item.role === "action") {
                  return (
                    <CompactActionCard
                      key={item.actionId || idx}
                      action={item}
                      running={running}
                      busyActionId={snapshot.busyActionId}
                      actions={actions}
                    />
                  );
                }
                if (item.role === "assistant") {
                  const metaParts: React.ReactNode[] = [];
                  if (item.model)
                    metaParts.push(
                      <span key="m" className="mono">
                        {item.model}
                      </span>,
                    );
                  if (item.ms) metaParts.push(`${(item.ms / 1000).toFixed(1)}s`);
                  if (item.usage) {
                    metaParts.push(
                      `${fmtCompact(item.usage.prompt_tokens)}→${fmtCompact(item.usage.completion_tokens)}`,
                    );
                  }
                  return (
                    <div key={idx} className="ai-msg-bot">
                      <div className="ai-output">
                        <MarkdownView text={item.text} />
                      </div>
                      <div className="ai-msg-meta">
                        {metaParts.map((part, pi) => (
                          <React.Fragment key={pi}>
                            {pi > 0 && " · "}
                            {part}
                          </React.Fragment>
                        ))}
                        <span className="grow" />
                        <button
                          type="button"
                          className="text"
                          onClick={(e) => actions.copyText(item.text, e.currentTarget, t("内容"))}
                        >
                          {t("复制")}
                        </button>
                      </div>
                    </div>
                  );
                }
                return null;
              })}

              {pendingCount >= 2 && (
                <div className="ai-batch-bar">
                  <span>
                    {pendingBefore}
                    <b>{pendingCount}</b>
                    {pendingAfter}
                  </span>
                  <span className="grow" />
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={batchBusy}
                    onClick={() => actions.batchAction(true)}
                  >
                    {batchBusy ? t("执行中…") : t("全部确认执行")}
                  </button>
                  <button
                    type="button"
                    className="text action"
                    disabled={batchBusy}
                    onClick={() => actions.batchAction(false)}
                  >
                    {t("全部取消")}
                  </button>
                </div>
              )}

              {running &&
                (snapshot.streamText ? (
                  <div className="ai-msg-bot">
                    <div className="ai-output">
                      <MarkdownView text={snapshot.streamText} streaming />
                    </div>
                  </div>
                ) : (
                  <div className="ai-status-bar">
                    <i className="ai-spinner" />
                    <span>{snapshot.statusText || t("正在思考…")}</span>
                  </div>
                ))}

              {!running && snapshot.thread?.error && (
                <div className="ai-msg-bot">
                  <div className="ai-err-row">
                    <span className="bad">{snapshot.thread.error}</span>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="coai-dock">
          <div className="ai-box">
            <textarea
              ref={inputRef}
              id="coai-input"
              className="ai-textarea"
              rows={1}
              placeholder={
                shareVision
                  ? t("问眼前「{view}」里的任何内容…", { view: viewport.viewName })
                  : t("输入问题或配置调整指令…")
              }
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  onClose();
                  return;
                }
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  if (!running) handleSubmit();
                }
              }}
            />
            <div className="ai-box-bar">
              <button
                type="button"
                className="text action"
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => actions.openModelPicker(e.currentTarget)}
              >
                {snapshot.model || t("选择模型")}
                <ChevronIcon />
              </button>
              <span className="grow" />
              {running ? (
                <button type="button" className="btn-stop" onClick={actions.stop}>
                  {t("停止")}
                </button>
              ) : (
                <button type="button" className="btn-primary" disabled={!draft.trim()} onClick={handleSubmit}>
                  {t("发送")}
                </button>
              )}
            </div>
          </div>
        </div>
      </aside>
    </>
  );
}
