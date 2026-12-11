import type { PullRequestDeployment } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const metadata = Schema.Struct({
  version: Schema.Literals([2]),
  worker_name: Schema.String,
  rows: Schema.Array(
    Schema.Struct({
      commit_hash: Schema.String,
      status: Schema.String,
      deployment_urls: Schema.Array(Schema.String),
    }),
  ),
});
const decodeMetadata = Schema.decodeUnknownOption(metadata);

type Comment = {
  readonly author: { readonly __typename: string; readonly login: string } | null;
  readonly body: string;
  readonly updatedAt: string;
  readonly isMinimized: boolean;
};

function previewUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") &&
      url.hostname !== "dash.cloudflare.com"
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function stateOf(status: string): PullRequestDeployment["state"] {
  if (/\b(?:deployed|deployment successful)\b/iu.test(status)) return "success";
  if (/\b(?:failed|failure|error)\b/iu.test(status)) return "failure";
  if (/\b(?:building|deploying|in progress)\b/iu.test(status)) return "in-progress";
  if (/\b(?:pending|queued)\b/iu.test(status)) return "pending";
  return "unknown";
}

function deployment(
  worker: string,
  status: string,
  urls: ReadonlyArray<string>,
): PullRequestDeployment[] {
  const name = worker.trim();
  const url = urls.map(previewUrl).find((candidate) => candidate !== null);
  return name.length === 0
    ? []
    : [
        {
          environment: `Preview – ${name}`,
          state: stateOf(status),
          url: url ?? null,
          logUrl: null,
        },
      ];
}

function fromComment(body: string, headSha: string): PullRequestDeployment[] {
  const encoded = /^\[cloudflare-bot-data\]: #([A-Za-z0-9+/=]+)\s*$/mu.exec(body)?.[1];
  if (encoded !== undefined) {
    try {
      const decoded = decodeMetadata(JSON.parse(Buffer.from(encoded, "base64").toString("utf8")));
      if (decoded._tag === "None") return [];
      return decoded.value.rows.flatMap((row) =>
        row.commit_hash.toLowerCase() === headSha.toLowerCase()
          ? deployment(decoded.value.worker_name, row.status, row.deployment_urls)
          : [],
      );
    } catch {
      return [];
    }
  }

  // Older Workers Builds comments predate the machine-readable payload.
  const lines = body.split(/\r?\n/u).map((line) =>
    line
      .trim()
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim()),
  );
  const header = lines.findIndex(
    (cells) =>
      cells[0] === "Status" &&
      cells[1] === "Name" &&
      cells[2] === "Latest Commit" &&
      cells[3] === "Preview URL",
  );
  if (header === -1) return [];
  return lines.slice(header + 2).flatMap((cells) => {
    const [status, worker, commit, links] = cells;
    if (status === undefined || worker === undefined || commit === undefined || links === undefined)
      return [];
    if (
      !/^[a-f0-9]{7,40}$/iu.test(commit) ||
      !headSha.toLowerCase().startsWith(commit.toLowerCase())
    )
      return [];
    const urls = [...links.matchAll(/href=["']([^"']+)["']|\]\((https?:\/\/[^\s)]+)\)/gu)].flatMap(
      (match) => match[1] ?? match[2] ?? [],
    );
    return deployment(worker, status, urls);
  });
}

export function cloudflareDeploymentComments(
  comments: ReadonlyArray<Comment | null>,
  headSha: string,
): ReadonlyArray<PullRequestDeployment> {
  const deployments = new Map<string, PullRequestDeployment>();
  for (const comment of comments
    .filter((value) => value !== null)
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
    if (
      comment.isMinimized ||
      comment.author?.__typename !== "Bot" ||
      comment.author.login !== "cloudflare-workers-and-pages"
    )
      continue;
    for (const value of fromComment(comment.body, headSha)) {
      if (!deployments.has(value.environment)) deployments.set(value.environment, value);
    }
  }
  return [...deployments.values()];
}
