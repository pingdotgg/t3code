// Source strings. Every other locale must provide the same shape (see `Messages`).
// `{name}` placeholders are filled at render time and must survive translation.
export const en = {
  layout: {
    defaultTitle: "RuCode",
    defaultDescription: "RuCode. The open-source control plane for coding agents.",
    socialImageAlt:
<<<<<<< HEAD
      "RuCode: the open-source control plane for coding agents, with Claude Code, Codex, Cursor, OpenCode, Grok and Antigravity.",
    homeLabel: "RuCode home",
||||||| 163c174803
      "RuCode: the open-source control plane for coding agents, with Claude Code, Codex, Cursor, OpenCode, Grok and Antigravity.",
    homeLabel: "RuCode home",
=======
      "RuCode: the open-source control plane for coding agents, with Claude Code, Codex, OpenCode, Grok Build, Muse Code and Antigravity.",
    homeLabel: "RuCode home",
    docs: "Docs",
>>>>>>> 48308f146c
    download: "Download",
    starsLabel: "Star RuCode on GitHub, {stars} stars",
    githubStars: "{stars} GitHub stars",
    language: "Language",
    mitLicensed: "MIT licensed",
    iosApp: "iOS app",
    androidApp: "Android app",
    terms: "Terms",
    privacy: "Privacy",
    security: "Security",
  },
  home: {
    title: "RuCode | The open-source control plane for coding agents",
    description: "RuCode. The open-source control plane for coding agents.",
    heroTitle: ["The open-source", "control plane", "for coding agents."],
    heroSub:
      "Orchestrate Claude Code, Codex, Antigravity, OpenCode, Grok Build, and Muse Code from one surface. Bring your own subscription. Fork the whole thing.",
    downloadForMac: "Download for macOS",
    downloadForWindows: "Download for Windows",
    downloadForLinux: "Download for Linux",
    downloadForIos: "Download for iOS",
    downloadForAndroid: "Download for Android",
    sourceLink: "Steal our code (legally)",
    alsoOnPhone: "Also on your phone:",
    screenshotAlt: "RuCode running Claude, Codex, Muse, and Gemini subagents in one thread",
    endorsementsTitle: "Tolerated by over {users} devs",
    endorsementsSub: "Some of them even tweeted about it.",
    endorsementsLabel: "Developer endorsements",
    readPost: "Read {handle}'s post on X",
    harnessTitle: "Bring your own sub",
    harnessBody:
<<<<<<< HEAD
      "RuCode doesn't resell tokens. Plug in Claude Code, Codex, Antigravity, OpenCode, Cursor, or Grok with the credentials you already have. We orchestrate them, you keep your plan.",
||||||| 163c174803
      "RuCode doesn't resell tokens. Plug in Claude Code, Codex, Antigravity, OpenCode, Cursor, or Grok with the credentials you already have. We orchestrate them, you keep your plan.",
=======
      "RuCode doesn't resell tokens. Plug in Claude Code, Codex, Antigravity, OpenCode, Grok Build, or Muse Code with the credentials you already have. We orchestrate them, you keep your plan.",
>>>>>>> 48308f146c
    googleSignIn: "Google sign-in",
    harnessPoints: [
      "No keys resold. No quota caps.",
      "Switch models mid-thread.",
      "More harnesses shipping weekly.",
    ],
    gitVisualLabel:
      "Illustration of the RuCode Git workflow: review a diff, commit and push changes, and open a pull request.",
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
    stars: "{stars} stars",
    forkOnGithub: "Fork on GitHub",
    browseSource: "Browse source",
    ctaTitle: "Your agents deserve better than a terminal.",
    ctaSub:
      "RuCode is free, open source and fast. Install it, plug in the harness you already pay for, and let your agents get to work.",
    otherPlatforms: "Other platforms",
  },
  download: {
    title: "Download RuCode for macOS, Windows, and Linux | RuCode",
    description:
      "Download the RuCode desktop app for macOS, Windows, or Linux. t3.codes is the official website of upstream T3 Code.",
    breadcrumb: "Download",
    heading: "Download RuCode",
    channelLabel: "Release channel",
    stable: "Stable",
    nightly: "Nightly",
    intelNote: "On an Intel Mac? {link}.",
    intelLink: "Download the x64 build",
    armNote: "On ARM? Download the arm64 {deb} or {appimage}.",
    mobile: "Mobile",
    iphoneIpad: "iPhone & iPad",
    terminal: "Terminal",
    tryOnce: "Or try it once without installing:",
    allBuilds: "All builds are on the {link}",
    releasesPage: "GitHub releases page",
    builtAgo: "Built {age}",
    releasesFallback: "Releases",
  },
};

type Widen<T> = T extends string
  ? string
  : T extends ReadonlyArray<infer Item>
    ? ReadonlyArray<Widen<Item>>
    : { readonly [Key in keyof T]: Widen<T[Key]> };

export type Messages = Widen<typeof en>;
