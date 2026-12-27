export const PIPELINE_NAME = "Pipeline";

export const PIPELINE_WORDMARK_BOX = { x: 0, y: 0, width: 133, height: 34 } as const;

export const PIPELINE_WORDMARK_PATH = [
  "M0 2h11a9 9 0 0 1 0 18H5v7H0zm5 5v8h6a4 4 0 0 0 0-8z",
  "M23 3h5v5h-5zm0 8h5v16h-5z",
  "M33 10h5v2a8 8 0 0 1 6-3c5 0 8 4 8 9s-3 10-8 10a8 8 0 0 1-6-2v8h-5zm5 8.5a4.5 4.5 0 1 0 9 0 4.5 4.5 0 0 0-9 0z",
  "M72 20H59c.6 2.5 2.4 4 5 4 1.7 0 3.2-.6 4.5-1.7l2.6 3.3a11 11 0 0 1-7.4 2.4c-5.6 0-9.7-3.8-9.7-9.5S58 9 63.4 9c5.2 0 8.6 3.8 8.6 9.5zM59 16.5h8c-.4-2.2-1.7-3.5-3.8-3.5s-3.6 1.3-4.2 3.5z",
  "M76 2h5v25h-5z",
  "M85 3h5v5h-5zm0 8h5v16h-5z",
  "M94 10h5v2a6.8 6.8 0 0 1 5.7-3c4.5 0 7.3 2.9 7.3 7.5V27h-5V17.5c0-2.5-1.3-4-3.6-4-2.6 0-4.4 1.8-4.4 4.5v9h-5z",
  "M133 20h-13c.6 2.5 2.4 4 5 4 1.7 0 3.2-.6 4.5-1.7l2.6 3.3a11 11 0 0 1-7.4 2.4c-5.6 0-9.7-3.8-9.7-9.5s4-9.5 9.4-9.5c5.2 0 8.6 3.8 8.6 9.5zm-13-3.5h8c-.4-2.2-1.7-3.5-3.8-3.5s-3.6 1.3-4.2 3.5z",
].join(" ");

export const PIPELINE_ICON_PATH = "M17 44 32 23l15 21";
export const PIPELINE_ICON_NODES = [
  [17, 44],
  [32, 23],
  [47, 44],
] as const;
export const PIPELINE_ICON_COLORS = {
  production: { background: "#103c34", foreground: "#b4f4d7" },
  development: { background: "#163e60", foreground: "#b3ebfa" },
  nightly: { background: "#362563", foreground: "#e2d5ff" },
} as const;
