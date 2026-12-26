// The report card: what stands out in all of the records as one picture, to copy or save and share.
import { useEffect, useRef, useState } from "react";
import { t } from "../../shared/i18n";
import type { ReportCard } from "../../shared/reportCard";
import { shareChart } from "../chartImage";
import { CARD_H, CARD_W, cardPng, drawCard } from "../reportCardImage";
import { cardText } from "../reportCardText";
import { call, failureMessage } from "../transport";
import { CopyIcon, DownloadIcon } from "./Icons";
import { keepTabInside } from "./Popovers";
import { imeKey } from "./Primitives";

export function ReportCardModal({ onClose }: { onClose: () => void }) {
  const [card, setCard] = useState<ReportCard | null>(null);
  const [money, setMoney] = useState(true);
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null);
  const backdrop = useRef<HTMLDivElement | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const ac = new AbortController();
    call<ReportCard>("report-card", {}, { signal: ac.signal }).then(setCard, (e) => {
      const text = failureMessage(e);
      if (text) setNote({ text, bad: true });
    });
    return () => ac.abort();
  }, []);

  const drawn = card?.calls ? card : null;
  useEffect(() => {
    if (drawn && canvas.current) void drawCard(canvas.current, drawn, money);
  }, [drawn, money]);

  // A modal dialog, as the settings are: it holds the focus while open and gives it back.
  useEffect(() => {
    const back = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    box.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !imeKey(e)) closeRef.current();
      else if (backdrop.current) keepTabInside(backdrop.current, e);
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      if (back?.isConnected) back.focus({ preventScroll: true });
    };
  }, []);

  const share = async (save: boolean) => {
    if (!canvas.current || !drawn) return;
    try {
      const png = await cardPng(canvas.current);
      if (!png) throw new Error(t("The chart could not be drawn as an image"));
      const path = await shareChart(png, save, "magpie-insights-card");
      let text = t("Copied as an image");
      if (save) text = path ? t("Saved to {path}", { path }) : t("Saved as an image");
      setNote({ text, bad: false });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setNote({
        text: save
          ? t("Failed to save the image: {message}", { message })
          : t("Failed to copy the image: {message}", { message }),
        bad: true,
      });
    }
  };

  const said = drawn && cardText(drawn, money);
  const waiting = card ? t("No requests yet") : note?.text || t("Adding up all your records…");
  return (
    <div
      ref={backdrop}
      className="cfg-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="report-card-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div ref={box} className="cfg-modal report-card" tabIndex={-1}>
        <div className="cfg-head">
          <div>
            <h2 className="cfg-title" id="report-card-title">
              {t("Your report card")}
            </h2>
            <p className="cfg-sub">{t("From all your records. It names no account, project, key or session.")}</p>
          </div>
          <button type="button" className="cfg-close" onClick={onClose} aria-label={t("Close")}>
            ×
          </button>
        </div>
        {said ? (
          <canvas
            ref={canvas}
            className="report-card-picture"
            width={CARD_W}
            height={CARD_H}
            role="img"
            aria-label={`${said.title}: ${said.persona}. ${said.why}. ${said.main.label}: ${said.main.value}`}
          />
        ) : (
          <div className="report-card-picture report-card-wait" aria-busy={!card && !note}>
            {waiting}
          </div>
        )}
        <p className={`cfg-help report-card-note${note?.bad ? " bad" : ""}`} role="status">
          {drawn && note?.text}
        </p>
        <div className="cfg-foot">
          <label className="cfg-label cfg-check">
            <input type="checkbox" checked={money} onChange={(e) => setMoney(e.target.checked)} disabled={!drawn} />
            {t("Show costs")}
          </label>
          <div className="cfg-foot-right">
            <button type="button" className="cfg-btn-sec" onClick={() => void share(true)} disabled={!drawn}>
              <DownloadIcon /> {t("Save")}
            </button>
            <button type="button" className="cfg-btn-pri" onClick={() => void share(false)} disabled={!drawn}>
              <CopyIcon /> {t("Copy image")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
