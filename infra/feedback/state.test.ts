import { describe, expect, it, vi } from "vite-plus/test";
import { profile, reviewAccess, runSummary } from "./control.ts";
import { clientId, clientMetadata } from "./review.ts";
import { cancel, decide, finish, progress, receipt, submission } from "./state.ts";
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
    expect(meta.grant_types).toEqual(["authorization_code"]);
    expect(meta.token_endpoint_auth_method).toBe("none");
  });

  it("trusts only independent checks for the assigned run and the reviewed revision", () => {
    expect(reported.status).toBe("verifying");
    expect(reported.commitId).toBeNull();
    expect(() => decide(candidate, commit, "publish", base)).toThrow();
    expect(() => finish(candidate, "999", true, base)).toThrow();
    expect(finish(candidate, "34", false, base).status).toBe("failed");
    expect(finish({ ...candidate, commitId: null }, "34", true, base).status).toBe("failed");
    expect(checked.status).toBe("review");
    expect(checked.verifiedRun).toBe("34");
    expect(() => decide(checked, base, "publish", base)).toThrow();
    expect(decide(checked, commit, "publish", commit).status).toBe("stale");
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
    expect(verifying).toContain("actions/workflows/feedback.yml");
    expect(verifying).toContain("Action needed: run independent checks");
    expect(verifying).toContain("gh workflow run feedback.yml");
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
