import { assert, describe, it } from "@effect/vitest";

import {
  callControlPlane,
  controlPlaneBase,
  controlPlaneError,
  parseProfileSettings,
  parseUpResult,
  runControlPlane,
  type ControlPlaneFetch,
} from "./SandboxControlPlane.ts";

const CONTROL_PLANE = { url: "https://sbx.example.com/", token: "clerk-token" };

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
        authorization: "Bearer clerk-token",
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
      "The control plane at https://sbx.example.com did not take your S3 sign-in: bob@example.com may not use this profile.",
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
});
