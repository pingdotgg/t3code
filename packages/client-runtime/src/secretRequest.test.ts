import { ProjectId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { SecretRequestError } from "@t3tools/contracts/secretRequest";
import { SecretProviderKind } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import {
  compatibleSavedSecrets,
  detectPastedSecret,
  detectPastedSecrets,
  isSecretRequestCachedUnavailable,
  pastedSecretsInEdit,
  secretForUrl,
  secretForUrlOrSaved,
  secretRequestAnswerInput,
  secretRequestCachedNotice,
  secretRequestDisplay,
  secretRequestFailureMessage,
  secretRequestLink,
  secretRequestPrivacyLabel,
  secretRequestPrivacyNote,
  secretRequestReasonLinks,
  secretRequestReasonParts,
  configuredSecretSources,
} from "./secretRequest.ts";

describe("secretRequestDisplay", () => {
  it("never offers the form for a request inherited from another thread", () => {
    expect(secretRequestDisplay({ secretStatus: "pending" }, "inherited")).toEqual({
      kind: "pending-elsewhere",
      label: "Waiting for an answer in the original thread",
    });
    expect(secretRequestDisplay({ secretStatus: "saved" }, "inherited")).toMatchObject({
      outcome: "saved",
    });
  });

  it("distinguishes reused saved secrets from newly entered ones", () => {
    expect(
      secretRequestDisplay({ secretStatus: "saved", usedCachedSecret: true }, "local"),
    ).toEqual({
      kind: "answered",
      outcome: "saved",
      label: "Reused saved secret",
    });
    expect(
      secretRequestDisplay({ secretStatus: "saved", usedCachedSecret: false }, "local"),
    ).toEqual({
      kind: "answered",
      outcome: "saved",
      label: "Saved securely and kept private",
    });
  });
});

describe("secret request persistence helpers", () => {
  it("builds use_cached answer inputs and detects cached_unavailable errors", () => {
    const item = {
      id: TurnItemId.make("item-1"),
      threadId: ThreadId.make("thread-1"),
      label: "OPENAI_API_KEY",
    };
    expect(
      secretRequestAnswerInput(item, { type: "use_cached", savedSecretId: "a".repeat(32) }),
    ).toEqual({
      threadId: item.threadId,
      turnItemId: item.id,
      answer: { type: "use_cached", savedSecretId: "a".repeat(32) },
    });
    expect(
      isSecretRequestCachedUnavailable(new SecretRequestError({ reason: "cached_unavailable" })),
    ).toBe(true);
    expect(
      isSecretRequestCachedUnavailable(new SecretRequestError({ reason: "ref_unavailable" })),
    ).toBe(false);
  });

  it("adjusts privacy copy and notices for persist and reuse modes", () => {
    expect(secretRequestPrivacyLabel({ delivery: "file" }, undefined, "ephemeral")).toBe(
      "Agent access for 24h",
    );
    expect(secretRequestPrivacyLabel({ delivery: "file" }, undefined, "persist")).toBe(
      "Agent access · kept",
    );
    expect(secretRequestPrivacyLabel({ delivery: "file" }, undefined, "reuse")).toBe(
      "Agent access · saved",
    );
    expect(secretRequestPrivacyNote({ delivery: "file" }, undefined, "persist")).toContain(
      "across restarts",
    );
    expect(secretRequestPrivacyNote({ delivery: "file" }, undefined, "reuse")).toContain(
      "future requests in this project",
    );
    expect(
      secretRequestCachedNotice({
        id: "a".repeat(32),
        label: "OPENAI_API_KEY",
        scope: "thread",
        savedAt: 1,
      }),
    ).toBe('Saved "OPENAI_API_KEY" from earlier in this thread is available.');
    expect(
      secretRequestCachedNotice({
        id: "a".repeat(32),
        label: "OPENAI_API_KEY",
        scope: "project",
        savedAt: 1,
      }),
    ).toBe('Saved "OPENAI_API_KEY" from this project is available.');
  });

  it("filters compatible saved secrets by single-value vs required fields", () => {
    const projectId = ProjectId.make("project-1");
    const threadId = ThreadId.make("thread-1");
    const saved = [
      { id: "1", projectId, threadId, label: "OPENAI_API_KEY", savedAt: 1 },
      {
        id: "2",
        projectId,
        threadId,
        label: "Staging login",
        fieldNames: ["email", "password"],
        savedAt: 2,
      },
    ];
    expect(compatibleSavedSecrets({}, saved).map((entry) => entry.id)).toEqual(["1"]);
    expect(
      compatibleSavedSecrets(
        {
          fields: [
            { name: "email", label: "Email" },
            { name: "password", label: "Password" },
          ],
        },
        saved,
      ).map((entry) => entry.id),
    ).toEqual(["2"]);
    expect(compatibleSavedSecrets({ fields: [{ name: "token", label: "Token" }] }, saved)).toEqual(
      [],
    );
  });
});

describe("secretRequestAnswerInput", () => {
  const single = { id: "item", threadId: "thread", label: "Token" } as const;
  const login = {
    ...single,
    delivery: "file",
    fields: [
      { name: "email", label: "Email", secret: false },
      { name: "password", label: "Password" },
      { name: "host", label: "Host", optional: true },
    ],
  } as const;
  const ids = { threadId: "thread", turnItemId: "item" };

  it("answers a single request with its trimmed secret", () => {
    expect(
      secretRequestAnswerInput(single as never, { type: "save", values: { "": " t " } }),
    ).toEqual({ ...ids, answer: { type: "save", secret: "t" } });
    expect(secretRequestAnswerInput(single as never, { type: "save", values: { "": " " } })).toBe(
      null,
    );
  });

  it("answers a fields request once every required field has a value, keyed by name", () => {
    expect(
      secretRequestAnswerInput(login as never, {
        type: "save",
        values: { email: "a@acme.dev ", password: "pw" },
      }),
    ).toEqual({
      ...ids,
      answer: { type: "save", values: { email: "a@acme.dev", password: "pw" } },
    });
    expect(
      secretRequestAnswerInput(login as never, { type: "save", values: { email: "a@acme.dev" } }),
    ).toBe(null);
    expect(
      secretRequestAnswerInput(login as never, {
        type: "save",
        values: { email: "a", password: "pw", host: "h:1" },
      })?.answer,
    ).toEqual({ type: "save", values: { email: "a", password: "pw", host: "h:1" } });
    // An unset field named like an Object.prototype member is empty, not that member.
    const named = { ...single, fields: [{ name: "constructor", label: "Key" }] } as const;
    expect(secretRequestAnswerInput(named as never, { type: "save", values: {} })).toBe(null);
  });
});

describe("secretRequestPrivacyNote", () => {
  it("does not promise to hide a value that the agent's commands can read", () => {
    expect(secretRequestPrivacyNote({})).toBe("Stored securely, never shown to the agent");
    expect(secretRequestPrivacyNote({ delivery: "file" })).not.toContain("never shown");
  });
});

describe("secretRequestLink", () => {
  it.each([
    [
      "Open this link and sign in: https://a.dev/x?s=1. Then paste the code.",
      "https://a.dev/x?s=1",
    ],
    ["Open [https://a.dev/x?s=1](https://a.dev/x?s=1) and sign in.", "https://a.dev/x?s=1"],
    ["Open **https://a.dev/x?s=1** and sign in.", "https://a.dev/x?s=1"],
    ["Open https://a.dev or https://b.dev.", undefined],
    ["Open [https://a.dev](https://b.dev).", undefined],
    ["Paste the code the CLI printed.", undefined],
  ])("finds the one link in a reason: %s", (reason, href) => {
    expect(secretRequestLink({ reason })?.href).toBe(href);
  });
});

describe("secretRequestReasonLinks", () => {
  it("lists each distinct link once, without the sentence around it", () => {
    expect(
      secretRequestReasonLinks(
        "Open https://a.dev/x?s=1, or [help](https://b.dev/y). Then reload https://a.dev/x?s=1.",
      ),
    ).toEqual(["https://a.dev/x?s=1", "https://b.dev/y"]);
    expect(secretRequestReasonLinks("Paste the code.")).toEqual([]);
  });
});

describe("secretRequestReasonParts", () => {
  it("keeps balanced parentheses in the link and the trailing punctuation in the reason", () => {
    const url = "https://a.dev/page_(keys)";
    const after = ")".repeat(32_000) + ".";
    expect(secretRequestReasonParts({ url, reason: "Open " + url + after })).toEqual({
      before: "Open ",
      link: { href: url, host: "a.dev" },
      after,
    });
  });

  it("uses the original span when the host or root path normalizes", () => {
    expect(secretRequestReasonParts({ reason: "Go to https://A.dev?state=abc." })).toEqual({
      before: "Go to ",
      link: { href: "https://a.dev/?state=abc", host: "a.dev" },
      after: ".",
    });
    expect(
      secretRequestReasonParts({
        url: "https://a.dev/keys",
        reason:
          "Skip https://a.dev/keys_ and https://a.dev/keys/ for [https://a.dev/keys](https://a.dev/keys).",
      }),
    ).toMatchObject({
      before: "Skip https://a.dev/keys_ and https://a.dev/keys/ for ",
      after: ".",
    });
  });

  it("shows a link once: in place when the reason has it, else after the reason", () => {
    expect(
      secretRequestReasonParts({ reason: "Sign in at https://a.dev/login. Then paste it." }),
    ).toEqual({
      before: "Sign in at ",
      link: { href: "https://a.dev/login", host: "a.dev" },
      after: ". Then paste it.",
    });
    expect(
      secretRequestReasonParts({ url: "https://a.dev", reason: "Open https://a.dev to sign in" }),
    ).toMatchObject({ before: "Open ", after: " to sign in" });
    expect(
      secretRequestReasonParts({ url: "https://a.dev/keys", reason: "to create checkouts " }),
    ).toMatchObject({
      before: "to create checkouts ",
      link: { href: "https://a.dev/keys" },
      after: "",
    });
    expect(
      secretRequestReasonParts({
        url: "https://a.dev",
        reason: "Not https://a.dev-old or https://a.dev.io: open https://a.dev, then paste.",
      }),
    ).toMatchObject({
      before: "Not https://a.dev-old or https://a.dev.io: open ",
      after: ", then paste.",
    });
    expect(
      secretRequestReasonParts({ reason: "Did you open https://a.dev? Paste it." }),
    ).toMatchObject({ before: "Did you open ", after: "? Paste it." });
    expect(
      secretRequestReasonParts({ reason: "Open [keys](https://a.dev/keys) and copy one." }),
    ).toMatchObject({ before: "Open keys (", after: ") and copy one." });
    expect(
      secretRequestReasonParts({
        url: "https://a.dev",
        reason: "Use https://b.dev/?next=https://a.dev",
      }),
    ).toMatchObject({ before: "Use https://b.dev/?next=https://a.dev ", after: "" });
    expect(secretRequestReasonParts({ reason: "Paste the code." })).toEqual({
      before: "Paste the code.",
      link: null,
      after: "",
    });
  });
});

describe("secretRequestFailureMessage", () => {
  it("passes through server errors but hides anything that could echo the payload", () => {
    expect(
      secretRequestFailureMessage(new SecretRequestError({ reason: "already_answered" })),
    ).toBe("This secret request was already answered.");
    expect(secretRequestFailureMessage(new Error('Expected string, got "whsec_1"'))).toBe(
      "Could not answer the request. Try again.",
    );
    expect(secretRequestFailureMessage(undefined)).toBe("Could not answer the request. Try again.");
  });
});

describe("configuredSecretSources", () => {
  const onePassword = SecretProviderId.make("1password");
  const providers = {
    [onePassword]: {
      kind: SecretProviderKind.make("one_password"),
      label: "1Password",
      config: { account: "my" },
    },
    [SecretProviderId.make("later")]: {
      kind: SecretProviderKind.make("from_a_newer_build"),
      label: "Later",
      config: {},
    },
  };

  it("answers with a reference only in the provider's syntax", () => {
    const [source] = configuredSecretSources(providers);
    if (source === undefined) throw new Error("expected a source");
    const item = {
      id: TurnItemId.make("item-1"),
      threadId: ThreadId.make("thread-1"),
      label: "Deploy token",
    };
    expect(
      secretRequestAnswerInput(item, {
        type: "reference",
        source,
        reference: " op://vault/item/field ",
      })?.answer,
    ).toEqual({
      type: "reference",
      reference: { provider: onePassword, reference: "op://vault/item/field" },
    });
    expect(
      secretRequestAnswerInput(item, { type: "reference", source, reference: "vault/item" }),
    ).toBeNull();
    // A reference answers one value, never a card with fields.
    const fields = [{ name: "password", label: "Password" }];
    expect(
      secretRequestAnswerInput(
        { ...item, fields },
        { type: "reference", source, reference: "op://vault/item/field" },
      ),
    ).toBeNull();
  });
});

describe("detectPastedSecret", () => {
  const hex = (length: number) => "0123456789abcdef".repeat(8).slice(0, length);
  const base62 = (length: number) => "aB3dEF5gH7jK9mN1pQ2rS4tU6vW8xY0zA".repeat(8).slice(0, length);
  const aiza = `AIza${base62(35)}`;

  it("names a known key shape", () => {
    const key = `sk-or-v1-${hex(64)}`;
    expect(detectPastedSecret(`${key}\n`)).toEqual({
      value: key,
      name: "OPENROUTER_API_KEY",
    });
    expect(detectPastedSecret(`ghp_${base62(36)}`)?.name).toBe("GITHUB_TOKEN");
    expect(detectPastedSecret(`sk-ant-api03-${base62(93)}AA`)?.name).toBe("ANTHROPIC_API_KEY");
    expect(detectPastedSecret(`sk-proj-${base62(74)}T3BlbkFJ${base62(74)}`)?.name).toBe(
      "OPENAI_API_KEY",
    );
    expect(detectPastedSecret(`hf_${"aBCdefGH".repeat(5).slice(0, 34)}`)?.name).toBe("HF_TOKEN");
    expect(detectPastedSecret(aiza)?.name).toBe("GOOGLE_API_KEY");
  });

  it("keeps the name of a single NAME=value line", () => {
    const key = `gsk_${base62(52)}`;
    expect(detectPastedSecret(`MY_GROQ="${key}"`)).toMatchObject({ value: key, name: "MY_GROQ" });
    expect(detectPastedSecret(`GOOGLE_API_KEY=${aiza}`)?.name).toBe("GOOGLE_API_KEY");
  });

  it("keeps duplicate keys in order and removes only detected lines from a mixed paste", () => {
    const key = `ghp_${base62(36)}`;
    const assignment = `export GITHUB_TOKEN = "${key}" # primary`;
    const second = `ghp_9${base62(35)}`;
    const publicLine = `VITE_KEY=${aiza}`;
    expect(
      detectPastedSecrets(`# config\r\n${assignment}\r\n${publicLine}\r\n${second}\r\nPORT=3000`),
    ).toEqual({
      secrets: [
        { name: "GITHUB_TOKEN", value: key, text: assignment },
        { name: "GITHUB_TOKEN", value: second, text: second },
      ],
      text: `# config\r\n${publicLine}\r\nPORT=3000`,
    });
  });

  it("leaves a NAME=value line alone when a build tool publishes that name", () => {
    for (const name of [
      "NEXT_PUBLIC_FIREBASE_API_KEY",
      "VITE_GOOGLE_MAPS_KEY",
      "EXPO_PUBLIC_KEY",
    ]) {
      expect(detectPastedSecret(`${name}=${aiza}`), name).toBeNull();
    }
  });

  it("leaves prose, hashes, ids, links, code and unknown shapes alone", () => {
    for (const text of [
      "a7f3c9e1b2d4f6a8c0e2b4d6f8a0c2e4b6d8f0a2",
      "3f2b8c1e-9d4a-4b7e-8f6c-2a1d0e9b7c5f",
      "https://openrouter.ai/keys",
      "Here is my key: sk-or-v1-" + hex(64),
      `sk-or-v1-${hex(64)} sk-or-v1-${hex(64)}`,
      "const key = process.env.OPENROUTER_API_KEY;",
      "sk-proj-this-is-the-name-of-a-very-long-project-slug",
      "sk-proj-My-Project-2024-backend-service-deployment-config",
      `sk-ant-api03-${"My-Readable-Project-Name-2024-".repeat(4).slice(0, 93)}AA`,
      "sk_test_RunIntegrationSuiteV2Final",
      "hf_DownloadPretrainedWeightsV2Local12",
      `ghp_${"a".repeat(36)}`,
      `API_KEY=${hex(40)}`,
      base62(48),
    ]) {
      expect(detectPastedSecret(text), text).toBeNull();
    }
  });
});

describe("pastedSecretsInEdit", () => {
  const key = `ghp_${"aB3dEF5gH7jK9mN1pQ2rS4tU6vW8xY0zA".repeat(2).slice(0, 36)}`;

  it("finds a key one edit inserted mid-message, with its range in the new text", () => {
    const next = `Use ${key} now`;
    expect(pastedSecretsInEdit("Use  now", next)).toMatchObject({
      start: 4,
      end: 4 + key.length,
      text: "",
      secrets: [{ name: "GITHUB_TOKEN", value: key }],
    });
  });

  it("finds a key pasted over a selection or next to a word sharing its first letter", () => {
    expect(pastedSecretsInEdit(`x ${"s".repeat(32)} y`, `x ${key} y`)?.start).toBe(2);
    // The shared "g" makes the insert ambiguous; the whole key is still found and "git" kept.
    expect(pastedSecretsInEdit("Use git", `Use ${key}\ngit`)).toMatchObject({
      start: 4,
      text: "git",
      secrets: [{ value: key }],
    });
  });

  it("ignores typing, deletions and pastes without a recognized key", () => {
    expect(pastedSecretsInEdit(key.slice(0, -1), key)).toBeNull();
    expect(pastedSecretsInEdit(`${key} more`, key)).toBeNull();
    expect(pastedSecretsInEdit("", "a pasted sentence that is long but plain")).toBeNull();
  });
});

describe("saving an entry with a secret", () => {
  const url = "https://hub.test";
  const moved = "https://other.test";
  const reference = { provider: SecretProviderId.make("work"), reference: "op://Work/Hub/key" };
  const typed = "typed-fixture";
  const marker = "marker-fixture";
  it.each([
    {
      secret: marker,
      to: url,
      entered: "",
      value: marker,
      stored: true,
      leftBehind: false,
      refused: false,
    },
    {
      secret: marker,
      to: moved,
      entered: "",
      value: "",
      stored: false,
      leftBehind: true,
      refused: false,
    },
    {
      secret: marker,
      to: moved,
      entered: typed,
      value: typed,
      stored: false,
      leftBehind: true,
      refused: false,
    },
    {
      secret: reference,
      to: url,
      entered: reference,
      value: reference,
      stored: false,
      leftBehind: false,
      refused: false,
    },
    {
      secret: reference,
      to: moved,
      entered: reference,
      value: reference,
      stored: false,
      leftBehind: true,
      refused: true,
    },
  ])(
    "keeps a saved secret only for its own address: %#",
    ({ secret, to, entered, ...expected }) => {
      expect(secretForUrl({ url, secret }, to, entered)).toEqual(expected);
    },
  );

  it("keeps a reference that a form for several environments can't show", () => {
    const saved = { url, secret: reference };
    expect(secretForUrlOrSaved(saved, url, "").value).toEqual(reference);
    expect(secretForUrlOrSaved(saved, moved, "")).toMatchObject({ value: "", leftBehind: true });
  });
});
