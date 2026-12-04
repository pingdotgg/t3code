import Foundation

// A host can wait for device approval while the user adds or retries other machines.
@MainActor
final class ConnectRequests {
    enum State {
        case connecting(Task<Void, Never>)
        case approval(String)
        case failed(String)
    }

    private(set) var states: [String: State] = [:]
    var busy: Bool {
        states.values.contains { if case .connecting = $0 { true } else { false } }
    }

    @discardableResult
    func start(_ id: String, connect: @escaping () async throws -> SavedEnvironment,
               approvalCode: @escaping () async throws -> String,
               saved: @escaping (SavedEnvironment) -> Void, changed: @escaping () -> Void) -> Task<Void, Never> {
        if case .connecting(let task) = states[id] { return task }
        let task = Task {
            do {
                try Task.checkCancellation()
                let environment: SavedEnvironment
                do {
                    environment = try await connect()
                } catch EnvironmentAuthError.approvalPending {
                    let code = try await approvalCode()
                    guard !Task.isCancelled else { return }
                    states[id] = .approval(code)
                    changed()
                    return
                }
                if !Task.isCancelled { states[id] = nil }
                // The auth store already committed this session, even if the page just closed.
                saved(environment)
            } catch {
                guard !Task.isCancelled else { return }
                states[id] = .failed(error.localizedDescription)
            }
            changed()
        }
        states[id] = .connecting(task)
        changed()
        return task
    }

    func cancel(_ id: String) {
        if case .connecting(let task) = states.removeValue(forKey: id) { task.cancel() }
    }

    func cancelAll() {
        for id in states.keys { cancel(id) }
    }
}
