// Source strings. Every other locale must provide the same shape (see `Messages`).
// `{name}` placeholders are filled at render time and must survive translation.
export const en = {
  layout: {
    defaultTitle: "L3 Code",
    defaultDescription: "L3 Code. The open-source control plane for coding agents.",
    homeLabel: "L3 Code home",
    docs: "Docs",
    download: "Download",
    language: "Language",
    mitLicensed: "MIT licensed",
    terms: "License",
    privacy: "Privacy",
    security: "Security",
  },
  home: {
    forkNotice: "Unofficial fork",
    title: "L3 Code | The open-source control plane for coding agents",
    description: "L3 Code. The open-source control plane for coding agents.",
    heroTitle: ["The open-source", "control plane", "for coding agents."],
    heroSub:
      "Orchestrate Claude Code, Codex, Antigravity, OpenCode, Grok Build from one surface. Bring your own subscription. Fork the whole thing.",
    sourceLink: "Steal our code (legally)",
    harnessTitle: "Bring your own sub",
    harnessBody:
      "L3 Code doesn't resell tokens. Plug in Claude Code, Codex, Antigravity, OpenCode, or Grok Build with the credentials you already have. We orchestrate them, you keep your plan.",
    googleSignIn: "Google sign-in",
    harnessPoints: [
      "No keys resold. No quota caps.",
      "Switch models mid-thread.",
      "More harnesses shipping weekly.",
    ],
    gitVisualLabel:
      "Illustration of the L3 Code Git workflow: review a diff, commit and push changes, and open a pull request.",
    prReady: "Ready",
    prCommits: "3 commits",
    viewDiff: "View diff",
    openPullRequest: "Open pull request",
    commitPush: "Commit & push",
    gitTitle: "One button to commit, push, and make a PR.",
    gitBody:
      "Every agent thread writes to its own branch. When it's good, one button opens the PR on GitHub with a generated title, body and changelog. No terminal dance required.",
    gitPoints: [
      "Auto-generated PR titles & bodies",
      "Inline diff review before you push",
      "Draft PRs, stack PRs, amend PRs",
      "Works with your existing GitHub auth",
    ],
    openTitle: "If you don't like something, fork it.",
    openPoints: [
      { lead: "Change the UI.", rest: "Restyle every surface to match your taste." },
      { lead: "Add an agent.", rest: "Wire in your own tools, models, and flows." },
      { lead: "Ship your own build.", rest: "Self-host it or distribute it as your own." },
    ],
    forkOnGithub: "Fork on GitHub",
    browseSource: "Browse source",
    ctaTitle: "Your agents deserve better than a terminal.",
    ctaSub:
      "L3 Code is free, open source and fast. Install it, plug in the harness you already pay for, and let your agents get to work.",
  },
  download: {
    title: "Download L3 Code",
    description:
      "Linux AppImages update from GitHub Releases. Download and install the unsigned macOS DMG manually.",
    heading: "Download L3 Code",
    releasesPage: "GitHub releases page",
  },
};

type Widen<T> = T extends string
  ? string
  : T extends ReadonlyArray<infer Item>
    ? ReadonlyArray<Widen<Item>>
    : { readonly [Key in keyof T]: Widen<T[Key]> };

export type Messages = Widen<typeof en>;
