// t3-apple-calendar events            -> {"access":"denied","events":[]}  (never asks)
// t3-apple-calendar events --request  -> asks for access first when it was never asked
// Reads today's and tomorrow's events; it never creates, changes or deletes one. Output is JSON
// on stdout: access is granted, notDetermined, denied, restricted or writeOnly; each event has
// title, startMs, endMs, allDay, calendar, color (#rrggbb) and, when one is found, a meeting url.
// Failures print one line to stderr, never an event's details, and exit 1.

import CoreGraphics
import EventKit
import Foundation

@main
struct AppleCalendar {
  static func main() async {
    let arguments = Array(CommandLine.arguments.dropFirst())
    guard arguments.first == "events", arguments.count <= 2,
      arguments.count == 1 || arguments[1] == "--request"
    else { fail("Unknown command.") }
    let store = EKEventStore()
    var access = accessName(EKEventStore.authorizationStatus(for: .event))
    if access == "notDetermined" && arguments.count == 2 {
      access = await request(store) ? "granted" : "denied"
    }
    let events = access == "granted" ? todayAndTomorrow(store) : []
    let output: [String: Any] = ["access": access, "events": events]
    guard let data = try? JSONSerialization.data(withJSONObject: output) else {
      fail("Could not encode events.")
    }
    FileHandle.standardOutput.write(data)
  }

  private static func accessName(_ status: EKAuthorizationStatus) -> String {
    switch status {
    case .notDetermined: return "notDetermined"
    case .restricted: return "restricted"
    case .denied: return "denied"
    case .writeOnly: return "writeOnly"
    case .fullAccess: return "granted"
    @unknown default: return "denied"
    }
  }

  private static func request(_ store: EKEventStore) async -> Bool {
    if #available(macOS 14.0, *) {
      return (try? await store.requestFullAccessToEvents()) ?? false
    }
    return await withCheckedContinuation { continuation in
      store.requestAccess(to: .event) { granted, _ in continuation.resume(returning: granted) }
    }
  }

  private static func todayAndTomorrow(_ store: EKEventStore) -> [[String: Any]] {
    let calendar = Calendar.current
    let start = calendar.startOfDay(for: Date())
    guard let end = calendar.date(byAdding: .day, value: 2, to: start) else { return [] }
    let predicate = store.predicateForEvents(withStart: start, end: end, calendars: nil)
    return store.events(matching: predicate)
      .filter { $0.status != .canceled && !declined($0) }
      .sorted { $0.startDate < $1.startDate }
      .map { event in
        var entry: [String: Any] = [
          "title": event.title ?? "",
          "startMs": (event.startDate.timeIntervalSince1970 * 1000).rounded(),
          "endMs": (event.endDate.timeIntervalSince1970 * 1000).rounded(),
          "allDay": event.isAllDay,
          "calendar": event.calendar?.title ?? "",
        ]
        if let color = hex(event.calendar?.cgColor) { entry["color"] = color }
        if let url = meetingURL(event) { entry["url"] = url }
        return entry
      }
  }

  private static func declined(_ event: EKEvent) -> Bool {
    event.attendees?.first(where: { $0.isCurrentUser })?.participantStatus == .declined
  }

  private static func hex(_ color: CGColor?) -> String? {
    guard let color, let space = CGColorSpace(name: CGColorSpace.sRGB),
      let rgb = color.converted(to: space, intent: .defaultIntent, options: nil)?.components,
      rgb.count >= 3
    else { return nil }
    let byte = { (value: CGFloat) in Int((min(max(value, 0), 1) * 255).rounded()) }
    return String(format: "#%02x%02x%02x", byte(rgb[0]), byte(rgb[1]), byte(rgb[2]))
  }

  private static let meetingHosts = [
    "teams.microsoft.com", "teams.live.com", "zoom.us", "meet.google.com", "webex.com",
    "whereby.com", "around.co", "chime.aws",
  ]

  /// The event's own link when it is a web link, else the first meeting-service link in its
  /// location or notes. Only the link leaves the helper, never the notes themselves.
  private static func meetingURL(_ event: EKEvent) -> String? {
    if let url = event.url, ["https", "http"].contains(url.scheme?.lowercased() ?? "") {
      return url.absoluteString
    }
    let text = [event.location, event.notes].compactMap { $0 }.joined(separator: "\n")
    guard !text.isEmpty,
      let detector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue)
    else { return nil }
    let links = detector.matches(in: text, range: NSRange(text.startIndex..., in: text))
      .compactMap(\.url)
    return links.first { url in
      guard url.scheme?.lowercased() == "https", let host = url.host?.lowercased() else {
        return false
      }
      return meetingHosts.contains { host == $0 || host.hasSuffix("." + $0) }
    }?.absoluteString
  }

  private static func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
  }
}
