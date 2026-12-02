import { makeKinMailRuleHandlers } from "./arrivals/rpcHandlers.ts";
import { makeKinPeopleHandlers } from "./people/rpcHandlers.ts";
import {
  AuthKinChatScope,
  EnvironmentAuthorizationError,
  KinChatError,
  KinFilesRpcs,
  KinRpcs,
  kinOwnerLevel,
  authScopeRequiredResponse,
  kinAccessAllows,
  kinRpcAccess,
  type KinRpcAccess,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSchema from "effect/rpc/RpcSchema";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import type { UsageService } from "../usage/UsageService.ts";
import {
  gateFor,
  makeKinAppHandlers,
  NEVER_GATED,
  tooOld,
  type KinAppConnection,
} from "./appRequirement.ts";
import { KinIdentity } from "./chat/KinIdentity.ts";
import { makeKinChatHandlers } from "./chat/rpcHandlers.ts";
import { makeKinConnectionHandlers } from "./connections/rpcHandlers.ts";
import { makeKinSocialHandlers } from "./social/rpcHandlers.ts";
import { makeKinPicturesHandlers } from "./pictures/rpcHandlers.ts";
import { makeKinMemoryHandlers } from "./memory/rpcHandlers.ts";
import { KinServer, type Services } from "./KinServer.ts";
import { KinFiles } from "./files/KinFiles.ts";
import { accessOf } from "./people/KinAccess.ts";
import { makeKinPushHandlers } from "./push/rpcHandlers.ts";
import { KIN_READ_RPCS, readOnlyStream } from "./readRpcs.ts";
import { makeKinRetiredApprovalHandlers } from "./retiredApprovals.ts";
import { BankAlertReader } from "./work/statements/BankAlertReader.ts";
import { makeKinBillSenderHandlers } from "./work/billMail/rpcHandlers.ts";
import { makeKinBankSenderHandlers } from "./work/statements/bankSenderRpcHandlers.ts";
import { makeKinRecommendHandlers } from "./recommend/rpcHandlers.ts";
import { makeKinHostHandlers } from "./host/rpcHandlers.ts";
import { makeKinWorkHandlers } from "./work/rpcHandlers.ts";
import { makeKinFilesHandlers } from "./files/rpcHandlers.ts";
import { makeKinTasksKeyHandlers } from "./tasksKey/rpcHandlers.ts";
import { makeKinNumbersHandlers } from "./numbers/rpcHandlers.ts";
import { makeKinShellHandlers } from "./shell/rpcHandlers.ts";
import { makeKinWatchHandlers } from "./watches/rpcHandlers.ts";
import { countryFirstForPerson, isCountryFirst } from "./work/companyProfile.ts";

const group = RpcGroup.make(...KinRpcs);
const isKinChatError = Schema.is(KinChatError);
// Every Kin group's error union holds this, and a member's client already reads it as a refusal.
const refusal = (message: string) =>
  new EnvironmentAuthorizationError({ message, ...authScopeRequiredResponse(AuthKinChatScope) });
const refused = refusal("Only the owner or a co-owner can do that.");
const ownerOnly = refusal("Only the owner can do that.");
const unavailable = refusal("Avalon Flow is unavailable.");
// Says nothing of the payload's shape: who may not make the call never gets this far.
const unreadable = refusal("Avalon Flow couldn't read that request.");

/**
 * The socket's group with Kin's payloads passed through undecoded: the RPC server would turn a
 * bad one into a defect before any check runs, so `makeKinHandlers` decodes it after access.
 */
export const decodeKinAfterAccess = <R extends Rpc.Any>(
  wire: RpcGroup.RpcGroup<R>,
): RpcGroup.RpcGroup<R> =>
  wire.add(
    ...Array.from(wire.requests.values() as Iterable<Rpc.Rpc<string, Schema.Top>>)
      .filter((rpc) => group.requests.has(rpc._tag))
      .map((rpc) => rpc.setPayload(Schema.Unknown)),
  ) as unknown as RpcGroup.RpcGroup<R>;

/** Decodes what the socket passed through raw; a caller in this process hands it decoded. */
const payloadDecoder = (rpc: Rpc.AnyWithProps) => {
  // Kin's payload schemas need no services to decode.
  const decode = Schema.decodeUnknownEffect(
    Schema.toCodecJson(rpc.payloadSchema as Schema.Codec<unknown, unknown>),
    Context.get(rpc.annotations, Rpc.ParseOptions),
  );
  // Relies on effect's RpcServer passing the socket group's `rpc` in handler options; if it stopped,
  // raw payloads would reach handlers undecoded. The real-wire test in chat/rpcHandlers.test.ts guards it.
  return (payload: unknown, options: unknown) =>
    (options as { readonly rpc?: Rpc.AnyWithProps } | undefined)?.rpc?.payloadSchema ===
    Schema.Unknown
      ? Effect.mapError(decode(payload), () => unreadable)
      : Effect.succeed(payload);
};

const kindOf = Effect.fn("KinRpc.kindOf")(function* (
  session: AuthenticatedSession,
  services: Context.Context<Services>,
) {
  return yield* Effect.gen(function* () {
    const identity = yield* KinIdentity;
    const person = (yield* identity.resolve(session)).find(
      (candidate) => candidate.orgId === identity.owner.orgId,
    );
    return person === undefined ? undefined : yield* accessOf(person.orgId, person.personId);
  }).pipe(Effect.provideContext(services));
});

/** `KIN_RPC_ACCESS` for this session's person, from their stored kind, before any handler runs. */
export const admits = Effect.fn("KinRpc.admits")(function* (
  session: AuthenticatedSession,
  services: Option.Option<Context.Context<Services>>,
  access: KinRpcAccess | undefined,
) {
  if (access === "person") return;
  if (Option.isNone(services)) return yield* unavailable;
  const kind = yield* kindOf(session, services.value).pipe(Effect.mapError(() => unavailable));
  if (kinAccessAllows(kind, access ?? "org_owner")) return;
  return yield* access === "org_owner" && kind === "co_owner" ? ownerOnly : refused;
});

/** A person reads the country refusal without the owner's name, which an agent is given. */
export const forPerson =
  (session: AuthenticatedSession, services: Option.Option<Context.Context<Services>>) =>
  (error: EnvironmentAuthorizationError | KinChatError) =>
    isKinChatError(error) && isCountryFirst(error) && Option.isSome(services)
      ? kindOf(session, services.value).pipe(
          Effect.orElseSucceed(() => undefined),
          Effect.flatMap((kind) =>
            Effect.fail(
              new KinChatError({
                reason: "invalid_state",
                message: countryFirstForPerson(kinOwnerLevel(kind)),
              }),
            ),
          ),
        )
      : Effect.fail(error);

const withoutFileRefs = (payload: unknown) => {
  if (typeof payload !== "object" || payload === null || !("fileRefs" in payload)) return payload;
  const { fileRefs: _dark, ...rest } = payload;
  return rest;
};
const FILES_METHODS: ReadonlySet<string> = new Set(KinFilesRpcs.map((rpc) => rpc._tag));
/**
 * The socket's group as the host serves it: with Files dark, its methods are not in it at all, so
 * the server answers each exactly as any method it doesn't have, before any middleware runs.
 */
export const servedGroup = <R extends Rpc.Any>(
  wire: RpcGroup.RpcGroup<R>,
  filesOn: boolean,
): RpcGroup.RpcGroup<R> =>
  filesOn
    ? wire
    : (wire.omit(...(FILES_METHODS as ReadonlySet<never>)) as unknown as RpcGroup.RpcGroup<R>);

export const makeKinHandlers = Effect.fn("makeKinHandlers")(function* (
  session: AuthenticatedSession,
  usage?: UsageService["Service"],
  app?: KinAppConnection,
) {
  const kin = yield* Effect.serviceOption(KinServer);
  const bankReader = yield* Effect.serviceOption(BankAlertReader);
  const services = Option.flatMap(kin, (kin) => kin.services);
  const handlers = group.of({
    ...(yield* makeKinPeopleHandlers(session)),
    ...(yield* makeKinShellHandlers(session)),
    ...(yield* makeKinNumbersHandlers(session)),
    ...(yield* makeKinTasksKeyHandlers(session)),
    ...(yield* makeKinChatHandlers(session)),
    ...(yield* makeKinRetiredApprovalHandlers(session, services)),
    ...(yield* makeKinMemoryHandlers(session)),
    ...(yield* makeKinWorkHandlers(session)),
    ...(yield* makeKinFilesHandlers(session)),
    ...(yield* makeKinPushHandlers(session)),
    ...(yield* makeKinConnectionHandlers(session)),
    ...(yield* makeKinMailRuleHandlers(session)),
    ...(yield* makeKinSocialHandlers(session)),
    ...(yield* makeKinPicturesHandlers(session)),
    ...(yield* makeKinRecommendHandlers(session)),
    ...(yield* makeKinBankSenderHandlers(session)),
    ...(yield* makeKinBillSenderHandlers(session)),
    ...(yield* makeKinHostHandlers(session, usage)),
    ...(yield* makeKinWatchHandlers(session)),
    ...(yield* makeKinAppHandlers(app)),
  });
  // Read once per connection: a host restart, which reconnects every socket, applies a new minimum.
  const gated = gateFor(app) === "tooOld";
  const personSees = forPerson(session, services);
  // Files lands dark: off, each of its methods answers exactly as a method the host doesn't have,
  // before any check or decode, so no answer tells that it is there.
  const filesOn = Option.exists(services, (context) => Context.get(context, KinFiles).on);
  const guarded: Record<string, unknown> = {};
  for (const [tag, handler] of Object.entries(handlers)) {
    const rpc = group.requests.get(tag) as Rpc.AnyWithProps | undefined;
    if (!rpc) throw new Error(`no Avalon Flow rpc ${tag}`);
    if (!filesOn && FILES_METHODS.has(tag)) {
      const unknown = `Unknown request tag: ${tag}`;
      guarded[tag] = RpcSchema.isStreamSchema(rpc.successSchema)
        ? () => Stream.die(unknown)
        : () => Effect.die(unknown);
      continue;
    }
    const check =
      gated && !NEVER_GATED.has(tag)
        ? Effect.fail(tooOld)
        : admits(session, services, kinRpcAccess(tag));
    const reads = KIN_READ_RPCS.has(tag);
    const decoder = payloadDecoder(rpc);
    // Dark, a send's file mentions are a field this host doesn't have: gone before the decode,
    // so the send is read, and refused, exactly as on a host without Files.
    const decode =
      !filesOn && tag === "kin.messages.send"
        ? (payload: unknown, options: unknown) => decoder(withoutFileRefs(payload), options)
        : decoder;
    const handle = (payload: unknown, options: unknown): unknown =>
      Reflect.apply(handler, undefined, [payload, options]);
    guarded[tag] = RpcSchema.isStreamSchema(rpc.successSchema)
      ? (payload: unknown, options: unknown) => {
          const stream = Stream.unwrap(
            Effect.flatMap(check, () => decode(payload, options)).pipe(
              Effect.map((decoded) => handle(decoded, options) as Stream.Stream<unknown>),
            ),
          );
          return reads ? readOnlyStream(stream) : stream;
        }
      : (payload: unknown, options: unknown) => {
          const effect = Effect.flatMap(check, () => decode(payload, options)).pipe(
            Effect.flatMap((decoded) =>
              Effect.catch(
                handle(decoded, options) as Effect.Effect<
                  unknown,
                  EnvironmentAuthorizationError | KinChatError
                >,
                personSees,
              ),
            ),
          );
          if (reads) return NodeSqliteClient.readOnly(effect);
          if (
            Option.isSome(bankReader) &&
            (tag === "kin.widgets.act" || tag === "kin.bankSenders.add")
          )
            return Effect.provideService(effect, BankAlertReader, bankReader.value);
          return effect;
        };
  }
  // Every entry keeps its handler's signature; only a refusal is added, typed as the group's error.
  return guarded as typeof handlers;
});
