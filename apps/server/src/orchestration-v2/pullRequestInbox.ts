import { pullRequestDigest as digest } from "@t3tools/shared/threadPullRequests";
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

const meaningfulBody = (remark: PullRequestComment) => {
  const body = remark.body.replace(/\r\n?/g, "\n");
  const login = remark.author?.login.toLowerCase().replace(/\[bot\]$/, "");
  const bot =
    remark.author?.isBot ||
    remark.author?.login.endsWith("[bot]") ||
    login === "macroscopeapp" ||
    login === "coderabbitai";
  if (!bot) return body;
  const visible = body.replaceAll(/<!--[\s\S]*?-->/g, "").trim();
  if (
    /^(?:[⏳🔄▶️ ]*)?(?:re[- ]?checking|re[- ]?reviewing|review in progress)[ .…!]*$/iu.test(
      visible,
    )
  )
    return "";
  if (
    login === "macroscopeapp" &&
    /^Dismissing prior approval to re-evaluate [a-f0-9]{7,40}\.?$/i.test(visible)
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
  if (detail.state !== "open") return { next: watch };
  const { status: _status, interrupted: _interrupted, ...retainedInbox } = inbox;
  if (!inbox.once && detail.isDraft && !inbox.followUpAt)
    return { next: inbox.interrupted ? { ...watch, inbox: retainedInbox } : watch };

  const report = evaluatePullRequestWatch(watch, detail, remarks, now);
  const activating = !inbox.once && inbox.followUpAt === undefined;
  const followUpAt = inbox.once
    ? undefined
    : (inbox.followUpAt ??
      DateTime.formatIso(DateTime.makeUnsafe(now + settings.followUpDays * 86_400_000)));
  const due = followUpAt && !inbox.notifiedAt && now >= Date.parse(followUpAt);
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
  const names = inbox.once ? [] : detail.labels.map((label) => label.name);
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
    ...(report.next.conflicting ? ["conflict"] : []),
    ...(report.next.rebaseRequired === true ? ["rebase"] : []),
    ...(detail.reviewDecision === "changes-requested" ? ["changes-requested"] : []),
  ];
  const oldBlockers = new Set(digests["$blockers"]?.split(",").filter(Boolean));
  if (detail.mergeability === "mergeable") oldBlockers.delete(digest("conflict"));
  const known = blockers.map((blocker) =>
    digest(blocker.includes(":") ? `${report.next.headSha}:${blocker}` : blocker),
  );
  const newBlockers = blockers.filter((_, i) => !oldBlockers.has(known[i]!));
  // An incomplete response can establish a failure, but cannot clear one.
  digests["$blockers"] = detail.checks.some((check) => check.placeholder)
    ? [...new Set([...oldBlockers, ...known])].join(",")
    : known.join(",");
  const reasons: string[] = [];
  const removal = report.changes.find((change) => change.kind === "merge-queue-removed");
  if (removal)
    reasons.push(
      removal.reason ? "Removed from merge queue · " + removal.reason : "Removed from merge queue",
    );
  if (inbox.once) {
    if (watch.headSha && report.next.headSha !== watch.headSha) reasons.push("New commits");
    if (
      report.changes.some(
        (change) => change.kind === "checks-passed" || change.kind === "checks-finished",
      )
    )
      reasons.push("Checks finished");
    if (
      detail.reviewDecision === "approved" &&
      inbox.reviewDecision !== undefined &&
      inbox.reviewDecision !== "approved"
    )
      reasons.push("Approved");
    if (
      watch.awaitingBaseline === "all" &&
      !report.changes.some((change) => change.kind === "checks-failed")
    )
      newBlockers.length = 0;
  }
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
  const nextInbox = {
    ...retainedInbox,
    ...(followUpAt ? { followUpAt } : { reviewDecision: detail.reviewDecision ?? null }),
    ...(due ? { notifiedAt: at } : {}),
    labels,
    digests: {
      ...Object.fromEntries(
        Object.entries(digests)
          .filter(([key]) => key !== "$blockers")
          // Keep a full page of GitHub comments independently of the blocker digest.
          .slice(-100),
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
              : removal || newBlockers.length || newlyMatched.length
                ? ("blocked" as const)
                : due
                  ? ("follow-up" as const)
                  : ("activity" as const),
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
  closedBy?: string,
): PullRequestInboxNotice {
  const closedAt = Date.parse(link.snapshot?.closedAt ?? "");
  let explanation: { author: string; text: string; at: string; url: string } | undefined;
  const closer = closedBy?.toLowerCase().replace(/\[bot\]$/, "");
  for (const remark of remarks ?? []) {
    if (!remark.author) continue;
    const sameActor = closer === remark.author.login.toLowerCase().replace(/\[bot\]$/, "");
    if (
      closer
        ? !sameActor
        : remark.kind !== "issue-comment" && remark.author.login !== link.snapshot?.author?.login
    )
      continue;
    const created = Date.parse(remark.createdAt);
    const age = closedAt - created;
    if (!Number.isFinite(age) || age < -60_000 || age > 86_400_000) continue;
    const text = remark.body
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/^\s*>[^\n]*/gm, "")
      .trim();
    if (
      !text ||
      /^(?:I(?:'m| am) )?clos(?:ing|ed?)(?: (?:this|the))?(?: (?:pr|pull request))?[.! ]*$/i.test(
        text,
      )
    )
      continue;
    // Only label an explicit closing statement as a reason. A nearby remark from
    // the closer may instead be a question or an unrelated review.
    const explicit =
      /^(?:I(?:'m| am| will be| have been)?\s+)?clos(?:e|ing|ed)(?:\s+(?:this|the)(?:\s+(?:pull request|PR))?)?(?:\s+(?:because|as|since|in favou?r of|due to|for)\s+|:\s*)\S/i.test(
        text,
      );
    const triage =
      sameActor &&
      remark.kind === "issue-comment" &&
      age < 300_000 &&
      (/\b(?:closing|being closed|we are closing|close this (?:pr|pull request))\b/i.test(text) ||
        /\brequires .{0,32}prior approval\b/i.test(text));
    if (!explicit && !triage) continue;
    if (explanation && Date.parse(explanation.at) >= created) continue;
    explanation = {
      author: remark.author.login,
      at: remark.createdAt,
      text,
      url: remark.url ?? link.url,
    };
  }
  return {
    kind: "closed",
    at: DateTime.formatIso(DateTime.makeUnsafe(now)),
    summary: explanation
      ? `Closed without merging. ${explanation.author} (${explanation.at}): “${excerpt(explanation.text)}”`
      : remarks === null || !Number.isFinite(closedAt)
        ? "Closed without merging. Couldn’t verify the reason."
        : "Closed without merging. No explicit closing reason was identified in the PR discussion.",
    url: explanation?.url ?? link.url,
  };
}
