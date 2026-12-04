import XCTest
@testable import T3Code

final class SharingTests: XCTestCase {
    func testHostedLinkKeepsSlashesAndSentencePunctuationInsideEachID() {
        let link = ThreadLinks.hosted(environmentID: "local/dev", threadID: "new branch (#1).")
        XCTAssertEqual(link?.absoluteString, "https://app.t3.codes/threads/local%2Fdev/new%20branch%20%28%231%29%2E")
    }

    func testInvitationSurvivesProjectionLagButNotRedemptionReplacementClosureOrExpiry() throws {
        var share: JSON = [
            "id": "one", "host": "example.test", "guestName": .null, "messages": [],
            "createdAt": "2026-01-08T00:00:00Z", "expiresAt": "2026-01-09T00:00:00.000Z"
        ]
        let invite = try XCTUnwrap(GuestInvitation(["url": "https://example.test/guest#example", "share": share]))
        let now = invite.share.created.addingTimeInterval(1)
        XCTAssertTrue(invite.isAvailable(current: nil, updatedAt: invite.share.created.addingTimeInterval(-1), now: now))
        XCTAssertTrue(invite.isAvailable(current: GuestShare(share), updatedAt: now, now: now))
        XCTAssertFalse(invite.isAvailable(current: nil, updatedAt: now, now: now))
        XCTAssertFalse(invite.isAvailable(current: GuestShare(share), updatedAt: now, now: invite.share.expires))
        share["id"] = "two"
        XCTAssertFalse(invite.isAvailable(current: GuestShare(share), updatedAt: now, now: now))
        share["id"] = "one"
        share["guestName"] = "Guest"
        XCTAssertFalse(invite.isAvailable(current: GuestShare(share), updatedAt: now, now: now))
    }

    func testSendingAProposalReferencesTheServerCopyAndQueuesAfterActiveWork() {
        let command = GuestDecision.send.command(threadID: "thread", messageID: "guest-message")
        XCTAssertEqual(command["type"], "message.dispatch")
        XCTAssertEqual(command["guestMessageId"], "guest-message")
        XCTAssertEqual(command["messageId"], command["commandId"])
        XCTAssertNotEqual(command["messageId"], command["guestMessageId"])
        XCTAssertEqual(command["dispatchMode"]["type"], "queue_after_active")
        XCTAssertEqual(command["text"], "")
        XCTAssertEqual(command["attachments"], [])
    }
}
