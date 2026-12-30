// A diagram a model wrote as Mermaid text, drawn once it has been written whole, with its text a click away. It is shown
// as a picture, so that nothing in it is part of the page.
import { type ReactNode, useEffect, useState } from "react";
import { DIAGRAMS } from "../../shared/constants";
import { t } from "../../shared/i18n";
import { type DrawnDiagram, type Inks, pageInks } from "../diagramInks";
import { readFile } from "../transport";
import { UI_BUILD } from "../uiBuild";
import { Picture } from "./Picture";

interface Drawer {
  draw(text: string, inks: Inks): Promise<DrawnDiagram>;
}

let drawer: Promise<Drawer> | null = null;

/** The bundle that draws, loaded once; its code runs in place, as the page's policy lets no other address in. */
function loadDrawer(): Promise<Drawer> {
  drawer ??= readFile(`${DIAGRAMS}?v=${UI_BUILD}`)
    .then((bytes) => {
      const script = document.createElement("script");
      script.textContent = new TextDecoder().decode(bytes);
      document.head.append(script);
      script.remove();
      const made = (globalThis as { insightsDiagrams?: Drawer }).insightsDiagrams;
      if (!made) throw new Error("no drawer");
      return made;
    })
    .catch((e) => {
      drawer = null;
      throw e;
    });
  return drawer;
}

/** Counts the changes of the page's colors. */
function useColors(): number {
  const [n, setN] = useState(0);
  useEffect(() => {
    const changed = () => setN((x) => x + 1);
    const themed = new MutationObserver(changed);
    themed.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class"] });
    const scheme = window.matchMedia("(prefers-color-scheme: dark)");
    scheme.addEventListener("change", changed);
    return () => {
      themed.disconnect();
      scheme.removeEventListener("change", changed);
    };
  }, []);
  return n;
}

/** The diagram of `text`; `children`, its text, until it is drawn and where it cannot be. */
export function Diagram({ text, streaming, children }: { text: string; streaming: boolean; children: ReactNode }) {
  const [drawn, setDrawn] = useState<DrawnDiagram | null>(null);
  const [asText, setAsText] = useState(false);
  const colors = useColors();
  useEffect(() => {
    if (streaming) return;
    let gone = false;
    loadDrawer()
      .then((d) => d.draw(text, pageInks()))
      .then(
        (x) => !gone && setDrawn(x),
        () => !gone && setDrawn(null),
      );
    return () => {
      gone = true;
    };
  }, [text, streaming, colors]);
  if (!drawn) return children;
  const { svg, width, height } = drawn;
  // As a picture it has no page to take a width of.
  const sized = svg.replace(/^<svg([^>]*?) width="100%"/, `<svg$1 width="${width}" height="${height}"`);
  return (
    <div className="md-diagram">
      <button type="button" className="text md-diagram-as" onClick={() => setAsText(!asText)}>
        {asText ? t("Show the diagram") : t("Show its text")}
      </button>
      {asText ? (
        children
      ) : (
        <Picture
          src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(sized)}`}
          alt={t("Diagram")}
          width={width}
          height={height}
        />
      )}
    </div>
  );
}
