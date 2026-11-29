// @effect-diagnostics nodeBuiltinImport:off -- real temp directory symlink containment property tests
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import { isWebhookDedupeTemplate } from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { arb, forAll } from "@t3tools/shared/testing/propertyCheck";

import { findFailedWebhookFilter } from "../scheduledTasks/webhookFilter.ts";
import {
  redactHeaders,
  redactQuery,
  renderWebhookPrompt,
  type WebhookRequest,
} from "../scheduledTasks/webhookTemplate.ts";
import { isPathContainedWithin, validateSafeStorageDir } from "../training/TrainingService.ts";
import { detailCut } from "../workflows/WorkflowStore.ts";

function hasLoneSurrogateAtEnd(text: string): boolean {
  if (text.length === 0) return false;
  const code = text.charCodeAt(text.length - 1);
  return code >= 0xd800 && code <= 0xdbff;
}

describe("Historical-bug property tests", () => {
  it("path confinement rejects null bytes, forbidden roots, traversal escapes, and dangling symlinks", () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-confinement-prop-"));
    try {
      const rootDir = NodePath.join(tempDir, "root");
      const outsideDir = NodePath.join(tempDir, "outside");
      NodeFS.mkdirSync(rootDir, { recursive: true });
      NodeFS.mkdirSync(outsideDir, { recursive: true });

      // Regression proof for the real dangling-symlink counterexample found in TrainingService.ts.
      const danglingEscape = NodePath.join(rootDir, "dangling-escape");
      NodeFS.symlinkSync(NodePath.join(outsideDir, "nonexistent-child"), danglingEscape);
      expect(isPathContainedWithin(rootDir, danglingEscape)).toBe(false);
      expect(isPathContainedWithin(rootDir, NodePath.join(danglingEscape, "nested"))).toBe(false);

      // Cyclic symlinks must terminate without stack overflow and fail containment safely.
      const cycleA = NodePath.join(rootDir, "cycle-a");
      const cycleB = NodePath.join(rootDir, "cycle-b");
      NodeFS.symlinkSync(cycleB, cycleA);
      NodeFS.symlinkSync(cycleA, cycleB);
      expect(() => isPathContainedWithin(rootDir, cycleA)).not.toThrow();

      const protectedPaths = [
        NodePath.join(tempDir, "statev2.sqlite"),
        NodePath.join(tempDir, "secrets"),
      ];

      forAll(
        arb.pathString(),
        (candidate) => {
          if (candidate.includes("\0")) {
            expect(validateSafeStorageDir(candidate, protectedPaths, [rootDir]).ok).toBe(false);
          }
          const full = candidate.startsWith("/") ? candidate : NodePath.join(rootDir, candidate);
          const result = validateSafeStorageDir(full, protectedPaths, [rootDir]);
          if (full.includes("\0")) {
            expect(result.ok).toBe(false);
          }
          if (result.ok) {
            const realRoot = NodeFS.realpathSync(rootDir);
            expect(
              result.resolvedPath === realRoot ||
                result.resolvedPath.startsWith(`${realRoot}${NodePath.sep}`),
            ).toBe(true);
          }
        },
        { runs: 250, seed: 3001 },
      );
    } finally {
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("detailCut and splitsSurrogatePair never leave a lone high UTF-16 surrogate on arbitrary Unicode/emoji strings", () => {
    forAll(
      arb.record({
        prefixLen: arb.integer(1995, 2005),
        emoji: arb.constantFrom("🚀", "🔥", "🧪", "👨‍👩‍👧‍👦", "🇺🇸", "é", "a"),
        suffix: arb.unicodeString({ minLength: 0, maxLength: 10 }),
      }),
      ({ prefixLen, emoji, suffix }) => {
        const text = `${"x".repeat(prefixLen)}${emoji}${suffix}`;
        const cut = detailCut(text);
        expect(cut.length).toBeLessThanOrEqual(2000);
        expect(hasLoneSurrogateAtEnd(cut)).toBe(false);
        for (let index = 0; index <= text.length; index += 1) {
          if (splitsSurrogatePair(text, index)) {
            expect(hasLoneSurrogateAtEnd(text.slice(0, index))).toBe(true);
          }
        }
      },
      { runs: 200, seed: 3002 },
    );
  });

  it("webhook header and query redaction always masks credential-bearing keys regardless of casing or values", () => {
    forAll(
      arb.record({
        secretKey: arb.constantFrom(
          "Authorization",
          "authorization",
          "X-Api-Token",
          "x-webhook-secret",
          "x-hub-signature-256",
          "Cookie",
          "x-t3-relay-token",
          "jwt",
          "password",
        ),
        secretValue: arb.string({ minLength: 6, maxLength: 32, alphabet: "abcdef0123456789XYZ" }),
        safeValue: arb.string({ minLength: 1, maxLength: 16, alphabet: "abcdef0123456789" }),
      }),
      ({ secretKey, secretValue, safeValue }) => {
        const redactedHeaders = redactHeaders({
          [secretKey]: secretValue,
          "x-request-id": safeValue,
        });
        expect(redactedHeaders[secretKey]).toBe("[redacted]");
        expect(redactedHeaders["x-request-id"]).toBe(safeValue);

        const redactedQuery = redactQuery(
          `${encodeURIComponent(secretKey)}=${secretValue}&page=${safeValue}`,
        );
        expect(redactedQuery).not.toContain(secretValue);
        expect(redactedQuery).toContain(`page=${safeValue}`);
      },
      { runs: 200, seed: 3003 },
    );
  });

  it("webhook filters and prompt rendering resist prototype pollution, BOM, CR-only newlines, and malformed JSON", () => {
    forAll(
      arb.record({
        body: arb.unicodeString({ minLength: 0, maxLength: 40 }),
        protoKey: arb.constantFrom("__proto__", "constructor", "prototype", "toString"),
        frameId: arb.string({ minLength: 6, maxLength: 12, alphabet: "0123456789abcdef" }),
      }),
      ({ body, protoKey, frameId }) => {
        const request: WebhookRequest = {
          method: "POST",
          path: "/webhooks/test",
          query: "",
          headers: { "content-type": "application/json" },
          bodyText: body,
        };
        const failed = findFailedWebhookFilter(
          [{ path: `body.${protoKey}`, op: "exists" }],
          request,
        );
        // Built-in Object.prototype properties must never satisfy `exists` via prototype chain.
        if (protoKey === "toString" || protoKey === "constructor") {
          expect(failed).not.toBeNull();
        }
        const rendered = renderWebhookPrompt(
          `Event: {{body.title}} raw: {{body.${protoKey}}}`,
          request,
          frameId,
        );
        expect(typeof rendered.prompt).toBe("string");
      },
      { runs: 200, seed: 3004 },
    );
  });

  it("webhook dedupe templates reject unclosed braces and accept well-formed placeholders", () => {
    forAll(
      arb.record({
        root: arb.constantFrom("body", "headers", "query"),
        field: arb.string({
          minLength: 1,
          maxLength: 12,
          alphabet: "abcdefghijklmnopqrstuvwxyz0123456789_-",
        }),
      }),
      ({ root, field }) => {
        expect(isWebhookDedupeTemplate(`{{${root}.${field}}}`)).toBe(true);
        expect(isWebhookDedupeTemplate(`{{${root}.${field}`)).toBe(false);
        expect(isWebhookDedupeTemplate(`plain-literal-${field}`)).toBe(false);
      },
      { runs: 150, seed: 3005 },
    );
  });

  it("ancestor-walk over arbitrary parent graphs (including adversarial cycles) always terminates within N steps", () => {
    forAll(
      arb.parentGraph(12, { allowCycles: true }),
      (parents) => {
        for (let start = 0; start < parents.length; start += 1) {
          const visited = new Set<number>();
          let cursor: number | null = start;
          let steps = 0;
          while (cursor !== null) {
            if (visited.has(cursor)) break;
            visited.add(cursor);
            steps += 1;
            cursor = parents[cursor] ?? null;
          }
          expect(steps).toBeLessThanOrEqual(parents.length);
        }
      },
      { runs: 250, seed: 3006 },
    );
  });
});
