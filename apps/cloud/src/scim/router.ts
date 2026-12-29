import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { requestHeaders } from "../auth/audit.ts";
import * as CloudConfig from "../config.ts";
import { describeService } from "./discovery.ts";
import {
  errorBody,
  isScimError,
  listBody,
  notFound,
  parseBody,
  readFilter,
  readOperations,
  readPage,
  replaceWith,
  SCIM_PATH,
  ScimError,
  scimBaseUrl,
} from "./protocol.ts";
import {
  GROUP_FILTERS,
  type ScimCaller,
  type ScimResource,
  ScimService,
  USER_FILTERS,
} from "./ScimService.ts";

const respond = (
  body: object,
  { status = 200, headers = {} }: { status?: number; headers?: Record<string, string> } = {},
) =>
  HttpServerResponse.jsonUnsafe(body, {
    status,
    contentType: "application/scim+json",
    headers: { "cache-control": "no-store", ...headers },
  });
const refuse = (error: ScimError) =>
  respond(errorBody(error), {
    status: error.status,
    ...(error.status === 401 && { headers: { "www-authenticate": "Bearer" } }),
  });
const created = (resource: ScimResource) =>
  respond(resource, { status: 201, headers: { location: resource.meta.location } });
const NO_CONTENT = HttpServerResponse.empty({ status: 204 });

interface Asked {
  readonly caller: ScimCaller;
  readonly id: string;
  readonly query: URLSearchParams;
  readonly body: Effect.Effect<Readonly<Record<string, unknown>>, ScimError>;
}

/** What the readers in `protocol.ts` throw is an answer. */
const attempt = <A>(read: () => A) =>
  Effect.sync(read).pipe(
    Effect.catchDefect((defect) =>
      isScimError(defect) ? Effect.fail(defect) : Effect.die(defect),
    ),
  );

/**
 * SCIM 2.0 for identity providers. Not in `CabriCodeCloudApi`: its bodies, errors, and content
 * type are the RFC's.
 */
export const layer = HttpRouter.use(
  Effect.fnUntraced(function* (router) {
    const scim = yield* ScimService;
    const { publicOrigin } = yield* CloudConfig.CloudConfig;
    const { serviceProviderConfig, resourceTypes, schemas } = describeService(
      scimBaseUrl(publicOrigin),
    );

    const add = (
      method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "*",
      path: `/${string}`,
      handle: (asked: Asked) => Effect.Effect<HttpServerResponse.HttpServerResponse, ScimError>,
    ) =>
      router.add(
        method,
        `${SCIM_PATH}${path}`,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const [, token = ""] =
            /^Bearer +(\S+) *$/iu.exec(request.headers.authorization ?? "") ?? [];
          const caller = yield* scim.authenticate(token, yield* requestHeaders);
          const { id = "" } = yield* HttpRouter.params;
          const body = request.text.pipe(
            Effect.mapError(({ reason }) =>
              reason._tag === "RequestParseError" && reason.reason === "BodyTooLarge"
                ? new ScimError({ status: 413, detail: "The body is too large." })
                : new ScimError({ status: 400, detail: "The body could not be read." }),
            ),
            Effect.flatMap((text) => attempt(() => parseBody(text))),
          );
          const query = new URLSearchParams(request.url.split("?").slice(1).join("?"));
          return yield* handle({ caller, id, query, body });
        }).pipe(Effect.catchTags({ ScimError: (error) => Effect.succeed(refuse(error)) })),
      );

    const list = (resources: ReadonlyArray<object>) => () =>
      Effect.succeed(
        respond(listBody(resources, { totalResults: resources.length, startIndex: 1 })),
      );
    const find =
      (resources: ReadonlyArray<{ readonly id: string }>, what: string) =>
      ({ id }: Asked) => {
        const found = resources.find((resource) => resource.id === id);
        return found ? Effect.succeed(respond(found)) : Effect.fail(notFound(what));
      };
    yield* add("GET", "/ServiceProviderConfig", () =>
      Effect.succeed(respond(serviceProviderConfig)),
    );
    yield* add("GET", "/ResourceTypes", list(resourceTypes));
    yield* add("GET", "/ResourceTypes/:id", find(resourceTypes, "Resource type"));
    yield* add("GET", "/Schemas", list(schemas));
    yield* add("GET", "/Schemas/:id", find(schemas, "Schema"));

    yield* add("GET", "/Users", ({ caller, query }) =>
      Effect.gen(function* () {
        const input = yield* attempt(() => ({
          page: readPage(query),
          filter: readFilter(query, USER_FILTERS),
        }));
        const { resources, totalResults } = yield* scim.listUsers(caller, input);
        return respond(listBody(resources, { totalResults, startIndex: input.page.startIndex }));
      }),
    );
    yield* add("POST", "/Users", ({ caller, body }) =>
      body.pipe(
        Effect.flatMap((sent) => scim.createUser(caller, replaceWith(sent))),
        Effect.map(created),
      ),
    );
    yield* add("GET", "/Users/:id", ({ caller, id }) =>
      scim.getUser(caller, id).pipe(Effect.map((found) => respond(found))),
    );
    yield* add("PUT", "/Users/:id", ({ caller, id, body }) =>
      body.pipe(
        Effect.flatMap((sent) => scim.updateUser(caller, id, replaceWith(sent))),
        Effect.map((updated) => respond(updated)),
      ),
    );
    yield* add("PATCH", "/Users/:id", ({ caller, id, body }) =>
      body.pipe(
        Effect.flatMap((sent) => attempt(() => readOperations(sent))),
        Effect.flatMap((operations) => scim.updateUser(caller, id, operations)),
        Effect.map((updated) => respond(updated)),
      ),
    );
    yield* add("DELETE", "/Users/:id", ({ caller, id }) =>
      scim.deleteUser(caller, id).pipe(Effect.as(NO_CONTENT)),
    );

    /** Entra ID asks for groups without their members, of whom there can be thousands. */
    const withMembers = (query: URLSearchParams) =>
      !(query.get("excludedAttributes") ?? "")
        .split(",")
        .some((name) => name.trim().toLowerCase() === "members");
    yield* add("GET", "/Groups", ({ caller, query }) =>
      Effect.gen(function* () {
        const input = yield* attempt(() => ({
          page: readPage(query),
          filter: readFilter(query, GROUP_FILTERS),
          withMembers: withMembers(query),
        }));
        const { resources, totalResults } = yield* scim.listGroups(caller, input);
        return respond(listBody(resources, { totalResults, startIndex: input.page.startIndex }));
      }),
    );
    yield* add("POST", "/Groups", ({ caller, body }) =>
      body.pipe(
        Effect.flatMap((sent) => scim.createGroup(caller, replaceWith(sent))),
        Effect.map(created),
      ),
    );
    yield* add("GET", "/Groups/:id", ({ caller, id, query }) =>
      scim
        .getGroup(caller, id, { withMembers: withMembers(query) })
        .pipe(Effect.map((found) => respond(found))),
    );
    yield* add("PUT", "/Groups/:id", ({ caller, id, body }) =>
      body.pipe(
        Effect.flatMap((sent) => scim.updateGroup(caller, id, replaceWith(sent))),
        Effect.map((updated) => respond(updated)),
      ),
    );
    yield* add("PATCH", "/Groups/:id", ({ caller, id, body }) =>
      body.pipe(
        Effect.flatMap((sent) => attempt(() => readOperations(sent))),
        Effect.flatMap((operations) => scim.updateGroup(caller, id, operations)),
        Effect.map((updated) => respond(updated)),
      ),
    );
    yield* add("DELETE", "/Groups/:id", ({ caller, id }) =>
      scim.deleteGroup(caller, id).pipe(Effect.as(NO_CONTENT)),
    );

    yield* add("*", "/*", () => Effect.fail(notFound("Endpoint")));
  }),
);
