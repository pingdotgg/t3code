import { withSpaceActor } from "./Actor.ts";
import {
  SPACE_FORM_LINK_CREDENTIAL_PREFIX,
  SpaceFormLinkId,
  type SpaceFormLink,
  type SpaceFormLinkCreateInput,
  type SpaceFormLinkCreateResult,
  type SpaceFormLinkGetInput,
  type SpaceFormLinkGetResult,
  type SpaceFormLinkStopInput,
} from "@t2code/contracts/spaceFormLink";
import {
  SPACE_PAGE_SHARE_PAGE_PATH,
  SPACE_PAGE_SHARE_TTL_MS,
  SpacePageShareError,
} from "@t2code/contracts/spacePageShare";
import {
  SPACE_PAGE_SHARE_FORM_PARAM,
  type SpaceSharedForm,
  type SpaceSharedFormSubmission,
} from "@t2code/contracts/spacePageShareForm";
import type * as C from "@t2code/contracts/spaces";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import { base64UrlEncode, timingSafeEqualBase64Url } from "../auth/utils.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { CloudManagedEndpointRuntime } from "../cloud/ManagedEndpointRuntime.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  SharedFormRejectedError,
  SpacePageShareAccessError,
  busy,
  databaseFailure,
  inactive,
  unavailable,
} from "./PageShareService.ts";
import { makeRateLimiter } from "./sharedDatabases/FormRateLimit.ts";
import { SIGNING_SECRET_NAME, formLinkSignature } from "./shareSigning.ts";
import * as SpacesService from "./SpacesService.ts";

const LINK_ID_BYTES = 16;
const MAX_CONCURRENT_FORM_REQUESTS = 8;

const linkError = (error: C.SpaceServiceError) =>
  new SpacePageShareError({
    reason:
      error._tag === "SpaceNotFoundError" ||
      error._tag === "SpaceValidationError" ||
      error._tag === "SpacesDisabledError"
        ? "page_unavailable"
        : "failed",
  });

/**
 * A link to one form view. Its credential works only on the form routes, so a holder can fill
 * the form in and can read nothing of the page, its other views or any responses.
 */
export class SpaceFormLinkService extends Context.Service<
  SpaceFormLinkService,
  {
    /** Replaces the form's link, which ends the previous one. */
    readonly create: (
      input: SpaceFormLinkCreateInput,
    ) => Effect.Effect<SpaceFormLinkCreateResult, SpacePageShareError>;
    readonly get: (
      input: SpaceFormLinkGetInput,
    ) => Effect.Effect<SpaceFormLinkGetResult, SpacePageShareError>;
    readonly stop: (input: SpaceFormLinkStopInput) => Effect.Effect<void, SpacePageShareError>;
    /** The form's questions, while the link is live and its form view still is. */
    readonly form: (token: string) => Effect.Effect<SpaceSharedForm, SpacePageShareAccessError>;
    /** One anonymous submission: rate limited per link, validated, and written as one row. */
    readonly submitForm: (
      token: string,
      submission: SpaceSharedFormSubmission,
    ) => Effect.Effect<void, SpacePageShareAccessError | SharedFormRejectedError>;
  }
>()("t2/spaces/FormLinkService/SpaceFormLinkService") {}

const make = Effect.gen(function* () {
  const spaces = yield* SpacesService.SpacesService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const managedEndpoint = yield* CloudManagedEndpointRuntime;
  const random = yield* SecureRandom.SecureRandom;
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const signingKey = yield* Effect.cached(
    secretStore.getOrCreateRandom(SIGNING_SECRET_NAME, 32).pipe(Effect.orDie),
  );
  const permits = yield* Semaphore.make(MAX_CONCURRENT_FORM_REQUESTS);
  const bounded = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    permits
      .withPermitsIfAvailable(1)(effect)
      .pipe(
        Effect.flatMap((result) => (Option.isSome(result) ? Effect.succeed(result.value) : busy)),
      );
  const limiter = makeRateLimiter();

  const connectHostname = managedEndpoint.inspectConnector.pipe(
    Effect.map((facts) => facts?.hostname ?? null),
  );
  const sharingEnabled = serverSettings.getSettings.pipe(
    Effect.map((settings) => settings.spacesPageSharingEnabled),
    Effect.orElseSucceed(() => false),
  );

  const withUrl = Effect.fn("SpaceFormLinkService.withUrl")(function* (link: SpaceFormLink) {
    const key = yield* signingKey;
    const credential = `${SPACE_FORM_LINK_CREDENTIAL_PREFIX}${link.id}.${formLinkSignature(link.id, key)}`;
    return {
      url: `https://${link.host}${SPACE_PAGE_SHARE_PAGE_PATH}?${SPACE_PAGE_SHARE_FORM_PARAM}=1#${credential}`,
      link,
    };
  });

  const verify = Effect.fn("SpaceFormLinkService.verify")(function* (token: string) {
    const [prefix, linkId, tag, extra] = token.split(".");
    if (
      `${prefix}.` !== SPACE_FORM_LINK_CREDENTIAL_PREFIX ||
      !linkId ||
      !tag ||
      extra !== undefined
    )
      return null;
    const key = yield* signingKey;
    return timingSafeEqualBase64Url(tag, formLinkSignature(linkId, key))
      ? SpaceFormLinkId.make(linkId)
      : null;
  });

  const create = Effect.fn("SpaceFormLinkService.create")(function* (
    input: SpaceFormLinkCreateInput,
  ) {
    if (!(yield* sharingEnabled)) return yield* new SpacePageShareError({ reason: "disabled" });
    const host = yield* connectHostname;
    if (host === null) return yield* new SpacePageShareError({ reason: "connect_unavailable" });
    const now = yield* DateTime.now;
    const link = {
      id: SpaceFormLinkId.make(
        base64UrlEncode(yield* random.randomBytes(LINK_ID_BYTES).pipe(Effect.orDie)),
      ),
      ...input,
      host,
      createdAt: DateTime.formatIso(now),
      expiresAt: DateTime.formatIso(DateTime.add(now, { milliseconds: SPACE_PAGE_SHARE_TTL_MS })),
    };
    yield* spaces.replaceFormLink(link).pipe(Effect.mapError(linkError));
    return yield* withUrl(link);
  });

  const get = Effect.fn("SpaceFormLinkService.get")(function* (input: SpaceFormLinkGetInput) {
    const link = yield* spaces.findFormLink(input).pipe(Effect.mapError(linkError));
    return { link: link === null ? null : yield* withUrl(link) };
  });

  const stop = Effect.fn("SpaceFormLinkService.stop")(function* (input: SpaceFormLinkStopInput) {
    yield* spaces.stopFormLink(input).pipe(Effect.mapError(linkError));
  });

  // Checked on every request, so a stopped, replaced or expired link ends at once.
  const authorize = Effect.fn("SpaceFormLinkService.authorize")(function* (token: string) {
    const linkId = yield* verify(token);
    if (linkId === null) return yield* new SpacePageShareAccessError({ reason: "invalid" });
    const link = yield* spaces
      .resolveFormLink(linkId)
      .pipe(Effect.catch((error) => Effect.flatMap(databaseFailure(error), Effect.fail)));
    const now = yield* Clock.currentTimeMillis;
    if (
      link === null ||
      !(yield* sharingEnabled) ||
      now >= Date.parse(link.expiresAt) ||
      (yield* connectHostname) !== link.host
    )
      return yield* inactive;
    return link;
  });

  const form = Effect.fn("SpaceFormLinkService.form")(function* (token: string) {
    const link = yield* authorize(token);
    const described = yield* spaces
      .describeSharedForm({
        rootPageId: link.pageId,
        pageId: link.pageId,
        blockId: link.blockId,
        viewId: link.viewId,
      })
      .pipe(Effect.catch((error) => Effect.flatMap(databaseFailure(error), Effect.fail)));
    return { ...described, blockId: link.blockId };
  }, bounded);

  // Every authorized attempt counts, valid or not, so probing answers costs what submitting does.
  const submitForm = Effect.fn("SpaceFormLinkService.submitForm")(function* (
    token: string,
    submission: SpaceSharedFormSubmission,
  ) {
    const link = yield* authorize(token);
    if (!limiter.admit(link.id, yield* Clock.currentTimeMillis)) return yield* busy;
    if (
      submission.block !== link.blockId ||
      submission.view !== link.viewId ||
      (submission.page !== undefined && submission.page !== link.pageId)
    )
      return yield* unavailable;
    const outcome = yield* spaces
      .submitSharedForm({
        rootPageId: link.pageId,
        pageId: link.pageId,
        blockId: link.blockId,
        viewId: link.viewId,
        shareId: `link:${link.id}`,
        submissionId: submission.submissionId,
        answers: submission.answers,
      })
      .pipe(
        withSpaceActor(null),
        Effect.catch((error) => Effect.flatMap(databaseFailure(error), Effect.fail)),
      );
    if (outcome._tag === "Rejected")
      return yield* new SharedFormRejectedError({
        problem: outcome.problem,
        ...(outcome.propertyId === undefined ? {} : { propertyId: outcome.propertyId }),
      });
  }, bounded);

  return SpaceFormLinkService.of({ create, get, stop, form, submitForm });
});

export const layer = Layer.effect(SpaceFormLinkService, make);
