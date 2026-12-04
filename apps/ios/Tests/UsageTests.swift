import XCTest
import UIKit
@testable import T3Code

final class UsageTests: XCTestCase {
    @MainActor
    func testClearButtonRestoresTheWholeRangeAfterScrubbing() async {
        let window = UsageWindow(days: 1)
        let usage = TokenUsage(["buckets": [
            ["provider": "codex", "model": "a", "hourStart": .string(window.periods[0].key),
             "day": "2026-10-01", "totals": ["outputTokens": 9]]
        ]])
        let overview = UsageOverview()
        var selections: [Int?] = []
        overview.onSelection = { selections.append($0) }
        overview.configure(usage, window: window, metric: .tokens, selected: nil)
        let range = overview.chart.accessibilityValue
        overview.chart.selectPeriod(1, finished: false)
        overview.chart.selectPeriod(0)
        XCTAssertTrue(overview.clear.isEnabled)
        overview.clear.sendActions(for: .touchUpInside)
        XCTAssertNil(overview.chart.selected)
        XCTAssertFalse(overview.clear.isEnabled)
        XCTAssertEqual(overview.chart.accessibilityValue, range)
        XCTAssertEqual(selections, [0, nil])
    }

    @MainActor
    func testVoiceOverCanInspectAGapAndRestoreTheRange() async {
        let window = UsageWindow(days: 7)
        let usage = TokenUsage(["buckets": [
            ["provider": "codex", "model": "a", "day": .string(window.periods[0].key), "totals": ["outputTokens": 9]]
        ]])
        let overview = UsageOverview()
        var selections: [Int?] = []
        overview.onSelection = { selections.append($0) }
        overview.configure(usage, window: window, metric: .tokens, selected: nil)
        let chart = overview.chart
        let range = chart.accessibilityValue
        chart.accessibilityIncrement()
        chart.accessibilityIncrement()
        XCTAssertTrue(chart.accessibilityValue?.contains(window.periods[1].label) == true)
        XCTAssertTrue(chart.accessibilityValue?.contains(TokenUsage.Total().tokenCount) == true)
        XCTAssertTrue(chart.accessibilityActivate())
        XCTAssertEqual(chart.accessibilityValue, range)
        XCTAssertEqual(selections, [0, 1, nil])
    }

    func testRollingHoursKeepBothOccurrencesOfTheSameLocalTime() throws {
        let zone = try XCTUnwrap(TimeZone(identifier: "America/Los_Angeles"))
        let now = try Date.ISO8601FormatStyle().parse("2026-11-01T10:37:42Z")
        let window = UsageWindow(days: 1, now: now, timeZone: zone)
        XCTAssertEqual(window.request["sinceTime"], "2026-10-31T10:37:00.000Z")
        XCTAssertEqual(window.request["untilTime"], "2026-11-01T10:37:00.000Z")
        XCTAssertEqual(window.request["sinceDay"], "2026-10-31")
        XCTAssertEqual(window.request["untilDay"], "2026-11-01")
        XCTAssertEqual(window.periods.count, 24)
        XCTAssertEqual(window.periods[22].key, "2026-11-01T08:37:00.000Z")
        XCTAssertEqual(window.periods[23].key, "2026-11-01T09:37:00.000Z")
        XCTAssertNotEqual(window.periods[22].label, window.periods[23].label)

        let week = UsageWindow(days: 7, now: now, timeZone: zone)
        XCTAssertEqual(week.periods.map(\.key), ["2026-10-26", "2026-10-27", "2026-10-28", "2026-10-29",
                                                "2026-10-30", "2026-10-31", "2026-11-01"])
    }

    func testFilteringAndRankingKeepUnknownPricesSeparateFromFreeUsage() throws {
        let summary: JSON = [
            "accessRequests": [["instanceId": "pending"]],
            "sources": [
                ["fingerprint": ["provider": "codex"], "distinctSessions": 1],
                ["fingerprint": ["provider": "claude"], "distinctSessions": 2]
            ],
            "buckets": [
                ["provider": "codex", "model": "shared", "day": "2026-10-01", "sessions": 1,
                 "records": 3, "unpricedRecords": 1, "costUsd": 4, "totals": ["outputTokens": 5]],
                ["provider": "codex", "model": "free", "day": "2026-10-03", "sessions": 1,
                 "records": 1, "unpricedRecords": 0, "costUsd": 0, "totals": ["outputTokens": 3]],
                ["provider": "claude", "model": "shared", "day": "2026-10-01",
                 "records": 2, "unpricedRecords": 2, "costUsd": 0, "totals": ["outputTokens": 50]]
            ]
        ]
        let all = TokenUsage(summary)
        XCTAssertEqual(TokenUsage.Metric.cost.ranked(all.models).first?.key.provider, "codex")
        XCTAssertEqual(TokenUsage.Metric.tokens.ranked(all.models).first?.key.provider, "claude")
        XCTAssertTrue(try XCTUnwrap(all.providers["claude"]).unknownCost)
        XCTAssertFalse(try XCTUnwrap(all.models[.init(provider: "codex", name: "free")]).unknownCost)
        let filtered = TokenUsage(summary, provider: "codex")
        XCTAssertEqual(filtered.sessions, 1)
        XCTAssertEqual(filtered.total.tokens, 8)
        XCTAssertEqual(filtered.activeAverage, 4)
        XCTAssertTrue(filtered.total.unpriced)
        XCTAssertFalse(filtered.total.unknownCost)
        XCTAssertEqual(filtered.byProvider["2026-10-01"]?["codex"]?.tokens, 5)
        let gap = TokenUsage(summary, provider: "codex", period: "2026-10-02")
        XCTAssertFalse(gap.total.active)
        XCTAssertEqual(gap.accessRequests, ["pending"])
    }

    func testOneRollingHourCanContainTwoDaysAndUnsplitReportedCost() {
        let hour = "2026-10-01T23:30:00.000Z"
        let summary: JSON = ["buckets": [
            ["provider": "codex", "model": "a", "day": "2026-10-01", "hourStart": .string(hour),
             "totals": ["uncachedInputTokens": 30, "cachedInputTokens": 70, "cacheCreationTokens": 15],
             "costUsd": 3, "cacheSavingsUsd": 5, "categoryCostUsd": ["input": 1, "cacheRead": 0.5, "cacheWrite": 1.5],
             "fastCostUsd": 2, "ultrafastCostUsd": 1, "speedPremiumUsd": 0.5],
            ["provider": "codex", "model": "a", "day": "2026-10-02", "hourStart": .string(hour),
             "totals": ["outputTokens": 20, "reasoningTokens": 11], "costUsd": 2],
            ["provider": "codex", "model": "b", "day": "2026-10-02", "hourStart": "2026-10-02T00:30:00.000Z",
             "costUsd": 10, "totals": ["outputTokens": 30]]
        ]]
        let usage = TokenUsage(summary, period: hour)
        XCTAssertEqual(usage.days[hour]?.tokens, 135)
        XCTAssertEqual(usage.byProvider[hour]?["codex"]?.cost, 5)
        XCTAssertEqual(usage.cachedShare, 0.7)
        XCTAssertEqual(usage.savings, 5)
        XCTAssertEqual(usage.other, 2)
        XCTAssertEqual(usage.standard, 2)
        XCTAssertEqual(usage.premium, 0.5)
    }

    func testTwoMountsOfOneDirectoryCountOnlyTheCompleteScan() {
        let usage = TokenUsage([
            "sources": [
                ["status": "partial", "distinctSessions": 1,
                 "fingerprint": ["provider": "codex", "resolvedHomePath": "/alias", "physicalSourceId": "same"]],
                ["status": "ok", "distinctSessions": 2,
                 "fingerprint": ["provider": "codex", "resolvedHomePath": "/original", "physicalSourceId": "same"]]
            ],
            "buckets": [
                ["provider": "codex", "model": "a", "day": "2026-10-02", "sourcePath": "/alias", "costUsd": 1],
                ["provider": "codex", "model": "a", "day": "2026-10-02", "sourcePath": "/original", "costUsd": 3]
            ]
        ])
        XCTAssertEqual(usage.sessions, 2)
        XCTAssertEqual(usage.total.cost, 3)
    }
}
