import { Context, type Effect, hole, type Layer, type Redacted, Schema } from "effect"
import type { HttpClientRequest } from "effect/http"
import {
  HttpApiClient,
  HttpApiEndpoint,
  HttpApiError,
  HttpApiMiddleware,
  HttpApiSchema,
  HttpApiSecurity
} from "effect/http-api"
import { describe, expect, it } from "tstyche"

describe("HttpApiMiddleware", () => {
  describe("Service", () => {
    it("defaults error services to never", () => {
      class M extends HttpApiMiddleware.Service<M>()("Http/Logger") {}

      expect<HttpApiMiddleware.ErrorServicesEncode<M>>().type.toBe<never>()
      expect<HttpApiMiddleware.ErrorServicesDecode<M>>().type.toBe<never>()
    })

    it("derives endpoint errors from an error schema", () => {
      class M extends HttpApiMiddleware.Service<M>()("Http/Logger", {
        error: Schema.String
      }) {}
      const endpoint = HttpApiEndpoint.get("a", "/a", {
        success: Schema.String
      }).middleware(M)
      expect(M.error).type.toBe<ReadonlySet<Schema.Top>>()
      expect<HttpApiEndpoint.MiddlewareError<typeof endpoint>>().type.toBe<string>()
      expect(M.security).type.toBe<never>()
    })

    it("preserves error services for status annotations used with pipe", () => {
      class NotFound extends Schema.TaggedError<NotFound>()("NotFound", {}) {}
      class M extends HttpApiMiddleware.Service<M>()("Http/Logger", {
        error: NotFound.pipe(HttpApiSchema.status(404))
      }) {}

      expect<HttpApiMiddleware.ErrorServicesEncode<M>>().type.toBe<never>()
      expect<HttpApiMiddleware.ErrorServicesDecode<M>>().type.toBe<never>()
    })

    it("tracks security without adding middleware errors", () => {
      class M extends HttpApiMiddleware.Service<M>()("M", {
        security: {
          cookie: HttpApiSecurity.apiKey({
            in: "cookie",
            key: "token"
          })
        }
      }) {}
      const endpoint = HttpApiEndpoint.get("a", "/a", {
        success: Schema.String
      }).middleware(M)
      expect(M.error).type.toBe<ReadonlySet<Schema.Top>>()
      expect<HttpApiEndpoint.MiddlewareError<typeof endpoint>>().type.toBe<never>()
      expect(M.security).type.toBe<{ readonly cookie: HttpApiSecurity.ApiKey }>()
    })

    it("tracks error and security metadata together", () => {
      class M extends HttpApiMiddleware.Service<M>()("Http/Logger", {
        error: Schema.String,
        security: {
          cookie: HttpApiSecurity.apiKey({
            in: "cookie",
            key: "token"
          })
        }
      }) {}
      const endpoint = HttpApiEndpoint.get("a", "/a", {
        success: Schema.String
      }).middleware(M)
      expect(M.error).type.toBe<ReadonlySet<Schema.Top>>()
      expect<HttpApiEndpoint.MiddlewareError<typeof endpoint>>().type.toBe<string>()
      expect(M.security).type.toBe<{ readonly cookie: HttpApiSecurity.ApiKey }>()
    })

    it("derives an endpoint error union from an error schema array", () => {
      class M extends HttpApiMiddleware.Service<M>()("Http/Auth", {
        error: [HttpApiError.UnauthorizedNoContent, HttpApiError.ForbiddenNoContent]
      }) {}
      const endpoint = HttpApiEndpoint.get("a", "/a", {
        success: Schema.String
      }).middleware(M)
      expect(M.error).type.toBe<ReadonlySet<Schema.Top>>()
      expect<HttpApiEndpoint.MiddlewareError<typeof endpoint>>().type.toBe<
        HttpApiError.Unauthorized | HttpApiError.Forbidden
      >()
    })

    it("tracks endpoint middleware services", () => {
      class Token extends Context.Service<Token, {
        readonly token: string
      }>()("Token") {}

      class CurrentUser extends Context.Service<CurrentUser, {
        readonly userId: string
      }>()("CurrentUser") {}

      class NeedsUser extends HttpApiMiddleware.Service<NeedsUser, {
        requires: CurrentUser
      }>()("NeedsUser") {}

      class Auth extends HttpApiMiddleware.Service<Auth, {
        requires: Token
        provides: CurrentUser
      }>()("Auth") {}

      const endpoint = HttpApiEndpoint.get("a", "/a", {
        success: Schema.String
      })

      const needsUser = endpoint.middleware(NeedsUser)
      const authenticated = needsUser.middleware(Auth)

      expect<HttpApiEndpoint.Middleware<typeof needsUser>>().type.toBe<NeedsUser>()
      expect<HttpApiEndpoint.Middleware<typeof authenticated>>().type.toBe<NeedsUser | Auth>()
      expect<HttpApiEndpoint.MiddlewareServices<typeof needsUser>>().type.toBe<CurrentUser>()
      expect<HttpApiEndpoint.MiddlewareServices<typeof authenticated>>().type.toBe<Token>()
    })
  })

  describe("layerClientSecurity", () => {
    it("types the credential effect from the selected scheme", () => {
      class ClientFailure extends Schema.TaggedError<ClientFailure>()("ClientFailure", {}) {}
      class TokenStore extends Context.Service<TokenStore, string>()("TokenStore") {}

      class Auth extends HttpApiMiddleware.Service<Auth, {
        clientError: ClientFailure
      }>()("Auth", {
        security: {
          apiKey: HttpApiSecurity.apiKey({ key: "x-api-key" }),
          basic: HttpApiSecurity.basic
        }
      }) {}

      const token = hole<Effect.Effect<Redacted.Redacted, ClientFailure, TokenStore>>()

      expect(HttpApiMiddleware.layerClientSecurity(Auth, "apiKey", token)).type.toBe<
        Layer.Layer<HttpApiMiddleware.ForClient<Auth>, never, TokenStore>
      >()
      expect(HttpApiMiddleware.layerClientSecurity).type.not.toBeCallableWith(
        Auth,
        "apiKey",
        hole<Effect.Effect<Redacted.Redacted, string>>()
      )
      // A union of schemes requires a credential that fits every candidate.
      const key = hole<"apiKey" | "basic">()
      expect(HttpApiMiddleware.layerClientSecurity).type.not.toBeCallableWith(Auth, key, token)
      expect(HttpApiClient.securityEncode).type.not.toBeCallableWith(
        hole<HttpClientRequest.HttpClientRequest>(),
        Auth.security[key],
        hole<Redacted.Redacted>()
      )
    })
  })
})
