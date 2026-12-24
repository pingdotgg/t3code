import type { SandboxEnsureEvent } from "@t3tools/contracts/sandbox";
import { describe, expect, it } from "@effect/vitest";

import {
  type ControlPlaneFetch,
  extractPairingUrl,
  extractWorkdirFromUpOutput,
  parseSandboxListOutput,
  parseUntrustedRepoConfig,
} from "./controlPlane.ts";
import * as ControlPlaneSandboxes from "./controlPlaneSandboxes.ts";
import { requestedSandboxProvider } from "./controlPlaneSandboxes.ts";

const CONTROL_PLANE = { url: "https://sbx.example.com", token: "id-token" };

interface Asked {
  readonly path: string;
  readonly authorization: string | null;
  readonly body: { readonly profile?: string; readonly argv: ReadonlyArray<string> };
}

/** A control plane in this process: answers `/v1/call` and `/v1/run` by the command asked. */
const controlPlane = (answer: (asked: Asked) => Response) => {
  const asked: Asked[] = [];
  const fetch: ControlPlaneFetch = async (url, init) => {
    const one: Asked = {
      path: new URL(url).pathname,
      authorization: new Headers(init.headers).get("authorization"),
      body: JSON.parse(String(init.body)) as Asked["body"],
    };
    asked.push(one);
    return answer(one);
  };
  return { asked, fetch };
};

const called = (exit: number, stdout: string, stderr = "") =>
  new Response(JSON.stringify({ exit, stdout, stderr }), {
    headers: { "content-type": "application/json" },
  });

const streamed = (events: ReadonlyArray<object>) =>
  new Response(events.map((event) => `${JSON.stringify(event)}\n`).join(""), {
    headers: { "content-type": "application/x-ndjson" },
  });

const PROFILES = JSON.stringify({
  defaultProfile: "team",
  profiles: [
    { name: "team", provider: "modal", sandboxCount: 1, plugins: ["s3"], isDefault: true },
  ],
});
const SANDBOXES = JSON.stringify([
  { name: "api-fix", profile: "team", status: "awake", repo: "https://github.com/acme/api.git" },
]);

const listing = (asked: Asked) =>
  asked.body.argv[0] === "profile" ? called(0, PROFILES) : called(0, SANDBOXES);

describe("control plane sandboxes", () => {
  it("lists the person's profiles and sandboxes", async () => {
    const plane = controlPlane(listing);
    const status = await ControlPlaneSandboxes.status(CONTROL_PLANE, { fetch: plane.fetch });
    expect(status.available).toBe(true);
    expect(status.sbxPath).toBe("https://sbx.example.com");
    expect(status.defaultProfile).toBe("team");
    expect(status.profiles.map((profile) => profile.name)).toEqual(["team"]);
    expect(status.sandboxes.map((sandbox) => [sandbox.name, sandbox.status])).toEqual([
      ["api-fix", "awake"],
    ]);
    expect(status.error).toBeNull();
    expect(
      plane.asked.map((one) => [one.path, one.authorization, one.body.profile, one.body.argv]),
    ).toEqual([
      ["/v1/call", "Bearer id-token", undefined, ["profile", "ls", "--json"]],
      ["/v1/call", "Bearer id-token", "team", ["ls", "--json"]],
    ]);
  });

  it("asks each profile for its sandboxes: a control plane lists only the one it is asked about", async () => {
    const two = JSON.stringify({
      defaultProfile: "empty",
      profiles: [
        { name: "empty", provider: "modal", sandboxCount: 0, plugins: ["s3"], isDefault: true },
        { name: "busy", provider: "modal", sandboxCount: 2, plugins: ["s3"] },
      ],
    });
    const plane = controlPlane((asked) => {
      if (asked.body.argv[0] === "profile") return called(0, two);
      if (asked.body.profile === "busy") {
        return called(
          0,
          JSON.stringify({
            sandboxes: [
              { name: "one", profile: "busy", status: "awake" },
              { name: "two", profile: "busy", status: "asleep" },
            ],
          }),
        );
      }
      return called(0, JSON.stringify({ sandboxes: [] }));
    });
    const status = await ControlPlaneSandboxes.status(CONTROL_PLANE, { fetch: plane.fetch });
    expect(status.sandboxes.map((sandbox) => [sandbox.name, sandbox.profile])).toEqual([
      ["one", "busy"],
      ["two", "busy"],
    ]);
    expect(status.error).toBeNull();
  });

  it("says why the profiles could not be listed", async () => {
    const plane = controlPlane((asked) =>
      asked.body.argv[0] === "profile"
        ? called(1, "", "sbx: no profiles for bob@example.com\n")
        : called(0, "[]"),
    );
    const status = await ControlPlaneSandboxes.status(CONTROL_PLANE, { fetch: plane.fetch });
    expect(status.profiles).toEqual([]);
    expect(status.error).toBe("no profiles for bob@example.com");
  });

  it("makes a sandbox, saying each step as it comes, and reaches it through S3 Connect", async () => {
    const plane = controlPlane((asked) =>
      asked.path === "/v1/run"
        ? streamed([
            { err: "sbx: creating sandbox auld-orm\n" },
            { err: "sbx: cloning acme/api\n" },
            { out: '{"sandbox":{"workdir":"/work/api","s3EnvironmentId":"env-1"}}\n' },
            { exit: 0 },
          ])
        : listing(asked),
    );
    const events: SandboxEnsureEvent[] = [];
    const ready = await ControlPlaneSandboxes.ensure(
      CONTROL_PLANE,
      {
        mode: "new",
        repo: "https://github.com/acme/api.git",
        provider: "aws",
        nameStyle: "norse",
        nameSeed: "a1b2c3d4",
        waitSetup: true,
        skipStart: true,
      },
      { fetch: plane.fetch, onEvent: (event) => events.push(event), uuid: () => "00000000" },
    );
    expect(ready).toEqual({
      stage: "ready",
      message: 'Sandbox "auld-orm" ready',
      sandboxName: "auld-orm",
      profile: "team",
      connection: { kind: "relay", environmentId: "env-1", sandboxWorkdir: "/work/api" },
    });
    expect(events[0]?.stage).toBe("checking");
    expect(events[1]).toEqual({
      stage: "creating",
      message: 'Creating sandbox "auld-orm"…',
      sandboxName: "auld-orm",
      profile: "team",
    });
    expect(events.filter((event) => event.logLine).map((event) => event.logLine)).toEqual([
      "sbx: creating sandbox auld-orm",
      "sbx: cloning acme/api",
    ]);
    expect(events.slice(-2).map((event) => event.stage)).toEqual(["connecting", "ready"]);
    expect(
      plane.asked.filter((one) => one.path === "/v1/call").map((one) => one.body.argv),
    ).toEqual([
      ["profile", "ls", "--json"],
      ["ls", "--json"],
    ]);
    const up = plane.asked.find((one) => one.path === "/v1/run");
    expect(up?.body).toEqual({
      profile: "team",
      argv: [
        "up",
        "auld-orm",
        "--repo",
        "https://github.com/acme/api.git",
        "--provider",
        "aws",
        "--wait-setup",
        "--no-start",
        "--tag",
        "created-by=t3",
        "--no-open",
        "--json",
      ],
    });
  });

  it("skips preflight status queries when profile is explicit", async () => {
    const plane = controlPlane((asked) =>
      asked.path === "/v1/run"
        ? streamed([
            {
              out: JSON.stringify({
                sandbox: {
                  workdir: "/work/api",
                  s3EnvironmentId: asked.body.argv[1] === "fresh-box" ? "env-new" : "env-old",
                },
              }),
            },
            { exit: 0 },
          ])
        : listing(asked),
    );

    const created = await ControlPlaneSandboxes.ensure(
      CONTROL_PLANE,
      { mode: "new", name: "fresh-box", profile: "team" },
      { fetch: plane.fetch, onEvent: () => {}, uuid: () => "unused" },
    );
    expect(created.connection).toEqual({
      kind: "relay",
      environmentId: "env-new",
      sandboxWorkdir: "/work/api",
    });

    const woken = await ControlPlaneSandboxes.ensure(
      CONTROL_PLANE,
      { mode: "existing", name: "api-fix", profile: "team" },
      { fetch: plane.fetch, onEvent: () => {}, uuid: () => "unused" },
    );
    expect(woken.connection).toEqual({
      kind: "relay",
      environmentId: "env-old",
      sandboxWorkdir: "/work/api",
    });
    expect(plane.asked.map((one) => [one.path, one.body.profile, one.body.argv[0]])).toEqual([
      ["/v1/run", "team", "up"],
      ["/v1/run", "team", "up"],
    ]);
  });

  it("falls back to single-profile ls only when waking with explicit profile omits workdir", async () => {
    const plane = controlPlane((asked) =>
      asked.path === "/v1/run"
        ? streamed([{ out: '{"sandbox":{"s3EnvironmentId":"env-2"}}' }, { exit: 0 }])
        : listing(asked),
    );
    const woken = await ControlPlaneSandboxes.ensure(
      CONTROL_PLANE,
      { mode: "existing", name: "api-fix", profile: "team" },
      { fetch: plane.fetch, onEvent: () => {}, uuid: () => "unused" },
    );
    expect(woken.connection).toEqual({
      kind: "relay",
      environmentId: "env-2",
      sandboxWorkdir: "/work/api",
    });
    expect(plane.asked.map((one) => [one.path, one.body.profile, one.body.argv])).toEqual([
      ["/v1/run", "team", ["up", "api-fix", "--no-open", "--json"]],
      ["/v1/call", "team", ["ls", "--json"]],
    ]);
  });

  it("wakes an existing sandbox with its own profile", async () => {
    const plane = controlPlane((asked) =>
      asked.path === "/v1/run"
        ? streamed([{ out: '{"sandbox":{"s3EnvironmentId":"env-2"}}' }, { exit: 0 }])
        : listing(asked),
    );
    const ready = await ControlPlaneSandboxes.ensure(
      CONTROL_PLANE,
      { mode: "existing", name: "api-fix" },
      { fetch: plane.fetch, onEvent: () => {}, uuid: () => "unused" },
    );
    // No workdir from `sbx up`: the repository's checkout under /work.
    expect(ready.connection).toEqual({
      kind: "relay",
      environmentId: "env-2",
      sandboxWorkdir: "/work/api",
    });
    expect(plane.asked.at(-1)?.body).toEqual({
      profile: "team",
      argv: ["up", "api-fix", "--no-open", "--json"],
    });
  });

  it("fails with what sbx up said", async () => {
    const plane = controlPlane((asked) =>
      asked.path === "/v1/run"
        ? streamed([{ err: "sbx: modal: quota exceeded\n" }, { exit: 1 }])
        : listing(asked),
    );
    const events: SandboxEnsureEvent[] = [];
    await expect(
      ControlPlaneSandboxes.ensure(
        CONTROL_PLANE,
        { mode: "existing", name: "api-fix" },
        { fetch: plane.fetch, onEvent: (event) => events.push(event), uuid: () => "unused" },
      ),
    ).rejects.toMatchObject({ message: "modal: quota exceeded" });
    expect(events.some((event) => event.stage === "ready")).toBe(false);
  });

  it("refuses a name sbx would not take, before asking for anything but the list", async () => {
    const plane = controlPlane(listing);
    await expect(
      ControlPlaneSandboxes.ensure(
        CONTROL_PLANE,
        { mode: "new", name: "Not A Name" },
        { fetch: plane.fetch, onEvent: () => {}, uuid: () => "unused" },
      ),
    ).rejects.toMatchObject({ message: expect.stringContaining("Sandbox name must start") });
    expect(plane.asked.every((one) => one.path === "/v1/call")).toBe(true);
  });

  it("fails when the sandbox is not linked to an S3 account", async () => {
    const plane = controlPlane((asked) =>
      asked.path === "/v1/run" ? streamed([{ out: "{}" }, { exit: 0 }]) : listing(asked),
    );
    await expect(
      ControlPlaneSandboxes.ensure(
        CONTROL_PLANE,
        { mode: "existing", name: "api-fix" },
        { fetch: plane.fetch, onEvent: () => {}, uuid: () => "unused" },
      ),
    ).rejects.toMatchObject({ message: expect.stringContaining("not linked to your S3") });
  });

  it("puts a sandbox to sleep and removes one, through the streamed request", async () => {
    const plane = controlPlane(() => streamed([{ err: "sbx: done with api-fix\n" }, { exit: 0 }]));
    expect(
      await ControlPlaneSandboxes.sleep(CONTROL_PLANE, "api-fix", {
        profile: "busy",
        fetch: plane.fetch,
      }),
    ).toEqual({ ok: true, message: "done with api-fix" });
    expect(
      await ControlPlaneSandboxes.remove(CONTROL_PLANE, "api-fix", true, {
        profile: "busy",
        fetch: plane.fetch,
      }),
    ).toEqual({ ok: true, message: "done with api-fix" });
    expect(plane.asked.map((one) => [one.path, one.body.profile, one.body.argv])).toEqual([
      ["/v1/run", "busy", ["sleep", "api-fix", "--json"]],
      ["/v1/run", "busy", ["rm", "api-fix", "--force", "--json"]],
    ]);
    await expect(
      ControlPlaneSandboxes.sleep(CONTROL_PLANE, "../etc", { fetch: plane.fetch }),
    ).rejects.toMatchObject({ message: 'Invalid sandbox name "../etc".' });
    await expect(
      ControlPlaneSandboxes.remove(CONTROL_PLANE, "api-fix", true, {
        profile: "--bad",
        fetch: plane.fetch,
      }),
    ).rejects.toMatchObject({ message: 'Invalid sandbox profile "--bad".' });
  });

  it("says why a sandbox could not be removed", async () => {
    const plane = controlPlane(() => streamed([{ err: "sbx: not yours\n" }, { exit: 1 }]));
    await expect(
      ControlPlaneSandboxes.remove(CONTROL_PLANE, "api-fix", true, { fetch: plane.fetch }),
    ).rejects.toMatchObject({ message: "not yours" });
  });

  it("gets a link ticket for an awake sandbox, and none where the profile does not link sandboxes", async () => {
    const ticket = {
      sandbox: "api-fix",
      profile: "team",
      environmentId: "env-1",
      label: "sbx-api-fix",
      urls: ["https://prod-1.example.com", "ssh://not-an-address"],
      pairingCode: "ABCDEFGH2345",
      expiresAt: "2026-12-14T00:05:00Z",
      access: "full-access",
    };
    const linking = controlPlane(() => called(0, JSON.stringify(ticket)));
    expect(
      await ControlPlaneSandboxes.linkTicket(CONTROL_PLANE, "api-fix", {
        profile: "team",
        fetch: linking.fetch,
      }),
    ).toEqual({
      environmentId: "env-1",
      label: "sbx-api-fix",
      urls: ["https://prod-1.example.com"],
      pairingCode: "ABCDEFGH2345",
      access: "full-access",
    });
    expect(linking.asked[0]?.body).toEqual({
      profile: "team",
      argv: ["t3-link", "ticket", "api-fix", "--json"],
    });

    const off = controlPlane(() => called(2, "", 'sbx: unknown command "t3-link"'));
    expect(await ControlPlaneSandboxes.linkTicket(CONTROL_PLANE, "api-fix", off)).toBeNull();

    const asleep = controlPlane(() => called(1, "", "sbx: api-fix is asleep"));
    await expect(
      ControlPlaneSandboxes.linkTicket(CONTROL_PLANE, "api-fix", asleep),
    ).rejects.toThrow("asleep");
  });

  it("reads a profile's settings, the team's changes, and whether the person is an admin", async () => {
    const plane = controlPlane((asked) =>
      asked.body.argv[1] === "settings"
        ? called(
            0,
            JSON.stringify({
              admin: true,
              sections: [
                {
                  name: "modal",
                  entries: [
                    { key: "gpu", value: "A10G", from: "yours", changeable: true, scope: "yours" },
                  ],
                },
                {
                  name: "",
                  entries: [
                    {
                      setting: "provider",
                      value: "modal",
                      from: "team (alice)",
                      changeable: true,
                      scope: "team",
                    },
                  ],
                },
              ],
            }),
          )
        : called(
            0,
            JSON.stringify({
              changes: [
                {
                  person: "alice@example.com",
                  setting: "provider",
                  before: "aws",
                  after: "modal",
                  at: "2026-12-01T10:00:00Z",
                },
              ],
            }),
          ),
    );
    const result = await ControlPlaneSandboxes.profileSettings(CONTROL_PLANE, "team", {
      fetch: plane.fetch,
    });
    expect(result).toEqual({
      profile: "team",
      admin: true,
      settings: [
        { setting: "modal.gpu", value: "A10G", from: "yours", changeable: true, scope: "yours" },
        {
          setting: "provider",
          value: "modal",
          from: "team (alice)",
          changeable: true,
          scope: "team",
        },
      ],
      history: [
        {
          person: "alice@example.com",
          setting: "provider",
          before: "aws",
          after: "modal",
          at: "2026-12-01T10:00:00Z",
        },
      ],
    });
    expect(plane.asked.map((one) => one.body)).toEqual([
      { profile: "team", argv: ["profile", "settings", "team", "--json"] },
      { profile: "team", argv: ["profile", "history", "team", "--json"] },
    ]);
  });

  it("takes a control plane without history as one with no changes", async () => {
    const plane = controlPlane((asked) =>
      asked.body.argv[1] === "settings"
        ? called(0, JSON.stringify({ sections: [] }))
        : new Response("not found", { status: 404 }),
    );
    const result = await ControlPlaneSandboxes.profileSettings(CONTROL_PLANE, "team", {
      fetch: plane.fetch,
    });
    expect(result).toEqual({ profile: "team", settings: [], history: [] });
  });

  it("sets a profile's top-level setting, and resets one", async () => {
    const plane = controlPlane(() => called(0, "{}", ""));
    expect(
      await ControlPlaneSandboxes.setProfileSetting(
        CONTROL_PLANE,
        { profile: "team", setting: "provider", value: "aws" },
        { fetch: plane.fetch },
      ),
    ).toEqual({ ok: true, message: "provider is now yours." });
    expect(
      await ControlPlaneSandboxes.setProfileSetting(
        CONTROL_PLANE,
        { profile: "team", setting: "modal.gpu", value: null },
        { fetch: plane.fetch },
      ),
    ).toEqual({ ok: true, message: "modal.gpu is the team's again." });
    expect(plane.asked.map((one) => one.body)).toEqual([
      { profile: "team", argv: ["profile", "set", "team", "provider", "--json", "--", "aws"] },
      { profile: "team", argv: ["profile", "unset", "team", "modal.gpu", "--json"] },
    ]);
    await expect(
      ControlPlaneSandboxes.setProfileSetting(
        CONTROL_PLANE,
        { profile: "team", setting: "a b", value: "x" },
        { fetch: plane.fetch },
      ),
    ).rejects.toMatchObject({ message: '"a b" is not a setting (SECTION.KEY).' });
  });

  it("sets the S3 Connect account where it is the person's own and differs", async () => {
    const settingsOf = (value: string | null, scope: "yours" | "team" | null) =>
      JSON.stringify({
        sections: [
          {
            name: "s3",
            entries: [
              { setting: "s3.account", value, from: "default", changeable: scope !== null, scope },
            ],
          },
        ],
      });
    const plane = controlPlane((asked) => {
      const [command, action, profile] = asked.body.argv;
      if (command !== "profile") return called(1, "");
      if (action === "ls") {
        return called(
          0,
          JSON.stringify({
            defaultProfile: "a",
            profiles: ["a", "b", "c", "d"].map((name) => ({ name })),
          }),
        );
      }
      if (action === "settings") {
        return called(
          0,
          profile === "a"
            ? settingsOf("", "yours")
            : profile === "b"
              ? settingsOf("Ada@Example.com", "yours")
              : profile === "c"
                ? settingsOf("", "team")
                : JSON.stringify({ sections: [] }),
        );
      }
      return action === "history" ? called(0, "{}") : called(0, "{}");
    });
    const changed = await ControlPlaneSandboxes.syncS3ConnectAccountDirect(
      CONTROL_PLANE,
      "ada@example.com",
      { fetch: plane.fetch },
    );
    expect(changed).toEqual(["a"]);
    expect(
      plane.asked.filter((one) => one.body.argv[1] === "set").map((one) => one.body.argv),
    ).toEqual([["profile", "set", "a", "s3.account", "--json", "--", "ada@example.com"]]);
  });

  it("creates and removes profiles on the control plane, and manages its team", async () => {
    const plane = controlPlane((asked) => {
      if (asked.body.argv[0] === "team" && asked.body.argv[1] === "ls") {
        return called(
          0,
          JSON.stringify({
            members: [
              { email: "ada@example.com", name: "ada", admin: true, from: "config file" },
              {
                email: "bo@example.com",
                name: "bo",
                admin: false,
                from: "control plane",
                by: "ada",
                at: "2026-12-08T20:00:00Z",
              },
            ],
            allowDomain: "example.com",
            programs: [{ name: "ci", issuer: "https://token.actions.githubusercontent.com" }],
            you: "ada",
            admin: true,
          }),
        );
      }
      return called(0, "{}", "");
    });

    await ControlPlaneSandboxes.createProfile(
      CONTROL_PLANE,
      { name: "api", provider: "nitro", repo: "acme/api", like: "team" },
      { fetch: plane.fetch },
    );
    await ControlPlaneSandboxes.removeProfile(CONTROL_PLANE, "api", { fetch: plane.fetch });
    const team = await ControlPlaneSandboxes.team(CONTROL_PLANE, { fetch: plane.fetch });
    expect(team.admin).toBe(true);
    expect(team.allowDomain).toBe("example.com");
    expect(team.members.map((member) => member.email)).toEqual([
      "ada@example.com",
      "bo@example.com",
    ]);
    await ControlPlaneSandboxes.addTeamMember(
      CONTROL_PLANE,
      { email: "cy@example.com", admin: true, name: "cy" },
      { fetch: plane.fetch },
    );
    await ControlPlaneSandboxes.removeTeamMember(CONTROL_PLANE, "cy@example.com", {
      fetch: plane.fetch,
    });
    expect(plane.asked.map((one) => one.body)).toEqual([
      {
        argv: [
          "profile",
          "add",
          "api",
          "--provider",
          "nitro",
          "--repo",
          "acme/api",
          "--like",
          "team",
          "--json",
        ],
      },
      { profile: "api", argv: ["profile", "rm", "api", "--json"] },
      { argv: ["team", "ls", "--json"] },
      { argv: ["team", "add", "cy@example.com", "--admin", "--name", "cy", "--json"] },
      { argv: ["team", "rm", "cy@example.com", "--json"] },
    ]);
  });

  it("treats changeable settings with null scope on control-plane profiles as profile-level", async () => {
    const plane = controlPlane((asked) =>
      asked.body.argv[1] === "settings"
        ? called(
            0,
            JSON.stringify({
              profile: "web",
              source: "/etc/sbx/config.toml (made on its control plane by bo)",
              admin: false,
              sections: [
                {
                  name: "sandbox",
                  entries: [
                    {
                      setting: "sandbox.cpu",
                      key: "cpu",
                      value: 8,
                      from: "profile (control plane)",
                      changeable: true,
                      scope: null,
                    },
                  ],
                },
              ],
            }),
          )
        : called(0, JSON.stringify({ changes: [] })),
    );
    const result = await ControlPlaneSandboxes.profileSettings(CONTROL_PLANE, "web", {
      fetch: plane.fetch,
    });
    expect(result.stored).toBe(true);
    expect(result.admin).toBe(false);
    expect(result.settings[0]?.scope).toBe("team");
  });

  it("extracts pairing URLs, workdirs, and untrusted repo config notices from sbx CLI output", () => {
    expect(
      extractPairingUrl("Pairing URL: https://api-fix.example.ts.net/pair#token=abc123\n"),
    ).toEqual({
      pairingUrl: "https://api-fix.example.ts.net/pair#token=abc123",
      httpBaseUrl: "https://api-fix.example.ts.net/",
    });
    expect(
      extractPairingUrl(
        "App link: t3code://pair?pairingUrl=http%3A%2F%2F127.0.0.1%3A4567%2Fpair%23token%3Dxyz",
      ),
    ).toEqual({
      pairingUrl: "http://127.0.0.1:4567/pair#token=xyz",
      httpBaseUrl: "http://127.0.0.1:4567/",
    });
    expect(extractPairingUrl("no pairing link here")).toBeNull();

    expect(extractWorkdirFromUpOutput("Synced repo (main → /work/t3code)\n")).toBe("/work/t3code");
    expect(extractWorkdirFromUpOutput("plain output")).toBeNull();

    expect(
      parseUntrustedRepoConfig(
        "sbx: this repo has a sandbox config, .sbxctl/config.toml, that changed since you trusted it.",
      ),
    ).toEqual({ file: ".sbxctl/config.toml", changed: true });
    expect(
      parseUntrustedRepoConfig(
        "sbx: this repo has a sandbox config, .sbxctl/config.toml, that this machine has not been told to trust.",
      ),
    ).toEqual({ file: ".sbxctl/config.toml", changed: false });
    expect(parseUntrustedRepoConfig("all good")).toBeNull();
  });

  it("merges, deduplicates, and validates http(s) published URLs from gateway and urls fields", () => {
    const sandboxes = parseSandboxListOutput(
      JSON.stringify({
        sandboxes: [
          {
            name: "web-box",
            profile: "team",
            status: "awake",
            gateway: [
              { name: "web", url: "https://web-box.dev.example.com" },
              { name: "api", url: "https://api-web-box.dev.example.com/v1" },
            ],
            urls: [
              { name: "web-dup", url: "https://web-box.dev.example.com/" },
              { name: "local", url: "http://127.0.0.1:3773/" },
              { name: "note", url: null },
              { name: "missing-url" },
              { name: "xss", url: "javascript:alert(1)" },
              { name: "file", url: "file:///etc/passwd" },
              { name: "ftp", url: "ftp://example.com" },
              { name: "bad", url: "not a url" },
            ],
          },
          {
            name: "asleep-box",
            profile: "team",
            status: "asleep",
            gateway: [{ name: "web", url: "https://asleep-box.dev.example.com" }],
          },
          {
            name: "invalid-only",
            profile: "team",
            status: "awake",
            gateway: [{ name: "bad", url: "javascript:void(0)" }],
            urls: [],
          },
          {
            name: "no-urls",
            profile: "team",
            status: "awake",
          },
        ],
      }),
      [],
    );

    expect(sandboxes[0]?.urls).toEqual([
      { name: "web", url: "https://web-box.dev.example.com" },
      { name: "api", url: "https://api-web-box.dev.example.com/v1" },
      { name: "local", url: "http://127.0.0.1:3773" },
    ]);
    expect(sandboxes[1]?.status).toBe("asleep");
    expect(sandboxes[1]?.urls).toEqual([
      { name: "web", url: "https://asleep-box.dev.example.com" },
    ]);
    expect(sandboxes[2]?.urls).toBeUndefined();
    expect("urls" in (sandboxes[2] ?? {})).toBe(false);
    expect(sandboxes[3]?.urls).toBeUndefined();
    expect("urls" in (sandboxes[3] ?? {})).toBe(false);
  });

  it("forwards sleepThreads on asleep sandboxes and omits them when awake or empty", () => {
    const sandboxes = parseSandboxListOutput(
      JSON.stringify({
        sandboxes: [
          {
            name: "asleep-threads",
            profile: "team",
            status: "asleep",
            sleepThreads: [
              {
                threadId: "thread-1",
                status: "paused",
                updatedAt: "2026-12-13T10:00:00.000Z",
              },
              {
                threadId: "thread-2",
                status: "completed",
                updatedAt: null,
              },
            ],
          },
          {
            name: "awake-threads",
            profile: "team",
            status: "awake",
            sleepThreads: [{ threadId: "thread-3", status: "paused" }],
          },
          {
            name: "asleep-empty",
            profile: "team",
            status: "asleep",
            sleepThreads: [],
          },
        ],
      }),
      [],
    );

    expect(sandboxes[0]?.sleepThreads).toEqual([
      {
        threadId: "thread-1",
        status: "paused",
        updatedAt: "2026-12-13T10:00:00.000Z",
      },
      {
        threadId: "thread-2",
        status: "completed",
      },
    ]);
    expect(sandboxes[1]?.sleepThreads).toBeUndefined();
    expect("sleepThreads" in (sandboxes[1] ?? {})).toBe(false);
    expect(sandboxes[2]?.sleepThreads).toBeUndefined();
    expect("sleepThreads" in (sandboxes[2] ?? {})).toBe(false);
  });

  it("validates arbitrary provider slugs and propagates discovered providers on status", async () => {
    expect(requestedSandboxProvider({ provider: "exe.dev" })).toBe("exe.dev");
    expect(requestedSandboxProvider({ provider: "docker_local" })).toBe("docker_local");
    expect(() => requestedSandboxProvider({ provider: "bad provider" })).toThrow(
      "is not a provider",
    );

    const cp = controlPlane((asked) => {
      if (asked.path === "/v1/call" && asked.body.argv[0] === "profile") {
        return called(
          0,
          JSON.stringify({
            defaultProfile: "dev",
            providers: [{ name: "exe.dev", description: "exe.dev VMs" }],
            profiles: [{ name: "dev", provider: "exe.dev", sandboxCount: 0, isDefault: true }],
          }),
        );
      }
      if (asked.path === "/v1/call" && asked.body.argv[0] === "ls") {
        return called(0, JSON.stringify([]));
      }
      return called(1, "", "unexpected");
    });

    const status = await ControlPlaneSandboxes.status(CONTROL_PLANE, { fetch: cp.fetch });
    expect(status.providers).toEqual([{ name: "exe.dev", description: "exe.dev VMs" }]);
  });

  it("removes sandboxes with --tree when requested and runs plugin remote actions", async () => {
    const argvLog: string[][] = [];
    const cp = controlPlane((asked) => {
      if (asked.path === "/v1/run") {
        argvLog.push([...asked.body.argv]);
        return streamed([{ out: JSON.stringify({ ok: true }) + "\n" }, { exit: 0 }]);
      }
      return called(1, "", "unexpected");
    });

    await ControlPlaneSandboxes.remove(CONTROL_PLANE, "root-box", true, {
      profile: "agents",
      tree: true,
      fetch: cp.fetch,
    });
    expect(argvLog[0]).toEqual(["rm", "root-box", "--force", "--tree", "--json"]);

    const actionResult = await ControlPlaneSandboxes.runPluginAction(
      CONTROL_PLANE,
      {
        name: "root-box",
        command: "plugin-revoke",
        profile: "agents",
        tree: true,
      },
      { fetch: cp.fetch },
    );
    expect(actionResult.ok).toBe(true);
    expect(argvLog[1]).toEqual(["plugin-revoke", "root-box", "--tree", "--json"]);

    await expect(
      ControlPlaneSandboxes.runPluginAction(
        CONTROL_PLANE,
        {
          name: "root-box",
          command: "bad command!",
        },
        { fetch: cp.fetch },
      ),
    ).rejects.toThrow("Invalid plugin command");
  });
});
