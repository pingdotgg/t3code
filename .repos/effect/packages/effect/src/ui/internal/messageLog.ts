/**
 * The `MessageLog` service and its no-op default, apart from `MessageLog`: a runtime reads the service
 * from here, so an app that provides no log doesn't ship that module's wire schema and encoder.
 */
import type * as Clock from "../../Clock.ts"
import * as Context from "../../Context.ts"
import type * as Log from "../MessageLog.ts"
import type * as Recorder from "./recorder.ts"

/** @internal */
export const noop: Log.MessageLog = { enabled: false, record: () => {} }

/** @internal */
export const MessageLog: Context.Reference<Log.MessageLog> = Context.Reference<
  Log.MessageLog
>(
  "effect/ui/MessageLog",
  { defaultValue: () => noop }
)

/** @internal */
export const fanoutAll = (logs: ReadonlyArray<Log.MessageLog>): Log.MessageLog => {
  const enabled = logs.filter((log) => log.enabled)
  return enabled.length <= 1 ? enabled[0] ?? noop : {
    enabled: true,
    record: (entry) => {
      for (const log of enabled) log.record(entry)
    }
  }
}

const run = <A>(f: () => A): A => f()

/** @internal */
export const silent: Recorder.Recording = {
  record: () => undefined,
  step: run,
  session: run,
  follow: () => run,
  apart: run,
  tree: () => {},
  numberOf: () => undefined
}

/** @internal */
export let recorder:
  | ((
    log: Log.MessageLog,
    clock: Clock.Clock,
    session: string,
    app: string
  ) => Recorder.Recording)
  | undefined

/** @internal */
export const load = (make: NonNullable<typeof recorder>): void => {
  recorder = make
}
