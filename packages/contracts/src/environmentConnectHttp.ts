// The part of an environment's HTTP API the relay calls. It stays apart from environmentHttp.ts
// because the relay Worker evaluates everything it imports at startup, under a CPU limit.
import * as Schema from "effect/Schema";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import {
  EnvironmentHttpForbiddenError,
  EnvironmentScopeRequiredError,
} from "./environmentHttpErrors.ts";
import {
  RelayCloudEnvironmentHealthRequest,
  RelayCloudMintCredentialRequest,
  RelayEnvironmentHealthResponse,
  RelayEnvironmentMintResponse,
} from "./relay.ts";

export { EnvironmentHttpForbiddenError, EnvironmentScopeRequiredError };

export class EnvironmentHttpBadRequestError extends Schema.TaggedError<EnvironmentHttpBadRequestError>()(
  "EnvironmentHttpBadRequestError",
  {
    message: Schema.String,
  },
  { httpApiStatus: 400 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(EnvironmentHttpBadRequestError)(this, { status: 400 });
  }
}

export class EnvironmentHttpUnauthorizedError extends Schema.TaggedError<EnvironmentHttpUnauthorizedError>()(
  "EnvironmentHttpUnauthorizedError",
  {
    message: Schema.String,
  },
  { httpApiStatus: 401 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(EnvironmentHttpUnauthorizedError)(this, { status: 401 });
  }
}

export class EnvironmentHttpInternalServerError extends Schema.TaggedError<EnvironmentHttpInternalServerError>()(
  "EnvironmentHttpInternalServerError",
  {
    message: Schema.String,
  },
  { httpApiStatus: 500 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(EnvironmentHttpInternalServerError)(this, { status: 500 });
  }
}

export class EnvironmentHttpConflictError extends Schema.TaggedError<EnvironmentHttpConflictError>()(
  "EnvironmentHttpConflictError",
  {
    message: Schema.String,
  },
  { httpApiStatus: 409 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(EnvironmentHttpConflictError)(this, { status: 409 });
  }
}

export const EnvironmentHttpCloudErrors = [
  EnvironmentHttpBadRequestError,
  EnvironmentHttpUnauthorizedError,
  EnvironmentHttpForbiddenError,
  EnvironmentHttpConflictError,
  EnvironmentHttpInternalServerError,
  EnvironmentScopeRequiredError,
] as const;

export const EnvironmentConnectHealthEndpoint = HttpApiEndpoint.post(
  "health",
  "/api/t3-connect/health",
  {
    payload: RelayCloudEnvironmentHealthRequest,
    success: RelayEnvironmentHealthResponse,
    error: EnvironmentHttpCloudErrors,
  },
);

export const EnvironmentConnectMintCredentialEndpoint = HttpApiEndpoint.post(
  "t3MintCredential",
  "/api/t3-connect/mint-credential",
  {
    payload: RelayCloudMintCredentialRequest,
    success: RelayEnvironmentMintResponse,
    error: EnvironmentHttpCloudErrors,
  },
);

/** The client view of those endpoints; servers implement them through `EnvironmentHttpApi`. */
export class EnvironmentConnectHttpClientApi extends HttpApi.make("environment").add(
  HttpApiGroup.make("connect")
    .add(EnvironmentConnectHealthEndpoint)
    .add(EnvironmentConnectMintCredentialEndpoint),
) {}
