// The factory's operations on TruSphere Work and GitHub, one per workflow step. Each is safe to
// run again: comments check for their marker and carry an idempotency key, GitHub calls read
// state before they change it.
import {
  busyReasons,
  contains,
  latestPublished,
  lineOf,
  nextVersion,
  parseReserved,
  type Release,
  type Run,
  versionFromRunLog,
} from "./releases.ts";
import {
  gh,
  ghJson,
  T3CODE_REPO,
  TRUSPHERE_REPO,
  trusphereGet,
  work,
  writeDataFile,
} from "./host.ts";
import {
  hasLabel,
  hasStepComment,
  isOpen,
  itemKeyOf,
  LABEL,
  PROJECT_KEY,
  renderComment,
  reportIdOf,
} from "./work.ts";

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const list = (value: unknown, key: string): ReadonlyArray<unknown> =>
  isObject(value) && Array.isArray(value[key]) ? value[key] : [];
const str = (value: unknown) => (typeof value === "string" ? value : "");

export const problemLabel = async (base: string) => {
  const labels = list(await work(base, "work_list_labels", { project: PROJECT_KEY }), "labels");
  const found = labels.find(
    (label) => isObject(label) && str(label["name"]).toLowerCase() === LABEL,
  );
  return { name: LABEL, ...(isObject(found) ? { id: str(found["id"]) } : {}) };
};

/** Whether the item is a HUB problem report. */
export const isProblemReport = async (base: string, itemKey: string) => {
  const item = await work(base, "work_get_item", { workItemId: itemKey, commentsTail: 0 });
  if (!isObject(item) || !itemKey.toUpperCase().startsWith(`${PROJECT_KEY}-`)) return false;
  return hasLabel(item, await problemLabel(base));
};

export interface ItemFacts {
  readonly title: string;
  readonly url: string;
  readonly description: string;
  readonly isProblemReport: boolean;
  readonly reports: ReadonlyArray<{ readonly reportId: string; readonly file: string }>;
}

/** The item, its latest comments and its report attachments, saved as files for the agents. */
export const readItem = async (base: string, itemKey: string): Promise<ItemFacts> => {
  const item = await work(base, "work_get_item", { workItemId: itemKey, commentsTail: 50 });
  if (!isObject(item)) throw new Error(`TruSphere returned no item ${itemKey}.`);
  const comments = list(item, "recentComments")
    .map((comment) => (isObject(comment) ? str(comment["body"]) : ""))
    .filter((body) => body !== "" && !body.includes("factory-step:"));
  const commentsFile = await writeDataFile(itemKey, "comments.txt", comments.join("\n\n---\n\n"));
  const attachments = list(
    await work(base, "work_list_attachments", { item: itemKey }),
    "attachments",
  );
  const reports: Array<{ reportId: string; file: string }> = [];
  for (const attachment of attachments) {
    if (!isObject(attachment)) continue;
    const reportId = reportIdOf(str(attachment["originalName"]));
    if (reportId === null) continue;
    const read = await work(base, "work_get_attachment", {
      item: itemKey,
      attachmentId: str(attachment["id"]),
    });
    const content = isObject(read) ? str(read["contentBase64"]) : "";
    if (content === "") continue;
    const file = await writeDataFile(
      itemKey,
      `report-${reportId}.ndjson`,
      Buffer.from(content, "base64"),
    );
    reports.push({ reportId, file });
  }
  return {
    title: str(item["title"]),
    url: str(item["url"]),
    description: [str(item["description"]), `(Other people's comments are in ${commentsFile}.)`]
      .filter(Boolean)
      .join("\n\n"),
    isProblemReport: hasLabel(item, await problemLabel(base)),
    reports,
  };
};

/** Posts the step's one comment unless the item already has it. */
export const postStepComment = async (input: {
  readonly base: string;
  readonly itemKey: string;
  readonly step: string;
  readonly headline: string;
  readonly lines?: ReadonlyArray<string>;
  readonly idempotencyKey: string;
}) => {
  const item = await work(input.base, "work_get_item", {
    workItemId: input.itemKey,
    commentsTail: 50,
  });
  if (hasStepComment(list(item, "recentComments"), input.step)) return "already posted" as const;
  await work(input.base, "work_add_comment", {
    workItemId: input.itemKey,
    bodyHtml: renderComment(input.step, input.headline, input.lines),
    idempotencyKey: input.idempotencyKey.replace(/[^A-Za-z0-9._:-]/g, "-").slice(0, 120),
  });
  return "posted" as const;
};

const project = async (base: string) => {
  const found = await work(base, "work_get_project", { projectId: PROJECT_KEY });
  if (!isObject(found)) throw new Error(`TruSphere returned no project ${PROJECT_KEY}.`);
  const states = list(
    await work(base, "work_list_states", { projectId: str(found["id"]) }),
    "states",
  )
    .filter(isObject)
    .map((state) => ({ name: str(state["name"]), group: str(state["stateGroup"]) }));
  return { leadId: str(found["leadId"]) || null, states };
};

const pickState = (
  states: ReadonlyArray<{ name: string; group: string }>,
  names: ReadonlyArray<string>,
  group: string,
) =>
  states.find((state) => names.includes(state.name.toLowerCase()))?.name ??
  states.find((state) => state.group === group)?.name ??
  null;

/** Hands the item to the project lead, in Triage (or the first backlog state). */
export const handToLead = async (base: string, itemKey: string) => {
  const { leadId, states } = await project(base);
  const stateName = pickState(states, ["triage"], "BACKLOG");
  await work(base, "work_update_item", {
    workItemId: itemKey,
    ...(leadId === null ? {} : { assigneeIds: [leadId] }),
    ...(stateName === null ? {} : { stateName }),
  });
  return { assigned: leadId !== null, stateName };
};

export const markDone = async (base: string, itemKey: string) => {
  const stateName = pickState((await project(base)).states, ["done"], "COMPLETED");
  if (stateName === null) throw new Error(`Project ${PROJECT_KEY} has no completed state.`);
  await work(base, "work_update_item", { workItemId: itemKey, stateName });
  return stateName;
};

/** Every open HUB item labelled problem-report. */
export const openProblemReports = async (base: string) => {
  const label = await problemLabel(base);
  if (label.id === undefined) return [];
  const keys: Array<string> = [];
  let cursor: string | null = null;
  do {
    const page: unknown = await work(base, "work_list_items", {
      projectId: PROJECT_KEY,
      labelId: label.id,
      includePlaced: "false",
      pageSize: 200,
      ...(cursor === null ? {} : { cursor }),
    });
    for (const row of list(page, "data")) {
      const key = isOpen(row) ? itemKeyOf(row, PROJECT_KEY) : null;
      if (key !== null) keys.push(key);
    }
    cursor = isObject(page) && typeof page["nextCursor"] === "string" ? page["nextCursor"] : null;
  } while (cursor !== null);
  return keys;
};

/** Only counts, versions and platforms from the Tandem reader; never ids or names. */
export const summariseTelemetry = (value: unknown, depth = 0): Json => {
  const kept: Json = {};
  if (!isObject(value) || depth > 3) return kept;
  for (const [key, field] of Object.entries(value)) {
    if (/(user|name|email|id$|ids$)/i.test(key)) continue;
    if (/(count|total|version|platform|arch|os)/i.test(key)) {
      if (typeof field === "number") kept[key] = field;
      else if (typeof field === "string" && /^[\w.\- ]{1,40}$/.test(field)) kept[key] = field;
      else if (Array.isArray(field)) {
        kept[key] = field.filter(
          (entry) =>
            typeof entry === "number" ||
            (typeof entry === "string" && /^[\w.\- ]{1,40}$/.test(entry)),
        );
      }
    } else if (isObject(field)) {
      const nested = summariseTelemetry(field, depth + 1);
      if (Object.keys(nested).length > 0) kept[key] = nested;
    }
  }
  return kept;
};

export const tandemTelemetry = async (base: string, reportIds: ReadonlyArray<string>) => {
  const reports: Array<Json> = [];
  for (const reportId of reportIds) {
    const found = await trusphereGet(
      base,
      `/api/v1/trucode/tandem-reader/problem-reports/${encodeURIComponent(reportId)}`,
    );
    if (found !== null) reports.push(summariseTelemetry(found));
  }
  return reports;
};

const releases = () =>
  ghJson<Array<Release>>([
    "release",
    "list",
    "-R",
    T3CODE_REPO,
    "--limit",
    "100",
    "--json",
    "tagName,isDraft,isPrerelease",
  ]);

export const latestPublishedTag = async () => {
  const tag = latestPublished(await releases());
  if (tag === null) throw new Error(`${T3CODE_REPO} has no published release.`);
  return tag;
};

export const pullRequestFiles = async (url: string) =>
  (await gh(["pr", "diff", url, "--name-only"])).split("\n").filter(Boolean);

/** Merges the pull request (squash) unless it is merged already; returns the merge commit. */
export const mergePullRequest = async (url: string) => {
  const view = () =>
    ghJson<{ state: string; mergeCommit: { oid: string } | null }>([
      "pr",
      "view",
      url,
      "--json",
      "state,mergeCommit",
    ]);
  const before = await view();
  if (before.state !== "MERGED") {
    if (before.state !== "OPEN")
      throw new Error(`The pull request is ${before.state.toLowerCase()}.`);
    await gh(["pr", "merge", url, "--squash"]);
  }
  const after = await view();
  if (after.state !== "MERGED" || after.mergeCommit === null) {
    throw new Error("The pull request did not merge (a merge queue or a rule may hold it).");
  }
  return after.mergeCommit.oid;
};

/** The main commit the release coordinators cleared, if it is on main and has the fix. */
export const shippableMain = async (mergeSha: string) => {
  let sha: string;
  try {
    const variable = await ghJson<{ value: string }>([
      "api",
      `repos/${T3CODE_REPO}/actions/variables/FACTORY_SHIPPABLE_MAIN_SHA`,
    ]);
    sha = variable.value.trim();
  } catch {
    return { ready: false as const, reason: "FACTORY_SHIPPABLE_MAIN_SHA is not set" };
  }
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    return { ready: false as const, reason: "FACTORY_SHIPPABLE_MAIN_SHA is not a full commit SHA" };
  }
  const compare = (from: string, to: string) =>
    ghJson<{ status: string }>(["api", `repos/${T3CODE_REPO}/compare/${from}...${to}`]).then(
      (result) => result.status,
    );
  if (!contains(await compare(sha, "main"))) {
    return {
      ready: false as const,
      reason: `the shippable commit ${sha.slice(0, 12)} is not on main`,
    };
  }
  if (!contains(await compare(mergeSha, sha))) {
    return {
      ready: false as const,
      reason: `the shippable commit ${sha.slice(0, 12)} does not contain the fix yet`,
    };
  }
  return { ready: true as const, sha };
};

const runs = async (repository: string, workflow: string, limit: number) =>
  ghJson<Array<{ databaseId: number; status: string; url: string }>>(
    [
      "run",
      "list",
      "-R",
      repository,
      "--workflow",
      workflow,
      "--limit",
      String(limit),
      "--json",
      "databaseId,status,url",
    ],
    repository,
  );

/** Why a release cannot start now: drafts above the latest published release, or release runs. */
export const releaseBusy = async () => {
  const active = (found: Array<{ status: string; url: string }>, name: string): Array<Run> =>
    found.map((run) => ({ name, status: run.status, url: run.url }));
  return busyReasons({
    releases: await releases(),
    runs: [
      ...active(
        await runs(TRUSPHERE_REPO, "t3code-desktop-release.yml", 20),
        "t3code-desktop-release",
      ),
      ...active(await runs(T3CODE_REPO, "desktop-update-path.yml", 20), "desktop-update-path"),
    ],
  });
};

/** The version every release workflow run was dispatched with, read from its first job's log. */
const runVersions = async () => {
  const found: Array<string> = [];
  for (const run of await runs(TRUSPHERE_REPO, "t3code-desktop-release.yml", 50)) {
    try {
      const { jobs } = await ghJson<{ jobs: Array<{ databaseId: number }> }>(
        ["run", "view", String(run.databaseId), "-R", TRUSPHERE_REPO, "--json", "jobs"],
        TRUSPHERE_REPO,
      );
      const first = jobs.map((job) => job.databaseId).toSorted((a, b) => a - b)[0];
      if (first === undefined) continue;
      const log = await gh(
        ["api", `repos/${TRUSPHERE_REPO}/actions/jobs/${first}/logs`],
        TRUSPHERE_REPO,
      );
      const version = versionFromRunLog(log);
      if (version !== null) found.push(version);
    } catch {
      // Logs of old runs expire; a run whose version cannot be read is passed over.
    }
  }
  return found;
};

export const pickVersion = async (sha: string) => {
  const packageJson = await ghJson<{ version: string }>([
    "api",
    `repos/${T3CODE_REPO}/contents/apps/server/package.json?ref=${sha}`,
    "-H",
    "Accept: application/vnd.github.raw+json",
  ]);
  const tags = await ghJson<Array<{ name: string }>>([
    "api",
    `repos/${T3CODE_REPO}/tags?per_page=100`,
  ]);
  const seenInRuns = await runVersions();
  // Unset means nothing is reserved.
  const reserved = await gh([
    "api",
    `repos/${T3CODE_REPO}/actions/variables/HUB_RESERVED_VERSIONS`,
    "--jq",
    ".value",
  ]).catch(() => "");
  const version = nextVersion({
    line: lineOf(packageJson.version),
    packageVersion: packageJson.version,
    releases: await releases(),
    tags: tags.map((tag) => tag.name),
    runVersions: seenInRuns,
    reserved: parseReserved(reserved),
  });
  return { version, from: await latestPublishedTag() };
};
