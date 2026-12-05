// Limits of the images a user attaches to an AI message, shared by the page, which shrinks and checks them before
// sending, and the service, which checks them again when they arrive.

/** The image types the assistant takes: those the gateway's chat API passes to every model that reads images. */
export const AI_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;

export type AiImageType = (typeof AI_IMAGE_TYPES)[number];

/** Images one message may carry. */
export const AI_IMAGE_MAX_COUNT = 4;

/** Bytes of one image as sent, after the page shrinks it; below the 5 MB that some providers take per image. */
export const AI_IMAGE_MAX_BYTES = 3 * 1024 * 1024;

/**
 * A longer edge is scaled down to this before sending. Models scale larger images down themselves, and Anthropic
 * takes no side over 2000 px once a request holds more than 20 images.
 */
export const AI_IMAGE_MAX_EDGE = 2000;

/** Scaling to AI_IMAGE_MAX_EDGE stops short of taking the shorter edge below this, so a tall screenshot stays legible. */
export const AI_IMAGE_MIN_SHORT_EDGE = 768;

/** No side is ever longer than this, the most Anthropic takes, even when the shorter edge then drops below 768 px. */
export const AI_IMAGE_MAX_SIDE = 8000;

export const isAiImageType = (type: string): type is AiImageType =>
  (AI_IMAGE_TYPES as readonly string[]).includes(type);

/**
 * The factor an image of `w` × `h` pixels is drawn at before sending: 1 when its longer edge is within
 * AI_IMAGE_MAX_EDGE, else that edge's share of it, but not so small that the shorter edge drops below
 * AI_IMAGE_MIN_SHORT_EDGE, and never so large that the longer edge passes AI_IMAGE_MAX_SIDE.
 */
export function imageScale(w: number, h: number): number {
  const long = Math.max(w, h);
  const short = Math.min(w, h);
  if (!(long > 0) || long <= AI_IMAGE_MAX_EDGE) return 1;
  const legible = Math.max(AI_IMAGE_MAX_EDGE / long, AI_IMAGE_MIN_SHORT_EDGE / short);
  return Math.min(1, legible, AI_IMAGE_MAX_SIDE / long);
}

/** A byte count in KB or MB, one decimal below 10. */
export function fmtBytes(n: number): string {
  const mb = n / (1024 * 1024);
  if (mb >= 1) return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
  const kb = n / 1024;
  return `${kb < 10 ? Math.max(0.1, kb).toFixed(1) : Math.round(kb)} KB`;
}
