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

const RECORD_STEPS: Readonly<Record<string, string>> = {
  chat: "a chat",
  "?client": "a client",
  "?task": "a task",
  "?list": "a list",
  "?doc": "a doc",
  "?project": "a project",
};

export const placeWords = (steps: ReadonlyArray<string>) =>
  (steps[0] === "home" ? (steps.length === 1 ? ["chats"] : steps.slice(1)) : steps)
    .map((step) => {
      const label = /^(?:section|dialog|sheet|menu|button|card):(.+)$/.exec(step)?.[1];
      return (
        label ??
        RECORD_STEPS[step] ??
        step
          .replace(/^\?/, "")
          .replace(/[-/]/g, " ")
          .replace(/\b\w/g, (c) => c.toUpperCase())
      );
    })
    .join(" › ");

const STOP_WORDS = new Set(
  "a an am and are be can could do does for from how i in is it me my of on or our please should that the this to turn up was what when where which who will with would you your find".split(
    " ",
  ),
);
const SYNONYMS: Readonly<Record<string, string>> = {
  email: "mailbox",
  gmail: "mailbox",
  outlook: "mailbox",
  mail: "mailbox",
  person: "teammate",
  someone: "teammate",
  change: "set",
  make: "add",
  create: "add",
  new: "add",
  delete: "remove",
  off: "pause",
  stripe: "service",
};
const ACTIONS = new Set(["add", "connect", "invite", "pause", "remove", "rename", "set"]);
const NAME_ACTIONS = new Set(["add", "connect", "invite", "pause", "remove"]);
const tokens = (text: string) =>
  new Set(
    (
      text
        .toLowerCase()
        .replace(/\bget rid of\b/g, "remove")
        .replace(/\bcheck-ins?\b/g, "checkin")
        .match(/[\p{L}\p{N}]+/gu) ?? []
    )
      .filter((word) => !STOP_WORDS.has(word))
      .map((word) => word.replace(/(.{3}[^su])s$/, "$1"))
      .map((word) => (Object.hasOwn(SYNONYMS, word) ? SYNONYMS[word]! : word)),
  );

const Match = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  say: Schema.String,
  phone: Schema.optional(Schema.String),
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

const CANDIDATES_NOTE =
  "Candidates from Kin's map. Use one only when its name is what the person asked for; otherwise say you don't know where that is in Kin.";
const GENERIC_PATHS = new Set(["", "Chats", ...Object.values(RECORD_STEPS)]);

type Place = (typeof KIN_PLACES)[number];

function sayPlace(place: Place, query: ReadonlySet<string>) {
  const adding = query.has("add") || query.has("invite");
  const last = place.web.at(-1);
  const steps =
    place.form && !adding && last !== undefined && /^(?:dialog|sheet):/.test(last)
      ? place.web.slice(0, -1)
      : place.web;
  const path = placeWords(steps);
  if (place.id !== "check-ins" || adding) return path;
  if (query.has("pause")) return `${path}. Use the check-in's Turn off switch.`;
  if (query.has("set")) return `${path}. Open the check-in to edit it; its switch is Turn off.`;
  return path;
}

export function findPlaces(about: string, role: Role): typeof PlaceResult.Type {
  if (
    /\bdismiss(?:ed|ing)?\b/i.test(about) ||
    (/\b(?:cards?|buttons?)\b/i.test(about) &&
      /\b(?:cancel(?:l?ed|l?ing)?|confirm(?:ed|ing)?|approv(?:e|ed|ing))\b/i.test(about))
  )
    return NO_PLACE;
  const query = tokens(about);
  const words = [...query];
  const topics = words.filter((word) => !ACTIONS.has(word));
  const actions = words.filter((word) => NAME_ACTIONS.has(word));
  const candidates = KIN_PLACES.flatMap((place) => {
    if (place.id === "join" && !query.has("join")) return [];
    const ownerOnly = place.roles[role] === "none";
    const reach = ownerOnly ? place.roles.owner : place.roles[role];
    if (reach !== "both" && reach !== "web") return [];
    const say = sayPlace(place, query);
    if (GENERIC_PATHS.has(say)) return [];
    const name = tokens(place.name);
    if (!topics.some((word) => name.has(word)) || !actions.every((word) => name.has(word)))
      return [];
    if (query.has("remove")) {
      const nameWords = [...name];
      if (!topics.includes(nameWords[nameWords.indexOf("remove") + 1] ?? "")) return [];
    }
    const note = tokens(place.note);
    const overlap = words.filter((word) => name.has(word) || note.has(word)).length;
    if (overlap * 2 < words.length) return [];
    const inName = words.filter((word) => name.has(word)).length;
    return [{ place, ownerOnly, say, score: overlap + inName }];
  }).sort((a, b) => b.score - a.score);
  const matches = candidates
    .filter(({ score }) => score === candidates[0]?.score)
    .slice(0, 3)
    .map(({ place, ownerOnly, say }) => ({
      id: place.id,
      name: place.name,
      say,
      ...(place.web[0] === "settings"
        ? { phone: "On the phone, Settings is the gear on Chats." }
        : {}),
      reach: ownerOnly ? ("owner" as const) : ("yes" as const),
      ...(ownerOnly
        ? {
            note:
              place.roles.co_owner === "none"
                ? "The owner does this."
                : "The owner or a co-owner does this.",
          }
        : {}),
    }));
  return matches.length > 0 ? { matches, note: CANDIDATES_NOTE } : NO_PLACE;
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
