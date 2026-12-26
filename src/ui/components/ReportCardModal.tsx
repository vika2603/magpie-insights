// The report card: what stands out in the records of a time, of the reader's own or of one gateway key, as a deck of
// pictures that plays over the whole page and can be copied or saved. The words on them are made here from the figures
// unless the reader has the AI write them.
import type React from "react";
import { useEffect, useRef, useState } from "react";
import { msg, t } from "../../shared/i18n";
import {
  type AiWords,
  ART_THEMES,
  type ArtTheme,
  type CardAnswer,
  type CardArt,
  type CardPeriod,
  WISH_CHARS,
  type WordStyle,
} from "../../shared/reportCard";
import { type AchievementId, achievementsOf } from "../achievements";
import { type Music, playMusic } from "../cardMusic";
import { penReady } from "../cardPen";
import { hueSkin, pictureSkin, SKINS, type Skin } from "../cardSkins";
import { aiWordsFor, type PageId, pagesOf, wordsOf } from "../cardWords";
import { shareChart } from "../chartImage";
import { cardPng, coverLine, drawLong, drawPage } from "../reportCardImage";
import { cardText, type Owner } from "../reportCardText";
import { call, failureMessage } from "../transport";
import { CardDeck, motionReduced } from "./CardDeck";
import { ArrowLeftIcon, ArrowRightIcon } from "./Icons";
import { keepTabInside } from "./Popovers";
import { imeKey } from "./Primitives";

/** Marked with msg(); pass through t() where shown. */
const PAGE_NAMES: Record<PageId, string> = {
  cover: msg("Cover"),
  project: msg("Main project"),
  repeat: msg("On repeat"),
  night: msg("Latest night"),
  models: msg("Models"),
  partner: msg("Go-to agent"),
  day: msg("Hardest day"),
  calendar: msg("Calendar"),
  words: msg("Written"),
  card: msg("Report card"),
  wall: msg("Achievements"),
};

const STYLE_NAMES: Record<WordStyle, string> = {
  praise: msg("Praise"),
  roast: msg("Roast"),
  wuxia: msg("Wuxia"),
  review: msg("Performance review"),
};

const THEME_NAMES: Record<ArtTheme, string> = {
  neon: msg("Neon city"),
  ink: msg("Ink wash"),
  space: msg("Deep space"),
  sea: msg("Under the sea"),
  forest: msg("Forest"),
  pixel: msg("Pixel art"),
};

/** What the AI made and the pictures the reader brought, kept while the page is open: they took a request or a search. */
const kept: { pictures: Skin[]; words: Record<string, AiWords> } = { pictures: [], words: {} };
const MAX_PICTURES = 6;

const SILENT_KEY = "insights-card-silent";
/** Whether the reader turned the sound off before; magpie's frames may keep no storage, and then it is on. */
function wasSilent(): boolean {
  try {
    return window.localStorage.getItem(SILENT_KEY) === "1";
  } catch {
    return false;
  }
}
function keepSilent(silent: boolean): void {
  try {
    if (silent) window.localStorage.setItem(SILENT_KEY, "1");
    else window.localStorage.removeItem(SILENT_KEY);
  } catch {
    /* it holds until the page is loaded again */
  }
}

/** Loads a data URL, which the page's policy allows where it allows no other. */
function imageOf(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(t("This file is no picture the page can show")));
    img.src = url;
  });
}

const groundOf = (s: Skin): string =>
  s.thumb ? `center / cover url("${s.thumb}")` : `linear-gradient(150deg, ${s.from}, ${s.to})`;

/** How long a picture stays while the deck plays; the bar at the top fills in this time (report-card.css). */
const HOLD_MS = 5200;
const NOTE_MS = 5000;
/** The controls go this long after the reader last moved, so that only the picture is left to look at. */
const QUIET_MS = 2400;

type Writer = "here" | "ai";
type Sharing = "copy" | "save" | "each" | "long";
type Panel = "" | "scope" | "ground" | "words" | "save";

const fileName = (page: PageId | "all"): string => `magpie-insights-${page}`;

/** The picture behind the words, out of focus over the whole room. Two sheets take turns, so that one fades into the next. */
function Sky({ url }: { url: string }) {
  const [sheets, setSheets] = useState({ urls: ["", ""], top: 0 });
  if ((sheets.urls[sheets.top] || "") !== url) {
    const top = 1 - sheets.top;
    const urls = [...sheets.urls];
    urls[top] = url;
    setSheets({ urls, top });
  }
  return sheets.urls.map((u, i) => (
    <div
      key={i}
      className={`rcard-sky${i === sheets.top && u ? " on" : ""}`}
      style={u ? { background: `center / cover url("${u}")` } : undefined}
    />
  ));
}

/** Words to choose from, the chosen one underlined. */
function Choices<T extends string>({
  label,
  items,
  current,
  onSelect,
  column,
  even,
}: {
  label: string;
  items: readonly (readonly [T, string])[];
  current: string;
  onSelect: (id: T) => void;
  /** Under one another rather than in a row. */
  column?: boolean;
  /** In three columns, for words of about the same length. */
  even?: boolean;
}) {
  return (
    <div className={`rcard-choices${column ? " column" : ""}${even ? " even" : ""}`} role="group" aria-label={label}>
      {items.map(([id, name]) => (
        <button key={id} type="button" aria-pressed={id === current} onClick={() => onSelect(id)}>
          <span>{name}</span>
        </button>
      ))}
    </div>
  );
}

export function ReportCardModal({ onClose }: { onClose: () => void }) {
  const [period, setPeriod] = useState<CardPeriod>("all");
  const [keyId, setKeyId] = useState("");
  const [named, setNamed] = useState(false);
  const [answers, setAnswers] = useState<Record<string, CardAnswer>>({});
  const [failed, setFailed] = useState("");
  const [page, setPage] = useState<PageId>("cover");
  const [playing, setPlaying] = useState(() => !motionReduced());
  const [run, setRun] = useState(0);
  const [skin, setSkin] = useState<Skin>(SKINS[0]);
  const [hue, setHue] = useState(265);
  const [pictures, setPictures] = useState(kept.pictures);
  const [theme, setTheme] = useState<ArtTheme>("neon");
  const [wish, setWish] = useState("");
  const [painting, setPainting] = useState(false);
  const [money, setMoney] = useState(true);
  const [names, setNames] = useState(true);
  const [picked, setPicked] = useState<AchievementId | "">("");
  const [turn, setTurn] = useState(0);
  const [writer, setWriter] = useState<Writer>("here");
  const [style, setStyle] = useState<WordStyle>("praise");
  const [written, setWritten] = useState(kept.words);
  const [writing, setWriting] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [copied, setCopied] = useState(0);
  const [panel, setPanel] = useState<Panel>("");
  const [sound, setSound] = useState(() => !wasSilent());
  const music = useRef<Music | null>(null);
  const hiddenRef = useRef(false);
  const [quiet, setQuiet] = useState(true);
  const [held, setHeld] = useState(false);
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null);
  const given = useRef<string[]>([]);
  const asked = useRef<AbortController | null>(null);
  const painted = useRef<AbortController | null>(null);
  const file = useRef<HTMLInputElement | null>(null);
  const stage = useRef<HTMLDivElement | null>(null);
  const still = useRef<ReturnType<typeof setTimeout>>(undefined);

  const scope = `${period}|${keyId}`;
  const answer = answers[scope];
  const known = Boolean(answer);
  useEffect(() => {
    if (known) return;
    setFailed("");
    const ac = new AbortController();
    call<CardAnswer>("report-card", { period, key: keyId }, { signal: ac.signal }).then(
      (a) => setAnswers((prev) => ({ ...prev, [`${period}|${keyId}`]: a })),
      (e) => {
        if (!ac.signal.aborted) setFailed(failureMessage(e));
      },
    );
    return () => ac.abort();
  }, [period, keyId, known]);

  // The keys stay to pick from while another card is being added up.
  const keys = (answer ?? Object.values(answers)[0])?.keys ?? [];
  const keyName = keys.find((k) => k.id === keyId)?.name ?? "";
  let owner: Owner = null;
  if (keyId) owner = named ? keyName.slice(0, 24) : "";
  const look = { money, skin, owner, names };

  const card = answer?.card.calls ? answer.card : null;
  const pages = card ? pagesOf(card) : [];
  const shown: PageId = pages.includes(page) ? page : "cover";
  const last = shown === pages.at(-1);
  const ai = card && writer === "ai" ? aiWordsFor(card, money, written[scope]) : null;
  const words = card && wordsOf(card, { money, picked, turn, ai });

  // The piece is of the card's own hours, so another card starts another.
  useEffect(() => {
    if (!card || !sound) return;
    const playing = playMusic(card);
    music.current = playing;
    return () => {
      playing?.stop();
      music.current = null;
    };
  }, [card, sound]);
  /** Whether there are pictures that name projects or sessions. */
  const naming = pages.includes("project") || pages.includes("repeat");
  const gone = pages.length ? pages.indexOf(shown) / (pages.length - 1) : 0;
  useEffect(() => music.current?.fill(gone), [gone, card, sound]);

  const step = (by: number) => {
    if (pages.length) setPage(pages[(pages.indexOf(shown) + by + pages.length) % pages.length]);
  };
  /** The reader turned the deck, which then stays where they are. */
  const turnBy = (by: number) => {
    setPlaying(false);
    step(by);
  };
  const play = () => {
    if (playing) return setPlaying(false);
    if (last) {
      setPage("cover");
      setRun(run + 1);
    }
    setPanel("");
    setPlaying(true);
  };

  // What the reader points at stays, until the mouse has rested for a while.
  const running = playing && Boolean(card) && !writing && !painting && !(held && !quiet);
  const stepRef = useRef(step);
  stepRef.current = step;
  useEffect(() => {
    if (!running) return;
    const timer = setTimeout(() => (last ? setPlaying(false) : stepRef.current(1)), HOLD_MS);
    return () => clearTimeout(timer);
  }, [running, shown, last]);

  useEffect(() => {
    if (!note || note.bad) return;
    const timer = setTimeout(() => setNote(null), NOTE_MS);
    return () => clearTimeout(timer);
  }, [note]);

  /** The reader is there: the controls show, until they rest again. */
  const wake = () => {
    setQuiet(false);
    clearTimeout(still.current);
    still.current = setTimeout(() => setQuiet(true), QUIET_MS);
  };
  const live = useRef({ onClose, turnBy, wake, panel });
  live.current = { onClose, turnBy, wake, panel };
  // A modal dialog, as the settings are: it holds the focus while open and gives it back.
  useEffect(() => {
    const back = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    stage.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      const now = live.current;
      now.wake();
      // A field takes the arrow keys itself.
      const typing = e.target instanceof HTMLInputElement && e.target.type !== "checkbox";
      if (e.key === "Escape" && !imeKey(e)) {
        if (now.panel) setPanel("");
        else now.onClose();
      } else if (e.key === "ArrowLeft" && !typing) now.turnBy(-1);
      else if (e.key === "ArrowRight" && !typing) now.turnBy(1);
      else if (stage.current) keepTabInside(stage.current, e);
    };
    const onHide = () => {
      if (document.hidden) setPlaying(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("visibilitychange", onHide);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("visibilitychange", onHide);
      clearTimeout(still.current);
      asked.current?.abort();
      painted.current?.abort();
      if (back?.isConnected) back.focus({ preventScroll: true });
    };
  }, []);

  // A touch while the controls are gone brings them back and does nothing else; a mouse has moved before it clicks.
  const woke = useRef(false);
  const onAnyPress = (e: React.PointerEvent) => {
    woke.current = hiddenRef.current && e.pointerType !== "mouse";
  };

  /** What a click anywhere does first: the deck stops playing, and a panel closes by a click outside it. */
  const onAnyClick = (e: React.MouseEvent) => {
    music.current?.wake();
    if (woke.current) {
      woke.current = false;
      e.stopPropagation();
      e.preventDefault();
      setPlaying(false);
      return;
    }
    const at = e.target as Element;
    if (!at.closest(".rcard-play, .rcard-sound")) setPlaying(false);
    if (!at.closest(".rcard-panel, [aria-expanded]")) setPanel("");
  };

  /** Shows the picture the new words are on. */
  const showWords = () => {
    if (shown === "cover" || shown === "wall") setPage("card");
  };

  const write = async () => {
    const ac = new AbortController();
    asked.current = ac;
    setWriting(true);
    setNote(null);
    try {
      const body = { period, key: keyId, style, money: money ? "1" : "0", avoid: given.current };
      const w = await call<AiWords>("card-words", {}, { body, signal: ac.signal });
      given.current.push(w.name);
      kept.words = { ...kept.words, [scope]: w };
      setWritten(kept.words);
      setPanel("");
      setPage("card");
    } catch (e) {
      if (!ac.signal.aborted) setNote({ text: failureMessage(e), bad: true });
    } finally {
      if (!ac.signal.aborted) setWriting(false);
    }
  };

  /** Puts a picture behind the words and keeps it to choose again. */
  const addPicture = async (url: string, name: string) => {
    const img = await imageOf(url);
    const made = pictureSkin(`picture-${Date.now()}`, name, img, img.naturalWidth, img.naturalHeight);
    if (!made) throw new Error(t("This file is no picture the page can show"));
    kept.pictures = [made, ...kept.pictures].slice(0, MAX_PICTURES);
    setPictures(kept.pictures);
    setSkin(made);
  };
  const paint = async () => {
    const ac = new AbortController();
    painted.current = ac;
    setPainting(true);
    setNote(null);
    setPanel("");
    try {
      const art = await call<CardArt>("card-art", {}, { body: { theme, wish }, signal: ac.signal });
      if (ac.signal.aborted) return;
      await addPicture(art.image, msg("Painted by AI"));
      setNote({ text: art.model ? t("Painted by {model}", { model: art.model }) : t("Painted by AI"), bad: false });
    } catch (e) {
      if (!ac.signal.aborted) setNote({ text: failureMessage(e), bad: true });
    } finally {
      if (!ac.signal.aborted) setPainting(false);
    }
  };
  const bring = (chosen: File | undefined) => {
    if (!chosen) return;
    const reader = new FileReader();
    reader.onload = () => {
      addPicture(String(reader.result), msg("Your picture")).catch((e: Error) =>
        setNote({ text: e.message, bad: true }),
      );
    };
    reader.readAsDataURL(chosen);
  };

  const share = async (how: Sharing) => {
    if (!card || !words) return;
    const png = async (from: HTMLCanvasElement) => {
      const blob = await cardPng(from);
      if (!blob) throw new Error(t("The chart could not be drawn as an image"));
      return blob;
    };
    setSharing(true);
    setPanel("");
    setNote(null);
    try {
      await penReady();
      const one = document.createElement("canvas");
      let text = t("Copied as an image");
      if (how === "each") {
        for (const p of pages) {
          drawPage(one, p, card, words, look);
          await shareChart(await png(one), true, fileName(p));
        }
        text = t("Saved {n} pictures", { n: pages.length });
      } else {
        const long = how === "long" && drawLong(pages, card, words, look);
        if (!long) drawPage(one, shown, card, words, look);
        const path = await shareChart(await png(long || one), how !== "copy", fileName(long ? "all" : shown));
        if (how !== "copy") text = path ? t("Saved to {path}", { path }) : t("Saved as an image");
      }
      setCopied((n) => n + 1);
      music.current?.cue("copy");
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

  const earned = card ? achievementsOf(card, money).filter((a) => a.earned) : [];
  const labelOf = (p: PageId): string => {
    if (!card || !words) return "";
    let told = "";
    if (p === "cover") told = coverLine(card);
    else if (p === "wall") told = earned.map((a) => a.name).join(", ");
    else if (p === "card") {
      const { main } = cardText(card, money);
      told = `${words.name}. ${words.why}. ${main.label}: ${main.value}`;
    } else told = words.lines[p];
    return `${t(PAGE_NAMES[p])}: ${told}`;
  };

  const toggle = (which: Panel) => () => setPanel(panel === which ? "" : which);
  let writeText = ai ? t("Write again") : t("Have the AI write");
  if (writing) writeText = t("Writing…");
  let playText = last ? t("Play again") : t("Play");
  if (playing) playText = t("Pause");

  const times: [CardPeriod, string][] = [
    ["7d", t("7 days")],
    ["30d", t("30 days")],
    ["all", t("All the time")],
  ];
  const timeName = times.find(([id]) => id === period)?.[1];
  // Without a mouse to move, a tap brings the controls back, which stops the deck: they stay while it rests.
  const hidden = quiet && !panel && Boolean(card) && (playing || matchMedia("(hover: hover)").matches);
  hiddenRef.current = hidden;

  return (
    <div
      ref={stage}
      className={`rcard${hidden ? " quiet" : ""}`}
      role="dialog"
      aria-modal="true"
      aria-label={t("Your report card")}
      tabIndex={-1}
      style={{ "--rcard-a": skin.from, "--rcard-b": skin.to } as React.CSSProperties}
      onPointerDownCapture={onAnyPress}
      onClickCapture={onAnyClick}
      onPointerMove={wake}
      onPointerDown={wake}
    >
      <Sky url={skin.thumb ?? ""} />

      <header className="rcard-top">
        <div className="rcard-marks">
          {pages.map((p, i) => (
            <button
              key={p}
              type="button"
              className={`rcard-mark${i < pages.indexOf(shown) ? " past" : ""}`}
              aria-label={t(PAGE_NAMES[p])}
              aria-current={p === shown ? "step" : undefined}
              title={t(PAGE_NAMES[p])}
              onClick={() => setPage(p)}
            >
              <i className={p === shown && running ? "running" : undefined} />
            </button>
          ))}
        </div>
        <div className="rcard-head">
          <button type="button" className="rcard-play" onClick={play} disabled={!card}>
            {playText}
          </button>
          <div className="rcard-hold">
            <button type="button" aria-expanded={panel === "scope"} onClick={toggle("scope")}>
              {keyId ? `${timeName} · ${keyName}` : timeName}
            </button>
            {panel === "scope" && (
              <div className="rcard-panel rcard-panel-down">
                <Choices label={t("Time")} items={times} current={period} onSelect={setPeriod} />
                {keys.length > 0 && (
                  <>
                    <h3>{t("Whose requests")}</h3>
                    <Choices
                      column
                      label={t("Whose requests")}
                      items={[["", t("All keys")], ...keys.map((k) => [k.id, k.name] as const)]}
                      current={keyId}
                      onSelect={(id) => {
                        setKeyId(id);
                        setPage("cover");
                      }}
                    />
                    {keyId && (
                      <label className="rcard-check">
                        <input type="checkbox" checked={named} onChange={(e) => setNamed(e.target.checked)} />
                        {t("Show its name on the pictures")}
                      </label>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
          <div className="rcard-end">
            <button
              type="button"
              className="rcard-sound"
              aria-pressed={sound}
              onClick={() => {
                keepSilent(sound);
                setSound(!sound);
              }}
            >
              {t("Sound")}
            </button>
            <button type="button" onClick={onClose}>
              {t("Close")}
            </button>
          </div>
        </div>
      </header>

      {card && words ? (
        <div className="rcard-middle">
          <button type="button" className="rcard-turn" onClick={() => turnBy(-1)} aria-label={t("Previous picture")}>
            <ArrowLeftIcon />
          </button>
          <CardDeck
            pages={pages}
            shown={shown}
            card={card}
            words={words}
            look={look}
            scope={scope}
            run={run}
            busy={writing || painting}
            copied={copied}
            labelOf={labelOf}
            onMoment={(p, moment) => {
              if (moment === "land") music.current?.cue("title");
              else if (p === "wall") music.current?.cue("wall", earned.length);
              else if (p !== "cover") music.current?.cue("turn");
            }}
            onPoint={(spot) => {
              setHeld(Boolean(spot));
              if (spot?.level !== undefined) music.current?.cue("point", spot.level);
            }}
            onAct={(act) => {
              if (act.to === "line") return setTurn(turn + 1);
              if (act.to === "title") setPicked(act.id);
              setPage(act.to === "title" ? "card" : "wall");
            }}
            onStep={turnBy}
          />
          <button type="button" className="rcard-turn" onClick={() => turnBy(1)} aria-label={t("Next picture")}>
            <ArrowRightIcon />
          </button>
        </div>
      ) : (
        <p className="rcard-wait" aria-busy={!answer && !failed} role="status">
          {answer ? t("Nothing in this time. Try a longer one.") : failed || t("Going through your records…")}
        </p>
      )}

      <footer className="rcard-foot">
        <p className={`rcard-note${note?.bad ? " bad" : ""}`} role="status">
          {note?.text ?? (painting && t("Painting. You can look around meanwhile."))}
        </p>
        <div className="rcard-bar">
          <div className="rcard-hold">
            <button type="button" aria-expanded={panel === "ground"} onClick={toggle("ground")}>
              {t("Background")}
            </button>
            {panel === "ground" && (
              <div className="rcard-panel">
                <div role="group" aria-label={t("Background")}>
                  {[pictures, SKINS].map(
                    (row) =>
                      row.length > 0 && (
                        <div key={row[0].id} className="rcard-skins">
                          {row.map((s) => (
                            <button
                              key={s.id}
                              type="button"
                              aria-pressed={s.id === skin.id}
                              aria-label={t(s.name)}
                              title={t(s.name)}
                              style={{ background: groundOf(s) }}
                              onClick={() => setSkin(s)}
                            />
                          ))}
                        </div>
                      ),
                  )}
                </div>
                <input
                  type="range"
                  className="rcard-hue"
                  min={0}
                  max={359}
                  value={hue}
                  aria-label={t("Your colour")}
                  title={t("Your colour")}
                  onChange={(e) => {
                    setHue(Number(e.target.value));
                    setSkin(hueSkin(Number(e.target.value)));
                  }}
                />
                <button type="button" className="rcard-do" onClick={() => file.current?.click()}>
                  {t("Use a picture of yours")}
                </button>
                <input
                  ref={file}
                  type="file"
                  accept="image/*"
                  hidden
                  onChange={(e) => {
                    bring(e.target.files?.[0]);
                    e.target.value = "";
                  }}
                />
                {answer?.draws && (
                  <>
                    <h3>{t("Have the AI paint one")}</h3>
                    <Choices
                      even
                      label={t("Scene")}
                      items={ART_THEMES.map((id) => [id, t(THEME_NAMES[id])] as const)}
                      current={wish.trim() ? "" : theme}
                      onSelect={(id) => {
                        setTheme(id);
                        setWish("");
                      }}
                    />
                    <input
                      type="text"
                      className="rcard-wish"
                      maxLength={WISH_CHARS}
                      value={wish}
                      placeholder={t("Or say what to paint")}
                      aria-label={t("Or say what to paint")}
                      onChange={(e) => setWish(e.target.value)}
                    />
                    <button type="button" className="rcard-do" onClick={() => void paint()} disabled={painting}>
                      {painting ? t("Painting…") : t("Paint")}
                    </button>
                    <p>{t("Only the scene is sent, none of your figures. It may take a minute or so.")}</p>
                  </>
                )}
              </div>
            )}
          </div>
          <div className="rcard-hold">
            <button type="button" aria-expanded={panel === "words"} onClick={toggle("words")} disabled={!card}>
              {t("Words")}
            </button>
            {panel === "words" && (
              <div className="rcard-panel">
                <Choices
                  label={t("Words")}
                  items={[
                    ["here", t("Offline")],
                    ["ai", t("By AI")],
                  ]}
                  current={writer}
                  onSelect={setWriter}
                />
                {writer === "here" ? (
                  <>
                    {earned.length > 0 && (
                      <>
                        <h3>{t("Your title")}</h3>
                        <Choices
                          label={t("Your title")}
                          items={earned.map((a) => [a.id, a.name] as const)}
                          current={earned.find((a) => a.name === words?.name)?.id ?? ""}
                          onSelect={(id) => {
                            setPicked(id);
                            setPage("card");
                          }}
                        />
                      </>
                    )}
                    <button
                      type="button"
                      className="rcard-do"
                      onClick={() => {
                        setTurn(turn + 1);
                        showWords();
                      }}
                    >
                      {t("Other lines")}
                    </button>
                  </>
                ) : (
                  <>
                    <h3>{t("Style")}</h3>
                    <Choices
                      label={t("Style")}
                      items={(Object.keys(STYLE_NAMES) as WordStyle[]).map((id) => [id, t(STYLE_NAMES[id])] as const)}
                      current={style}
                      onSelect={setStyle}
                    />
                    <button
                      type="button"
                      className="rcard-do"
                      onClick={() => void write()}
                      disabled={!answer?.model || writing}
                    >
                      {writeText}
                    </button>
                    <p>
                      {answer && !answer.model
                        ? t("No models are available in magpie. Enable at least one provider or model in magpie first.")
                        : t("{model} gets these totals and nothing else. Each go takes a request or two.", {
                            model: answer?.model ?? "",
                          })}
                    </p>
                  </>
                )}
              </div>
            )}
          </div>
          <button type="button" aria-pressed={money} onClick={() => setMoney(!money)}>
            {t("Costs")}
          </button>
          {naming && (
            <button
              type="button"
              aria-pressed={names}
              title={t("Names of projects and sessions")}
              onClick={() => setNames(!names)}
            >
              {t("Names")}
            </button>
          )}
          <button type="button" onClick={() => void share("copy")} disabled={!card || sharing}>
            {t("Copy image")}
          </button>
          <div className="rcard-hold">
            <button type="button" aria-expanded={panel === "save"} onClick={toggle("save")} disabled={!card || sharing}>
              {t("Save")}
            </button>
            {panel === "save" && (
              <div className="rcard-panel">
                <Choices
                  column
                  label={t("Save")}
                  items={[
                    ["save", t("Save this picture")],
                    ["each", t("Save all {n}", { n: pages.length })],
                    ["long", t("Save as one long picture")],
                  ]}
                  current=""
                  onSelect={(how: Sharing) => void share(how)}
                />
                <p>
                  {naming && names
                    ? t("The pictures of projects and sessions carry their names. Names leaves them out.")
                    : t("The pictures name no account, project or session.")}
                </p>
                {named && keyId && <p>{t("They carry the name of this key.")}</p>}
              </div>
            )}
          </div>
        </div>
      </footer>
    </div>
  );
}
