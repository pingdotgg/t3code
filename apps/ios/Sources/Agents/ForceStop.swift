import UIKit

struct ForceStop: Equatable, Sendable {
    let machine: String
    let thread: String
    let run: String
    let subscription: RPCSubscription

    @MainActor init?(on host: WorkspaceController, thread: String, run: String?, subscription: RPCSubscription?) {
        guard host.canOperate, host.catalogReady, host.catalog?.supportsForceStop == true,
              let subscription, subscription.socketID == host.socketID,
              let run, !run.isEmpty else { return nil }
        machine = host.environment.id
        self.thread = thread
        self.run = run
        self.subscription = subscription
    }

    // The dialog can outlive both the run and the connection. Bind the request
    // to the run the user saw, even if the host starts another one in transit.
    @MainActor func confirm(on host: WorkspaceController, from page: UIViewController,
                            name: String, stopped: (() -> Void)? = nil, current: @escaping @MainActor () -> ForceStop?) {
        guard !host.forceStopping.contains(thread) else { return }
        let machineName = MachineInbox.name(host.environment, among: host.sessions?.machines.map(\.environment) ?? [])
        let message = String(localized: "End the turn in “\(name)” on \(machineName) and kill its agent processes? Processes shared with other working threads stay open.")
        let alert = UIAlertController(title: String(localized: "Force stop the agent?"), message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(UIAlertAction(title: String(localized: "Force stop"), style: .destructive) { [weak host, weak page] _ in
            guard let host, let page else { return }
            guard current() == self else {
                let note = UIAlertController(title: String(localized: "Force stop cancelled"),
                    message: String(localized: "The machine status changed. Check the thread before trying again."), preferredStyle: .alert)
                note.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
                page.present(note, animated: true)
                return
            }
            guard host.forceStopping.insert(thread).inserted else { return }
            Task { [weak page] in
                defer { host.forceStopping.remove(thread) }
                do {
                    let result = try await host.rpc.call("orchestration.forceStopThread", [
                        "threadId": .string(thread), "runId": .string(run)
                    ], whileActive: subscription)
                    let note: String
                    switch result["outcome"].string {
                    case "killed", "released":
                        stopped?()
                        return
                    case "releasing": note = String(localized: "The turn stopped. The agent is still shutting down.")
                    case "shared": note = String(localized: "The turn stopped. Other threads still use this agent process.")
                    default: throw RPCError(String(localized: "The server did not confirm that the agent stopped."))
                    }
                    let info = UIAlertController(title: note, message: nil, preferredStyle: .alert)
                    info.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
                    page?.present(info, animated: true)
                } catch { page?.reportFailure(error) }
            }
        })
        page.present(alert, animated: true)
    }
}
