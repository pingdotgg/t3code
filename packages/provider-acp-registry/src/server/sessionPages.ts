import { AcpRegistryOperationError, type AcpRegistryListSessionsResult } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

const MAX_LISTED_SESSIONS = 256;
const MAX_CONTINUATIONS = 16;
const CONTINUATION_TTL_MS = 10 * 60_000;
const CONTINUATION_PREFIX = "t3-sessions-";
// A token's shape outlives the page store, so a page dropped by eviction, expiry or a
// driver rebuild is still recognized as ours instead of reaching the agent.
const CONTINUATION_TOKEN =
  /^t3-sessions-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface Continuation {
  readonly cwd: string;
  readonly listed: AcpRegistryListSessionsResult;
  readonly expiresAt: number;
}

/**
 * Agents may return more sessions in one page than the list result carries. The rest is
 * kept from that same response behind a short-lived cursor, so a list that changes between
 * pages can neither repeat nor hide a session. Agent cursors pass through untouched.
 */
export const makeAcpRegistrySessionPages = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const continuations = yield* Ref.make<ReadonlyMap<string, Continuation>>(new Map());

  const list = Effect.fn("AcpRegistrySessionPages.list")(function* <E, R>(
    input: { readonly cwd: string; readonly cursor?: string },
    fetch: (cursor: string | undefined) => Effect.Effect<AcpRegistryListSessionsResult, E, R>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const ours = input.cursor !== undefined && CONTINUATION_TOKEN.test(input.cursor);
    const stored = ours ? (yield* Ref.get(continuations)).get(input.cursor ?? "") : undefined;
    if (ours && (stored === undefined || stored.cwd !== input.cwd || stored.expiresAt <= now)) {
      return yield* new AcpRegistryOperationError({
        reason: "probe_failed",
        message: "The ACP session list expired. List sessions again.",
      });
    }
    const listed = stored?.listed ?? (yield* fetch(input.cursor));
    if (listed.sessions.length <= MAX_LISTED_SESSIONS) return listed;

    const token = `${CONTINUATION_PREFIX}${yield* random.uuidV4()}`;
    const continuation: Continuation = {
      cwd: input.cwd,
      listed: { ...listed, sessions: listed.sessions.slice(MAX_LISTED_SESSIONS) },
      expiresAt: now + CONTINUATION_TTL_MS,
    };
    yield* Ref.update(continuations, (current) => {
      const live = [...current].filter(([, entry]) => entry.expiresAt > now);
      return new Map([...live.slice(-(MAX_CONTINUATIONS - 1)), [token, continuation]]);
    });
    const { longNextCursor: _agentCursor, ...head } = listed;
    return { ...head, sessions: listed.sessions.slice(0, MAX_LISTED_SESSIONS), nextCursor: token };
  });

  const forgetSession = (sessionId: string) =>
    Ref.update(
      continuations,
      (current) =>
        new Map(
          [...current].map(([token, entry]) => [
            token,
            {
              ...entry,
              listed: {
                ...entry.listed,
                sessions: entry.listed.sessions.filter(
                  (session) => session.sessionId !== sessionId,
                ),
              },
            },
          ]),
        ),
    );

  return { list, forgetSession };
});
