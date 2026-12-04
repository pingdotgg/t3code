import AVFoundation

// serve-sim sends a big-endian length (including the tag), then one tagged payload.
// An HTTP callback can contain part of a frame or several complete frames.
struct DeviceVideoPackets {
    private var buffer = Data()

    mutating func append(_ bytes: Data, receive: (UInt8, Data) throws -> Void) throws {
        buffer.append(bytes)
        while buffer.count >= 4 {
            let length = Int(buffer.withUnsafeBytes { $0.loadUnaligned(as: UInt32.self).bigEndian })
            guard (1...16 * 1024 * 1024).contains(length) else { throw EnvironmentAuthError.invalidResponse }
            guard buffer.count >= length + 4 else { return }
            let packet = buffer.dropFirst(4).prefix(length)
            try receive(packet[packet.startIndex], packet.dropFirst())
            buffer.removeFirst(4 + length)
        }
    }
}

struct DeviceVideoFormat: Equatable {
    let sps: Data
    let pps: Data

    init(sps: Data, pps: Data) {
        self.sps = sps
        self.pps = pps
    }

    init(configuration: Data) throws {
        var bytes = configuration
        func parameter() throws -> Data {
            guard bytes.count >= 2 else { throw EnvironmentAuthError.invalidResponse }
            let count = Int(bytes.withUnsafeBytes { $0.loadUnaligned(as: UInt16.self).bigEndian })
            bytes.removeFirst(2)
            guard count > 0, bytes.count >= count else { throw EnvironmentAuthError.invalidResponse }
            defer { bytes.removeFirst(count) }
            return bytes.prefix(count)
        }
        guard bytes.count >= 6, bytes.first == 1, bytes.dropFirst(4).first.map({ $0 & 3 }) == 3,
              bytes.dropFirst(5).first.map({ $0 & 31 }) == 1 else { throw EnvironmentAuthError.invalidResponse }
        bytes.removeFirst(6)
        sps = try parameter()
        guard bytes.first == 1 else { throw EnvironmentAuthError.invalidResponse }
        bytes.removeFirst()
        pps = try parameter()
    }
}

// serve-emu sends Annex B, optionally preceded by a 16-byte SEMU header.
// Core Media expects a four-byte length in place of each start code.
struct AndroidVideoFrame {
    var format: DeviceVideoFormat?
    var key = false
    var sample = Data()

    init(_ bytes: Data) {
        let header = bytes.count > 16 && bytes.starts(with: [0x53, 0x45, 0x4d, 0x55, 1])
        let payload = bytes.dropFirst(header ? 16 : 0)
        let marker = Data([0, 0, 1])
        var start = payload.range(of: marker)?.upperBound
        var sps: Data?, pps: Data?
        sample.reserveCapacity(payload.count)
        while let offset = start, offset < payload.endIndex {
            let next = payload.range(of: marker, in: offset..<payload.endIndex)
            var end = next?.lowerBound ?? payload.endIndex
            if next != nil, end > offset, payload[end - 1] == 0 { end -= 1 }
            start = next?.upperBound
            guard end > offset else { continue }
            let unit = payload[offset..<end]
            switch payload[offset] & 0x1f {
            case 7: sps = unit
            case 8: pps = unit
            case 5: key = true; fallthrough
            default:
                withUnsafeBytes(of: UInt32(unit.count).bigEndian) { sample.append(contentsOf: $0) }
                sample.append(unit)
            }
        }
        if let sps, let pps { format = DeviceVideoFormat(sps: Data(sps), pps: Data(pps)) }
    }
}

// Each stream has one serial reader. Only dimension changes need to reach UIKit.
struct DeviceVideoRenderer {
    let renderer: AVSampleBufferVideoRenderer
    private var parameters: DeviceVideoFormat?
    private var format: CMVideoFormatDescription?
    private var waitingForKey = true
    private var size = CGSize.zero
    private var timestamp: Int64 = 0

    init(_ renderer: AVSampleBufferVideoRenderer) { self.renderer = renderer }

    mutating func configure(_ next: DeviceVideoFormat) throws {
        guard next != parameters else { return }
        format = try CMVideoFormatDescription(h264ParameterSets: [next.sps, next.pps], nalUnitHeaderLength: 4)
        parameters = next
        waitingForKey = true
    }

    mutating func display(_ data: Data, key: Bool) throws -> CGSize? {
        guard let format, !data.isEmpty, key || !waitingForKey else { return nil }
        // Dropping a delta corrupts subsequent frames. Reconnect for a fresh keyframe if the decoder falls behind.
        guard renderer.status != .failed, renderer.isReadyForMoreMediaData else { throw EnvironmentAuthError.invalidResponse }
        waitingForKey = false
        let block = try CMBlockBuffer(length: data.count)
        try data.withUnsafeBytes { try block.replaceDataBytes(with: $0) }
        let time = CMTime(value: timestamp, timescale: 60)
        timestamp += 1
        let sample = try CMSampleBuffer(dataBuffer: block, formatDescription: format, numSamples: 1,
                                        sampleTimings: [.init(duration: .invalid, presentationTimeStamp: time,
                                                              decodeTimeStamp: .invalid)], sampleSizes: [data.count])
        sample.sampleAttachments[0][.displayImmediately] = true as CFBoolean
        renderer.enqueue(sample)
        let dimensions = format.presentationDimensions(usePixelAspectRatio: true, useCleanAperture: true)
        guard dimensions != size else { return nil }
        size = dimensions
        return dimensions
    }
}

final class DeviceVideoFeed: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    enum Event {
        case size(CGSize), seed(Data), requiresWebRTC, leaseEnded, failed
    }

    // URLSession invokes these delegates on its serial delegate queue.
    private var packets = DeviceVideoPackets()
    private var video: DeviceVideoRenderer
    private var finished = false
    private let report: @Sendable (Event) -> Void

    init(renderer: AVSampleBufferVideoRenderer, report: @escaping @Sendable (Event) -> Void) {
        video = DeviceVideoRenderer(renderer)
        self.report = report
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void) {
        let code = (response as? HTTPURLResponse)?.statusCode
        if code == 200 { return completionHandler(.allow) }
        finished = true
        report(code == 409 ? .requiresWebRTC : .failed)
        completionHandler(.cancel)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard !finished else { return }
        do {
            try packets.append(data) { tag, payload in
                switch tag {
                case 1: try video.configure(DeviceVideoFormat(configuration: payload))
                case 2, 3:
                    if let size = try video.display(payload, key: tag == 2) { report(.size(size)) }
                case 4: report(.seed(payload))
                case 7: finished = true; report(.leaseEnded)
                default: break
                }
            }
        } catch {
            finished = true
            dataTask.cancel()
            report(.failed)
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if !finished { report(.failed) }
    }
}
