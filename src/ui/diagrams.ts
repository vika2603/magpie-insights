// Draws the diagrams models write as Mermaid text. It is a bundle of its own (dist/diagrams.js), which the page loads
// once a reply has a diagram (components/Diagram.tsx), with the kinds models use.
import { classDiagram } from "@mermaid-js/diagram-class";
import { er } from "@mermaid-js/diagram-er";
import { flowchart } from "@mermaid-js/diagram-flowchart";
import { gantt } from "@mermaid-js/diagram-gantt";
import { gitGraph } from "@mermaid-js/diagram-gitgraph";
import { mindmap } from "@mermaid-js/diagram-mindmap";
import { pie } from "@mermaid-js/diagram-pie";
import { quadrant } from "@mermaid-js/diagram-quadrant";
import { sequence } from "@mermaid-js/diagram-sequence";
import { state } from "@mermaid-js/diagram-state";
import { timeline } from "@mermaid-js/diagram-timeline";
import { xychart } from "@mermaid-js/diagram-xychart";
import mermaid from "@mermaid-js/mermaid-base";
import type { DrawnDiagram, Inks } from "./diagramInks";

const ready = mermaid.registerPlugins([
  flowchart,
  sequence,
  classDiagram,
  state,
  er,
  gantt,
  pie,
  mindmap,
  timeline,
  gitGraph,
  xychart,
  quadrant,
]);

let drawn = 0;

/** The diagram as SVG in the page's colors; rejects where the text is no diagram of a kind known. */
async function draw(text: string, inks: Inks): Promise<DrawnDiagram> {
  await ready;
  mermaid.initialize({
    startOnLoad: false,
    // The text is a model's: it sets no links that run, and no markup.
    securityLevel: "strict",
    theme: "base",
    darkMode: inks.dark,
    // Chinese is wider than what the default is measured by, and would leave a line one character.
    flowchart: { wrappingWidth: 280 },
    themeVariables: {
      darkMode: inks.dark,
      background: inks.card,
      mainBkg: inks.fill,
      primaryColor: inks.fill,
      primaryTextColor: inks.fg,
      primaryBorderColor: inks.edge,
      secondaryColor: inks.soft,
      tertiaryColor: inks.card,
      lineColor: inks.muted,
      textColor: inks.fg,
      edgeLabelBackground: inks.card,
      clusterBkg: inks.card,
      clusterBorder: inks.edge,
      noteBkgColor: inks.soft,
      noteTextColor: inks.fg,
      noteBorderColor: inks.edge,
      fontSize: "13px",
      fontFamily: inks.font,
    },
  });
  const { svg, width, height } = await mermaid.render(`dg${++drawn}`, text);
  return { svg, width, height };
}

(globalThis as { insightsDiagrams?: { draw: typeof draw } }).insightsDiagrams = { draw };
