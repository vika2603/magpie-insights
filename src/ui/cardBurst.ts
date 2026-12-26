// The confetti over the report card when its title lands. It is no part of a picture.

const LIFE_MS = 2200;
const COUNT = 120;
/** Pixels per ms². */
const GRAVITY = 0.0011;

/** Throws confetti from the middle of `canvas`; what it returns stops it. */
export function burst(canvas: HTMLCanvasElement, accent: string): () => void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return () => {};
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  canvas.width = w;
  canvas.height = h;
  const colors = [accent, "#ffffff", "#c7d2fe", "#fbcfe8", "#bae6fd"];
  const bits = Array.from({ length: COUNT }, (_, i) => {
    const angle = -Math.PI / 2 + (Math.random() - 0.5) * 2.4;
    const speed = 0.35 + Math.random() * 0.85;
    return {
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      size: 5 + Math.random() * 7,
      spin: (Math.random() - 0.5) * 0.012,
      flip: 0.004 + Math.random() * 0.008,
      color: colors[i % colors.length],
    };
  });
  let frame = 0;
  let began = 0;
  const tick = (now: number) => {
    began ||= now;
    const ms = now - began;
    ctx.clearRect(0, 0, w, h);
    if (ms >= LIFE_MS) return;
    ctx.globalAlpha = 1 - (ms / LIFE_MS) ** 3;
    // Air slows them, so they spread fast and then drift down.
    const spread = 520 * (1 - Math.exp(-ms / 520));
    for (const b of bits) {
      ctx.save();
      ctx.translate(w / 2 + b.vx * spread, h * 0.36 + b.vy * spread + (GRAVITY * ms * ms) / 9);
      ctx.rotate(b.spin * ms);
      ctx.scale(Math.cos(b.flip * ms), 1);
      ctx.fillStyle = b.color;
      ctx.fillRect(-b.size / 2, -b.size / 4, b.size, b.size / 2);
      ctx.restore();
    }
    frame = requestAnimationFrame(tick);
  };
  frame = requestAnimationFrame(tick);
  return () => {
    cancelAnimationFrame(frame);
    ctx.clearRect(0, 0, w, h);
  };
}
