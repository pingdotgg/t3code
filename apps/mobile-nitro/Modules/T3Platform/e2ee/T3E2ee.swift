/// What the hybrid target calls. The forwarder and its TLS pump are apps/mobile's, linked, and
/// import OpenSSL, a plain C module, so they build in this target without C++ interop.
public enum T3E2ee {
  public enum Opened {
    case listening(port: Int)
    /// `code` is `ERR_E2EE_KEY_MISMATCH` when the host answered with another key.
    case failed(code: String, detail: String)
  }

  public static func open(tunnelUrl: String, pin: String, deviceSeed: String) async -> Opened {
    await withCheckedContinuation { continuation in
      T3E2eeForwarders.shared.open(tunnelUrl: tunnelUrl, pin: pin, deviceSeed: deviceSeed) { result in
        switch result {
        case .success(let port): continuation.resume(returning: .listening(port: port))
        case .failure(let error):
          continuation.resume(returning: .failed(code: error.code, detail: error.description))
        }
      }
    }
  }

  public static func port(tunnelUrl: String, pin: String) -> Int? {
    T3E2eeForwarders.shared.port(tunnelUrl: tunnelUrl, pin: pin)
  }
}
