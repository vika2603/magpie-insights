// The report card: what stands out in the records of a time as a set of pictures to copy or save and share. The reader
// picks the time, the colours, whether costs show and the words, which are made here from the figures unless the
// reader has the AI write them.
import { useEffect, useRef, useState } from "react";
import { msg, t } from "../../shared/i18n";
import type { AiWords, CardAnswer, CardPeriod, WordStyle } from "../../shared/reportCard";
import { type AchievementId, achievementsOf } from "../achievements";
import { CARD_H, CARD_W, SKINS, type SkinId } from "../cardPen";
import { aiWordsFor, type PageId, pagesOf, type Words, wordsOf } from "../cardWords";
import { shareChart } from "../chartImage";
import { cardPng, drawLong, drawPage } from "../reportCardImage";
import { cardText } from "../reportCardText";
import { call, failureMessage } from "../transport";
import { SegGroup } from "./Controls";
import { ArrowLeftIcon, ArrowRightIcon, CopyIcon, DownloadIcon, RefreshIcon, SparkleIcon } from "./Icons";
import { keepTabInside } from "./Popovers";
import { imeKey } from "./Primitives";

/** Marked with msg(); pass through t() where shown. */
const PAGE_NAMES: Record<PageId, string> = {
  card: msg("Report card"),
  night: msg("Latest night"),
  models: msg("Models"),
  day: msg("Hardest day"),
  calendar: msg("Calendar"),
  words: msg("Written"),
  wall: msg("Achievements"),
};

type Writer = "here" | "ai";
type Sharing = "copy" | "save" | "each" | "long";

/** The picture's file name; the page's own in the set. */
const fileName = (page: PageId | "all"): string => `magpie-insights-${page}`;

export function ReportCardModal({ onClose }: { onClose: () => void }) {
  const [period, setPeriod] = useState<CardPeriod>("all");
  const [answers, setAnswers] = useState<Partial<Record<CardPeriod, CardAnswer>>>({});
  const [failed, setFailed] = useState("");
  const [page, setPage] = useState<PageId>("card");
  const [skin, setSkin] = useState<SkinId>("night");
  const [money, setMoney] = useState(true);
  const [picked, setPicked] = useState<AchievementId | "">("");
  const [turn, setTurn] = useState(0);
  const [writer, setWriter] = useState<Writer>("here");
  const [style, setStyle] = useState<WordStyle>("praise");
  const [written, setWritten] = useState<AiWords | null>(null);
  const [writing, setWriting] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null);
  const given = useRef<string[]>([]);
  const asked = useRef<AbortController | null>(null);
  const backdrop = useRef<HTMLDivElement | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  const canvas = useRef<HTMLCanvasElement | null>(null);

  const answer = answers[period];
  const known = Boolean(answer);
  useEffect(() => {
    if (known) return;
    setFailed("");
    const ac = new AbortController();
    call<CardAnswer>("report-card", { period }, { signal: ac.signal }).then(
      (a) => setAnswers((prev) => ({ ...prev, [period]: a })),
      (e) => {
        if (!ac.signal.aborted) setFailed(failureMessage(e));
      },
    );
    return () => ac.abort();
  }, [period, known]);

  const card = answer?.card.calls ? answer.card : null;
  const pages = card ? pagesOf(card) : [];
  const shown: PageId = pages.includes(page) ? page : "card";
  const ai = card && writer === "ai" ? aiWordsFor(card, money, written) : null;
  const words = card && wordsOf(card, { money, picked, turn, ai });
  // The words by their text, as wordsOf() makes a new object at each render.
  const said = JSON.stringify(words);
  useEffect(() => {
    if (!card || !canvas.current) return;
    void drawPage(canvas.current, shown, card, JSON.parse(said) as Words, { money, skin });
    setNote(null);
  }, [card, shown, said, money, skin]);

  const step = (by: -1 | 1) => {
    if (pages.length) setPage(pages[(pages.indexOf(shown) + by + pages.length) % pages.length]);
  };
  const keys = useRef({ onClose, step });
  keys.current = { onClose, step };

  // A modal dialog, as the settings are: it holds the focus while open and gives it back.
  useEffect(() => {
    const back = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    box.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !imeKey(e)) keys.current.onClose();
      else if (e.key === "ArrowLeft") keys.current.step(-1);
      else if (e.key === "ArrowRight") keys.current.step(1);
      else if (backdrop.current) keepTabInside(backdrop.current, e);
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      asked.current?.abort();
      if (back?.isConnected) back.focus({ preventScroll: true });
    };
  }, []);

  const write = async () => {
    const ac = new AbortController();
    asked.current = ac;
    setWriting(true);
    setNote(null);
    try {
      const body = { period, style, money: money ? "1" : "0", avoid: given.current };
      const w = await call<AiWords>("card-words", {}, { body, signal: ac.signal });
      given.current.push(w.name);
      setWritten(w);
    } catch (e) {
      if (!ac.signal.aborted) setNote({ text: failureMessage(e), bad: true });
    } finally {
      if (!ac.signal.aborted) setWriting(false);
    }
  };

  const share = async (how: Sharing) => {
    if (!canvas.current || !card || !words) return;
    const look = { money, skin };
    const png = async (from: HTMLCanvasElement) => {
      const blob = await cardPng(from);
      if (!blob) throw new Error(t("The chart could not be drawn as an image"));
      return blob;
    };
    setSharing(true);
    setNote(null);
    try {
      let text = t("Copied as an image");
      if (how === "each") {
        const one = document.createElement("canvas");
        for (const p of pages) {
          await drawPage(one, p, card, words, look);
          await shareChart(await png(one), true, fileName(p));
        }
        text = t("Saved {n} pictures", { n: pages.length });
      } else {
        const from = how === "long" ? await drawLong(pages, card, words, look) : canvas.current;
        const path = await shareChart(await png(from), how !== "copy", fileName(how === "long" ? "all" : shown));
        if (how !== "copy") text = path ? t("Saved to {path}", { path }) : t("Saved as an image");
      }
      setNote({ text, bad: false });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setNote({
        text:
          how === "copy"
            ? t("Failed to copy the image: {message}", { message })
            : t("Failed to save the image: {message}", { message }),
        bad: true,
      });
    } finally {
      setSharing(false);
    }
  };

  let writeText = ai ? t("Write again") : t("Have the AI write");
  if (writing) writeText = t("Writing…");
  const all = card ? achievementsOf(card, money) : [];
  const earned = all.filter((a) => a.earned);
  let label = "";
  if (card && words) {
    label = `${t(PAGE_NAMES[shown])}: `;
    if (shown === "card") {
      const { main } = cardText(card, money);
      label += `${words.name}. ${words.why}. ${main.label}: ${main.value}`;
    } else if (shown === "wall") label += earned.map((a) => a.name).join(", ");
    else label += words.lines[shown];
  }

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
            <p className="cfg-sub">{t("From your own records. It names no account, project, key or session.")}</p>
          </div>
          <button type="button" className="cfg-close" onClick={onClose} aria-label={t("Close")}>
            ×
          </button>
        </div>
        <div className="report-card-body">
          <div className="report-card-stage">
            {card ? (
              <canvas
                ref={canvas}
                className="report-card-picture"
                width={CARD_W}
                height={CARD_H}
                role="img"
                aria-label={label}
              />
            ) : (
              <div className="report-card-picture report-card-wait" aria-busy={!answer && !failed} role="status">
                {answer ? t("No requests in this time") : failed || t("Adding up your records…")}
              </div>
            )}
            <div className="report-card-pages">
              <button type="button" onClick={() => step(-1)} disabled={!card} aria-label={t("Previous picture")}>
                <ArrowLeftIcon />
              </button>
              <span aria-live="polite">
                {card && `${t(PAGE_NAMES[shown])} · ${pages.indexOf(shown) + 1} / ${pages.length}`}
              </span>
              <button type="button" onClick={() => step(1)} disabled={!card} aria-label={t("Next picture")}>
                <ArrowRightIcon />
              </button>
            </div>
          </div>
          <div className="report-card-side">
            <SegGroup<CardPeriod>
              label={t("Time")}
              items={[
                ["7d", t("7 days")],
                ["30d", t("30 days")],
                ["all", t("All")],
              ]}
              current={period}
              onSelect={setPeriod}
            />
            <div className="report-card-skins" role="group" aria-label={t("Colours")}>
              {(Object.keys(SKINS) as SkinId[]).map((id) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={id === skin}
                  aria-label={t(SKINS[id].name)}
                  title={t(SKINS[id].name)}
                  style={{ background: `linear-gradient(160deg, ${SKINS[id].from}, ${SKINS[id].to})` }}
                  onClick={() => setSkin(id)}
                />
              ))}
            </div>
            <label className="cfg-label cfg-check">
              <input type="checkbox" checked={money} onChange={(e) => setMoney(e.target.checked)} />
              {t("Show costs")}
            </label>
            <div className="report-card-words">
              <h3>{t("Title and lines")}</h3>
              <SegGroup<Writer>
                label={t("Title and lines")}
                items={[
                  ["here", t("Offline")],
                  ["ai", t("By AI")],
                ]}
                current={writer}
                onSelect={setWriter}
              />
              {writer === "here" ? (
                <>
                  <div className="report-card-chips" role="group" aria-label={t("Your title")}>
                    {earned.map((a) => (
                      <button
                        key={a.id}
                        type="button"
                        className="report-card-chip"
                        aria-pressed={a.name === words?.name}
                        title={a.why[0]}
                        onClick={() => setPicked(a.id)}
                      >
                        {a.badge} {a.name}
                      </button>
                    ))}
                  </div>
                  <button type="button" className="cfg-btn-sec" onClick={() => setTurn(turn + 1)} disabled={!card}>
                    <RefreshIcon /> {t("Other lines")}
                  </button>
                </>
              ) : (
                <>
                  <div className="report-card-chips" role="group" aria-label={t("Style")}>
                    {(
                      [
                        ["praise", t("Praise")],
                        ["roast", t("Roast")],
                        ["wuxia", t("Wuxia")],
                        ["review", t("Performance review")],
                      ] as const
                    ).map(([id, name]) => (
                      <button
                        key={id}
                        type="button"
                        className="report-card-chip"
                        aria-pressed={id === style}
                        onClick={() => setStyle(id)}
                      >
                        {name}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    className="cfg-btn-sec"
                    onClick={() => void write()}
                    disabled={!card || !answer?.model || writing}
                  >
                    <SparkleIcon /> {writeText}
                  </button>
                  <p className="cfg-help">
                    {answer && !answer.model
                      ? t("No models are available in magpie. Enable at least one provider or model in magpie first.")
                      : t(
                          "{model} gets the totals on these pictures and nothing else. One or two requests each time.",
                          {
                            model: answer?.model ?? "",
                          },
                        )}
                  </p>
                </>
              )}
            </div>
            <span className="grow" />
            <p className={`cfg-help report-card-note${note?.bad ? " bad" : ""}`} role="status">
              {note?.text}
            </p>
            <div className="report-card-share">
              <button
                type="button"
                className="cfg-btn-pri"
                onClick={() => void share("copy")}
                disabled={!card || sharing}
              >
                <CopyIcon /> {t("Copy image")}
              </button>
              <button
                type="button"
                className="cfg-btn-sec"
                onClick={() => void share("save")}
                disabled={!card || sharing}
              >
                <DownloadIcon /> {t("Save")}
              </button>
              <button type="button" className="text" onClick={() => void share("each")} disabled={!card || sharing}>
                {t("Save all {n}", { n: pages.length })}
              </button>
              <button type="button" className="text" onClick={() => void share("long")} disabled={!card || sharing}>
                {t("Save as one long picture")}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
