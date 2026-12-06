import type { Messages } from "./en";

export const zh: Messages = {
  layout: {
    defaultTitle: "L3 Code",
    defaultDescription: "L3 Code：面向编程智能体的开源控制中心。",
    homeLabel: "L3 Code 首页",
    docs: "文档",
    download: "下载",
    language: "语言",
    mitLicensed: "MIT 许可证",
    terms: "许可证",
    privacy: "隐私",
    security: "安全",
  },
  home: {
    forkNotice: "非官方分支",
    title: "L3 Code | 面向编程智能体的开源控制中心",
    description: "L3 Code：面向编程智能体的开源控制中心。",
    heroTitle: ["开源的", "编程智能体", "控制中心。"],
    heroSub:
      "在同一个界面里调度 Claude Code、Codex、Antigravity、OpenCode、Grok Build。用你自己的订阅。整个项目都可以 fork。",
    sourceLink: "来偷我们的代码（合法地）",
    harnessTitle: "自带订阅",
    harnessBody:
      "L3 Code 不转售 token。用你现有的凭据接入 Claude Code、Codex、Antigravity、OpenCode、Grok Build。我们负责调度，你的套餐还是你的。",
    googleSignIn: "Google 登录",
    harnessPoints: [
      "不转售密钥，不设额度上限。",
      "线程进行中也能切换模型。",
      "每周都有新的智能体接入。",
    ],
    gitVisualLabel: "L3 Code Git 工作流示意图：审查 diff、提交并推送更改、创建 PR。",
    prReady: "就绪",
    prCommits: "3 个提交",
    viewDiff: "查看 diff",
    openPullRequest: "创建 PR",
    commitPush: "提交并推送",
    gitTitle: "一键提交、推送并创建 PR。",
    gitBody:
      "每个智能体线程都写入自己的分支。满意之后，一键在 GitHub 上创建 PR，标题、描述和更新日志都会自动生成。不用在终端里来回折腾。",
    gitPoints: [
      "自动生成 PR 标题和描述",
      "推送前就地审查 diff",
      "草稿 PR、堆叠 PR、修改 PR",
      "沿用你现有的 GitHub 授权",
    ],
    openTitle: "哪里不喜欢，就 fork 它。",
    openPoints: [
      { lead: "改 UI。", rest: "按你的喜好重新设计每个界面。" },
      { lead: "加智能体。", rest: "接入你自己的工具、模型和工作流。" },
      { lead: "发布你自己的版本。", rest: "自行托管，或以你自己的名义分发。" },
    ],
    forkOnGithub: "在 GitHub 上 fork",
    browseSource: "浏览源码",
    ctaTitle: "终端配不上你的智能体。",
    ctaSub: "L3 Code 免费、开源、速度快。安装它，接入你已经订阅的智能体，然后让它们开工。",
  },
  download: {
    title: "下载 L3 Code",
    description: "Linux AppImage 通过 GitHub Releases 更新。macOS 的未签名 DMG 需手动下载和安装。",
    heading: "下载 L3 Code",
    releasesPage: "GitHub 发布页面",
  },
};
