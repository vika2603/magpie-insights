// One request that has a model paint the ground of a report card's pictures. It is told what to paint and nothing of the
// records; the page writes the words and figures over it.
import { CARD_CHAT } from "../../shared/constants.ts";
import { type ArtTheme, type CardArt, WISH_CHARS } from "../../shared/reportCard.ts";
import { chatSession } from "../../shared/session.ts";
import type { Magpie } from "../magpie.ts";

const THEMES: Record<ArtTheme, string> = {
  neon: "a rain-washed neon city at night, far-off towers and soft reflections in violet, magenta and cyan",
  ink: "a Chinese ink wash landscape at dusk, layered misty mountains and a thin moon in deep blue and grey ink",
  space: "deep space, a slow nebula in indigo and violet, a dim ringed planet low in the frame and fine stars",
  sea: "the deep sea seen from below, pale shafts of light from above, drifting plankton and a distant whale",
  forest: "a quiet pine forest at night, layers of fog between the trees and a few fireflies",
  pixel: "a dark pixel art scene, a small lit workshop on a hill under a large starry sky, with a limited palette",
};

export function artPrompt(theme: ArtTheme, wish: string): string {
  const scene = wish.replace(/\s+/g, " ").trim().slice(0, WISH_CHARS) || THEMES[theme];
  return `Background artwork for a portrait poster. The scene: ${scene}.

White text and figures will be laid over all of it, so keep it dark and calm: smooth areas, low contrast, the details near the upper right corner and along the lower edge, and nothing bright behind the middle.
No text, letters, numbers, logos, brand marks, interface, frame or border. No real or recognisable person.`;
}

export function cardArt(magpie: Pick<Magpie, "draw">, theme: ArtTheme, wish: string): Promise<CardArt> {
  return magpie.draw(artPrompt(theme, wish), chatSession(CARD_CHAT));
}
