import Foundation

struct PromptAnswer {
    var choices: [String] = []
    var text: String?

    mutating func select(_ value: String, multiple: Bool) {
        text = ""
        if let index = choices.firstIndex(of: value) {
            choices.remove(at: index)
        } else if multiple {
            choices.append(value)
        } else {
            choices = [value]
        }
    }

    func value(for question: JSON, hasFiles: Bool) -> JSON? {
        let required = question["required"].bool
        let multiple = question["multiSelect"].bool == true
        let minimum = question["minSelections"].int
        let needsChoices = multiple && required == true && minimum != nil
        let options = question["options"].array ?? []
        let allowed = options.compactMap { $0["value"].string ?? $0["label"].string }
        let selected = choices.filter(allowed.contains)

        // A provider can seed an editor with exact text. Clearing it is a valid answer.
        var fallback: JSON?
        if question["allowCustomAnswer"].bool != false, !needsChoices {
            let initial = question["initialAnswer"].string
            let custom = initial == nil ? text?.trimmingCharacters(in: .whitespacesAndNewlines) : text ?? initial
            if let custom, !custom.isEmpty { return .string(custom) }
            if initial != nil || hasFiles { fallback = "" }
        }
        if options.isEmpty && required == false { return "" }
        if multiple {
            if selected.isEmpty {
                if let fallback { return fallback }
                guard required != true else { return nil }
                return .array([])
            }
            guard selected.count >= (minimum ?? 1) else { return nil }
            return .array(selected.map(JSON.string))
        }
        return selected.first.map(JSON.string) ?? fallback
    }

    static func collect(
        _ questions: [JSON], drafts: [String: PromptAnswer], withFiles: Set<String>
    ) -> [String: JSON]? {
        guard !questions.isEmpty else { return nil }
        var answers: [String: JSON] = [:]
        for question in questions {
            guard let id = question["id"].string else { return nil }
            let draft = drafts[id, default: PromptAnswer()]
            if let answer = draft.value(for: question, hasFiles: withFiles.contains(id)) {
                answers[id] = answer
            } else if question["required"].bool != false || !draft.choices.isEmpty {
                return nil
            }
        }
        return answers
    }
}

// Show control and direction-changing characters in the text a user is approving.
func visibleApprovalText(_ text: String) -> String {
    var result = ""
    result.reserveCapacity(text.utf8.count)
    for scalar in text.unicodeScalars {
        switch scalar.properties.generalCategory {
        case .control where scalar == "\n" || scalar == "\t":
            result.unicodeScalars.append(scalar)
        case .control, .format, .lineSeparator, .paragraphSeparator:
            result += String(format: "⟨U+%04X⟩", scalar.value)
        default:
            if scalar.properties.isDefaultIgnorableCodePoint {
                result += String(format: "⟨U+%04X⟩", scalar.value)
            } else {
                result.unicodeScalars.append(scalar)
            }
        }
    }
    return result
}
