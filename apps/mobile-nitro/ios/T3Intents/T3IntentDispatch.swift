import Foundation

/// Hands an intent to the app's JS runtime and waits for its answer.
///
/// Intents never go through the public URL scheme: any web page can open `t3nitro://`, and these
/// send prompts and run tasks. The app installs `handler` at launch; extensions leave it nil.
nonisolated enum T3IntentDispatch {
  nonisolated(unsafe) static var handler: (@Sendable (String) async throws -> String)?

  struct Reply: Decodable {
    var ok: Bool
    var message: String?
  }

  static func perform(_ request: [String: String]) async throws -> String? {
    guard let handler else { throw T3IntentError.appUnavailable }
    let data = try JSONSerialization.data(withJSONObject: request)
    let replyJSON = try await handler(String(decoding: data, as: UTF8.self))
    guard let reply = try? JSONDecoder().decode(Reply.self, from: Data(replyJSON.utf8)) else {
      throw T3IntentError.failed(nil)
    }
    guard reply.ok else { throw T3IntentError.failed(reply.message) }
    return reply.message
  }
}

nonisolated enum T3IntentError: Error, CustomLocalizedStringResourceConvertible {
  case appUnavailable
  case timedOut
  case failed(String?)

  var localizedStringResource: LocalizedStringResource {
    switch self {
    case .appUnavailable: "Open base-layer and try again."
    case .timedOut: "base-layer didn't answer in time. Check that your environment is connected."
    case .failed(let message?): "\(message)"
    case .failed(nil): "base-layer couldn't do that."
    }
  }
}
