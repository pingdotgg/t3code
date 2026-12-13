// Source strings. Every other locale must provide the same shape (see `Messages`).
// `{name}` placeholders are filled at render time and must survive translation.
export const en = {
  layout: {
    defaultTitle: "T3 Code",
    defaultDescription: "T3 Code. The open-source control plane for coding agents.",
    socialImageAlt:
      "T3 Code: the open-source control plane for coding agents, with Claude Code, Codex, OpenCode, Grok Build, Muse Code and Antigravity.",
    homeLabel: "T3 Code home",
    docs: "Docs",
    download: "Download",
    starsLabel: "Star T3 Code on GitHub, {stars} stars",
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
    title: "T3 Code | The open-source control plane for coding agents",
    description: "T3 Code. The open-source control plane for coding agents.",
    heroTitle: ["The open-source", "control plane", "for coding agents."],
    heroSub: "Run Claude Code, Codex, and other agents side by side.",
    downloadForMac: "Download for macOS",
    downloadForWindows: "Download for Windows",
    downloadForLinux: "Download for Linux",
    downloadForIos: "Download for iOS",
    downloadForAndroid: "Download for Android",
    sourceLink: "Steal our code (legally)",
    alsoOnPhone: "Also on your phone:",
    screenshotAlt: "T3 Code running Claude, Codex, Muse, and Gemini subagents in one thread",
    endorsementsTitle: "Tolerated by over {users} devs",
    endorsementsSub: "Some of them even tweeted about it.",
    endorsementsLabel: "Developer endorsements",
    readPost: "Read {handle}'s post on X",
    harnessTitle: "Bring your own sub",
    harnessBody: "Sign in with your existing accounts and switch models mid-thread.",
    gitVisualLabel: "A pull request with three changed files",
    prReady: "Ready",
    prCommits: "3 commits",
    gitTitle: "Commit, push, and open a PR.",
    gitBody:
      "Work on your current branch or give a thread its own worktree. Review the diff and open a GitHub PR without leaving the thread.",
    appearancePath: "Settings → Appearance",
    themeBody:
      "On web and desktop, pick a theme for each mode, import a VS Code theme, or write your own CSS.",
    themeLight: "Light",
    themeDark: "Dark",
    themeAlt: "Light and dark theme previews in T3 Code",
    forkOnGithub: "Fork on GitHub",
    browseSource: "Browse source",
    otherPlatforms: "Other platforms",
  },
  download: {
    title: "Download T3 Code for macOS, Windows, and Linux | T3 Code",
    description:
      "Download the official T3 Code desktop app for macOS, Windows, or Linux, or get the iOS and Android apps. t3.codes is the only official download site.",
    breadcrumb: "Download",
    heading: "Download T3 Code",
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
