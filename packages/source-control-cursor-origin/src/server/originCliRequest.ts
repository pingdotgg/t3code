/**
 * One request sent by `origin api`, which signs it with a key only the CLI can use. `--verbose` is
 * what makes the status, the headers and an early rate limit visible.
 */
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import type {
  SourceControlProcessInput,
  SourceControlProcessOutput,
} from "@t3tools/source-control-core/server/SourceControlHost";

export interface OriginResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: string;
}

export const isSuccessStatus = (status: number) => status >= 200 && status < 300;

type OriginCliAnswer =
  | { readonly kind: "response"; readonly response: OriginResponse }
  /** The connection failed after the CLI began the request, so Origin may have acted on it. */
  | { readonly kind: "lost"; readonly answered: boolean; readonly cause: string }
  /** The CLI gave up before it sent anything. */
  | { readonly kind: "unsent"; readonly output: SourceControlProcessOutput };

const encodeBody = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** A request `--verbose` reports: `> ` lines closed by a bare `>`. */
const SENT_REQUEST = /^> .* HTTP\/\S+\n(?:> .*\n)*>\n/mu;
/** A response's head: `< ` lines closed by a bare `<`. */
const RESPONSE_HEAD = /^< HTTP\/\S+ (\d{3}).*\n((?:< .*\n)*)<\n/mu;

/**
 * What stderr reports after the last request, or null when none was sent. The CLI signs and sends
 * a request again when a 401 shows that this machine's clock is off, so an earlier answer is void.
 */
function parseTrace(stderr: string) {
  const answer = stderr.split(SENT_REQUEST).slice(1).at(-1);
  if (answer === undefined) return null;
  const block = RESPONSE_HEAD.exec(answer);
  if (block === null) return { head: null, rest: answer };
  const headers: Record<string, string> = {};
  for (const [, name = "", value = ""] of (block[2] ?? "").matchAll(/^< ([^:\n]+):(.*)$/gmu))
    headers[name.toLowerCase()] = value.trim();
  return {
    head: { status: Number(block[1]), headers },
    rest: answer.slice(block.index + block[0].length),
  };
}

function readAnswer(output: SourceControlProcessOutput): OriginCliAnswer {
  const trace = parseTrace(output.stderr);
  if (trace === null) return { kind: "unsent", output };
  const { head, rest } = trace;
  if (head === null) return { kind: "lost", answered: false, cause: rest.trim() };
  // A refused request's body is on stderr, ahead of the CLI's own summary.
  if (!isSuccessStatus(head.status))
    return {
      kind: "response",
      response: { ...head, body: rest.replace(/^Error: origin api:.*$/mu, "") },
    };
  // The head prints before the body is read, so a connection lost in between still shows a
  // success. Its missing body must not pass for an empty answer.
  return output.exitCode === 0
    ? { kind: "response", response: { ...head, body: output.stdout } }
    : { kind: "lost", answered: true, cause: rest.trim() };
}

export const requestThroughCli = Effect.fnUntraced(function* <E>(
  run: (
    input: Pick<SourceControlProcessInput, "args" | "stdin" | "onStderrChunk">,
  ) => Effect.Effect<SourceControlProcessOutput, E>,
  request: { readonly method: string; readonly path: string; readonly body?: unknown },
) {
  // The CLI waits out a rate limit itself, for up to a minute, and says so only on stderr. Every
  // caller needs to know at once, so the CLI is stopped when the refusal arrives.
  const rateLimited = yield* Deferred.make<OriginCliAnswer>();
  const decoder = new TextDecoder();
  let received: string | null = "";
  const hasBody = request.body !== undefined;
  const exchange = run({
    args: [
      "api",
      "--verbose",
      "-X",
      request.method,
      ...(hasBody ? ["--input", "-"] : []),
      request.path,
    ],
    ...(hasBody ? { stdin: encodeBody(request.body) } : {}),
    onStderrChunk: (chunk) => {
      if (received === null) return;
      received += decoder.decode(chunk, { stream: true });
      const head = parseTrace(received)?.head;
      // Only a 401 can be followed by another answer.
      if (!head || head.status === 401) return;
      received = null;
      if (head.status !== 429) return;
      const response = { ...head, body: "" };
      Deferred.doneUnsafe(rateLimited, Exit.succeed({ kind: "response", response }));
    },
  }).pipe(Effect.map(readAnswer));
  return yield* Effect.raceFirst(exchange, Deferred.await(rateLimited));
});
