// Icons drawn as magpie draws its own, coloured by the text around them.

/* Action icons follow magpie's header icons: 14px, 1.5 stroke, round caps. */

export function SparkleIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} aria-hidden="true">
      <path
        d="M8 1.8 9.6 6.4 14.2 8 9.6 9.6 8 14.2 6.4 9.6 1.8 8 6.4 6.4Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function RefreshIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path
        d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2v3h-3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function SettingsIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <g fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <path d="M5.5 3.67A5 5 0 0 1 6.54 3.22L6.85 1.5A6.6 6.6 0 0 1 9.15 1.5L9.46 3.22A5 5 0 0 1 10.5 3.67A5 5 0 0 1 11.41 4.34L13.06 3.76A6.6 6.6 0 0 1 14.2 5.74L12.87 6.88A5 5 0 0 1 13 8A5 5 0 0 1 12.87 9.12L14.2 10.26A6.6 6.6 0 0 1 13.06 12.24L11.41 11.66A5 5 0 0 1 10.5 12.33A5 5 0 0 1 9.46 12.78L9.15 14.5A6.6 6.6 0 0 1 6.85 14.5L6.54 12.78A5 5 0 0 1 5.5 12.33A5 5 0 0 1 4.59 11.66L2.94 12.24A6.6 6.6 0 0 1 1.8 10.26L3.13 9.12A5 5 0 0 1 3 8A5 5 0 0 1 3.13 6.88L1.8 5.74A6.6 6.6 0 0 1 2.94 3.76L4.59 4.34A5 5 0 0 1 5.5 3.67Z" />
        <circle cx="8" cy="8" r="2" />
      </g>
    </svg>
  );
}

/** Arrows for links, jumps and sort order, drawn as the other action icons: 16 grid, 1.5 stroke, round caps. */
const ARROWS = {
  right: "M3.5 8h9M9 4.5 12.5 8 9 11.5",
  down: "M8 3.5v9M4.5 9 8 12.5 11.5 9",
  up: "M8 12.5v-9M4.5 7 8 3.5 11.5 7",
  upRight: "M5 11 11 5M6 5h5v5",
  left: "M12.5 8h-9M7 4.5 3.5 8 7 11.5",
};

export function ArrowIcon({ dir, size = 12 }: { dir: keyof typeof ARROWS; size?: number }) {
  return (
    <svg className="arrow-icon" viewBox="0 0 16 16" width={size} height={size} aria-hidden="true">
      <path
        d={ARROWS[dir]}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function MoreIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <g fill="currentColor">
        <circle cx="3.5" cy="8" r="1.3" />
        <circle cx="8" cy="8" r="1.3" />
        <circle cx="12.5" cy="8" r="1.3" />
      </g>
    </svg>
  );
}

export function CloseIcon({ size = 12 }: { size?: number }) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} aria-hidden="true">
      <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

/** An arrow to the right: go to where this is shown. */
export function OpenIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path
        d="M3 8h9.5M8.8 4.2 12.6 8l-3.8 3.8"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Two arrows pointing out of the corners: show larger. */
export function ExpandIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path
        d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5 9 7M2.5 13.5 7 9"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** ExpandIcon's arrows turned inward: a conversation compacted. */
export function CompactIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path
        d="M13.5 6.5h-4v-4M2.5 9.5h4v4M9.5 6.5 14 2M6.5 9.5 2 14"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function CopyIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <g fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
        <path d="M10.5 3.5v-.5A1.5 1.5 0 0 0 9 1.5H4A1.5 1.5 0 0 0 2.5 3v5A1.5 1.5 0 0 0 4 9.5h.5" />
      </g>
    </svg>
  );
}

export function MedalIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <g fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="8" cy="10.2" r="4" />
        <path d="M6.3 6.4 4.2 1.8h7.6L9.7 6.4M8 8.7v3" />
      </g>
    </svg>
  );
}

export function DownloadIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path
        d="M8 2.5v8M4.5 7 8 10.5 11.5 7M3 13.5h10"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** A window with a column on its left: the conversation list beside the AI page's chat. */
export function SidebarIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <g fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" />
        <path d="M6.25 2.75v10.5" />
      </g>
    </svg>
  );
}

export function PlusIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path d="M8 3.25v9.5M3.25 8h9.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

export function TrashIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path
        d="M2.75 4.25h10.5M6.25 4.25V2.75h3.5v1.5M4.25 4.25l.6 8.4a1.25 1.25 0 0 0 1.25 1.1h3.8a1.25 1.25 0 0 0 1.25-1.1l.6-8.4M6.75 7v4M9.25 7v4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function ChevronIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
      <path
        d="m5.5 6.8 2.5 2.5 2.5-2.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function ExpandCaret({ open = false }: { open?: boolean }) {
  return (
    <span className={`caret${open ? " open" : ""}`} aria-hidden="true">
      <svg viewBox="0 0 12 12" width="10" height="10" fill="none">
        <path
          d="M4.5 3 7.5 6 4.5 9"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  );
}

export function CheckIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path
        d="m3.5 8.5 3 3 6-7"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** The list beside a conversation. */
export function PaneIcon() {
  return (
    <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
      <path
        d="M3.5 2.8h9a1.2 1.2 0 0 1 1.2 1.2v8a1.2 1.2 0 0 1-1.2 1.2h-9A1.2 1.2 0 0 1 2.3 12V4a1.2 1.2 0 0 1 1.2-1.2zM6.4 3v10"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function FileIcon() {
  return (
    <svg className="file-icon" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
      <path
        d="M4 1.8h5L12.5 5.3v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V2.8a1 1 0 0 1 1-1zM8.8 2v3.5h3.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** magpie's own key, as the Accounts tab has it. */
export function KeyIcon({ size = 14 }: { size?: number }) {
  return (
    <svg className="key-icon" viewBox="2.5 2.5 16 15" width={size} height={size} aria-hidden="true">
      <g fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="7" cy="10" r="3" />
        <path d="M10 10h7M14 10v3M16.5 10v2" />
      </g>
    </svg>
  );
}

export function SearchIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="m10.5 10.5 3 3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

export function ArrowLeftIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
      <path
        d="M10 4 6 8l4 4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function ArrowRightIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
      <path
        d="m6 4 4 4-4 4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function CalendarIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
      <path
        d="M4.5 3.5h7a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2h-7a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2zM2.5 7h11M5.5 2v2.5M10.5 2v2.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function ClockIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
      <path
        d="M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM8 5v3.2l2 1.3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** A circle with an exclamation mark: something that needs the reader. */
export function AlertIcon({ size = 14 }: { size?: number }) {
  return (
    <svg className="alert-icon" viewBox="0 0 16 16" width={size} height={size} aria-hidden="true">
      <g fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
        <circle cx="8" cy="8" r="6.25" />
        <path d="M8 4.75v3.75" />
      </g>
      <circle cx="8" cy="11.1" r="0.9" fill="currentColor" />
    </svg>
  );
}

/** An eye: something to keep watching. */
export function EyeIcon({ size = 14 }: { size?: number }) {
  return (
    <svg className="eye-icon" viewBox="0 0 16 16" width={size} height={size} aria-hidden="true">
      <g fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <path d="M1.75 8s2.3-4.25 6.25-4.25S14.25 8 14.25 8 11.95 12.25 8 12.25 1.75 8 1.75 8z" />
        <circle cx="8" cy="8" r="1.9" />
      </g>
    </svg>
  );
}

/** A framed picture: an image to attach or one attached. */
export function ImageIcon({ size = 14 }: { size?: number }) {
  return (
    <svg className="image-icon" viewBox="0 0 16 16" width={size} height={size} aria-hidden="true">
      <g fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" />
        <circle cx="5.6" cy="6.3" r="1.1" />
        <path d="m2.5 12 3.6-3.4 2.4 2.1 2.6-2.8 3 3.1" />
      </g>
    </svg>
  );
}

/** Small marks before the failures view's figures: failed, blocked, retried, cancelled. */
const FIGURES = {
  failed: <path d="M5 5l6 6M11 5l-6 6" />,
  blocked: (
    <>
      <circle cx="8" cy="8" r="5.25" />
      <path d="M4.3 11.7 11.7 4.3" />
    </>
  ),
  retried: <path d="M12.5 8a4.5 4.5 0 1 1-1.3-3.2M12.5 3.2v2.6H9.9" />,
  canceled: <rect x="4.5" y="4.5" width="7" height="7" rx="1.5" />,
};

export function FigureIcon({ kind }: { kind: keyof typeof FIGURES }) {
  return (
    <svg className="figure-icon" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
      <g fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        {FIGURES[kind]}
      </g>
    </svg>
  );
}
