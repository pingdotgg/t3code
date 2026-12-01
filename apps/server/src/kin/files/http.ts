import {
  AuthKinChatScope,
  KIN_FILES_ROUTE,
  KinOrgId,
  sessionGrantsScope,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import { downloadContentDisposition } from "../../http.ts";
import { requestUrl } from "../../requestUrl.ts";
import type { PersonIdentity } from "../chat/KinIdentity.ts";
import { KinIdentity } from "../chat/KinIdentity.ts";
import { KinServer } from "../KinServer.ts";
import { ownTapOf } from "./rpcHandlers.ts";
import { KinFiles } from "./KinFiles.ts";

const missing = () =>
  HttpServerResponse.empty({ status: 404, headers: { "cache-control": "no-store" } });

/**
 * How a file's bytes go out: always a download, of a type no browser runs or sniffs, never
 * cached, so nothing in a file can act in Kin's page.
 */
export const fileHeaders = (name: string) => ({
  "content-type": "application/octet-stream",
  "content-disposition": downloadContentDisposition(name),
  "x-content-type-options": "nosniff",
  "content-security-policy": "sandbox; default-src 'none'",
  "cache-control": "private, no-store",
  "referrer-policy": "no-referrer",
});

/**
 * The file for the person making this request, checked as they stand now. The request carries
 * its own session (a cookie, or the device's token): there is no link to pass on. A session
 * without Kin's chat grant, or with no person in the company, gets nothing.
 */
export const fileForRequester = Effect.fn("KinFiles.http.fileFor")(function* (
  files: KinFiles["Service"],
  session: AuthenticatedSession,
  people: ReadonlyArray<PersonIdentity>,
  orgId: KinOrgId,
  fileId: string,
) {
  if (!sessionGrantsScope({ authenticated: true, scopes: session.scopes }, AuthKinChatScope))
    return undefined;
  const person = people.find((candidate) => candidate.orgId === orgId);
  if (person === undefined) return undefined;
  const ownTap = yield* ownTapOf(session, orgId, person.personId);
  return yield* files.bytesFor(
    orgId,
    { _tag: "person", personId: person.personId, ownTap },
    fileId,
  );
});

export const layer = HttpRouter.add(
  "GET",
  `${KIN_FILES_ROUTE}/*`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    if (Option.isNone(url)) return missing();
    const [org, fileId, ...rest] = url.value.pathname
      .slice(`${KIN_FILES_ROUTE}/`.length)
      .split("/");
    if (org === undefined || fileId === undefined || rest.length > 0) return missing();
    const session = yield* (yield* EnvironmentAuth.EnvironmentAuth)
      .authenticateHttpRequest(request)
      .pipe(Effect.option);
    if (Option.isNone(session)) return missing();
    const kin = yield* KinServer;
    if (Option.isNone(kin.services)) return missing();
    const services = kin.services.value;
    const file = yield* Effect.gen(function* () {
      const people = yield* Context.get(services, KinIdentity).resolve(session.value);
      return yield* fileForRequester(
        Context.get(services, KinFiles),
        session.value,
        people,
        KinOrgId.make(decodeURIComponent(org)),
        fileId,
      );
    }).pipe(Effect.provideContext(services), Effect.option);
    if (Option.isNone(file) || file.value === undefined) return missing();
    return yield* HttpServerResponse.file(file.value.path, {
      headers: fileHeaders(file.value.name),
    });
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Kin Files download refused.", cause).pipe(Effect.as(missing())),
    ),
  ),
);
