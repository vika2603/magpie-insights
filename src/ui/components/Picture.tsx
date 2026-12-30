// Pictures in a text: one that opens to the size of the window, and one the service has to be asked for.
import { useEffect, useRef, useState } from "react";
import { t } from "../../shared/i18n";
import { call } from "../transport";
import { CloseIcon } from "./Icons";

interface PictureProps {
  src: string;
  alt: string;
  /** Its own size, where that is known before it is drawn. */
  width?: number;
  height?: number;
  className?: string;
}

export function Picture({ src, alt, width, height, className = "" }: PictureProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className={`pic ${className}`.trim()} title={t("Enlarge")} onClick={() => setOpen(true)}>
        <img src={src} alt={alt} width={width} height={height} />
      </button>
      {open && <Viewer src={src} alt={alt} onClose={() => setOpen(false)} />}
    </>
  );
}

function Viewer({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement | null>(null);
  useEffect(() => ref.current?.showModal(), []);
  return (
    <dialog
      ref={ref}
      className="pic-view"
      aria-label={alt || t("Image")}
      onClose={onClose}
      onClick={() => ref.current?.close()}
      onKeyDown={(e) => {
        // Esc closes the picture, not what it is in.
        e.stopPropagation();
        if (e.key === "Escape") {
          e.preventDefault();
          ref.current?.close();
        }
      }}
    >
      <img src={src} alt={alt} />
      <button type="button" className="text icon-btn" aria-label={t("Close")} title={t("Close")}>
        <CloseIcon size={16} />
      </button>
    </dialog>
  );
}

/** The pictures read, "" for one that could not be. */
const read = new Map<string, string>();
const MAX_READ = 60;

interface RemotePictureProps {
  /** What the service is asked for. */
  format: "local-picture" | "session-picture";
  params: Record<string, string>;
  alt: string;
  /** What stands for it until it is read, and once it could not be. */
  fallback: (gone: boolean) => React.ReactNode;
}

/** A picture the service has, read once it is near the part of the page in view. */
export function RemotePicture({ format, params, alt, fallback }: RemotePictureProps) {
  const query = new URLSearchParams(params).toString();
  const key = `${format} ${query}`;
  const [src, setSrc] = useState(() => read.get(key));
  const ref = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (src !== undefined || !el) return;
    const near = new IntersectionObserver(
      async (seen) => {
        if (!seen.some((x) => x.isIntersecting)) return;
        near.disconnect();
        const url = await call<{ url: string }>(format, new URLSearchParams(query)).then(
          (x) => x.url,
          () => "",
        );
        if (read.size >= MAX_READ) read.delete([...read.keys()][0]);
        read.set(key, url);
        setSrc(url);
      },
      { rootMargin: "300px" },
    );
    near.observe(el);
    return () => near.disconnect();
  }, [src, format, query, key]);
  if (src) return <Picture src={src} alt={alt} />;
  return <span ref={ref}>{fallback(src === "")}</span>;
}
