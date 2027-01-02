internal import Foundation
internal import Network

/// Defined next to the encrypted forwarder in apps/mobile, whose file needs OpenSSL. The linked
/// T3SocksListener calls it by this name.
func makeLoopbackListener(port: UInt16?) -> NWListener? {
  let parameters = NWParameters.tcp
  parameters.allowLocalEndpointReuse = true
  parameters.requiredLocalEndpoint = .hostPort(
    host: "127.0.0.1", port: port.flatMap(NWEndpoint.Port.init(rawValue:)) ?? .any
  )
  return try? NWListener(using: parameters)
}
