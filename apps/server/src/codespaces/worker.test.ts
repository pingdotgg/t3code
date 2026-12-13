import * as VcsProcess from "../vcs/VcsProcess.ts";
// oxlint-disable effecttsgo/node-builtin-import -- integration test owns real temporary repositories and HTTP boundaries.
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import * as NodeFSP from "node:fs/promises";
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as CodespacesWorkspace from "./CodespacesWorkspace.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { resolveAttachmentPath } from "../attachmentStore.ts";
import {
  resolveCodexWorkspaceAttachments,
  resolveWorkspaceExtractedTextPath,
} from "./CodexWorkspaceAttachments.ts";
import { providerMessageTextWithAttachmentPaths } from "@t3tools/provider-core/server/attachmentPrompt";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as WorkspaceSearchIndex from "../workspace/WorkspaceSearchIndex.ts";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import type {
  ChatAttachment,
  FilesystemBrowseResult,
  ProjectSearchContentsResult,
  ProjectSearchEntriesResult,
  ProjectWriteFileResult,
  ReviewDiffPreviewResult,
} from "@t3tools/contracts";
import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { startWorker } from "./worker.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
const execute = NodeUtil.promisify(NodeChildProcess.execFile);
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});
async function fixture() {
  const root = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-workspace-proof-")),
  );
  cleanups.push(() => NodeFSP.rm(root, { recursive: true, force: true }));
  const local = NodePath.join(root, "local");
  const remote = NodePath.join(root, "remote");
  await NodeFSP.mkdir(local);
  await NodeFSP.mkdir(remote);
  for (const cwd of [local, remote]) {
    await execute("git", ["init", "-q"], { cwd });
    await NodeFSP.writeFile(NodePath.join(cwd, "proof.txt"), "baseline\n");
    await execute("git", ["add", "."], { cwd });
    await execute(
      "git",
      ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "initial"],
      { cwd },
    );
  }
  const worker = await startWorker(remote, "executor-token");
  cleanups.push(async () => {
    await new Promise<void>((resolve) => worker.server.close(() => resolve()));
    await worker.runtime.dispose();
  });
  const request = (path: string, init: RequestInit) =>
    // oxlint-disable-next-line effecttsgo/global-fetch -- exercises the real standalone HTTP boundary.
    fetch(`http://127.0.0.1:${worker.port}${path}`, init);
  async function call<A = unknown>(
    group: string,
    method: string,
    args: unknown[],
    token = "executor-token",
  ) {
    const response = await request("/call", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ group, method, args }),
    });
    return {
      response,
      body: response.status === 200 ? ((await response.json()) as { value: A }) : null,
    };
  }
  return { local, remote, call, request, worker };
}
describe("Codespace workspace worker", () => {
  it.each(["application/json", "application/x-ndjson"])(
    "acknowledges Git and keeps quiet jobs alive with %s",
    async (accept) => {
      const test = await fixture();
      const entered = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      cleanups.push(async () => released.resolve());
      const run = test.worker.runtime.runPromise;
      using _run = vi
        .spyOn(test.worker.runtime, "runPromise")
        .mockImplementation(async (...args) => {
          entered.resolve();
          await released.promise;
          return run(...args);
        });
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      try {
        const pending = test.request("/call", {
          method: "POST",
          headers: {
            authorization: "Bearer executor-token",
            "content-type": "application/json",
            accept,
          },
          body: JSON.stringify({
            group: "git",
            method: "execute",
            args: [
              { operation: "test", cwd: test.remote, args: ["rev-parse", "--is-inside-work-tree"] },
            ],
          }),
        });
        await entered.promise;
        const response = await pending;
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe(accept);
        const reader = response.body!.getReader();
        const heartbeat = reader.read();
        await vi.advanceTimersByTimeAsync(30_000);
        expect(new TextDecoder().decode((await heartbeat).value)).toBe("\n");
        released.resolve();
        const decoder = new TextDecoder();
        let body = "";
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
          body += decoder.decode(chunk.value, { stream: true });
        }
        body += decoder.decode();
        expect(JSON.parse(body.trim().split("\n").at(-1)!)).toMatchObject({
          value: { stdout: "true\n" },
        });
      } finally {
        released.resolve();
        vi.useRealTimers();
      }
    },
  );

  it("loads the deployed bundle with only its provisioned native search dependency", async () => {
    const { buildWorkspaceWorker } = await import("../../scripts/build-workspace-worker.ts");
    await buildWorkspaceWorker();
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-worker-bundle-"));
    cleanups.push(() => NodeFSP.rm(root, { recursive: true, force: true }));
    const bundle = NodePath.join(root, "worker.mjs");
    const nativeModules = NodePath.join(root, "node_modules", "@ff-labs");
    await NodeFSP.mkdir(nativeModules, { recursive: true });
    await NodeFSP.symlink(
      await NodeFSP.realpath(new URL("../../node_modules/@ff-labs/fff-node", import.meta.url)),
      NodePath.join(nativeModules, "fff-node"),
      "junction",
    );
    await NodeFSP.copyFile(new URL("../../dist-workspace/worker.mjs", import.meta.url), bundle);
    await expect(
      execute(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          "await import(process.argv[1])",
          NodeURL.pathToFileURL(bundle).href,
        ],
        { cwd: root },
      ),
    ).resolves.toMatchObject({ stdout: "", stderr: "" });
  });

  it("adds independent projects from local Git history without a devcontainer and preserves edits on reconnect", async () => {
    const test = await fixture();
    const bundle = NodePath.join(test.local, "source.bundle");
    const branch = (
      await execute("git", ["symbolic-ref", "--short", "HEAD"], { cwd: test.local })
    ).stdout.trim();
    await execute("git", ["bundle", "create", bundle, "HEAD", branch], { cwd: test.local });
    const add = async (projectId: string, folder: string) =>
      test.request(
        `/projects/prepare?input=${encodeURIComponent(JSON.stringify({ projectId, folder, ref: branch }))}`,
        {
          method: "POST",
          headers: { authorization: "Bearer executor-token" },
          body: await NodeFSP.readFile(bundle),
        },
      );
    const first = await add("first-project", "first");
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({
      remoteRoot: NodePath.join(test.remote, "first"),
      setupWarning: null,
    });
    const second = await add("second-project", "second");
    expect(second.status).toBe(200);
    const edited = NodePath.join(test.remote, "first/proof.txt");
    await NodeFSP.writeFile(edited, "remote edits");
    expect((await add("first-project", "first")).status).toBe(200);
    expect(await NodeFSP.readFile(edited, "utf8")).toBe("remote edits");
    expect(await NodeFSP.readFile(NodePath.join(test.remote, "second/proof.txt"), "utf8")).toBe(
      "baseline\n",
    );
    const duplicate = await add("different-project", "first");
    expect(duplicate.status).toBe(200);
    const duplicateBinding = (await duplicate.json()) as { remoteRoot: string };
    expect(duplicateBinding.remoteRoot).not.toBe(NodePath.join(test.remote, "first"));
    expect(NodePath.basename(duplicateBinding.remoteRoot)).toMatch(/^first-/);
    await NodeFSP.writeFile(
      NodePath.join(duplicateBinding.remoteRoot, "proof.txt"),
      "second project edits",
    );
    const reconnectedDuplicate = await add("different-project", "first");
    expect(reconnectedDuplicate.status).toBe(200);
    expect(await reconnectedDuplicate.json()).toMatchObject(duplicateBinding);
    expect(
      await NodeFSP.readFile(NodePath.join(duplicateBinding.remoteRoot, "proof.txt"), "utf8"),
    ).toBe("second project edits");
    expect(await NodeFSP.readFile(edited, "utf8")).toBe("remote edits");
    await NodeFSP.rm(duplicateBinding.remoteRoot, { recursive: true });
    const restored = await add("different-project", "first");
    expect(restored.status).toBe(200);
    expect(await restored.json()).toMatchObject(duplicateBinding);
    expect(
      await NodeFSP.readFile(NodePath.join(duplicateBinding.remoteRoot, "proof.txt"), "utf8"),
    ).toBe("baseline\n");
    expect((await add("different-project", "../escape")).status).toBe(400);
    expect(
      (
        await test.request("/health", {
          headers: { authorization: "Bearer executor-token" },
        })
      ).status,
    ).toBe(200);
  });

  it("keeps imported files usable when devcontainer setup cannot run safely", async () => {
    const test = await fixture();
    await NodeFSP.mkdir(NodePath.join(test.local, ".devcontainer"));
    await NodeFSP.writeFile(
      NodePath.join(test.local, ".devcontainer/devcontainer.json"),
      '// JSONC configuration\n{"remoteEnv":{"HOST":"${localEnv:HOME}"}, "onCreateCommand":"touch setup-ran",}',
    );
    await execute("git", ["add", ".devcontainer"], { cwd: test.local });
    await execute(
      "git",
      ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "setup"],
      { cwd: test.local },
    );
    const bundle = NodePath.join(test.local, "source.bundle");
    await execute("git", ["bundle", "create", bundle, "HEAD"], { cwd: test.local });
    const input = {
      projectId: "guarded-project",
      folder: "guarded",
      devcontainerPath: ".devcontainer/devcontainer.json",
    };
    const response = await test.request(
      `/projects/prepare?input=${encodeURIComponent(JSON.stringify(input))}`,
      {
        method: "POST",
        headers: { authorization: "Bearer executor-token" },
        body: await NodeFSP.readFile(bundle),
      },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      remoteRoot: NodePath.join(test.remote, "guarded"),
      setupWarning: expect.stringContaining("Project added."),
    });
    expect(await NodeFSP.readFile(NodePath.join(test.remote, "guarded/proof.txt"), "utf8")).toBe(
      "baseline\n",
    );
    await expect(
      NodeFSP.stat(NodePath.join(test.remote, "guarded/setup-ran")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(
      (
        await test.call("files", "readFile", [
          { cwd: NodePath.join(test.remote, "guarded"), relativePath: "proof.txt" },
        ])
      ).response.status,
    ).toBe(200);
  });

  it("scopes Claude relative file and shell operations to each project on a shared computer", async () => {
    const test = await fixture();
    await NodeFSP.mkdir(NodePath.join(test.remote, "nested"));
    await NodeFSP.writeFile(NodePath.join(test.remote, "nested/proof.txt"), "project only");
    const client = new Client({ name: "shared-computer-test", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL(
          `http://127.0.0.1:${test.worker.port}/claude/mcp?cwd=${encodeURIComponent(NodePath.join(test.remote, "nested"))}`,
        ),
        { requestInit: { headers: { Authorization: "Bearer executor-token" } } },
      ) as Transport,
    );
    cleanups.push(() => client.close());
    expect(
      await client.callTool({ name: "Read", arguments: { file_path: "proof.txt" } }),
    ).toMatchObject({ content: [{ text: expect.stringContaining("project only") }] });
    expect(await client.callTool({ name: "Bash", arguments: { command: "pwd" } })).toMatchObject({
      content: [{ text: expect.stringContaining(NodePath.join(test.remote, "nested")) }],
    });
  });

  it.each([false, true])(
    "rejects Claude paths into sibling projects and worker state with readOnly=%s",
    async (readOnly) => {
      const test = await fixture();
      const project = NodePath.join(test.remote, "project");
      const sibling = NodePath.join(test.remote, "project-other");
      await NodeFSP.mkdir(project);
      await NodeFSP.mkdir(sibling);
      await NodeFSP.writeFile(NodePath.join(project, "proof.txt"), "project only");
      await NodeFSP.writeFile(NodePath.join(sibling, "secret.txt"), "other project");
      await NodeFSP.mkdir(NodePath.join(test.remote, ".t3-executors"));
      await NodeFSP.writeFile(NodePath.join(test.remote, ".t3-executors/token"), "private token");
      await NodeFSP.symlink(sibling, NodePath.join(project, "escape"), "junction");
      for (const relativePath of ["escape/secret.txt", "../.t3-executors/token"]) {
        expect(
          (await test.call("files", "inspectAsset", [{ cwd: project, relativePath }])).response
            .status,
        ).toBe(400);
      }
      const client = new Client({ name: "project-boundary-test", version: "1.0.0" });
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(
            `http://127.0.0.1:${test.worker.port}/claude/mcp${readOnly ? "/read-only" : ""}?cwd=${encodeURIComponent(project)}`,
          ),
          { requestInit: { headers: { Authorization: "Bearer executor-token" } } },
        ) as Transport,
      );
      cleanups.push(() => client.close());
      expect(
        await client.callTool({ name: "Read", arguments: { file_path: "proof.txt" } }),
      ).toMatchObject({ content: [{ text: expect.stringContaining("project only") }] });
      for (const file_path of [
        "../project-other/secret.txt",
        NodePath.join(sibling, "secret.txt"),
        "escape/secret.txt",
        "../.t3-executors/token",
      ]) {
        expect(await client.callTool({ name: "Read", arguments: { file_path } })).toMatchObject({
          isError: true,
        });
      }
      for (const path of ["../project-other", "escape"]) {
        expect(
          await client.callTool({ name: "Glob", arguments: { path, pattern: "**/*" } }),
        ).toMatchObject({ isError: true });
        expect(
          await client.callTool({ name: "Grep", arguments: { path, pattern: "other" } }),
        ).toMatchObject({ isError: true });
      }
      if (!readOnly) {
        for (const file_path of ["../project-other/new.txt", "escape/new.txt"]) {
          expect(
            await client.callTool({ name: "Write", arguments: { file_path, content: "bad" } }),
          ).toMatchObject({ isError: true });
        }
        await expect(NodeFSP.stat(NodePath.join(sibling, "new.txt"))).rejects.toMatchObject({
          code: "ENOENT",
        });
      }
    },
  );

  async function claudeClient(readOnly = false) {
    const test = await fixture();
    const client = new Client({ name: "claude-workspace-test", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${test.worker.port}/claude/mcp${readOnly ? "/read-only" : ""}`),
        { requestInit: { headers: { Authorization: "Bearer executor-token" } } },
      ) as Transport,
    );
    cleanups.push(() => client.close());
    return { ...test, client };
  }

  it("runs Claude file tools and commands on remote files without changing the host checkout", async () => {
    const test = await claudeClient();
    await NodeFSP.writeFile(NodePath.join(test.local, "proof.txt"), "host-only\n");
    const tools = await test.client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toEqual([
      "Read",
      "Glob",
      "Grep",
      "Write",
      "Edit",
      "Bash",
    ]);
    expect(
      await test.client.callTool({ name: "Read", arguments: { file_path: "proof.txt" } }),
    ).toMatchObject({ content: [{ text: "1\tbaseline\n2\t" }] });
    expect(
      await test.client.callTool({
        name: "Write",
        arguments: { file_path: "src/new.txt", content: "replace replace" },
      }),
    ).not.toHaveProperty("isError");
    expect(
      await test.client.callTool({
        name: "Edit",
        arguments: {
          file_path: "src/new.txt",
          old_string: "replace",
          new_string: "literal $&",
          replace_all: true,
        },
      }),
    ).not.toHaveProperty("isError");
    expect(await NodeFSP.readFile(NodePath.join(test.remote, "src/new.txt"), "utf8")).toBe(
      "literal $& literal $&",
    );
    expect(
      await test.client.callTool({ name: "Glob", arguments: { pattern: "src/*.txt" } }),
    ).toMatchObject({ content: [{ text: "src/new.txt" }] });
    const command = await test.client.callTool({
      name: "Bash",
      arguments: { command: "printf remote-command > proof.txt; pwd" },
    });
    expect(command).toMatchObject({ content: [{ text: expect.stringContaining(test.remote) }] });
    expect(await NodeFSP.readFile(NodePath.join(test.remote, "proof.txt"), "utf8")).toBe(
      "remote-command",
    );
    expect(await NodeFSP.readFile(NodePath.join(test.local, "proof.txt"), "utf8")).toBe(
      "host-only\n",
    );
  });

  it("enforces read-only Claude tools at the remote endpoint", async () => {
    const test = await claudeClient(true);
    expect((await test.client.listTools()).tools.map((tool) => tool.name)).toEqual([
      "Read",
      "Glob",
      "Grep",
    ]);
    for (const name of ["Bash", "Write", "Edit"]) {
      expect(
        await test.client.callTool({
          name,
          arguments: {
            command: "touch bad",
            file_path: "proof.txt",
            content: "bad",
            old_string: "baseline",
            new_string: "bad",
          },
        }),
      ).toMatchObject({ isError: true });
    }
    expect(await NodeFSP.readFile(NodePath.join(test.remote, "proof.txt"), "utf8")).toBe(
      "baseline\n",
    );
  });

  it("reads later Claude file sections after skipping more than 1 MiB", async () => {
    const test = await claudeClient(true);
    await NodeFSP.writeFile(
      NodePath.join(test.remote, "large.txt"),
      "skip\n".repeat(230000) + "later\nlast\n",
    );
    expect(
      await test.client.callTool({
        name: "Read",
        arguments: { file_path: "large.txt", offset: 230001, limit: 2 },
      }),
    ).toMatchObject({ content: [{ text: "230001\tlater\n230002\tlast" }] });
    expect(
      await test.client.callTool({
        name: "Read",
        arguments: { file_path: "large.txt", offset: 230010 },
      }),
    ).toMatchObject({ content: [{ text: "" }] });
    await NodeFSP.writeFile(
      NodePath.join(test.remote, "long-line.txt"),
      "x".repeat(2 * 1024 * 1024) + "\nlater café\n",
    );
    expect(
      await test.client.callTool({
        name: "Read",
        arguments: { file_path: "long-line.txt", offset: 2, limit: 1 },
      }),
    ).toMatchObject({ content: [{ text: "2\tlater café" }] });
    expect(
      await test.client.callTool({
        name: "Read",
        arguments: { file_path: "long-line.txt", limit: 1 },
      }),
    ).toMatchObject({
      content: [{ text: "1\t" + "x".repeat(1024 * 1024) + "\n[Output truncated at 1 MiB]" }],
    });
  });

  it("returns workspace-relative Claude search paths from nested directories", async () => {
    const test = await claudeClient(true);
    await NodeFSP.mkdir(NodePath.join(test.remote, "src"));
    await NodeFSP.writeFile(NodePath.join(test.remote, "index.txt"), "wrong root file");
    await NodeFSP.writeFile(NodePath.join(test.remote, "src/index.txt"), "nested match");
    expect(
      await test.client.callTool({ name: "Glob", arguments: { path: "src", pattern: "*.txt" } }),
    ).toMatchObject({ content: [{ text: "src/index.txt" }] });
    expect(
      await test.client.callTool({ name: "Grep", arguments: { path: "src", pattern: "nested" } }),
    ).toMatchObject({ content: [{ text: expect.stringContaining('"path":"src/index.txt"') }] });
    expect(
      await test.client.callTool({ name: "Read", arguments: { file_path: "src/index.txt" } }),
    ).toMatchObject({ content: [{ text: "1\tnested match" }] });
  });

  it("refuses Claude file paths outside the remote root, including symlinks", async () => {
    const test = await claudeClient();
    await NodeFSP.symlink(test.local, NodePath.join(test.remote, "host-link"));
    for (const file_path of [
      NodePath.join(test.local, "proof.txt"),
      "../local/proof.txt",
      "host-link/proof.txt",
    ]) {
      expect(await test.client.callTool({ name: "Read", arguments: { file_path } })).toMatchObject({
        isError: true,
      });
      expect(
        await test.client.callTool({ name: "Write", arguments: { file_path, content: "bad" } }),
      ).toMatchObject({ isError: true });
    }
    expect(await NodeFSP.readFile(NodePath.join(test.local, "proof.txt"), "utf8")).toBe(
      "baseline\n",
    );
  });

  it("bounds Claude command duration and output, and refuses background execution", async () => {
    const test = await claudeClient();
    expect(
      await test.client.callTool({
        name: "Bash",
        arguments: { command: "node -e 'setInterval(() => {}, 1000)'", timeout: 30 },
      }),
    ).toMatchObject({ isError: true });
    expect(
      await test.client.callTool({
        name: "Bash",
        arguments: { command: "node -e 'process.stdout.write(Buffer.alloc(2000000, 120))'" },
      }),
    ).toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining("output limit exceeded") }],
    });
    expect(
      await test.client.callTool({
        name: "Bash",
        arguments: { command: "touch background-proof", run_in_background: true },
      }),
    ).toMatchObject({ isError: true });
    await expect(NodeFSP.stat(NodePath.join(test.remote, "background-proof"))).rejects.toThrow();
  });
  it("reads remote metadata, detects extensionless images and refuses outside paths", async () => {
    const test = await fixture();
    const image = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
    await NodeFSP.writeFile(NodePath.join(test.remote, "image"), image);
    const metadata = (relativePath: string) =>
      test.call("files", "getMetadata", [{ cwd: test.remote, relativePath }]);
    expect((await metadata("proof.txt")).body?.value).toMatchObject({ kind: "file" });
    expect((await metadata("image")).body?.value).toEqual({
      kind: "file",
      byteLength: image.length,
      mimeType: "image/png",
    });
    expect((await metadata(".")).body?.value).toEqual({ kind: "directory" });
    expect((await metadata("missing")).body?.value).toBeNull();
    expect((await metadata(NodePath.join(test.local, "proof.txt"))).body?.value).toBeNull();
  });

  it.effect("browses relative Windows folder queries in the actual remote worker", () =>
    Effect.gen(function* () {
      const test = yield* Effect.promise(fixture);
      yield* Effect.promise(() =>
        NodeFSP.mkdir(NodePath.join(test.remote, "src", "components"), { recursive: true }),
      );
      const layer = CodespacesWorkspace.layer.pipe(
        Layer.provide(
          Layer.mock(ServerSecretStore.ServerSecretStore)({
            get: () => Effect.succeedNone,
            set: () => Effect.void,
          }),
        ),
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(NodeServices.layer),
      );
      yield* Effect.gen(function* () {
        const workspace = yield* CodespacesWorkspace.CodespacesWorkspace;
        yield* workspace.bind({
          projectId: "windows-browse",
          localRoot: "C:\\Repo",
          name: "space",
        });
        yield* workspace.register({
          name: "space",
          remoteRoot: test.remote,
          workerUrl: `http://127.0.0.1:${test.worker.port}`,
          execServerUrl: "ws://localhost:1",
          token: "executor-token",
        });
        for (const partialPath of [".\\src\\", ".\\src\\comp", "./src/"]) {
          const result = yield* workspace.call<FilesystemBrowseResult>(
            "C:\\Repo",
            "entries",
            "browse",
            [{ cwd: "C:\\Repo", partialPath }],
          );
          expect(result.parentPath).toBe("C:\\Repo\\src");
          expect(result.entries).toEqual([
            { name: "components", fullPath: "C:\\Repo\\src\\components" },
          ]);
        }
      }).pipe(Effect.provide(layer));
    }),
  );
  it("marks ignored directory entries and keeps tracked or ordinary files unmarked", async () => {
    const test = await fixture();
    await NodeFSP.writeFile(
      NodePath.join(test.remote, ".gitignore"),
      "node_modules/\ngenerated.txt\nproof.txt\n",
    );
    await NodeFSP.mkdir(NodePath.join(test.remote, "node_modules"));
    await NodeFSP.writeFile(NodePath.join(test.remote, "node_modules", "module.js"), "module");
    await NodeFSP.writeFile(NodePath.join(test.remote, "generated.txt"), "generated");
    await NodeFSP.writeFile(NodePath.join(test.remote, "ordinary.txt"), "ordinary");
    const root = await test.call<{ entries: Array<{ path: string; ignored?: boolean }> }>(
      "entries",
      "list",
      [{ cwd: test.remote, directoryPath: "" }],
    );
    expect(root.body?.value.entries).toEqual(
      expect.arrayContaining([
        { path: "node_modules", kind: "directory", ignored: true },
        { path: "generated.txt", kind: "file", ignored: true },
        { path: "proof.txt", kind: "file" },
        { path: "ordinary.txt", kind: "file" },
      ]),
    );
    const nested = await test.call<{ entries: unknown[] }>("entries", "list", [
      { cwd: test.remote, directoryPath: "node_modules" },
    ]);
    expect(nested.body?.value.entries).toEqual([
      { path: "node_modules/module.js", kind: "file", ignored: true },
    ]);
  });
  it("lists ignored remote files without listing excluded directories or host files", async () => {
    const test = await fixture();
    await NodeFSP.writeFile(NodePath.join(test.remote, ".gitignore"), "*.txt\nnode_modules/\n");
    await NodeFSP.writeFile(NodePath.join(test.remote, "secret.txt"), "remote");
    await NodeFSP.writeFile(NodePath.join(test.local, "host-only.txt"), "host");
    await NodeFSP.mkdir(NodePath.join(test.remote, "node_modules"));
    await NodeFSP.writeFile(
      NodePath.join(test.remote, "node_modules", "large.txt"),
      "ignored tree",
    );
    await NodeFSP.symlink(
      NodePath.join(test.local, "host-only.txt"),
      NodePath.join(test.remote, "link.txt"),
    );
    const result = await test.call<{
      files: Array<{ path: string; byteLength: number }>;
      truncated: boolean;
    }>("entries", "listIgnoredFiles", [{ cwd: test.remote }]);
    expect(result.body?.value).toEqual({
      files: [{ path: "secret.txt", byteLength: 6 }],
      truncated: false,
    });
  });
  it.effect("commits remote files without translating path-shaped subject or body text", () =>
    Effect.gen(function* () {
      const test = yield* Effect.promise(fixture);
      yield* Effect.promise(async () => {
        await execute("git", ["config", "user.name", "Test"], { cwd: test.remote });
        await execute("git", ["config", "user.email", "test@example.com"], { cwd: test.remote });
        await NodeFSP.writeFile(NodePath.join(test.remote, "proof.txt"), "commit me\n");
      });
      const layer = CodespacesWorkspace.layer.pipe(
        Layer.provide(
          Layer.mock(ServerSecretStore.ServerSecretStore)({
            get: () => Effect.succeedNone,
            set: () => Effect.void,
          }),
        ),
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(NodeServices.layer),
      );
      yield* Effect.gen(function* () {
        const workspace = yield* CodespacesWorkspace.CodespacesWorkspace;
        yield* workspace.bind({ projectId: "commit", localRoot: test.local, name: "space" });
        yield* workspace.register({
          name: "space",
          remoteRoot: test.remote,
          workerUrl: `http://127.0.0.1:${test.worker.port}`,
          execServerUrl: "ws://localhost:1",
          token: "executor-token",
        });
        const subject = test.local + "/documented-path";
        const body = test.local + "/more-details\nLeave these paths unchanged.";
        yield* workspace.call(test.local, "git", "commit", [
          test.local,
          subject,
          body,
          { stage: { filePaths: ["proof.txt"] } },
        ]);
        const message = yield* Effect.promise(() =>
          execute("git", ["log", "-1", "--format=%B"], { cwd: test.remote }),
        );
        expect(message.stdout.trimEnd()).toBe(subject + "\n\n" + body);
        expect(yield* workspace.call(test.local, "git", "listWorktreePaths", [test.local])).toEqual(
          [test.local],
        );
        expect(
          (yield* Effect.promise(() =>
            execute("git", ["log", "-1", "--format=%s"], { cwd: test.local }),
          )).stdout.trim(),
        ).toBe("initial");
      }).pipe(Effect.provide(layer));
    }),
  );
  it("edits and checkpoints remote files while preserving local checkout and remote staging", async () => {
    const test = await fixture();
    const baseline = "refs/t3/orchestration-v2/checkpoints/test/baseline";
    const after = "refs/t3/orchestration-v2/checkpoints/test/after";
    expect(
      (
        await test.call("checkpoints", "captureCheckpoint", [
          { cwd: test.remote, checkpointRef: baseline },
        ])
      ).body,
    ).toEqual({ value: null });
    await test.call("files", "writeFile", [
      { cwd: test.remote, relativePath: "proof.txt", contents: "remote work\n" },
    ]);
    expect(
      (
        await test.call("checkpoints", "captureCheckpoint", [
          { cwd: test.remote, checkpointRef: after },
        ])
      ).body,
    ).toEqual({ value: null });
    const diff = await test.call("checkpoints", "diffCheckpoints", [
      {
        cwd: test.remote,
        fromCheckpointRef: baseline,
        toCheckpointRef: after,
        ignoreWhitespace: false,
      },
    ]);
    expect(diff.body?.value).toContain("+remote work");
    expect(await NodeFSP.readFile(NodePath.join(test.local, "proof.txt"), "utf8")).toBe(
      "baseline\n",
    );
    expect((await execute("git", ["diff", "--cached"], { cwd: test.remote })).stdout).toBe("");
    await test.call("checkpoints", "restoreCheckpoint", [
      { cwd: test.remote, checkpointRef: baseline },
    ]);
    expect(await NodeFSP.readFile(NodePath.join(test.remote, "proof.txt"), "utf8")).toBe(
      "baseline\n",
    );
  });
  it.effect(
    "creates, edits, checkpoints and removes remote worktrees without host directories",
    () =>
      Effect.gen(function* () {
        const test = yield* Effect.promise(fixture);
        const layer = CodespacesWorkspace.layer.pipe(
          Layer.provide(
            Layer.mock(ServerSecretStore.ServerSecretStore)({
              get: () => Effect.succeedNone,
              set: () => Effect.void,
            }),
          ),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(NodeServices.layer),
        );
        yield* Effect.gen(function* () {
          const workspace = yield* CodespacesWorkspace.CodespacesWorkspace;
          const exists = yield* CodespacesWorkspace.makeWorkspacePathExists;
          yield* workspace.bind({ projectId: "worktree", localRoot: test.local, name: "space" });
          const executor = {
            name: "space",
            remoteRoot: test.remote,
            workerUrl: `http://127.0.0.1:${test.worker.port}`,
            execServerUrl: "ws://localhost:1",
            token: "executor-token",
          };
          yield* workspace.register(executor);
          const invalid = yield* workspace
            .call(test.local, "git", "createWorktree", [
              {
                cwd: test.local,
                refName: "HEAD",
                newRefName: "feature/invalid",
                path: NodePath.join(test.local, "tracked-worktree"),
              },
            ])
            .pipe(Effect.result);
          expect(invalid._tag).toBe("Failure");
          let claimedPath: string | null = null;
          const created = yield* workspace.call<{ worktree: { path: string } }>(
            test.local,
            "git",
            "createWorktree",
            [
              { cwd: test.local, refName: "HEAD", newRefName: "feature/remote", path: null },
              {
                worktreesDirectory: NodePath.join(test.local, "host-worktrees"),
                progress: {
                  onWorktreeClaimed: (path: string) =>
                    Effect.sync(() => {
                      claimedPath = path;
                    }),
                },
              },
            ],
          );
          const worktree = created.worktree.path;
          expect(claimedPath).toBe(worktree);
          type StatusPoll = Effect.Success<
            ReturnType<GitVcsDriver.GitVcsDriver["Service"]["readStatusPoll"]>
          >;
          const poll = yield* workspace.call<StatusPoll>(worktree, "git", "readStatusPoll", [
            worktree,
            "feature/remote",
            false,
          ]);
          if (!poll) throw new Error("Expected worktree status inputs");
          expect(
            yield* workspace.call(worktree, "git", "readStatusPollStamp", [
              worktree,
              "feature/remote",
              poll,
            ]),
          ).toBe(poll.inputStamp);
          let output = "";
          yield* workspace.call(worktree, "git", "execute", [
            {
              operation: "test",
              cwd: worktree,
              args: ["log", "-1", "--format=%s"],
              progress: {
                onStdoutLine: (line: string) =>
                  Effect.sync(() => {
                    output += line;
                  }),
              },
            },
          ]);
          expect(output).toBe("initial");
          expect(
            worktree.startsWith(NodePath.join(test.local, ".git", "t3-worktrees") + NodePath.sep),
          ).toBe(true);
          expect(yield* exists(worktree, true)).toBe(true);
          yield* Effect.promise(async () => {
            await expect(NodeFSP.stat(worktree)).rejects.toThrow();
            await expect(
              NodeFSP.stat(NodePath.join(test.local, "host-worktrees")),
            ).rejects.toThrow();
          });
          yield* workspace.call(worktree, "files", "writeFile", [
            { cwd: worktree, relativePath: "AGENTS.md", contents: "Use worktree conventions.\n" },
          ]);
          expect(
            yield* workspace.call(worktree, "files", "readRepositoryInstructions", [
              { cwd: worktree, fileName: "AGENTS.md" },
            ]),
          ).toBe("Use worktree conventions.");
          yield* Effect.promise(() =>
            NodeFSP.rm(
              CodespacesWorkspace.mapWorkspacePath(worktree, test.local, test.remote) +
                "/AGENTS.md",
            ),
          );
          const baseline = "refs/t3/orchestration-v2/checkpoints/worktree/baseline";
          yield* workspace.call(worktree, "checkpoints", "captureCheckpoint", [
            { cwd: worktree, checkpointRef: baseline },
          ]);
          yield* workspace.call(worktree, "files", "writeFile", [
            { cwd: worktree, relativePath: "proof.txt", contents: "worktree only\n" },
          ]);
          const preview = yield* workspace.call<ReviewDiffPreviewResult>(
            worktree,
            "git",
            "getReviewDiffPreview",
            [{ cwd: worktree, sourceKind: "working-tree" }],
          );
          expect(preview.cwd).toBe(worktree);
          expect(DateTime.isUtc(preview.generatedAt)).toBe(true);
          expect(preview.sources[0]?.diff).toContain("+worktree only");
          expect(
            yield* workspace.call(worktree, "files", "readFile", [
              { cwd: worktree, relativePath: "proof.txt" },
            ]),
          ).toMatchObject({ contents: "worktree only\n" });
          yield* Effect.promise(async () => {
            for (const cwd of [test.local, test.remote])
              expect(await NodeFSP.readFile(NodePath.join(cwd, "proof.txt"), "utf8")).toBe(
                "baseline\n",
              );
          });
          yield* workspace.disconnect("space");
          expect((yield* Effect.result(exists(worktree)))._tag).toBe("Failure");
          yield* workspace.register(executor);
          expect(yield* exists(worktree)).toBe(true);
          yield* workspace.call(worktree, "checkpoints", "restoreCheckpoint", [
            { cwd: worktree, checkpointRef: baseline },
          ]);
          expect(
            yield* workspace.call(worktree, "files", "readFile", [
              { cwd: worktree, relativePath: "proof.txt" },
            ]),
          ).toMatchObject({ contents: "baseline\n" });
          yield* workspace.call(test.local, "git", "removeWorktree", [
            { cwd: test.local, path: worktree, force: true },
          ]);
          expect(yield* exists(worktree)).toBe(false);
          const recreated = yield* workspace.call<{ worktree: { path: string } }>(
            test.local,
            "git",
            "createWorktree",
            [{ cwd: test.local, refName: "feature/remote", path: worktree }],
          );
          expect(recreated.worktree.path).toBe(worktree);
          expect(yield* exists(worktree)).toBe(true);
        }).pipe(Effect.provide(Layer.mergeAll(layer, NodeServices.layer)));
      }),
  );

  it("lists and reads remote workspace files", async () => {
    const test = await fixture();
    await NodeFSP.writeFile(NodePath.join(test.remote, "only-remote.txt"), "hello remote");
    expect(
      (
        await test.call<{ entries: unknown[] }>("entries", "list", [
          { cwd: test.remote, directoryPath: "" },
        ])
      ).body?.value.entries,
    ).toContainEqual({ path: "only-remote.txt", kind: "file" });
    expect(
      (
        await test.call<{ contents: string }>("files", "readFile", [
          { cwd: test.remote, relativePath: "only-remote.txt" },
        ])
      ).body?.value.contents,
    ).toBe("hello remote");
  });
  it("finds shortened paths, ranks exact filenames first, and retains search filters", async () => {
    const test = await fixture();
    for (const path of [
      "src/components/Composer.tsx",
      "src/components/composePrompt.ts",
      "docs/composer.tsx-notes.md",
      "images/Composer.png",
    ]) {
      await NodeFSP.mkdir(NodePath.dirname(NodePath.join(test.remote, path)), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(test.remote, path), "fixture");
    }
    const search = async (query: string, extra = {}) =>
      (
        await test.call<ProjectSearchEntriesResult>("entries", "search", [
          { cwd: test.remote, query, limit: 10, ...extra },
        ])
      ).body!.value;
    const fuzzy = await search("  @./cmp  ");
    expect(fuzzy.entries).toContainEqual({ path: "src/components/Composer.tsx", kind: "file" });
    expect(fuzzy.entries).toContainEqual({ path: "src/components", kind: "directory" });
    expect((await search("Composer.tsx")).entries[0]?.path).toBe("src/components/Composer.tsx");
    const limited = await search("cmp", { kind: "file", limit: 1 });
    expect(limited.entries).toHaveLength(1);
    expect(limited.entries[0]?.kind).toBe("file");
    expect(limited.truncated).toBe(true);
    expect((await search("cmp", { imageOnly: true })).entries).toEqual([
      { path: "images/Composer.png", kind: "file" },
    ]);
    expect(
      (await search("cmp", { kind: "directory" })).entries.every(
        (entry) => entry.kind === "directory",
      ),
    ).toBe(true);
    expect((await search("does-not-match")).entries).toEqual([]);
  });
  it("searches beyond the recursive listing limit and truncates only matching results", async () => {
    const test = await fixture();
    const blob = await execute("git", ["hash-object", "-w", "proof.txt"], { cwd: test.remote });
    const paths = [
      ...Array.from({ length: 20001 }, (_, i) => `bulk/file-${String(i).padStart(5, "0")}.txt`),
      "zz-target/unique-target.ts",
    ];
    const index = NodeChildProcess.spawnSync("git", ["update-index", "--index-info"], {
      cwd: test.remote,
      input: paths.map((path) => `100644 ${blob.stdout.trim()}\t${path}\n`).join(""),
      encoding: "utf8",
    });
    expect(index.status, index.stderr).toBe(0);
    const listed = await test.call<ProjectSearchEntriesResult>("entries", "list", [
      { cwd: test.remote },
    ]);
    expect(listed.body?.value.entries).toHaveLength(20000);
    expect(listed.body?.value.truncated).toBe(true);
    expect(listed.body?.value.entries.some((entry) => entry.path === paths.at(-1))).toBe(false);
    const search = async (query: string, kind: "file" | "directory" = "file") =>
      (
        await test.call<ProjectSearchEntriesResult>("entries", "search", [
          { cwd: test.remote, query, kind, limit: 1 },
        ])
      ).body!.value;
    expect(await search("unique-target.ts")).toEqual({
      entries: [{ path: "zz-target/unique-target.ts", kind: "file" }],
      truncated: false,
    });
    expect(await search("zz-target", "directory")).toEqual({
      entries: [{ path: "zz-target", kind: "directory" }],
      truncated: false,
    });
    expect((await search("file-")).truncated).toBe(true);
  });
  it.effect(
    "routed saves stream large and JSON-expanded contents without changing local files",
    () =>
      Effect.gen(function* () {
        const test = yield* Effect.promise(fixture);
        const layer = CodespacesWorkspace.layer.pipe(
          Layer.provide(
            Layer.mock(ServerSecretStore.ServerSecretStore)({
              get: () => Effect.succeedNone,
              set: () => Effect.void,
            }),
          ),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(NodeServices.layer),
        );
        yield* Effect.gen(function* () {
          const workspace = yield* CodespacesWorkspace.CodespacesWorkspace;
          yield* workspace.register({
            name: "space",
            remoteRoot: test.remote,
            workerUrl: `http://127.0.0.1:${test.worker.port}`,
            execServerUrl: "ws://localhost:1",
            token: "executor-token",
          });
          yield* workspace.bind({ projectId: "test", localRoot: test.local, name: "space" });
          yield* Effect.promise(() =>
            NodeFSP.chmod(NodePath.join(test.remote, "proof.txt"), 0o755),
          );
          const cases = [
            { relativePath: "proof.txt", contents: "large update\n".repeat(300000) },
            {
              relativePath: "nested/escaped & unicode.txt",
              contents: "\u0001".repeat(400000) + 'café 🙂 "\\\n',
            },
          ];
          for (const input of cases) {
            expect(Buffer.byteLength(JSON.stringify(input))).toBeGreaterThan(2 * 1024 * 1024);
            const result = yield* workspace.call<ProjectWriteFileResult>(
              test.local,
              "files",
              "writeFile",
              [{ cwd: test.local, ...input }],
            );
            expect(result).toEqual({ relativePath: input.relativePath });
            expect(
              yield* Effect.promise(() =>
                NodeFSP.readFile(NodePath.join(test.remote, input.relativePath), "utf8"),
              ),
            ).toBe(input.contents);
          }
          expect(
            (yield* Effect.promise(() => NodeFSP.stat(NodePath.join(test.remote, "proof.txt"))))
              .mode & 0o777,
          ).toBe(0o755);
          yield* Effect.promise(() =>
            NodeFSP.symlink("proof.txt", NodePath.join(test.remote, "linked.txt")),
          );
          yield* workspace.call(test.local, "files", "writeFile", [
            { cwd: test.local, relativePath: "linked.txt", contents: "updated through link" },
          ]);
          expect(
            yield* Effect.promise(() =>
              NodeFSP.readFile(NodePath.join(test.remote, "proof.txt"), "utf8"),
            ),
          ).toBe("updated through link");
          expect(
            (yield* Effect.promise(() =>
              NodeFSP.lstat(NodePath.join(test.remote, "linked.txt")),
            )).isSymbolicLink(),
          ).toBe(true);
          expect(
            yield* workspace
              .call<ProjectWriteFileResult>(test.local, "files", "writeFile", [
                { cwd: test.local, relativePath: "../outside.txt", contents: "escape" },
              ])
              .pipe(Effect.flip),
          ).toMatchObject({ _tag: "CodespacesError", code: "bootstrap" });
          expect(
            yield* Effect.promise(() =>
              NodeFSP.readFile(NodePath.join(test.local, "proof.txt"), "utf8"),
            ),
          ).toBe("baseline\n");
          expect(
            (yield* Effect.promise(() => NodeFSP.readdir(test.remote))).some((name) =>
              name.startsWith(".t3-write-"),
            ),
          ).toBe(false);
        }).pipe(Effect.provide(layer));
      }),
  );
  it.effect(
    "stages large attachments outside Git and uses executor paths in provider prompts",
    () =>
      Effect.gen(function* () {
        const test = yield* Effect.promise(fixture);
        const attachmentsDir = NodePath.join(test.local, "attachments");
        yield* Effect.promise(() => NodeFSP.mkdir(attachmentsDir));
        const bytes = Buffer.alloc(3 * 1024 * 1024, 42);
        const attachment: ChatAttachment = {
          type: "file",
          id: "thread-11111111-1111-4111-8111-111111111111-pdf",
          name: "report.pdf",
          mimeType: "application/pdf",
          sizeBytes: bytes.length,
        };
        const localPath = resolveAttachmentPath({ attachmentsDir, attachment })!;
        yield* Effect.promise(() => NodeFSP.writeFile(localPath, bytes));
        const layer = CodespacesWorkspace.layer.pipe(
          Layer.provide(
            Layer.mock(ServerSecretStore.ServerSecretStore)({
              get: () => Effect.succeedNone,
              set: () => Effect.void,
            }),
          ),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(NodeServices.layer),
        );
        yield* Effect.gen(function* () {
          const workspace = yield* CodespacesWorkspace.CodespacesWorkspace;
          const input = { cwd: test.local, attachmentsDir, attachments: [attachment] };
          expect(
            (yield* resolveCodexWorkspaceAttachments(workspace, input)).get(attachment.id),
          ).toBe(localPath);
          yield* workspace.bind({ projectId: "attachments", localRoot: test.local, name: "space" });
          yield* workspace.register({
            name: "space",
            remoteRoot: test.remote,
            workerUrl: `http://127.0.0.1:${test.worker.port}`,
            execServerUrl: "ws://localhost:1",
            token: "executor-token",
          });
          const paths = yield* resolveCodexWorkspaceAttachments(workspace, input);
          const remotePath = paths.get(attachment.id)!;
          cleanups.push(() =>
            NodeFSP.rm(NodePath.dirname(remotePath), { recursive: true, force: true }),
          );
          expect(
            (yield* resolveCodexWorkspaceAttachments(workspace, input)).get(attachment.id),
          ).toBe(remotePath);
          const restarted = yield* Effect.promise(() => startWorker(test.remote, "restart-token"));
          cleanups.push(async () => {
            await new Promise<void>((resolve) => restarted.server.close(() => resolve()));
            await restarted.runtime.dispose();
          });
          yield* workspace.register({
            name: "space",
            remoteRoot: test.remote,
            workerUrl: `http://127.0.0.1:${restarted.port}`,
            execServerUrl: "ws://localhost:2",
            token: "restart-token",
          });
          expect(
            (yield* resolveCodexWorkspaceAttachments(workspace, input)).get(attachment.id),
          ).toBe(remotePath);
          const directory = NodePath.dirname(remotePath);
          expect(yield* Effect.promise(() => NodeFSP.readdir(directory))).toEqual([
            NodePath.basename(remotePath),
          ]);
          const pressure = NodePath.join(directory, "pressure.pdf");
          yield* Effect.promise(async () => {
            await NodeFSP.writeFile(pressure, "");
            await NodeFSP.truncate(pressure, 512 * 1024 * 1024);
          });
          yield* Effect.promise(() => NodeFSP.writeFile(localPath, Buffer.from("new contents")));
          expect(
            (yield* resolveCodexWorkspaceAttachments(workspace, input).pipe(Effect.flip)).code,
          ).toBe("storage");
          expect((yield* Effect.promise(() => NodeFSP.readFile(remotePath))).equals(bytes)).toBe(
            true,
          );
          expect((yield* Effect.promise(() => NodeFSP.readdir(directory))).sort()).toEqual(
            [NodePath.basename(remotePath), "pressure.pdf"].sort(),
          );
          yield* Effect.promise(() => NodeFSP.writeFile(localPath, bytes));
          expect(
            (yield* resolveCodexWorkspaceAttachments(workspace, input)).get(attachment.id),
          ).toBe(remotePath);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(remotePath, Buffer.alloc(bytes.length, 43)),
          );
          expect(
            (yield* resolveCodexWorkspaceAttachments(workspace, input).pipe(Effect.flip)).code,
          ).toBe("bootstrap");
          yield* Effect.promise(() => NodeFSP.writeFile(remotePath, bytes));
          expect(remotePath).not.toBe(localPath);
          expect(remotePath.startsWith(test.remote + "/")).toBe(false);
          expect((yield* Effect.promise(() => NodeFSP.readFile(remotePath))).equals(bytes)).toBe(
            true,
          );
          expect((yield* Effect.promise(() => NodeFSP.readFile(localPath))).equals(bytes)).toBe(
            true,
          );
          const prompt = yield* providerMessageTextWithAttachmentPaths({
            text: "Read this report",
            attachments: [attachment],
            resolveAttachmentPath: (attachment) => paths.get(attachment.id) ?? null,
          });
          expect(prompt).toContain(remotePath);
          expect(prompt).not.toContain(localPath);
          yield* Effect.promise(() => NodeFSP.rm(pressure));
          const document: ChatAttachment = {
            ...attachment,
            id: "thread-22222222-2222-4222-8222-222222222222-docx",
            name: "report.docx",
            mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          };
          const documentPath = resolveAttachmentPath({ attachmentsDir, attachment: document })!;
          yield* Effect.promise(() => NodeFSP.writeFile(documentPath, "document"));
          yield* Effect.promise(() => NodeFSP.writeFile(documentPath + ".txt", "extracted report"));
          const documentPaths = yield* resolveCodexWorkspaceAttachments(workspace, {
            ...input,
            attachments: [document],
          });
          const extractedPath = yield* resolveWorkspaceExtractedTextPath(workspace, {
            ...input,
            attachments: [document],
            attachmentPaths: documentPaths,
            path: documentPaths.get(document.id)!,
          }).pipe(Effect.provide(NodeServices.layer));
          expect(extractedPath).toBeDefined();
          expect(extractedPath).not.toBe(documentPath + ".txt");
          expect(yield* Effect.promise(() => NodeFSP.readFile(extractedPath!, "utf8"))).toBe(
            "extracted report",
          );
          yield* workspace.disconnect("space");
          expect(
            (yield* resolveCodexWorkspaceAttachments(workspace, input).pipe(Effect.flip)).code,
          ).toBe("conflict");
        }).pipe(Effect.provide(layer));
        expect(
          (yield* Effect.promise(() =>
            execute("git", ["status", "--porcelain"], { cwd: test.remote }),
          )).stdout,
        ).toBe("");
        yield* Effect.gen(function* () {
          const client = yield* HttpClient.HttpClient;
          const bad = yield* client.execute(
            HttpClientRequest.post(
              `http://127.0.0.1:${test.worker.port}/attachments/..%2Fescape`,
            ).pipe(
              HttpClientRequest.setHeader("authorization", "Bearer executor-token"),
              HttpClientRequest.bodyText("escape"),
            ),
          );
          expect(bad.status).toBe(400);
          const unauthorized = yield* client.execute(
            HttpClientRequest.post(
              `http://127.0.0.1:${test.worker.port}/attachments/report.pdf`,
            ).pipe(HttpClientRequest.bodyText("private bytes")),
          );
          expect(unauthorized.status).toBe(401);
        }).pipe(Effect.provide(FetchHttpClient.layer));
      }),
  );
  it.effect(
    "uses the local content engine for regex escapes, Unicode and punctuation word edges",
    () =>
      Effect.gen(function* () {
        const test = yield* Effect.promise(fixture);
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(test.remote, "rules.txt"),
            "123 abc ١٢٣\na-foo-b -foo-\nSquare square\n[ invalid [\n😀 café CAFÉ caféine\n",
          ),
        );
        yield* Effect.gen(function* () {
          const index = yield* WorkspaceSearchIndex.WorkspaceSearchIndex;
          for (const options of [
            { query: "\\d+", useRegex: true, wholeWord: false, caseSensitive: true },
            { query: "-foo-", useRegex: false, wholeWord: true, caseSensitive: true },
            { query: "\\SQUARE", useRegex: true, wholeWord: false, caseSensitive: false },
            { query: "[", useRegex: true, wholeWord: false, caseSensitive: false },
            { query: "café", useRegex: false, wholeWord: true, caseSensitive: false },
          ]) {
            const input = { cwd: test.remote, limit: 50, ...options };
            const expected = yield* index.searchContents(input);
            const actual = yield* Effect.promise(() =>
              test.call<ProjectSearchContentsResult>("entries", "searchContents", [input]),
            );
            expect(actual.response.status).toBe(200);
            expect(actual.body!.value).toEqual(expected);
            if (options.query === "\\d+")
              expect(expected.matches[0]?.matchRanges).toEqual([{ start: 0, end: 3 }]);
            if (options.query === "-foo-") expect(expected.matches[0]?.matchRanges).toHaveLength(2);
            if (options.query === "[") expect(expected.matches[0]?.matchRanges).toHaveLength(2);
          }
        }).pipe(
          Effect.provide(
            WorkspaceSearchIndex.layer(
              WorkspaceSearchIndex.workspaceSearchIndexKey(test.remote, "content"),
            ).pipe(Layer.provide(VcsProcess.layer), Layer.provide(NodeServices.layer)),
          ),
        );
      }),
  );
  it("highlights repeated Unicode matches and reports invalid regex fallback", async () => {
    const test = await fixture();
    await NodeFSP.writeFile(
      NodePath.join(test.remote, "search:2:file.txt"),
      "😀 café café caféine\n[ invalid [\n",
    );
    const search = async (query: string, useRegex = false, wholeWord = false) => {
      const result = await test.call<ProjectSearchContentsResult>("entries", "searchContents", [
        {
          cwd: test.remote,
          query,
          useRegex,
          wholeWord,
          caseSensitive: false,
          limit: 10,
        },
      ]);
      expect(result.response.status).toBe(200);
      return result.body!.value;
    };
    const literal = await search("café");
    expect(literal.matches).toEqual([
      {
        path: "search:2:file.txt",
        lineNumber: 1,
        lineContent: "😀 café café caféine",
        matchRanges: [
          { start: 3, end: 7 },
          { start: 8, end: 12 },
          { start: 13, end: 17 },
        ],
      },
    ]);
    expect((await search("café", false, true)).matches[0]?.matchRanges).toEqual([
      { start: 3, end: 7 },
      { start: 8, end: 12 },
    ]);
    expect((await search("caf.", true)).matches[0]?.matchRanges).toEqual(
      literal.matches[0]?.matchRanges,
    );
    const invalid = await search("[", true);
    expect(invalid.regexFallbackError).toBeTruthy();
    expect(invalid.matches[0]).toMatchObject({
      lineNumber: 2,
      matchRanges: [
        { start: 0, end: 1 },
        { start: 10, end: 11 },
      ],
    });
    expect(await search("no-such-text")).toEqual({ matches: [], truncated: false });
  });
  it("rejects missing executor authorization, traversal and symlink escapes", async () => {
    const test = await fixture();
    expect(
      (
        await test.call(
          "files",
          "readFile",
          [{ cwd: test.remote, relativePath: "proof.txt" }],
          "wrong-token",
        )
      ).response.status,
    ).toBe(401);
    expect(
      (
        await test.call("files", "writeFile", [
          { cwd: test.remote, relativePath: "../local/proof.txt", contents: "wrong" },
        ])
      ).response.status,
    ).toBe(400);
    await NodeFSP.symlink(test.local, NodePath.join(test.remote, "escape"));
    expect(
      (
        await test.call("files", "writeFile", [
          { cwd: test.remote, relativePath: "escape/proof.txt", contents: "wrong" },
        ])
      ).response.status,
    ).toBe(400);
    expect(await NodeFSP.readFile(NodePath.join(test.local, "proof.txt"), "utf8")).toBe(
      "baseline\n",
    );
  });
});
