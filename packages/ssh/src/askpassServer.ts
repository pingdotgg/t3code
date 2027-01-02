// @effect-diagnostics-next-line nodeBuiltinImport:off -- Loopback askpass broker uses randomBytes and timingSafeEqual for per-command auth.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Loopback askpass broker serves local ssh-askpass subprocesses over 127.0.0.1.
import * as NodeHttp from "node:http";
import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { SshPasswordPromptError } from "./errors.ts";

const MAX_ASKPASS_BODY_BYTES = 8 * 1024;
const MAX_PROMPTS_PER_KEY = 2;
const MAX_PROMPTS_PER_COMMAND = 6;

const HOST_KEY_PROMPT_PATTERN =
  /authenticity of host|continue connecting|please type ['"]?yes['"]?|host key (?:verification|fingerprint)/iu;
const PASSPHRASE_PROMPT_PATTERN = /passphrase/iu;
const ONE_TIME_CODE_PROMPT_PATTERN =
  /verification code|one-time|otp|authenticator|duo|passcode|token code|2fa|mfa|security code|\bpush\b/iu;

export interface SshPasswordRequest {
  readonly destination: string;
  readonly username: string | null;
  readonly prompt: string;
  readonly attempt: number;
}

export interface SshPasswordPromptShape {
  readonly isAvailable: boolean;
  readonly request: (
    request: SshPasswordRequest,
  ) => Effect.Effect<string | null, SshPasswordPromptError>;
}

export interface SshAskpassBrokerState {
  readonly promptError: SshPasswordPromptError | null;
  readonly promptedCount: number;
  readonly usedCachedKeys: ReadonlySet<string>;
}

export interface SshAskpassBrokerHandle {
  readonly url: string;
  readonly token: string;
  readonly attachStderrReader: (readStderr: () => string) => void;
  readonly isPrompting: () => boolean;
  readonly completedPromptCount: () => number;
  readonly waitWhilePrompting: Effect.Effect<void>;
  readonly commitSecrets: () => void;
  readonly getState: () => SshAskpassBrokerState;
}

export function isSshHostKeyPrompt(prompt: string): boolean {
  return HOST_KEY_PROMPT_PATTERN.test(prompt);
}

export function isSshPassphrasePrompt(prompt: string): boolean {
  return PASSPHRASE_PROMPT_PATTERN.test(prompt);
}

export function isSshOneTimeCodePrompt(prompt: string): boolean {
  return ONE_TIME_CODE_PROMPT_PATTERN.test(prompt);
}

function normalizePromptCacheKey(prompt: string): string {
  return prompt.trim().replace(/\s+/gu, " ");
}

export function raceWithPromptAwareTimeout<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  timeoutMs: number,
  askpass: SshAskpassBrokerHandle | undefined,
): Effect.Effect<Option.Option<A>, E, R> {
  if (askpass === undefined) {
    return effect.pipe(Effect.timeoutOption(Duration.millis(timeoutMs)));
  }
  const waitTimeout = Effect.gen(function* () {
    let seenPrompts = askpass.completedPromptCount();
    while (true) {
      yield* Effect.sleep(Duration.millis(timeoutMs));
      if (askpass.isPrompting()) {
        yield* askpass.waitWhilePrompting;
        seenPrompts = askpass.completedPromptCount();
        continue;
      }
      const currentPrompts = askpass.completedPromptCount();
      if (currentPrompts !== seenPrompts) {
        seenPrompts = currentPrompts;
        continue;
      }
      return Option.none<A>();
    }
  });
  return Effect.raceFirst(Effect.asSome(effect), waitTimeout);
}

export function isSshAgentSigningFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /sign_and_send_pubkey: signing failed(?: for [^\n]* from agent:|: (?:agent refused operation|communication with agent failed))/u.test(
    message,
  );
}

function bearerTokenMatches(header: string | undefined, expected: string): boolean {
  if (header === undefined || !header.startsWith("Bearer ")) {
    return false;
  }
  const supplied = Buffer.from(header.slice("Bearer ".length), "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (supplied.length !== expectedBuf.length) {
    return false;
  }
  return NodeCrypto.timingSafeEqual(supplied, expectedBuf);
}

function readRequestPrompt(req: NodeHttp.IncomingMessage): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Array<Buffer> = [];
    let totalBytes = 0;
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    req.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_ASKPASS_BODY_BYTES) {
        req.destroy();
        finish(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", () => finish(null));
    req.on("close", () => {
      if (!req.complete) {
        finish(null);
      }
    });
    req.on("end", () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          "prompt" in parsed &&
          typeof (parsed as { readonly prompt?: unknown }).prompt === "string"
        ) {
          finish((parsed as { readonly prompt: string }).prompt);
          return;
        }
      } catch {
        // Malformed JSON falls through to null.
      }
      finish(null);
    });
  });
}

function writeStatus(res: NodeHttp.ServerResponse, status: number, body = ""): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "content-length": Buffer.byteLength(body, "utf8"),
  });
  res.end(body);
}

export const startSshAskpassBroker = Effect.fn("ssh/askpass.startBroker")(function* (input: {
  readonly target: DesktopSshEnvironmentTarget;
  readonly cache: Map<string, string>;
  readonly promptService: SshPasswordPromptShape;
  readonly allowPrompt: boolean;
}): Effect.fn.Return<SshAskpassBrokerHandle, SshPasswordPromptError, Scope.Scope> {
  const token = NodeCrypto.randomBytes(32).toString("hex");
  const destination = input.target.alias.trim() || input.target.hostname.trim();
  const hostSpec = input.target.username ? `${input.target.username}@${destination}` : destination;
  const promptLock = Semaphore.makeUnsafe(1);
  const perPromptCount = new Map<string, number>();
  const usedCachedKeys = new Set<string>();
  const stagedSecrets = new Map<string, string>();
  let readStderr = () => "";
  let promptError: SshPasswordPromptError | null = null;
  let promptedCount = 0;
  let completedPrompts = 0;
  let activePrompt: Deferred.Deferred<void> | null = null;

  const resolvePrompt = Effect.fn("ssh/askpass.resolvePrompt")(function* (
    rawPrompt: string,
  ): Effect.fn.Return<{ readonly status: number; readonly secret?: string }> {
    const prompt = rawPrompt.trim();
    if (isSshHostKeyPrompt(prompt)) {
      return { status: 403 };
    }
    if (promptError !== null) {
      return { status: 409 };
    }
    if (!isSshPassphrasePrompt(prompt) && isSshAgentSigningFailure(readStderr())) {
      return { status: 403 };
    }

    const cacheKey = normalizePromptCacheKey(prompt);
    const cachedSecret = input.cache.get(cacheKey);
    if (cachedSecret !== undefined && !usedCachedKeys.has(cacheKey)) {
      usedCachedKeys.add(cacheKey);
      return { status: 200, secret: cachedSecret };
    }
    if (usedCachedKeys.has(cacheKey)) {
      input.cache.delete(cacheKey);
    }
    stagedSecrets.delete(cacheKey);

    if (!input.allowPrompt || !input.promptService.isAvailable) {
      return { status: 403 };
    }
    const previousAttempts = perPromptCount.get(cacheKey) ?? 0;
    if (previousAttempts >= MAX_PROMPTS_PER_KEY || promptedCount >= MAX_PROMPTS_PER_COMMAND) {
      return { status: 429 };
    }

    const attempt = previousAttempts + 1;
    perPromptCount.set(cacheKey, attempt);
    promptedCount += 1;

    const gate = Deferred.makeUnsafe<void>();
    activePrompt = gate;
    return yield* input.promptService
      .request({
        attempt,
        destination,
        username: input.target.username,
        prompt: prompt || `Enter the SSH password or verification code for ${hostSpec}.`,
      })
      .pipe(
        Effect.match({
          onFailure: (error) => {
            promptError = error;
            return { status: 409 };
          },
          onSuccess: (secret) => {
            if (secret === null) {
              promptError = new SshPasswordPromptError({
                message: `SSH authentication cancelled for ${hostSpec}.`,
              });
              return { status: 409 };
            }
            if (!isSshOneTimeCodePrompt(prompt)) {
              stagedSecrets.set(cacheKey, secret);
            }
            return { status: 200, secret };
          },
        }),
        Effect.ensuring(
          Effect.sync(() => {
            completedPrompts += 1;
            if (activePrompt === gate) {
              activePrompt = null;
            }
            Deferred.doneUnsafe(gate, Exit.void);
          }),
        ),
      );
  });

  const activeFibers = new Set<Fiber.Fiber<void, never>>();
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const server = yield* Effect.acquireRelease(
    Effect.callback<NodeHttp.Server, SshPasswordPromptError>((resume) => {
      const instance = NodeHttp.createServer((req, res) => {
        if (req.method !== "POST" || req.url !== "/askpass") {
          writeStatus(res, 404);
          return;
        }
        if (!bearerTokenMatches(req.headers.authorization, token)) {
          writeStatus(res, 401);
          return;
        }
        void readRequestPrompt(req).then((prompt) => {
          if (res.destroyed || res.writableEnded) {
            return;
          }
          if (prompt === null) {
            writeStatus(res, 400);
            return;
          }
          const fiber = runFork(
            promptLock.withPermit(resolvePrompt(prompt)).pipe(
              Effect.tap((result) =>
                Effect.sync(() => writeStatus(res, result.status, result.secret ?? "")),
              ),
              Effect.asVoid,
              Effect.catchCause(() => Effect.sync(() => writeStatus(res, 500))),
            ),
          );
          if (fiber.pollUnsafe() === undefined) {
            activeFibers.add(fiber);
            fiber.addObserver(() => {
              activeFibers.delete(fiber);
            });
            res.on("close", () => {
              if (!res.writableEnded) {
                runFork(Fiber.interrupt(fiber));
              }
            });
          }
        });
      });
      instance.once("error", (cause) =>
        resume(
          Effect.fail(
            new SshPasswordPromptError({
              message: "Failed to start SSH askpass callback server.",
              cause,
            }),
          ),
        ),
      );
      instance.listen(0, "127.0.0.1", () => resume(Effect.succeed(instance)));
    }),
    (instance) =>
      Effect.forEach([...activeFibers], (fiber) => Fiber.interrupt(fiber), {
        concurrency: "unbounded",
        discard: true,
      }).pipe(
        Effect.andThen(
          Effect.callback<void>((resume) => {
            instance.closeAllConnections?.();
            instance.close(() => resume(Effect.void));
          }),
        ),
      ),
  );

  const address = server.address();
  if (address === null || typeof address === "string") {
    return yield* new SshPasswordPromptError({
      message: "SSH askpass callback server did not bind a TCP port.",
    });
  }

  return {
    url: `http://127.0.0.1:${address.port}/askpass`,
    token,
    attachStderrReader: (reader) => {
      readStderr = reader;
    },
    isPrompting: () => activePrompt !== null,
    completedPromptCount: () => completedPrompts,
    waitWhilePrompting: Effect.suspend(() =>
      activePrompt === null ? Effect.void : Deferred.await(activePrompt),
    ),
    commitSecrets: () => {
      for (const [cacheKey, secret] of stagedSecrets) {
        input.cache.set(cacheKey, secret);
      }
      stagedSecrets.clear();
    },
    getState: () => ({
      promptError,
      promptedCount,
      usedCachedKeys: new Set(usedCachedKeys),
    }),
  };
});
