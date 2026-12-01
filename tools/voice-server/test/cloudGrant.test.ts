import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { requestCloudGrant } from "../src/cloudGrant.ts";

NodeTest.test("asks gils-voice for a device token with the host's token", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "voice-grant-"));
  const tokenFile = NodePath.join(root, "token");
  await NodeFSP.writeFile(tokenFile, "host-token\n");
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const grant = await requestCloudGrant(
    { url: "https://voice.example/", tokenFile },
    "Nils",
    async (url, init) => {
      calls.push({ url: String(url), init });
      return Response.json({ id: "d", token: "device-token", expiresAt: 99 }, { status: 201 });
    },
  );
  NodeAssert.deepEqual(grant, { url: "https://voice.example/d/device-token", expiresAt: 99 });
  NodeAssert.equal(calls[0]?.url, "https://voice.example/v1/devices");
  NodeAssert.equal(
    (calls[0]?.init?.headers as Record<string, string> | undefined)?.authorization,
    "Bearer host-token",
  );
  NodeAssert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), { label: "Nils" });
});

NodeTest.test("fails when gils-voice refuses the host", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "voice-grant-"));
  const tokenFile = NodePath.join(root, "token");
  await NodeFSP.writeFile(tokenFile, "host-token");
  await NodeAssert.rejects(
    requestCloudGrant({ tokenFile }, "", async () =>
      Response.json({ error: "unauthorized" }, { status: 401 }),
    ),
    /401/,
  );
});
