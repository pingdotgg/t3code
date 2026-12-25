// oxlint-disable-next-line effecttsgo/node-builtin-import -- the test builds a temporary home on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the test joins paths in that temporary home.
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";

import { listHelperFiles, readHelperFile, writeHelperFile } from "./McpHelperFiles.ts";

const home = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcp-helper-"));

it("lists helper credentials and leaves CUA and T3 data alone", () => {
  const root = home();
  NodeFS.mkdirSync(NodePath.join(root, ".agents"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, ".agents/slack.env"), "SLACK_USER_TOKEN=x", {
    mode: 0o600,
  });
  NodeFS.mkdirSync(NodePath.join(root, ".t3/userdata"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, ".t3/userdata/settings.json"), "{}");
  NodeFS.mkdirSync(NodePath.join(root, ".local/bin"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, ".local/bin/cua-driver"), "bin");

  assert.deepStrictEqual(listHelperFiles(root), [".agents/slack.env"]);
  assert.strictEqual(readHelperFile(".t3/userdata/settings.json", root), undefined);
  assert.strictEqual(readHelperFile("../.agents/slack.env", root), undefined);
});

it("writes a received helper file with mode 0600", () => {
  const root = home();
  writeHelperFile(".agents/coolify.env", new TextEncoder().encode("COOLIFY_ACCESS_TOKEN=y"), root);
  const mode = NodeFS.statSync(NodePath.join(root, ".agents/coolify.env")).mode & 0o777;
  assert.strictEqual(mode, 0o600);
  assert.throws(() => writeHelperFile("../outside", new Uint8Array(), root));
});
