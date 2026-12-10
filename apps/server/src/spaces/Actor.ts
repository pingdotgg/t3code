import * as C from "@t2code/contracts/spaces";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";

const USER_ACTOR: C.SpaceActor = { kind: "user" };

/** Who the revision being saved is attributed to; null is unknown (background work, anonymous writes). */
export const CurrentSpaceActor = Context.Reference<C.SpaceActor | null>(
  "t2/spaces/CurrentSpaceActor",
  { defaultValue: () => USER_ACTOR },
);

const isControl = (char: string) => {
  const code = char.codePointAt(0) ?? 0;
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
};

const sanitizeLabel = (label: string) =>
  C.clipUtf16(
    Array.from(label)
      .filter((char) => !isControl(char))
      .join("")
      .trim(),
    C.SPACE_ACTOR_LABEL_MAX,
  ).trim();

export const agentActor = (scope: McpInvocationScope): C.SpaceActor => {
  if (scope.thread) return { kind: "agent", threadId: scope.thread.threadId };
  const label = scope.client ? sanitizeLabel(scope.client.label) : "";
  return label.length > 0 ? { kind: "agent", label } : { kind: "agent" };
};

export const withSpaceActor =
  (actor: C.SpaceActor | null) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.provideService(effect, CurrentSpaceActor, actor);

const decodeActor = Schema.decodeUnknownOption(Schema.fromJsonString(C.SpaceActor));

export const parseActor = (stored: string | null): C.SpaceActor | null => {
  if (stored === null) return null;
  const decoded = decodeActor(stored);
  return decoded._tag === "Some" ? decoded.value : null;
};
