import type { CSSProperties, JSX, ReactNode } from "react";

/**
 * Glass icon set — ten original glyphs drawn on a 24×24 grid.
 *
 * Style rules (shared by every glyph):
 *  - rounded 1.6px outlines in the section ink (`--color-primary`; each dock
 *    item sets it to its own hue)
 *  - the main body of each glyph is filled with the same hue at 20%, so it
 *    reads as a pastel glass object on the white UI
 *  - a few small detail strokes use a lighter tint of that hue
 *  - every shape stays ≥1.5px inside the 24×24 box (stroke included)
 */

export type IconName =
  | "overview"
  | "reminders"
  | "calendar"
  | "notes"
  | "files"
  | "crm"
  | "customers"
  | "invoices"
  | "tools"
  | "tokendrop"
  | "accounting";

export const ICON_NAMES: IconName[] = [
  "overview",
  "reminders",
  "calendar",
  "notes",
  "files",
  "crm",
  "customers",
  "invoices",
  "tools",
  "tokendrop",
  "accounting",
];

const PRIMARY = "var(--color-primary)";
/** Detail strokes: the section hue lifted halfway to white, so it reads as a lighter tint on white. */
const LIGHT = "color-mix(in srgb, var(--color-primary) 55%, white)";
const GLASS = 0.2;

const GLYPHS: Record<IconName, ReactNode> = {
  // Layered window tiles: a back window peeking out behind a filled front window
  // that carries a title-bar line.
  overview: (
    <>
      <path d="M7.5 8V5.5a2.5 2.5 0 0 1 2.5-2.5h8.5a2.5 2.5 0 0 1 2.5 2.5V11a2.5 2.5 0 0 1-2.5 2.5H17" />
      <rect x="3" y="8" width="14" height="13" rx="2.5" fill={PRIMARY} fillOpacity={GLASS} />
      <path d="M4 12.5h12" stroke={LIGHT} />
    </>
  ),

  // Soft bell: a domed, filled bell body with a rounded lip and a small
  // clapper ring hanging below it.
  reminders: (
    <>
      <path
        d="M12 3c-3.3 0-5.5 2.4-5.5 5.8v3.9c0 1.1-.5 2-1.3 2.8-.6.6-.2 1.5.7 1.5h12.2c.9 0 1.3-.9.7-1.5-.8-.8-1.3-1.7-1.3-2.8V8.8c0-3.4-2.2-5.8-5.5-5.8Z"
        fill={PRIMARY}
        fillOpacity={GLASS}
      />
      <path d="M10.2 19.5a1.8 1.8 0 0 0 3.6 0" stroke={LIGHT} />
    </>
  ),

  // Rounded calendar tile: outlined body, filled header band, two binding
  // pegs through the top edge and three day dots.
  calendar: (
    <>
      <path d="M3 10.5V8a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v2.5Z" fill={PRIMARY} fillOpacity={GLASS} stroke="none" />
      <rect x="3" y="5" width="18" height="16" rx="3" />
      <path d="M3 10.5h18" />
      <path d="M8 3v4M16 3v4" />
      <circle cx="8" cy="15.75" r="1.15" fill={LIGHT} stroke="none" />
      <circle cx="12" cy="15.75" r="1.15" fill={LIGHT} stroke="none" />
      <circle cx="16" cy="15.75" r="1.15" fill={LIGHT} stroke="none" />
    </>
  ),

  // Folded note sheet: filled rounded sheet with a turned-up corner at the
  // bottom-right and two short text lines.
  notes: (
    <>
      <path
        d="M6.5 3.5h11A2.5 2.5 0 0 1 20 6v9l-5.5 5.5h-8A2.5 2.5 0 0 1 4 18V6a2.5 2.5 0 0 1 2.5-2.5Z"
        fill={PRIMARY}
        fillOpacity={GLASS}
      />
      <path d="M14.5 20.5V17.5a2.5 2.5 0 0 1 2.5-2.5H20" stroke={LIGHT} />
      <path d="M8 9h8M8 13h5" stroke={LIGHT} />
    </>
  ),

  // Curved paperclip: one continuous wire (big bottom loop, top loop, small
  // inner loop) over a translucent silhouette of the outer loop, tilted 30°.
  files: (
    <g transform="rotate(30 12 12)">
      <path d="M7.5 9v7.5a4.5 4.5 0 0 0 9 0V6a3 3 0 0 0-6 0v3Z" fill={PRIMARY} fillOpacity={GLASS} stroke="none" />
      <path d="M7.5 9v7.5a4.5 4.5 0 0 0 9 0V6a3 3 0 0 0-6 0v10.5a1.5 1.5 0 0 0 3 0V9" />
    </g>
  ),

  // Linked orbit rings: two crossed, glass-filled elliptical orbits around a
  // solid centre node, with two lighter satellite nodes riding one orbit.
  crm: (
    <>
      <ellipse cx="12" cy="12" rx="9.5" ry="4.2" transform="rotate(-35 12 12)" fill={PRIMARY} fillOpacity={GLASS} />
      <ellipse cx="12" cy="12" rx="9.5" ry="4.2" transform="rotate(35 12 12)" fill={PRIMARY} fillOpacity={GLASS} />
      <circle cx="12" cy="12" r="2.3" fill={PRIMARY} stroke="none" />
      <circle cx="19.8" cy="6.5" r="1.2" fill={LIGHT} stroke="none" />
      <circle cx="4.2" cy="17.5" r="1.2" fill={LIGHT} stroke="none" />
    </>
  ),

  // Overlapping ID cards: a back card peeking out behind a filled front card
  // that carries an avatar dot and a name line.
  customers: (
    <>
      <path d="M6 9V6.5A2.5 2.5 0 0 1 8.5 4h10A2.5 2.5 0 0 1 21 6.5v6a2.5 2.5 0 0 1-2.5 2.5H18" />
      <rect x="3" y="9" width="15" height="11" rx="2.5" fill={PRIMARY} fillOpacity={GLASS} />
      <circle cx="7.5" cy="14.5" r="1.9" fill={LIGHT} stroke="none" />
      <path d="M11.5 14.5h3.5" stroke={LIGHT} />
    </>
  ),

  // Receipt: a filled sheet with a rounded top and a torn, zig-zag bottom edge,
  // carrying a dollar sign.
  invoices: (
    <>
      <path
        d="M5 20.5V5.5A2.5 2.5 0 0 1 7.5 3h9A2.5 2.5 0 0 1 19 5.5v15l-2.33-1.5-2.34 1.5L12 19l-2.33 1.5L7.33 19 5 20.5Z"
        fill={PRIMARY}
        fillOpacity={GLASS}
      />
      <path d="M14.1 8.4c-.35-.75-1.1-1.2-2.1-1.2-1.25 0-2.2.65-2.2 1.65 0 2.35 4.4 1.3 4.4 3.8 0 1.05-.95 1.8-2.2 1.8-1.05 0-1.9-.5-2.3-1.3" />
      <path d="M12 5.8v1.4M12 14.45v1.3" />
    </>
  ),

  // Toolbox: a filled case with a carry handle on top, a lid seam across it and
  // a small latch on the seam.
  tools: (
    <>
      <path d="M9 8.5V6.5A1.5 1.5 0 0 1 10.5 5h3A1.5 1.5 0 0 1 15 6.5v2" />
      <rect x="3" y="8.5" width="18" height="11.5" rx="2.5" fill={PRIMARY} fillOpacity={GLASS} />
      <path d="M3 13h7.5M13.5 13H21" stroke={LIGHT} />
      <rect x="10.5" y="11.5" width="3" height="3" rx="0.8" />
    </>
  ),

  // Token drop: a filled falling drop with a small round token inside it.
  tokendrop: (
    <>
      <path d="M12 3.5c-2.8 3.6-5.8 6.7-5.8 10.4a5.8 5.8 0 0 0 11.6 0c0-3.7-3-6.8-5.8-10.4Z" fill={PRIMARY} fillOpacity={GLASS} />
      <circle cx="12" cy="14" r="2.3" stroke={LIGHT} />
    </>
  ),

  // Ledger: a filled book with a spine line and two balanced columns of entries.
  accounting: (
    <>
      <rect x="4" y="3.5" width="16" height="17" rx="2.5" fill={PRIMARY} fillOpacity={GLASS} />
      <path d="M8 3.5v17" />
      <path d="M11.5 8.5h5M11.5 12h5M11.5 15.5h3" stroke={LIGHT} />
    </>
  ),
};

interface IconProps {
  name: IconName;
  /** Rendered width/height in px (viewBox is always 24×24). */
  size?: number;
  /** Accessible label; when omitted the icon is decorative and hidden from AT. */
  title?: string;
  className?: string;
  style?: CSSProperties;
}

export function Icon({ name, size = 20, title, className, style }: IconProps): JSX.Element {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke={PRIMARY}
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      shapeRendering="geometricPrecision"
      className={className}
      style={style}
      role={title ? "img" : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
      focusable={title ? undefined : "false"}
    >
      {title ? <title>{title}</title> : null}
      {GLYPHS[name]}
    </svg>
  );
}
