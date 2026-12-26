import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { createFileRoute } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  boundPullRequestFilterText,
  type PullRequestListSort,
} from "../components/pullRequest/pullRequestListPreferences";
import { SORT_OPTIONS } from "../components/pullRequest/pullRequestListOptions";
import { type PullRequestsSearch } from "../components/pullRequest/usePullRequestListView";
import { PullRequestsPage } from "../components/pullRequest/PullRequestsPage";
import { redirect } from "@tanstack/react-router";
import { isProductFeatureShown } from "../product/productFlags";

const MAX_SEARCH_LABEL_CANDIDATES = 100;
const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeProjectId = Schema.decodeUnknownOption(ProjectId);

function searchString(value: unknown, maxLength: number) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLength) : undefined;
}

function pullRequestSearchLabels(raw: unknown): PullRequestsSearch["labels"] {
  const values = (Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : []).slice(
    0,
    MAX_SEARCH_LABEL_CANDIDATES,
  );
  const labels: Array<string> = [];
  const seen = new Set<string>();
  for (const rawValue of values) {
    if (typeof rawValue !== "string") continue;
    const value = boundPullRequestFilterText(rawValue.trim());
    const key = value.toLowerCase();
    if (value.length === 0 || seen.has(key)) continue;
    labels.push(value);
    seen.add(key);
    if (labels.length === 10) break;
  }
  return labels.length === 0 ? undefined : labels;
}

export const Route = createFileRoute("/_chat/pull-requests")({
  beforeLoad: () => {
    if (!isProductFeatureShown("pullRequests")) throw redirect({ to: "/", replace: true });
  },
  // Include every optional key as explicit undefined when invalid so raw parent search values do
  // not survive the router's search merge.
  validateSearch: (raw: Record<string, unknown>): PullRequestsSearch => ({
    selectedUrl: searchString(raw.selectedUrl, 4096),
    involvement:
      raw.involvement === "reviewing" || raw.involvement === "authored" ? raw.involvement : "all",
    state:
      raw.state === "closed" || raw.state === "merged" || raw.state === "all" ? raw.state : "open",
    sort: SORT_OPTIONS.some((option) => option.value === raw.sort)
      ? (raw.sort as PullRequestListSort)
      : undefined,
    repository: searchString(raw.repository, 200),
    number:
      typeof raw.number === "number" && Number.isInteger(raw.number) && raw.number > 0
        ? raw.number
        : undefined,
    projectId: Option.getOrUndefined(decodeProjectId(raw.projectId)),
    environmentId: Option.getOrUndefined(decodeEnvironmentId(raw.environmentId)),
    host:
      typeof raw.host === "string"
        ? boundPullRequestFilterText(raw.host.trim()) || undefined
        : undefined,
    selectedProjectId: Option.getOrUndefined(decodeProjectId(raw.selectedProjectId)),
    selectedHost: searchString(raw.selectedHost, 200),
    selectedEnvironmentId: Option.getOrUndefined(decodeEnvironmentId(raw.selectedEnvironmentId)),
    q:
      typeof raw.q === "string" && raw.q
        ? boundPullRequestFilterText(raw.q) || undefined
        : undefined,
    draft: raw.draft === "only" || raw.draft === "hide" ? raw.draft : undefined,
    review:
      raw.review === "approved" ||
      raw.review === "changes-requested" ||
      raw.review === "review-required" ||
      raw.review === "none"
        ? raw.review
        : undefined,
    checks: raw.checks === "passing" || raw.checks === "failing" ? raw.checks : undefined,
    author:
      typeof raw.author === "string"
        ? boundPullRequestFilterText(raw.author.trim()) || undefined
        : undefined,
    labels: pullRequestSearchLabels(raw.labels),
  }),
  component: PullRequestsPage,
});
