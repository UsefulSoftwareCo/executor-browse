import Foundation
import WebKit

struct SiteFile: Codable, Equatable {
    static let chunkSize = 1024 * 1024
    let origin, path: String
    let size, lastModified: Int
    var rootHash: String?

    static func validHash(_ hash: String?) -> Bool {
        guard let hash, hash.utf8.count == 64 else { return false }
        return hash.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    var wire: Object {
        var result: Object = ["origin": origin, "path": path, "size": size, "lastModified": lastModified]
        result["rootHash"] = rootHash
        return result
    }

    static func decode(_ objects: [Object], manifests: Bool) throws -> [SiteFile] {
        let files = try JSONDecoder().decode([SiteFile].self, from: JSONSerialization.data(withJSONObject: objects))
        var seen = [String: Set<String>]()
        for file in files {
            guard file.size >= 0, file.size <= 9_007_199_254_740_991,
                  file.path.utf8.count <= 512, !file.path.contains("\0"), !file.path.contains("\\"),
                  file.path == file.path.trimmingCharacters(in: .whitespacesAndNewlines),
                  file.path.components(separatedBy: "/").allSatisfy({ !["", ".", ".."].contains($0) }),
                  seen[file.origin, default: []].insert(file.path).inserted,
                  !manifests || validHash(file.rootHash)
            else { throw BrowserError("Invalid site file manifest.") }
        }
        return files
    }

    static func joinedOrigins(_ frame: Object) throws -> [Object] {
        guard let origins = frame["origins"] as? [Object], let refs = frame["opfsManifests"] as? [Object]
        else { throw BrowserError("Incomplete site bundle.") }
        var groups = Dictionary(grouping: try decode(refs, manifests: true), by: \.origin)
        var seen = Set<String>()
        var result = [Object]()
        for var state in origins {
            guard let origin = state["origin"] as? String, seen.insert(origin).inserted,
                  let inline = state["opfs"] as? [Any], inline.isEmpty,
                  (CookieCodec.intValue(state["skippedRecords"]) ?? 0) == 0
            else { throw BrowserError("Incomplete origin storage.") }
            let files = groups.removeValue(forKey: origin) ?? []
            if let count = state["opfsFileCount"] {
                guard !files.isEmpty, state["opfsComplete"] == nil,
                      CookieCodec.intValue(count) == files.count, count as? Int == files.count
                else { throw BrowserError("Site file count mismatch.") }
            } else {
                guard let complete = state["opfsComplete"] as? NSNumber, CFGetTypeID(complete) == CFBooleanGetTypeID(),
                      complete.boolValue else { throw BrowserError("Incomplete site file snapshot.") }
            }
            state["opfsComplete"] = true
            state["opfs"] = files.map(\.wire)
            result.append(state)
        }
        guard groups.isEmpty else { throw BrowserError("Missing site file origin.") }
        return result
    }

    @MainActor
    static func capture(in web: WKWebView, origin: String, vaultId: String, client: Daemon, previous: [SiteFile])
        async throws -> [SiteFile]
    {
        let session = UUID().uuidString
        func inventory(start: Bool) async throws -> [SiteFile] {
            let raw = try await web.callAsyncJavaScript(
                SiteStorageBridge.fileInventory, arguments: ["expectedOrigin": origin, "session": session, "start": start],
                in: nil, contentWorld: .defaultClient)
            guard let objects = raw as? [Object] else { throw BrowserError("Site files unavailable.") }
            return try decode(objects, manifests: false)
        }
        let files = try await inventory(start: true)
        var result = [SiteFile]()
        let known = Dictionary(uniqueKeysWithValues: previous.filter { $0.origin == origin }.map { ($0.path, $0) })
        for var file in files {
            if let old = known[file.path], old.size == file.size, old.lastModified == file.lastModified,
               old.path.utf8.elementsEqual(file.path.utf8) {
                result.append(old)
                continue
            }
            let device = UUID().uuidString
            var offset = 0
            repeat {
                try Task.checkCancellation()
                let length = min(chunkSize, file.size - offset)
                let raw = try await web.callAsyncJavaScript(
                    SiteStorageBridge.readFileChunk,
                    arguments: ["file": file.wire, "session": session, "offset": offset, "length": length],
                    in: nil, contentWorld: .defaultClient)
                guard let text = raw as? String, let bytes = Data(base64Encoded: text), bytes.count == length
                else { throw BrowserError("Site file changed during sync.") }
                file.rootHash = try await client.uploadChunk(bytes, vaultId: vaultId, file: file, device: device, offset: offset)
                offset += length
            } while offset < file.size
            result.append(file)
        }
        guard try await inventory(start: false) == files else { throw BrowserError("Site files changed during sync.") }
        return result
    }
}

/// Installed only in the isolated content world for the duration of one restore.
/// JavaScript can request a path in this origin's validated manifest, never a vault or hash.
@MainActor
final class SiteFileRestore: NSObject, WKScriptMessageHandlerWithReply {
    let name = "sq" + UUID().uuidString
    private let client: Daemon
    private let vaultId: String
    private let files: [String: SiteFile]
    private let directory = URL.temporaryDirectory.appending(path: UUID().uuidString)

    init(client: Daemon, vaultId: String, files: [SiteFile]) throws {
        self.client = client
        self.vaultId = vaultId
        self.files = Dictionary(uniqueKeysWithValues: files.map { ($0.path, $0) })
        super.init()
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
                                                attributes: [.protectionKey: FileProtectionType.complete])
    }

    func cleanup() {
        try? FileManager.default.removeItem(at: directory)
    }

    private func stage(_ bytes: Data) throws -> String {
        let id = UUID().uuidString
        try bytes.write(to: directory.appending(path: id), options: .completeFileProtection)
        return id
    }

    func userContentController(
        _ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
        replyHandler: @escaping (Any?, String?) -> Void
    ) {
        Task { @MainActor in
            do {
                guard message.frameInfo.isMainFrame, let body = message.body as? Object else { throw URLError(.badURL) }
                if let b64 = body["save"] as? String, let bytes = Data(base64Encoded: b64),
                   !bytes.isEmpty, bytes.count <= SiteFile.chunkSize {
                    replyHandler(try stage(bytes), nil)
                } else if let key = body["load"] as? String, let id = UUID(uuidString: key) {
                    let bytes = try Data(contentsOf: directory.appending(path: id.uuidString))
                    replyHandler(bytes.base64EncodedString(), nil)
                } else if let path = body["path"] as? String, let file = files[path], let offset = body["offset"] as? Int {
                    let bytes = try await client.fileChunk(vaultId: vaultId, file: file, offset: offset)
                    replyHandler(try stage(bytes), nil)
                } else {
                    throw URLError(.badURL)
                }
            } catch {
                replyHandler(nil, "Site file transfer failed.")
            }
        }
    }
}
