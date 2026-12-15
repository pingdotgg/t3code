// oxlint-disable effecttsgo/global-date, effecttsgo/global-fetch -- Durable Object alarms and outbound webhooks use the Workers runtime.
import { DurableObject } from "cloudflare:workers";
import * as Schema from "effect/Schema";
import {
  FEEDBACK_ORIGIN,
  FeedbackFixInput,
  isFeedbackUsername,
} from "@t3tools/contracts/feedbackFix";
import {
  account,
  dispatchWorkflow,
  reviewAccess,
  runSummary,
  isSha,
  lookupRun,
  mainHead,
  profile,
  refused,
  isRefused,
  runRequest,
  workflow,
} from "./control.ts";
import { clientMetadata, fromReview, ReviewSessions, signIn } from "./review.ts";
import { inboxPage, reviewError, signInPage, type InboxRow } from "./inbox.ts";
import styles from "./inbox.css";
import icon from "../../apps/web/public/favicon-32x32.png";
import client from "./inbox.client.js";
import {
  cancel,
  day,
  decide,
  finish,
  progress,
  recheck,
  registerCandidate,
  receipt,
  smokeAccount,
  submission,
  transition,
  type Job,
} from "./state.ts";

interface Bindings {
  FEEDBACK: DurableObjectNamespace<Feedback>;
  CONNECT: { feedbackUsername(account: string): Promise<string | null> };
  SBX_RUN_KEY: string;
  SBX_DISPATCH_KEY: string;
  SESSION_KEY: string;
  GROK_HOOK?: string;
  GROK_KEY?: string;
}

const json = (data: unknown, status = 200) =>
  Response.json(data, {
    status,
    headers: { "cache-control": "no-store" },
  });
const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type",
};
const decodeInput = Schema.decodeUnknownOption(FeedbackFixInput);
const paths = /^\/review(?:\/([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}))?(?:\/(login|logout))?$/;
const isBody = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

async function body(request: Request): Promise<Record<string, unknown>> {
  if (
    request.method !== "POST" ||
    request.headers.get("content-type")?.split(";")[0] !== "application/json"
  ) {
    throw refused(415, "Send JSON by POST.");
  }
  const data = await request.json().catch(() => null);
  if (!isBody(data)) throw refused(400, "Invalid request.");
  return data;
}

export default {
  async fetch(request: Request, env: Bindings) {
    const url = new URL(request.url);
    if (request.method === "GET") {
      if (url.pathname === "/" || url.pathname === "/review/")
        return Response.redirect(FEEDBACK_ORIGIN + "/review", 302);
      if (url.pathname === "/oauth/review.json") return clientMetadata();
      if (url.pathname === "/oauth/client.json") return clientMetadata(true);
      if (url.pathname === "/favicon.ico")
        return new Response(icon, {
          headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" },
        });
      if (url.pathname === "/inbox.css" || url.pathname === "/inbox.js") {
        const css = url.pathname === "/inbox.css";
        return new Response(css ? styles : client, {
          headers: {
            "content-type": (css ? "text/css" : "text/javascript") + "; charset=utf-8",
            "cache-control": "no-cache",
            "x-content-type-options": "nosniff",
          },
        });
      }
    }
    const submit = url.pathname === "/feedback";
    if (submit && request.method === "OPTIONS")
      return new Response(null, { status: 204, headers: cors });
    const ready = !!(env.SBX_RUN_KEY && env.SBX_DISPATCH_KEY && env.SESSION_KEY);
    if (url.pathname === "/health") return json({ ready }, ready ? 200 : 503);
    if (!ready) return json({ error: "Feedback is unavailable." }, 503);
    let response: Response;
    try {
      if (request.method === "POST") {
        const max = url.pathname === "/ci/candidate" ? 65536 : 16384;
        const size = Number(request.headers.get("content-length") ?? "NaN");
        if (!(size >= 0 && size <= max)) throw refused(413, "Invalid request size.");
      }
      const inbox = env.FEEDBACK.getByName("inbox");
      if (url.pathname === "/dispatch" && request.method === "GET")
        return json({ pending: await inbox.pending() });
      if (submit) {
        const user = await account(request);
        const decoded = decodeInput(await body(request));
        if (decoded._tag !== "Some") throw refused(400, "Invalid feedback.");
        response = await inbox.manage(user, decoded.value);
      } else if (url.pathname.startsWith("/ci/")) {
        const event = url.pathname.slice(4);
        const run = await workflow(request, event === "finish");
        response = await inbox.ci(event, run.id, run.sha, await body(request));
      } else if (url.pathname === "/oauth/callback" && request.method === "GET") {
        response = await inbox.review(request, "", "callback");
      } else {
        const match = paths.exec(url.pathname);
        if (!match) return json({ error: "Not found." }, 404);
        const run = match[1] ?? "";
        if (match[2] === "login") return await signIn(request, run, env.SESSION_KEY);
        response = await inbox.review(request, run, match[2] === "logout" ? "logout" : "review");
      }
    } catch (error) {
      response = failure(error);
    }
    if (!submit) {
      if (
        response.status >= 400 &&
        request.headers.get("accept")?.includes("text/html") &&
        (url.pathname === "/oauth/callback" || paths.test(url.pathname))
      ) {
        return reviewError(paths.exec(url.pathname)?.[1] ?? "", response.status);
      }
      return response;
    }
    return new Response(response.body, {
      status: response.status,
      headers: { ...cors, "content-type": "application/json", "cache-control": "no-store" },
    });
  },
};

function failure(error: unknown) {
  return isRefused(error)
    ? json({ error: error.message }, error.status)
    : json({ error: "Feedback is temporarily unavailable." }, 503);
}

interface EventRow {
  id: string;
  run: string;
  state: string;
  attempts: number;
}

const jobOf = (row?: { data: string }) => (row ? (JSON.parse(row.data) as Job) : null);
// A new review after approval expiry is a separate event. Old jobs used one ID per status.
const notificationId = (job: Job) => job.notificationId ?? job.id + "." + job.status;
const jobId = (value: unknown) => typeof value === "string" && /^[0-9a-f-]{36}$/.test(value);
const actionsUrl = "https://github.com/colechristini/t3code/actions/workflows/feedback.yml";

export class Feedback extends DurableObject<Bindings> {
  private readonly sql = this.ctx.storage.sql;
  private readonly sessions = new ReviewSessions(this.sql, this.env.SESSION_KEY);

  constructor(ctx: DurableObjectState, env: Bindings) {
    super(ctx, env);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY, account TEXT NOT NULL, request TEXT NOT NULL, created INTEGER NOT NULL,
      run TEXT UNIQUE, lease TEXT UNIQUE, state TEXT NOT NULL, next INTEGER, data TEXT NOT NULL,
      UNIQUE(account,request));
      CREATE INDEX IF NOT EXISTS jobs_due ON jobs(next);
      CREATE INDEX IF NOT EXISTS jobs_owner ON jobs(account,created);
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY, run TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        next INTEGER NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, status INTEGER NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS claims (id TEXT PRIMARY KEY, created INTEGER NOT NULL);`);

    // The queue rewrites data from snapshots across awaits. Store names separately so
    // an in-flight status change cannot undo a lookup, or vice versa.
    if (
      !this.sql
        .exec("PRAGMA table_info(jobs)")
        .toArray()
        .some((row) => row.name === "username")
    )
      this.sql.exec("ALTER TABLE jobs ADD COLUMN username TEXT");
    // Existing proposals from before automatic dispatch have no alarm.
    const waiting = this.sql.exec(
      "UPDATE jobs SET next=? WHERE state IN ('verifying','publishing') AND lease IS NULL AND next IS NULL",
      Date.now(),
    );
    if (waiting.rowsWritten) this.ctx.waitUntil(this.wake());
    const missing = this.sql
      .exec<{ account: string }>(
        "SELECT DISTINCT account FROM jobs WHERE username IS NULL AND account<>? AND created>? LIMIT 10",
        smokeAccount,
        Date.now() - 7 * day,
      )
      .toArray();
    for (const row of missing) this.ctx.waitUntil(this.recordUsername(row.account));
  }

  private async recordUsername(account: string) {
    const username = await this.env.CONNECT.feedbackUsername(account).catch(() => null);
    if (isFeedbackUsername(username))
      this.sql.exec(
        "UPDATE jobs SET username=? WHERE account=? AND username IS NULL",
        username,
        account,
      );
  }

  private find(column: "id" | "run" | "lease", value: string) {
    return jobOf(
      this.sql
        .exec<{ data: string }>(`SELECT data FROM jobs WHERE ${column} = ?`, value)
        .toArray()[0],
    );
  }

  private save(job: Job, next: number | null = null) {
    if (!job.lease && (job.status === "verifying" || job.status === "publishing")) {
      next ??= Date.now();
      if (job.status === "publishing" && job.approvalExpires)
        next = Math.min(next, job.approvalExpires);
    }
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        `INSERT INTO jobs(id,account,request,created,run,lease,state,next,data)
        VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET run=excluded.run,lease=excluded.lease,
        state=excluded.state,next=excluded.next,data=excluded.data`,
        job.id,
        job.account,
        job.request,
        job.created,
        job.run,
        job.lease,
        job.status,
        next,
        JSON.stringify({ ...job, sent: true }),
      );
      if (!job.sent && job.run && this.env.GROK_HOOK && this.env.GROK_KEY) {
        this.sql.exec(
          "INSERT OR IGNORE INTO events(id,run,state,next,created) VALUES(?,?,?,?,?)",
          notificationId(job),
          job.run,
          job.status,
          Date.now(),
          Date.now(),
        );
      }
    });
  }

  private async wake() {
    const soon = Date.now() + 100;
    const current = await this.ctx.storage.getAlarm();
    if (!current || current > soon) await this.ctx.storage.setAlarm(soon);
  }

  async manage(user: string, input: FeedbackFixInput) {
    try {
      if (input.action === "submit") {
        const old = () =>
          jobOf(
            this.sql
              .exec<{ data: string }>(
                "SELECT data FROM jobs WHERE account=? AND request=?",
                user,
                input.id,
              )
              .toArray()[0],
          );
        const prior = old();
        const base = prior?.base ?? (await mainHead());
        const proposed = submission(user, input, base, Date.now());
        const existing = prior ?? old();
        if (existing) {
          if (existing.text !== proposed.text || existing.platform !== input.platform)
            throw refused(409, "This submission was already used.");
        } else {
          const count = this.sql
            .exec<{ total: number; own: number }>(
              "SELECT count(*) total,coalesce(sum(account=?),0) own FROM jobs WHERE created>?",
              user,
              Date.now() - day,
            )
            .one();
          if (count.own >= 3 || count.total >= 30)
            throw refused(429, "Daily feedback limit reached.");
          this.save(proposed, Date.now());
          if (user !== smokeAccount) this.ctx.waitUntil(this.recordUsername(user));
        }
        await this.wake();
      } else if (input.action === "cancel") {
        const job = this.find("id", input.id);
        if (!job || job.account !== user) throw refused(404, "Request not found.");
        if (job.status !== "cancelled") {
          const cancelled = cancel(job);
          this.save(cancelled, cancelled.cancelRemote ? Date.now() : null);
          await this.wake();
        }
      }
      return json(
        this.sql
          .exec<{ data: string }>(
            "SELECT data FROM jobs WHERE account=? ORDER BY created DESC LIMIT 20",
            user,
          )
          .toArray()
          .map((row) => receipt(jobOf(row)!)),
      );
    } catch (error) {
      return failure(error);
    }
  }

  async review(request: Request, run: string, route: "callback" | "logout" | "review") {
    try {
      if (route === "callback") return await this.sessions.completeLogin(request);
      if (route === "logout") {
        fromReview(request);
        return await this.sessions.leave(request);
      }
      const viewing = request.method === "GET";
      if (!viewing) fromReview(request);
      const reviewer = await this.sessions.reviewer(request);
      if (!reviewer) {
        if (viewing) return signInPage(run);
        throw refused(403, "Open the review again.");
      }
      if (!(await reviewAccess(reviewer.token))) {
        if (viewing) return signInPage(run, true);
        throw refused(403, "Your account cannot review this change.");
      }
      if (viewing) {
        const since = new URL(request.url).searchParams.get("since");
        if (since) {
          const latest = this.sql
            .exec<{ version: string }>(
              "SELECT count(*) || '-' || coalesce(max(json_extract(data, '$.updated')), 0) AS version FROM jobs",
            )
            .one().version;
          if (since === latest)
            return new Response(null, {
              status: 204,
              headers: { "cache-control": "private, no-store" },
            });
        }
        const summary = run ? await runSummary(reviewer.token, run) : "";
        const response = this.view(
          run,
          reviewer.csrf,
          new URL(request.url).searchParams.has("panel"),
          summary,
        );
        response.headers.set("set-cookie", reviewer.cookie);
        return response;
      }
      if (!run) throw refused(404, "No such request.");
      const data = await request.formData();
      if (data.get("csrf") !== reviewer.csrf) throw refused(403, "Open the review again.");
      const action = String(data.get("decision"));
      const commit = String(data.get("commit"));
      const head = action === "publish" ? await mainHead() : "";
      const job = this.find("run", run);
      if (!job) throw refused(404, "No such request.");
      const result = decide(job, commit, action, head);
      if (action === "publish") {
        const approval = await this.sessions.approvalFor(job, reviewer.id);
        const latest = this.find("run", run);
        if (
          latest?.status !== "review" ||
          latest.commitId !== commit ||
          latest.verifiedRun !== job.verifiedRun
        )
          throw refused(409, "This revision is no longer awaiting review.");
        this.save({ ...result, ...approval });
      } else this.save(result);
      await this.wake();
      return Response.redirect(FEEDBACK_ORIGIN + "/review/" + run, 303);
    } catch (error) {
      return failure(error);
    }
  }

  private view(run: string, csrf: string, panel: boolean, summary: string) {
    const job = run ? (this.find("run", run) ?? this.find("id", run)) : null;
    const username = job
      ? this.sql
          .exec<{ username: string | null }>("SELECT username FROM jobs WHERE id=?", job.id)
          .one().username
      : null;
    const rows =
      panel && job
        ? []
        : this.sql
            .exec<InboxRow>(
              `SELECT coalesce(run,id) AS ref, state AS status, account=? AS smoke, lease IS NOT NULL AS claimed, created, username,
        json_extract(data,'$.updated') AS updated, json_extract(data,'$.platform') AS platform,
        json_extract(data,'$.text') AS text, json_extract(data,'$.commitId') AS commitId
      FROM jobs ORDER BY created DESC`,
              smokeAccount,
            )
            .toArray();
    return inboxPage(rows, job, csrf, { panel, username, summary, missing: !!run && !job });
  }

  async pending() {
    return (
      this.sql
        .exec(
          "SELECT 1 FROM jobs WHERE state IN ('verifying','publishing') AND lease IS NULL LIMIT 1",
        )
        .toArray().length !== 0
    );
  }

  async ci(event: string, workflowId: string, workflowBase: string, data: Record<string, unknown>) {
    try {
      if (event === "smoke") {
        const result = await this.manage(smokeAccount, {
          action: "submit",
          platform: "web",
          id: "smoke-" + workflowId,
          text: "Deployment check. In SidebarChrome.tsx, hide the decorative arrow next to the Back label in the sidebar from screen readers by adding aria-hidden to ArrowLeftIcon. Keep everything else unchanged.",
        });
        if (!result.ok) return result;
        return json({ accepted: true });
      }
      if (event === "finish") {
        const id = data.run;
        if (typeof id !== "string" || !/^\d+$/.test(id)) throw refused(400, "Invalid run.");
        if (!this.find("lease", id)) return json({ status: "closed" });
        const head = await mainHead();
        const job = this.find("lease", id);
        if (!job) return json({ status: "closed" });
        const result = finish(job, id, data.success === true, head);
        this.save(result);
        await this.wake();
        const notice = this.sql
          .exec<{ status: number }>("SELECT status FROM deliveries WHERE id=?", notificationId(job))
          .toArray()[0];
        return json({
          status: result.status,
          previousNotificationHttpStatus: notice?.status ?? null,
        });
      }
      if (event === "claim") {
        if (this.sql.exec("SELECT id FROM claims WHERE id=?", workflowId).toArray().length)
          throw refused(409, "Already claimed.");
        const job = jobOf(
          this.sql
            .exec<{
              data: string;
            }>(`SELECT data FROM jobs WHERE state IN ('verifying','publishing') AND lease IS NULL
          ORDER BY state='publishing' DESC,created LIMIT 1`)
            .toArray()[0],
        );
        this.sql.exec("INSERT INTO claims VALUES(?,?)", workflowId, Date.now());
        if (!job) {
          await this.wake();
          return json({ action: "idle" });
        }
        // The signed workflow SHA is the exact checkout the trusted runner will use.
        const claimed = job.base === workflowBase ? job : recheck(job, workflowBase);
        this.save({ ...claimed, lease: workflowId, updated: Date.now() }, Date.now() + 45 * 60000);
        await this.wake();
        return json({ action: claimed.status === "verifying" ? "verify" : "publish" });
      }
      const job = this.find("lease", workflowId);
      if (!job || !job.run || !jobId(job.run)) throw refused(409, "No job assigned.");
      if (event === "input") {
        if (job.status === "publishing") {
          const stillAllowed = await this.sessions.currentApproval(job);
          const head = await mainHead();
          if (this.find("id", job.id)?.lease !== workflowId) throw refused(409, "Lease closed.");
          if (!stillAllowed || head !== job.base || (job.approvalExpires ?? 0) <= Date.now()) {
            this.save(
              head !== job.base
                ? recheck(job, head)
                : transition(
                    job,
                    "review",
                    "Approval expired or access changed. Review the change again.",
                  ),
            );
            await this.wake();
            throw refused(409, "A current approval is required.");
          }
        }
        return json({
          run: job.run,
          base: job.base,
          created: Math.floor(job.created / 1000),
          patch: job.patch,
          commit: job.commitId,
          action: job.status === "publishing" ? "publish" : "verify",
        });
      }
      if (
        event === "candidate" &&
        job.status === "verifying" &&
        !job.commitId &&
        isSha(data.commit) &&
        data.base === job.base &&
        typeof data.patch === "string" &&
        data.patch.trim() &&
        new TextEncoder().encode(data.patch).length <= 24000 &&
        !/[\u202a-\u202e\u2066-\u2069]/u.test(data.patch)
      ) {
        this.save(registerCandidate(job, data.commit, data.patch), Date.now() + 45 * 60000);
        return json({ accepted: true });
      }
      throw refused(409, "This candidate is no longer eligible.");
    } catch (error) {
      return failure(error);
    }
  }

  private async advance(job: Job) {
    const now = Date.now();
    if (job.lease) {
      const head = await mainHead();
      if (this.find("id", job.id)?.lease === job.lease)
        this.save(finish(job, job.lease, false, head));
      return;
    }
    if (job.status === "verifying" || job.status === "publishing") {
      if (job.status === "publishing" && (!job.approval || (job.approvalExpires ?? 0) <= now)) {
        this.save(transition(job, "review", "Approval expired. Review the change again."));
        return;
      }
      if (job.attempts >= 5) {
        this.save(
          transition(
            job,
            "failed",
            "GitHub did not start the checks. Retry when the workflow is available.",
          ),
        );
        return;
      }
      // Schedule recovery before the network call. A claim always supersedes this timer.
      const retry = Math.min(30 * 60000, 120000 * 2 ** job.attempts);
      this.save({ ...job, attempts: job.attempts + 1 }, now + retry);
      await dispatchWorkflow(this.env.SBX_DISPATCH_KEY, notificationId(job) + "." + job.attempts);
      return;
    }
    const invoke = (path: string, body?: object) => runRequest(this.env.SBX_RUN_KEY, path, body);
    const submit = () =>
      invoke("", {
        key: job.id,
        input: { base: job.base, text: job.text, platform: job.platform },
      });
    try {
      if (job.cancelRemote) {
        const id = job.run ?? (await lookupRun(this.env.SBX_RUN_KEY, job.id));
        if (id) await invoke("/" + id + "/cancel", {});
        const current = this.find("id", job.id);
        if (!current?.cancelRemote || (current.run && current.run !== id)) return;
        // A request still in flight may not have reached the controller at the first lookup.
        if (!id && now - current.updated < 120000) this.save(current, now + 15000);
        else this.save({ ...current, run: id, cancelRemote: false });
      } else if (job.status === "queued") {
        this.save({ ...job, attempts: job.attempts + 1 }, now + 30000);
        const result = await submit();
        const current = this.find("id", job.id);
        if (current?.status === "cancelled")
          this.save({ ...current, run: result.id, cancelRemote: true }, now);
        else if (current?.status === "queued")
          this.save(
            transition({ ...job, run: result.id }, "working", "Preparing a change."),
            now + 3000,
          );
      } else if (job.status === "working" && job.run) {
        const result = await invoke("/" + job.run);
        if (this.find("id", job.id)?.status !== "working") return;
        const updated = progress(job, result);
        this.save(updated, updated.status === "working" ? now + 10000 : null);
      }
    } catch (error) {
      const current = this.find("id", job.id);
      if (current?.status !== job.status) return;
      if (job.cancelRemote) this.save(current, now + 60000);
      else if (
        now - job.created > 60 * 60000 ||
        (isRefused(error) && [400, 403, 404, 409, 429].includes(error.status))
      ) {
        this.save(transition(current, "failed", "Could not complete the sandbox request."));
      } else this.save({ ...current, attempts: current.attempts + 1 }, now + 30000);
    }
  }

  private async deliver(event: EventRow) {
    const hook = this.env.GROK_HOOK;
    const key = this.env.GROK_KEY;
    try {
      if (!hook || !key || new URL(hook).protocol !== "https:") throw Error();
      const result = await fetch(hook, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(10000),
        headers: { "content-type": "application/json", authorization: "Bearer " + key },
        body: JSON.stringify({
          eventId: event.id,
          profile,
          runId: event.run,
          status: event.state,
          review: FEEDBACK_ORIGIN + "/review/" + event.run,
          checks: actionsUrl,
          mcp: "https://sbx.spandrelresearch.com/mcp",
        }),
      });
      await result.body?.cancel();
      if (!result.ok) throw Error();
      this.ctx.storage.transactionSync(() => {
        this.sql.exec(
          "INSERT OR REPLACE INTO deliveries VALUES(?,?,?)",
          event.id,
          result.status,
          Date.now(),
        );
        this.sql.exec("DELETE FROM events WHERE id=?", event.id);
      });
    } catch {
      this.sql.exec(
        "UPDATE events SET attempts=attempts+1,next=? WHERE id=?",
        Date.now() + Math.min(3600000, 60000 * 2 ** event.attempts),
        event.id,
      );
    }
  }

  override async alarm() {
    const now = Date.now();
    this.sessions.prune();
    this.sql.exec("DELETE FROM jobs WHERE created<?", now - 7 * day);
    this.sql.exec("DELETE FROM events WHERE created<?", now - 7 * day);
    this.sql.exec("DELETE FROM claims WHERE created<?", now - 7 * day);
    this.sql.exec("DELETE FROM deliveries WHERE created<?", now - 7 * day);
    const jobs = this.sql
      .exec<{ data: string }>("SELECT data FROM jobs WHERE next<=? ORDER BY next LIMIT 4", now)
      .toArray();
    const events = this.sql
      .exec<EventRow & Record<string, SqlStorageValue>>(
        `SELECT * FROM events e WHERE next<=? AND NOT EXISTS (
          SELECT 1 FROM events prev WHERE prev.run=e.run AND prev.rowid<e.rowid)
          ORDER BY next LIMIT 4`,
        now,
      )
      .toArray();
    await Promise.allSettled([
      ...jobs.map((row) => this.advance(jobOf(row)!)),
      ...events.map((event) => this.deliver(event)),
    ]);
    const due = this.sql
      .exec<{ due: number | null }>(
        `SELECT min(t) due FROM (
      SELECT min(next) t FROM jobs UNION SELECT min(next) FROM events
      WHERE rowid IN (SELECT min(rowid) FROM events GROUP BY run)
      UNION SELECT min(created)+? FROM jobs UNION SELECT min(created)+? FROM claims
      UNION SELECT min(created)+? FROM deliveries)`,
        7 * day,
        7 * day,
        7 * day,
      )
      .one().due;
    if (due !== null) await this.ctx.storage.setAlarm(Math.max(Date.now() + 1000, due));
  }
}
