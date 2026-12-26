// The sound of the report card: a recorded piece under it, and short sounds made here with the browser's own
// synthesiser as the deck turns and is pointed at. "First Light Particles" is by Yoiyami, CC0 1.0:
// https://opengameart.org/content/first-light-particles-%E2%80%93-cc0-atmospheric-pianoambient-track
import { CARD_MUSIC } from "../shared/constants";
import { readFile } from "./transport";

const PIECE_VOLUME = 1.1;
const CUE_VOLUME = 0.75;
const FADE_IN = 1.5;
const FADE_OUT = 0.6;
/** Seconds between the notes of parts pointed at. */
const POINT_GAP = 0.07;

/** Semitones over C: a pentatonic scale, any notes of which go together. */
const SCALE = [0, 2, 4, 7, 9, 12, 14, 16, 19];
/** Semitones from C to the piece's key, D, which the sounds over it keep to. */
const KEY = 2;

const hertz = (semitones: number): number => 261.63 * 2 ** (semitones / 12);

interface Room {
  ctx: BaseAudioContext;
  out: AudioNode;
  /** Sound sent here echoes. */
  echo: AudioNode;
  noise: AudioBuffer;
}

function makeRoom(ctx: BaseAudioContext, out: AudioNode): Room {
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
  return { ctx, out, echo, noise };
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

function tone(room: Room, type: OscillatorType, pitch: number, at: number, length: number, to: AudioNode) {
  const osc = room.ctx.createOscillator();
  osc.type = type;
  osc.frequency.value = hertz(pitch + KEY);
  osc.connect(to);
  osc.start(at);
  osc.stop(at + length);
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

/** The volume that all of the sound goes through, and the room of the cues, whose limiter the piece stays out of: it
 * would flatten the piece. */
export function openRoom(ctx: BaseAudioContext): { room: Room; volume: GainNode } {
  const volume = ctx.createGain();
  volume.connect(ctx.destination);
  const cues = ctx.createGain();
  cues.gain.value = CUE_VOLUME;
  cues.connect(ctx.createDynamicsCompressor()).connect(volume);
  return { room: makeRoom(ctx, cues), volume };
}

/** Starts the piece over and over, faded in. */
export function startPiece(ctx: BaseAudioContext, sound: AudioBuffer, to: AudioNode): void {
  const source = ctx.createBufferSource();
  source.buffer = sound;
  source.loop = true;
  const level = ctx.createGain();
  level.gain.setValueAtTime(0.0001, ctx.currentTime);
  level.gain.exponentialRampToValueAtTime(PIECE_VOLUME, ctx.currentTime + FADE_IN);
  source.connect(level).connect(to);
  source.start();
}

/** The piece as read, for the next time the card opens: a browser caches nothing that a sandboxed frame loads. */
let piece: Promise<ArrayBuffer> | null = null;

function readPiece(): Promise<ArrayBuffer> {
  piece ??= readFile(CARD_MUSIC).catch((e) => {
    piece = null;
    throw e;
  });
  // Decoding takes the bytes away, so each time gets its own.
  return piece.then((bytes) => bytes.slice(0));
}

export interface Music {
  cue(cue: Cue, amount?: number): void;
  /** Starts a piece the browser held back until a click; called at each. */
  wake(): void;
  stop(): void;
}

/** Plays until stopped; null where the browser has no sound. */
export function playMusic(): Music | null {
  if (typeof AudioContext === "undefined") return null;
  const ctx = new AudioContext();
  const { room, volume } = openRoom(ctx);
  let pointed = 0;
  let stopped = false;
  readPiece()
    .then((bytes) => ctx.decodeAudioData(bytes))
    .then((sound) => {
      if (!stopped) startPiece(ctx, sound, volume);
    })
    // A card without its piece still has its other sounds.
    .catch(() => {});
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
    stop: () => {
      stopped = true;
      document.removeEventListener("visibilitychange", onHide);
      volume.gain.cancelScheduledValues(ctx.currentTime);
      volume.gain.setTargetAtTime(0, ctx.currentTime, FADE_OUT / 4);
      setTimeout(() => void ctx.close(), FADE_OUT * 1000);
    },
  };
}
