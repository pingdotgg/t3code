import UIKit

final class FileRecoveryButton: UIButton {
    static let editorChanged = Notification.Name("FileRecoveryButton.editorChanged")

    private weak var chat: ChatController?
    private var directory: String?
    private var path: String?
    private var request: Task<Void, Never>?

    init(chat: ChatController) {
        self.chat = chat
        super.init(frame: .zero)
        isHidden = true
        accessibilityIdentifier = "files.resume"
        contentHorizontalAlignment = .leading
        let height = heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
        height.priority = .defaultHigh
        height.isActive = true
        addAction(UIAction { [weak self] _ in self?.resume() }, for: .touchUpInside)
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(updateButton), name: Self.editorChanged, object: nil)
        for name in [FileEdits.didChange, UIApplication.protectedDataDidBecomeAvailableNotification] {
            center.addObserver(self, selector: #selector(load), name: name, object: nil)
        }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    private var editor: SourceFileViewController? {
        chat?.threadTools?.topViewController as? SourceFileViewController
    }

    func update() {
        guard let chat, chat.environment.permissions.contains("filesystem:read") else { return }
        let cwd = chat.cwd
        guard directory?.utf8.elementsEqual(cwd.utf8) != true else { return }
        directory = cwd
        path = nil
        isHidden = true
        load()
    }

    @objc private func load() {
        guard let environment = chat?.environment.id, let directory else { return }
        request?.cancel()
        request = Task { [weak self] in
            let path = await FileEdits.shared.paths(environment: environment, cwd: directory).first
            guard !Task.isCancelled, let self else { return }
            self.path = path
            updateButton()
        }
    }

    @objc private func updateButton() {
        guard let path, editor?.viewIfLoaded?.window == nil || editor?.editingFilePath == nil else {
            isHidden = true
            return
        }
        let name = (path as NSString).lastPathComponent
        var config = UIButton.Configuration.plain()
        config.title = String(localized: "Resume editing \(name)")
        config.image = UIImage(systemName: "square.and.pencil")
        config.imagePadding = 6
        config.titleLineBreakMode = .byTruncatingMiddle
        configuration = config
        accessibilityLabel = String(localized: "Resume editing \(path)")
        isHidden = false
    }

    private func resume() {
        guard let chat, let workspace = chat.workspace, let path, let directory,
              directory.utf8.elementsEqual(chat.cwd.utf8) else { return }
        let retained = chat.threadTools?.viewControllers.compactMap { $0 as? SourceFileViewController }
            .first { $0.resumeIfEditing(path: path, cwd: directory) }
        if let retained { chat.threadTools?.popToViewController(retained, animated: false) }
        let reuse = retained != nil
        workspace.showTool(.files, from: chat, replacing: !reuse, preserveStack: reuse) {
            let files = FilesViewController(rpc: chat.rpc, environment: chat.environment, cwd: directory)
            files.open(path: path, resumeEdit: true)
            return files
        }
    }
}
