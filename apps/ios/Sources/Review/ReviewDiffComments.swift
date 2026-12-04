import UIKit

@MainActor struct ReviewDiffComments {
    let head: String
    let ranges: Bool
    let replacing: ReviewLineDraft?
    let edit: (UIViewController, ReviewLineDraft) -> Void

    func attach(to diff: GitDiffViewController) {
        let select = UIBarButtonItem()
        let title = String(localized: "Select lines")
        var selecting = false
        var start: (path: String, row: Int)?
        if ranges {
            select.primaryAction = UIAction(title: title) { [weak diff, weak select] _ in
                selecting.toggle()
                start = nil
                select?.title = selecting ? String(localized: "Cancel") : title
                diff?.navigationItem.prompt = selecting ? String(localized: "Tap the first line.") : nil
            }
            select.title = title
            diff.navigationItem.leftItemsSupplementBackButton = true
            diff.navigationItem.leftBarButtonItem = select
        }
        diff.onComment = { [weak diff] file, row in
            guard let diff else { return }
            if selecting && start == nil, let number = file.lines[row].number {
                start = (file.path, row)
                diff.navigationItem.prompt = String(localized: "First line \(number). Tap the last line.")
                return
            }
            guard start == nil || start?.path == file.path,
                  let draft = ReviewLineDraft(file: file, row: row, through: start?.row, head: head, replacing: replacing) else {
                diff.navigationItem.prompt = String(localized: "Choose a line in the same block of changes.")
                return
            }
            selecting = false
            start = nil
            select.title = title
            diff.navigationItem.prompt = nil
            edit(diff, draft)
        }
    }
}
