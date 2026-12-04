import XCTest
@testable import T3Code

final class MessageSenderTests: XCTestCase {
    func testGuestDisplaysTheirOwnWordsAndKeepsTheOriginalForTheServer() throws {
        let row: JSON = [
            "id": "item", "type": "user_message", "createdBy": "user",
            "text": "Message from guest Sam, sent by the owner:\n\nWhy?",
            "context": ["guest": ["name": "Sam", "text": "Why?"]]
        ]
        let item = try XCTUnwrap(TimelineItem(wire: row))
        XCTAssertEqual(item.sender, .guest("Sam"))
        XCTAssertEqual(item.text, "Why?")
        XCTAssertEqual(item.raw, row)
    }

    func testLinkedSourceTakesPrecedenceAndNeverOpensAnUnscopedThread() throws {
        var row: JSON = [
            "id": "item", "type": "user_message", "createdBy": "agent", "creationSource": "mcp",
            "senderThreadId": "local", "linkedSender": ["environmentId": "remote", "threadId": "source", "title": "Review"]
        ]
        let sender = try XCTUnwrap(TimelineItem(wire: row)?.sender)
        XCTAssertEqual(sender.source, .linked(environment: "remote", thread: "source", label: "Review"))
        XCTAssertEqual(sender.header().title, "Review")
        XCTAssertEqual(sender.header(threadTitle: " Renamed ").title, "Renamed")

        row["linkedSender"] = ["threadId": "source"]
        XCTAssertNil(TimelineItem(wire: row)?.sender?.source)
        row["linkedSender"] = .null
        XCTAssertEqual(TimelineItem(wire: row)?.sender?.source, .local("local"))
        row["creationSource"] = "server"
        XCTAssertEqual(TimelineItem(wire: row)?.sender, .t3Code)
        row["scheduledTaskId"] = "daily"
        XCTAssertEqual(TimelineItem(wire: row)?.sender, .automation(taskID: "daily", title: nil))
    }

    func testOnlyConfirmedLegacyTasksLoseTheSchedulePrefix() throws {
        let text = "[Triggered by schedule task: Daily audit]\r\n\r\nCheck for crashes.\n"
        var row: JSON = ["id": "item", "type": "user_message", "createdBy": "user", "text": .string(text)]
        let own = try XCTUnwrap(TimelineItem(wire: row))
        XCTAssertNil(own.sender)
        XCTAssertEqual(own.text, text)

        row["messageId"] = "scheduled-task-message:task:daily:1788661140000:manual"
        let task = try XCTUnwrap(TimelineItem(wire: row))
        XCTAssertEqual(task.sender, .automation(taskID: "task:daily", title: "Daily audit"))
        XCTAssertEqual(task.text, "Check for crashes.\n")

        row["messageId"] = .null
        row["createdBy"] = "agent"
        XCTAssertEqual(TimelineItem(wire: row)?.sender, .automation(taskID: nil, title: "Daily audit"))
        row["type"] = "assistant_message"
        let reply = try XCTUnwrap(TimelineItem(wire: row))
        XCTAssertNil(reply.sender)
        XCTAssertEqual(reply.text, text)
    }
}
