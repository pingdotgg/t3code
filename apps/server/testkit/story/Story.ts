import * as ProviderOps from "./ProviderOps.ts";
import { ProviderEvents } from "./ProviderEvents.ts";
import * as Runner from "./Runner.ts";
import * as Step from "./Step.ts";

export { Thread } from "./ThreadCommands.ts";
export type { StoryOptions, StoryRunner } from "./Runner.ts";
export type { Steps } from "./Step.ts";
export type { StoryProviderConfig } from "./StubAdapter.ts";

export const Story = {
  make: Runner.make,
  when: Step.when,
  whenBeforeEffects: Step.whenBeforeEffects,
  rejected: Step.rejected,
  call: Step.call,
  tag: Step.tag,
  succeed: Step.succeed,
  fail: Step.fail,
  emit: Step.emit,
  projection: Step.projection,
  shell: Step.shell,
  events: Step.events,
  runs: Step.runs,
  absent: Step.absent,
  browserFocus: Step.browserFocus,
  resumeQueuedRuns: Step.resumeQueuedRuns,
  closeSession: Step.closeSession,
  failWrites: Step.failWrites,
  advance: Step.advance,
  scheduledTask: Step.scheduledTask,
  reconcile: Step.reconcile,
  restartWhileLocked: Step.restartWhileLocked,
  runningTurn: Step.runningTurn,
  turnStarts: Step.turnStarts,
  turnInterrupts: Step.turnInterrupts,
};

/** The provider boundary: operation tokens matching any instance, error builders, and events. */
export const Provider = {
  ...Step.anyProvider,
  ...ProviderEvents,
  steerError: ProviderOps.steerError,
  rollbackError: ProviderOps.rollbackError,
  steerDeclined: ProviderOps.steerDeclined,
  startError: ProviderOps.startError,
  openSessionError: ProviderOps.openSessionError,
  ensureThreadError: ProviderOps.ensureThreadError,
  interruptError: ProviderOps.interruptError,
  forkError: ProviderOps.forkError,
};
