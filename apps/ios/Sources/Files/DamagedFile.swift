import CryptoKit
import Foundation

// Keep undecodable bytes out of the editable document and the line merge.
struct DamagedFile: Error {
    let bytes: Data
    let writes: FileWriteOptions

    init(_ json: JSON) throws {
        guard json["truncated"] == false, json["readOnly"] == true, json["contents"] == "",
              let encoded = json["invalidUtf8Base64"].string, let data = Data(base64Encoded: encoded),
              data.count == json["byteLength"].int, !data.contains(0), String(data: data, encoding: .utf8) == nil
        else { throw CocoaError(.fileReadCorruptFile) }
        bytes = data
        writes = FileWriteOptions(json, hasBOM: data.starts(with: WorkspaceDocument.bom))
    }

    var preview: String {
        let bom = WorkspaceDocument.bom
        let skip = writes.hasBOM ? bom.count : 0
        return String(decoding: bytes.dropFirst(skip), as: UTF8.self)
    }

    func replacement(_ draft: FileEdits.Draft, cwd: String, path: String) -> JSON {
        let digest = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        // An older host must reject this request even if it ignores unknown fields.
        return [
            "cwd": .string(cwd), "relativePath": .string(path),
            "exchange": draft.exchange(["repair": ["contents": .string(draft.text), "expectedBytesSha256": .string(digest)]]),
        ]
    }
}
