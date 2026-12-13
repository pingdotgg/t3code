import UIKit

final class ThreadGoalBar: UIStackView {
    var catalog: ProviderCatalog? { didSet { update() } }

    private struct Display: Equatable {
        let goal: ThreadGoal
        let running: Bool
        let enabled: Bool
    }

    private weak var chat: ChatController?
    private let status = UIButton(type: .system)
    private let resume = UIButton(type: .system)
    private let clear = UIButton(type: .system)
    private var displayed: Display?
    private var sending = false

    init(chat: ChatController) {
        self.chat = chat
        super.init(frame: .zero)
        isHidden = true
        isLayoutMarginsRelativeArrangement = true
        directionalLayoutMargins = .init(top: 0, leading: 8, bottom: 0, trailing: 8)
        for button in [status, resume, clear] {
            addArrangedSubview(button)
            let height = button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
            height.priority = .defaultHigh
            height.isActive = true
        }
        status.accessibilityIdentifier = "goal.status"
        status.contentHorizontalAlignment = .leading
        status.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        status.setContentHuggingPriority(.defaultLow, for: .horizontal)
        status.addAction(UIAction { [weak self] _ in self?.showObjective() }, for: .touchUpInside)
        resume.setTitle(String(localized: "Resume"), for: .normal)
        resume.accessibilityLabel = String(localized: "Resume goal")
        resume.accessibilityIdentifier = "goal.resume"
        resume.addAction(UIAction { [weak self] _ in self?.send(.resume) }, for: .touchUpInside)
        clear.setTitle(String(localized: "Clear"), for: .normal)
        clear.accessibilityLabel = String(localized: "Clear goal")
        clear.accessibilityIdentifier = "goal.clear"
        clear.addAction(UIAction { [weak self] _ in self?.send(.clear) }, for: .touchUpInside)
        for button in [resume, clear] {
            button.titleLabel?.font = .preferredFont(forTextStyle: .subheadline)
            button.titleLabel?.adjustsFontForContentSizeCategory = true
            let width = button.widthAnchor.constraint(greaterThanOrEqualToConstant: 54)
            width.priority = .defaultHigh
            width.isActive = true
        }
        updateAxis()
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (bar: ThreadGoalBar, _) in
            bar.updateAxis()
        }
    }

    @available(*, unavailable)
    required init(coder: NSCoder) { fatalError() }

    private func updateAxis() {
        axis = traitCollection.preferredContentSizeCategory.isAccessibilityCategory ? .vertical : .horizontal
        spacing = axis == .horizontal ? 8 : 0
    }

    private var current: Display? {
        guard let chat, let detail = chat.detail, let goal = detail.goal, !detail.isCached,
              !detail.pendingRequests.contains(where: { $0["kind"] != "auth_refresh" && $0["kind"] != "dynamic_tool_call" })
        else { return nil }
        return Display(goal: goal, running: detail.thread.isRunning,
                       enabled: !sending && goal.canSend(thread: detail.thread, catalog: catalog, canOperate: chat.canManageGoal))
    }

    func update() {
        let next = current
        guard next != displayed else { return }
        displayed = next
        isHidden = next == nil
        guard let next else { return }
        let title = next.goal.status.title
        var config = UIButton.Configuration.plain()
        config.image = UIImage(systemName: "target")
        config.imagePadding = 6
        config.buttonSize = .small
        config.baseForegroundColor = .label
        config.title = title
        config.titleLineBreakMode = .byTruncatingTail
        status.configuration = config
        status.accessibilityLabel = [title, next.goal.objective].joined(separator: ", ")
        resume.isHidden = !next.goal.supports(.resume, whileRunning: next.running)
        clear.isHidden = !next.goal.supports(.clear, whileRunning: next.running)
        resume.isEnabled = next.enabled
        clear.isEnabled = next.enabled
    }

    private func showObjective() {
        guard let goal = current?.goal else { return }
        guard let chat else { return }
        let alert = chat.paneAlert(title: goal.status.title, message: goal.objective)
        alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
        chat.present(alert, animated: true)
    }

    private func send(_ command: ThreadGoal.Command) {
        // Use the thread's account in Build mode and leave its unsent draft and attachments alone.
        guard let chat, let commands = chat.liveCommands, let thread = chat.detail?.thread,
              let state = current, state == displayed, state.enabled,
              state.goal.supports(command, whileRunning: state.running),
              let selection = catalog?.selection(modelSelection: thread.modelSelection, runtimeMode: thread.runtimeMode,
                                                 interactionMode: "default") else { return }
        sending = true
        update()
        Task {
            defer { sending = false; update() }
            do {
                try chat.composer.validateSelection(selection)
                try await commands.send(thread: thread, text: command.rawValue, selection: selection,
                                        delivery: .start, checkout: .guarded(chat.queueCheckout()))
            }
            catch { chat.reportFailure(error) }
        }
    }
}
