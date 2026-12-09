import {
  type SandboxActionResult,
  type SandboxAddTeamMemberInput,
  type SandboxControlPlane,
  type SandboxCreateProfileInput,
  type SandboxProfileSettingsInput,
  type SandboxProfileSettingsResult,
  type SandboxRemoveProfileInput,
  type SandboxRemoveTeamMemberInput,
  type SandboxSetProfileSettingInput,
  type SandboxEnsureEvent,
  type SandboxEnsureInput,
  SandboxOperationError,
  type SandboxRemoveInput,
  type SandboxSleepInput,
  type SandboxStatusInput,
  type SandboxStatusResult,
  type SandboxTeamInput,
  type SandboxTeamResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ControlPlaneSandboxes from "@t3tools/shared/sandbox/controlPlaneSandboxes";
import { profileSettingNameProblem } from "@t3tools/shared/sandbox/controlPlaneSandboxes";
import { fromControlPlanePromise } from "./SandboxControlPlane.ts";

export interface SandboxServiceShape {
  readonly status: (
    input: SandboxStatusInput,
  ) => Effect.Effect<SandboxStatusResult, SandboxOperationError>;
  readonly ensure: (
    input: SandboxEnsureInput,
  ) => Stream.Stream<SandboxEnsureEvent, SandboxOperationError>;
  readonly sleep: (
    input: SandboxSleepInput,
  ) => Effect.Effect<SandboxActionResult, SandboxOperationError>;
  readonly remove: (
    input: SandboxRemoveInput,
  ) => Effect.Effect<SandboxActionResult, SandboxOperationError>;
  readonly profileSettings: (
    input: SandboxProfileSettingsInput,
  ) => Effect.Effect<SandboxProfileSettingsResult, SandboxOperationError>;
  readonly setProfileSetting: (
    input: SandboxSetProfileSettingInput,
  ) => Effect.Effect<SandboxActionResult, SandboxOperationError>;
  readonly createProfile: (
    input: SandboxCreateProfileInput,
  ) => Effect.Effect<SandboxActionResult, SandboxOperationError>;
  readonly removeProfile: (
    input: SandboxRemoveProfileInput,
  ) => Effect.Effect<SandboxActionResult, SandboxOperationError>;
  readonly team: (
    input: SandboxTeamInput,
  ) => Effect.Effect<SandboxTeamResult, SandboxOperationError>;
  readonly addTeamMember: (
    input: SandboxAddTeamMemberInput,
  ) => Effect.Effect<SandboxActionResult, SandboxOperationError>;
  readonly removeTeamMember: (
    input: SandboxRemoveTeamMemberInput,
  ) => Effect.Effect<SandboxActionResult, SandboxOperationError>;
}

/**
 * Sandboxes, only ever through an sbxctl control plane (`@t3tools/shared/sandbox`, which the
 * mobile app also runs on its own). This server never runs `sbx` itself.
 */
export class SandboxService extends Context.Service<SandboxService, SandboxServiceShape>()(
  "t3/sandbox/SandboxService",
) {
  static readonly layer = Layer.suspend(() => makeLayer);
}

export const NO_CONTROL_PLANE_MESSAGE =
  "Sandboxes are managed by an sbxctl control plane: set one in Settings → Sandboxes.";

const noControlPlane = new SandboxOperationError({ message: NO_CONTROL_PLANE_MESSAGE });

const NO_SANDBOXES: SandboxStatusResult = {
  available: false,
  sbxPath: null,
  defaultProfile: null,
  profiles: [],
  sandboxes: [],
  error: null,
};

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;

  const requireControlPlane = (controlPlane: SandboxControlPlane | undefined) =>
    controlPlane ? Effect.succeed(controlPlane) : Effect.fail(noControlPlane);

  // Without a control plane there are no sandboxes to show, which is not a failure.
  const status = ({ controlPlane }: SandboxStatusInput) =>
    controlPlane
      ? fromControlPlanePromise(() => ControlPlaneSandboxes.status(controlPlane)).pipe(
          Effect.withSpan("SandboxService.status"),
        )
      : Effect.succeed(NO_SANDBOXES);

  const ensure = (
    input: SandboxEnsureInput,
  ): Stream.Stream<SandboxEnsureEvent, SandboxOperationError> =>
    Stream.callback<SandboxEnsureEvent, SandboxOperationError>((queue) =>
      Effect.gen(function* () {
        const controlPlane = yield* requireControlPlane(input.controlPlane);
        const uuid = yield* random.uuidV4();
        yield* fromControlPlanePromise((signal) =>
          ControlPlaneSandboxes.ensure(controlPlane, input, {
            onEvent: (event) => {
              Queue.offerUnsafe(queue, event);
            },
            signal,
            uuid: () => uuid,
          }),
        );
      }).pipe(
        Effect.withSpan("SandboxService.ensure"),
        Effect.matchCauseEffect({
          onFailure: (cause) => Queue.failCause(queue, cause),
          onSuccess: () => Queue.end(queue).pipe(Effect.asVoid),
        }),
      ),
    );

  const sleep = Effect.fn("SandboxService.sleep")(function* (input: SandboxSleepInput) {
    const controlPlane = yield* requireControlPlane(input.controlPlane);
    return yield* fromControlPlanePromise((signal) =>
      ControlPlaneSandboxes.sleep(controlPlane, input.name, { profile: input.profile, signal }),
    );
  });

  const remove = Effect.fn("SandboxService.remove")(function* (input: SandboxRemoveInput) {
    const controlPlane = yield* requireControlPlane(input.controlPlane);
    // Always forced: the control plane cannot ask, and the person already did.
    return yield* fromControlPlanePromise((signal) =>
      ControlPlaneSandboxes.remove(controlPlane, input.name, true, {
        profile: input.profile,
        signal,
      }),
    );
  });

  const profileSettings = Effect.fn("SandboxService.profileSettings")(function* (
    input: SandboxProfileSettingsInput,
  ) {
    const controlPlane = yield* requireControlPlane(input.controlPlane);
    return yield* fromControlPlanePromise(() =>
      ControlPlaneSandboxes.profileSettings(controlPlane, input.profile),
    );
  });

  const setProfileSetting = Effect.fn("SandboxService.setProfileSetting")(function* (
    input: SandboxSetProfileSettingInput,
  ) {
    const problem = profileSettingNameProblem(input.setting);
    if (problem) return yield* new SandboxOperationError({ message: problem });
    const controlPlane = yield* requireControlPlane(input.controlPlane);
    return yield* fromControlPlanePromise(() =>
      ControlPlaneSandboxes.setProfileSetting(controlPlane, input),
    );
  });

  const createProfile = Effect.fn("SandboxService.createProfile")(function* (
    input: SandboxCreateProfileInput,
  ) {
    const controlPlane = yield* requireControlPlane(input.controlPlane);
    return yield* fromControlPlanePromise(() =>
      ControlPlaneSandboxes.createProfile(controlPlane, input),
    );
  });

  const removeProfile = Effect.fn("SandboxService.removeProfile")(function* (
    input: SandboxRemoveProfileInput,
  ) {
    const controlPlane = yield* requireControlPlane(input.controlPlane);
    return yield* fromControlPlanePromise(() =>
      ControlPlaneSandboxes.removeProfile(controlPlane, input.name),
    );
  });

  const team = Effect.fn("SandboxService.team")(function* (input: SandboxTeamInput) {
    const controlPlane = yield* requireControlPlane(input.controlPlane);
    return yield* fromControlPlanePromise(() => ControlPlaneSandboxes.team(controlPlane));
  });

  const addTeamMember = Effect.fn("SandboxService.addTeamMember")(function* (
    input: SandboxAddTeamMemberInput,
  ) {
    const controlPlane = yield* requireControlPlane(input.controlPlane);
    return yield* fromControlPlanePromise(() =>
      ControlPlaneSandboxes.addTeamMember(controlPlane, input),
    );
  });

  const removeTeamMember = Effect.fn("SandboxService.removeTeamMember")(function* (
    input: SandboxRemoveTeamMemberInput,
  ) {
    const controlPlane = yield* requireControlPlane(input.controlPlane);
    return yield* fromControlPlanePromise(() =>
      ControlPlaneSandboxes.removeTeamMember(controlPlane, input.email),
    );
  });

  return SandboxService.of({
    status,
    ensure,
    sleep,
    remove,
    profileSettings,
    setProfileSetting,
    createProfile,
    removeProfile,
    team,
    addTeamMember,
    removeTeamMember,
  });
});

const makeLayer = Layer.effect(SandboxService, make);
