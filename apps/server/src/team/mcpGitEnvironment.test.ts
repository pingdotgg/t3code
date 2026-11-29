// @effect-diagnostics nodeBuiltinImport:off -- Real Git HTTP fixture verifies the push authentication boundary.
import * as NodeHttp from "node:http";
import * as NodeFS from "node:fs";
import * as NodeChildProcess from "node:child_process";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { McpGitEnvironment } from "./mcpGitEnvironment.ts";

const layer = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-push-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.live(
  "team push refuses embedded host credentials and overrides path-specific repository authentication",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const platform = yield* HostProcess.Platform;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-push-repo-" });
      const git = (...args: string[]) =>
        NodeChildProcess.execFileSync("git", args, { cwd, stdio: "pipe" }).toString();
      git("init", "-q");
      git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.test",
        "commit",
        "--allow-empty",
        "-qm",
        "init",
      );
      const authorizations: Array<string | undefined> = [];
      const server = yield* Effect.acquireRelease(
        Effect.callback<NodeHttp.Server>((resume) => {
          const value = NodeHttp.createServer((request, response) => {
            authorizations.push(request.headers.authorization);
            if (request.headers.authorization === undefined) {
              response.writeHead(401, { "www-authenticate": 'Basic realm="fixture"' });
            } else response.writeHead(404);
            response.end();
          });
          value.listen(0, "127.0.0.1", () => resume(Effect.succeed(value)));
          value.once("error", (error) => resume(Effect.die(error)));
        }),
        (value) =>
          Effect.promise(() => new Promise<void>((resolve) => value.close(() => resolve()))),
      );
      const address = server.address();
      if (address === null || typeof address === "string")
        return yield* Effect.die("No fixture port");
      const origin = `http://127.0.0.1:${address.port}`;
      const remote = `${origin}/org/repo.git`;
      const askpass = `${cwd}/askpass${platform === "win32" ? ".cmd" : ""}`;
      const script = `${cwd}/askpass.cjs`;
      NodeFS.writeFileSync(
        script,
        'process.stdout.write(/username/i.test(process.argv[2] || "") ? "x-access-token\\n" : "MEMBER_TOKEN\\n");',
      );
      NodeFS.writeFileSync(
        askpass,
        platform === "win32"
          ? `@echo off\r\n"${process.execPath}" "${script}" "%~1"\r\n`
          : `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`,
        { mode: 0o700 },
      );
      const env = {
        ...(yield* HostProcess.Environment),
        HOME: cwd,
        USERPROFILE: cwd,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: `${cwd}/emptyconfig`,
        GIT_ASKPASS: askpass,
        GIT_TERMINAL_PROMPT: "0",
      };
      NodeFS.writeFileSync(env.GIT_CONFIG_GLOBAL, "");
      git("remote", "add", "origin", remote.replace("http://", "http://hostuser:HOST_TOKEN@"));
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const push = driver.execute({
        cwd,
        operation: "test.teamMcpPush",
        args: ["push", "origin", "HEAD"],
        pushes: true,
      });
      for (const unsafe of [
        remote.replace("http://", "http://hostuser:HOST_TOKEN@"),
        `https::${remote}`,
        `ext::echo ignored`,
        remote.replace("http://", "ftps://hostuser:HOST_TOKEN@"),
      ]) {
        git("remote", "set-url", "origin", unsafe);
        const refused = yield* push.pipe(
          Effect.provideService(McpGitEnvironment, env),
          Effect.result,
        );
        expect(refused._tag).toBe("Failure");
        expect(authorizations).toEqual([]);
      }
      git("remote", "set-url", "origin", remote);
      const rewrite = `url.https::${origin}/.pushInsteadOf`;
      git("config", rewrite, `${origin}/`);
      const refusedRewrite = yield* push.pipe(
        Effect.provideService(McpGitEnvironment, env),
        Effect.result,
      );
      expect(refusedRewrite._tag).toBe("Failure");
      expect(authorizations).toEqual([]);
      git("config", "--unset-all", rewrite);
      git("remote", "set-url", "origin", remote);
      git("config", `http.${remote}.extraHeader`, "Authorization: Bearer HOST_TOKEN");
      git(
        "config",
        `credential.${origin}.helper`,
        "!printf 'username=hostuser\\npassword=HOST_TOKEN\\n'",
      );
      yield* push.pipe(Effect.provideService(McpGitEnvironment, env), Effect.result);
      expect(authorizations.filter((value) => value !== undefined)).toEqual([
        `Basic ${Buffer.from("x-access-token:MEMBER_TOKEN").toString("base64")}`,
      ]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);
