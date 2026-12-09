import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const ChromeTabId = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
export type ChromeTabId = typeof ChromeTabId.Type;

const ChromeUrl = Schema.String.check(Schema.isTrimmed())
  .check(Schema.isNonEmpty())
  .check(Schema.isMaxLength(2048))
  .annotate({ description: "Absolute http(s) URL, or a bare host (https)." });

const ProfileTargetFields = {
  profile: Schema.optional(Schema.String.check(Schema.isMaxLength(320))).annotate({
    description:
      "Profile email or name from chrome_status. Required when several are connected: pick the one signed in to the account the task needs, or ask.",
  }),
};

const TabTargetFields = {
  ...ProfileTargetFields,
  tabId: Schema.optional(ChromeTabId).annotate({
    description: "Default: your last tab in that profile.",
  }),
};

/** Which browser profile a result came from, so agents always know whose Chrome they drive. */
export const ChromeProfile = Schema.Struct({
  profile: Schema.String,
  email: Schema.optional(Schema.String),
  browser: Schema.String,
});
export type ChromeProfile = typeof ChromeProfile.Type;

export const ChromeTab = Schema.Struct({
  tabId: ChromeTabId,
  url: Schema.String,
  title: Schema.String,
  active: Schema.Boolean,
  loading: Schema.Boolean,
});
export type ChromeTab = typeof ChromeTab.Type;

export const ChromeTabResult = Schema.Struct({ ...ChromeTab.fields, ...ChromeProfile.fields });
export type ChromeTabResult = typeof ChromeTabResult.Type;

/** A download a T3 Code tab started, so agents can find the file it saved. */
export const ChromeDownload = Schema.Struct({
  id: Schema.Int,
  url: Schema.String,
  /** Absolute path on this computer; empty until Chrome picks it. */
  filename: Schema.String,
  state: Schema.Literals(["in_progress", "interrupted", "complete"]),
  bytes: Schema.Number,
  error: Schema.optional(Schema.String),
});
export type ChromeDownload = typeof ChromeDownload.Type;

export const ChromeProfileStatus = Schema.Struct({
  ...ChromeProfile.fields,
  extensionVersion: Schema.String,
  currentTabId: Schema.optional(ChromeTabId),
  tabs: Schema.Array(ChromeTab),
  /** With `openTabs`: the user's other web tabs, title and URL only, which chrome_claim can take. */
  otherTabs: Schema.optional(Schema.Array(ChromeTab)),
  downloads: Schema.optional(Schema.Array(ChromeDownload)),
});
export type ChromeProfileStatus = typeof ChromeProfileStatus.Type;

export const ChromeStatus = Schema.Struct({
  connected: Schema.Boolean,
  profiles: Schema.Array(ChromeProfileStatus),
});
export type ChromeStatus = typeof ChromeStatus.Type;

export const ChromeStatusInput = Schema.Struct({
  ...ProfileTargetFields,
  openTabs: Schema.optional(
    Schema.Boolean.annotate({
      description: "Also list the user's other open tabs (title and URL), to claim one.",
    }),
  ),
});
export type ChromeStatusInput = typeof ChromeStatusInput.Type;

export const ChromeOpenInput = Schema.Struct({
  ...ProfileTargetFields,
  url: ChromeUrl,
  active: Schema.optional(
    Schema.Boolean.annotate({ description: "Focus the tab. Default false (opens behind)." }),
  ),
  group: Schema.optional(Schema.String.check(Schema.isMaxLength(80))).annotate({
    description: "Short name for your chat's tab group. Default: the chat's title.",
  }),
});
export type ChromeOpenInput = typeof ChromeOpenInput.Type;

export const ChromeNavigateInput = Schema.Struct({
  ...TabTargetFields,
  url: Schema.optional(ChromeUrl),
  go: Schema.optional(Schema.Literals(["back", "forward", "reload"])).annotate({
    description: "Instead of url: back, forward or reload (reload drops unsaved input).",
  }),
});
export type ChromeNavigateInput = typeof ChromeNavigateInput.Type;

export const ChromeTabTargetInput = Schema.Struct(TabTargetFields);

export const ChromeClaimInput = Schema.Struct({
  ...ProfileTargetFields,
  tabId: ChromeTabId.annotate({ description: "A tab from chrome_status otherTabs." }),
});
export type ChromeClaimInput = typeof ChromeClaimInput.Type;
export type ChromeTabTargetInput = typeof ChromeTabTargetInput.Type;

export const ChromeSnapshotInput = Schema.Struct({
  ...TabTargetFields,
  mode: Schema.optional(Schema.Literals(["tree", "screenshot", "both"])).annotate({
    description: "Default tree. screenshot or both only when you need pixels.",
  }),
  full: Schema.optional(
    Schema.Boolean.annotate({ description: "The whole tree, not changes since your last read." }),
  ),
});
export type ChromeSnapshotInput = typeof ChromeSnapshotInput.Type;

export const ChromeScreenshot = Schema.Struct({
  mimeType: Schema.Literal("image/png"),
  data: Schema.String,
  width: Schema.Int,
  height: Schema.Int,
});
export type ChromeScreenshot = typeof ChromeScreenshot.Type;

/** A JavaScript dialog open in a tab; while it shows, the page answers nothing else. */
export const ChromeDialog = Schema.Struct({
  type: Schema.Literals(["alert", "confirm", "prompt", "beforeunload"]),
  message: Schema.String,
  defaultPrompt: Schema.optional(Schema.String),
});
export type ChromeDialog = typeof ChromeDialog.Type;

const ChromeDialogField = {
  dialog: Schema.optional(ChromeDialog).annotate({
    description: "An open alert/confirm/prompt; answer it with chrome_act action dialog.",
  }),
};

const ChromeTreeFields = {
  tree: Schema.optional(
    Schema.String.annotate({
      description:
        "Accessibility tree; after your first read of a tab, only what changed since your last read.",
    }),
  ),
  truncated: Schema.optional(Schema.Boolean),
};

export const ChromeSnapshot = Schema.Struct({
  tabId: ChromeTabId,
  url: Schema.String,
  title: Schema.String,
  ...ChromeTreeFields,
  screenshot: Schema.optional(ChromeScreenshot),
  ...ChromeDialogField,
});
export type ChromeSnapshot = typeof ChromeSnapshot.Type;

export const ChromeSnapshotResult = Schema.Struct({
  ...ChromeSnapshot.fields,
  ...ChromeProfile.fields,
});
export type ChromeSnapshotResult = typeof ChromeSnapshotResult.Type;

/** What the extension reads of a tab: the whole tree, which the server shows as the agent's view. */
export interface ChromePageRead {
  readonly tabId: ChromeTabId;
  readonly url: string;
  readonly title: string;
  /** Changes when the tab loads a new document, which resets diffs. */
  readonly document: string;
  readonly tree?: string;
  readonly truncated?: boolean;
  readonly screenshot?: ChromeScreenshot;
  readonly dialog?: ChromeDialog;
}

const LocalPath = Schema.String.check(Schema.isNonEmpty()).check(Schema.isMaxLength(4096));
const ShortText = Schema.String.check(Schema.isMaxLength(200));

export const ChromeActionKind = Schema.Literals([
  "click",
  "hover",
  "type",
  "setValue",
  "select",
  "press",
  "scroll",
  "selectText",
  "secondary",
  "upload",
  "paste",
  "dialog",
]);
export type ChromeActionKind = typeof ChromeActionKind.Type;

/** One flat shape for every action, advertised as is; ChromeActInputStrict checks each. */
export const ChromeAction = Schema.Struct({
  action: ChromeActionKind,
  ref: Schema.optional(Schema.String.check(Schema.isNonEmpty()).check(Schema.isMaxLength(64))),
  x: Schema.optional(Schema.Finite),
  y: Schema.optional(Schema.Finite),
  button: Schema.optional(Schema.Literals(["left", "right", "middle"])),
  clickCount: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 }))),
  key: Schema.optional(Schema.String.check(Schema.isNonEmpty()).check(Schema.isMaxLength(64))),
  duration: Schema.optional(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 30 }))),
  text: Schema.optional(Schema.String.check(Schema.isMaxLength(20_000))),
  values: Schema.optional(Schema.Array(Schema.String).check(Schema.isMaxLength(100))),
  direction: Schema.optional(Schema.Literals(["up", "down", "left", "right"])),
  amount: Schema.optional(Schema.Number.check(Schema.isBetween({ minimum: 0.1, maximum: 50 }))),
  prefix: Schema.optional(ShortText),
  suffix: Schema.optional(ShortText),
  cursor: Schema.optional(Schema.Literals(["before", "after"])),
  name: Schema.optional(Schema.String.check(Schema.isNonEmpty()).check(Schema.isMaxLength(64))),
  files: Schema.optional(
    Schema.Array(LocalPath).check(Schema.isMinLength(1)).check(Schema.isMaxLength(10)),
  ),
  html: Schema.optional(Schema.String.check(Schema.isMaxLength(200_000))),
  imagePath: Schema.optional(LocalPath),
  accept: Schema.optional(Schema.Boolean),
});
export type ChromeAction = typeof ChromeAction.Type;

export const ChromeActInput = Schema.Struct({
  ...TabTargetFields,
  actions: Schema.Array(ChromeAction).check(Schema.isMinLength(1)).check(Schema.isMaxLength(20)),
  snapshot: Schema.optional(
    Schema.Boolean.annotate({ description: "Default true: return the tree's changes." }),
  ),
});
export type ChromeActInput = typeof ChromeActInput.Type;

const oneTarget = (action: ChromeAction) =>
  (action.ref === undefined) !== (action.x === undefined) || "Provide exactly one of ref or x/y.";

/** Why one action cannot run, or true. */
const checkChromeAction = (action: ChromeAction): true | string => {
  if ((action.x === undefined) !== (action.y === undefined)) {
    return "Coordinates require both x and y.";
  }
  switch (action.action) {
    case "click":
    case "hover":
      return oneTarget(action);
    case "type":
      return (action.text !== undefined && action.x === undefined) || "type needs text.";
    case "setValue":
      return (
        (action.ref !== undefined && action.text !== undefined) || "setValue needs ref and text."
      );
    case "select":
      return (
        (action.ref !== undefined && action.values !== undefined) || "select needs ref and values."
      );
    case "press":
      return (action.key !== undefined && action.x === undefined) || "press needs key.";
    case "scroll":
      return action.direction !== undefined || "scroll needs direction.";
    case "selectText":
      return (
        (action.ref !== undefined && action.text !== undefined && action.text !== "") ||
        "selectText needs ref and text."
      );
    case "secondary":
      return (
        (action.ref !== undefined && action.name !== undefined) || "secondary needs ref and name."
      );
    case "upload":
      return (
        (action.ref !== undefined && action.files !== undefined && action.x === undefined) ||
        "upload needs ref and files."
      );
    case "paste":
      return (
        ([action.text, action.html, action.imagePath].filter((value) => value !== undefined)
          .length === 1 &&
          action.x === undefined) ||
        "paste needs exactly one of text, html or imagePath, and ref or nothing."
      );
    case "dialog":
      return (
        (action.accept !== undefined && action.ref === undefined && action.x === undefined) ||
        "dialog needs accept (and text for a prompt)."
      );
  }
};

/** The server decodes with this; a failing action is named by its position. */
export const ChromeActInputStrict = ChromeActInput.check(
  Schema.makeFilter((input) => {
    for (const [index, action] of input.actions.entries()) {
      const verdict = checkChromeAction(action);
      if (verdict !== true) return `actions[${index}] (${action.action}): ${verdict}`;
    }
    return true;
  }),
);

export const ChromeActOutcome = Schema.Struct({
  /** Index of the action in `actions`. */
  action: Schema.Int,
  selected: Schema.optional(Schema.Array(Schema.String)),
  /** How an upload or paste reached the page: "file_input"/"drop", or "page"/"inserted"/"ignored". */
  via: Schema.optional(Schema.String),
});
export type ChromeActOutcome = typeof ChromeActOutcome.Type;

const ChromeMovedToField = {
  movedTo: Schema.optional(Schema.String).annotate({
    description:
      "The tab went to this site mid-batch and was not read; chrome_snapshot reads it once the site is allowed.",
  }),
};

export const ChromeActResult = Schema.Struct({
  results: Schema.optional(Schema.Array(ChromeActOutcome)),
  url: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  ...ChromeTreeFields,
  ...ChromeDialogField,
  ...ChromeMovedToField,
  ...ChromeProfile.fields,
});
export type ChromeActResult = typeof ChromeActResult.Type;

/** What the extension answers an act with: outcomes, and the page after it settled. */
export interface ChromeActRead {
  readonly results?: ReadonlyArray<ChromeActOutcome>;
  readonly page?: ChromePageRead;
  /** A dialog the actions opened; the batch stops there and the page is not read. */
  readonly dialog?: ChromeDialog;
  /** The origin the tab went to that the request did not allow; the batch stopped there. */
  readonly movedTo?: string;
}

/** What the extension says of a tab before the server lets a chat use it: never its contents. */
export interface ChromeTabInspection {
  readonly tabId: ChromeTabId;
  readonly url: string;
  readonly title: string;
  /** The chat may use it: in its tab group, or shared with every chat. */
  readonly mayUse: boolean;
  /** The origin the tab had when the user shared it, which counts as allowing that site. */
  readonly sharedOrigin?: string;
}

export const ChromeEvaluateInput = Schema.Struct({
  ...TabTargetFields,
  expression: Schema.String.check(Schema.isTrimmed())
    .check(Schema.isNonEmpty())
    .check(Schema.isMaxLength(64_000)),
  awaitPromise: Schema.optional(Schema.Boolean.annotate({ description: "Default true." })),
});
export type ChromeEvaluateInput = typeof ChromeEvaluateInput.Type;

export const ChromeEvaluateResult = Schema.Struct({
  value: Schema.Unknown.annotate({
    description: "The JSON-serializable value the expression produced, or null.",
  }),
  ...ChromeProfile.fields,
});

export const ChromeCloseResult = Schema.Struct({ closed: ChromeTabId, ...ChromeProfile.fields });

export const ChromeExtensionOperation = Schema.Literals([
  "status",
  "open",
  "navigate",
  "snapshot",
  "act",
  "evaluate",
  "close",
  "release",
  "inspect",
  "claim",
]);
export type ChromeExtensionOperation = typeof ChromeExtensionOperation.Type;

export const ChromeExtensionErrorReason = Schema.Literals([
  "not_connected",
  "disconnected",
  "timeout",
  "no_tab",
  "tab_not_allowed",
  "tab_not_found",
  "stale_ref",
  "profile_ambiguous",
  "profile_not_found",
  "stopped",
  "site_blocked",
  "site_declined",
  "site_not_allowed",
  "approval_unconfirmed",
  "approval_unavailable",
  "failed",
]);
export type ChromeExtensionErrorReason = typeof ChromeExtensionErrorReason.Type;

export class ChromeExtensionError extends Schema.TaggedError<ChromeExtensionError>()(
  "ChromeExtensionError",
  {
    operation: ChromeExtensionOperation,
    reason: ChromeExtensionErrorReason,
    detail: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "not_connected":
        return "The T3 Code Chrome extension is not connected. Ask the user to pair it in Settings → Browser → Chrome extension, then retry.";
      case "disconnected":
        return "The Chrome extension disconnected before answering. Check chrome_status before retrying; the action may have run.";
      case "timeout":
        return "Chrome did not answer in time. The action may have run; check with chrome_snapshot before retrying.";
      case "no_tab":
        return "No Chrome tab for this thread yet. Call chrome_open, or pass a tabId from chrome_status.";
      case "tab_not_allowed":
        return "That tab is not in this chat's tab group. Agents may use only tabs their chat opened or the user shared with it. Ask the user to share it from the extension.";
      case "tab_not_found":
        return "That Chrome tab no longer exists. Call chrome_status for current tabs.";
      case "stale_ref":
        return `${this.detail ? `${this.detail}: t` : "T"}hat ref is not on the page any more. Use a ref from your latest tree, or read the tab again.`;
      case "profile_ambiguous":
        return `Several Chrome profiles are connected: ${this.detail ?? "see chrome_status"}. Pass \`profile\` to choose one.`;
      case "profile_not_found":
        return `No connected Chrome profile matches. Connected: ${this.detail ?? "none"}.`;
      case "stopped":
        return "The user stopped agents. Do not continue unless they ask.";
      case "site_blocked":
        return `The user blocked ${this.detail ?? "this site"} for agents. Do not use it.`;
      case "site_declined":
        return `The user declined ${this.detail ?? "this site"}. Do not retry unless they ask.`;
      case "site_not_allowed":
        return `The tab moved to ${this.detail ?? "another site"} mid-request. Read it again with chrome_snapshot; the user may be asked to allow it.`;
      case "approval_unconfirmed":
        return `The user's approval of ${this.detail ?? "this site"} could not be confirmed. Ask them to try again.`;
      case "approval_unavailable":
        return `${this.detail ?? "This site"} needs the user's approval, which this agent cannot ask for. Ask the user to always allow it in Settings → Browser → Chrome extension, then retry.`;
      case "failed":
        return this.detail ? `Chrome: ${this.detail}` : "The Chrome action failed.";
    }
  }
}

export const ChromeNativeHostStatus = Schema.Struct({
  supported: Schema.Boolean,
  disabled: Schema.Boolean,
  browsers: Schema.Array(Schema.String),
});
export type ChromeNativeHostStatus = typeof ChromeNativeHostStatus.Type;

export const ChromeConnectedProfile = Schema.Struct({
  ...ChromeProfile.fields,
  extensionVersion: Schema.String,
  /** Present only when the browser was started with an explicit --user-data-dir. */
  userDataDir: Schema.optional(Schema.String),
});
export type ChromeConnectedProfile = typeof ChromeConnectedProfile.Type;

export const ChromeExtensionSetupStatus = Schema.Struct({
  connected: Schema.Boolean,
  extensionVersion: Schema.NullOr(Schema.String),
  profiles: Schema.Array(ChromeConnectedProfile).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  nativeHost: ChromeNativeHostStatus,
});
export type ChromeExtensionSetupStatus = typeof ChromeExtensionSetupStatus.Type;

export const ChromeNativeHostSetupInput = Schema.Struct({
  action: Schema.Literals(["repair", "remove"]),
});

export const ChromeExtensionCloseReason = Schema.Literals(["rejected", "unsupported"]);
export type ChromeExtensionCloseReason = typeof ChromeExtensionCloseReason.Type;

const ProfileLabel = Schema.String.check(Schema.isMaxLength(80));
const ProfileEmail = Schema.String.check(Schema.isMaxLength(320));

/**
 * Frames the native host relays from the extension. The host adds `secret` to `hello`, and
 * `host` with what it learned from the browser process that started it.
 */
export const ChromeExtensionClientFrame = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("hello"),
    secret: Schema.String.check(Schema.isMaxLength(256)),
    protocol: Schema.Int,
    version: Schema.String.check(Schema.isMaxLength(64)),
    browser: Schema.optional(
      Schema.Struct({
        name: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
        version: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
      }),
    ),
    profile: Schema.optional(
      Schema.Struct({
        key: Schema.String.check(Schema.isNonEmpty()).check(Schema.isMaxLength(64)),
        label: Schema.optional(ProfileLabel),
        email: Schema.optional(ProfileEmail),
      }),
    ),
    host: Schema.optional(
      Schema.Struct({
        app: Schema.optional(Schema.String.check(Schema.isMaxLength(128))),
        userDataDir: Schema.optional(Schema.String.check(Schema.isMaxLength(1024))),
      }),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("profile"),
    label: Schema.optional(ProfileLabel),
    email: Schema.optional(ProfileEmail),
  }),
  Schema.Struct({
    type: Schema.Literal("response"),
    id: Schema.String,
    ok: Schema.Literal(true),
    result: Schema.Unknown,
  }),
  Schema.Struct({
    type: Schema.Literal("response"),
    id: Schema.String,
    ok: Schema.Literal(false),
    reason: ChromeExtensionErrorReason,
    detail: Schema.optional(Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal("ping") }),
]);
export type ChromeExtensionClientFrame = typeof ChromeExtensionClientFrame.Type;

export type ChromeExtensionServerFrame =
  | { readonly type: "ready" }
  | { readonly type: "pong" }
  | { readonly type: "closed"; readonly reason: ChromeExtensionCloseReason }
  | {
      readonly type: "request";
      readonly id: string;
      readonly operation: ChromeExtensionOperation;
      readonly input: unknown;
      readonly timeoutMs: number;
    }
  /** The server stopped waiting for `id` (a stop, a timeout); the extension ends it between steps. */
  | { readonly type: "cancel"; readonly id: string }
  /** One base64 piece of a file a later request names by `id`; Chrome caps host messages at 1 MB. */
  | {
      readonly type: "blob";
      readonly id: string;
      readonly index: number;
      readonly last: boolean;
      readonly data: string;
    };

/** What the native host itself tells the extension, beside the frames it relays. */
export type ChromeNativeHostFrame =
  | { readonly type: "host"; readonly state: "server_not_running" | "unsupported_origin" }
  /** The build T3 Code bundles; an extension running another reloads into it. */
  | { readonly type: "bundle"; readonly build: string };

/** The chat every request acts for; a subagent's requests name its parent chat. */
export interface ChromeRequestThread {
  readonly id: string;
  readonly title: string;
}
