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
  pair: "link",
  stripe: "service",
};
const ARTICLES = new Set(["a", "an", "the", "my", "our", "your"]);
const intentOf = (text: string) => {
  const words = (
    text
      .trim()
      .toLowerCase()
      .replace(/^(?:please\s+|(?:how|where)(?: (?:do|can|should) i| to)?\s+)+/, "")
      .replace(/\bget rid of\b/g, "remove")
      .replace(/\b(?:switch|turn) off\b/g, "pause")
      .replace(/^turn (.+) off[?!.]*$/, "pause $1")
      .replace(/\bcheck-ins?\b/g, "checkin")
      .replace(/['’]s\b/g, "")
      .match(/[\p{L}\p{N}]+/gu) ?? []
  )
    .filter((word) => !ARTICLES.has(word))
    .map((word) => word.replace(/(.{3}[^su])s$/, "$1"))
    .map((word) => (Object.hasOwn(SYNONYMS, word) ? SYNONYMS[word]! : word));
  return words.filter((word, index) => word !== words[index - 1]).join(" ");
};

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
  note: "Avalon Flow's map has no place for that. A Confirm card has its own Cancel; a card that asks someone has its own Dismiss. For anything else, say you don't know where it is in Avalon Flow; don't guess a path.",
} as const;
const CARD_BUTTON = {
  matches: [],
  note: "Avalon Flow's map has no place for that. If it is a button on a card, that card's own buttons do it. Don't guess a path.",
} as const;

const CANDIDATES_NOTE =
  "Candidates from Avalon Flow's map. Use one only when its name is what the person asked for. If none is, say you don't know where that is in Avalon Flow and do not name these.";
const GENERIC_PATHS = new Set(["", "Chats", ...Object.values(RECORD_STEPS)]);

type Place = (typeof KIN_PLACES)[number];

const placesByIntent = new Map<string, Place[]>();
for (const place of KIN_PLACES) {
  const synonyms = "synonyms" in place ? place.synonyms : [];
  for (const intent of new Set([place.name, ...synonyms].map(intentOf))) {
    const existing = placesByIntent.get(intent);
    if (existing === undefined) placesByIntent.set(intent, [place]);
    else existing.push(place);
  }
}

const opensForm = (action: string | undefined) =>
  action === "add" || action === "invite" || action === "link";

function sayPlace(place: Place, action: string | undefined) {
  const adding = opensForm(action);
  const last = place.web.at(-1);
  const steps =
    place.form && !adding && last !== undefined && /^(?:dialog|sheet):/.test(last)
      ? place.web.slice(0, -1)
      : place.web;
  const path = placeWords(steps);
  if (place.id !== "check-ins" || adding) return path;
  if (action === "pause") return `${path}. Use the check-in's Turn off switch.`;
  if (action === "set") return `${path}. Open the check-in to edit it; its switch is Turn off.`;
  return path;
}

function phonePlace(place: Place, action: string | undefined) {
  if (place.id === "linked-devices")
    return `On the phone: Settings › This phone › Your devices${opensForm(action) ? " › Link a device" : ""}.`;
  if (place.web[0] === "settings" && place.id !== "owner-linked-devices")
    return "On the phone, Settings is the gear on Chats.";
}

export function findPlaces(about: string, role: Role): typeof PlaceResult.Type {
  if (
    /\bdismiss(?:ed|ing)?\b/i.test(about) ||
    (/\b(?:cards?|buttons?)\b/i.test(about) &&
      /\b(?:cancel(?:l?ed|l?ing)?|confirm(?:ed|ing)?|approv(?:e|ed|ing))\b/i.test(about))
  )
    return CARD_BUTTON;
  const intent = intentOf(about);
  const [action] = intent.split(" ", 1);
  const candidates = (placesByIntent.get(intent) ?? []).flatMap((place) => {
    const ownerOnly = place.roles[role] === "none";
    const reach = ownerOnly ? place.roles.owner : place.roles[role];
    if (reach !== "both" && reach !== "web") return [];
    const say = sayPlace(place, action);
    return GENERIC_PATHS.has(say) ? [] : [{ place, ownerOnly, say }];
  });
  const own = candidates.some(({ ownerOnly }) => !ownerOnly);
  const matches = candidates
    .filter(({ ownerOnly }) => !own || !ownerOnly)
    .slice(0, 3)
    .map(({ place, ownerOnly, say }) => {
      const phone = phonePlace(place, action);
      return {
        id: place.id,
        name: place.name,
        say,
        ...(phone === undefined ? {} : { phone }),
        reach: ownerOnly ? ("owner" as const) : ("yes" as const),
        ...(ownerOnly
          ? {
              note:
                place.roles.co_owner === "none"
                  ? "The owner does this."
                  : "The owner or a co-owner does this.",
            }
          : {}),
      };
    });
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
      "Where something lives in Avalon Flow, for a person to do it themselves: the place on web and phone for what they asked, as Avalon Flow's own map gives it. Only for what no tool of yours does. about: their words.",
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
              message: "Avalon Flow's map is unavailable right now.",
            }),
      ),
    ),
  ),
});
