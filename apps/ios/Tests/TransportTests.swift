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

        var thread = RPCRequest(
            id: 2, method: "orchestration.subscribeThread", payload: ["threadId": "t"], isStream: true, results: output
        )
        thread.enqueue([["kind": "snapshot", "snapshotSequence": 13], ["kind": "synchronized"]], socketID: 1)
        XCTAssertEqual(thread.envelope["payload"], ["threadId": "t", "afterSequence": 13])

        output.finish()
        var consumed = 0
        var boundaries: [Int] = []
        for try await item in stream {
            switch item {
            case .value: consumed += 1
            case .endOfChunk: boundaries.append(consumed)
            }
        }
        XCTAssertEqual(boundaries, [3, 5])
    }

    func testCommandsCannotReplayEvenWhenTheyStreamProgress() {
        let (_, output) = AsyncThrowingStream<RPCRequest.Delivery, Error>.makeStream()
        let git = RPCRequest(id: 1, method: "git.runStackedAction", payload: [:], isStream: true, results: output)
        XCTAssertFalse(git.canResume)
        let dispatch = RPCRequest(id: 2, method: "orchestration.dispatchCommand", payload: [:], isStream: false, results: output)
        XCTAssertFalse(dispatch.canResume)
    }

    func testTypedFailureIncludesTheServerMessage() async throws {
        let (stream, output) = AsyncThrowingStream<RPCRequest.Delivery, Error>.makeStream()
        let call = RPCRequest(id: 3, method: "server.probe", payload: [:], isStream: false, results: output)
        let detail: JSON = ["_tag": "EnvironmentAuthorizationError", "message": "Access denied."]
        call.finish(["_tag": "Failure", "cause": [["_tag": "Fail", "error": detail]]])
        do {
            for try await _ in stream {}
            XCTFail("Expected the RPC to fail.")
        } catch let error as RPCError {
            XCTAssertEqual(error.message, "Access denied.")
            XCTAssertEqual(error.detail, detail)
        }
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
