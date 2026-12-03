import {
  SLACK_DEFAULT_COMMAND,
  SlackError,
  SlackUserId,
  WS_METHODS,
  type WsRpcGroup,
} from "@t3tools/contracts";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";

import * as ServerSettings from "../serverSettings.ts";
import { SLACKBOT_ID } from "../slack/SlackDirectory.ts";
import { SlackGateway } from "../slack/SlackGateway.ts";
import * as SlackService from "../slack/SlackService.ts";

type SlackPerson = Rpc.Success<
  Rpc.ExtractTag<RpcGroup.Rpcs<typeof WsRpcGroup>, typeof WS_METHODS.reviewAskSearchPeople>
>[number];

export class SlackPeople extends Context.Service<
  SlackPeople,
  {
    readonly search: (query: string) => Effect.Effect<ReadonlyArray<SlackPerson>, SlackError>;
    readonly resolve: (input: {
      readonly gitlabUsername: string;
      readonly name: string;
    }) => Effect.Effect<SlackUserId | null, SlackError>;
  }
>()("t3/reviewAsk/SlackPeople") {}

const decodeUserId = Schema.decodeUnknownOption(SlackUserId);
const normalize = (value: string | undefined) => value?.trim().toLowerCase() ?? "";

interface DirectoryMember {
  readonly person: SlackPerson;
  readonly realName: string;
  readonly emailLocalPart: string | undefined;
  readonly searchFields: ReadonlyArray<string>;
}

const make = Effect.gen(function* () {
  const gateway = yield* SlackGateway;
  const settings = yield* ServerSettings.ServerSettingsService;
  const slack = yield* SlackService.SlackService;

  const fetchDirectory = Effect.fn("SlackPeople.fetchDirectory")(function* () {
    const members = new Map<SlackUserId, DirectoryMember>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = yield* gateway.call(
        "slack_get_users",
        cursor === undefined ? { limit: 200 } : { limit: 200, cursor },
      );
      for (const member of page.members ?? []) {
        if (member.deleted || member.is_bot || member.id === SLACKBOT_ID) continue;
        const id = decodeUserId(member.id);
        if (Option.isNone(id) || members.has(id.value)) continue;

        const displayName = member.profile?.display_name?.trim();
        const realName = normalize(member.real_name);
        const email = normalize(member.profile?.email);
        const at = email.indexOf("@");
        members.set(id.value, {
          person: {
            slackUserId: id.value,
            name: displayName || member.real_name?.trim() || member.name?.trim() || id.value,
          },
          realName,
          emailLocalPart: at > 0 ? email.slice(0, at) : undefined,
          searchFields: [normalize(member.name), realName, normalize(displayName), email],
        });
      }
      cursor = page.response_metadata?.next_cursor?.trim() || undefined;
      if (cursor !== undefined) {
        if (cursors.has(cursor)) {
          return yield* new SlackError({
            reason: "failed",
            message: "Slack returned a repeated directory cursor.",
          });
        }
        cursors.add(cursor);
      }
    } while (cursor !== undefined);
    return [...members.values()];
  });

  const directories = yield* Cache.makeWith((_identity: string) => fetchDirectory(), {
    capacity: 1,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? "24 hours" : 0),
  });
  // Slack ids belong to one workspace, and writes follow the current command and login.
  const directory = Effect.gen(function* () {
    const command = yield* settings.getSettings.pipe(
      Effect.map((current) => current.slack.command),
      Effect.orElseSucceed(() => SLACK_DEFAULT_COMMAND),
    );
    const status = yield* slack.status;
    const login = status._tag === "not-connected" ? [] : [status.teamId, status.userId];
    return yield* Cache.get(directories, [command, ...login].join("\n"));
  });

  const search = Effect.fn("SlackPeople.search")(function* (query: string) {
    const term = normalize(query);
    const matches: SlackPerson[] = [];
    for (const { person, searchFields } of yield* directory) {
      if (searchFields.some((field) => field.includes(term))) {
        matches.push(person);
        if (matches.length === 20) break;
      }
    }
    return matches;
  });

  const resolve = Effect.fn("SlackPeople.resolve")(function* ({
    gitlabUsername,
    name,
  }: Parameters<SlackPeople["Service"]["resolve"]>[0]) {
    const members = yield* directory;
    const username = normalize(gitlabUsername);
    const emailMatches = members.filter(({ emailLocalPart }) => emailLocalPart === username);
    if (emailMatches.length > 0) {
      return emailMatches.length === 1 ? (emailMatches[0]?.person.slackUserId ?? null) : null;
    }

    const realName = normalize(name);
    if (!realName) return null;
    const matches = members.filter((member) => member.realName === realName);
    return matches.length === 1 ? (matches[0]?.person.slackUserId ?? null) : null;
  });

  return SlackPeople.of({ search, resolve });
});

export const layer = Layer.effect(SlackPeople, make);
