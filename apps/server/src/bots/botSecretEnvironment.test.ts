// oxlint-disable effecttsgo/node-builtin-import -- Runs the real git credential helper against a throwaway global config.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, assert, describe, it } from "@effect/vitest";

import {
  botSecretEnvironment,
  botSecretInstructions,
  botSecretNameRefusal,
  makeBotSecretRedactor,
  type BotSecretValue,
} from "./botSecretEnvironment.ts";

const TOKEN = "ghp_sync_token_value_that_must_never_leak_0123";
const SECRET: BotSecretValue = {
  keyName: "GITHUB_SYNC_TOKEN",
  approvedHost: "github.com",
  value: TOKEN,
  savedAt: "2026-12-15T00:00:00.000Z",
};

describe("botSecretNameRefusal", () => {
  it("allows a name of the bot's own and refuses ones that steer the shell, git or the CLI", () => {
    assert.isUndefined(botSecretNameRefusal("GITHUB_SYNC_TOKEN"));
    for (const name of ["PATH", "HOME", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "NODE_OPTIONS"]) {
      assert.isDefined(botSecretNameRefusal(name), name);
    }
    for (const name of ["GIT_ASKPASS", "GIT_CONFIG_COUNT", "ANTHROPIC_API_KEY", "BASH_ENV"]) {
      assert.isDefined(botSecretNameRefusal(name), name);
    }
    assert.isDefined(botSecretNameRefusal("lower_case"));
    assert.isDefined(botSecretNameRefusal("A-B"));
  });
});

describe("botSecretEnvironment", () => {
  it("adds the secret under its name and appends its helper after existing git config", () => {
    const environment = botSecretEnvironment(
      { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.editor", GIT_CONFIG_VALUE_0: "vi" },
      [SECRET],
    );
    assert.strictEqual(environment.GITHUB_SYNC_TOKEN, TOKEN);
    assert.strictEqual(environment.GIT_CONFIG_COUNT, "3");
    assert.strictEqual(environment.GIT_CONFIG_KEY_1, "credential.https://github.com.helper");
    assert.strictEqual(environment.GIT_CONFIG_VALUE_1, "");
    assert.notInclude(environment.GIT_CONFIG_VALUE_2!, TOKEN);
    assert.isUndefined(environment.GIT_CONFIG_KEY_0);
  });

  it("delivers nothing under a reserved name", () => {
    assert.deepStrictEqual(botSecretEnvironment({}, [{ ...SECRET, keyName: "PATH" }]), {});
  });

  describe("git credential helper", () => {
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-bot-secret-git-"));
    // The owner's own helper, which must never answer for the bot's host.
    const globalConfig = NodePath.join(home, "gitconfig");
    NodeFS.writeFileSync(
      globalConfig,
      '[credential]\n\thelper = "!f() { echo username=owner; echo password=owner-password; }; f"\n',
    );
    afterAll(() => NodeFS.rmSync(home, { recursive: true, force: true }));

    const fill = (host: string) => {
      try {
        return NodeChildProcess.execFileSync("git", ["credential", "fill"], {
          input: `protocol=https\nhost=${host}\n\n`,
          env: {
            PATH: process.env.PATH ?? "",
            HOME: home,
            GIT_CONFIG_GLOBAL: globalConfig,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_TERMINAL_PROMPT: "0",
            GIT_ASKPASS: "",
            SSH_ASKPASS: "",
            ...botSecretEnvironment({}, [SECRET]),
          },
          encoding: "utf8",
          stdio: ["pipe", "pipe", "pipe"],
        });
      } catch (error) {
        return `failed: ${String((error as { stdout?: string }).stdout ?? "")}`;
      }
    };

    it("answers with the bot's token for the approved host only", () => {
      const approved = fill("github.com");
      assert.include(approved, `password=${TOKEN}`);
      assert.include(approved, "username=x-access-token");
      assert.notInclude(approved, "owner-password");

      const other = fill("gitlab.com");
      assert.notInclude(other, TOKEN);
      assert.include(other, "owner-password");
    });
  });
});

describe("makeBotSecretRedactor", () => {
  const redactor = makeBotSecretRedactor([SECRET]);

  it("replaces the value and its base64 forms with the secret's name", () => {
    const basic = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
    const text = `token ${TOKEN} b64 ${Buffer.from(TOKEN).toString("base64")} auth ${basic}`;
    const redacted = redactor.redactText(text);
    assert.notInclude(redacted, TOKEN);
    assert.notInclude(redacted, Buffer.from(TOKEN).toString("base64"));
    assert.notInclude(redacted, basic);
    assert.include(redacted, "[secret:GITHUB_SYNC_TOKEN]");
  });

  it("walks JSON-like values and keeps untouched ones by reference", () => {
    const untouched = { output: "nothing here", items: ["a"] };
    assert.strictEqual(redactor.redact(untouched), untouched);
    const event = { turnItem: { output: `ok ${TOKEN}`, list: [TOKEN, 1] }, kept: untouched };
    const redacted = redactor.redact(event);
    assert.notInclude(JSON.stringify(redacted), TOKEN);
    assert.strictEqual(redacted.kept, untouched);
    assert.include(JSON.stringify(event), TOKEN);
  });

  it("holds back a tail that could start a value split across stream chunks", () => {
    assert.strictEqual(redactor.partialTail(`output ${TOKEN.slice(0, 10)}`), 10);
    assert.strictEqual(redactor.partialTail("output done\n"), 0);
  });
});

describe("botSecretInstructions", () => {
  it("names the secrets and their hosts, never their values", () => {
    const text = botSecretInstructions([SECRET]);
    assert.include(text, "`GITHUB_SYNC_TOKEN` (for github.com)");
    assert.include(text, "GH_TOKEN=$NAME");
    assert.notInclude(text, TOKEN);
  });
});
