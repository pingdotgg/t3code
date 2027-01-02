import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { PullRequestDetail } from "@t3tools/contracts/pullRequest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import { storedJson } from "../../lib/storage.ts";
import { PullRequestRefArgs } from "./pullRequestRef.ts";

// apps/web's cold-start detail snapshots (pullRequestDetail.logic.ts), in its keys and shape, so a
// pull request either app opened lately paints at once while the host is asked again.

const INDEX = storedJson("t3.pullRequests.recentDetails", Schema.Array(Schema.Unknown));
const LIMIT = 20;
const DetailJson = Schema.fromJsonString(PullRequestDetail);
const decodeDetail = Schema.decodeUnknownOption(DetailJson);
const encodeDetail = Schema.encodeOption(DetailJson);

const storage = (): Storage | null => {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
};

interface SnapshotRef {
  readonly environmentId: string;
  readonly projectId: string;
  readonly host?: string | undefined;
  readonly repository: string;
  readonly number: number;
}

const refOf = (reference: PullRequestRefArgs): SnapshotRef => ({
  environmentId: reference.environmentId,
  projectId: reference.projectId,
  ...(reference.host.length === 0 ? {} : { host: reference.host }),
  repository: reference.repository,
  number: reference.number,
});

/** apps/web's pullRequestDetailSnapshotKey. */
const snapshotKey = (ref: SnapshotRef) =>
  ref.host
    ? `t3.pullRequests.detail:${JSON.stringify([ref.environmentId, ref.projectId, ref.host.toLowerCase(), ref.repository.toLowerCase(), ref.number])}`
    : `t3.pullRequests.detail:${ref.environmentId}:${ref.projectId}:${ref.repository}#${ref.number}`;

/** apps/web's resolveDisplayedPullRequestDetail for a cached detail: only the one asked for. */
const matches = (detail: PullRequestDetail, ref: SnapshotRef) => {
  if (
    detail.projectId !== ref.projectId ||
    detail.repository.toLowerCase() !== ref.repository.toLowerCase() ||
    detail.number !== ref.number
  ) {
    return false;
  }
  if (ref.host === undefined) return true;
  const link = sourceControlClients.parseChangeRequestUrl(detail.url)?.link;
  return link !== undefined && (link.authority ?? link.host) === ref.host.toLowerCase();
};

/** apps/web's readPullRequestDetailSnapshot. */
const readPullRequestDetailSnapshot = (reference: PullRequestRefArgs): PullRequestDetail | null => {
  const ref = refOf(reference);
  try {
    const store = storage();
    const raw =
      store?.getItem(snapshotKey(ref)) ??
      (ref.host === undefined ? null : store?.getItem(snapshotKey({ ...ref, host: undefined })));
    if (raw === null || raw === undefined) return null;
    return Option.match(decodeDetail(raw), {
      onNone: () => null,
      onSome: (detail) => (matches(detail, ref) ? detail : null),
    });
  } catch {
    return null;
  }
};

/** apps/web's writePullRequestDetailSnapshot: the newest 20 pull requests keep a snapshot. */
export const writePullRequestDetailSnapshot = (
  reference: PullRequestRefArgs,
  detail: PullRequestDetail,
): void => {
  const store = storage();
  const raw = Option.getOrNull(encodeDetail(detail));
  if (store === null || raw === null) return;
  try {
    const key = snapshotKey(refOf(reference));
    const recent = INDEX.readOr([]).flatMap((entry) =>
      typeof entry === "string" && entry !== key ? [entry] : [],
    );
    recent.push(key);
    for (const evicted of recent.splice(0, recent.length - LIMIT)) store.removeItem(evicted);
    INDEX.write(recent);
    store.setItem(key, raw);
  } catch {
    // A full storage keeps no snapshot; the host is asked as before.
  }
};

/** The pull request's last saved detail, which the panel shows until the host answers. */
export class GetCachedPullRequestDetail extends Query.Service<GetCachedPullRequestDetail>()(
  "pullRequests/GetCachedPullRequestDetail",
  {
    args: { reference: PullRequestRefArgs },
    success: Schema.NullOr(PullRequestDetail),
    // Read at each open: the host's answer replaces it on screen and in storage.
    staleTime: "0 millis",
  },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ reference }) => Effect.sync(() => readPullRequestDetailSnapshot(reference))),
  );
}
