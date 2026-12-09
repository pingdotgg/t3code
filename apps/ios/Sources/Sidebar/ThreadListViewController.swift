import UIKit

private final class ThreadTableView: UITableView {
    // With immediate highlights, a drag on a row's button must still scroll.
    override func touchesShouldCancel(in view: UIView) -> Bool {
        view is UIButton || super.touchesShouldCancel(in: view)
    }
}

class ThreadListViewController: UITableViewController {
    private var returnInset: CGFloat = 0

    override func loadView() {
        let list = ThreadTableView(frame: .zero, style: .plain)
        list.delaysContentTouches = false
        list.delegate = self
        tableView = list
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        // Interactive Back removes the toolbar's safe area until the gesture
        // finishes. Keep enough room for the last row, even across a cancelled pop.
        let required = tableView.contentOffset.y + tableView.bounds.height - tableView.contentSize.height
        let extra = min(required, tableView.adjustedContentInset.bottom) - tableView.contentInset.bottom
        guard tableView.contentSize.height > 0, extra > 0 else { return }
        returnInset += extra
        tableView.contentInset.bottom += extra
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        // Do this after the first inbox layout and outside gesture tracking.
        RunLoop.main.perform(inModes: [.default]) { [weak self] in
            MainActor.assumeIsolated {
                guard let self, self.viewIfLoaded?.window != nil, !self.tableView.isTracking,
                      !self.tableView.isDecelerating, self.navigationController?.topViewController === self,
                      let workspace = self.splitViewController as? WorkspaceController else { return }
                workspace.sessions?.firstComposer?.loadViewIfNeeded()
            }
        }
        guard returnInset > 0 else { return }
        tableView.contentInset.bottom -= returnInset
        returnInset = 0
    }
}
