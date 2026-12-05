import Foundation

func check(_ passed: Bool, _ message: String) {
  if !passed {
    FileHandle.standardError.write(Data(("FAILED: " + message + "\n").utf8))
    exit(1)
  }
}

/// A catalog as JS encodes it, so the decoding the early socket depends on is covered too.
func catalog(
  targets: String,
  profiles: String = "[]",
  relayEndpoint: String? = nil,
  disabled: String = "[]"
) -> Catalog {
  let relayTokens = relayEndpoint.map {
    """
    [{"environmentId":"env-1","accountId":"acct","label":"Relay","accessToken":"relay-token",
      "expiresAtEpochMs":4102444800000,"dpopThumbprint":"thumb",
      "endpoint":{"httpBaseUrl":"https://\($0)","wsBaseUrl":"wss://\($0)","providerKind":"cloudflare"}}]
    """
  } ?? "[]"
  let json = """
  {"schemaVersion":1,"targets":\(targets),"profiles":\(profiles),
   "credentials":[{"connectionId":"conn-1","credential":{"_tag":"DpopConnectionCredential",
     "accessToken":"direct-token","expiresAtEpochMs":4102444800000}}],
   "remoteDpopTokens":\(relayTokens),"disabledEnvironmentIds":\(disabled)}
  """
  do {
    return try JSONDecoder().decode(Catalog.self, from: Data(json.utf8))
  } catch {
    check(false, "catalog fixture did not decode: \(error)")
    exit(1)
  }
}

func hint(url: String, store: String = "credentials", key: String = "conn-1") -> LaunchHint {
  LaunchHint(
    url: url,
    protocols: [],
    environmentId: "env-1",
    scheme: "DPoP",
    credential: LaunchHint.Credential(store: store, key: key),
    bootstrapFrames: nil
  )
}

func directProfile(_ host: String, connectionId: String = "conn-1", environmentId: String = "env-1") -> String {
  """
  {"_tag":"BearerConnectionProfile","connectionId":"\(connectionId)","environmentId":"\(environmentId)",
   "label":"Host","httpBaseUrl":"https://\(host)","wsBaseUrl":"wss://\(host)"}
  """
}

let directTarget = #"{"_tag":"BearerConnectionTarget","environmentId":"env-1","label":"Host","connectionId":"conn-1"}"#
let relayTarget = #"{"_tag":"RelayConnectionTarget","environmentId":"env-1","label":"Relay"}"#
let savedHost = hint(url: "wss://host.example/ws?clientId=abc")

// Valid route: the hint dials the address its paired route still has.
let paired = catalog(targets: "[\(directTarget)]", profiles: "[\(directProfile("host.example"))]")
check(T3EarlySocketRoute.isSavedRoute(savedHost, in: paired), "a saved direct route must dial early")
check(
  T3EarlySocketRoute.isSavedRoute(hint(url: "wss://HOST.example:443/ws"), in: paired),
  "host case and the default port must not change the route"
)

// Changed host: the route moved, so the old host must not get the token and proof.
let moved = catalog(targets: "[\(directTarget)]", profiles: "[\(directProfile("new-host.example"))]")
check(!T3EarlySocketRoute.isSavedRoute(savedHost, in: moved), "a hint to the old host must not dial")
check(
  T3EarlySocketRoute.isSavedRoute(hint(url: "wss://new-host.example/ws"), in: moved),
  "a hint to the new host must dial"
)
check(
  !T3EarlySocketRoute.isSavedRoute(hint(url: "wss://host.example:8443/ws"), in: paired),
  "another port on the saved host is another address"
)
check(
  !T3EarlySocketRoute.isSavedRoute(hint(url: "wss://host.example/other"), in: paired),
  "another path on the saved host is another address"
)

// Route gone: the profile outlives its target, or belongs to another environment.
let untargeted = catalog(targets: "[\(relayTarget)]", profiles: "[\(directProfile("host.example"))]")
check(!T3EarlySocketRoute.isSavedRoute(savedHost, in: untargeted), "a removed route must not dial")
let otherEnvironment = catalog(
  targets: "[\(directTarget)]",
  profiles: "[\(directProfile("host.example", environmentId: "env-2"))]"
)
check(
  !T3EarlySocketRoute.isSavedRoute(savedHost, in: otherEnvironment),
  "another environment's route must not confirm this hint"
)
let disabled = catalog(
  targets: "[\(directTarget)]",
  profiles: "[\(directProfile("host.example"))]",
  disabled: #"["env-1"]"#
)
check(!T3EarlySocketRoute.isSavedRoute(savedHost, in: disabled), "a disabled environment must not dial")

// A learned route shares its paired route's credential.
let learnedId = "learned:env-1:https://lan.example@conn-1"
let learnedTarget = #"{"_tag":"BearerConnectionTarget","environmentId":"env-1","label":"LAN","connectionId":"\#(learnedId)"}"#
let learned = catalog(
  targets: "[\(directTarget),\(learnedTarget)]",
  profiles: "[\(directProfile("host.example")),\(directProfile("lan.example", connectionId: learnedId))]"
)
check(
  T3EarlySocketRoute.isSavedRoute(hint(url: "wss://lan.example/ws"), in: learned),
  "a learned route must dial with its shared credential"
)
check(
  !T3EarlySocketRoute.isSavedRoute(hint(url: "wss://lan.example/ws", key: "conn-2"), in: learned),
  "a credential that is not the route's must not dial"
)

// Relay: the token's saved endpoint is the route.
let relayHint = hint(url: "wss://relay-a.example/ws", store: "remoteDpopTokens", key: "env-1")
let relay = catalog(targets: "[\(relayTarget)]", relayEndpoint: "relay-a.example")
check(T3EarlySocketRoute.isSavedRoute(relayHint, in: relay), "the saved relay endpoint must dial early")
let relayMoved = catalog(targets: "[\(relayTarget)]", relayEndpoint: "relay-b.example")
check(!T3EarlySocketRoute.isSavedRoute(relayHint, in: relayMoved), "a moved relay endpoint must not dial")
let relayUnlinked = catalog(targets: "[\(directTarget)]", relayEndpoint: "relay-a.example")
check(
  !T3EarlySocketRoute.isSavedRoute(relayHint, in: relayUnlinked),
  "a relay token without its relay route must not dial"
)
check(
  !T3EarlySocketRoute.isSavedRoute(hint(url: "wss://relay-a.example/ws"), in: relay),
  "a direct credential must not dial the relay endpoint"
)

// A catalog written before profiles could be confirmed has nothing to confirm against.
let noProfiles = try JSONDecoder().decode(
  Catalog.self,
  from: Data(#"{"targets":[\#(directTarget)],"credentials":[],"remoteDpopTokens":[]}"#.utf8)
)
check(!T3EarlySocketRoute.isSavedRoute(savedHost, in: noProfiles), "an unconfirmed route must not dial")

print("early socket route checks passed")
