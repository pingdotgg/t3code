import UIKit

class AgentTextController: UIViewController {
    let textView = UITextView(usingTextLayoutManager: true)

    init(title: String, text: String) {
        super.init(nibName: nil, bundle: nil)
        self.title = title
        textView.isEditable = false
        textView.isFindInteractionEnabled = true
        textView.backgroundColor = .appBackground
        updateFont()
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (self: AgentTextController, _) in self.updateFont() }
        NotificationCenter.default.addObserver(self, selector: #selector(updateFont), name: ReadingSizes.didChange, object: nil)
        textView.textContainerInset = UIEdgeInsets(top: 12, left: 14, bottom: 32, right: 14)
        textView.text = text
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    @objc private func updateFont() {
        textView.font = ReadingSizes.current.bodyFont(for: traitCollection.preferredContentSizeCategory)
    }

    override func loadView() { view = textView }
}

final class AgentLogController: AgentTextController {
    private let rpc: RPCClient
    private let threadID: String
    private var task: Task<Void, Never>?

    init(rpc: RPCClient, threadID: String) {
        self.rpc = rpc
        self.threadID = threadID
        super.init(title: String(localized: "Subagent work"), text: "")
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    deinit { task?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .refresh, primaryAction: UIAction { [weak self] _ in
            self?.load()
        })
        load()
    }

    private func load() {
        task?.cancel()
        navigationItem.rightBarButtonItem?.isEnabled = false
        if textView.text.isEmpty { contentUnavailableConfiguration = UIContentUnavailableConfiguration.loading() }
        task = Task { [weak self, rpc, threadID] in
            do {
                let text = try await Self.transcript(rpc, threadID)
                guard let self, !Task.isCancelled else { return }
                let offset = textView.contentOffset
                let first = textView.text.isEmpty
                textView.text = text
                if !first { textView.setContentOffset(offset, animated: false) }
                contentUnavailableConfiguration = nil
            } catch {
                guard let self, !Task.isCancelled else { return }
                var state = UIContentUnavailableConfiguration.empty()
                state.text = String(localized: "Couldn’t load work log")
                state.secondaryText = error.localizedDescription
                contentUnavailableConfiguration = state
            }
            self?.navigationItem.rightBarButtonItem?.isEnabled = true
        }
    }

    @concurrent private static func transcript(_ rpc: RPCClient, _ threadID: String) async throws -> String {
        let result = try await rpc.call("orchestration.getNativeChildWork", ["threadId": .string(threadID)])
        guard let children = result["children"].array, !children.isEmpty else {
            return String(localized: "The provider has no child work to show.")
        }
        return children.map { child in
            var lines = [child["role"].string ?? String(localized: "Agent"), child["prompt"].string ?? ""]
            if child["truncated"] == true { lines.append(String(localized: "Earlier steps are not shown.")) }
            if child["steps"] == .null { lines.append(String(localized: "No transcript yet.")) }
            for step in child["steps"].array ?? [] {
                let label = [step["type"].string, step["status"] == "DONE" ? nil : step["status"].string]
                    .compactMap { $0 }.joined(separator: " · ").replacingOccurrences(of: "_", with: " ").capitalized
                lines.append(label)
                for call in step["toolCalls"].array ?? [] {
                    lines.append([call["name"].string, call["input"].string].compactMap { $0 }.joined(separator: " "))
                }
                if let text = step["text"].string { lines.append(text) }
            }
            return lines.joined(separator: "\n\n")
        }.joined(separator: "\n\n\n")
    }
}
