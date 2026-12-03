// @effect-diagnostics globalDate:off - Pure view helpers format the App's set-up day for React render.
import {
  formatKinWhen,
  KinConnectionKey,
  type KinGitHubAgents,
  type KinGitHubAppAccount,
  type KinGitHubAppCreateStart,
  type KinGitHubAppDisconnected,
  type KinGitHubAppLooked,
  type KinGitHubHookAllowed,
  type KinGitHubAppReposResult,
  type KinGitHubAppReposSetInput,
  type KinGitHubBranchGuard,
  type KinGitHubConnectInput,
  type KinGitHubGuardSetInput,
  type KinGitHubGuardSetResult,
  type KinGitHubInput,
  type KinGitHubRepo,
  type KinGitHubRepos,
  type KinGitHubRepoSetInput,
  type KinGitHubStatus,
  type KinGitHubWatch,
  type KinOrgId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";

import { squashAtomCommandFailure, type AtomCommandResult } from "../state/runtime.ts";
import { kinFailureText } from "./kinAnswers.ts";
import { KIN_KEY_KEPT, type KinConnectionTone } from "./kinConnections.ts";
import { kinCount } from "./kinCount.ts";

/**
 * Settings → Connections → GitHub: the owner's own GitHub login on his Kin's computer. Web and
 * mobile draw what this returns.
 */
export const KIN_GITHUB_COPY = {
  title: "GitHub",
  intro:
    "Your own GitHub login. Avalon Flow watches your repositories with it, and agents can clone, push and open pull requests wherever your account can.",
  purpose: "Your GitHub login, and who agents work as there.",
  open: "Open",
  accountTitle: "Your account",
  disconnectRow: "Disconnect GitHub",
  disconnectRowDetail: "Agents stop working on GitHub as you.",
  connect: "Connect",
  reconnect: "Reconnect",
  disconnect: "Disconnect",
  sheetTitle: "Connect GitHub",
  getCode: "Get a code",
  gettingCode: "Getting a code…",
  enterCode: "Enter this code on GitHub",
  copy: "Copy code",
  copied: "Copied",
  openGitHub: "Open GitHub",
  codeHint:
    "Sign in as yourself, enter the code and tap Authorize. If GitHub asks about an organization, grant it there. This updates by itself when you're done.",
  waiting: "Waiting for you on GitHub…",
  cancel: "Cancel",
  done: "Done",
  tokenInstead: "Use a token instead",
  codeInstead: "Sign in with a code instead",
  tokenLabel: "Personal access token (classic)",
  tokenPlaceholder: "ghp_…",
  tokenHint: `Make one in GitHub under Settings → Developer settings → Tokens (classic), with repo, read:org and workflow. ${KIN_KEY_KEPT}`,
  tokenConnect: "Connect with token",
  connecting: "Connecting…",
  disconnectTitle: "Disconnect GitHub?",
  disconnectDetail: (login: string) =>
    `Agents stop acting as ${login}. To end it on GitHub too, revoke GitHub CLI under Settings → Applications.`,
  revokeUrl: "https://github.com/settings/applications",
  revokeLabel: "Authorized apps on GitHub",
  loadFailed: "Couldn't load your GitHub connection",
} as const;

const makeKey = Schema.decodeSync(KinConnectionKey);

export interface KinGitHubRow {
  /** The connected login, or what the row is before there is one. */
  readonly title: string;
  readonly tone: KinConnectionTone;
  readonly label: string;
  readonly detail: string;
  /** What the row's button does: open the Connect sheet, or disconnect. */
  readonly action: "connect" | "reconnect" | "disconnect" | "waiting";
}

/** "invented-co and side-project", "a, b and 3 more". */
const orgList = (orgs: ReadonlyArray<string>) => {
  if (orgs.length <= 1) return orgs.join("");
  if (orgs.length <= 3) return `${orgs.slice(0, -1).join(", ")} and ${orgs.at(-1)}`;
  return `${orgs.slice(0, 2).join(", ")} and ${orgs.length - 2} more`;
};

/** The GitHub row's one line on Connections: what it reaches, or what's in the way. */
export function kinGitHubRowDetail(status: KinGitHubStatus): string {
  const account = status.account;
  if (status.signIn !== null) return KIN_GITHUB_COPY.waiting;
  if (account === null)
    return status.failed ?? "Agents work in your repositories once you connect.";
  if (account.problem !== null) return account.problem;
  return account.orgs.length === 0 ? "Your own repositories" : `Reaches ${orgList(account.orgs)}`;
}

/** The GitHub row on the Connections list. */
export function kinGitHubRow(status: KinGitHubStatus): KinGitHubRow {
  return { title: status.account?.login ?? "Your GitHub account", ...rowState(status) };
}

function rowState(status: KinGitHubStatus): Omit<KinGitHubRow, "title"> {
  const account = status.account;
  if (status.signIn !== null)
    return {
      tone: "attention",
      label: "Signing in",
      detail: KIN_GITHUB_COPY.waiting,
      action: "waiting",
    };
  if (account === null)
    return {
      tone: "muted",
      label: "Not connected",
      detail: status.failed ?? KIN_GITHUB_COPY.intro,
      action: "connect",
    };
  if (account.problem !== null)
    return {
      tone: "error",
      label: "Needs reconnecting",
      detail: account.problem,
      action: "reconnect",
    };
  return {
    tone: "ok",
    label: "Connected",
    detail:
      account.orgs.length === 0
        ? `Connected as ${account.login}.`
        : `Connected as ${account.login}. Reaches ${orgList(account.orgs)}.`,
    action: "disconnect",
  };
}

/** What the Connect sheet shows now: the first step, the code to enter, or that it's done. */
export type KinGitHubSheet =
  | { readonly step: "start"; readonly failed: string | null }
  | { readonly step: "code"; readonly code: string; readonly url: string }
  | { readonly step: "done"; readonly detail: string };

export function kinGitHubSheet(status: KinGitHubStatus | null): KinGitHubSheet {
  if (status?.signIn != null)
    return { step: "code", code: status.signIn.code, url: status.signIn.url };
  if (status?.account != null && status.account.problem === null)
    return { step: "done", detail: kinGitHubRow(status).detail };
  return { step: "start", failed: status?.failed ?? null };
}

type Sent<A> = Promise<AtomCommandResult<A, unknown>>;
type Outcome =
  | { readonly ok: true; readonly value: KinGitHubStatus }
  | { readonly ok: false; readonly problem: string };

const settle = async (sent: Sent<KinGitHubStatus>, doing: string): Promise<Outcome> => {
  const result = await sent;
  return AsyncResult.isSuccess(result)
    ? { ok: true, value: result.value }
    : {
        ok: false,
        problem: kinFailureText(squashAtomCommandFailure(result), `Couldn't ${doing}.`, {
          device: `This device isn't allowed to ${doing}.`,
        }),
      };
};

const answer = async <A>(sent: Sent<A>, doing: string) => {
  const result = await sent;
  return AsyncResult.isSuccess(result)
    ? ({ ok: true, value: result.value } as const)
    : ({
        ok: false,
        problem: kinFailureText(squashAtomCommandFailure(result), `Couldn't ${doing}.`, {
          device: `This device isn't allowed to ${doing}.`,
        }),
      } as const);
};

/** Asks Kin to look at its App on GitHub now, as after the owner changed it there. */
export function createKinGitHubLookActions(options: {
  readonly orgId: KinOrgId;
  readonly look: (input: KinGitHubInput) => Sent<KinGitHubAppLooked>;
  readonly refresh: () => void;
}) {
  return {
    /** What to say after the press: null once Kin asked GitHub again. */
    look: async () => {
      const outcome = await answer(options.look({ orgId: options.orgId }), "check the App again");
      options.refresh();
      return outcome.ok
        ? outcome.value.looked
          ? null
          : KIN_GITHUB_AGENTS_COPY.lookedRecently
        : outcome.problem;
    },
  };
}

/** The owner's yes to Kin setting the webhook of a GitHub App it didn't make. */
export function createKinGitHubHookActions(options: {
  readonly orgId: KinOrgId;
  readonly allow: (input: KinGitHubInput) => Sent<KinGitHubHookAllowed>;
  readonly refresh: () => void;
}) {
  return {
    allow: async () => {
      const outcome = await answer(options.allow({ orgId: options.orgId }), "set up the webhook");
      options.refresh();
      return outcome;
    },
  };
}

/** Starting and ending Kin's own GitHub App, each answered in plain words. */
export function createKinGitHubAppSetupActions(options: {
  readonly orgId: KinOrgId;
  readonly create: (input: KinGitHubInput) => Sent<KinGitHubAppCreateStart>;
  readonly disconnect: (input: KinGitHubInput) => Sent<KinGitHubAppDisconnected>;
  readonly refresh: () => void;
}) {
  return {
    start: () => answer(options.create({ orgId: options.orgId }), "start making the App"),
    disconnect: async () => {
      const outcome = await answer(
        options.disconnect({ orgId: options.orgId }),
        "disconnect the App",
      );
      options.refresh();
      return outcome;
    },
  };
}

/** Where the owner's browser goes to make the App: Kin's page, with the name he chose. */
export const kinGitHubAppCreatePath = (start: KinGitHubAppCreateStart, name: string) =>
  `${start.path}&name=${encodeURIComponent(name.trim() === "" ? start.name : name.trim())}`;

/** The owner's GitHub changes, each answered in plain words. */
export function createKinGitHubActions(options: {
  readonly orgId: KinOrgId;
  readonly start: (input: KinGitHubConnectInput) => Sent<KinGitHubStatus>;
  readonly cancel: (input: KinGitHubInput) => Sent<KinGitHubStatus>;
  readonly disconnect: (input: KinGitHubInput) => Sent<KinGitHubStatus>;
  readonly refresh: () => void;
}) {
  const { orgId } = options;
  const after = async (sent: Sent<KinGitHubStatus>, doing: string) => {
    const outcome = await settle(sent, doing);
    options.refresh();
    return outcome;
  };
  return {
    getCode: () => after(options.start({ orgId }), "start signing in to GitHub"),
    connectWithToken: async (typed: string): Promise<Outcome> => {
      const token = typed.trim();
      if (token === "") return { ok: false, problem: "Paste the token to connect." };
      return after(options.start({ orgId, token: makeKey(token) }), "connect GitHub");
    },
    cancel: () => after(options.cancel({ orgId }), "cancel signing in"),
    disconnect: () => after(options.disconnect({ orgId }), "disconnect GitHub"),
  };
}

/** What Kin watches on GitHub with that login, under the GitHub row. */
export const KIN_GITHUB_WATCH_COPY = {
  reposTitle: "Repos Avalon Flow watches",
  reposHint:
    "An agent starts on its own when a teammate opens a pull request here, starts a comment with /avalon or an agent's name, or adds the avalon label to an issue or pull request. It also comments once on each new issue, from anyone: what it found in the code and what it suggests, without starting work. Turn a repo off to leave it alone.",
  watchEverything: "Watch every repo",
  noRepos: "No repos yet. Avalon Flow lists yours and your organisations' after its first look.",
  mentions: "Your @-mention calls an agent",
  triageOff: "New issues get no reply",
  stopTriage: "Stop replying to new issues",
  startTriage: "Reply to new issues",
  fork: "Fork",
  showRepos: (count: number) => `Show repos (${count})`,
  hideRepos: "Hide repos",
  loadFailed: "Couldn't load the repo list",
  asApp: "As the App",
  asYou: "As you",
} as const;

/** "just now", "4 min ago", "3 h ago", "2 d ago": how Kin says when it last checked something. */
const kinAgo = (at: number, now: number) => {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)} h ago`;
  return `${Math.round(seconds / 86_400)} d ago`;
};

/** "Watching: 4 repos · last checked 20 s ago · 3 things handled today". */
export function kinGitHubWatchLine(watch: KinGitHubWatch, now: number): string {
  return [
    `Watching: ${kinCount(watch.repos, "repo")}`,
    watch.checkedAt === null ? "not checked yet" : `last checked ${kinAgo(watch.checkedAt, now)}`,
    `${kinCount(watch.handledToday, "thing")} handled today`,
  ].join(" · ");
}

/** A repo switch, answered in plain words; `repo` null watches every repo again. */
export function createKinGitHubRepoActions(options: {
  readonly orgId: KinOrgId;
  readonly set: (input: KinGitHubRepoSetInput) => Sent<KinGitHubRepos>;
  readonly refresh: () => void;
}) {
  const run = async (input: Omit<KinGitHubRepoSetInput, "orgId">) => {
    const result = await options.set({ orgId: options.orgId, ...input });
    options.refresh();
    return AsyncResult.isSuccess(result)
      ? ({ ok: true } as const)
      : ({
          ok: false,
          problem: kinFailureText(squashAtomCommandFailure(result), "Couldn't change that repo.", {
            device: "This device isn't allowed to change which repos Avalon Flow watches.",
          }),
        } as const);
  };
  return {
    watch: (repo: KinGitHubRepo, watched: boolean) => run({ repo: repo.repo, watched }),
    mentions: (repo: KinGitHubRepo, mentions: boolean) => run({ repo: repo.repo, mentions }),
    triage: (repo: KinGitHubRepo, triage: boolean) => run({ repo: repo.repo, triage }),
    everything: () => run({ repo: null }),
  };
}

/** Note on a watched repo when new-issue replies are off; null otherwise. */
export const kinGitHubTriageLine = (
  repo: Pick<KinGitHubRepo, "watched" | "triage">,
): string | null =>
  repo.watched && repo.triage === false ? KIN_GITHUB_WATCH_COPY.triageOff : null;

/** The one button a repo's row offers for new-issue replies, if any. */
export const kinGitHubTriageAction = (
  repo: Pick<KinGitHubRepo, "watched" | "triage">,
  canChange: boolean,
) =>
  !canChange || !repo.watched || repo.triage === undefined
    ? null
    : repo.triage
      ? ("stop" as const)
      : ("start" as const);

/** Watched repos whose main branch Kin's App can reach, what protecting does, and the owner's switch. */
export const KIN_GITHUB_GUARD_COPY = {
  open: (count: number) =>
    count === 1
      ? "1 watched repo has a main branch that isn't closed to Avalon Flow's App."
      : `${count} watched repos have main branches that aren't closed to Avalon Flow's App.`,
  truth:
    "Protecting it stops Avalon Flow's App changing the branch, on repos the App is on now or gets later. You still merge and push as today, and so does an agent working as you: only Avalon Flow's guard on its tools stops it.",
  protect: "Protect",
  protectAll: "Protect all",
  remove: "Remove Avalon Flow's protection",
} as const;

/**
 * A watched repo's main branch on its row: open (to the App where it is on the repo), open once a
 * review approves, protected and by whom, or why Kin can't tell. Null for a repo Kin doesn't watch, which it never reads.
 */
export function kinGitHubGuardLine(
  repo: Pick<KinGitHubRepo, "watched" | "agentsAs" | "guard">,
): string | null {
  if (!repo.watched) return null;
  const guard = repo.guard;
  if (guard === undefined) return "Main branch not checked yet";
  const branch = guard.branch;
  if (guard.state === "protected")
    return guard.byKin ? `Avalon Flow protects ${branch}` : `Your rules protect ${branch}`;
  if (guard.state === "open" && guard.needsReview === true)
    return repo.agentsAs === "app"
      ? `${branch} needs a review, but Avalon Flow's App can merge once approved`
      : `${branch} needs a review; the App isn't on this repo`;
  if (guard.state === "open")
    return repo.agentsAs === "app"
      ? `${branch} unprotected: Avalon Flow's App can change it`
      : `${branch} unprotected; the App isn't on this repo`;
  switch (guard.problem) {
    case "plan":
      return `GitHub's plan offers no protection for ${branch} here`;
    case "no_admin":
      return `${branch} protection unknown: it takes admin on this repo`;
    case "no_access":
      return `${branch} protection unknown: GitHub hides its rules from your login`;
    case "no_branch":
      return `No ${branch} branch yet: the repo is empty`;
    case "unreachable":
      return `${branch} protection unknown: Avalon Flow couldn't reach GitHub`;
    default:
      return `${branch} protection unknown: GitHub didn't say`;
  }
}

/** The one button a repo's row offers for its protection, if any. */
export const kinGitHubGuardAction = (guard: KinGitHubBranchGuard | undefined) =>
  guard === undefined
    ? null
    : guard.state === "open"
      ? ("protect" as const)
      : guard.state === "protected" && guard.byKin
        ? ("remove" as const)
        : null;

/** Why one repo wasn't changed, as one sentence. */
function kinGitHubGuardRefusal(failed: KinGitHubGuardSetResult["failed"][number]): string {
  const { repo } = failed;
  switch (failed.problem) {
    case "plan":
      return `${repo}: GitHub offers no protection on this repo with its plan. Make it public or upgrade on GitHub.`;
    case "no_admin":
      return `${repo}: GitHub takes this only from an admin of the repo, and your login isn't one.`;
    case "no_access":
      return `${repo}: GitHub doesn't show this repo to your login.`;
    case "no_branch":
      return `${repo}: the repo has no commits yet, so there is no branch to protect.`;
    case "unreachable":
      return `${repo}: Avalon Flow couldn't reach GitHub, so nothing changed.`;
    case "not_kin":
      return `${repo}: this protection isn't Avalon Flow's, so it stays as it is.`;
    case "refused":
      return failed.said === null
        ? `${repo}: GitHub refused.`
        : `${repo}: GitHub refused and said "${failed.said}".`;
  }
}

export interface KinGitHubGuardOutcome {
  /** "Protected 3 of 4. Not protected:" after Protect all; null for one repo's button. */
  readonly summary: string | null;
  /** One sentence for each repo that wasn't changed. */
  readonly problems: ReadonlyArray<string>;
}

/** Protect or Remove Kin's protection, answered in plain words. */
export function createKinGitHubGuardActions(options: {
  readonly orgId: KinOrgId;
  readonly set: (input: KinGitHubGuardSetInput) => Sent<KinGitHubGuardSetResult>;
  readonly refresh: () => void;
}) {
  return async (
    repos: ReadonlyArray<string>,
    on: boolean,
    all = false,
  ): Promise<KinGitHubGuardOutcome> => {
    const result = await options.set({ orgId: options.orgId, repos: [...repos], on });
    options.refresh();
    if (!AsyncResult.isSuccess(result))
      return {
        summary: null,
        problems: [
          kinFailureText(squashAtomCommandFailure(result), "Couldn't change the protection.", {
            device: "This device isn't allowed to change your repos' protection.",
          }),
        ],
      };
    const { changed, failed } = result.value;
    const total = changed + failed.length;
    return {
      summary: !all
        ? null
        : failed.length === 0
          ? `Protected ${kinCount(changed, "repo")}.`
          : `Protected ${changed} of ${total}. Not protected:`,
      problems: failed.map(kinGitHubGuardRefusal),
    };
  };
}

/** Who agents act as on GitHub, under the GitHub row. */
export const KIN_GITHUB_AGENTS_COPY = {
  title: "Agents on GitHub",
  install: "Install on more repos",
  usesTitle: "Done as you lately",
  accountsTitle: "Where the App is",
  checkAgain: "Check again",
  // oxlint-disable-next-line t3code/kin-failure-words -- not a failure: the guard's wait, in the owner's words
  lookedRecently: "Avalon Flow looked a moment ago. Try again in a couple of minutes.",
  /** Under the rows while one of them sends the owner to GitHub. */
  accountsHint: "On GitHub, choose All repositories, then confirm. New repos are covered too.",
} as const;

/** One account's row: where the App stands there, and the one GitHub page that changes it. */
export interface KinGitHubAccountRow {
  readonly key: string;
  readonly account: string;
  readonly tone: KinConnectionTone;
  readonly label: string;
  readonly detail: string;
  readonly action: {
    readonly label: string;
    readonly url: string;
    /** The page asks which repos: the hint under the rows says what to pick. */
    readonly picksRepos: boolean;
  } | null;
  /** The App's repos here are picked one by one, and this login may pick them from Kin. */
  readonly pickable: boolean;
  readonly watched: number;
  /** The installation's page on GitHub, offered when GitHub refuses a change made from Kin. */
  readonly settingsUrl: string | null;
  /** Kin looks at the App on GitHub only now and then: the owner may ask it to look again now. */
  readonly checkAgain?: true;
}

/** Making Kin's GitHub App from Settings, and letting it go. */
export const KIN_GITHUB_APP_SETUP_COPY = {
  create: "Create Avalon Flow's GitHub App",
  createDetail:
    "Agents' commits, pull requests and reviews then show the App as the author instead of you. GitHub opens with the App filled in: choose Create GitHub App there, and GitHub sends you back. Avalon Flow keeps its key on this computer.",
  nameLabel: "App name",
  nameHint: "GitHub App names are unique across GitHub. You can change it on GitHub's page too.",
  continue: "Continue on GitHub",
  preparing: "Getting GitHub ready…",
  disconnect: "Disconnect the App",
  disconnectTitle: "Disconnect Avalon Flow's GitHub App?",
  disconnectDetail: (name: string) =>
    `Avalon Flow forgets ${name} and its key, and agents work on GitHub as you again. The App itself stays on GitHub until you delete it there.`,
  disconnected: (name: string) =>
    `Avalon Flow forgot ${name}; agents work on GitHub as you. To remove the App for good, delete it on GitHub.`,
  appOnGitHub: "The App on GitHub",
  setUpInKin: (name: string, by: string, at: string) =>
    `${name}, set up in Avalon Flow by ${by} on ${at}.`,
  setUpEarlier: (name: string) => `${name}, set up earlier.`,
} as const;

/** Choosing the App's repos one by one on an account, from Kin. */
export const KIN_GITHUB_APP_REPOS_COPY = {
  choose: (count: number) => `Choose repos (${count})`,
  hide: "Hide repos",
  hint: "Only the repos you pick. Avalon Flow changes them on GitHub with your login, and new repos aren't added.",
  search: "Find a repo",
  addAll: "Add all watched repos",
  removeAll: "Remove all",
  appOn: (repo: string) => `${repo}: the App works here`,
  none: "No watched repo matches.",
  openOnGitHub: "Open on GitHub",
} as const;

/** The account's watched repos that match `query`, by name. */
export function kinGitHubAccountRepos(
  repos: ReadonlyArray<KinGitHubRepo>,
  account: string,
  query: string,
): ReadonlyArray<KinGitHubRepo> {
  const prefix = `${account.toLowerCase()}/`;
  const wanted = query.trim().toLowerCase();
  return repos.filter(
    (repo) =>
      repo.watched &&
      repo.repo.toLowerCase().startsWith(prefix) &&
      (wanted === "" || repo.repo.toLowerCase().includes(wanted)),
  );
}

/** Puts the App on repos of one account or takes it off, answered in plain words. */
export function createKinGitHubAppRepoActions(options: {
  readonly orgId: KinOrgId;
  readonly set: (input: KinGitHubAppReposSetInput) => Sent<KinGitHubAppReposResult>;
  readonly refresh: () => void;
}) {
  return async (
    account: string,
    repos: ReadonlyArray<string>,
    on: boolean,
  ): Promise<{ readonly changed: number; readonly problem: string | null }> => {
    const result = await options.set({ orgId: options.orgId, account, repos: [...repos], on });
    options.refresh();
    return AsyncResult.isSuccess(result)
      ? result.value
      : {
          changed: 0,
          problem: kinFailureText(
            squashAtomCommandFailure(result),
            "Couldn't change where the App works.",
            { device: "This device isn't allowed to change where Avalon Flow's GitHub App works." },
          ),
        };
  };
}

const reposWord = (count: number) => kinCount(count, "watched repo");

/** One row per account with watched repos; empty when Kin can't tell the accounts. */
export function kinGitHubAccountRows(agents: KinGitHubAgents): ReadonlyArray<KinGitHubAccountRow> {
  if (agents.as !== "app" || agents.accounts === undefined) return [];
  const app = agents.appName ?? "Avalon Flow's GitHub App";
  return agents.accounts.map((row) => ({
    key: row.account.toLowerCase(),
    account: row.account,
    ...accountState(row, app, agents),
    pickable: row.installation === "selected" && row.canManage !== false,
    watched: row.watched,
    settingsUrl: row.settingsUrl,
  }));
}

function accountState(
  row: KinGitHubAppAccount,
  app: string,
  agents: KinGitHubAgents,
): Omit<KinGitHubAccountRow, "key" | "account" | "pickable" | "watched" | "settingsUrl"> {
  const ownersOnly = `Only an owner of ${row.account} can change this on GitHub.`;
  const link = (label: string, url: string | null, picksRepos = true) =>
    url === null ? null : { label, url, picksRepos };
  switch (row.installation) {
    case "all":
      return {
        tone: "ok",
        label: "All repositories",
        detail:
          row.covered >= row.watched
            ? `Covers its ${reposWord(row.watched)}, and new ones.`
            : `Covers ${row.covered} of its ${reposWord(row.watched)}; GitHub doesn't give it the rest yet.`,
        action: null,
      };
    case "selected": {
      const rest = row.watched - row.covered;
      return {
        tone: rest === 0 ? "ok" : "attention",
        label: `Only selected repositories (${row.covered} of ${row.watched} watched)`,
        detail: [
          rest === 0 || (row.elsewhere ?? 0) === 0
            ? ""
            : `Works on ${kinCount(row.elsewhere ?? 0, "repo")} Avalon Flow doesn't watch.`,
          rest === 0
            ? "Covers every watched repo here, but not repos made later."
            : `Agents work as you on ${row.covered === 0 ? "its" : "the other"} ${reposWord(rest)}.`,
          row.canManage === false ? ownersOnly : "",
        ]
          .filter(Boolean)
          .join(" "),
        action:
          row.canManage === false ? null : link("Switch to all repositories", row.settingsUrl),
      };
    }
    case "suspended":
      return {
        tone: "error",
        label: "Suspended",
        detail: `${app} is suspended here, so agents work as you on its ${reposWord(row.watched)} until it is unsuspended on GitHub.${row.canManage === false ? ` ${ownersOnly}` : ""}`,
        action: row.canManage === false ? null : link("Open on GitHub", row.settingsUrl, false),
      };
    case "none": {
      if (!row.installable)
        return {
          tone: "muted",
          label: "Not installed",
          detail: `${app} is private to ${agents.appOwner ?? "the account that owns it"}, so GitHub can't install it on ${row.account} and agents work as you here. On GitHub, open the App's settings → Advanced, then choose Make public. Then come back and choose Check again.`,
          checkAgain: true,
          action:
            agents.appSettingsUrl === undefined
              ? null
              : {
                  label: "Open Advanced on GitHub",
                  url: `${agents.appSettingsUrl}/advanced`,
                  picksRepos: false,
                },
        };
      if (row.canManage === false)
        return {
          tone: "muted",
          label: "Not installed",
          detail: `Only an owner of ${row.account} can install ${app}. GitHub sends them your request; this row changes once one of them installs it.`,
          action: link(`Ask an owner of ${row.account}`, row.installUrl),
        };
      return {
        tone: "attention",
        label: "Not installed",
        detail: `Agents work as you on its ${reposWord(row.watched)}.${
          row.organisation && row.canManage === null
            ? ` If you don't own ${row.account}, GitHub sends your request to its owners instead.`
            : ""
        }`,
        action: link("Install on all repositories", row.installUrl),
      };
    }
  }
}

/** Whether GitHub tells Kin at once, as one row under the App's accounts. */
export interface KinGitHubInstantRow {
  readonly title: string;
  readonly tone: KinConnectionTone;
  readonly label: string;
  readonly detail: string;
  /** The App's "Permissions & events" page on GitHub, while events are left to tick. */
  readonly action: { readonly label: string; readonly url: string } | null;
  /** Kin didn't make the App and may set its webhook once an owner allows it, on the web. */
  readonly offer?: true;
}

export const KIN_GITHUB_INSTANT_COPY = {
  allow: "Let Avalon Flow set it up",
  onComputer: "Turn this on from Avalon Flow on your computer.",
} as const;

const quotedList = (names: ReadonlyArray<string>) => {
  const quoted = names.map((name) => `"${name}"`);
  return quoted.length <= 1
    ? quoted.join("")
    : `${quoted.slice(0, -1).join(", ")} and ${quoted.at(-1)}`;
};

/** Null without `instant` or `instantOffer`, which only an owner or co-owner is sent. */
export function kinGitHubInstantRow(
  agents: KinGitHubAgents,
  now: number,
): KinGitHubInstantRow | null {
  const instant = agents.instant;
  const title = "How fast Avalon Flow hears from GitHub";
  if (instant === undefined)
    return agents.instantOffer === true
      ? {
          title,
          tone: "muted",
          label: "Every minute",
          detail:
            "Avalon Flow didn't make this GitHub App, so it hasn't touched the App's webhook. Avalon Flow can set the webhook so GitHub tells it the moment something happens. If the App already sends its events somewhere else, Avalon Flow leaves it as it is.",
          action: null,
          offer: true,
        }
      : null;
  const everyMinute = "Until then Avalon Flow checks GitHub every minute, so nothing is missed.";
  switch (instant.state) {
    case "on": {
      const last = instant.last;
      const at = last === null ? Number.NaN : Date.parse(last.at);
      const heard = Number.isNaN(at)
        ? ""
        : last?.ok === true
          ? ` Last heard ${kinAgo(at, now)}.`
          : ` GitHub's last message, ${kinAgo(at, now)}, didn't get through.`;
      return {
        title,
        tone: last?.ok === false ? "attention" : "ok",
        label: "At once",
        detail: `GitHub tells Avalon Flow the moment something happens on your repos.${heard}`,
        action: null,
      };
    }
    case "events":
      return {
        title,
        tone: "attention",
        label: "Events to tick",
        detail: [
          instant.missing.length === 0
            ? "On GitHub, tick the events Avalon Flow needs on the App's Permissions & events page."
            : `On GitHub, tick ${quotedList(instant.missing)} under Subscribe to events on the App's Permissions & events page.`,
          "Also make sure Active is ticked under Webhook on the App's General page: GitHub doesn't let Avalon Flow check that.",
          everyMinute,
        ].join(" "),
        action:
          instant.settingsUrl === null
            ? null
            : { label: "Open Permissions & events", url: instant.settingsUrl },
      };
    case "address":
      return {
        title,
        tone: "muted",
        label: "Every minute",
        detail:
          "This Avalon Flow has no public address, so GitHub can't reach it. Avalon Flow checks GitHub every minute instead.",
        action: null,
      };
    case "error":
      return {
        title,
        tone: "attention",
        label: "Every minute",
        detail:
          instant.elsewhere === true
            ? "This App already sends its events to another address, so Avalon Flow left it as it is. Avalon Flow keeps checking GitHub every minute."
            : "Avalon Flow couldn't set up GitHub to tell it at once. Avalon Flow keeps checking GitHub every minute instead.",
        action: null,
      };
  }
}

/** Whether to show the hint under the rows: some row sends the owner to pick on GitHub. */
export const kinGitHubAccountsHint = (rows: ReadonlyArray<KinGitHubAccountRow>) =>
  rows.some((row) => row.action?.picksRepos === true) ? KIN_GITHUB_AGENTS_COPY.accountsHint : null;

export interface KinGitHubAgentsView {
  readonly headline: string;
  readonly detail: string;
  /** GitHub's own install page, only while Kin can't tell the accounts to give each a row. */
  readonly installUrl: string | null;
  /** Which App this is and where it was set up; null without one. */
  readonly setUpLine: string | null;
  /** No App anywhere: Settings can make one. */
  readonly canCreate: boolean;
  /** The App was made in Kin, so Kin can forget it; its GitHub page when it can. */
  readonly disconnect: { readonly name: string; readonly settingsUrl: string | null } | null;
  /** The latest commands agents ran as the owner, newest first. */
  readonly uses: ReadonlyArray<{
    readonly key: string;
    readonly line: string;
    readonly command: string;
  }>;
}

const repoList = (repos: ReadonlyArray<string>, total: number) => {
  const named = repos.slice(0, 3);
  const more = total - named.length;
  if (more > 0) return `${named.join(", ")} and ${kinCount(more, "more repo")}`;
  return named.length <= 1
    ? named.join("")
    : `${named.slice(0, -1).join(", ")} and ${named.at(-1)}`;
};

/** "Agents work on GitHub as Kin by Ambermill on 3 of 5 watched repos.", and what that means for the rest. */
export function kinGitHubAgentsView(
  agents: KinGitHubAgents,
  ownerLogin: string | null,
  now: number,
): KinGitHubAgentsView {
  const you = ownerLogin === null ? "you" : `you (${ownerLogin})`;
  const uses = agents.ownerUses.map((use, index) => ({
    key: `${use.at}-${index}`,
    line: `${use.agent ?? "An agent"}${use.repo === null ? "" : ` on ${use.repo}`}, ${kinAgo(use.at, now)}`,
    command: use.command,
  }));
  const app = agents.appName ?? "Avalon Flow's GitHub App";
  const setUp = agents.setUp;
  // `host` comes only from a server older than adopting the host's App; it says nothing here.
  const setUpLine =
    setUp === undefined || setUp.source === "host"
      ? null
      : setUp.by === null || setUp.at === null
        ? KIN_GITHUB_APP_SETUP_COPY.setUpEarlier(setUp.name ?? app)
        : KIN_GITHUB_APP_SETUP_COPY.setUpInKin(
            setUp.name ?? app,
            setUp.by,
            formatKinWhen(new Date(setUp.at), "dateYear"),
          );
  const extras = {
    setUpLine,
    canCreate: agents.canCreate === true,
    disconnect:
      setUp?.source === "kin" ? { name: setUp.name ?? app, settingsUrl: setUp.settingsUrl } : null,
  };
  if (agents.as === "owner")
    return {
      headline:
        ownerLogin === null
          ? "Once you connect, agents work on GitHub as you."
          : `Agents work on GitHub as ${you}.`,
      detail:
        agents.problem ??
        "Avalon Flow has no GitHub App yet, so their commits, pull requests and reviews carry your name, with the agent's name added.",
      installUrl: null,
      ...extras,
      uses,
    };
  const missing = agents.watched - agents.installed;
  const headline =
    agents.watched === 0
      ? `Agents work on GitHub as ${app} wherever it is installed.`
      : agents.installed === 0
        ? (agents.elsewhere ?? 0) > 0
          ? `${app} works only on ${kinCount(agents.elsewhere ?? 0, "repo")} Avalon Flow doesn't watch, so on watched repos agents work as ${you}.`
          : `${app} isn't installed on any watched repo yet, so agents work there as ${you}.`
        : missing === 0
          ? `Agents work on GitHub as ${app} on ${agents.watched === 1 ? "your watched repo" : `all ${agents.watched} watched repos`}.`
          : `Agents work on GitHub as ${app} on ${agents.installed} of ${agents.watched} watched repos.`;
  const detail =
    agents.watched > 0 && agents.installed === 0
      ? `Their commits, pull requests and reviews there carry your name, with the agent's name added. Once ${app} is on a repo, its work there shows the App as the author.`
      : missing > 0
        ? `On ${repoList(agents.without, missing)}, their work goes out as ${you}. An agent also works as you, one command at a time, when the App can't do something or you ask it to.`
        : "Their commits, pull requests and reviews show the App as the author. An agent works as you, one command at a time, only when the App can't do something or you ask it to.";
  return {
    headline,
    detail,
    installUrl: agents.accounts === undefined ? (agents.installUrl ?? null) : null,
    ...extras,
    uses,
  };
}
