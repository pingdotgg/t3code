import UIKit

final class FileRecoveryButton: UIStackView {
    static let editorChanged = Notification.Name("FileRecoveryButton.editorChanged")

    private weak var chat: ChatController?
    private var directory: String?
    private var paths: [String] = []
    private var path: String?
    private var request: Task<Void, Never>?
    private let primary = UIButton(type: .system)
    private let choices = UIButton(type: .system)

    init(chat: ChatController) {
        self.chat = chat
        super.init(frame: .zero)
        isHidden = true
        addArrangedSubview(primary)
        addArrangedSubview(choices)
        primary.accessibilityIdentifier = "files.resume"
        primary.contentHorizontalAlignment = .leading
        primary.addAction(UIAction { [weak self] _ in
            guard let self, let path, let directory else { return }
            resume(path, in: directory)
        }, for: .primaryActionTriggered)
        choices.accessibilityIdentifier = "files.drafts"
        choices.accessibilityLabel = String(localized: "Drafts")
        choices.setContentHuggingPriority(.required, for: .horizontal)
        choices.setContentCompressionResistancePriority(.init(999), for: .horizontal)
        let width = choices.widthAnchor.constraint(greaterThanOrEqualToConstant: 44)
        width.priority = .defaultHigh
        width.isActive = true
        choices.showsMenuAsPrimaryAction = true
        choices.menu = UIMenu(children: [UIDeferredMenuElement.uncached { [weak self] done in
            guard let self, let directory else { done([]); return }
            // Keep quick resume recent without moving the menu targets after each visit.
            let paths = resumablePaths.sorted { $0.localizedStandardCompare($1) == .orderedAscending }
            done(paths.map { path in
                let recent = self.path?.utf8.elementsEqual(path.utf8) == true
                return UIAction(title: path, state: recent ? .on : .off) { [weak self] _ in self?.resume(path, in: directory) }
            })
        }])
        let height = heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
        height.priority = .defaultHigh
        height.isActive = true
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(updateButton), name: Self.editorChanged, object: nil)
        for name in [FileEdits.didChange, UIApplication.protectedDataDidBecomeAvailableNotification] {
            center.addObserver(self, selector: #selector(load(_:)), name: name, object: nil)
        }
    }

    @available(*, unavailable)
    required init(coder: NSCoder) { fatalError() }

    func update() {
        guard let chat, chat.environment.permissions.contains("filesystem:read") else { return }
        let cwd = chat.cwd
        guard directory?.utf8.elementsEqual(cwd.utf8) != true else { return }
        directory = cwd
        paths = []
        path = nil
        isHidden = true
        load()
    }

    @objc private func load(_ notification: Notification? = nil) {
        guard let environment = chat?.environment.id, let directory else { return }
        request?.cancel()
        if !paths.isEmpty, let removed = notification?.object as? FileEdits.Key,
           let path = removed.path(in: environment, cwd: directory) {
            paths.removeAll { $0.utf8.elementsEqual(path.utf8) }
            updateButton()
        }
        request = Task { [weak self] in
            let paths = await FileEdits.shared.paths(environment: environment, cwd: directory)
            guard !Task.isCancelled, let self else { return }
            self.paths = paths
            updateButton()
        }
    }

    private var resumablePaths: [String] {
        guard let chat, let directory else { return [] }
        guard let editing = chat.threadTools?.visibleEditorID else { return paths }
        return paths.filter {
            FileEdits.Key(environment: chat.environment.id, cwd: directory, path: $0).identity != editing
        }
    }

    @objc private func updateButton() {
        let available = resumablePaths
        guard let next = available.first else {
            path = nil
            isHidden = true
            return
        }
        let count = available.count.formatted()
        if choices.configuration?.title != count {
            var menu = UIButton.Configuration.plain()
            menu.title = count
            menu.image = UIImage(systemName: "chevron.down")
            menu.imagePlacement = .trailing
            menu.imagePadding = 4
            choices.configuration = menu
            choices.accessibilityValue = count
            choices.isHidden = available.count < 2
            primary.menu = choices.isHidden ? nil : choices.menu
        }
        if let path, path.utf8.elementsEqual(next.utf8) { return }
        path = next
        var config = UIButton.Configuration.plain()
        config.title = next
        config.image = UIImage(systemName: "square.and.pencil")
        config.imagePadding = 6
        config.titleLineBreakMode = .byTruncatingMiddle
        primary.configuration = config
        primary.accessibilityLabel = String(localized: "Resume editing \(next)")
        isHidden = false
    }

    private func resume(_ path: String, in directory: String) {
        guard let chat else { return }
        let key = FileEdits.Key(environment: chat.environment.id, cwd: directory, path: path)
        Task { [weak self] in
            guard await FileEdits.shared.contains(key), let self, window != nil, !isHidden,
                  let workspace = chat.workspace, workspace.chat === chat,
                  directory.utf8.elementsEqual(chat.cwd.utf8),
                  resumablePaths.contains(where: { $0.utf8.elementsEqual(path.utf8) }) else { return }
            if let sessions = workspace.sessions, sessions.active?.visibleWorkspace !== workspace { return }
            workspace.resumeEditor(path: path, from: chat)
        }
    }
}

extension WorkspaceController {
    func resumeEditor(path: String, from chat: ChatController) {
        guard self.chat === chat, chat.environment.permissions.contains("filesystem:read") else { return }
        if chat.threadTools?.resumeEditor(path: path, from: chat) == true { return }
        showTool(.files, from: chat, replacing: true) {
            let files = FilesViewController(rpc: chat.rpc, environment: chat.environment, cwd: chat.cwd)
            files.open(path: path, resumeEdit: true)
            return files
        }
    }
}
