import type { PortProtocolKind } from "./types";

export function SwitchGlyph() {
  return (
    <svg
      className="arction-switch-glyph"
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M16 3h5v5" />
      <path d="M4 20 21 3" />
      <path d="M21 16v5h-5" />
      <path d="M15 15 21 21" />
      <path d="M4 4l5 5" />
    </svg>
  );
}

export function BusGlyph() {
  return (
    <svg
      className="arction-bus-glyph"
      width="16"
      height="14"
      viewBox="0 0 24 18"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <line x1="2" y1="6" x2="22" y2="6" />
      <line x1="6" y1="6" x2="6" y2="14" />
      <line x1="12" y1="6" x2="12" y2="14" />
      <line x1="18" y1="6" x2="18" y2="14" />
      <circle cx="6" cy="6" r="1.5" fill="currentColor" />
      <circle cx="12" cy="6" r="1.5" fill="currentColor" />
      <circle cx="18" cy="6" r="1.5" fill="currentColor" />
    </svg>
  );
}

export function ChipGlyph() {
  return (
    <svg
      className="arction-chip-glyph"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="6" y="6" width="12" height="12" rx="2" />
      <path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4" />
    </svg>
  );
}

export function PortProtocolIcon({ kind }: { kind: PortProtocolKind }) {
  if (kind === "ethernet") {
    return (
      <svg
        className="arction-port-icon arction-port-icon--eth"
        width="12"
        height="12"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        aria-hidden="true"
      >
        <rect x="2" y="3" width="12" height="10" rx="1.5" />
        <path d="M5 10V7M8 10V7M11 10V7" />
      </svg>
    );
  }
  if (kind === "can") {
    return (
      <svg
        className="arction-port-icon arction-port-icon--can"
        width="12"
        height="12"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        aria-hidden="true"
      >
        <path d="M1 8h14M5 5v6M11 5v6" />
      </svg>
    );
  }
  if (kind === "lin") {
    return (
      <svg
        className="arction-port-icon arction-port-icon--lin"
        width="12"
        height="12"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        aria-hidden="true"
      >
        <path d="M1 11h3V5h4v6h3V5h4" />
      </svg>
    );
  }
  return (
    <svg
      className="arction-port-icon"
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="4" />
    </svg>
  );
}
