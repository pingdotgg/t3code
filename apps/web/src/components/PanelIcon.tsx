const dividers = {
  left: { closed: "M7 7.5v9", open: "M9 4.5v15" },
  right: { closed: "M17 7.5v9", open: "M15 4.5v15" },
  bottom: { closed: "M6.75 16.5h10.5", open: "M3.25 14.5h17.5" },
  details: {
    closed: "M9 9h6M9 12h6M9 15h3.5",
    open: "M7.5 8.5h9M7.5 12h9M7.5 15.5h5.5",
  },
};

export function PanelIcon({ panel, open }: { panel: keyof typeof dividers; open: boolean }) {
  return (
    <svg
      aria-hidden="true"
      className="size-4"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
    >
      <rect x="3" y="4.25" width="18" height="15.5" rx="3.75" />
      <path
        className="[[data-panel-animations=true]_&]:motion-safe:transition-[d] [[data-panel-animations=true]_&]:motion-safe:duration-(--panel-animation-duration) ease-out"
        d={open ? dividers[panel].open : dividers[panel].closed}
      />
    </svg>
  );
}
