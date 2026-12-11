import UIKit

private extension SidebarFilter.Grouping {
    var title: String {
        switch self {
        case .status: String(localized: "Status")
        case .project: String(localized: "Project")
        case .repository: String(localized: "Repository")
        case .repositoryPath: String(localized: "Repository path")
        case .none: String(localized: "No groups")
        }
    }
}

private extension SidebarFilter.Order {
    var title: String {
        switch self {
        case .manual: String(localized: "Default order")
        case .activity: String(localized: "Last activity")
        case .created: String(localized: "Date created")
        case .title: String(localized: "Title")
        }
    }
}

extension SidebarFilter.Scope {
    var title: String {
        switch self {
        case .all: String(localized: "All threads")
        case .unread: String(localized: "Unread")
        case .attention: String(localized: "Needs attention")
        case .working: String(localized: "Working")
        case .pinned: String(localized: "Pinned")
        case .snoozed: String(localized: "Snoozed")
        case .settled: String(localized: "Settled")
        }
    }
}

extension SidebarFilter {
    @MainActor
    func menus(project: Project?, rows: UIAction, change: @escaping ((inout Self) -> Void) -> Void) -> [UIMenuElement] {
        var menus: [UIMenuElement] = []
        if let project, projectMatch != nil || project.raw["repositoryIdentity"] != .null {
            let choices: [(ProjectMatch?, String)] = [
                (nil, String(localized: "This project only")),
                (.repository, String(localized: "Same repository")),
                (.repositoryPath, String(localized: "Same repository path")),
            ]
            menus.append(UIMenu(title: String(localized: "Include projects"),
                                subtitle: choices.first { $0.0 == projectMatch }?.1,
                                image: UIImage(systemName: "square.stack.3d.up"), options: .singleSelection,
                                children: choices.map { match, title in
                UIAction(title: title, state: projectMatch == match ? .on : .off) { _ in change { $0.projectMatch = match } }
            }))
        }
        if !archived {
            menus.append(UIMenu(title: String(localized: "Show"), subtitle: scope.title,
                                image: UIImage(systemName: "line.3.horizontal.decrease"), options: .singleSelection,
                                children: Scope.allCases.map { item in
                UIAction(title: item.title, state: scope == item ? .on : .off) { _ in change { $0.scope = item } }
            }))
        }
        var appearance: [UIMenuElement] = []
        appearance.append(UIMenu(title: String(localized: "Group by"), subtitle: grouping.title,
                            image: UIImage(systemName: "square.grid.2x2"), options: .singleSelection,
                            children: Grouping.allCases.map { item in
            UIAction(title: item.title, state: grouping == item ? .on : .off) { _ in change { $0.grouping = item } }
        }))
        if (grouping == .status || grouping == .project) && !archived {
            appearance.append(UIAction(title: String(localized: "Working section"), image: UIImage(systemName: "waveform"),
                                       state: showsWorkingSection ? .on : .off) { _ in
                change { $0.workingSection = !$0.showsWorkingSection }
            })
        }
        appearance.append(UIMenu(title: String(localized: "Sort by"), subtitle: order.title,
                            image: UIImage(systemName: "arrow.up.arrow.down"), options: .singleSelection,
                            children: Order.allCases.map { item in
            UIAction(title: item.title, state: order == item ? .on : .off) { _ in change { $0.order = item } }
        }))
        appearance.append(rows)
        menus.append(UIMenu(title: String(localized: "Customize list"), image: UIImage(systemName: "slider.horizontal.3"),
                            children: appearance))
        return menus
    }
}
