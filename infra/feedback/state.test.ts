import * as NodeSqlite from "node:sqlite";
import { describe, expect, it, vi } from "vite-plus/test";
import { dispatchWorkflow, profile, reviewAccess, runSummary } from "./control.ts";
import { clientId, clientMetadata, signIn, ReviewSessions } from "./review.ts";
import {
  cancel,
  decide,
  finish,
  progress,
  receipt,
  registerCandidate,
  submission,
} from "./state.ts";
import { inboxPage, signInPage } from "./inbox.ts";

const base = "a".repeat(40);
const commit = "b".repeat(40);
const run = "79968fc7-bd29-4bb3-ada7-d0a98ea6b7a0";
const input = {
  action: "submit",
  id: "ba13f751-cfde-4268-9088-f4feb0195aa6",
  text: "Hide the decorative icon <script>alert(1)</script> alice@example.com",
  platform: "ios",
} as const;
const patch = "+<script>not a script</script>";
const queued = submission("alice", input, base, 123);
const working = { ...queued, status: "working", run } as const;
const reported = progress(working, {
  id: run,
  status: "succeeded",
  outputs: {
    "change.patch": patch,
    "report.json": JSON.stringify({ verifiedRun: "999", status: "published" }),
  },
});
const candidate = { ...reported, commitId: commit, lease: "34" };
const checked = finish(candidate, "34", true, base);

describe("feedback publication", () => {
  it("verifies profile admin access via REST, separates service errors from denials, and treats run summary as best-effort", async () => {
    using network = vi.spyOn(globalThis, "fetch");
    network.mockResolvedValueOnce(
      Response.json({ profile, person: "alex", admin: true, canSubmit: true }),
    );
    expect(await reviewAccess("reviewer")).toBe(true);
    network.mockResolvedValueOnce(
      Response.json({ profile, person: "cole", admin: false, canSubmit: false }),
    );
    expect(await reviewAccess("reviewer")).toBe(false);
    network.mockResolvedValueOnce(new Response(null, { status: 401 }));
    expect(await reviewAccess("reviewer")).toBe(false);
    network.mockResolvedValueOnce(new Response(null, { status: 403 }));
    expect(await reviewAccess("reviewer")).toBe(false);
    network.mockResolvedValueOnce(new Response(null, { status: 500 }));
    await expect(reviewAccess("reviewer")).rejects.toMatchObject({ status: 503 });
    network.mockResolvedValueOnce(Response.json({ profile: "other", admin: true }));
    await expect(reviewAccess("reviewer")).rejects.toMatchObject({ status: 502 });
    network.mockRejectedValueOnce(new Error("offline"));
    await expect(reviewAccess("reviewer")).rejects.toMatchObject({ status: 503 });

    network.mockResolvedValueOnce(
      Response.json({
        id: run,
        profile,
        outputs: { "report.json": JSON.stringify({ run, summary: "Updated sidebar icon." }) },
      }),
    );
    expect(await runSummary("reviewer", run)).toBe("Updated sidebar icon.");
    network.mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect(await runSummary("reviewer", run)).toBe("");
    network.mockRejectedValueOnce(new Error("timeout"));
    expect(await runSummary("reviewer", run)).toBe("");

    const meta = (await clientMetadata().json()) as {
      client_id: string;
      grant_types: string[];
      token_endpoint_auth_method: string;
    };
    expect(meta.client_id).toBe(clientId);
    expect(meta.grant_types).toEqual(["authorization_code", "refresh_token"]);
    expect(meta.token_endpoint_auth_method).toBe("none");
  });

  it("rotates one encrypted grant across tabs and invalidates approvals on sign-out", async () => {
    using database = new NodeSqlite.DatabaseSync(":memory:");
    const sql = {
      exec(query: string, ...params: Array<string | number>) {
        const rows = database.prepare(query).all(...params);
        const changes = database.prepare("SELECT changes() AS count").get();
        return { toArray: () => rows, rowsWritten: changes?.count };
      },
    } as unknown as SqlStorage;
    using network = vi.spyOn(globalThis, "fetch");
    const secret = "a".repeat(43);
    const sessions = new ReviewSessions(sql, secret);
    const start = await signIn(
      new Request(clientId, { headers: { "sec-fetch-site": "same-origin" } }),
      run,
      secret,
    );
    const state = new URL(start.headers.get("location")!).searchParams.get("state");
    const cookieOf = (response: Response) => response.headers.get("set-cookie")!.split(";")[0]!;
    const token = (access_token: string, refresh_token: string, expires_in: number) =>
      Response.json({ access_token, refresh_token, expires_in, scope: "sbx:read" });
    network.mockResolvedValueOnce(token("original-access", "original-refresh", 5));
    const login = await sessions.completeLogin(
      new Request(clientId + "?state=" + state + "&code=example", {
        headers: { cookie: cookieOf(start) },
      }),
    );
    const cookie = cookieOf(login);
    const request = new Request(clientId, { headers: { cookie } });
    expect(login.headers.get("set-cookie")).toContain("HttpOnly");
    expect(cookie).not.toContain("original-");
    expect(database.prepare("SELECT data FROM reviewers").get()?.data).not.toContain("original-");
    network.mockResolvedValueOnce(token("renewed", "rotated", 3600));
    const [a, b] = await Promise.all([sessions.reviewer(request), sessions.reviewer(request)]);
    expect(a?.token).toBe("renewed");
    expect(a).toEqual(b);
    expect(network).toHaveBeenCalledTimes(2);
    const approved = { ...checked, ...(await sessions.approvalFor(checked, a!.id)) };
    expect(await sessions.currentApproval({ ...approved, patch: patch + "x" })).toBe(false);
    expect(await sessions.currentApproval({ ...approved, run: queued.id })).toBe(false);
    network.mockResolvedValueOnce(Response.json({ profile, admin: true }));
    expect(await sessions.currentApproval(approved)).toBe(true);
    network.mockResolvedValueOnce(new Response(null, { status: 200 }));
    await sessions.leave(request);
    expect(network.mock.calls.at(-1)?.[1]?.body?.toString()).toContain("token=rotated");
    expect(await sessions.reviewer(request)).toBeNull();
    expect(await sessions.currentApproval(approved)).toBe(false);
  });

  it("trusts only independent checks for the assigned run and the reviewed revision", () => {
    expect(reported.status).toBe("verifying");
    expect(reported.commitId).toBeNull();
    expect(() => decide(candidate, commit, "publish", base)).toThrow();
    expect(() => finish(candidate, "999", true, base)).toThrow();
    const failed = finish(candidate, "34", false, base);
    expect(failed.status).toBe("failed");
    expect(() => decide(failed, commit, "publish", base)).toThrow();
    expect(decide(failed, String(failed.updated), "retry", base)).toMatchObject({
      status: "verifying",
      patch,
      approval: null,
      commitId: null,
      verifiedRun: null,
    });
    expect(finish({ ...candidate, commitId: null }, "34", true, base).status).toBe("failed");
    expect(checked.status).toBe("review");
    expect(checked.verifiedRun).toBe("34");
    expect(() => decide(checked, base, "publish", base)).toThrow();
    expect(decide(checked, commit, "publish", commit)).toMatchObject({
      status: "verifying",
      base: commit,
      patch,
      verifiedRun: null,
      commitId: null,
    });
    const approved = decide(checked, commit, "publish", base);
    expect(approved.status).toBe("publishing");
    expect(() => decide(approved, commit, "publish", base)).toThrow();
    const publishing = { ...approved, lease: "42" };
    expect(finish(publishing, "42", true, base).status).toBe("failed");
    expect(finish(publishing, "42", true, commit)).toMatchObject({
      status: "published",
      patch: "",
    });
  });

  it("carries approval across a moving main only after fresh checks of the identical patch", () => {
    const tip = "d".repeat(40);
    const next = "e".repeat(40);
    const moved = finish(candidate, "34", true, tip);
    expect(moved).toMatchObject({
      status: "verifying",
      patch,
      base: tip,
      lease: null,
      verifiedRun: null,
      commitId: null,
    });
    const pending = {
      ...decide(checked, commit, "publish", base),
      approval: "proof",
      approvalExpires: Number.MAX_SAFE_INTEGER,
      lease: "35",
    };
    const retry = { ...finish(pending, "35", false, tip), lease: "36" };
    const same = registerCandidate(retry, next, patch);
    expect(() => finish(same, "35", true, tip)).toThrow();
    expect(finish(same, "36", false, tip)).toMatchObject({ status: "failed", approval: null });
    expect(finish(same, "36", true, tip)).toMatchObject({
      status: "publishing",
      base: tip,
      commitId: next,
      verifiedRun: "36",
      approval: "proof",
    });
    const changed = registerCandidate(retry, next, patch + " ");
    expect(finish(changed, "36", true, tip)).toMatchObject({
      status: "review",
      approval: null,
      commitId: next,
    });
    expect(finish({ ...same, approvalExpires: 1 }, "36", true, tip)).toMatchObject({
      status: "review",
      approval: null,
    });
    expect(finish({ ...same, account: "ci:smoke" }, "36", true, tip).status).toBe("review");
  });

  it("sends only an idempotency key and empty input to the trusted dispatcher", async () => {
    using network = vi.spyOn(globalThis, "fetch");
    network.mockResolvedValueOnce(Response.json({}, { status: 202 }));
    await dispatchWorkflow("dispatch-only", run);
    expect(network).toHaveBeenCalledWith(
      "https://sbx.spandrelresearch.com/v1/profiles/t3-feedback-dispatch/runs",
      expect.objectContaining({
        method: "POST",
        redirect: "manual",
        headers: expect.objectContaining({ authorization: "Bearer dispatch-only" }),
        body: JSON.stringify({ key: run, input: {} }),
      }),
    );
  });

  it("never revives a cancelled or declined proposal when delayed results arrive", () => {
    expect(cancel(queued).cancelRemote).toBe(false);
    expect(cancel({ ...queued, attempts: 1 }).cancelRemote).toBe(true);
    expect(cancel(working).cancelRemote).toBe(true);
    expect(() => finish(cancel(candidate), "34", true, base)).toThrow();
    for (const job of [cancel(checked), decide(checked, commit, "decline", base)]) {
      expect(job.patch).toBe("");
      expect(() => decide(job, commit, "publish", base)).toThrow();
      expect(
        progress(job, { id: run, status: "succeeded", outputs: { "change.patch": patch } }),
      ).toBe(job);
    }
  });

  it("keeps private results out of receipts and escapes both the request and the patch", async () => {
    expect(queued.text).not.toContain("alice@example.com");
    expect(receipt(checked)).not.toHaveProperty("patch");
    expect(receipt(checked)).not.toHaveProperty("account");
    const login = signInPage(run);
    expect(login.headers.get("referrer-policy")).toBe("same-origin");
    const signedOut = await login.text();
    expect(signedOut).toContain(`href="/review/${run}/login"`);
    expect(signedOut).not.toContain("decorative icon");
    expect(signedOut).not.toContain("actions/workflows");
    const verifying = await inboxPage([], reported, "csrf").text();
    expect(verifying).not.toContain('value="publish"');
    expect(verifying).not.toContain("gh workflow run");
    expect(verifying).toContain("Sandbox patch (not yet checked)");
    expect(verifying).not.toContain("<script>");
    expect(verifying).toContain("&lt;script&gt;");
    expect(await inboxPage([], candidate, "csrf").text()).toContain("actions/runs/34");
    const username = "alice<admin>";
    const page = await inboxPage([], checked, "csrf", { username }).text();
    expect(page).toContain("Submitted by");
    expect(page).toContain("alice&lt;admin&gt;");
    expect(page).not.toContain(username);
    expect(page).not.toContain("<script>");
    expect(page).toContain("&lt;script&gt;");
    expect(page).toContain(commit);
    expect(page).toContain('value="publish"');
    expect(page).toContain("Approve &amp; Merge");
    const smoke = { ...checked, account: "ci:smoke" };
    expect(() => decide(smoke, commit, "publish", base)).toThrow();
    const panel = await inboxPage([], smoke, "csrf", {
      panel: true,
      username,
      summary: "</dialog><script>alert(1)</script>",
    }).text();
    expect(panel).not.toContain('value="publish"');
    expect(panel).not.toContain("<script>");
    expect(panel).not.toContain("Submitted by");
    expect(panel).toContain("Preview approval");
    const list = await inboxPage(
      [
        {
          ref: run,
          username,
          text: checked.text,
          created: checked.created,
          updated: checked.updated,
          platform: checked.platform,
          commitId: checked.commitId,
          status: checked.status,
          smoke: 0,
          claimed: 0,
        },
      ],
      null,
      "csrf",
    ).text();
    expect(list).toContain(run);
    expect(list).toContain("alice&lt;admin&gt;");
    expect(list).not.toContain(username);
    expect(list).not.toContain("not a script");
    expect(list).not.toContain('name="csrf"');
    expect(list).not.toContain("<script>");
  });
});
