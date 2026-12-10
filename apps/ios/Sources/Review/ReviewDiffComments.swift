import UIKit

@MainActor struct ReviewDiffComments {
    let head: String
    let ranges: Bool
    let replacing: ReviewLineDraft?
    let edit: (UIViewController, ReviewLineDraft) -> Void

    func draft(_ file: GitPatch, row: Int, through start: Int?) -> ReviewLineDraft? {
        ReviewLineDraft(file: file, row: row, through: start, head: head, replacing: replacing)
    }
}
