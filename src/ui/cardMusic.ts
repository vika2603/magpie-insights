// The music of the report card, made on the spot with the browser's own synthesiser. Its tune is the reader's day: 24
// hours are the 24 steps of four bars, a busy hour a high and loud note and an idle one a rest. It starts as chords
// alone and fills up as the deck goes on.
import type { ReportCard } from "../shared/reportCard";

/** Seconds of a step; six make a bar. */
const STEP = 0.36;
const BAR = 6;
const AHEAD = 0.5;
const TICK_MS = 120;
const VOLUME = 0.75;
const FADE_IN = 2.5;
const FADE_OUT = 0.6;
/** Seconds between the notes of parts pointed at. */
const POINT_GAP = 0.07;
/** An hour with less than this share of the busiest one's requests is a rest. */
const REST = 0.1;

/** Semitones over C: a pentatonic scale, any notes of which go together, and a chord for each bar. */
const SCALE = [0, 2, 4, 7, 9, 12, 14, 16, 19];
const CHORDS = [
  [-7, 0, 4, 9],
  [-8, -1, 2, 7],
  [-10, -3, 0, 5],
  [-12, -5, 4, 11],
];

export interface Note {
  /** Semitones over C. */
  pitch: number;
  /** 0–1. */
  loud: number;
}

/** The tune of a day: a note for each hour, null for a rest. */
export function tuneOf(hours: readonly number[]): (Note | null)[] {
  const most = Math.max(1, ...hours);
  return hours.map((n) => {
    const share = n / most;
    if (share < REST) return null;
    return { pitch: SCALE[Math.round(share * (SCALE.length - 1))], loud: 0.35 + 0.65 * share };
  });
}

const hertz = (semitones: number): number => 261.63 * 2 ** (semitones / 12);

interface Room {
  ctx: BaseAudioContext;
  out: AudioNode;
  /** Sound sent here echoes. */
  echo: AudioNode;
  noise: AudioBuffer;
  /** Semitones the whole piece is moved by, so that two readers' differ in key too. */
  shift: number;
}

function makeRoom(ctx: BaseAudioContext, out: AudioNode, shift: number): Room {
  const second = ctx.sampleRate;
  const noise = ctx.createBuffer(1, second, second);
  const dust = noise.getChannelData(0);
  for (let i = 0; i < dust.length; i++) dust[i] = Math.random() * 2 - 1;
  const tail = ctx.createBuffer(2, second * 3, second);
  for (let ch = 0; ch < 2; ch++) {
    const data = tail.getChannelData(ch);
    for (let i = 0; i < data.length; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / data.length) ** 3.2;
  }
  const echo = ctx.createConvolver();
  echo.buffer = tail;
  const wet = ctx.createGain();
  wet.gain.value = 0.5;
  echo.connect(wet).connect(out);
  return { ctx, out, echo, noise, shift };
}

/** A sound that rises to `peak` in `attack` seconds and is gone `length` seconds after `at`. */
function swell(room: Room, at: number, peak: number, attack: number, length: number, echo: number): GainNode {
  const gain = room.ctx.createGain();
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.exponentialRampToValueAtTime(peak, at + attack);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + length);
  gain.connect(room.out);
  const send = room.ctx.createGain();
  send.gain.value = echo;
  gain.connect(send).connect(room.echo);
  return gain;
}

function tone(room: Room, type: OscillatorType, pitch: number, at: number, length: number, to: AudioNode, cents = 0) {
  const osc = room.ctx.createOscillator();
  osc.type = type;
  osc.frequency.value = hertz(pitch + room.shift);
  osc.detune.value = cents;
  osc.connect(to);
  osc.start(at);
  osc.stop(at + length);
}

function chord(room: Room, pitches: readonly number[], at: number): void {
  const length = STEP * BAR * 1.5;
  const soft = room.ctx.createBiquadFilter();
  soft.type = "lowpass";
  soft.frequency.setValueAtTime(420, at);
  soft.frequency.linearRampToValueAtTime(900, at + length / 2);
  soft.frequency.linearRampToValueAtTime(380, at + length);
  soft.connect(swell(room, at, 0.05, 0.9, length, 0.7));
  for (const p of pitches) for (const cents of [-7, 6]) tone(room, "sawtooth", p, at, length, soft, cents);
  tone(room, "sine", pitches[0] - 12, at, length, swell(room, at, 0.16, 0.08, length, 0.1));
}

/** A note as of a music box. */
function pluck(room: Room, pitch: number, at: number, loud: number): void {
  const out = swell(room, at, 0.11 * loud, 0.006, 1.5, 0.8);
  tone(room, "triangle", pitch, at, 1.5, out);
  tone(room, "sine", pitch + 12, at, 1.5, swell(room, at, 0.035 * loud, 0.004, 0.5, 0.6));
}

function brush(room: Room, at: number, peak: number, hertzOf: number, length: number): void {
  const source = room.ctx.createBufferSource();
  source.buffer = room.noise;
  const band = room.ctx.createBiquadFilter();
  band.type = "bandpass";
  band.frequency.value = hertzOf;
  band.Q.value = 0.7;
  source.connect(band).connect(swell(room, at, peak, length * 0.1, length, 0.25));
  source.start(at, Math.random() * 0.4, length);
}

function thump(room: Room, at: number, peak: number): void {
  const osc = room.ctx.createOscillator();
  osc.frequency.setValueAtTime(110, at);
  osc.frequency.exponentialRampToValueAtTime(42, at + 0.16);
  osc.connect(swell(room, at, peak, 0.005, 0.36, 0.05));
  osc.start(at);
  osc.stop(at + 0.4);
}

/** Step `n` of the piece at `at`; `full` (0–1): how far the deck has gone, which brings in the tune and then the drums. */
export function playStep(room: Room, tune: readonly (Note | null)[], n: number, at: number, full: number): void {
  const step = n % tune.length;
  const beat = step % BAR;
  if (beat === 0) chord(room, CHORDS[Math.floor(step / BAR) % CHORDS.length], at);
  const note = tune[step];
  if (note && full > 0) pluck(room, note.pitch, at + Math.random() * 0.012, note.loud * (0.6 + 0.4 * full));
  if (full < 0.4) return;
  if (beat === 0) thump(room, at, 0.2);
  if (beat === 3) brush(room, at, 0.05, 1900, 0.16);
  else if (beat % 2 === 0 && beat) brush(room, at, 0.018, 6500, 0.07);
}

export type Cue = "turn" | "title" | "wall" | "copy" | "point";

/** `amount`: the achievements earned for "wall", 0–1 of the most for what is pointed at. */
export function playCue(room: Room, cue: Cue, at: number, amount = 0): void {
  if (cue === "turn") brush(room, at, 0.035, 1100, 0.3);
  else if (cue === "point") pluck(room, SCALE[Math.round(amount * (SCALE.length - 1))], at, 0.55);
  else if (cue === "copy") {
    brush(room, at, 0.12, 3200, 0.045);
    brush(room, at + 0.09, 0.09, 2300, 0.05);
  } else if (cue === "title") {
    thump(room, at, 0.42);
    [0, 4, 7, 12, 16, 19, 24].forEach((p, i) => {
      pluck(room, p, at + i * 0.055, 1);
    });
  } else
    for (let i = 0; i < amount; i++)
      pluck(room, SCALE[i % SCALE.length] + 12 * Math.floor(i / SCALE.length), at + 0.4 + i * 0.15, 0.9);
}

/** Builds the room and the volume that all of the piece goes through. */
export function openRoom(ctx: BaseAudioContext, card: ReportCard): { room: Room; volume: GainNode } {
  const volume = ctx.createGain();
  const limit = ctx.createDynamicsCompressor();
  volume.connect(limit).connect(ctx.destination);
  return { room: makeRoom(ctx, volume, (card.peakHour % 5) - 2), volume };
}

export interface Music {
  cue(cue: Cue, amount?: number): void;
  /** How far the deck has gone, 0–1. */
  fill(full: number): void;
  /** Starts a piece the browser held back until a click; called at each. */
  wake(): void;
  stop(): void;
}

/** Plays until stopped; null where the browser has no sound. */
export function playMusic(card: ReportCard): Music | null {
  if (typeof AudioContext === "undefined") return null;
  const ctx = new AudioContext();
  const { room, volume } = openRoom(ctx, card);
  const tune = tuneOf(card.hours);
  volume.gain.setValueAtTime(0.0001, ctx.currentTime);
  volume.gain.exponentialRampToValueAtTime(VOLUME, ctx.currentTime + FADE_IN);
  let full = 0;
  let pointed = 0;
  let n = 0;
  let next = ctx.currentTime + 0.1;
  const timer = setInterval(() => {
    for (; next < ctx.currentTime + AHEAD; next += STEP) playStep(room, tune, n++, next, full);
  }, TICK_MS);
  const onHide = () => void (document.hidden ? ctx.suspend() : ctx.resume());
  document.addEventListener("visibilitychange", onHide);
  void ctx.resume();
  return {
    wake: () => {
      if (ctx.state === "suspended" && !document.hidden) void ctx.resume();
    },
    cue: (cue, amount) => {
      const now = ctx.currentTime;
      // Held back by the browser, all of them would sound at once later; and a sweep over many bars is no cluster.
      if (ctx.state !== "running" || (cue === "point" && now - pointed < POINT_GAP)) return;
      if (cue === "point") pointed = now;
      playCue(room, cue, now + 0.01, amount);
    },
    fill: (x) => {
      full = x;
    },
    stop: () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onHide);
      volume.gain.cancelScheduledValues(ctx.currentTime);
      volume.gain.setTargetAtTime(0, ctx.currentTime, FADE_OUT / 4);
      setTimeout(() => void ctx.close(), FADE_OUT * 1000);
    },
  };
}
