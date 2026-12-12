import CryptoKit
import UIKit

final class GitTextReader: OutputReaderController {
    var workspace: WorkspaceFiles?
    var startFinding = false
    weak var parentDiff: GitDiffViewController?
    var path: String?
    var diff: GitDiffViewController? { path == nil ? nil : parentDiff }
    private var digest: Data?
    private var updated = false
    private(set) var updateNotice: String?
    private var partial = false
    private var connection: Task<Void, Never>?

    deinit { connection?.cancel() }

    var restorationLocation: GitDiffBookmark? {
        guard var saved = parentDiff?.restorationLocation else { return nil }
        guard path != nil, let digest, !text.isHidden, !partial else { return saved }
        let place = text.readingPlace
        let offset = (text.parts?.offset ?? 0) + (place?.range.location ?? 0)
        saved.text = .init(digest: digest, offset: offset, distance: place?.distance)
        return saved
    }

    func restore(_ saved: GitDiffBookmark.Text) {
        guard saved.digest == digest else {
            updated = true
            updateTitle()
            text.restore((NSRange(location: 0, length: 0), text.textContainerInset.top))
            return
        }
        let source = text.searchSource as NSString
        guard saved.offset > 0, saved.offset < source.length, saved.distance?.isFinite != false else { return }
        let start = source.rangeOfComposedCharacterSequence(at: saved.offset).location
        let range = NSRange(location: start, length: 0)
        text.restore((text.parts?.show(range) ?? range, saved.distance))
    }

    private func updateTitle(offline: Bool = false) {
        guard let diff, let path else { return }
        let tools = navigationController as? ThreadTools
        let warning = offline ? String(localized: "Not live") : partial ? String(localized: "Partial diff") : nil
        let notice = warning == nil && updated ? String(localized: "Updated") : nil
        updateNotice = tools == nil ? nil : notice
        let status = warning ?? (tools == nil ? notice : nil)
        title = [status, diff.revisionLabel, visibleApprovalText(path)].compactMap { $0 }.joined(separator: " · ")
        tools?.updateMachineSubtitle(self)
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        guard let diff, diff.liveSource != nil else { return }
        if updated { updateTitle(offline: workspace != nil && diff.liveBranch == nil) }
        diff.observe(self)
        if text.refreshControl == nil {
            let refresh = UIRefreshControl()
            refresh.addTarget(diff, action: #selector(GitDiffViewController.fetch), for: .valueChanged)
            text.refreshControl = refresh
        }
        if let workspace {
            connection?.cancel()
            connection = Task { [weak self, rpc = workspace.rpc] in
                for await status in await rpc.statusUpdates(connect: false) {
                    guard !Task.isCancelled else { return }
                    if status != .connected { self?.updateTitle(offline: true) }
                }
            }
        }
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        connection?.cancel()
        if navigationController?.topViewController !== diff { diff?.stopObserving(self) }
    }

    func refresh(_ files: [GitPatch], branchChanged: Bool) {
        guard !branchChanged else {
            unavailable(String(localized: "The checkout changed. Reopen Changes to check the branch."))
            return
        }
        guard let path, files.count == 1, let file = files.first, file.path.utf8.elementsEqual(path.utf8),
              let source = file.originalText else {
            unavailable(String(localized: "No changes to show"))
            return
        }
        text.refreshControl?.endRefreshing()
        contentUnavailableConfiguration = nil
        navigationItem.rightBarButtonItem?.isEnabled = true
        text.isHidden = false
        partial = file.isPartial
        if !source.utf8.elementsEqual(text.searchSource.utf8) {
            display(source, lines: file.lines)
            updated = true
            UIAccessibility.post(notification: .announcement, argument: String(localized: "Updated from the server."))
        }
        updateTitle(offline: workspace != nil && diff?.liveBranch == nil)
        rememberToolPosition()
    }

    func unavailable(_ message: String, reason: String? = nil) {
        text.refreshControl?.endRefreshing()
        find.close()
        text.replaceOutput(NSAttributedString(), in: view)
        digest = nil
        text.isHidden = true
        navigationItem.rightBarButtonItem?.isEnabled = false
        var empty = UIContentUnavailableConfiguration.empty()
        empty.text = message
        empty.secondaryText = reason
        empty.button.title = String(localized: "Try again")
        empty.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.diff?.fetch() }
        contentUnavailableConfiguration = empty
        updateTitle(offline: true)
    }

    func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) { resumeUpdates() }
    func scrollViewDidScrollToTop(_ scrollView: UIScrollView) { resumeUpdates() }
    func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
        if !decelerate { resumeUpdates() }
    }

    private func resumeUpdates() {
        rememberToolPosition()
        diff?.refreshIfNeeded()
    }

    override func didMove(toParent parent: UIViewController?) {
        super.didMove(toParent: parent)
        if parent == nil {
            diff?.textSearch = find.isHidden || find.searchQuery() == nil ? nil : find.input
        }
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if startFinding {
            startFinding = false
            find.open()
        }
    }

    func display(_ source: Substring, lines: [GitPatch.Line]) {
        digest = Data(SHA256.hash(data: Data(source.utf8)))
        let output = NSMutableAttributedString(string: String(source), attributes: [.font: outputFont, .foregroundColor: UIColor.label])
        var changes: [(range: NSRange, added: Bool, number: Int)] = []
        // A wrapped match can be screens away from its sign. The parser keeps
        // slices of the original patch, so measure each UTF-16 span just once.
        var start = source.startIndex
        var offset = 0
        var run: (kind: GitPatch.Line.Kind, start: Int)?
        func finishRun() {
            guard let run else { return }
            let ink = run.kind == .addition ? UIColor.additionInk : UIColor.deletionInk
            output.addAttribute(.foregroundColor, value: ink, range: NSRange(run.start..<offset))
        }
        // Color a block in one pass even when it replaces thousands of lines.
        output.beginEditing()
        for line in lines {
            if run?.kind != line.kind {
                finishRun()
                run = nil
            }
            guard line.kind == .addition || line.kind == .deletion, let number = line.number else { continue }
            offset += source[start..<line.text.startIndex].utf16.count
            let first = max(0, offset - 1) // Include the sign unless this is a single-line excerpt.
            if run == nil { run = (line.kind, first) }
            offset += line.text.utf16.count
            changes.append((NSRange(first..<offset), line.kind == .addition, number))
            start = line.text.endIndex
        }
        finishRun()
        output.endEditing()
        find.matchDetail = nil
        if !changes.isEmpty {
            find.matchDetail = { [changes] match in
                var left = 0, right = changes.count
                while left < right {
                    let mid = (left + right) / 2
                    if NSMaxRange(changes[mid].range) <= match.location { left = mid + 1 }
                    else { right = mid }
                }
                guard left < changes.count, NSIntersectionRange(changes[left].range, match) == match else { return nil }
                let change = changes[left]
                let label = change.added ? String(localized: "Added") : String(localized: "Removed")
                return label + " " + String(change.number)
            }
        }
        text.replaceOutput(output, in: view)
    }
}
