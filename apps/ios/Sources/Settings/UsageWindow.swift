import Foundation

struct UsageWindow: Sendable {
    struct Period: Sendable {
        let key: String
        let tick: String
        let label: String
    }

    let hourly: Bool
    let periods: [Period]
    let request: JSON

    init(days: Int, now: Date = Date(), timeZone: TimeZone = .current) {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        let day = DateFormatter()
        day.locale = Locale(identifier: "en_US_POSIX")
        day.calendar = calendar
        day.timeZone = timeZone
        day.dateFormat = "yyyy-MM-dd"

        let iso = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
        let end: Date
        let starts: [Date]
        var input: JSON = ["timeZone": .string(timeZone.identifier)]
        let byHour = days == 1
        if byHour {
            // The server anchors all 24 buckets to the first minute of the rolling window.
            end = Date(timeIntervalSince1970: floor(now.timeIntervalSince1970 / 60) * 60)
            starts = (0..<24).map { end.addingTimeInterval(Double($0 - 24) * 3600) }
            input["resolution"] = "hour"
            input["sinceTime"] = .string(iso.format(starts[0]))
            input["untilTime"] = .string(iso.format(end))
        } else {
            end = calendar.startOfDay(for: now)
            starts = (1 - days...0).compactMap { calendar.date(byAdding: .day, value: $0, to: end) }
            input["resolution"] = "day"
        }
        input["sinceDay"] = .string(day.string(from: starts[0]))
        input["untilDay"] = .string(day.string(from: end))
        request = input
        hourly = byHour

        let tick = DateFormatter()
        tick.timeZone = timeZone
        tick.setLocalizedDateFormatFromTemplate(byHour ? "jm" : "MMMd")
        let label = DateFormatter()
        label.timeZone = timeZone
        label.setLocalizedDateFormatFromTemplate(byHour ? "MMMdjmz" : "EEEyMMMd")
        periods = starts.map {
            Period(key: byHour ? iso.format($0) : day.string(from: $0),
                   tick: tick.string(from: $0), label: label.string(from: $0))
        }
    }
}
