// oxlint-disable effecttsgo/any-unknown-in-error-context -- ScratchStack.deploy is typed with `any` in its error channel by Alchemy.
import { inMemoryState } from "alchemy/State";
import * as Test from "@alchemy.run/test/Vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { describe, expect, it } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeUtil from "node:util";

import { PublishClientConfig, reconcileEnvFile } from "./clientConfig.ts";

describe("reconcileEnvFile", () => {
  it("replaces stale values and keeps unrelated lines", () => {
    const existing = "KEEP=yes\nA=old\n# comment\n";
    expect(reconcileEnvFile(existing, { A: "new", B: "2" })).toBe(
      "KEEP=yes\nA=new\n# comment\nB=2\n",
    );
  });

  it("appends a newline before adding to a file without one", () => {
    expect(reconcileEnvFile("A=1", { B: "2" })).toBe("A=1\nB=2\n");
  });

  it("collapses duplicate assignments to one, since parseEnv lets the last win", () => {
    expect(reconcileEnvFile("A=old\nKEEP=1\nA=older\n", { A: "new" })).toBe("A=new\nKEEP=1\n");
  });

  it("recognises every assignment form parseEnv accepts", () => {
    expect(reconcileEnvFile("A=old\n  export A = stale\nexport  A=older\n", { A: "new" })).toBe(
      "A=new\n",
    );
  });

  it("replaces a quoted multi-line value whole", () => {
    expect(reconcileEnvFile('A="one\ntwo"\nKEEP=1\n', { A: "new" })).toBe("A=new\nKEEP=1\n");
    expect(reconcileEnvFile("A='x'\nKEEP=1\n", { A: "new" })).toBe("A=new\nKEEP=1\n");
    expect(reconcileEnvFile('KEEP="one\nA=example\ntwo"\n', { A: "new" })).toBe(
      'KEEP="one\nA=example\ntwo"\nA=new\n',
    );
    for (const name of ["KEEP.DOT", "KEEP-DASH", "1KEEP", "KEEP KEY"]) {
      const existing = `${name}="one\nA=example\ntwo"\nA=old\n`;
      const updated = reconcileEnvFile(existing, { A: "new" });
      expect(updated).toBe(`${name}="one\nA=example\ntwo"\nA=new\n`);
      expect(NodeUtil.parseEnv(updated)).toEqual({ ...NodeUtil.parseEnv(existing), A: "new" });
    }
    expect(
      reconcileEnvFile(
        '# earlier "quote"\nA="first\nvalue"\nKEEP=1\nA=\'second\nvalue\'\nB=`third\nvalue`',
        { A: "new", B: "updated" },
      ),
    ).toBe('# earlier "quote"\nA=new\nKEEP=1\nB=updated\n');
  });

  it("keeps later lines when a quoted value never closes", () => {
    expect(reconcileEnvFile('A="one\nKEEP=1\n', { A: "new" })).toBe("A=new\nKEEP=1\n");
    expect(
      reconcileEnvFile("A=\"one\nKEEP='two'\nB=`three\nKEEP=2", { A: "new", B: "updated" }),
    ).toBe("A=new\nKEEP='two'\nB=updated\nKEEP=2\n");
  });

  it("leaves a commented-out assignment alone", () => {
    expect(reconcileEnvFile("#A=old\n", { A: "new" })).toBe("#A=old\nA=new\n");
  });
});

const { test } = Test.make({
  providers: Layer.empty,
  state: inMemoryState(),
});

describe("PublishClientConfig", () => {
  test.provider("writes the env file on deploy and skips an unchanged redeploy", (stack) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-client-config-" });
      const target = path.join(dir, "client.env");
      yield* fs.writeFileString(target, "KEEP=yes\n");
      const configured = Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({ T3CODE_RELAY_CLIENT_CONFIG_ENV: target }),
        ),
      );

      yield* stack
        .deploy(PublishClientConfig({ url: "https://relay.example.com" }))
        .pipe(configured);
      const first = yield* fs.readFileString(target);
      expect(first).toBe("KEEP=yes\nT3CODE_RELAY_URL=https://relay.example.com\n");

      yield* fs.writeFileString(target, `${first}MANUAL=1\n`);
      yield* stack
        .deploy(PublishClientConfig({ url: "https://relay.example.com" }))
        .pipe(configured);
      expect(yield* fs.readFileString(target)).toContain("MANUAL=1\n");

      yield* stack.deploy(PublishClientConfig({ url: "https://new.example.com" })).pipe(configured);
      const third = yield* fs.readFileString(target);
      expect(third).toContain("T3CODE_RELAY_URL=https://new.example.com\n");
      expect(third).not.toContain("https://relay.example.com");
      expect(third).toContain("KEEP=yes\n");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  test.provider("fails when the worker has no url rather than publishing an empty relay", (stack) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-client-config-" });
      const target = path.join(dir, "client.env");
      const exit = yield* stack
        .deploy(PublishClientConfig({ url: undefined }))
        .pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({ T3CODE_RELAY_CLIENT_CONFIG_ENV: target }),
            ),
          ),
          Effect.exit,
        );
      expect(exit._tag).toBe("Failure");
      expect(String(exit)).toContain("RelayUrlUnavailableError");
      expect(yield* fs.exists(target)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  test.provider("refuses a value with a line break rather than corrupting the file", (stack) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-client-config-" });
      const target = path.join(dir, "client.env");
      const exit = yield* stack
        .deploy(
          PublishClientConfig({
            url: "https://relay.example.com\nINJECTED=1",
          }),
        )
        .pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({ T3CODE_RELAY_CLIENT_CONFIG_ENV: target }),
            ),
          ),
          Effect.exit,
        );
      expect(exit._tag).toBe("Failure");
      expect(yield* fs.exists(target)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
