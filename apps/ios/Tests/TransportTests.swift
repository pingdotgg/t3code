import XCTest
@testable import T3Code

final class TransportTests: XCTestCase {
    func testSplitFramesAndBatchedMessages() throws {
        var frames = RPCFrames()
        XCTAssertTrue(try frames.decode(.string("\u{1e}[{\"text\":\"🛠")).isEmpty)
        XCTAssertTrue(try frames.decode(.string("\u{1e} café\"},")).isEmpty)
        XCTAssertEqual(try frames.decode(.string("{\"n\":2}]")), [["text": "🛠 café"], ["n": 2]])
        XCTAssertEqual(try frames.decode(.data(Data(#"{"_tag":"Pong"}"#.utf8))), [["_tag": "Pong"]])
    }

    func testResumeUsesTheQueuedCursorAndIgnoresEnrichment() async throws {
        let (stream, output) = AsyncThrowingStream<RPCRequest.Delivery, Error>.makeStream()
        var shell = RPCRequest(id: 1, method: "orchestration.subscribeShell", payload: [:], isStream: true, results: output)
        shell.enqueue([
            ["kind": "snapshot", "snapshot": ["snapshotSequence": 50]],
            ["kind": "thread.updated", "sequence": 51],
            ["kind": "snapshot", "snapshot": ["snapshotSequence": 40], "resolvedRepositoryIdentityRoots": []],
        ], socketID: 1)
        XCTAssertEqual(shell.envelope["payload"], ["afterSequence": 51])
        XCTAssertTrue(shell.canResume)
        // A delayed marker on the old connection must not enable Send on its replacement.
        shell.enqueue([["kind": "synchronized"]], socketID: 1)
        shell.enqueue([["kind": "synchronized"]], socketID: 2)

        var thread = RPCRequest(
            id: 2, method: "orchestration.subscribeThread", payload: ["threadId": "t"], isStream: true, results: output
        )
        thread.enqueue([["kind": "snapshot", "snapshotSequence": 13], ["kind": "synchronized"]], socketID: 1)
        XCTAssertEqual(thread.envelope["payload"], ["threadId": "t", "afterSequence": 13])

        output.finish()
        var consumed = 0
        var boundaries: [Int] = []
        var synchronized: [Int] = []
        for try await item in stream {
            switch item {
            case .value(let value, let socket):
                consumed += 1
                if value["kind"] == "synchronized" { synchronized.append(socket) }
            case .endOfChunk: boundaries.append(consumed)
            case .reply: XCTFail("Unexpected reply in a stream")
            }
        }
        XCTAssertEqual(boundaries, [3, 4, 5, 7])
        XCTAssertEqual(synchronized, [1, 2, 1])
    }

    func testCommandsCannotReplayEvenWhenTheyStreamProgress() {
        let (_, output) = AsyncThrowingStream<RPCRequest.Delivery, Error>.makeStream()
        let git = RPCRequest(id: 1, method: "git.runStackedAction", payload: [:], isStream: true, results: output)
        XCTAssertFalse(git.canResume)
        let dispatch = RPCRequest(id: 2, method: "orchestration.dispatchCommand", payload: [:], isStream: false, results: output)
        XCTAssertFalse(dispatch.canResume)
    }

    func testReconnectingBeforeTheFirstTerminalSnapshotCannotLaunchAnotherShell() async {
        let (_, output) = AsyncThrowingStream<RPCRequest.Delivery, Error>.makeStream()
        let launch: JSON = ["threadId": "t", "terminalId": "term-1", "maxHistoryBytes": 524288,
                            "cwd": "/repo", "restartIfNotRunning": true, "env": ["MODE": "test"]]
        var request = RPCRequest(id: 1, method: "terminal.attach", payload: launch, isStream: true, results: output)
        let (outgoing, outbox) = AsyncStream<JSON>.makeStream()
        request.send(to: outbox)
        request.send(to: outbox)
        outbox.finish()
        var payloads: [JSON] = []
        for await message in outgoing { payloads.append(message["payload"]) }
        XCTAssertEqual(payloads, [launch, ["threadId": "t", "terminalId": "term-1", "maxHistoryBytes": 524288, "resume": true]])
    }

    func testTypedFailureIncludesTheServerMessage() async throws {
        let (stream, output) = AsyncThrowingStream<RPCRequest.Delivery, Error>.makeStream()
        let call = RPCRequest(id: 3, method: "server.probe", payload: [:], isStream: false, results: output)
        let detail: JSON = ["_tag": "EnvironmentAuthorizationError", "message": "Access denied."]
        call.finish(["_tag": "Failure", "cause": [["_tag": "Fail", "error": detail]]],
                    origin: try PairingLink.address("example.invalid"))
        do {
            for try await _ in stream {}
            XCTFail("Expected the RPC to fail.")
        } catch let error as RPCError {
            XCTAssertEqual(error.message, "Access denied.")
            XCTAssertEqual(error.detail, detail)
        }
    }

    func testSignedURLStaysWithTheSocketThatIssuedIt() async throws {
        let (stream, output) = AsyncThrowingStream<RPCRequest.Delivery, Error>.makeStream()
        let call = RPCRequest(id: 1, method: "assets.createUrl", payload: [:], isStream: false, results: output)
        let moved = try PairingLink.address("wss://new.example:47326/ws?wsTicket=private")
        let path = "/api/assets/signature/a%20file?key=%2B"
        call.finish(["_tag": "Success", "value": ["relativeUrl": .string(path)]], origin: moved)
        var iterator = stream.makeAsyncIterator()
        guard case .reply(let reply) = try await iterator.next() else { return XCTFail("Missing reply") }
        XCTAssertEqual(try reply.signedURL(under: "/api/assets/").absoluteString, "https://new.example:47326" + path)
        XCTAssertThrowsError(try reply.signedURL(under: "/api/attachments/upload/"))
        let foreign = RPCReply(value: ["relativeUrl": "//old.example/api/assets/key"], origin: moved)
        XCTAssertThrowsError(try foreign.signedURL(under: "/api/assets/"))
    }

    func testIsolatedServerRoundTrip() async throws {
        let link = ProcessInfo.processInfo.environment["T3_IOS_TEST_PAIRING_URL"] ?? ""
        try XCTSkipIf(link.isEmpty, "Supply a fresh pairing link for an isolated development server.")
        let target = try PairingLink(link)
        guard ["localhost", "127.0.0.1", "[::1]"].contains(target.baseURL.host) else {
            return XCTFail("Use a loopback development server.")
        }
        let auth = EnvironmentAuth.shared
        let existing = try await auth.saved()
        try XCTSkipUnless(existing.isEmpty, "Use a simulator with no saved environments.")
        let environment = try await auth.pair(link)
        let rpc = RPCClient(environmentID: environment.id)
        addTeardownBlock {
            await rpc.close()
            try await auth.remove(environment.id)
        }
        let probe = try await rpc.call("server.probe")
        XCTAssertNotNil(probe.object)

        let shell = try await rpc.stream("orchestration.subscribeShell", ["requestCompletionMarker": true])
        var sawSnapshot = false
        for try await item in shell {
            if item["kind"] == "snapshot" {
                XCTAssertNotNil(item["snapshot"]["projects"].array)
                sawSnapshot = true
            }
            if item["kind"] == "synchronized" {
                XCTAssertTrue(sawSnapshot)
                return
            }
        }
        XCTFail("The shell ended before synchronization.")
    }
}
