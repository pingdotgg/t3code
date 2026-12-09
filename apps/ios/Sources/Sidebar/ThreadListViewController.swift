import UIKit

class ThreadListViewController: UITableViewController {
    private var returnInset: CGFloat = 0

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
        guard returnInset > 0 else { return }
        tableView.contentInset.bottom -= returnInset
        returnInset = 0
    }
}
