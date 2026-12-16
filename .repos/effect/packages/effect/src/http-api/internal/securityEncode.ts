import * as HttpClientRequest from "../../http/HttpClientRequest.ts"
import * as Redacted from "../../Redacted.ts"
import type { UnionToIntersection } from "../../Types.ts"
import type * as HttpApiSecurity from "../HttpApiSecurity.ts"

/** @internal */
export const securityEncode = <S extends HttpApiSecurity.HttpApiSecurity>(
  self: HttpClientRequest.HttpClientRequest,
  security: S,
  credential: UnionToIntersection<HttpApiSecurity.HttpApiSecurity.Type<S>>
): HttpClientRequest.HttpClientRequest => {
  switch (security._tag) {
    case "Basic": {
      const { password, username } = credential as HttpApiSecurity.Credentials
      return HttpClientRequest.basicAuth(self, username, password)
    }
    case "Http":
      return HttpClientRequest.setHeader(
        self,
        "authorization",
        `${security.scheme} ${Redacted.value(credential as Redacted.Redacted)}`
      )
    case "ApiKey": {
      const value = credential as Redacted.Redacted<string>
      if (security.in === "header") return HttpClientRequest.setHeader(self, security.key, Redacted.value(value))
      if (security.in === "query") return HttpClientRequest.setUrlParam(self, security.key, value)
      return HttpClientRequest.setHeader(
        self,
        "cookie",
        setCookie(self.headers.cookie, security.key, encodeURIComponent(Redacted.value(value)))
      )
    }
  }
}

const setCookie = (header: string | undefined, name: string, value: string): string => {
  const pairs = (header ?? "").split(";").map((pair) => pair.trim()).filter((pair) =>
    pair !== "" && pair.split("=", 1)[0].trim() !== name
  )
  pairs.push(`${name}=${value}`)
  return pairs.join("; ")
}
