import ClerkKit
import GhosttyVt
import UIKit

final class LicensesViewController: UIViewController {
    private let text = UITextView(usingTextLayoutManager: true)

    override func loadView() {
        text.backgroundColor = .appBackground
        text.isEditable = false
        text.isFindInteractionEnabled = true
        text.textContainerInset = UIEdgeInsets(top: 16, left: 16, bottom: 24, right: 16)
        view = text
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = String(localized: "Open source licenses")
        navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .search, primaryAction: UIAction { [weak self] _ in
            self?.text.findInteraction?.presentFindNavigator(showingReplace: false)
        })
        render()
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (page: LicensesViewController, _) in
            page.render()
        }
    }

    private func render() {
        let notices = NSMutableAttributedString()
        let body: [NSAttributedString.Key: Any] = [.font: UIFont.preferredFont(forTextStyle: .body), .foregroundColor: UIColor.label]
        func project(_ name: String, _ repository: String, _ copyright: String) {
            notices.append(NSAttributedString(string: name, attributes: [
                .link: URL(string: "https://github.com/\(repository)")!,
                .font: UIFont.preferredFont(forTextStyle: .headline)
            ]))
            notices.append(NSAttributedString(string: "\n\(copyright)\n\n", attributes: body))
        }

        project(String(localized: "T3 Code (source only)"), "pingdotgg/t3code", "Copyright (c) 2026 T3 Tools Inc.")
        project("Lucide", "lucide-icons/lucide", """
            ISC License

            Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2026 as part of Feather (MIT). All other copyright (c) for Lucide are held by Lucide Contributors 2026.

            Permission to use, copy, modify, and/or distribute this software for any
            purpose with or without fee is hereby granted, provided that the above
            copyright notice and this permission notice appear in all copies.

            THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
            WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
            MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
            ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
            WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
            ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
            OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
            """)
        project("Feather", "feathericons/feather", "Copyright (c) 2013-2026 Cole Bemis")
        project("ClerkKit \(Clerk.sdkVersion)", "clerk/clerk-ios", """
            Copyright (c) 2023 Clerk
            JSON · Copyright (c) 2017 Tomáš Znamenáček
            JWTDecoder · Copyright (c) 2022 Auth0, Inc.
            URLEncodedFormEncoder · Copyright (c) 2019 Alamofire Software Foundation (http://alamofire.org/)
            """)
        project("libghostty-vt \(String(cString: ghostty_version()))", "ghostty-org/ghostty",
                "Copyright (c) 2024 Mitchell Hashimoto, Ghostty contributors")

        notices.append(NSAttributedString(string: """
            MIT License

            Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

            The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

            THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
            """, attributes: body))
        text.attributedText = notices
    }
}
