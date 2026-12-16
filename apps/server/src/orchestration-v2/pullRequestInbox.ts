// oxlint-disable-next-line effecttsgo/node-builtin-import -- The synchronous evaluator stores only short fingerprints, never whole comment bodies.
import * as NodeCrypto from "node:crypto";
import * as DateTime from "effect/DateTime";
import type {
  PullRequestComment,
  PullRequestDetail,
  PullRequestInboxNotice,
  ThreadPullRequestLink,
  ThreadPullRequestWatch,
} from "@t3tools/contracts";
import type { PullRequestTrackingSettings } from "@t3tools/shared/projectSettings";
import { evaluatePullRequestWatch, pullRequestRemarkSnippet } from "./pullRequestWatch.ts";

const digest = (value: string) => NodeCrypto.hash("sha256", value).slice(0, 16);
const meaningfulBody = (remark: PullRequestComment) => {
  const body = remark.body.replace(/\r\n?/g, "\n");
  const login = remark.author?.login.toLowerCase().replace(/\[bot\]$/, "");
  const bot =
    remark.author?.isBot ||
    remark.author?.login.endsWith("[bot]") ||
    login === "macroscopeapp" ||
    login === "coderabbitai";
  if (!bot) return body;
  if (
    login === "macroscopeapp" &&
    /^Dismissing prior approval to re-evaluate [a-f0-9]{7,40}\.?$/i.test(
      body.replaceAll(/<!--[\s\S]*?-->/g, "").trim(),
    )
  )
    return "";
  // Strip whole progress lines only. A finding in the same edit still changes the digest.
  const content = body
    .replace(
      /^[ \t]*(?:[⏳🔄▶️ ]*)?(?:re[- ]?checking|re[- ]?reviewing|review in progress)(?:[ .…!]*)(?:\r?\n|$)/gimu,
      "",
    )
    .trim();
  if (login !== "coderabbitai") return content;
  return content
    .replace(
      /<!-- coderabbit-ai-generated:v1 -->\s*<!-- This is an auto-generated reply by CodeRabbit -->\s*<!-- CodeRabbit review command invocation: [^\n]* -->\s*<details>\s*<summary>Actions? performed<\/summary>\s*<dl>\s*<dd>\s*<br>\s*(?:Full review|Review) triggered\.\s*> Note: CodeRabbit is an incremental review system and does not re-review already reviewed commits\.\s*<\/dd>\s*<\/dl>\s*<\/details>/g,
      "",
    )
    .trim();
};
const remarkDigest = (remark: PullRequestComment, body: string) =>
  digest(JSON.stringify([remark.kind, body, remark.reviewState, remark.path]));
const remarkKey = (remark: PullRequestComment) => digest(`${remark.kind}:${remark.id}`);
const excerpt = (body: string) =>
  pullRequestRemarkSnippet(body.replace(/^#{1,6}\s+/gm, "").replaceAll("**", ""));

export function evaluatePullRequestInbox(input: {
  watch: ThreadPullRequestWatch;
  detail: Parameters<typeof evaluatePullRequestWatch>[1] &
    Pick<
      PullRequestDetail,
      "state" | "isDraft" | "labels" | "labelsComplete" | "reviewDecision" | "url"
    >;
  remarks: readonly PullRequestComment[] | null;
  now: number;
  settings: PullRequestTrackingSettings;
}): { next: ThreadPullRequestWatch; notice?: PullRequestInboxNotice } {
  const { watch, detail, remarks, now, settings } = input;
  const inbox = watch.inbox!;
  if (detail.state !== "open" || (detail.isDraft && !inbox.followUpAt)) return { next: watch };

  const report = evaluatePullRequestWatch(watch, detail, remarks, now);
  const activating = inbox.followUpAt === undefined;
  const followUpAt =
    inbox.followUpAt ??
    DateTime.formatIso(DateTime.makeUnsafe(now + settings.followUpDays * 86_400_000));
  const due = !inbox.notifiedAt && now >= Date.parse(followUpAt);
  const digests: Record<string, string> = { ...inbox.digests };
  const own = (detail.viewer ?? detail.author?.login)?.toLowerCase();
  const feedback: PullRequestComment[] = [];
  for (const remark of remarks ?? []) {
    const key = remarkKey(remark);
    const previous = digests[key];
    const body = meaningfulBody(remark);
    if (
      !body &&
      (remark.reviewState === null || remark.reviewState === "COMMENTED" || remark.body.trim())
    ) {
      // A subsequent finding may share this progress edit's host timestamp.
      digests[key] ??= "";
      continue;
    }
    const current = remarkDigest(remark, body);
    const timestamp = Date.parse(remark.editedAt ?? remark.createdAt);
    const fresh =
      timestamp > Date.parse(watch.remarksThrough) ||
      (timestamp === Date.parse(watch.remarksThrough) && !watch.remarkIds.includes(remark.id));
    if (
      (own === undefined || remark.author?.login.toLowerCase() !== own) &&
      previous !== current &&
      (previous !== undefined || fresh)
    )
      feedback.push(remark);
    digests[key] = current;
  }
  const names = detail.labels.map((label) => label.name);
  const previousLabels = new Set(inbox.labels ?? []);
  const newlyMatched = names.filter(
    (name) => settings.labels[name]?.action === "wake" && (activating || !previousLabels.has(name)),
  );
  // An incomplete page can add evidence, but cannot prove that a label disappeared.
  const labels =
    detail.labelsComplete === true ? names : [...new Set([...previousLabels, ...names])];
  const statusLabel = labels.find((name) => settings.labels[name]?.action === "status");
  const status = statusLabel && (settings.labels[statusLabel]?.text?.trim() || statusLabel);
  const blockers = [
    ...detail.checks
      .filter(
        (check) =>
          check.placeholder !== true &&
          (check.status === "failure" ||
            check.status === "cancelled" ||
            check.status === "action-required"),
      )
      .map((check) => `${check.status}:${check.name}`),
    ...(detail.mergeability === "conflicting" ? ["conflict"] : []),
    ...(detail.rebaseRequired === true ? ["rebase"] : []),
    ...(detail.reviewDecision === "changes-requested" ? ["changes-requested"] : []),
  ];
  const oldBlockers = new Set((digests["$blockers"] ?? "").split(","));
  const newBlockers = blockers.filter((blocker) => !oldBlockers.has(digest(blocker)));
  if (!detail.checks.some((check) => check.placeholder === true))
    digests["$blockers"] = blockers.map(digest).join(",");
  const reasons: string[] = [];
  if (feedback.length) {
    const first = feedback[feedback.length - 1]!;
    reasons.push(
      `${first.author?.login ?? "Someone"}: ${excerpt(meaningfulBody(first)) || first.reviewState || "New review"}`,
    );
  }
  if (newBlockers.length)
    reasons.push(
      ...newBlockers
        .slice(0, 3)
        .map((blocker) =>
          blocker
            .replace("failure:", "Failed check · ")
            .replace("action-required:", "Needs approval · "),
        ),
    );
  if (newlyMatched.length)
    reasons.push(...newlyMatched.map((name) => settings.labels[name]?.text?.trim() || name));
  if (due) reasons.push("Still open. Follow-up is due");
  const at = DateTime.formatIso(DateTime.makeUnsafe(now));
  const { status: _status, interrupted: _interrupted, ...retainedInbox } = inbox;
  const nextInbox = {
    ...retainedInbox,
    followUpAt,
    ...(due ? { notifiedAt: at } : {}),
    labels,
    digests: {
      ...Object.fromEntries(
        Object.entries(digests)
          .filter(([key]) => key !== "$blockers")
          .slice(-63),
      ),
      ...(digests["$blockers"] === undefined ? {} : { $blockers: digests["$blockers"] }),
    },
    ...(status ? { status } : {}),
  };
  return {
    next: { ...report.next, inbox: nextInbox },
    ...(reasons.length
      ? {
          notice: {
            kind: feedback.length
              ? ("feedback" as const)
              : newBlockers.length || newlyMatched.length
                ? ("blocked" as const)
                : ("follow-up" as const),
            at,
            summary: reasons.join(" · ").slice(0, 480),
            url: feedback.at(-1)?.url ?? detail.url,
          },
        }
      : {}),
  };
}

export function closedPullRequestNotice(
  link: ThreadPullRequestLink,
  remarks: readonly PullRequestComment[] | null,
  now: number,
): PullRequestInboxNotice {
  const closedAt = Date.parse(link.snapshot?.closedAt ?? "");
  const explanation = remarks?.findLast((remark) => {
    const created = Date.parse(remark.createdAt);
    if (
      !remark.author ||
      !Number.isFinite(closedAt) ||
      created > closedAt ||
      closedAt - created > 86_400_000
    )
      return false;
    // Quote explicit closing statements, never infer motive from the last review or a label.
    return /^(?:I(?:'m| am| will be| have been)?\s+)?clos(?:e|ing|ed)(?:\s+(?:this|the)(?:\s+(?:pull request|PR))?)?(?:\s+(?:because|as|since|in favor of|in favour of|due to)\s+|:\s*)\S/i.test(
      remark.body.trim(),
    );
  });
  return {
    kind: "closed",
    at: DateTime.formatIso(DateTime.makeUnsafe(now)),
    summary: explanation
      ? `Closed without merging. ${explanation.author!.login} (${explanation.createdAt}): “${excerpt(explanation.body)}”`
      : remarks === null
        ? "Closed without merging. Couldn’t verify the reason yet."
        : "Closed without merging. No explicit closing reason was identified in the PR discussion.",
    url: explanation?.url ?? link.url,
  };
}
