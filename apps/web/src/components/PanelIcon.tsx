const dividers = {
  left: "M9 4.5v15",
  collapsed: "M7 7.5v9",
  right: "M15 4.5v15",
  bottom: "M3.25 14.5h17.5",
  details: "M7.5 8.5h9M7.5 12h9M7.5 15.5h5.5",
};

export function PanelIcon({ panel }: { panel: keyof typeof dividers }) {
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
      <path d={dividers[panel]} />
    </svg>
  );
}
