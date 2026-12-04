import XCTest
@testable import T3Code

final class DevicePreviewTests: XCTestCase {
    private let read: Set<String> = ["orchestration:read"]
    private let operate: Set<String> = ["orchestration:read", "orchestration:operate"]

    private func device(_ platform: ThreadDevice.Platform, simlock: Bool = false, physical: Bool = false) -> ThreadDevice {
        ThreadDevice(target: .init(id: .init(host: "host + 1", device: "a/b?x&y"), platform: platform,
                                   simlock: simlock, openedAt: nil), name: "Phone", subtitle: "", physical: physical)
    }

    func testSelectionFollowsThreadAndHostAcrossReopensAndRemovals() throws {
        let first: JSON = ["threadId": "t", "hostId": "one", "deviceId": "same", "platform": "android"]
        var other: JSON = ["threadId": "t", "hostId": "two", "deviceId": "same", "platform": "android", "openedAt": "1"]
        var wire: JSON = [
            "easHosts": [["id": "one", "kind": "eas", "label": "Expo"]],
            "simlockHosts": [["id": "two", "kind": "simlock", "label": "Pool"]],
            "devices": [
                ["hostId": "one", "id": "same", "name": "Pixel"],
                ["hostId": "two", "id": "same", "name": "Tablet", "version": "Android 16"]
            ],
            "sessions": [first, other, ["threadId": "unrelated", "hostId": "one", "deviceId": "x", "platform": "ios"]]
        ]
        let state = try DevicePreviewState(wire, threadID: "t")
        XCTAssertEqual(state.devices.map(\.name), ["Pixel", "Tablet"])
        XCTAssertEqual(state.devices.map(\.subtitle), ["Expo", "Android 16 · Pool"])
        let chosen = try XCTUnwrap(state.devices.last)
        XCTAssertTrue(chosen.target.usesHelper)
        XCTAssertEqual(state.selected(chosen.id), chosen)
        other["openedAt"] = "2"
        wire["sessions"] = [other, first]
        let reopened = try DevicePreviewState(wire, threadID: "t")
        XCTAssertNotEqual(reopened.selected(chosen.id)?.target, chosen.target)
        wire["sessions"] = [first]
        XCTAssertEqual(try DevicePreviewState(wire, threadID: "t").selected(chosen.id)?.name, "Pixel")
        wire["sessions"] = []
        XCTAssertNil(try DevicePreviewState(wire, threadID: "t").selected(chosen.id))
    }

    func testReadOnlyVideoNeverNeedsTheInteractiveAndroidSocket() {
        let android = device(.android)
        XCTAssertNil(android.video(permissions: ["preview:operate"], webRTC: true))
        XCTAssertFalse(android.allowsInput(read))
        XCTAssertEqual(android.video(permissions: read, webRTC: false), .snapshots)
        XCTAssertEqual(android.video(permissions: read, webRTC: true), .peer)
        XCTAssertEqual(android.video(permissions: operate, webRTC: false), .socket)
        XCTAssertEqual(device(.android, simlock: true).video(permissions: read, webRTC: false), .helper)
        XCTAssertEqual(device(.ios).video(permissions: read, webRTC: false), .helper)
        XCTAssertFalse(device(.ios, simlock: true, physical: true).allowsInput(operate))
    }

    func testHubRoutesKeepHostAndDeviceIdentifiersSeparate() {
        let helper = device(.android, simlock: true).target
        XCTAssertEqual(helper.path(.video), "/api/device-hub/vendor/serve-sim/helper/a%2Fb%3Fx%26y/stream.avcc?hostId=host%20%2B%201")
        XCTAssertEqual(helper.path(.socket(video: false)), "/api/device-hub/vendor/serve-sim/helper/ws?device=a%2Fb%3Fx%26y&hostId=host%20%2B%201")
        XCTAssertEqual(device(.android).target.path(.socket(video: false)),
                       "/api/device-hub/vendor/serve-emu/ws?device=a%2Fb%3Fx%26y&hostId=host%20%2B%201&video=0")
    }

    func testHelperWaitsForAdmissionAndHonorsInputLossAndRotation() throws {
        var input = DeviceInput(target: device(.ios).target)
        input.opened()
        var config: JSON = ["width": 400, "height": 800, "orientation": "landscape_left"]
        input.receive(Data([0x82]) + (try JSONEncoder().encode(config)))
        XCTAssertNil(input.press(.home))
        input.receive(Data([0x83]))
        XCTAssertEqual(input.rotation, .left)
        try assertMessage(input.press(.rotate), tag: 7, body: ["orientation": "portrait_upside_down"])
        try assertMessage(input.touch(.end, at: CGPoint(x: -0.3, y: 1.2)), tag: 3, body: ["type": "end", "x": 0, "y": 1])
        XCTAssertNil(input.press(.back))
        config["width"] = 900
        config["inputUnavailable"] = true
        input.receive(Data([0x82]) + (try JSONEncoder().encode(config)))
        input.receive(Data([0x83]))
        XCTAssertEqual(input.rotation, .portrait)
        XCTAssertNil(input.touch(.begin, at: .zero))
        XCTAssertNil(input.press(.switcher))
    }

    func testAndroidInputUsesTheSelectedHostsProtocol() throws {
        var native = DeviceInput(target: device(.android).target)
        native.opened()
        try assertMessage(native.touch(.begin, at: .zero), body: ["type": "touch", "action": "down", "x": 0, "y": 0])
        try assertMessage(native.press(.switcher), body: ["type": "recents"])
        var pool = DeviceInput(target: device(.android, simlock: true).target)
        pool.receive(Data([0x83]))
        try assertMessage(pool.press(.back), tag: 4, body: ["button": "back"])
        try assertMessage(pool.press(.switcher), tag: 4, body: ["button": "app_switcher"])
        XCTAssertNil(pool.press(.rotate))
    }

    private func assertMessage(_ message: URLSessionWebSocketTask.Message?, tag: UInt8? = nil, body: JSON) throws {
        switch try XCTUnwrap(message) {
        case .data(let data):
            XCTAssertEqual(data.first, tag)
            XCTAssertEqual(try JSON(data: data.dropFirst()), body)
        case .string(let text):
            XCTAssertNil(tag)
            XCTAssertEqual(try JSON(data: Data(text.utf8)), body)
        @unknown default: XCTFail()
        }
    }

    func testHelperFramingAcrossHTTPChunksAndMalformedLengths() throws {
        var packets = DeviceVideoPackets()
        var frames: [Data] = []
        let bytes = Data([0, 0, 0, 3, 1, 9, 8, 0, 0, 0, 2, 2, 7, 0, 0, 0, 1, 7])
        for chunk in [bytes.prefix(2), bytes[2..<6], bytes.dropFirst(6)] {
            try packets.append(chunk) { tag, data in frames.append(Data([tag]) + data) }
        }
        XCTAssertEqual(frames, [Data([1, 9, 8]), Data([2, 7]), Data([7])])
        XCTAssertThrowsError(try packets.append(Data(repeating: 255, count: 4)) { _, _ in })
    }

    func testBothH264TransportsProduceTheSameParameterSets() throws {
        let config = Data([1, 66, 0, 30, 255, 225, 0, 2, 0x67, 9, 1, 0, 2, 0x68, 8])
        let expected = try DeviceVideoFormat(configuration: config)
        XCTAssertThrowsError(try DeviceVideoFormat(configuration: config.dropLast()))
        let header = Data([0x53, 0x45, 0x4d, 0x55, 1, 1] + Array(repeating: 0, count: 10))
        let units = Data([0, 0, 1, 0x67, 9, 0, 0, 0, 1, 0x68, 8, 0, 0, 1, 0x65, 7, 6])
        for bytes in [units, header + units] {
            let frame = AndroidVideoFrame(bytes)
            XCTAssertEqual(frame.format, expected)
            XCTAssertTrue(frame.key)
            XCTAssertEqual(frame.sample, Data([0, 0, 0, 3, 0x65, 7, 6]))
        }
    }
}
