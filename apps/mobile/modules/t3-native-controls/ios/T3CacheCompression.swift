import Compression
import Foundation

enum T3CacheCompressionError: Error {
  case invalidHeader
  case compressionFailed
  case decompressionFailed
  case decompressedSizeExceeded
  case invalidUtf8
}

/// Framed native compression for client cache payloads (`T3C` + algorithm byte: `1` = raw deflate, `2` = LZFSE).
enum T3CacheCompression {
  private static let headerMagic: [UInt8] = [0x54, 0x33, 0x43]
  private static let algorithmRawDeflate: UInt8 = 0x01
  private static let algorithmLzfse: UInt8 = 0x02
  private static let maxDecompressedBytes = 16 * 1024 * 1024

  static func compressUtf8(_ text: String) throws -> Data {
    let input = Data(text.utf8)
    guard input.count <= maxDecompressedBytes else {
      throw T3CacheCompressionError.decompressedSizeExceeded
    }
    let compressed = try (input as NSData).compressed(using: .lzfse) as Data
    var framed = Data(capacity: 4 + compressed.count)
    framed.append(contentsOf: headerMagic)
    framed.append(algorithmLzfse)
    framed.append(compressed)
    return framed
  }

  static func decompressUtf8(_ data: Data) throws -> String {
    guard data.count >= 4,
      data[data.startIndex] == headerMagic[0],
      data[data.index(data.startIndex, offsetBy: 1)] == headerMagic[1],
      data[data.index(data.startIndex, offsetBy: 2)] == headerMagic[2]
    else {
      throw T3CacheCompressionError.invalidHeader
    }
    let algorithmByte = data[data.index(data.startIndex, offsetBy: 3)]
    let algorithm: compression_algorithm
    switch algorithmByte {
    case algorithmLzfse:
      algorithm = COMPRESSION_LZFSE
    case algorithmRawDeflate:
      algorithm = COMPRESSION_ZLIB
    default:
      throw T3CacheCompressionError.invalidHeader
    }
    let payload = data.subdata(in: data.index(data.startIndex, offsetBy: 4)..<data.endIndex)
    let decompressed = try streamDecompress(payload, algorithm: algorithm)
    guard let decoded = String(data: decompressed, encoding: .utf8) else {
      throw T3CacheCompressionError.invalidUtf8
    }
    return decoded
  }

  private static func streamDecompress(
    _ payload: Data, algorithm: compression_algorithm
  ) throws -> Data {
    let dummyPointer = UnsafeMutablePointer<UInt8>.allocate(capacity: 1)
    defer { dummyPointer.deallocate() }
    var stream = compression_stream(
      dst_ptr: dummyPointer,
      dst_size: 0,
      src_ptr: dummyPointer,
      src_size: 0,
      state: nil
    )
    guard compression_stream_init(&stream, COMPRESSION_STREAM_DECODE, algorithm) == COMPRESSION_STATUS_OK else {
      throw T3CacheCompressionError.decompressionFailed
    }
    defer { compression_stream_destroy(&stream) }

    let chunkSize = 64 * 1024
    let dstBuffer = UnsafeMutablePointer<UInt8>.allocate(capacity: chunkSize)
    defer { dstBuffer.deallocate() }

    var output = Data()
    try payload.withUnsafeBytes { rawBuffer in
      guard !payload.isEmpty, let base = rawBuffer.bindMemory(to: UInt8.self).baseAddress else {
        throw T3CacheCompressionError.decompressionFailed
      }
      stream.src_ptr = base
      // Compression can consume trailing bytes after the end marker. Offer the final byte
      // separately so an early end cannot be mistaken for a complete record.
      stream.src_size = payload.count - 1
      var final = false

      while true {
        stream.dst_ptr = dstBuffer
        stream.dst_size = chunkSize
        if !final && stream.src_size == 0 {
          stream.src_size = 1
          final = true
        }
        let remaining = stream.src_size
        let flags = final ? Int32(COMPRESSION_STREAM_FINALIZE.rawValue) : 0
        let status = compression_stream_process(&stream, flags)
        let produced = chunkSize - stream.dst_size
        guard output.count + produced <= maxDecompressedBytes else {
          throw T3CacheCompressionError.decompressedSizeExceeded
        }
        output.append(dstBuffer, count: produced)
        switch status {
        case COMPRESSION_STATUS_OK:
          guard produced > 0 || stream.src_size < remaining else {
            throw T3CacheCompressionError.decompressionFailed
          }
        case COMPRESSION_STATUS_END:
          guard final, stream.src_size == 0 else { throw T3CacheCompressionError.decompressionFailed }
          return
        default:
          throw T3CacheCompressionError.decompressionFailed
        }
      }
    }
    return output
  }
}
