/** Shown everywhere in this order. `login: null` is Google sign-in, which is translated. */
export const HARNESSES = [
  {
    id: "claude",
    name: "Claude Code",
    icon: "/harnesses/claude-ai-icon.svg",
    login: "claude auth login",
  },
  { id: "codex", name: "Codex CLI", icon: "/harnesses/openai_dark.svg", login: "codex login" },
  {
    id: "opencode",
    name: "OpenCode",
    icon: "/harnesses/opencode-dark.svg",
    login: "opencode auth",
  },
  { id: "grok", name: "Grok Build", icon: "/harnesses/grok-build-light.svg", login: "@cursor/sdk" },
  { id: "muse", name: "Muse Code", icon: "/harnesses/meta.svg", login: "muse login" },
  // An image, because Safari can paint the blurred colors of the SVG before it applies the mask.
  { id: "antigravity", name: "Antigravity", icon: "/harnesses/antigravity.webp", login: null },
] as const;
