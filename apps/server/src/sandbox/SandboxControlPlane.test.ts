import { assert, describe, it } from "@effect/vitest";

import {
  callControlPlane,
  classifyEnsureLogLine,
  controlPlaneBase,
  controlPlaneError,
  generateSandboxName,
  inferRepoDirname,
  parseProfileHistory,
  parseProfileListOutput,
  parseProfileSettings,
  parseProfileSettingsDocument,
  parseSandboxListOutput,
  parseUpResult,
  runControlPlane,
  validateSandboxName,
  type ControlPlaneFetch,
} from "./SandboxControlPlane.ts";
import { validateSandboxProviderName } from "@t3tools/shared/sandbox/controlPlane";

const CONTROL_PLANE = { url: "https://sbx.example.com/", token: "id-token" };

/** A control plane in this process: what it was asked, and what it answers. */
const answering = (answer: (path: string, body: unknown) => Response) => {
  const asked: Array<{ url: string; authorization: string | null; body: unknown }> = [];
  const get: ControlPlaneFetch = async (url, init) => {
    const body = JSON.parse(String(init.body)) as unknown;
    asked.push({
      url,
      authorization: new Headers(init.headers).get("authorization"),
      body,
    });
    return answer(new URL(url).pathname, body);
  };
  return { asked, get };
};

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

describe("SandboxControlPlane", () => {
  it("sends one sbx command as the signed-in person, and reads what it printed", async () => {
    const plane = answering(() => json({ exit: 0, stdout: '{"profiles":[]}\n', stderr: "" }));
    const result = await callControlPlane(
      CONTROL_PLANE,
      { profile: "team", argv: ["profile", "ls", "--json"] },
      plane.get,
    );
    assert.deepStrictEqual(result, { exit: 0, stdout: '{"profiles":[]}\n', stderr: "" });
    assert.deepStrictEqual(plane.asked, [
      {
        url: "https://sbx.example.com/v1/call",
        authorization: "Bearer id-token",
        body: { profile: "team", argv: ["profile", "ls", "--json"] },
      },
    ]);
  });

  it("says when the control plane does not take the sign-in", async () => {
    const plane = answering(() => json({ error: "bob@example.com may not use this profile" }, 401));
    const failed = await callControlPlane(
      CONTROL_PLANE,
      { argv: ["ls", "--json"] },
      plane.get,
    ).then(
      () => null,
      (error: Error) => error.message,
    );
    assert.strictEqual(
      failed,
      "The control plane at https://sbx.example.com did not take your sign-in: bob@example.com may not use this profile. Sign in again.",
    );
  });

  it("hands on each line a long command says while it runs, and returns all of it at the end", async () => {
    const events = [
      { err: "sbx: creating api\nsbx:   boot" },
      { err: "ing\n" },
      { out: '{"sandbox":{"workdir":"/work/api","s3EnvironmentId":"env-1"}}\n' },
      { exit: 0 },
    ];
    const plane = answering(
      () =>
        new Response(events.map((event) => `${JSON.stringify(event)}\n`).join(""), {
          headers: { "content-type": "application/x-ndjson" },
        }),
    );
    const lines: string[] = [];
    const result = await runControlPlane(
      CONTROL_PLANE,
      { profile: "team", argv: ["up", "api", "--json"] },
      (line) => lines.push(line),
      plane.get,
    );
    assert.deepStrictEqual(lines, ["sbx: creating api", "sbx:   booting"]);
    assert.strictEqual(result.exit, 0);
    assert.deepStrictEqual(parseUpResult(result.stdout), {
      workdir: "/work/api",
      s3EnvironmentId: "env-1",
    });
    assert.strictEqual(plane.asked[0]?.url, "https://sbx.example.com/v1/run");
  });

  it("refuses an address that is not https", () => {
    assert.throws(() => controlPlaneBase("http://sbx.example.com"));
    assert.strictEqual(controlPlaneBase("http://127.0.0.1:4000"), "http://127.0.0.1:4000");
  });

  it("says why a command failed in sbx's own words", () => {
    assert.strictEqual(
      controlPlaneError(
        { exit: 1, stdout: "", stderr: "sbx: working\nsbx: git.name is the team's\n" },
        "failed",
      ),
      "git.name is the team's",
    );
  });

  it("reads a profile's settings, and which are the person's own", () => {
    const settings = parseProfileSettings(
      JSON.stringify({
        profile: "team",
        sections: [
          {
            name: "git",
            entries: [
              { setting: "git.name", key: "name", value: "Ada", from: "yours", changeable: true },
            ],
          },
          {
            name: "sandbox",
            entries: [
              { setting: "sandbox.cpu", key: "cpu", value: 4, from: "team", changeable: false },
            ],
          },
        ],
      }),
    );
    assert.deepStrictEqual(settings, [
      { setting: "git.name", value: "Ada", from: "yours", changeable: true },
      { setting: "sandbox.cpu", value: 4, from: "team", changeable: false },
    ]);
  });

  it("reads where a change is kept, and whether the person is an admin", () => {
    const document = parseProfileSettingsDocument(
      JSON.stringify({
        profile: "team",
        admin: true,
        sections: [
          {
            name: "",
            entries: [
              {
                setting: "provider",
                key: "provider",
                value: "modal",
                from: "team defaults",
                changeable: true,
                scope: "team",
              },
            ],
          },
          {
            name: "auth",
            entries: [
              {
                setting: "auth.issuer",
                key: "issuer",
                value: "https://a",
                from: "team defaults",
                changeable: false,
                scope: null,
              },
            ],
          },
        ],
      }),
    );
    assert.strictEqual(document.admin, true);
    assert.deepStrictEqual(
      document.settings.map((setting) => [setting.setting, setting.scope]),
      [
        ["provider", "team"],
        ["auth.issuer", null],
      ],
    );
  });

  it("reads the team's changes, and none from what it can't read", () => {
    assert.deepStrictEqual(
      parseProfileHistory(
        JSON.stringify({
          profile: "team",
          changes: [
            {
              person: "ada",
              setting: "provider",
              before: null,
              after: "nitro",
              at: "2026-12-08T03:20:18.361Z",
            },
            { setting: "broken" },
          ],
        }),
      ),
      [
        {
          person: "ada",
          setting: "provider",
          before: null,
          after: "nitro",
          at: "2026-12-08T03:20:18.361Z",
        },
      ],
    );
    assert.deepStrictEqual(parseProfileHistory("not json"), []);
  });

  it("keeps the providers a profile's sandboxes can be made on, when there is a choice", () => {
    const listed = parseProfileListOutput(
      JSON.stringify({
        defaultProfile: "team",
        providers: ["modal", { name: "exe.dev", description: "exe.dev VMs" }],
        profiles: [
          {
            name: "team",
            provider: "Modal shv-internal/dev",
            providers: [
              { name: "modal", description: "Modal shv-internal/dev" },
              { name: "nitro", description: "AWS Nitro sbx/sbx (us-west-2)" },
            ],
            plugins: ["ssh"],
            sandboxes: 2,
          },
          {
            name: "solo",
            provider: "Modal x/y",
            providers: [{ name: "modal", description: "Modal x/y" }],
            plugins: [],
            sandboxes: 0,
          },
          {
            name: "local",
            provider: "docker_local",
            plugins: [],
            sandboxes: 0,
          },
        ],
      }),
    );
    assert.deepStrictEqual(
      listed.profiles[0]?.providers?.map((provider) => provider.name),
      ["modal", "nitro"],
    );
    assert.strictEqual(listed.profiles[1]?.providers, undefined);
    assert.deepStrictEqual(listed.providers, [
      { name: "modal", description: "Modal shv-internal/dev" },
      { name: "exe.dev", description: "exe.dev VMs" },
      { name: "nitro", description: "AWS Nitro sbx/sbx (us-west-2)" },
      { name: "docker_local", description: "docker_local" },
    ]);
    assert.equal(validateSandboxProviderName("exe.dev"), "exe.dev");
    assert.equal(validateSandboxProviderName("docker_local"), "docker_local");
    assert.equal(validateSandboxProviderName("Bad Provider"), null);
  });

  it("reads profiles and sandboxes from sbx --json, and names sandboxes", () => {
    assert.equal(validateSandboxName("api-dev-1"), "api-dev-1");
    assert.equal(validateSandboxName("Bad Name"), null);
    assert.equal(validateSandboxName("-leading"), null);
    assert.equal(
      generateSandboxName("https://github.com/acme/my_app.git", "deadbeef"),
      "my-app-dead",
    );
    assert.equal(inferRepoDirname("git@github.com:acme/sbxctl.git"), "sbxctl");
    assert.equal(inferRepoDirname("acme/web"), "web");

    const profiles = parseProfileListOutput(
      JSON.stringify({
        defaultProfile: "dev",
        profiles: [
          {
            name: "dev",
            provider: "Modal shv-internal/dev",
            plugins: ["ssh", "t3-runtime", "cache"],
            defaultRepo: "acme/app",
            sandboxes: 3,
          },
          { name: "broken", error: "needs Modal credentials", sandboxes: 0 },
        ],
      }),
    );
    assert.equal(profiles.defaultProfile, "dev");
    assert.equal(profiles.profiles[0]?.isDefault, true);
    assert.equal(profiles.profiles[0]?.sandboxCount, 3);
    assert.equal(profiles.profiles[0]?.hasSshPlugin, true);
    assert.equal(profiles.profiles[0]?.hasT3Plugin, false);
    assert.equal(profiles.profiles[1]?.error, "needs Modal credentials");

    const sandboxes = parseSandboxListOutput(
      JSON.stringify({
        sandboxes: [
          {
            name: "api-dev",
            profile: "dev",
            provider: "exe.dev",
            status: "awake",
            kind: "dev",
            repo: "acme/app",
            branch: "main",
            workdir: "/work/app",
            owner: "cole",
            createdAt: "2026-12-05T08:00:00.000Z",
            wokeAt: "2026-12-05T09:15:00.000Z",
            sleptAt: null,
          },
          {
            name: "dash-provider",
            profile: "dev",
            provider: "-",
            status: "asleep",
          },
        ],
      }),
      profiles.profiles,
    );
    assert.equal(sandboxes.length, 2);
    assert.equal(sandboxes[0]?.provider, "exe.dev");
    assert.equal(sandboxes[1]?.provider, undefined);
    assert.equal(sandboxes[0]?.sshHost, "sbx-api-dev");
    assert.equal(sandboxes[0]?.hasSshPlugin, true);
    assert.match(sandboxes[0]?.since ?? "", /^\d{2}-\d{2} \d{2}:\d{2}$/);

    assert.equal(classifyEnsureLogLine("waking api-dev...", "existing")?.stage, "waking");
    assert.equal(classifyEnsureLogLine("provisioning sandbox...", "new")?.stage, "creating");
    assert.equal(classifyEnsureLogLine("running setup script", "new")?.stage, "booting");
  });
});
