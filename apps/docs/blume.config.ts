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
  title: "CabriCode Docs",
  description:
    "How to install, use, and run CabriCode, a self-hostable control plane for coding agents.",
  logo: { text: "CabriCode", href: "https://github.com/ElCabrii/CabriCode" },
  github: { owner: "ElCabrii", repo: "CabriCode", dir: "apps/docs" },
  theme: { mode: "dark", toggle: false },
  content: { root: DOCS_ROOT },
  navigation: {
    sidebar: sidebarFromReadme(),
    actions: [{ href: "https://github.com/ElCabrii/CabriCode/releases", label: "Download" }],
    // The footer lists GitHub as a text link.
    repo: false,
  },
  footer: {
    copyright:
      "CabriCode is an unofficial fork based on the MIT-licensed T3 Code source code, not affiliated with or endorsed by T3 Tools, Inc.",
    links: [
      { label: "GitHub", href: "https://github.com/ElCabrii/CabriCode" },
      { label: "Download", href: "https://github.com/ElCabrii/CabriCode/releases" },
      { label: "Security", href: "https://github.com/ElCabrii/CabriCode/security" },
    ],
  },
  ai: { openInChat: false },
  feedback: false,
  seo: { robots: false },
  // No `site`: CabriCode publishes these docs on no address of its own yet.
  deployment: { base: "/docs" },
});
