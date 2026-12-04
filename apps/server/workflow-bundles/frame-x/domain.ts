import type * as SchemaModule from "../../src/workflows/api.ts";

export const ACCOUNT_ID = "42151893";
export const REVIEWED_RELEASE_HASH =
  "c3de902e84ba3cf6004c08e08b9dc637a1c0e7e16aef4ef8e591b1b6a34315b1";
export const REVIEWED_SITE_HASH =
  "b351c21f29772aba11873b616cb2e7d2fa57541552601f7cff5a16f18411c656";
export const RECENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000 - 60_000;
export const PREFIX = "frame-x/v1/";
export const EXCLUDED_HANDLES = ["hardwaresteam", "josethevrtech"];

export function schemas(Schema: typeof SchemaModule.Schema) {
  const Id = Schema.String.check(Schema.isPattern(/^\d+$/));
  const Handle = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_]{1,15}$/));
  const Contact = Schema.Struct({
    id: Schema.NullOr(Id),
    handle: Schema.NullOr(Handle),
    reason: Schema.String,
    source: Schema.String,
  }).check(
    Schema.makeFilter(
      (contact) =>
        contact.id !== null || contact.handle !== null || "Contact needs an ID or handle",
    ),
  );
  const Post = Schema.Struct({
    id: Id,
    authorId: Schema.NullOr(Id),
    handle: Handle,
    text: Schema.String,
    language: Schema.NullOr(Schema.String),
    createdAt: Schema.String,
    rootAuthorId: Schema.NullOr(Id),
    rootHandle: Schema.NullOr(Handle),
    lane: Schema.Literals(["mentions", "outreach"]),
  });
  const Cursor = Schema.Struct({
    sinceId: Schema.NullOr(Id),
    nextToken: Schema.NullOr(Schema.String),
    newestId: Schema.NullOr(Id),
    startedAt: Schema.NullOr(Schema.String),
    coveredThrough: Schema.NullOr(Schema.String),
    windowEnd: Schema.NullOr(Schema.String),
  });
  const HistoryPage = Schema.Struct({
    replies: Schema.Array(Schema.Struct({ postId: Id, targetId: Id })),
    newestId: Schema.NullOr(Id),
    nextToken: Schema.NullOr(Schema.String),
  });
  const Page = Schema.Struct({
    posts: Schema.Array(Post),
    nextToken: Schema.NullOr(Schema.String),
  });
  const Sources = Schema.Struct({
    site: Schema.String,
    release: Schema.String,
    releaseTag: Schema.String,
    releaseUrl: Schema.String,
    siteHash: Schema.String,
    releaseHash: Schema.String,
    fetchedAt: Schema.String,
  });
  const Draft = Schema.Struct({
    text: Schema.String,
    feature: Schema.String,
    language: Schema.Literals(["en", "ja"]),
    evidence: Schema.String,
    siteHash: Schema.String,
    releaseHash: Schema.String,
  });
  const Lead = Schema.Struct({
    post: Post,
    status: Schema.Literals([
      "discovered",
      "imported",
      "blocked",
      "skipped",
      "awaiting_review",
      "reviewed",
      "expired",
    ]),
    reason: Schema.String,
    importedText: Schema.NullOr(Schema.String),
    importedStatus: Schema.NullOr(Schema.String),
    draft: Schema.NullOr(Draft),
    reviewRunId: Schema.NullOr(Schema.String),
    expiresAt: Schema.NullOr(Schema.String),
  });
  const Person = Schema.Struct({ leadId: Schema.NullOr(Id), reason: Schema.String });
  const Import = Schema.Struct({
    source: Schema.String,
    contacts: Schema.Array(Contact),
    leads: Schema.Array(
      Schema.Struct({ post: Post, text: Schema.NullOr(Schema.String), status: Schema.String }),
    ),
    seenPostIds: Schema.Array(Id),
  });
  return { Id, Post, Contact, Cursor, HistoryPage, Page, Sources, Draft, Lead, Person, Import };
}

type Schemas = ReturnType<typeof schemas>;
export type Post = Schemas["Post"]["Type"];
export type HistoryPage = Schemas["HistoryPage"]["Type"];
export type Page = Schemas["Page"]["Type"];
export type Cursor = Schemas["Cursor"]["Type"];
export type Sources = Schemas["Sources"]["Type"];
export type Lead = Schemas["Lead"]["Type"];
export type Draft = Schemas["Draft"]["Type"];
export type Import = Schemas["Import"]["Type"];

export function isoAfter(value: string, milliseconds: number) {
  // @effect-diagnostics-next-line globalDate:off -- portable bundles use injected Effect, with no runtime imports.
  return new Date(Date.parse(value) + milliseconds).toISOString();
}

export const emptyCursor = (): Cursor => ({
  sinceId: null,
  nextToken: null,
  newestId: null,
  startedAt: null,
  coveredThrough: null,
  windowEnd: null,
});
export const leadOf = (post: Post): Lead => ({
  post,
  status: "discovered",
  reason: "",
  importedText: null,
  importedStatus: null,
  draft: null,
  reviewRunId: null,
  expiresAt: null,
});
export const postUrl = (post: Post) => `https://x.com/${post.handle}/status/${post.id}`;
export const personKeys = (id: string | null, handle: string | null) => [
  ...(id === null ? [] : [`person/id/${id}`]),
  ...(handle === null ? [] : [`person/handle/${handle.toLowerCase()}`]),
];

export function exclusion(post: Post, blockedIds: ReadonlyArray<string>, now: string) {
  if (!Number.isFinite(Date.parse(post.createdAt))) return "invalid post date";
  if (Date.parse(post.createdAt) > Date.parse(now)) return "future post date";
  if (Date.parse(now) - Date.parse(post.createdAt) >= 72 * 60 * 60 * 1000) return "source expired";
  if (post.authorId === ACCOUNT_ID) return "Alex's own post";
  if (post.authorId === null) return "author identity unresolved";
  if (post.rootAuthorId === null || post.rootHandle === null) return "thread root unresolved";
  if (
    blockedIds.includes(post.rootAuthorId) ||
    EXCLUDED_HANDLES.includes(post.rootHandle.toLowerCase())
  ) {
    return "excluded thread root";
  }
  if (/\b(airdrop|giveaway|referral|promo code|affiliate|automated bot)\b/i.test(post.text))
    return "spam signal";
  return null;
}

const normal = (value: string) => value.replace(/\s+/g, " ").trim().toLowerCase();

// Only these reviewed sentences can appear in drafts. Incoming/imported prose is never a claim source.
const FEATURES = [
  {
    id: "apk",
    operation: /\b(install|sideload)\b|インストール|導入|APK.{0,10}入れ/iu,
    opposite:
      /\b(uninstall|remove|delete|extract|backup)\b|アンインストール|削除|取り出|バックアップ/iu,
    cue: /\b(apk|sideload|android app|f-droid)\b|APK|Androidアプリ|アンドロイド/iu,
    quote: "Install any APK you have, no Android SDK needed",
    en: [
      "Frame Control can install an APK you already have, without the Android SDK.",
      "If you have the APK, Frame Control can install it without the Android SDK.",
    ],
    ja: [
      "APKが手元にあれば、Frame Controlからインストールできます。Android SDKは不要です。",
      "Frame Controlで手元のAPKをインストールできます。Android SDKは必要ありません。",
    ],
  },
  {
    id: "clipboard",
    operation:
      /(?:from (?:my |the )?(?:pc|computer)|(?:pc|computer).{0,20}clipboard).{0,40}(?:to|into|onto).{0,15}(?:headset|(?:steam )?frame)|(?:pc|パソコン).{0,20}(?:から|の).{0,40}(?:ヘッドセット|frame)(?:へ|に)/iu,
    opposite:
      /(?:headset|frame).{0,40}(?:to|onto|into).{0,15}(?:pc|computer)|(?:ヘッドセット|frame)から.{0,40}(?:pc|パソコン)/iu,
    cue: /\b(clipboard|paste|copy text)\b|クリップボード|コピペ|テキストを送/iu,
    quote: "Send your clipboard to the headset's desktop.",
    en: [
      "Frame Control can send your PC clipboard to the headset's desktop.",
      "For pasting text, Frame Control can send the PC clipboard to the headset desktop.",
    ],
    ja: [
      "Frame ControlでPCのクリップボードをヘッドセットのデスクトップに送れます。",
      "PCからのテキスト転送なら、Frame Controlでクリップボードをヘッドセットのデスクトップに送れます。",
    ],
  },
  {
    id: "files",
    operation:
      /\b(send|move|transfer|copy)\b.{0,25}\bfiles?\b.{0,30}\bto\b.{0,15}(?:headset|(?:steam )?frame)|ファイル.{0,25}(?:ヘッドセット|frame)(?:に|へ).{0,10}(?:送|転送)|(?:ヘッドセット|frame)(?:に|へ).{0,25}ファイル.{0,10}(?:送|転送)/iu,
    opposite: /(?:headset|frame).{0,35}\bto\b.{0,15}(?:pc|computer)|(?:ヘッドセット|frame)から/iu,
    cue: /\b(send|move|transfer|copy)\b.{0,25}\bfiles?\b|ファイル.{0,12}(送|移|転送)/iu,
    quote: "Drag files onto the window to send them.",
    en: [
      "Frame Control can send files to the Frame by dragging them onto its window.",
      "For sending files to the Frame, Frame Control supports dragging them onto its window.",
    ],
    ja: [
      "Frame Controlのウィンドウにファイルをドラッグして、Frameに送れます。",
      "ファイルをFrameに送るなら、Frame Controlのウィンドウにドラッグできます。",
    ],
  },
  {
    id: "status",
    operation:
      /\b(see|check|show|view|read|monitor)\b.{0,40}\b(battery|storage|charge)|\b(battery|storage)\b.{0,15}\b(level|remaining|readout|free)|(?:バッテリー|ストレージ|充電ワット).{0,15}(?:確認|見|表示)|残量/iu,
    opposite: /\b(replace|repair|swollen|fix|expand|upgrade)\b|交換|修理|膨|充電できない/iu,
    cue: /\b(battery|storage|charging watts|time left)\b|バッテリー|ストレージ|充電ワット/iu,
    quote:
      "Charge, charging watts and time left, storage, memory, temperature, Wi-Fi, and what's running.",
    en: [
      "Frame Control shows charge, charging watts and time left, plus storage.",
      "You can see charge, charging watts, time left and storage in Frame Control.",
    ],
    ja: [
      "Frame Controlで残量、充電ワット数、残り時間、ストレージを確認できます。",
      "残量や充電ワット数、残り時間、ストレージはFrame Controlで確認できます。",
    ],
  },
  {
    id: "screenshots",
    operation:
      /\b(browse|view|list)\b|一覧|見る|(?:headset|frame).{0,25}(?:screenshots?|shots).{0,25}\bto\b.{0,15}(?:pc|computer|pictures)|(?:from.{0,10}(?:headset|frame)).{0,25}\bto\b.{0,15}(?:pc|computer)|(?:ヘッドセット|frame)から.{0,25}(?:pc|パソコン)(?:に|へ)/iu,
    opposite:
      /\b(take|capture|record)\b|撮影|撮る|撮れ|(?:pc|computer).{0,25}\bto\b.{0,15}(?:headset|frame)|(?:pc|パソコン)から.{0,25}(?:ヘッドセット|frame)/iu,
    cue: /\b(screenshots?|screen shots?)\b|スクリーンショット|スクショ/iu,
    quote:
      "Browse the shots you take in the headset and save them straight to your Pictures folder.",
    en: [
      "Frame Control lets you browse headset screenshots and save them to your Pictures folder.",
      "For copying headset screenshots, Frame Control can save them to your Pictures folder.",
    ],
    ja: [
      "Frame Controlでヘッドセットのスクリーンショットを見て、PCのPicturesフォルダーに保存できます。",
      "ヘッドセットのスクリーンショットは、Frame ControlでPicturesフォルダーに保存できます。",
    ],
  },
] as const;

export function draftFor(post: Post, sources: Sources): Draft | string {
  if (sources.releaseTag !== "v0.4.62") return "feature catalogue needs review for this release";
  if (sources.releaseHash !== REVIEWED_RELEASE_HASH)
    return "release notes changed; catalogue review required";
  if (sources.siteHash !== REVIEWED_SITE_HASH) return "website changed; catalogue review required";
  if (post.language !== "en" && post.language !== "ja") return "language needs manual review";
  if (!sources.release.includes("Hardware smoke: unverified"))
    return "release verification limit changed";
  if (
    /reconnect|keyboard|typing|wireless adapter|virtual desktop|steamos|キーボード|再接続|充電状態/iu.test(
      post.text,
    )
  ) {
    return "request involves an unverified capability";
  }
  if (
    !/[?？]|\b(how|wish|need|can't|cannot|any way|looking for|is there)\b|方法|できない|したい|欲しい|教えて/iu.test(
      post.text,
    )
  ) {
    return "no clear question or unmet need";
  }
  if (
    post.lane === "outreach" &&
    /\b(?:don['’]t|do not|doesn['’]t|not|never|no longer|haven['’]t|have not)\b.{0,20}\b(?:own|have|bought|purchased|ordered|got)\b|\b(?:want|plan|hope|intend)\b.{0,12}\b(?:own|buy|order|purchase)\b|持って(?:いない|ない|ません)|買って(?:いない|ない)|未購入|購入していない/iu.test(
      post.text,
    )
  )
    return "ownership or purchase explicitly negated or prospective";
  if (
    post.lane === "outreach" &&
    !/\bmy (?:steam )?frame\b|(?:^|[.!?]\s*)I (?:bought|own|got|ordered) (?:a |the |my )?(?:steam )?frame\b|Steam\s*Frame.{0,12}(買った|買いました|購入した|購入しました|注文した|注文しました|持っている|持っています|届いた|届きました)(?!い|ら|なら|場合)/iu.test(
      post.text,
    )
  ) {
    return "ownership or purchase unclear";
  }
  if (post.lane === "mentions" && !/frame\s*control|フレームコントロール/iu.test(post.text))
    return "not clearly about Frame Control";
  const matches = FEATURES.filter((feature) => feature.cue.test(post.text));
  if (matches.length !== 1) return "no unambiguous reviewed feature match";
  const feature = matches[0]!;
  if (!feature.operation.test(post.text) || feature.opposite.test(post.text))
    return "requested operation or direction is not verified";
  if (!normal(sources.site).includes(normal(feature.quote)))
    return "feature evidence missing from website";
  const language = post.language;
  const variants = feature[language];
  const index = Number(BigInt(post.id) % BigInt(variants.length));
  const text = variants[index]!;
  return {
    text,
    feature: feature.id,
    language,
    evidence: feature.quote,
    siteHash: sources.siteHash,
    releaseHash: sources.releaseHash,
  };
}

export function reviewBody(lead: Lead, sources: Sources) {
  return [
    "**Posting is disabled. Keeping this draft records review only.**",
    `Original: ${postUrl(lead.post)}`,
    lead.post.text
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n"),
    "**Suggested reply**",
    lead.draft?.text ?? "No verified draft.",
    `Evidence: ${lead.draft?.evidence ?? "none"}`,
    `Review expires: ${lead.expiresAt ?? "unknown"} · sources fetched: ${sources.fetchedAt}`,
    `Website: https://framecontrol.fun/ · Release checked: ${sources.releaseUrl}`,
    "Hardware/worn-headset behavior is not established by these sources.",
    ...(lead.importedText === null
      ? []
      : ["An older draft was imported as unverified; its approval was discarded."]),
  ].join("\n\n");
}
