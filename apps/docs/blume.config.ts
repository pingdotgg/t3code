import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { defineConfig } from "blume";

const DOCS_ROOT = NodePath.resolve(import.meta.dirname, "../../docs/user");

// The sidebar follows the "Documentation index" section of README.md.
function sidebarFromReadme() {
  const readme = NodeFS.readFileSync(NodePath.join(DOCS_ROOT, "README.md"), "utf8");
  const groups: { label: string; items: string[] }[] = [];
  let inIndex = false;
  for (const rawLine of readme.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^##\s+Documentation index$/i.test(line)) {
      inIndex = true;
      continue;
    }
    if (!inIndex) continue;
    if (/^##\s/.test(line)) break;
    const heading = /^###\s+(.+)$/.exec(line);
    if (heading?.[1]) {
      groups.push({ label: heading[1], items: [] });
      continue;
    }
    const slug = /^-\s+\[[^\]]+\]\(\.\/([^)#]+)\.md/.exec(line)?.[1];
    if (slug) groups.at(-1)?.items.push(`/${slug}`);
  }
  return ["/", ...groups];
}

export default defineConfig({
  title: "T2 Code Docs",
  description:
    "How to install, use, and run T2 Code, the open-source control plane for coding agents.",
  logo: { image: "/logo.svg", text: "Code", href: "https://t2.codes" },
  github: { owner: "ashutoshpw", repo: "t2code", dir: "apps/docs" },
  theme: { mode: "dark", toggle: false },
  content: { root: DOCS_ROOT },
  navigation: {
    sidebar: sidebarFromReadme(),
    actions: [{ href: "https://t2.codes/download", label: "Download" }],
    // The footer lists GitHub as a text link, like t2.codes.
    repo: false,
  },
  // Mirrors the t2.codes footer in apps/marketing/src/layouts/Layout.astro.
  footer: {
    copyright: `© ${new Date().getFullYear()} W3 Dev LLC · MIT licensed`,
    links: [
      { label: "GitHub", href: "https://github.com/ashutoshpw/t2code" },
      { label: "Discord", href: "https://discord.gg/jn4EGJjrvv" },
      { label: "Download", href: "https://t2.codes/download" },
      {
        label: "iOS app",
        href: "https://apps.apple.com/us/app/id6787819824",
      },
      {
        label: "Android app",
        href: "https://play.google.com/store/apps/details?id=codes.t2.mobile",
      },
      { label: "Terms", href: "https://t2.codes/terms-of-service" },
      { label: "Privacy", href: "https://t2.codes/privacy-policy" },
      { label: "Security", href: "https://t2.codes/security-policy" },
    ],
  },
  ai: { openInChat: false },
  feedback: false,
  // apps/marketing serves the site-wide robots.txt.
  seo: { robots: false },
  // Served from apps/marketing's output at t2.codes/docs.
  deployment: { site: "https://t2.codes", base: "/docs" },
});
