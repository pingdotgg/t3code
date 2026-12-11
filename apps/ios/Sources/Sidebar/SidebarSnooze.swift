import UIKit

struct SidebarSnooze {
    // This timestamp also represents an indefinite snooze in the other clients.
    static let indefinite = Date(timeIntervalSince1970: 253_402_300_799)
    private static let defaults: [JSON] = [
        ["kind": "after", "minutes": 60], ["kind": "after", "minutes": 180],
        ["kind": "at", "day": "today", "time": "18:00"],
        ["kind": "at", "day": "tomorrow", "time": "09:00"],
        ["kind": "at", "day": "monday", "time": "09:00"],
    ]

    let date: Date
    let minutes: Int?
    private var minute: Int { Int(date.timeIntervalSince1970 / 60) }

    static func options(_ presets: [JSON]?, now: Date = Date(), calendar: Calendar = .current) -> [Self] {
        let weekdays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"]
        var seen = Set<Int>()
        var choices = (presets ?? defaults).compactMap { preset -> Self? in
            if preset["kind"] == "after", let minutes = preset["minutes"].int, (1...43_200).contains(minutes) {
                return Self(date: now.addingTimeInterval(Double(minutes * 60)), minutes: minutes)
            }
            guard preset["kind"] == "at", let day = preset["day"].string,
                  let time = preset["time"].string?.split(separator: ":"), time.count == 2,
                  let hour = Int(time[0]), let minute = Int(time[1]), (0..<24).contains(hour), (0..<60).contains(minute)
            else { return nil }
            let days: Int
            switch day {
            case "today": days = 0
            case "tomorrow": days = 1
            default:
                guard let target = weekdays.firstIndex(of: day) else { return nil }
                days = (target - calendar.component(.weekday, from: now) + 7) % 7 + 1
            }
            guard let base = calendar.date(byAdding: .day, value: days, to: now),
                  let date = calendar.date(bySettingHour: hour, minute: minute, second: 0, of: base,
                                           matchingPolicy: .nextTimePreservingSmallerComponents),
                  date > now else { return nil }
            return Self(date: date, minutes: nil)
        }.filter { seen.insert($0.minute).inserted }.sorted { $0.date < $1.date }
        choices.append(Self(date: indefinite, minutes: nil))
        return choices
    }

    // Only relative choices move while the menu is open.
    func wake(at now: Date) -> Date? {
        if let minutes { return now.addingTimeInterval(Double(minutes * 60)) }
        return date > now ? date : nil
    }

    private var title: String {
        if date == Self.indefinite { return String(localized: "Indefinitely") }
        let time = date.formatted(date: .omitted, time: .shortened)
        if let minutes {
            let duration: DateComponents
            if minutes % 1440 == 0 { duration = DateComponents(day: minutes / 1440) }
            else if minutes % 60 == 0 { duration = DateComponents(hour: minutes / 60) }
            else { duration = DateComponents(minute: minutes) }
            let label = RelativeDateTimeFormatter().localizedString(from: duration)
            let when = Calendar.current.isDateInToday(date) ? time : date.formatted(.dateTime.weekday().hour().minute())
            return label + " · " + when
        }
        let formatter = DateFormatter()
        formatter.doesRelativeDateFormatting = true
        formatter.dateStyle = .medium
        formatter.timeStyle = .short
        return formatter.string(from: date)
    }

    @MainActor
    static func choices(_ presets: [JSON]?, from presenter: UIViewController,
                        perform: @escaping (SidebarTriage) -> Void) -> [(title: String, select: () -> Void)] {
        var items: [(String, () -> Void)] = options(presets).map { option in
            (option.title, { [weak presenter] in
                if let date = option.wake(at: Date()) { perform(.snooze(date)) }
                else if let presenter { custom(from: presenter, perform: perform) }
            })
        }
        items.append((String(localized: "Custom…"), { [weak presenter] in
            if let presenter { custom(from: presenter, perform: perform) }
        }))
        return items
    }

    @MainActor
    private static func custom(from presenter: UIViewController, perform: @escaping (SidebarTriage) -> Void) {
        let page = UIViewController()
        page.title = String(localized: "Snooze")
        page.view.backgroundColor = .appBackground
        let picker = UIDatePicker()
        picker.datePickerMode = .dateAndTime
        picker.preferredDatePickerStyle = .wheels
        picker.minimumDate = Date().addingTimeInterval(60)
        picker.date = Date().addingTimeInterval(3600)
        picker.translatesAutoresizingMaskIntoConstraints = false
        page.view.addSubview(picker)
        NSLayoutConstraint.activate([
            picker.centerXAnchor.constraint(equalTo: page.view.centerXAnchor),
            picker.centerYAnchor.constraint(equalTo: page.view.safeAreaLayoutGuide.centerYAnchor),
            picker.widthAnchor.constraint(lessThanOrEqualTo: page.view.safeAreaLayoutGuide.widthAnchor),
        ])
        page.navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak page] _ in
            page?.dismiss(animated: true)
        })
        page.navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .done, primaryAction: UIAction { [weak page] _ in
            let date = picker.date
            guard date > Date() else { picker.minimumDate = Date().addingTimeInterval(60); return }
            page?.dismiss(animated: true)
            perform(.snooze(date))
        })
        let navigation = UINavigationController(rootViewController: page)
        navigation.sheetPresentationController?.detents = [.medium(), .large()]
        (presenter.splitViewController as? WorkspaceController)?.placeSheet(navigation)
        presenter.present(navigation, animated: true)
    }
}
