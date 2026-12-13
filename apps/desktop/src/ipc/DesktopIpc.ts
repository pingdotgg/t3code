import { routineSpan } from "@t3tools/shared/routineSpan";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as ElectronWindow from "../electron/ElectronWindow.ts";

export interface DesktopIpcInvokeEvent {
  readonly sender: {
    readonly id: number;
    readonly isDestroyed?: () => boolean;
    readonly send?: (channel: string, ...args: unknown[]) => void;
  };
  readonly senderFrame?: unknown;
}

export interface DesktopIpcSyncEvent extends DesktopIpcInvokeEvent {
  returnValue: unknown;
}

export type DesktopIpcSenderGuard = (event: DesktopIpcInvokeEvent) => Effect.Effect<boolean>;

export type DesktopIpcHandleListener = (
  event: DesktopIpcInvokeEvent,
  raw: unknown,
) => unknown | Promise<unknown>;

export type DesktopIpcSyncListener = (event: DesktopIpcSyncEvent) => void;

export interface DesktopIpcMain {
  removeHandler(channel: string): void;
  handle(channel: string, listener: DesktopIpcHandleListener): void;
  removeAllListeners(channel: string): void;
  on(channel: string, listener: DesktopIpcSyncListener): void;
}

export class DesktopIpcRegistrationError extends Schema.TaggedError<
  DesktopIpcRegistrationError,
  { readonly brand: unique symbol }
>()("DesktopIpcRegistrationError", {
  handlerKind: Schema.Literals(["invoke", "sync"]),
  channel: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to register the ${this.handlerKind} IPC handler for ${this.channel}.`;
  }
}

export class DesktopIpcUnregistrationError extends Schema.TaggedError<
  DesktopIpcUnregistrationError,
  { readonly brand: unique symbol }
>()("DesktopIpcUnregistrationError", {
  handlerKind: Schema.Literals(["invoke", "sync"]),
  channel: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to unregister the ${this.handlerKind} IPC handler for ${this.channel}.`;
  }
}

export class DesktopIpcUntrustedSenderError extends Schema.TaggedError<
  DesktopIpcUntrustedSenderError,
  { readonly brand: unique symbol }
>()("DesktopIpcUntrustedSenderError", { channel: Schema.String }) {
  override get message(): string {
    return `Rejected ${this.channel} from a sender that is not the app window.`;
  }
}

export const DesktopIpcError = Schema.Union([
  DesktopIpcRegistrationError,
  DesktopIpcUnregistrationError,
]);
export type DesktopIpcError = typeof DesktopIpcError.Type;

export interface DesktopIpcMethod<E, R> {
  readonly channel: string;
  readonly traced?: boolean;
  readonly handler: (raw: unknown, event?: DesktopIpcInvokeEvent) => Effect.Effect<unknown, E, R>;
}

export interface DesktopSyncIpcMethod<E, R> {
  readonly channel: string;
  readonly traced?: boolean;
  readonly handler: () => Effect.Effect<unknown, E, R>;
}

export class DesktopIpc extends Context.Service<
  DesktopIpc,
  {
    readonly handle: <E, R>(
      input: DesktopIpcMethod<E, R>,
    ) => Effect.Effect<void, DesktopIpcRegistrationError, R | Scope.Scope>;
    readonly handleSync: <E, R>(
      input: DesktopSyncIpcMethod<E, R>,
    ) => Effect.Effect<void, DesktopIpcRegistrationError, R | Scope.Scope>;
  }
>()("@t3tools/desktop/ipc/DesktopIpc") {}

// ipcMain is shared by every webContents, including preview guests that load arbitrary pages.
export const make = (
  ipcMain: DesktopIpcMain,
  isTrustedSender: DesktopIpcSenderGuard,
): DesktopIpc["Service"] =>
  DesktopIpc.of({
    handle: Effect.fn("desktop.ipc.registerInvoke")(function* <E, R>({
      channel,
      traced = true,
      handler,
    }: DesktopIpcMethod<E, R>) {
      yield* Effect.annotateCurrentSpan({ channel });
      const context = yield* Effect.context<R>();
      const runPromise = Effect.runPromiseWith(context);

      yield* Effect.acquireRelease(
        Effect.try({
          try: () => {
            ipcMain.removeHandler(channel);
            ipcMain.handle(channel, (event, raw) => {
              const execution = Effect.gen(function* () {
                if (traced) {
                  yield* Effect.annotateCurrentSpan({ channel });
                }
                if (!(yield* isTrustedSender(event))) {
                  return yield* new DesktopIpcUntrustedSenderError({ channel });
                }
                return yield* handler(raw, event);
              }).pipe(Effect.annotateLogs({ channel }));
              return runPromise(
                traced
                  ? execution.pipe(
                      Effect.withSpan("desktop.ipc.invoke", { attributes: routineSpan }),
                    )
                  : Effect.withTracerEnabled(execution, false),
              );
            });
          },
          catch: (cause) =>
            new DesktopIpcRegistrationError({ handlerKind: "invoke", channel, cause }),
        }),
        () =>
          Effect.try({
            try: () => ipcMain.removeHandler(channel),
            catch: (cause) =>
              new DesktopIpcUnregistrationError({ handlerKind: "invoke", channel, cause }),
          }).pipe(Effect.orDie),
      );
    }),

    handleSync: Effect.fn("desktop.ipc.registerSync")(function* <E, R>({
      channel,
      traced = true,
      handler,
    }: DesktopSyncIpcMethod<E, R>) {
      yield* Effect.annotateCurrentSpan({ channel });
      const context = yield* Effect.context<R>();
      const runSync = Effect.runSyncWith(context);

      yield* Effect.acquireRelease(
        Effect.try({
          try: () => {
            ipcMain.removeAllListeners(channel);
            ipcMain.on(channel, (event) => {
              const execution = Effect.gen(function* () {
                if (traced) {
                  yield* Effect.annotateCurrentSpan({ channel });
                }
                // Throwing here would surface as an uncaught main-process exception.
                if (!(yield* isTrustedSender(event))) {
                  yield* Effect.logWarning("Rejected sync IPC from an untrusted sender.");
                  return undefined;
                }
                return yield* handler();
              }).pipe(Effect.annotateLogs({ channel }));
              event.returnValue = runSync(
                traced
                  ? execution.pipe(Effect.withSpan("desktop.ipc.invokeSync"))
                  : Effect.withTracerEnabled(execution, false),
              );
            });
          },
          catch: (cause) =>
            new DesktopIpcRegistrationError({ handlerKind: "sync", channel, cause }),
        }),
        () =>
          Effect.try({
            try: () => ipcMain.removeAllListeners(channel),
            catch: (cause) =>
              new DesktopIpcUnregistrationError({ handlerKind: "sync", channel, cause }),
          }).pipe(Effect.orDie),
      );
    }),
  });

export const layer = (ipcMain: DesktopIpcMain) =>
  Layer.effect(
    DesktopIpc,
    Effect.gen(function* () {
      const electronWindow = yield* ElectronWindow.ElectronWindow;
      return make(ipcMain, (event) =>
        Effect.map(
          electronWindow.main,
          (main) =>
            Option.isSome(main) &&
            main.value.webContents.id === event.sender.id &&
            main.value.webContents.mainFrame === event.senderFrame,
        ),
      );
    }),
  );

export const layerTest = (ipcMain: DesktopIpcMain) =>
  Layer.succeed(
    DesktopIpc,
    make(ipcMain, () => Effect.succeed(true)),
  );

export interface DesktopIpcMethodRegistration<
  Payload,
  EncodedPayload,
  Result,
  EncodedResult,
  E,
  R,
  PayloadDecodingServices = never,
  PayloadEncodingServices = never,
  ResultDecodingServices = never,
  ResultEncodingServices = never,
> {
  readonly channel: string;
  readonly traced?: boolean;
  readonly payload: Schema.Codec<
    Payload,
    EncodedPayload,
    PayloadDecodingServices,
    PayloadEncodingServices
  >;
  readonly result: Schema.Codec<
    Result,
    EncodedResult,
    ResultDecodingServices,
    ResultEncodingServices
  >;
  readonly handler: (input: Payload, event?: DesktopIpcInvokeEvent) => Effect.Effect<Result, E, R>;
}

export const makeIpcMethod = <
  Payload,
  EncodedPayload,
  Result,
  EncodedResult,
  E,
  R,
  PayloadDecodingServices = never,
  PayloadEncodingServices = never,
  ResultDecodingServices = never,
  ResultEncodingServices = never,
>(
  method: DesktopIpcMethodRegistration<
    Payload,
    EncodedPayload,
    Result,
    EncodedResult,
    E,
    R,
    PayloadDecodingServices,
    PayloadEncodingServices,
    ResultDecodingServices,
    ResultEncodingServices
  >,
): DesktopIpcMethod<
  E | Schema.SchemaError,
  R | PayloadDecodingServices | ResultEncodingServices
> => {
  const decode = Schema.decodeUnknownEffect(method.payload);
  const encode = Schema.encodeUnknownEffect(method.result);
  const traced = method.traced ?? true;

  return {
    channel: method.channel,
    traced,
    handler: (raw, event) => {
      const effect = decode(raw).pipe(
        Effect.flatMap((input) => method.handler(input, event)),
        Effect.flatMap(encode),
      );
      return traced
        ? effect.pipe(
            Effect.withSpan("desktop.ipc.method", {
              attributes: { channel: method.channel, ...routineSpan },
            }),
          )
        : effect;
    },
  };
};

export interface DesktopSyncIpcMethodRegistration<
  Result,
  EncodedResult,
  E,
  R,
  ResultDecodingServices = never,
  ResultEncodingServices = never,
> {
  readonly channel: string;
  readonly traced?: boolean;
  readonly result: Schema.Codec<
    Result,
    EncodedResult,
    ResultDecodingServices,
    ResultEncodingServices
  >;
  readonly handler: () => Effect.Effect<Result, E, R>;
}

export const makeSyncIpcMethod = <
  Result,
  EncodedResult,
  E,
  R,
  ResultDecodingServices = never,
  ResultEncodingServices = never,
>(
  method: DesktopSyncIpcMethodRegistration<
    Result,
    EncodedResult,
    E,
    R,
    ResultDecodingServices,
    ResultEncodingServices
  >,
): DesktopSyncIpcMethod<E | Schema.SchemaError, R | ResultEncodingServices> => {
  const encode = Schema.encodeUnknownEffect(method.result);
  const traced = method.traced ?? true;

  return {
    channel: method.channel,
    traced,
    handler: () => {
      const effect = method.handler().pipe(Effect.flatMap(encode));
      return traced
        ? effect.pipe(
            Effect.withSpan("desktop.ipc.method", {
              attributes: { channel: method.channel, ...routineSpan },
            }),
          )
        : effect;
    },
  };
};
