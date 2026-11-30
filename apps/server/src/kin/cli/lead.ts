import { peopleCommand } from "./people.ts";
import {
  AuthSessionId,
  KinAgentId,
  KinLeadCharter,
  KinLeadDomain,
  KinPersonId,
  ModelSelection,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag, GlobalFlag } from "effect/cli";

import {
  authLocationFlags,
  type CliAuthLocationFlags,
  resolveCliAuthConfig,
} from "../../cli/config.ts";
import * as ServerConfig from "../../config.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuthRuntime.ts";
import * as KinEnabled from "../KinEnabled.ts";
import type * as Provision from "../lead/KinLeadProvision.ts";
import { announceToServer, cliChanges } from "./announce.ts";
import { characterCommand } from "./characterCommand.ts";
import { importCommand } from "./importCommand.ts";
import { statementCommand } from "./statementCommand.ts";
import { pulseCommand } from "./pulseCommand.ts";

export class KinLeadCliError extends Schema.TaggedError<KinLeadCliError>()("KinLeadCliError", {
  message: Schema.String,
}) {
  override readonly [Runtime.errorReported] = false;
}

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Emit JSON instead of human-readable output."),
  Flag.withDefault(false),
);

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeModel = Schema.decodeUnknownEffect(ModelSelection);

const modelFlag = Flag.String("model").pipe(
  // Older host notes say --strong.
  Flag.withAlias("strong"),
  Flag.withDescription(
    "The agent's model as <provider instance id>:<model>, on a Claude instance, for example `claudeAgent:claude-sonnet-4-6`. Omit it to use the company default, else the org's first agent's model.",
  ),
  Flag.optional,
);

const parseModel = Effect.fn("kin.lead.parseModel")(function* (value: string) {
  const invalid = new KinLeadCliError({
    message:
      "--model must be <provider instance id>:<model>, for example claudeAgent:claude-sonnet-4-6.",
  });
  const split = value.indexOf(":");
  if (split < 1) return yield* invalid;
  return yield* decodeModel({
    instanceId: value.slice(0, split),
    model: value.slice(split + 1),
  }).pipe(Effect.mapError(() => invalid));
});

const isCliError = Schema.is(KinLeadCliError);

/** Runs a `kin lead` step against this host's database, the way `auth pairing` does. */
const runOnHost = Effect.fn("kin.lead.runOnHost")(
  function* <A, E>(
    flags: CliAuthLocationFlags & { readonly json: boolean },
    run: (
      provision: typeof Provision,
    ) => Effect.Effect<A, E, Provision.Requirements | EnvironmentAuth.EnvironmentAuth>,
  ) {
    const kin = yield* KinEnabled.KinEnabled.pipe(Effect.provide(KinEnabled.layer));
    if (!kin.enabled)
      return yield* new KinLeadCliError({
        message: "Kin is off on this host. Run with KIN_ENABLED=true, as the Kin server does.",
      });
    const logLevel = yield* GlobalFlag.LogLevel;
    const config = yield* resolveCliAuthConfig(flags, logLevel, { quietLogs: flags.json });
    const provision = yield* Effect.promise(() => import("../lead/KinLeadProvision.ts"));
    const isRefusal = Schema.is(provision.KinLeadProvisionError);
    const changes = cliChanges();
    const result = yield* run(provision).pipe(
      Effect.tapError((error) => (isRefusal(error) ? Console.error(error.message) : Effect.void)),
      Effect.provide(
        provision.layer.pipe(
          Layer.provideMerge(provision.settingsLayer),
          Layer.provideMerge(EnvironmentAuth.layerRuntime),
          Layer.provide(ServerConfig.layer(config)),
          Layer.provide(
            Layer.succeed(References.MinimumLogLevel, flags.json ? "Error" : config.logLevel),
          ),
          // Provision's free functions read the observer where they run, so it is merged in.
          Layer.provideMerge(changes.layer),
        ),
      ),
    );
    yield* announceToServer(config, changes.all());
    return result;
  },
  Effect.tapError((error) => (isCliError(error) ? Console.error(error.message) : Effect.void)),
);

const describe = (lead: Provision.LeadSummary) =>
  [
    `${lead.name} (${lead.agentId})`,
    `  domain ${lead.domain}, org ${lead.orgId}, owner ${lead.ownerPersonId}`,
    `  owner chat ${lead.ownerChatId}, created by ${lead.createdByPersonId ?? "unknown"}`,
    `  charter ${lead.charter === "" ? "none" : JSON.stringify(lead.charter)}`,
    `  model ${lead.model.instanceId}:${lead.model.model}`,
    `  ${lead.retiredAt === null ? "live" : `retired ${lead.retiredAt}`}`,
  ].join("\n");

const creatorFrom = Effect.fn("kin.lead.creatorFrom")(function* (flags: {
  readonly session: Option.Option<AuthSessionId>;
  readonly person: Option.Option<KinPersonId>;
}) {
  if (Option.isSome(flags.session) === Option.isSome(flags.person))
    return yield* new KinLeadCliError({ message: "Pass exactly one of --session or --person." });
  if (Option.isSome(flags.person)) return { _tag: "person", personId: flags.person.value } as const;
  const sessionId = Option.getOrThrow(flags.session);
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = (yield* auth.listSessions()).find((row) => row.sessionId === sessionId);
  if (session === undefined)
    return yield* new KinLeadCliError({
      message: `No active session ${sessionId}. \`auth session list\` shows the active ones.`,
    });
  return {
    _tag: "session",
    session: {
      sessionId: session.sessionId,
      subject: session.subject,
      method: session.method,
      scopes: session.scopes,
      expiresAt: session.expiresAt,
    },
  } as const;
});

const domainFlag = Flag.String("domain").pipe(
  Flag.withSchema(KinLeadDomain),
  Flag.withDescription(
    "The agent's domain as a lowercase slug, for example engineering, growth, finance or chief-of-staff.",
  ),
);
const charterFlag = Flag.String("charter").pipe(
  Flag.withSchema(KinLeadCharter),
  Flag.withDescription(
    "What the agent is for, in up to 1000 characters. Added to its every wake-up.",
  ),
);

const createCommand = Command.make("create", {
  ...authLocationFlags,
  session: Flag.String("session").pipe(
    Flag.withSchema(AuthSessionId),
    Flag.withDescription(
      "A paired client's session id (`auth session list`). Its person creates and owns the agent.",
    ),
    Flag.optional,
  ),
  person: Flag.String("person").pipe(
    Flag.withSchema(KinPersonId),
    Flag.withDescription("The Kin owner's person id, instead of --session."),
    Flag.optional,
  ),
  name: Flag.String("name").pipe(
    Flag.withSchema(TrimmedNonEmptyString),
    Flag.withDescription("The agent's display name."),
  ),
  domain: domainFlag.pipe(Flag.withDefault("engineering")),
  charter: charterFlag.pipe(Flag.withDefault("")),
  model: modelFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Create an agent with a direct chat to its owner, where it posts and starts work; merges still need the owner's signed approval. An org can have many; a re-run with the same name and domain reports the existing agent.",
  ),
  Command.withHandler((flags) =>
    runOnHost(flags, (provision) =>
      Effect.gen(function* () {
        const model = Option.isSome(flags.model) ? yield* parseModel(flags.model.value) : undefined;
        const creator = yield* creatorFrom(flags);
        const result = yield* provision.create({
          creator,
          name: flags.name,
          domain: flags.domain,
          charter: flags.charter,
          model,
          workerProjects: [],
        });
        if (flags.json) return yield* Console.log(encodeJson(result));
        yield* Console.log(
          result._tag === "created"
            ? `Created agent:\n${describe(result.lead)}\nPhones that are already open show its chat after they reconnect.`
            : `This agent already exists; nothing changed:\n${describe(result.lead)}`,
        );
      }),
    ),
  ),
);

const listCommand = Command.make("list", { ...authLocationFlags, json: jsonFlag }).pipe(
  Command.withDescription("List this host's agents, live and retired."),
  Command.withHandler((flags) =>
    runOnHost(flags, (provision) =>
      Effect.gen(function* () {
        const leads = yield* provision.list();
        if (flags.json) return yield* Console.log(encodeJson(leads));
        yield* Console.log(leads.length === 0 ? "No agents." : leads.map(describe).join("\n\n"));
      }),
    ),
  ),
);

const agentIdArgument = Argument.String("agent-id").pipe(
  Argument.withSchema(KinAgentId),
  Argument.withDescription("The agent's id, from `kin lead list`."),
);

const retireCommand = Command.make("retire", {
  ...authLocationFlags,
  agentId: agentIdArgument,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Retire an agent. Nothing is deleted and `kin lead restore` brings it back; its turns, tasks, timers and approval requests stop now.",
  ),
  Command.withHandler((flags) =>
    runOnHost(flags, (provision) =>
      Effect.gen(function* () {
        const result = yield* provision.retireOnHost(flags.agentId);
        if (flags.json)
          return yield* Console.log(encodeJson({ _tag: result._tag, lead: result.lead }));
        yield* Console.log(
          result._tag === "retired"
            ? `Retired ${result.lead.name} (${result.lead.agentId}). Nothing more of it runs; a running server stops its turn and its tasks within a minute, a stopped one when it next starts.`
            : `${result.lead.name} (${result.lead.agentId}) was already retired at ${result.lead.retiredAt}.`,
        );
      }),
    ),
  ),
);

const restoreCommand = Command.make("restore", {
  ...authLocationFlags,
  agentId: agentIdArgument,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Bring a retired agent back, with its chats, timers and schedules. Stopped tasks stay stopped.",
  ),
  Command.withHandler((flags) =>
    runOnHost(flags, (provision) =>
      Effect.gen(function* () {
        const result = yield* provision.restoreOnHost(flags.agentId);
        if (flags.json)
          return yield* Console.log(encodeJson({ _tag: result._tag, lead: result.lead }));
        yield* Console.log(
          result._tag === "restored"
            ? `Restored ${result.lead.name} (${result.lead.agentId}).`
            : `${result.lead.name} (${result.lead.agentId}) isn't retired.`,
        );
      }),
    ),
  ),
);

const charterCommand = Command.make("charter", {
  ...authLocationFlags,
  agentId: Argument.String("agent-id").pipe(
    Argument.withSchema(KinAgentId),
    Argument.withDescription("The agent's id, from `kin lead list`."),
  ),
  domain: domainFlag.pipe(Flag.optional),
  charter: charterFlag.pipe(Flag.optional),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Change a live agent's domain or charter. Only the owner, on the host, can. Applies at its next wake-up.",
  ),
  Command.withHandler((flags) =>
    runOnHost(flags, (provision) =>
      Effect.gen(function* () {
        const result = yield* provision.setCharter(flags.agentId, {
          domain: Option.getOrUndefined(flags.domain),
          charter: Option.getOrUndefined(flags.charter),
        });
        if (flags.json) return yield* Console.log(encodeJson(result));
        yield* Console.log(`Updated:\n${describe(result.lead)}`);
      }),
    ),
  ),
);

export const kinCommand = Command.make("kin").pipe(
  Command.withDescription("Kin host operator commands. Needs KIN_ENABLED=true."),
  Command.withSubcommands([
    Command.make("lead").pipe(
      Command.withDescription(
        "Create, list and retire this host's Kin agents, and set their charters and characters.",
      ),
      Command.withSubcommands([
        createCommand,
        listCommand,
        retireCommand,
        restoreCommand,
        charterCommand,
        characterCommand,
      ]),
    ),
    importCommand,
    peopleCommand,
    pulseCommand,
    statementCommand,
  ]),
);
