import type { FactoryStatus } from "../../types";

export type NeedsYouKind = "blind-pick" | "decision" | "sign-in" | "top-up" | "blocked";

export interface NeedsYouItem {
  readonly id: string;
  readonly kind: NeedsYouKind;
  readonly title: string;
  readonly project: string | null;
  readonly crew: string | null;
  readonly timestamp: number | null;
  readonly timeLabel: "waiting" | "checked" | "started" | "updated" | null;
  readonly choices: ReadonlyArray<string>;
  readonly href: string | null;
}

export interface NeedsYouItems {
  readonly items: ReadonlyArray<NeedsYouItem>;
  readonly count: number;
  readonly firstItem: NeedsYouItem | null;
  readonly collected: boolean;
  readonly incompleteSources: boolean;
  readonly capped: boolean;
}

const CREW_VENDOR_URLS: Readonly<Record<string, string>> = {
  claude: "https://claude.ai/",
  "claude-max": "https://claude.ai/",
  grok: "https://x.ai/",
  "grok-build": "https://x.ai/",
  opencode: "https://opencode.ai/",
  "opencode-go-plus": "https://opencode.ai/",
  codex: "https://chatgpt.com/",
  openai: "https://chatgpt.com/",
  copilot: "https://github.com/",
  "github-copilot": "https://github.com/",
  antigravity: "https://antigravity.google/",
  "antigravity-claude": "https://antigravity.google/",
};

const identity = (item: NeedsYouItem) =>
  `${item.kind}:${item.title.trim().toLowerCase()}:${item.project ?? ""}`;

export const needsYouItems = (status: FactoryStatus): NeedsYouItems => {
  const explicitItems: NeedsYouItem[] = (status.needsYou ?? [])
    .filter((item) => item.kind !== "sign-in" && item.kind !== "top-up")
    .map((item) => ({
      id: item.key,
      kind: item.kind,
      title: item.title,
      project: item.project,
      crew: null,
      timestamp: item.since,
      timeLabel: "waiting",
      choices: item.choices,
      href:
        item.choices.length > 0 ? null : item.kind === "blocked" ? (item.url ?? "#jobs") : item.url,
    }));

  const crewItems: NeedsYouItem[] = status.crews.flatMap((crew) => {
    if (crew.state !== "needs-sign-in" && crew.state !== "needs-top-up") return [];
    return [
      {
        id: `crew:${crew.id}`,
        kind: crew.state === "needs-sign-in" ? "sign-in" : "top-up",
        title: crew.name,
        project: null,
        crew: crew.name,
        timestamp: crew.checkedAt,
        timeLabel: "checked",
        choices: [],
        href: CREW_VENDOR_URLS[crew.id.toLocaleLowerCase()] ?? null,
      },
    ];
  });

  const workerItems: NeedsYouItem[] = status.workers.flatMap((worker) => {
    const needsAttention =
      worker.flag !== null ||
      worker.liveness === "exited" ||
      worker.stage === "failed" ||
      worker.stage === "needs-you";
    if (!needsAttention) return [];
    return [
      {
        id: `worker:${worker.key}`,
        kind: "blocked",
        title: worker.worktree ?? worker.project ?? "",
        project: worker.project,
        crew: worker.crew,
        timestamp: worker.updatedAt ?? worker.startedAt ?? null,
        timeLabel:
          worker.updatedAt !== undefined
            ? "updated"
            : worker.startedAt !== undefined
              ? "started"
              : null,
        choices: [],
        href: "#jobs",
      },
    ];
  });

  const uniqueItems = new Map<string, NeedsYouItem>();
  for (const item of [...explicitItems, ...crewItems, ...workerItems]) {
    const key = identity(item);
    if (!uniqueItems.has(key)) uniqueItems.set(key, item);
  }
  const items = [...uniqueItems.values()].toSorted(
    (a, b) => (a.timestamp ?? Number.MAX_SAFE_INTEGER) - (b.timestamp ?? Number.MAX_SAFE_INTEGER),
  );
  const incompleteSources =
    status.needsYou === undefined || !status.sources.crews.ok || !status.sources.workers.ok;

  return {
    items,
    count: items.length,
    firstItem: items[0] ?? null,
    collected: status.needsYou !== undefined,
    incompleteSources,
    capped: status.omitted.workers > 0,
  };
};
