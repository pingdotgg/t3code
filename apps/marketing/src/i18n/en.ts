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
    webApp: "Web app",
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
    heroTitle: ["The best way to", "manage your", "agents."],
    heroLead: "Bring your own sub.",
    heroSub:
      "Run Claude Code, Codex, and more on the plans you already pay for. From your desk or your phone.",
    downloadForMac: "Download for macOS",
    downloadForWindows: "Download for Windows",
    downloadForLinux: "Download for Linux",
    downloadForIos: "Download for iOS",
    downloadForAndroid: "Download for Android",
    desktop: "Desktop",
    openSource: "Open source on GitHub",
    appOfTheYear: "App of the Year",
    sourceLink: "Steal our code (legally)",
    screenshotAlt: "T3 Code running Claude, Codex, Muse, and Gemini subagents in one thread",
    endorsementsTitle: "Tolerated by over {users} devs",
    harnessTitle: ["Bring your", "own sub."],
    harnessBody:
      "The app is free. Use the subs you already pay for. Start a task in Claude Code and finish it in Codex, in the same thread.",
    googleSignIn: "Google sign-in",
    phoneAlt: "T3 Code on a phone, listing agent threads from three machines",
    phonesTitle: ["Leave your desk.", "Your agents keep working."],
    phonesBody:
      "Same threads, same machines, smaller screen. Approve a command from the gym. Open the PR from the couch.",
    phoneCaptions: {
      threads: "Every agent, every machine, one inbox.",
      thread: "Talk to the agent, not the laptop.",
      review: "Read every line before it ships.",
      terminal: "A real terminal, in your pocket.",
    },
    liveActivityAlt: "Lock Screen Live Activity: 3 active agents, 2 need attention",
    gitVisualLabel:
      "Illustration of the T3 Code Git workflow: review a diff, commit and push changes, and open a pull request.",
    prReady: "Ready",
    viewDiff: "View diff",
    commitPush: "Commit, push & PR",
    gitTitle: "One button to commit, push, and make a PR.",
    gitBody:
      "Every agent thread writes to its own branch. When it's good, one button opens the PR on GitHub with a generated title, body and changelog. No terminal dance required.",
    openTitle: "If you don't like something, fork it.",
    openLead: "Every line is open source.",
    openPoints: [
      { lead: "Change the UI.", rest: "Restyle every surface to match your taste." },
      { lead: "Add an agent.", rest: "Wire in your own tools, models, and flows." },
      { lead: "Ship your own build.", rest: "Self-host it or distribute it as your own." },
    ],
    ctaTitle: ["Your agents deserve", "better than a terminal."],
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
    linuxNote:
      "For in-app updates, install the .deb or run the AppImage directly. Extracted copies cannot update themselves.",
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
