import { VcsProcessExitError } from "@t3tools/contracts";
import type { ProviderRepositoryRef } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as Channel from "effect/Channel";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as GitLabCli from "../GitLabCli.ts";
import { makeGitLabStreamDecoder, type GitLabStreamFrame } from "./gitLabStreamFrames.ts";

const DEFAULT_BASE_MS = 3000;
const MAX_BACKOFF_MS = 120_000;
const SILENCE_LIMIT = Duration.seconds(60);
const NO_REDIRECT: RequestInit = { redirect: "manual" };
const decodeProject = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ id: Schema.Int })),
);
const isProcessExit = Schema.is(VcsProcessExitError);

type Target = ProviderRepositoryRef & { readonly number: number };
type Ending = { readonly kind: "end" | "reconnect" | "failure"; readonly reason: string };
type Session = { cursor: string | undefined; base: number; failures: number };

const ending = (kind: Ending["kind"], reason: string): Ending => ({ kind, reason });

function applyFrame(frame: GitLabStreamFrame, session: Session): Stream.Stream<"change", Ending> {
  if (frame._tag !== "Retry") session.failures = 0;
  switch (frame._tag) {
    case "Change":
      return Stream.succeed("change");
    case "Snapshot":
      return Stream.empty;
    case "Id":
      session.cursor = frame.id === "" ? undefined : frame.id;
      return Stream.empty;
    case "Retry":
      session.base = Math.max(DEFAULT_BASE_MS, frame.millis);
      return Stream.empty;
    case "Close":
      return Stream.fail(
        frame.reason === "terminal" || frame.reason === "snapshot_terminal"
          ? ending("end", frame.reason)
          : ending("reconnect", "stream closed"),
      );
  }
}

export const make = Effect.gen(function* () {
  const gitlab = yield* GitLabCli.GitLabCli;
  const { settings } = yield* SourceControlHost.SourceControlHost;
  const client = HttpClient.withScope(yield* HttpClient.HttpClient);
  const projects = new Map<string, number | Deferred.Deferred<number, Ending>>();

  const readProject = Effect.fn("GitLabStreamEvents.readProject")(function* (input: Target) {
    const path = yield* Effect.try({
      try: () => encodeURIComponent(input.repository),
      catch: () => ending("end", "invalid GitLab repository path"),
    });
    const result = yield* gitlab
      .execute({
        cwd: input.cwd,
        host: input.host,
        args: ["api", `projects/${path}`],
      })
      .pipe(
        Effect.mapError((error) =>
          error._tag === "GitLabCliCommandError" &&
          isProcessExit(error.cause) &&
          error.cause.failureKind === "not-found"
            ? ending("end", "GitLab project not found")
            : ending("failure", "GitLab project lookup failed"),
        ),
      );
    const project = decodeProject(result.stdout);
    if (result.stdoutTruncated || result.stdoutInvalidUtf8 || Option.isNone(project)) {
      return yield* Effect.fail(ending("end", "invalid GitLab project response"));
    }
    return project.value.id;
  });

  const projectId = Effect.fn("GitLabStreamEvents.projectId")(function* (input: Target) {
    const host = input.host.toLowerCase();
    const key = `${host.length}:${host}${input.repository}`;
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.suspend(() => {
        const cached = projects.get(key);
        if (typeof cached === "number") return Effect.succeed(cached);
        if (cached !== undefined) return restore(Deferred.await(cached));

        const pending = Deferred.makeUnsafe<number, Ending>();
        projects.set(key, pending);
        return restore(readProject(input)).pipe(
          Effect.onExit((result) =>
            Effect.sync(() => {
              if (Exit.isSuccess(result)) projects.set(key, result.value);
              else projects.delete(key);
              Deferred.doneUnsafe(
                pending,
                Exit.hasInterrupts(result)
                  ? Exit.fail(ending("failure", "GitLab project lookup cancelled"))
                  : result,
              );
            }),
          ),
        );
      }),
    );
  });

  const tokenUnavailable = ending("end", "GitLab token unavailable");
  const readToken = Effect.fn("GitLabStreamEvents.readToken")(function* (input: Target) {
    const result = yield* gitlab
      .execute({
        cwd: input.cwd,
        host: input.host,
        args: ["config", "get", "token", "--host", input.host],
      })
      .pipe(Effect.mapError(() => tokenUnavailable));
    const token = result.stdout.trim();
    if (token === "" || result.stdoutTruncated || result.stdoutInvalidUtf8) {
      return yield* Effect.fail(tokenUnavailable);
    }
    return Redacted.make(token);
  });

  const connect = Effect.fn("GitLabStreamEvents.connect")(function* (
    input: Target,
    session: Session,
  ) {
    if (input.host === undefined) return yield* Effect.fail(ending("end", "missing GitLab host"));
    const current = yield* settings.get.pipe(
      Effect.mapError(() => ending("failure", "unable to read stream settings")),
    );
    const configured = current.gitlabStreamHosts[input.host.toLowerCase()];
    const origin = typeof configured === "string" ? URL.parse(configured) : null;
    if (
      origin === null ||
      origin.protocol !== "https:" ||
      origin.username !== "" ||
      origin.password !== "" ||
      origin.href.includes("?") ||
      origin.href.includes("#")
    ) {
      return yield* Effect.fail(ending("end", "no valid stream origin configured"));
    }

    const id = yield* projectId(input);
    const token = yield* readToken(input);
    const request = HttpClientRequest.get(
      new URL(`/subscribe/mr/${id}/${input.number}`, origin),
    ).pipe(
      HttpClientRequest.bearerToken(token),
      HttpClientRequest.accept("text/event-stream"),
      HttpClientRequest.setHeaders(
        session.cursor === undefined ? {} : { "last-event-id": session.cursor },
      ),
    );
    const response = yield* client.execute(request).pipe(
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.provideService(FetchHttpClient.RequestInit, NO_REDIRECT),
      Effect.mapError(() => ending("failure", "stream request failed")),
      Effect.timeoutOrElse({
        duration: SILENCE_LIMIT,
        orElse: () => Effect.fail(ending("failure", "no stream response for 60 seconds")),
      }),
    );
    const status = response.status;
    if (status !== 200) {
      const retryable = status === 408 || status === 429 || (status >= 500 && status <= 599);
      return yield* Effect.fail(ending(retryable ? "failure" : "end", `HTTP ${status}`));
    }

    const decoder = makeGitLabStreamDecoder();
    return response.stream.pipe(
      Stream.catch((error) =>
        error.reason._tag === "EmptyBodyError"
          ? Stream.empty
          : Stream.fail(ending("failure", "stream body failed")),
      ),
      Stream.filter((chunk) => chunk.byteLength > 0),
      Stream.timeoutOrElse({
        duration: SILENCE_LIMIT,
        orElse: () => Stream.fail(ending("failure", "stream silent for 60 seconds")),
      }),
      Stream.pipeThroughChannel(Channel.decodeText("utf-8", { ignoreBOM: true })),
      Stream.mapEffect((chunk) =>
        Effect.fromResult(decoder.feed(chunk)).pipe(
          Effect.mapError(() => ending("failure", "invalid stream frame")),
        ),
      ),
      Stream.flattenIterable,
      Stream.flatMap((frame) => applyFrame(frame, session)),
      Stream.prepend(["change" as const]),
      Stream.concat(Stream.fail(ending("reconnect", "stream ended"))),
    );
  });

  const afterConnection = Effect.fn("GitLabStreamEvents.afterConnection")(function* (
    input: Target,
    session: Session,
    outcome: Ending,
  ) {
    const details = {
      host: input.host,
      repository: input.repository,
      number: input.number,
      reason: outcome.reason,
    };
    if (outcome.kind === "end") {
      yield* Effect.logDebug("GitLab event feed ended", details);
      return "stop" as const;
    }
    yield* Effect.logDebug("GitLab event feed reconnecting", details);

    let delay = session.base;
    if (outcome.kind === "failure") {
      session.failures++;
      const capped = Math.min(session.base * 2 ** session.failures, MAX_BACKOFF_MS);
      const jitter = yield* Random.next;
      delay = capped * (0.5 + jitter / 2);
    }
    yield* Effect.sleep(Duration.millis(delay));
    return "continue" as const;
  });

  return (input: Target): Stream.Stream<void> =>
    Stream.suspend(() => {
      const session: Session = { cursor: undefined, base: DEFAULT_BASE_MS, failures: 0 };
      return Stream.unwrap(connect(input, session)).pipe(
        Stream.scoped,
        Stream.catch((outcome) => Stream.fromEffect(afterConnection(input, session, outcome))),
        Stream.repeat(Schedule.forever),
        Stream.takeWhile((signal) => signal !== "stop"),
        Stream.filter((signal) => signal === "change"),
        Stream.as(undefined),
      );
    });
});
