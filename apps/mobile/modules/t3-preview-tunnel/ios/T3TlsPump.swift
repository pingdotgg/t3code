import CryptoKit
import Foundation
import OpenSSL

/// A TLS client over bytes the caller carries. Apple's TLS only runs over its own transports, so
/// OpenSSL runs between two memory BIOs: ciphertext in and out is whatever we feed and drain.
/// Not thread-safe; use each pump from one serial context (see T3PumpThread).
final class T3TlsPump {
  struct Output {
    /// Ciphertext for the server, in order.
    var toServer: [Data] = []
    /// Plaintext for the local socket, in order.
    var toApp: [Data] = []
  }

  enum State: Equatable {
    case handshaking
    case open
    /// The server shut TLS down cleanly with close_notify.
    case closed
    case failed(String)
  }

  enum SetupError: Error { case openssl(String) }

  private let pin: String
  private var ctx: OpaquePointer?
  private var ssl: OpaquePointer?
  /// Ciphertext from the server; SSL reads it.
  private let readBio: OpaquePointer
  /// Ciphertext for the server; SSL writes it.
  private let writeBio: OpaquePointer
  /// Plaintext the app wrote; held until the pin has passed, then retried on want-read/write.
  private var pending = Data()
  private(set) var state: State = .handshaking
  /// The server's key failed the pin check, as opposed to any other TLS failure.
  private(set) var pinRejected = false

  /// Trusts only a server whose leaf SubjectPublicKeyInfo hashes to `pin`
  /// (base64url, no padding, of SHA-256). Chain, hostname and expiry are ignored.
  init(pin: String) throws {
    self.pin = pin
    ERR_clear_error()
    guard let ctx = SSL_CTX_new(TLS_client_method()) else { throw SetupError.openssl(Self.lastError()) }
    // OpenSSL-Universal is built without assembly, so AES-GCM runs as table-based C: slow, and
    // not constant-time. ChaCha20-Poly1305 is fast in plain C; the host takes our order.
    // The groups and signatures are the only ones the host has: post-quantum, with no fallback.
    guard SSL_CTX_ctrl(ctx, SSL_CTRL_SET_MIN_PROTO_VERSION, Int(TLS1_3_VERSION), nil) == 1,
      Self.set(ctx, SSL_CTRL_SET_GROUPS_LIST, "X25519MLKEM768"),
      Self.set(ctx, SSL_CTRL_SET_SIGALGS_LIST, "mldsa65"),
      SSL_CTX_set_ciphersuites(
        ctx, "TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:TLS_AES_256_GCM_SHA384") == 1,
      let ssl = SSL_new(ctx)
    else {
      SSL_CTX_free(ctx)
      throw SetupError.openssl(Self.lastError())
    }
    guard let readBio = BIO_new(BIO_s_mem()), let writeBio = BIO_new(BIO_s_mem()) else {
      SSL_free(ssl)
      SSL_CTX_free(ctx)
      throw SetupError.openssl(Self.lastError())
    }
    self.ctx = ctx
    self.ssl = ssl
    self.readBio = readBio
    self.writeBio = writeBio
    // The SSL owns both BIOs from here; SSL_free frees them.
    SSL_set_bio(ssl, readBio, writeBio)
    SSL_set_connect_state(ssl)
    // Our callback replaces OpenSSL's chain check entirely; VERIFY_PEER makes its "no" fatal.
    SSL_set_verify(ssl, SSL_VERIFY_PEER, nil)
    SSL_CTX_set_cert_verify_callback(
      ctx,
      { store, arg in
        guard let store, let arg else { return 0 }
        let pump = Unmanaged<T3TlsPump>.fromOpaque(arg).takeUnretainedValue()
        if T3TlsPump.matches(pin: pump.pin, leaf: X509_STORE_CTX_get0_cert(store)) { return 1 }
        pump.pinRejected = true
        X509_STORE_CTX_set_error(store, X509_V_ERR_CERT_REJECTED)
        return 0
      },
      Unmanaged.passUnretained(self).toOpaque()
    )
  }

  /// `SSL_CTX_set1_groups_list` and `SSL_CTX_set1_sigalgs_list` are macros, which Swift can't call.
  private static func set(_ ctx: OpaquePointer, _ control: Int32, _ list: String) -> Bool {
    var list = Array(list.utf8CString)
    return SSL_CTX_ctrl(ctx, control, 0, &list) == 1
  }

  deinit { finish() }

  /// Starts the handshake; the ClientHello is in `toServer`.
  func start() -> Output {
    var output = Output()
    advance(&output)
    return output
  }

  func receive(ciphertext: Data) -> Output {
    var output = Output()
    guard state == .handshaking || state == .open, !ciphertext.isEmpty else { return output }
    let written = ciphertext.withUnsafeBytes { BIO_write(readBio, $0.baseAddress, Int32($0.count)) }
    guard written == Int32(ciphertext.count) else {
      fail("buffering ciphertext failed", &output)
      return output
    }
    advance(&output)
    return output
  }

  /// Writes made before the handshake finishes wait for it and are dropped if it fails, so no
  /// plaintext is encrypted for a peer whose key has not passed the pin.
  func send(plaintext: Data) -> Output {
    var output = Output()
    guard state == .handshaking || state == .open else { return output }
    pending.append(plaintext)
    advance(&output)
    return output
  }

  /// Sends close_notify. We don't wait for the server's.
  func close() -> Output {
    var output = Output()
    guard state == .open, let ssl else { return output }
    ERR_clear_error()
    _ = SSL_shutdown(ssl)
    state = .closed
    drainWriteBio(&output)
    return output
  }

  /// Frees OpenSSL's state. Safe to call more than once; the pump does nothing afterwards.
  func finish() {
    if let ssl { SSL_free(ssl) }
    if let ctx { SSL_CTX_free(ctx) }
    ssl = nil
    ctx = nil
    pending = Data()
    if state == .handshaking || state == .open { state = .failed("finished") }
  }

  private func advance(_ output: inout Output) {
    guard let ssl else { return }
    if state == .handshaking {
      ERR_clear_error()
      let result = SSL_do_handshake(ssl)
      if result == 1 {
        state = .open
      } else {
        let error = SSL_get_error(ssl, result)
        if error != SSL_ERROR_WANT_READ && error != SSL_ERROR_WANT_WRITE {
          fail(Self.lastError(fallback: "handshake failed (\(error))"), &output)
          return
        }
      }
    }
    if state == .open { readPlaintext(&output) }
    if state == .open { writePending(&output) }
    drainWriteBio(&output)
  }

  private func readPlaintext(_ output: inout Output) {
    guard let ssl else { return }
    var buffer = [UInt8](repeating: 0, count: 16 * 1024)
    while true {
      ERR_clear_error()
      let count = buffer.withUnsafeMutableBytes { SSL_read(ssl, $0.baseAddress, Int32($0.count)) }
      if count > 0 {
        output.toApp.append(Data(buffer[0..<Int(count)]))
        continue
      }
      switch SSL_get_error(ssl, count) {
      case SSL_ERROR_WANT_READ, SSL_ERROR_WANT_WRITE: return
      case SSL_ERROR_ZERO_RETURN:
        state = .closed
        pending = Data()
        return
      case let error: return fail(Self.lastError(fallback: "read failed (\(error))"), &output)
      }
    }
  }

  private func writePending(_ output: inout Output) {
    guard let ssl else { return }
    // removeFirst only moves the slice's start, so without this every later append grows a
    // buffer that still holds all the bytes this connection ever sent.
    defer { if pending.isEmpty { pending = Data() } }
    while !pending.isEmpty {
      ERR_clear_error()
      // A retried SSL_write must repeat the same bytes; `pending` keeps them until accepted.
      let chunk = pending.prefix(64 * 1024)
      let count = chunk.withUnsafeBytes { SSL_write(ssl, $0.baseAddress, Int32($0.count)) }
      if count > 0 {
        pending.removeFirst(Int(count))
        continue
      }
      switch SSL_get_error(ssl, count) {
      case SSL_ERROR_WANT_READ, SSL_ERROR_WANT_WRITE: return
      case let error: return fail(Self.lastError(fallback: "write failed (\(error))"), &output)
      }
    }
  }

  private func drainWriteBio(_ output: inout Output) {
    while BIO_ctrl_pending(writeBio) > 0 {
      var chunk = Data(count: Int(BIO_ctrl_pending(writeBio)))
      let count = chunk.withUnsafeMutableBytes { BIO_read(writeBio, $0.baseAddress, Int32($0.count)) }
      guard count > 0 else { return }
      output.toServer.append(chunk.prefix(Int(count)))
    }
  }

  /// Sends whatever alert OpenSSL queued, then stops for good.
  private func fail(_ reason: String, _ output: inout Output) {
    state = .failed(reason)
    pending = Data()
    if ssl != nil { drainWriteBio(&output) }
  }

  private static func lastError(fallback: String = "unknown OpenSSL error") -> String {
    let code = ERR_get_error()
    guard code != 0 else { return fallback }
    var buffer = [CChar](repeating: 0, count: 256)
    ERR_error_string_n(code, &buffer, buffer.count)
    return String(cString: buffer)
  }

  /// `leaf` is an `X509 *`.
  static func matches(pin: String, leaf: OpaquePointer?) -> Bool {
    guard let leaf, let key = X509_get_X509_PUBKEY(leaf) else { return false }
    let length = i2d_X509_PUBKEY(key, nil)
    guard length > 0 else { return false }
    var spki = [UInt8](repeating: 0, count: Int(length))
    let written = spki.withUnsafeMutableBufferPointer { buffer -> Int32 in
      var cursor = buffer.baseAddress
      return i2d_X509_PUBKEY(key, &cursor)
    }
    guard written == length else { return false }
    return base64url(Data(SHA256.hash(data: spki))) == pin
  }

  static func base64url(_ data: Data) -> String {
    data.base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }
}

/// A serial context for a forwarder's TLS sessions: blocks run in order, never at once.
final class T3PumpThread {
  private let queue: DispatchQueue
  private let lock = NSLock()
  private var stopped = false

  init(name: String) {
    queue = DispatchQueue(label: name, qos: .userInitiated)
  }

  func async(_ block: @escaping () -> Void) {
    lock.lock()
    defer { lock.unlock() }
    guard !stopped else { return }
    queue.async(execute: block)
  }

  /// Runs what is already queued, then takes no more.
  func stop() {
    lock.lock()
    stopped = true
    lock.unlock()
  }
}
