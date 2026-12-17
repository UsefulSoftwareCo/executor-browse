import Foundation

struct BrowserError: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

actor EmbeddedCore {
    private var handle: OpaquePointer?
    private var endpoint: Endpoint?
    private var stopTask: Task<Void, Never>?

    func start(in directory: URL, name: String) async throws -> Endpoint {
        if let stopTask {
            await stopTask.value
            self.stopTask = nil
        }
        if let endpoint { return endpoint }
        var folder = directory
        try FileManager.default.createDirectory(
            at: folder, withIntermediateDirectories: true,
            attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
        folder = folder.resolvingSymlinksInPath()
        var resources = URLResourceValues()
        resources.isExcludedFromBackup = true
        try folder.setResourceValues(resources)

        var port: UInt16 = 0
        var token: UnsafeMutablePointer<CChar>?
        var error: UnsafeMutablePointer<CChar>?
        let result = sq_ios_start(folder.path, name, &port, &token, &error)
        defer {
            sq_ios_free_string(token)
            sq_ios_free_string(error)
        }
        guard let result, let token, port != 0 else {
            sq_ios_stop(result)
            throw BrowserError(error.map { String(cString: $0) } ?? "Couldn’t start Executor Browse.")
        }
        handle = result
        let endpoint = Endpoint(port: port, token: String(cString: token))
        self.endpoint = endpoint
        return endpoint
    }

    func stop(timeoutMs: UInt64 = 7000) async {
        if let stopTask {
            await stopTask.value
            return
        }
        guard let taken = handle else { return }
        handle = nil
        endpoint = nil
        let task = Task.detached(priority: .utility) {
            sq_ios_stop_with_timeout(taken, timeoutMs)
        }
        stopTask = task
        await task.value
        if stopTask == task {
            stopTask = nil
        }
    }
}

struct Endpoint: Sendable {
    let port: UInt16
    private let token: String

    init(port: UInt16, token: String) {
        self.port = port
        self.token = token
    }

    func request(_ path: String, socket: Bool = false) throws -> URLRequest {
        let scheme = socket ? "ws" : "http"
        guard let url = URL(string: "\(scheme)://127.0.0.1:\(port)/v1/\(path)") else {
            throw URLError(.badURL)
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 45)
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        return request
    }
}

typealias Object = [String: Any]

@MainActor
final class Daemon {
    private let endpoint: Endpoint
    private let session: URLSession
    private var socket: URLSessionWebSocketTask?
    private var supportsFileRanges = false
    private var receiver: Task<Void, Never>?
    private var pending = [String: CheckedContinuation<Object, Error>]()
    var onEvent: ((Object) -> Void)?
    var onClose: ((Error) -> Void)?

    init(_ endpoint: Endpoint) {
        self.endpoint = endpoint
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.urlCache = nil
        session = URLSession(configuration: config)
    }

    func api<T: Decodable>(_ path: String, _ type: T.Type, method: String = "GET", body: Object? = nil)
        async throws -> T
    {
        let (data, response) = try await send(path, method: method, body: body)
        guard (200..<300).contains(response.statusCode) else {
            throw BrowserError(String(decoding: data.prefix(512), as: UTF8.self))
        }
        return try JSONDecoder().decode(type, from: data)
    }

    func apiIfPresent<T: Decodable>(_ path: String, _ type: T.Type, method: String = "GET", body: Object? = nil)
        async throws -> T?
    {
        let (data, response) = try await send(path, method: method, body: body)
        if response.statusCode == 404 { return nil }
        guard (200..<300).contains(response.statusCode) else {
            throw BrowserError(String(decoding: data.prefix(512), as: UTF8.self))
        }
        return try JSONDecoder().decode(type, from: data)
    }

    @discardableResult
    func http(_ path: String, method: String, query: [String: String] = [:], body: Object? = nil)
        async throws -> Int
    {
        var request = try endpoint.request(path)
        if !query.isEmpty {
            guard var components = URLComponents(
                url: request.url ?? URL(fileURLWithPath: "/"), resolvingAgainstBaseURL: false)
            else { throw URLError(.badURL) }
            components.queryItems = query.map { URLQueryItem(name: $0.key, value: $0.value) }
            guard let url = components.url else { throw URLError(.badURL) }
            request.url = url
        }
        request.httpMethod = method
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let (_, response) = try await session.data(for: request)
        return (response as? HTTPURLResponse)?.statusCode ?? 0
    }

    private func send(_ path: String, method: String, body: Object?) async throws -> (Data, HTTPURLResponse) {
        var request = try endpoint.request(path)
        request.httpMethod = method
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        return (data, http)
    }

    func change(_ path: String, _ body: Object, method: String = "POST") async throws {
        let receipt = try await api(path, Receipt.self, method: method, body: body)
        guard receipt.ok else { throw BrowserError("The change was declined. Refresh and try again.") }
    }

    func connect(hello: Object) async throws {
        disconnect()
        let ws = session.webSocketTask(with: try endpoint.request("client/ws", socket: true))
        ws.maximumMessageSize = 32 * 1024 * 1024
        socket = ws
        ws.resume()
        try await write(hello, to: ws)
        let welcome = try await Self.readFrame(ws)
        guard welcome["tag"] as? String == "Welcome", welcome["protocolVersion"] as? Int == 1 else {
            throw BrowserError(welcome["message"] as? String ?? "Unexpected Executor Browse protocol version.")
        }
        guard ws === socket else { throw CancellationError() }
        supportsFileRanges = (welcome["acceptedCapabilities"] as? [String])?.contains("opfs-ranges") == true
        receiver = Task { [weak self] in
            do {
                while !Task.isCancelled {
                    let event = try await Self.readFrame(ws)
                    guard let self, self.socket === ws else { return }
                    self.receive(event)
                }
            } catch {
                guard let self, self.socket === ws else { return }
                self.disconnect()
                self.onClose?(error)
            }
        }
    }

    private static func readFrame(_ ws: URLSessionWebSocketTask) async throws -> Object {
        guard case .string(let text) = try await ws.receive(),
            let object = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? Object
        else {
            throw BrowserError("Invalid Executor Browse frame.")
        }
        return object
    }

    private func receive(_ event: Object) {
        let tag = event["tag"] as? String
        if let id = event["requestId"] as? String, let waiter = pending.removeValue(forKey: id) {
            if tag == "Error" {
                waiter.resume(throwing: BrowserError(event["message"] as? String ?? "Sync failed."))
            } else {
                waiter.resume(returning: event)
            }
        } else {
            onEvent?(event)
        }
    }

    private func write(_ frame: Object, to ws: URLSessionWebSocketTask) async throws {
        let data = try JSONSerialization.data(withJSONObject: frame)
        try await ws.send(.string(String(decoding: data, as: UTF8.self)))
    }

    func send(_ frame: Object) async throws {
        guard let socket else { throw URLError(.notConnectedToInternet) }
        try await write(frame, to: socket)
    }

    // Register before sending. The loopback reader can receive Ack before send returns.
    @discardableResult
    func confirmedWithReply(_ frame: Object, timeout: Duration = .seconds(5)) async throws -> Object {
        guard let socket else { throw URLError(.notConnectedToInternet) }
        let id = UUID().uuidString
        var message = frame
        message["requestId"] = id
        let timeoutTask = Task {
            try await Task.sleep(for: timeout)
            self.pending.removeValue(forKey: id)?.resume(throwing: URLError(.timedOut))
        }
        defer { timeoutTask.cancel() }
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                pending[id] = continuation
                Task {
                    do { try await write(message, to: socket) } catch {
                        if let waiter = self.pending.removeValue(forKey: id) {
                            waiter.resume(throwing: error)
                        }
                    }
                }
            }
        } onCancel: {
            Task { @MainActor [weak self] in
                self?.pending.removeValue(forKey: id)?.resume(throwing: CancellationError())
            }
        }
    }

    func confirmed(_ frame: Object) async throws {
        _ = try await confirmedWithReply(frame)
    }

    func disconnect() {
        supportsFileRanges = false
        receiver?.cancel()
        receiver = nil
        socket?.cancel(with: .goingAway, reason: nil)
        socket = nil
        for waiter in pending.values { waiter.resume(throwing: CancellationError()) }
        pending.removeAll()
    }

    func close() {
        disconnect()
        session.invalidateAndCancel()
    }
}

extension Daemon {
    private func fileRequest(_ path: String, query: [String: String]) throws -> URLRequest {
        guard supportsFileRanges else { throw BrowserError("Site file streaming is unavailable.") }
        var components = URLComponents()
        components.queryItems = query.map { URLQueryItem(name: $0.key, value: $0.value) }
        guard let encoded = components.percentEncodedQuery else { throw URLError(.badURL) }
        return try endpoint.request(path + "?" + encoded.replacingOccurrences(of: "+", with: "%2B"))
    }

    func uploadChunk(_ bytes: Data, vaultId: String, file: SiteFile, device: String, offset: Int) async throws -> String? {
        struct Receipt: Decodable {
            let origin, path: String
            let size: Int
            let complete: Bool
            let rootHash: String?
        }
        var request = try fileRequest("opfs/chunk", query: [
            "vaultId": vaultId, "origin": file.origin, "path": file.path, "device": device,
            "offset": String(offset), "total": String(file.size), "lastModified": String(file.lastModified),
        ])
        request.httpMethod = "PUT"
        request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        request.httpBody = bytes
        let (data, response) = try await session.data(for: request)
        let end = offset + bytes.count
        guard (response as? HTTPURLResponse)?.statusCode == 200,
              let receipt = try? JSONDecoder().decode(Receipt.self, from: data),
              receipt.origin == file.origin, receipt.path.utf8.elementsEqual(file.path.utf8),
              receipt.size == end, receipt.complete == (end == file.size),
              receipt.complete ? SiteFile.validHash(receipt.rootHash) : receipt.rootHash == nil
        else { throw BrowserError("Invalid site file receipt.") }
        return receipt.rootHash
    }

    func fileChunk(vaultId: String, file: SiteFile, offset: Int) async throws -> Data {
        guard let hash = file.rootHash, offset >= 0, offset < file.size else { throw URLError(.badURL) }
        let length = min(SiteFile.chunkSize, file.size - offset)
        let request = try fileRequest("opfs/file", query: [
            "vaultId": vaultId, "rootHash": hash, "offset": String(offset), "length": String(length),
        ])
        let (data, response) = try await session.data(for: request)
        let range = "bytes \(offset)-\(offset + length - 1)/\(file.size)"
        guard let http = response as? HTTPURLResponse, http.statusCode == 206,
              http.value(forHTTPHeaderField: "Content-Range") == range, data.count == length
        else { throw BrowserError("Incomplete site file range.") }
        return data
    }
}
