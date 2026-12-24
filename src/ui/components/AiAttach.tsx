// Images in the AI composer and in sent messages. The composer takes them from its button, a paste or a drop, shows
// each as a thumbnail to remove before sending, and says plainly why one was not attached: one too many, too large,
// not an image, a page that cannot upload, or a model that does not read images, in which case it offers one that
// does. A sent message shows its images as thumbnails that open larger on a click.
import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AI_IMAGE_MAX_COUNT, fmtBytes } from "../../shared/aiImages";
import { t } from "../../shared/i18n";
import type { AiImageRef } from "../../shared/types";
import { useDraft } from "../aiDraft";
import { carriesFiles, IMAGE_ACCEPT, imageUrl, type PendingImage, prepareImage } from "../aiImages";
import { failureMessage, mode } from "../transport";
import type { AiBridgeActions, AiBridgeSnapshot } from "../types";
import { AlertIcon, ImageIcon } from "./Icons";

const noUpload = (): string =>
  t("Images can't be attached here: this page reaches the Insights service by page loads only");

interface Notice {
  /** Why files were not attached. */
  lines: string[];
  /** The model in use does not read images. */
  model?: boolean;
}

export type Attachments = ReturnType<typeof useAttachments>;

const tooMany = (left: number): string =>
  t("A message takes up to {n} images; {k} not attached", { n: AI_IMAGE_MAX_COUNT, k: left });

/** The images attached to the message being written, and what the composer needs to take more. */
export function useAttachments(snapshot: AiBridgeSnapshot) {
  const { draft } = snapshot;
  const { images } = useDraft(draft);
  const update = useCallback((next: PendingImage[]) => draft.set({ images: next }), [draft]);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [dragging, setDragging] = useState(false);
  const preparing = useRef(0);
  const env = useRef(snapshot);
  env.current = snapshot;
  const inputRef = useRef<HTMLInputElement | null>(null);
  const dragEnd = useRef(0);
  useEffect(() => () => window.clearTimeout(dragEnd.current), []);

  const add = useCallback(
    async (files: File[]) => {
      if (!files.length) return;
      if (!env.current.canAttach) {
        setNotice({ lines: [noUpload()] });
        return;
      }
      if (!env.current.readsImages) {
        setNotice({ lines: [], model: true });
        return;
      }
      const room = Math.max(0, AI_IMAGE_MAX_COUNT - draft.get().images.length - preparing.current);
      const taken = files.slice(0, room);
      const lines: string[] = [];
      if (taken.length < files.length) lines.push(tooMany(files.length - taken.length));
      preparing.current += taken.length;
      const results = await Promise.allSettled(taken.map(prepareImage));
      preparing.current -= taken.length;
      const ready: PendingImage[] = [];
      for (const r of results) {
        if (r.status === "fulfilled") ready.push(r.value);
        else lines.push(r.reason instanceof Error ? r.reason.message : String(r.reason));
      }
      if (ready.length) update([...draft.get().images, ...ready].slice(0, AI_IMAGE_MAX_COUNT));
      setNotice(lines.length ? { lines } : null);
    },
    [draft, update],
  );

  const remove = useCallback((id: string) => update(draft.get().images.filter((x) => x.id !== id)), [draft, update]);

  /** Empties the composer's images for sending, and gives them. */
  const take = useCallback((): PendingImage[] => {
    const out = draft.get().images;
    update([]);
    setNotice(null);
    return out;
  }, [draft, update]);

  /** Puts images that were not sent back before those attached since, as many as a message takes. */
  const restore = useCallback(
    (list: PendingImage[]) => {
      const all = [...list, ...draft.get().images];
      update(all.slice(0, AI_IMAGE_MAX_COUNT));
      if (all.length > AI_IMAGE_MAX_COUNT) setNotice({ lines: [tooMany(all.length - AI_IMAGE_MAX_COUNT)] });
    },
    [draft, update],
  );

  // A paste with text keeps it, so copied cells are not lost to the picture of them that comes along.
  const onPaste = (e: React.ClipboardEvent) => {
    const files = Array.from(e.clipboardData?.files || []);
    if (!files.length) return;
    if (!e.clipboardData.getData("text/plain")) e.preventDefault();
    void add(files);
  };

  // dragleave fires on every child crossed, so the drop hint ends when dragover stops coming instead.
  const dropProps = {
    onDragOver: (e: React.DragEvent) => {
      if (!carriesFiles(e.dataTransfer)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      setDragging(true);
      window.clearTimeout(dragEnd.current);
      dragEnd.current = window.setTimeout(() => setDragging(false), 160);
    },
    onDrop: (e: React.DragEvent) => {
      if (!carriesFiles(e.dataTransfer)) return;
      e.preventDefault();
      window.clearTimeout(dragEnd.current);
      setDragging(false);
      void add(Array.from(e.dataTransfer.files));
    },
  };

  return {
    images,
    notice,
    dragging,
    inputRef,
    add,
    remove,
    take,
    restore,
    onPaste,
    dropProps,
    showModel: () => setNotice({ lines: [], model: true }),
    dismiss: () => setNotice(null),
  };
}

/**
 * Keeps a file dropped beside the composers' drop zones from loading in place of the page, as a browser opens a dropped
 * file whose drag nothing canceled, which would lose the message being written. A zone cancels its own drags first.
 */
export function useFileDropGuard(): void {
  useEffect(() => {
    const guard = (e: DragEvent) => {
      if (e.defaultPrevented || !carriesFiles(e.dataTransfer)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
    };
    window.addEventListener("dragover", guard);
    window.addEventListener("drop", guard);
    return () => {
      window.removeEventListener("dragover", guard);
      window.removeEventListener("drop", guard);
    };
  }, []);
}

/**
 * Whether the composer may send: not with images the model in use cannot read, which would otherwise be left out of
 * the message.
 */
export const canSendImages = (att: Attachments, snapshot: AiBridgeSnapshot): boolean =>
  !att.images.length || (snapshot.readsImages && snapshot.canAttach);

/**
 * The attach button and its file field. Disabled, with the reason as its title, where the page cannot upload; with a
 * model that does not read images it says so, and offers one that does, instead of opening the file picker.
 */
export function AttachButton({ att, snapshot }: { att: Attachments; snapshot: AiBridgeSnapshot }) {
  const blocked = !snapshot.canAttach;
  let title = t("Attach images, or paste or drop them here");
  if (blocked) title = noUpload();
  else if (!snapshot.readsImages) title = t("{model} can't read images", { model: snapshot.model });
  return (
    <>
      <button
        type="button"
        className={`text action ai-attach-btn${!blocked && !snapshot.readsImages ? " off" : ""}`}
        data-ai-attach
        aria-label={t("Attach images")}
        title={title}
        disabled={blocked}
        aria-disabled={!blocked && !snapshot.readsImages ? true : undefined}
        onClick={() => (snapshot.readsImages ? att.inputRef.current?.click() : att.showModel())}
      >
        <ImageIcon />
      </button>
      <input
        ref={att.inputRef}
        type="file"
        accept={IMAGE_ACCEPT}
        multiple
        hidden
        tabIndex={-1}
        data-ai-file
        onChange={(e) => {
          const files = Array.from(e.currentTarget.files || []);
          e.currentTarget.value = "";
          void att.add(files);
        }}
      />
    </>
  );
}

/** Above the input: why something was not attached, and the attached images, each with a button to remove it. */
export function AttachTray({
  att,
  snapshot,
  actions,
}: {
  att: Attachments;
  snapshot: AiBridgeSnapshot;
  actions: AiBridgeActions;
}) {
  const modelNote = (att.images.length > 0 && !snapshot.readsImages) || Boolean(att.notice?.model);
  const lines = att.notice?.lines || [];
  const target = snapshot.imageModel;
  return (
    <>
      {att.dragging && <div className="ai-drop-hint">{t("Drop images to attach")}</div>}
      {(modelNote || lines.length > 0) && (
        <div className="ai-attach-note" role="status">
          <AlertIcon size={13} />
          <div className="ai-attach-note-text">
            {modelNote && (
              <span>
                {target
                  ? t("{model} can't read images", { model: snapshot.model })
                  : t("{model} can't read images, and no configured model can", { model: snapshot.model })}
              </span>
            )}
            {lines.map((line, i) => (
              <span key={i}>{line}</span>
            ))}
          </div>
          {modelNote && target && (
            <button
              type="button"
              className="text action ai-attach-switch"
              onClick={() => {
                actions.switchModel(target);
                att.dismiss();
              }}
            >
              {t("Switch to {model}", { model: target })}
            </button>
          )}
          {att.notice && (
            <button
              type="button"
              className="ai-attach-close"
              title={t("Close")}
              aria-label={t("Close")}
              onClick={att.dismiss}
            >
              ×
            </button>
          )}
        </div>
      )}
      {att.images.length > 0 && (
        <ul className="ai-attach-list" aria-label={t("Attached images")}>
          {att.images.map((img) => (
            <li key={img.id} className="ai-attach-item" title={`${img.name} · ${fmtBytes(img.bytes)}`}>
              <img src={img.url} alt={img.name} />
              <button
                type="button"
                className="ai-attach-x"
                aria-label={t("Remove {name}", { name: img.name })}
                onClick={() => att.remove(img.id)}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/** The images of a sent message, as thumbnails that open larger on a click; `withText` when its text follows. */
export function UserImages({
  threadId,
  images,
  withText,
}: {
  threadId: string;
  images: readonly AiImageRef[];
  withText: boolean;
}) {
  const [open, setOpen] = useState<{ url: string; name: string } | null>(null);
  const close = useCallback(() => setOpen(null), []);
  return (
    <div className={`ai-msg-images${withText ? " with-text" : ""}`}>
      {images.map((img) => (
        <Thumb key={img.id} threadId={threadId} image={img} onOpen={(url) => setOpen({ url, name: img.name })} />
      ))}
      {open && <ImageViewer url={open.url} name={open.name} onClose={close} />}
    </div>
  );
}

function Thumb({ threadId, image, onOpen }: { threadId: string; image: AiImageRef; onOpen: (url: string) => void }) {
  const [shown, setShown] = useState<{ url?: string; error?: string }>({});
  useEffect(() => {
    let live = true;
    void mode().then((m) => {
      if (!live) return;
      if (m !== "fetch") {
        setShown({ error: t("Images show only where this page reaches the service directly") });
        return;
      }
      imageUrl(threadId, image.id).then(
        (url) => live && setShown({ url }),
        (e) => live && setShown({ error: failureMessage(e) || t("This image is no longer kept") }),
      );
    });
    return () => {
      live = false;
    };
  }, [threadId, image.id]);
  const style = { aspectRatio: image.w > 0 && image.h > 0 ? image.w / image.h : 4 / 3 };
  const { url, error } = shown;
  if (url) {
    return (
      <button
        type="button"
        className="ai-msg-image"
        style={style}
        title={image.name}
        aria-label={t("Open {name}", { name: image.name })}
        onClick={() => onOpen(url)}
      >
        <img src={url} alt={image.name} />
      </button>
    );
  }
  return (
    <span
      className={`ai-msg-image ${error ? "gone" : "loading"}`}
      style={style}
      role="img"
      title={error ? `${image.name}: ${error}` : image.name}
      aria-label={error ? `${image.name}: ${error}` : image.name}
    >
      <ImageIcon size={16} />
    </span>
  );
}

/** An image at the size the screen allows, over the page; Escape, a click beside it or Close shuts it. */
function ImageViewer({ url, name, onClose }: { url: string; name: string; onClose: () => void }) {
  const closeRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeRef.current?.focus({ preventScroll: true });
    // Ahead of the page's shortcuts (useShortcuts), which would close the dock on Escape or switch views on a digit.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
      if (e.key !== "Tab") e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      opener?.focus({ preventScroll: true });
    };
  }, [onClose]);
  return createPortal(
    <div className="ai-viewer" role="dialog" aria-modal="true" aria-label={name} onClick={onClose}>
      <img src={url} alt={name} onClick={(e) => e.stopPropagation()} />
      <div className="ai-viewer-bar" onClick={(e) => e.stopPropagation()}>
        <span className="ai-viewer-name">{name}</span>
        <button ref={closeRef} type="button" className="ai-viewer-close" onClick={onClose}>
          {t("Close")}
        </button>
      </div>
    </div>,
    document.body,
  );
}
