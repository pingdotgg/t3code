import { describe, expect, it } from "@effect/vitest";

import { sanitizeSharedText } from "./cabricodeSharedText.ts";

const pem = (kind: string) =>
  `-----BEGIN ${kind}-----\nMIIEvQIBADANBgkq\nhkiG9w0BAQEF\n-----END ${kind}-----`;

describe("sanitizeSharedText", () => {
  it.each([
    [
      "key prefixes",
      "use sk-ant-api03-abcdefghijkl or ghp_abcdefghijklmnop",
      "use [redacted] or [redacted]",
    ],
    ["JWTs", "got eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2ln back", "got [redacted] back"],
    ["CabriCode tokens", "cabshare_Zm9vYmFyYmF6 t3env_Zm9vYmFyYmF6", "[redacted] [redacted]"],
    [
      "admin secrets",
      "cabri_adm_0123456789abcdef cabri_scim_0123456789abcdef whsec_Zm9vYmFyYmF6 cops_Zm9vYmFyYmF6",
      "[redacted] [redacted] [redacted] [redacted]",
    ],
    [
      "bearer tokens",
      "-H 'Authorization: Bearer Zm9vYmFyYmF6cXV4'",
      "-H 'Authorization: Bearer [redacted]'",
    ],
    [
      "URLs with credentials",
      "clone https://user:hunter2@git.acme.dev/app.git now",
      "clone [redacted] now",
    ],
    [
      "PEM keys",
      `a\n${pem("PRIVATE KEY")}\nb\n${pem("RSA PRIVATE KEY")}`,
      "a\n[redacted]\nb\n[redacted]",
    ],
    [
      "OpenSSH and PGP keys",
      `${pem("OPENSSH PRIVATE KEY")} ${pem("PGP PRIVATE KEY BLOCK")}`,
      "[redacted] [redacted]",
    ],
    [
      "a key that was cut short",
      "a\n-----BEGIN PRIVATE KEY-----\nMIIEvQIBADAN\nhkiG9w0B",
      "a\n[redacted]",
    ],
    [
      "environment files",
      'STRIPE_KEY=abc\nAPP_SECRET=d=e&f\nexport CI_TOKEN=\'g h\'\nPASSWORD="i \\"j\\""\nSMTP_PASS=k\nPORT=80',
      "STRIPE_KEY=[redacted]\nAPP_SECRET=[redacted]\nexport CI_TOKEN=[redacted]\nPASSWORD=[redacted]\nSMTP_PASS=[redacted]\nPORT=80",
    ],
    [
      "a database URL without a password",
      "DATABASE_URL=postgres://db/app ok",
      "DATABASE_URL=[redacted] ok",
    ],
    [
      "flags and query strings",
      "--password=hunter2 ?access_token=abc",
      "--password=[redacted] ?access_token=[redacted]",
    ],
    [
      "quoted values in JSON and YAML",
      `{"apiKey": "abc", "n": 1}\nDB_PASSWORD: 'x y'`,
      `{"apiKey": [redacted], "n": 1}\nDB_PASSWORD: [redacted]`,
    ],
    [
      "assignments escaped in JSON",
      String.raw`"PASSWORD=\"hunter2\" run"`,
      `"PASSWORD=[redacted] run"`,
    ],
    ["an unclosed quote", `API_KEY="abc def\nnext`, "API_KEY=[redacted]\nnext"],
    [
      "home folders",
      "/home/jane/app /Users/jane.doe/app (/home/jane) file:///home/jane/a /mnt/c/Users/jane/b",
      "~/app ~/app (~) file://~/a ~/b",
    ],
    [
      "Windows home folders",
      String.raw`C:\Users\Jane Doe\app "C:\\Users\\jane\\x"`,
      String.raw`~\app "~\\x"`,
    ],
    ["NULs, before they can hide a token", "a\0b sk-ant\0-api03-abcdefghijkl", "ab [redacted]"],
    ["lone surrogates, not pairs", "a\uD83Db\uDE00 \u{1F600}", "a\uFFFDb\uFFFD \u{1F600}"],
  ])("cleans %s", (_, input, output) => {
    expect(sanitizeSharedText(input)).toBe(output);
    expect(sanitizeSharedText(output), "stays the same when cleaned again").toBe(output);
  });

  it.each(["a", "a.", "sk-", "eyJabcdefghij."])("does not stall on endless %j", (part) => {
    const endless = part.repeat(50_000 / part.length);
    // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- the bound is the feature: without the guard some of these take over half a second, with it under a millisecond.
    const start = performance.now();
    expect(sanitizeSharedText(`before ${endless} after`)).toBe("before [redacted] after");
    // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- see above.
    expect(performance.now() - start).toBeLessThan(100);
  });

  it("leaves ordinary code and prose alone", () => {
    const text = [
      'if (token === "abc" && password == null) return primary_key=True;',
      "const token = readToken(); const apiKey = process.env.API_KEY;",
      "<Field token={token} onSecret={(secret) => save(secret)} maxTokens=5 />",
      "type Props = { password: string; token?: string };",
      "The key is to keep it secret: rotate every token.",
      "See https://example.com/home/page?tab=1#users and ops@example.com.",
      "git@github.com:acme/app.git, apps/web/src/home/Home.tsx, ~/notes, /var/log/app.log",
      "-----BEGIN CERTIFICATE-----\nMIID\n-----END CERTIFICATE-----",
      "日本語 👩‍👩‍👧 é",
      "日本語".repeat(1_000),
    ].join("\n");
    expect(sanitizeSharedText(text)).toBe(text);
  });
});
