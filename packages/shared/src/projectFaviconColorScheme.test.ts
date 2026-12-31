import { describe, expect, it } from "vite-plus/test";

import { resolveProjectFaviconColorScheme } from "./projectFaviconColorScheme.ts";

const svgDataUrl = (svg: string) =>
  `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
const decode = (dataUrl: string) =>
  Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64").toString("utf8");

const PATH = `<path d="M 40 220 L 220 40 L 400 220 L 220 400 Z"/>`;
// Strokes with currentColor and switches the root color per scheme with @media.
const ISSUE_ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 440 440" fill="none" stroke="currentColor" stroke-width="9"><style>:root{color:#111827}@media(prefers-color-scheme:dark){:root{color:#F8FAFC}}</style>${PATH}</svg>`;

describe("resolveProjectFaviconColorScheme", () => {
  it("gives the root the dark color the stylesheet picks in dark mode", () => {
    const resolved = decode(resolveProjectFaviconColorScheme(svgDataUrl(ISSUE_ICON), "dark"));

    expect(resolved).toBe(
      `<svg color="#F8FAFC" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 440 440" fill="none" stroke="currentColor" stroke-width="9"><style>:root{color:#111827}:root{color:#F8FAFC}</style>${PATH}</svg>`,
    );
  });

  it("keeps the rules of the matching color-scheme block and drops the other", () => {
    const icon = `<svg xmlns="http://www.w3.org/2000/svg"><style>.a{fill:#000} @media (prefers-color-scheme: dark) { .a{fill:#fff} .b{stroke:#eee} } @media (prefers-color-scheme: light) { .b{stroke:#111} }</style></svg>`;

    expect(decode(resolveProjectFaviconColorScheme(svgDataUrl(icon), "dark"))).toBe(
      `<svg xmlns="http://www.w3.org/2000/svg"><style>.a{fill:#000}  .a{fill:#fff} .b{stroke:#eee}  </style></svg>`,
    );
    expect(decode(resolveProjectFaviconColorScheme(svgDataUrl(icon), "light"))).toBe(
      `<svg xmlns="http://www.w3.org/2000/svg"><style>.a{fill:#000}   .b{stroke:#111} </style></svg>`,
    );
  });

  it("resolves color-scheme queries behind a screen or all media type", () => {
    const icon = `<svg xmlns="http://www.w3.org/2000/svg"><style>:root{color:#111827}@media only screen and (prefers-color-scheme: dark){:root{color:#F8FAFC}}</style><style media="all and (prefers-color-scheme: dark)">.a{fill:#fff}</style>${PATH}</svg>`;

    expect(decode(resolveProjectFaviconColorScheme(svgDataUrl(icon), "dark"))).toBe(
      `<svg color="#F8FAFC" xmlns="http://www.w3.org/2000/svg"><style>:root{color:#111827}:root{color:#F8FAFC}</style><style>.a{fill:#fff}</style>${PATH}</svg>`,
    );
    expect(decode(resolveProjectFaviconColorScheme(svgDataUrl(icon), "light"))).toBe(
      `<svg color="#111827" xmlns="http://www.w3.org/2000/svg"><style>:root{color:#111827}</style>${PATH}</svg>`,
    );
  });

  it("returns non-SVG and remote URLs unchanged", () => {
    const png = "data:image/png;base64,iVBORw0KGgo=";
    const remote = "https://host/api/assets/token/icon.svg";

    expect(resolveProjectFaviconColorScheme(png, "dark")).toBe(png);
    expect(resolveProjectFaviconColorScheme(remote, "dark")).toBe(remote);
  });
});
