import { KinChatError } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import { McpInvocationContext } from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { KinIdentity } from "../chat/KinIdentity.ts";
import { peopleBehind } from "../lead/Audience.ts";
import { resolveLead } from "../lead/LeadMemory.ts";
import { accessOf } from "../people/KinAccess.ts";
import { ledProjects } from "../work/teamView.ts";
import { KIN_PLACES } from "./places.ts";

type Role = keyof (typeof KIN_PLACES)[number]["roles"];

export const placeWords = (steps: ReadonlyArray<string>) =>
  (steps[0] === "home" && steps[1] === "menu:New" ? steps.slice(1) : steps)
    .map((step) => {
      const label = /^(?:section|dialog|sheet|menu|button|card):(.+)$/.exec(step)?.[1];
      return (
        label ??
        step
          .replace(/^\?/, "")
          .replace(/[-/]/g, " ")
          .replace(/\b\w/g, (c) => c.toUpperCase())
      );
    })
    .join(" › ");

const STOP_WORDS = new Set(
  "a an am and are be can could do does for from how i in is it me my of on or please should that the this to up was what when where which who will with would you your find set".split(
    " ",
  ),
);
const tokens = (text: string) =>
  new Set(
    (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
      .filter((word) => !STOP_WORDS.has(word))
      .map((word) => word.replace(/(.{3}[^su])s$/, "$1"))
      .map((word) => (word === "create" ? "add" : word === "connection" ? "connect" : word)),
  );

const Match = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  say: Schema.String,
  reach: Schema.Literals(["yes", "owner"]),
  note: Schema.optional(Schema.String),
});
const PlaceResult = Schema.Struct({
  matches: Schema.Array(Match).check(Schema.isMaxLength(3)),
  note: Schema.optional(Schema.String),
});

const NO_PLACE = {
  matches: [],
  note: "Kin's map has no place for that. If it is a button on a card, that card's own buttons do it. Don't guess a path.",
} as const;

export function findPlaces(about: string, role: Role): typeof PlaceResult.Type {
  if (
    /\b(?:cards?|buttons?)\b/i.test(about) &&
    /\b(?:dismiss(?:ed|ing)?|cancel(?:l?ed|l?ing)?|confirm(?:ed|ing)?|approv(?:e|ed|ing))\b/i.test(
      about,
    )
  )
    return NO_PLACE;
  const query = [...tokens(about)];
  const matches = KIN_PLACES.flatMap((place) => {
    const ownerOnly = place.roles[role] === "none";
    const reach = ownerOnly ? place.roles.owner : place.roles[role];
    if (reach !== "both" && reach !== "web") return [];
    const name = tokens(place.name);
    const note = tokens(place.note);
    const overlap = query.filter((word) => name.has(word) || note.has(word)).length;
    const inName = query.filter((word) => name.has(word)).length;
    return overlap === 0 ? [] : [{ place, overlap, inName, ownerOnly }];
  })
    .sort((a, b) => b.overlap + b.inName - (a.overlap + a.inName) || b.inName - a.inName)
    .slice(0, 3)
    .map(({ place, ownerOnly }) => ({
      id: place.id,
      name: place.name,
      say: placeWords(place.web),
      reach: ownerOnly ? ("owner" as const) : ("yes" as const),
      ...(ownerOnly ? { note: "The owner does this." } : {}),
    }));
  return matches.length > 0 ? { matches } : NO_PLACE;
}

const enabled = McpToolAccess.threadBoundGate(() => {
  const fiber = Fiber.getCurrent();
  if (!fiber) return false;
  const { thread } = Context.getOrUndefined(fiber.context, McpInvocationContext) ?? {};
  return (
    thread !== undefined &&
    thread.subagent !== true &&
    Context.getOrUndefined(fiber.context, KinIdentity)?.isLeadThread(thread.threadId) === true
  );
});

export const KinPlaceToolkit = Toolkit.make(
  Tool.make("kin_place", {
    description:
      "Where something lives in Kin, for a person to do it themselves: the place on web and phone for what they asked, as Kin's own map gives it. Only for what no tool of yours does. about: their words.",
    parameters: Schema.Struct({ about: Schema.String.check(Schema.isMaxLength(80)) }),
    success: PlaceResult,
    failure: KinChatError,
    failureMode: "return",
    dependencies: [McpInvocationContext, KinIdentity, SqlClient.SqlClient],
  }).annotate(McpSchema.EnabledWhen, enabled),
);

const isKinChatError = Schema.is(KinChatError);

export const handlers = McpToolAccess.toLayer(KinPlaceToolkit, {
  kin_place: McpToolAccess.reads(
    Effect.fn("KinPlace.find")(
      function* ({ about }) {
        const lead = yield* resolveLead(yield* McpInvocationContext);
        const people = yield* peopleBehind(lead);
        const audience = people && (people.askers.size > 0 ? people.askers : people.readers);
        const [person] = audience?.size === 1 ? audience : [];
        if (person === undefined) return findPlaces(about, "member");
        const access = yield* accessOf(lead.orgId, person);
        const role =
          access === "member" && (yield* ledProjects(lead.orgId, person)).length > 0
            ? "lead"
            : (access ?? "member");
        return findPlaces(about, role);
      },
      Effect.mapError((error) =>
        isKinChatError(error)
          ? error
          : new KinChatError({
              reason: "unavailable",
              message: "Kin's map is unavailable right now.",
            }),
      ),
    ),
  ),
});
