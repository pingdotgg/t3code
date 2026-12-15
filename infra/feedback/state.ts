// oxlint-disable effecttsgo/global-date, effecttsgo/crypto-random-uuid -- Durable Object transitions run synchronously in storage transactions.
import type { FeedbackFixInput, FeedbackFixReceipt } from "@t3tools/contracts/feedbackFix";
import { scrubFeedback } from "@t3tools/shared/scrubFeedback";
import { isSha, refused, type Run } from "./control.ts";

type Submission = Extract<FeedbackFixInput, { action: "submit" }>;
export const smokeAccount = "ci:smoke";
export const day = 86_400_000;
export type Status = FeedbackFixReceipt["status"];
export interface Job {
  id: string;
  account: string;
  request: string;
  platform: Submission["platform"];
  text: string;
  base: string;
  created: number;
  updated: number;
  status: Status;
  note: string;
  run: string | null;
  patch: string;
  commitId: string | null;
  verifiedRun: string | null;
  approval: string | null;
  lease: string | null;
  sent: boolean;
  notificationId?: string;
  cancelRemote: boolean;
  attempts: number;
}

export const receipt = ({ id, text, status, note, commitId }: Job): FeedbackFixReceipt => ({
  id,
  text,
  status,
  note,
  commitId,
});

export function submission(account: string, data: Submission, base: string, now: number): Job {
  const text = scrubFeedback(data.text, [], 2000).trim();
  if (!text || !isSha(base)) throw refused(400, "Invalid submission.");
  return {
    id: crypto.randomUUID(),
    account,
    request: data.id,
    text,
    platform: data.platform,
    base,
    created: now,
    updated: now,
    status: "queued",
    note: "Waiting for a private sandbox.",
    run: null,
    patch: "",
    commitId: null,
    verifiedRun: null,
    approval: null,
    lease: null,
    sent: true,
    cancelRemote: false,
    attempts: 0,
  };
}

export function transition(job: Job, status: Status, note: string): Job {
  const keepPatch = status === "verifying" || status === "review" || status === "publishing";
  return {
    ...job,
    status,
    note,
    updated: Date.now(),
    attempts: 0,
    approval: null,
    sent: !job.run || status === "queued" || status === "working",
    notificationId: crypto.randomUUID(),
    patch: keepPatch ? job.patch : "",
    lease: null,
  };
}

export function progress(job: Job, result: Run): Job {
  if (job.status !== "working" || result.id !== job.run) return job;
  if (result.status === "failed")
    return transition(job, "failed", "The private sandbox could not prepare a change.");
  if (result.status === "cancelled") return transition(job, "cancelled", "Sandbox cancelled.");
  if (result.status !== "succeeded") return job;
  const patch = result.outputs?.["change.patch"];
  if (!patch?.trim() || new TextEncoder().encode(patch).length > 24000) {
    return transition(job, "failed", "No small change was proposed.");
  }
  return transition(
    { ...job, patch },
    "verifying",
    "The sandbox finished. Independent checks are pending.",
  );
}

export function cancel(job: Job): Job {
  if (!["queued", "working", "verifying", "review"].includes(job.status))
    throw refused(409, "This change can no longer be cancelled.");
  return transition(
    {
      ...job,
      cancelRemote: job.status === "working" || (job.status === "queued" && job.attempts > 0),
    },
    "cancelled",
    "Cancelled by requester.",
  );
}

export function decide(job: Job, commit: string, action: string, current: string): Job {
  if (job.status !== "review" || !job.verifiedRun || !isSha(commit) || job.commitId !== commit) {
    throw refused(409, "This revision is no longer awaiting review.");
  }
  if (action === "decline") return transition(job, "declined", "Declined in review.");
  if (job.account === smokeAccount) throw refused(403, "Deployment checks cannot publish.");
  if (action !== "publish") throw refused(400, "Choose a decision.");
  if (current !== job.base)
    return transition(job, "stale", "Main changed. Submit again for a fresh review.");
  return transition(job, "publishing", "Approved for main. Publication is pending.");
}

export function finish(job: Job, run: string, success: boolean, current: string): Job {
  if (job.lease !== run) throw refused(409, "Workflow does not own this change.");
  if (job.status === "publishing" && job.commitId === current && job.verifiedRun) {
    return transition(job, "published", "On main.");
  }
  if (job.base !== current)
    return transition(job, "stale", "Main changed. Submit again for a fresh review.");
  if (job.status === "verifying" && success && isSha(job.commitId) && job.patch) {
    return transition(
      { ...job, verifiedRun: run },
      "review",
      "The exact candidate passed independent checks.",
    );
  }
  return transition(
    job,
    "failed",
    job.status === "verifying"
      ? "Independent checks failed."
      : "Publication could not be confirmed.",
  );
}
