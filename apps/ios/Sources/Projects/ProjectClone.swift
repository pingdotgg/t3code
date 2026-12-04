import Foundation

struct ProjectClone: Equatable {
    enum Phase: String { case running, failed, cancelled, done }

    let id: String
    let path: String
    let phase: Phase
    let status: String

    init?(_ value: JSON) {
        guard let id = value["projectId"].string, let path = value["destinationPath"].string,
              let phase = Phase(rawValue: value["phase"].string ?? "") else { return nil }
        self.id = id
        self.path = path
        self.phase = phase
        switch phase {
        case .done: status = String(localized: "Cloned")
        case .cancelled: status = String(localized: "Cancelled")
        case .failed: status = value["error"].string ?? String(localized: "Could not clone repository.")
        case .running:
            let stage = switch value["stage"].string {
            case "connecting": String(localized: "Connecting")
            case "counting": String(localized: "Counting objects")
            case "receiving": String(localized: "Receiving objects")
            case "resolving": String(localized: "Resolving deltas")
            case "checkout": String(localized: "Checking out files")
            default: String(localized: "Cloning…")
            }
            let percent = value["percent"].int.map { " \($0)%" } ?? ""
            status = value["stalled"].bool == true ? String(localized: "Stalled") : stage + percent
        }
    }
}
