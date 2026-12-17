import CryptoKit
import Foundation
import WebKit

/// Canonical eTLD+1 site key backed by the embedded Rust `sq` Public Suffix List.
enum SiteKey {
    private final class HostCache: @unchecked Sendable {
        private let lock = NSLock()
        private var entries = [String: String]()
        private let limit = 16_384

        func get(_ host: String) -> String? {
            lock.lock()
            defer { lock.unlock() }
            return entries[host]
        }

        func set(_ host: String, value: String) {
            lock.lock()
            defer { lock.unlock() }
            if entries.count >= limit { entries.removeAll(keepingCapacity: true) }
            entries[host] = value
        }
    }

    private static let cache = HostCache()

    static func forHost(_ input: String) -> String? {
        let normalized = input.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !normalized.isEmpty else { return nil }
        if let hit = cache.get(normalized) { return hit }
        guard let ptr = sq_ios_site_key(normalized) else { return nil }
        defer { sq_ios_free_string(ptr) }
        let key = String(cString: ptr)
        if !key.isEmpty { cache.set(normalized, value: key) }
        return key
    }

    static func forURL(_ url: URL) -> String? {
        guard let host = url.host, !host.isEmpty else { return nil }
        return forHost(host)
    }

    static func origin(of url: URL) -> String? {
        guard let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme),
              let host = url.host?.lowercased(), !host.isEmpty
        else { return nil }
        if let port = url.port {
            let isDefault = (scheme == "http" && port == 80) || (scheme == "https" && port == 443)
            if !isDefault { return "\(scheme)://\(host):\(port)" }
        }
        return "\(scheme)://\(host)"
    }
}

struct SiteScope: Hashable {
    let vaultId: String
    let siteKey: String
}

struct SiteVersion: Codable, Equatable {
    var epoch: Int
    var nodeId: String
    var cookieDigest: String
    var storageDigest: String
    var fileOrigins: [String]?
    var needsHydration: Bool?
}

/// Converts between WebKit `HTTPCookie` and Squishy v1 `SyncedCookie` JSON objects.
enum CookieCodec {
    private static let httpOnlyKey = HTTPCookiePropertyKey("HttpOnly")

    private static func isJSONBool(_ raw: Any) -> Bool {
        guard let num = raw as? NSNumber else { return false }
        return CFGetTypeID(num) == CFBooleanGetTypeID()
    }

    private static func doubleValue(_ raw: Any?) -> Double? {
        guard let raw, !isJSONBool(raw) else { return nil }
        if let d = raw as? Double { return d }
        if let i = raw as? Int { return Double(i) }
        if let i64 = raw as? Int64 { return Double(i64) }
        if let n = raw as? NSNumber { return n.doubleValue }
        return nil
    }

    static func intValue(_ raw: Any?) -> Int? {
        guard let raw, !isJSONBool(raw) else { return nil }
        if let i = raw as? Int { return i }
        if let i64 = raw as? Int64 { return Int(i64) }
        if let n = raw as? NSNumber { return n.intValue }
        return nil
    }

    static func normalizedDomain(_ domain: String) -> String {
        domain.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    static func bareDomain(_ domain: String) -> String {
        let d = normalizedDomain(domain)
        return d.hasPrefix(".") ? String(d.dropFirst()) : d
    }

    static func sameSiteString(_ policy: HTTPCookieStringPolicy?) -> String {
        guard let policy else { return "unspecified" }
        switch policy {
        case .sameSiteLax: return "lax"
        case .sameSiteStrict: return "strict"
        default:
            return policy.rawValue.lowercased() == "none" ? "no_restriction" : "unspecified"
        }
    }

    static func sameSitePolicy(_ raw: String?) -> HTTPCookieStringPolicy? {
        switch raw?.lowercased() {
        case "lax": return .sameSiteLax
        case "strict": return .sameSiteStrict
        case "no_restriction", "none": return HTTPCookieStringPolicy(rawValue: "None")
        default: return nil
        }
    }

    static func toWire(_ cookie: HTTPCookie) -> Object {
        let rawDomain = normalizedDomain(cookie.domain)
        let hostOnly = !rawDomain.hasPrefix(".")
        let path = cookie.path.isEmpty ? "/" : cookie.path
        var out: Object = [
            "name": cookie.name,
            "value": cookie.value,
            "domain": rawDomain,
            "path": path,
            "secure": cookie.isSecure,
            "httpOnly": cookie.isHTTPOnly,
            "hostOnly": hostOnly,
            "sameSite": sameSiteString(cookie.sameSitePolicy),
            "session": cookie.isSessionOnly,
            "storeId": "0",
        ]
        if !cookie.isSessionOnly, let exp = cookie.expiresDate {
            out["expirationDate"] = exp.timeIntervalSince1970
        }
        return out
    }

    static func toHTTPCookie(_ wire: Object) -> HTTPCookie? {
        guard let name = wire["name"] as? String,
              let value = wire["value"] as? String,
              let rawDomain = wire["domain"] as? String,
              !(name.isEmpty && value.isEmpty)
        else { return nil }
        let bare = bareDomain(rawDomain)
        guard !bare.isEmpty else { return nil }
        let rawPath = (wire["path"] as? String)?.nonempty ?? "/"
        let path = rawPath.hasPrefix("/") ? rawPath : "/" + rawPath
        let hostOnly = (wire["hostOnly"] as? Bool) ?? !rawDomain.hasPrefix(".")
        let isPrefixHost = name.hasPrefix("__Host-")
        let secure = (wire["secure"] as? Bool ?? false) || isPrefixHost || name.hasPrefix("__Secure-")
        let httpOnly = wire["httpOnly"] as? Bool ?? false
        let session = wire["session"] as? Bool ?? false
        let scheme = secure ? "https" : "http"

        var props: [HTTPCookiePropertyKey: Any] = [
            .name: name,
            .value: value,
            .path: path,
            .version: 0,
        ]
        if hostOnly || isPrefixHost {
            if let origin = URL(string: "\(scheme)://\(bare)/") {
                props[.originURL] = origin
            } else {
                props[.domain] = bare
            }
        } else {
            props[.domain] = rawDomain.hasPrefix(".") ? rawDomain : "." + bare
        }
        if secure { props[.secure] = "TRUE" }
        if httpOnly { props[httpOnlyKey] = "TRUE" }
        if let policy = sameSitePolicy(wire["sameSite"] as? String) {
            if policy.rawValue != "None" || secure {
                props[.sameSitePolicy] = policy
            }
        }
        if !session, let exp = doubleValue(wire["expirationDate"]), exp.isFinite {
            props[.expires] = Date(timeIntervalSince1970: exp)
        } else {
            props[.discard] = "TRUE"
        }
        return HTTPCookie(properties: props)
    }

    static func isExpired(_ wire: Object, now: TimeInterval = Date().timeIntervalSince1970) -> Bool {
        if wire["session"] as? Bool == true { return false }
        if let exp = doubleValue(wire["expirationDate"]), exp.isFinite {
            return exp <= now
        }
        return false
    }

    static func identityKey(_ wire: Object) -> String {
        let dom = bareDomain(wire["domain"] as? String ?? "")
        let path = (wire["path"] as? String)?.nonempty ?? "/"
        let name = wire["name"] as? String ?? ""
        let hostOnly = (wire["hostOnly"] as? Bool) ?? !(wire["domain"] as? String ?? "").hasPrefix(".")
        return "\(dom)\n\(path)\n\(name)\n\(hostOnly)"
    }

    static func matches(_ existing: HTTPCookie, wire: Object) -> Bool {
        guard existing.value == (wire["value"] as? String ?? ""),
              existing.isSecure == (wire["secure"] as? Bool ?? false),
              existing.isHTTPOnly == (wire["httpOnly"] as? Bool ?? false)
        else { return false }
        let desiredSession = (wire["session"] as? Bool ?? false) || doubleValue(wire["expirationDate"]) == nil
        if existing.isSessionOnly != desiredSession { return false }
        if !desiredSession, let exp = doubleValue(wire["expirationDate"]), exp.isFinite {
            guard let cur = existing.expiresDate, abs(cur.timeIntervalSince1970 - exp) < 1.0 else { return false }
        }
        let desiredSameSite = sameSitePolicy(wire["sameSite"] as? String)
        if let desiredSameSite {
            if desiredSameSite.rawValue != "None" || existing.isSecure {
                if existing.sameSitePolicy != desiredSameSite { return false }
            }
        }
        return true
    }

    static func digest(_ cookies: [Object]) -> String {
        let rows = cookies.map { c -> String in
            let exp: String
            if c["session"] as? Bool == true {
                exp = "session"
            } else if let e = doubleValue(c["expirationDate"]), e.isFinite {
                exp = String(Int64(e.rounded()))
            } else {
                exp = "none"
            }
            return [
                identityKey(c),
                c["value"] as? String ?? "",
                String(c["secure"] as? Bool ?? false),
                String(c["httpOnly"] as? Bool ?? false),
                c["sameSite"] as? String ?? "unspecified",
                exp,
            ].joined(separator: "\u{1f}")
        }.sorted().joined(separator: "\u{1e}")
        return SHA256.hash(data: Data(rows.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}

/// Bridges `WKHTTPCookieStoreObserver` callbacks for a single `Space` onto `@MainActor`.
@MainActor
final class SpaceCookieObserver: NSObject, WKHTTPCookieStoreObserver {
    let vaultId: String
    private weak var store: WKHTTPCookieStore?
    private let onChange: @MainActor (String) -> Void

    init(vaultId: String, store: WKHTTPCookieStore, onChange: @escaping @MainActor (String) -> Void) {
        self.vaultId = vaultId
        self.store = store
        self.onChange = onChange
        super.init()
        store.add(self)
    }

    func stop() {
        store?.remove(self)
        store = nil
    }

    nonisolated func cookiesDidChange(in cookieStore: WKHTTPCookieStore) {
        Task { @MainActor [weak self] in
            guard let self else { return }
            self.onChange(self.vaultId)
        }
    }
}

/// Coordinates per-Space cookie and origin-storage (`localStorage`, IndexedDB, OPFS)
/// bundle syncing between `WKWebsiteDataStore`s and the embedded Rust `sq` daemon.
@MainActor
final class SiteSyncCoordinator {
    private let versionsURL: URL
    private var versions = [String: SiteVersion]()
    private var versionsDirty = false
    private var versionsSaveTask: Task<Void, Never>?
    private var observers = [String: SpaceCookieObserver]()
    private var cookieObserverDebounce = [String: Task<Void, Never>]()
    private var lastObservedCookieDigests = [SiteScope: String]()
    private var applying = Set<SiteScope>()
    private var invalidStorage = Set<SiteScope>()
    private var localFiles = [SiteScope: [SiteFile]]()
    private var restoring = [String: Set<String>]()
    private var applyingVaults = Set<String>()
    private(set) var pendingOrigins = [String: [String: Object]]()  // vaultId -> (origin -> OriginState JSON)
    private var siteDebounce = [SiteScope: Task<Void, Never>]()
    private var queuedFrames = [String: [SiteScope: Object]]()
    private var queuedOrder = [String: [SiteScope]]()
    private var priorityOrder = [String: [SiteScope]]()
    private var drainTasks = [String: Task<Void, Never>]()
    private var activeScope = [String: SiteScope]()
    private var scopeWaiters = [SiteScope: [CheckedContinuation<Void, Never>]]()
    private var activated = Set<SiteScope>()
    private var suspended = false

    private struct ActiveWaiter {
        let scopes: Set<SiteScope>
        let continuation: CheckedContinuation<Void, Never>
    }

    private var activeWaiters = [Int: ActiveWaiter]()
    private var activeTimeoutTasks = [Int: Task<Void, Never>]()
    private var nextActiveWaiter = 0

    init(directory: URL) {
        versionsURL = directory.appending(path: "ios-site-versions.json")
        loadVersions()
    }

    func beginSuspension() {
        suspended = true
        for task in cookieObserverDebounce.values { task.cancel() }
        cookieObserverDebounce.removeAll()
        for task in siteDebounce.values { task.cancel() }
        siteDebounce.removeAll()
    }

    func endSuspension() {
        suspended = false
    }

    /// Waits only for scopes that are already applying, bounded by `deadline`,
    /// so a large queued backlog never blocks background suspension.
    func settleActiveApplies(until deadline: ContinuousClock.Instant) async {
        let initial = Set(activeScope.values)
        guard !initial.isEmpty else { return }
        let clock = ContinuousClock()
        while !Task.isCancelled {
            let pending = initial.filter { activeScope[$0.vaultId] == $0 }
            guard !pending.isEmpty else { return }
            let remaining = clock.now.duration(to: deadline)
            guard remaining > .zero else { return }
            let id = nextActiveWaiter
            nextActiveWaiter += 1
            await withTaskCancellationHandler {
                await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                    activeWaiters[id] = ActiveWaiter(scopes: pending, continuation: continuation)
                    activeTimeoutTasks[id] = Task { @MainActor [weak self] in
                        try? await Task.sleep(for: remaining)
                        guard !Task.isCancelled, let self else { return }
                        if let waiter = self.activeWaiters.removeValue(forKey: id) {
                            self.activeTimeoutTasks.removeValue(forKey: id)
                            waiter.continuation.resume()
                        }
                    }
                }
            } onCancel: {
                Task { @MainActor [weak self] in
                    guard let self, let waiter = self.activeWaiters.removeValue(forKey: id) else {
                        return
                    }
                    self.activeTimeoutTasks.removeValue(forKey: id)?.cancel()
                    waiter.continuation.resume()
                }
            }
        }
    }

    private func notifyActiveScopeChanged() {
        for id in Array(activeWaiters.keys) {
            guard let waiter = activeWaiters[id] else { continue }
            let stillActive = waiter.scopes.contains { activeScope[$0.vaultId] == $0 }
            guard !stillActive else { continue }
            activeWaiters.removeValue(forKey: id)
            activeTimeoutTasks.removeValue(forKey: id)?.cancel()
            waiter.continuation.resume()
        }
    }

    private func clearActiveScope(for vaultId: String) {
        if activeScope.removeValue(forKey: vaultId) != nil {
            notifyActiveScopeChanged()
        }
    }

    /// Local WebKit hydration work that should keep a Space shown as applying
    /// even after the embedded daemon confirms the remote head.
    func localProgress() -> [String: SyncState] {
        var vaults = applyingVaults
        vaults.formUnion(activeScope.keys)
        vaults.formUnion(drainTasks.keys)
        for (vaultId, frames) in queuedFrames where !frames.isEmpty { vaults.insert(vaultId) }
        return Dictionary(uniqueKeysWithValues: vaults.map { ($0, .applying) })
    }

    private func versionKey(_ scope: SiteScope) -> String {
        "\(scope.vaultId)\n\(scope.siteKey)"
    }

    private func loadVersions() {
        guard let data = try? Data(contentsOf: versionsURL),
              let decoded = try? JSONDecoder().decode([String: SiteVersion].self, from: data)
        else { return }
        versions = decoded
    }

    private func saveVersions() {
        versionsDirty = false
        versionsSaveTask?.cancel()
        versionsSaveTask = nil
        guard let data = try? JSONEncoder().encode(versions) else { return }
        try? FileManager.default.createDirectory(
            at: versionsURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? data.write(to: versionsURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    private func scheduleVersionsSave() {
        versionsDirty = true
        guard versionsSaveTask == nil else { return }
        versionsSaveTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(500))
            guard let self, self.versionsDirty else { return }
            self.saveVersions()
        }
    }

    private func flushVersionsIfDirty() {
        if versionsDirty { saveVersions() }
    }

    /// Snapshot of known `(vaultId, siteKey, epoch, nodeId)` heads for `Hello` (`siteHeads`) catch-up.
    var knownHeads: [Object] {
        versions.compactMap { key, ver in
            let parts = key.split(separator: "\n", maxSplits: 1)
            guard parts.count == 2, ver.epoch > 0, !ver.nodeId.isEmpty, ver.needsHydration == false,
                  !invalidStorage.contains(SiteScope(vaultId: String(parts[0]), siteKey: String(parts[1]))) else { return nil }
            return [
                "vaultId": String(parts[0]),
                "siteKey": String(parts[1]),
                "epoch": ver.epoch,
                "nodeId": ver.nodeId,
            ]
        }
    }

    func version(for scope: SiteScope) -> SiteVersion? {
        versions[versionKey(scope)]
    }

    func attachObservers(for spaces: [Space], engine: SyncEngine) {
        let activeIDs = Set(spaces.map(\.id))
        for (id, observer) in observers where !activeIDs.contains(id) {
            observer.stop()
            observers.removeValue(forKey: id)
            cookieObserverDebounce.removeValue(forKey: id)?.cancel()
            pendingOrigins.removeValue(forKey: id)
            localFiles = localFiles.filter { $0.key.vaultId != id }
            queuedFrames.removeValue(forKey: id)
            queuedOrder.removeValue(forKey: id)
            priorityOrder.removeValue(forKey: id)
            drainTasks.removeValue(forKey: id)?.cancel()
            clearActiveScope(for: id)
            applyingVaults.remove(id)
            resumeAllWaiters(forVault: id)
            for scope in siteDebounce.keys where scope.vaultId == id {
                siteDebounce.removeValue(forKey: scope)?.cancel()
            }
            for scope in lastObservedCookieDigests.keys where scope.vaultId == id {
                lastObservedCookieDigests.removeValue(forKey: scope)
            }
            activated = activated.filter { $0.vaultId != id }
        }
        for space in spaces {
            guard observers[space.id] == nil, let cookieStore = space.store?.httpCookieStore else { continue }
            observers[space.id] = SpaceCookieObserver(vaultId: space.id, store: cookieStore) { [weak self, weak engine] vaultId in
                guard let self, let engine else { return }
                self.handleCookieStoreChanged(vaultId: vaultId, engine: engine)
            }
            Task { [weak self] in
                await self?.seedObservedDigests(for: space)
            }
        }
    }

    func waitForPendingApplies() async {
        while !drainTasks.isEmpty {
            let pending = Array(drainTasks.values)
            for task in pending {
                await task.value
            }
        }
    }

    func detachAll() {
        for observer in observers.values { observer.stop() }
        observers.removeAll()
        for task in cookieObserverDebounce.values { task.cancel() }
        cookieObserverDebounce.removeAll()
        for task in siteDebounce.values { task.cancel() }
        siteDebounce.removeAll()
        for task in drainTasks.values { task.cancel() }
        drainTasks.removeAll()
        queuedFrames.removeAll()
        queuedOrder.removeAll()
        priorityOrder.removeAll()
        activeScope.removeAll()
        applying.removeAll()
        applyingVaults.removeAll()
        for waiters in scopeWaiters.values {
            for waiter in waiters { waiter.resume() }
        }
        scopeWaiters.removeAll()
        for id in Array(activeWaiters.keys) {
            activeWaiters.removeValue(forKey: id)?.continuation.resume()
        }
        for task in activeTimeoutTasks.values { task.cancel() }
        activeTimeoutTasks.removeAll()
        activated.removeAll()
        flushVersionsIfDirty()
    }

    func handleExclusionChanged(host: String, excluded: Bool, in space: Space) {
        guard excluded else { return }
        let normalized = host.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let excludedSite = SiteKey.forHost(normalized)
        for scope in siteDebounce.keys where scope.vaultId == space.id {
            if scope.siteKey == normalized || scope.siteKey == excludedSite {
                siteDebounce.removeValue(forKey: scope)?.cancel()
            }
        }
        if var origins = pendingOrigins[space.id] {
            for origin in Array(origins.keys) {
                if let url = URL(string: origin), !space.includes(url)
                    || (excludedSite != nil && normalized == excludedSite && SiteKey.forURL(url) == excludedSite)
                {
                    origins.removeValue(forKey: origin)
                }
            }
            pendingOrigins[space.id] = origins
        }
    }

    private func seedObservedDigests(for space: Space) async {
        guard let cookieStore = space.store?.httpCookieStore else { return }
        let grouped = groupCookies(await cookieStore.allCookies(), in: space)
        for (siteKey, cookies) in grouped {
            let scope = SiteScope(vaultId: space.id, siteKey: siteKey)
            if lastObservedCookieDigests[scope] == nil {
                lastObservedCookieDigests[scope] = CookieCodec.digest(cookies)
            }
        }
    }

    private func isSiteExcluded(_ siteKey: String, in space: Space) -> Bool {
        space.excluded.contains(siteKey)
    }

    private func isHostExcluded(_ host: String, siteKey: String, in space: Space) -> Bool {
        space.excluded.contains(host) || space.excluded.contains(siteKey)
    }

    private func groupCookies(_ cookies: [HTTPCookie], in space: Space) -> [String: [Object]] {
        var grouped = [String: [Object]]()
        for cookie in cookies {
            let bare = CookieCodec.bareDomain(cookie.domain)
            guard !bare.isEmpty, let siteKey = SiteKey.forHost(bare),
                  !isHostExcluded(bare, siteKey: siteKey, in: space)
            else { continue }
            grouped[siteKey, default: []].append(CookieCodec.toWire(cookie))
        }
        return grouped
    }

    private func resumeWaiters(for scope: SiteScope) {
        guard let waiters = scopeWaiters.removeValue(forKey: scope) else { return }
        for waiter in waiters { waiter.resume() }
    }

    private func resumeAllWaiters(forVault vaultId: String) {
        let keys = scopeWaiters.keys.filter { $0.vaultId == vaultId }
        for scope in keys { resumeWaiters(for: scope) }
    }

    private func hasPendingApply(for scope: SiteScope) -> Bool {
        queuedFrames[scope.vaultId]?[scope] != nil || activeScope[scope.vaultId] == scope
    }

    private func prioritize(_ scope: SiteScope, engine: SyncEngine) {
        guard queuedFrames[scope.vaultId]?[scope] != nil else { return }
        var list = priorityOrder[scope.vaultId] ?? []
        if !list.contains(scope) {
            list.append(scope)
            priorityOrder[scope.vaultId] = list
        }
        ensureDrainLoop(for: scope.vaultId, engine: engine)
    }

    private func waitForScope(_ scope: SiteScope) async {
        while hasPendingApply(for: scope) {
            await withCheckedContinuation { continuation in
                scopeWaiters[scope, default: []].append(continuation)
            }
        }
    }

    private func popNextFrame(for vaultId: String) -> (SiteScope, Object)? {
        while var priority = priorityOrder[vaultId], !priority.isEmpty {
            let scope = priority.removeFirst()
            priorityOrder[vaultId] = priority
            if let frame = queuedFrames[vaultId]?.removeValue(forKey: scope) {
                return (scope, frame)
            }
        }
        while var order = queuedOrder[vaultId], !order.isEmpty {
            let scope = order.removeFirst()
            queuedOrder[vaultId] = order
            if let frame = queuedFrames[vaultId]?.removeValue(forKey: scope) {
                return (scope, frame)
            }
        }
        queuedFrames.removeValue(forKey: vaultId)
        queuedOrder.removeValue(forKey: vaultId)
        priorityOrder.removeValue(forKey: vaultId)
        return nil
    }

    private func ensureDrainLoop(for vaultId: String, engine: SyncEngine) {
        guard drainTasks[vaultId] == nil else { return }
        drainTasks[vaultId] = Task { @MainActor [weak self, weak engine] in
            guard let self, let engine else { return }
            await self.drainVaultQueue(vaultId: vaultId, engine: engine)
        }
    }

    private func drainVaultQueue(vaultId: String, engine: SyncEngine) async {
        applyingVaults.insert(vaultId)
        cookieObserverDebounce.removeValue(forKey: vaultId)?.cancel()
        defer {
            applyingVaults.remove(vaultId)
            clearActiveScope(for: vaultId)
            drainTasks.removeValue(forKey: vaultId)
            resumeAllWaiters(forVault: vaultId)
            flushVersionsIfDirty()
        }

        guard let space = engine.spaces.first(where: { $0.id == vaultId }),
              let cookieStore = space.store?.httpCookieStore
        else {
            queuedFrames.removeValue(forKey: vaultId)
            queuedOrder.removeValue(forKey: vaultId)
            priorityOrder.removeValue(forKey: vaultId)
            return
        }

        // Snapshot the vault's cookie jar ONCE per drain pass instead of twice per site.
        var cachedBySite = [String: [String: HTTPCookie]]()
        for cookie in await cookieStore.allCookies() {
            let bare = CookieCodec.bareDomain(cookie.domain)
            guard !bare.isEmpty, let siteKey = SiteKey.forHost(bare) else { continue }
            let key = CookieCodec.identityKey(CookieCodec.toWire(cookie))
            cachedBySite[siteKey, default: [:]][key] = cookie
        }

        var touchedSites = Set<String>()
        var wroteAnyCookie = false

        repeat {
            while !Task.isCancelled, !suspended, let (scope, frame) = popNextFrame(for: vaultId) {
                let siteKey = scope.siteKey
                guard !isSiteExcluded(siteKey, in: space),
                      let epoch = CookieCodec.intValue(frame["epoch"]),
                      let nodeId = frame["nodeId"] as? String
                else {
                    if queuedFrames[vaultId]?[scope] == nil { resumeWaiters(for: scope) }
                    continue
                }

                guard let joined = try? SiteFile.joinedOrigins(frame) else {
                    invalidStorage.insert(scope)
                    versions[versionKey(scope)]?.needsHydration = true
                    scheduleVersionsSave()
                    resumeWaiters(for: scope)
                    continue
                }
                invalidStorage.remove(scope)
                activeScope[vaultId] = scope
                notifyActiveScopeChanged()
                applying.insert(scope)

                let incomingCookies = (frame["cookies"] as? [Object] ?? []).filter { c in
                    let bare = CookieCodec.bareDomain(c["domain"] as? String ?? "")
                    return !bare.isEmpty && !isHostExcluded(bare, siteKey: siteKey, in: space)
                }
                let incomingOrigins = joined.filter { o in
                    guard let originStr = o["origin"] as? String, let url = URL(string: originStr) else { return false }
                    return space.includes(url) && SiteKey.forURL(url) == siteKey && SiteKey.origin(of: url) == originStr
                }

                let now = Date().timeIntervalSince1970
                var desiredByKey = [String: Object]()
                for wire in incomingCookies {
                    if !CookieCodec.isExpired(wire, now: now) {
                        desiredByKey[CookieCodec.identityKey(wire)] = wire
                    }
                }

                var siteCache = cachedBySite[siteKey] ?? [:]
                var siteCookiesChanged = false

                // Remove stale cookies for this siteKey that aren't in the incoming bundle
                for (key, existing) in Array(siteCache) {
                    let bare = CookieCodec.bareDomain(existing.domain)
                    guard !isHostExcluded(bare, siteKey: siteKey, in: space) else { continue }
                    if desiredByKey[key] == nil {
                        await cookieStore.deleteCookie(existing)
                        siteCache.removeValue(forKey: key)
                        wroteAnyCookie = true
                        siteCookiesChanged = true
                    }
                }

                // Apply added/changed cookies (including HttpOnly, Secure, SameSite)
                for (key, wire) in desiredByKey {
                    if let existing = siteCache[key], CookieCodec.matches(existing, wire: wire) {
                        continue
                    }
                    if let cookie = CookieCodec.toHTTPCookie(wire) {
                        await cookieStore.setCookie(cookie)
                        siteCache[key] = cookie
                        wroteAnyCookie = true
                        siteCookiesChanged = true
                    }
                }
                cachedBySite[siteKey] = siteCache
                touchedSites.insert(siteKey)

                let postWire = siteCache.values.compactMap { cookie -> Object? in
                    let bare = CookieCodec.bareDomain(cookie.domain)
                    guard !isHostExcluded(bare, siteKey: siteKey, in: space) else { return nil }
                    return CookieCodec.toWire(cookie)
                }
                let cookieDigest = CookieCodec.digest(postWire)
                lastObservedCookieDigests[scope] = cookieDigest

                // Stage origin storage only when storage changed (preserving already-hydrated
                // open tabs on cookie-only `preserveOrigins: true` updates).
                let previousVersion = versions[versionKey(scope)]
                let newStorageDigest = storageDigest(incomingOrigins)
                let storageChanged = previousVersion?.needsHydration != false || previousVersion?.storageDigest != newStorageDigest

                if storageChanged {
                    var originMap = pendingOrigins[vaultId] ?? [:]
                    for key in Array(originMap.keys) {
                        if let url = URL(string: key), SiteKey.forURL(url) == siteKey {
                            originMap.removeValue(forKey: key)
                        }
                    }
                    for originObj in incomingOrigins {
                        if let originStr = originObj["origin"] as? String {
                            originMap[originStr] = originObj
                        }
                    }
                    pendingOrigins[vaultId] = originMap
                }

                versions[versionKey(scope)] = SiteVersion(
                    epoch: epoch, nodeId: nodeId, cookieDigest: cookieDigest, storageDigest: newStorageDigest,
                    fileOrigins: joined.compactMap { ($0["opfs"] as? [Object])?.isEmpty == false ? $0["origin"] as? String : nil },
                    needsHydration: storageChanged && !incomingOrigins.isEmpty)
                scheduleVersionsSave()

                // If storage changed (or this is the first synced cookie arrival for a site
                // already open in a tab), hydrate/reload it so the user sees the synced session.
                let firstSyncedCookies = previousVersion == nil && siteCookiesChanged
                if storageChanged || firstSyncedCookies {
                    for tab in space.tabs {
                        guard let web = tab.view, space.includes(tab.url),
                              SiteKey.forURL(tab.url) == siteKey
                        else { continue }
                        var reloaded = false
                        if storageChanged,
                           let origin = SiteKey.origin(of: tab.url),
                           let payload = pendingOrigins[vaultId]?[origin] {
                            let changed = await hydrateOrigin(payload, in: web, vaultId: vaultId, origin: origin, engine: engine)
                            if changed {
                                web.reload()
                                reloaded = true
                            }
                        }
                        if firstSyncedCookies && !reloaded {
                            web.reload()
                        }
                    }
                }

                applying.remove(scope)
                clearActiveScope(for: vaultId)
                if queuedFrames[vaultId]?[scope] == nil {
                    resumeWaiters(for: scope)
                }
                // Yield between sites so UI interactions and prioritized navigations stay responsive.
                await Task.yield()
            }

            // Refresh digests once from WebKit's normalized cookie store after a batch write
            // so delayed observer callbacks see identical digests and never echo pushes back.
            if wroteAnyCookie, !touchedSites.isEmpty {
                let grouped = groupCookies(await cookieStore.allCookies(), in: space)
                for siteKey in touchedSites {
                    let scope = SiteScope(vaultId: vaultId, siteKey: siteKey)
                    let digest = CookieCodec.digest(grouped[siteKey] ?? [])
                    lastObservedCookieDigests[scope] = digest
                    if var ver = versions[versionKey(scope)] {
                        ver.cookieDigest = digest
                        versions[versionKey(scope)] = ver
                        versionsDirty = true
                    }
                }
                touchedSites.removeAll()
                wroteAnyCookie = false
            }
        } while !Task.isCancelled && !suspended && (queuedFrames[vaultId]?.isEmpty == false)
    }

    /// Synchronously enqueues an incoming `SiteBundleUpdate` into the vault's serial
    /// priority queue so any subsequent `prepareNavigation` can prioritize and await
    /// just its own site without blocking on an entire initial sync backlog.
    @discardableResult
    func enqueueBundleUpdate(_ frame: Object, engine: SyncEngine) -> Task<Void, Never>? {
        guard !suspended,
              let vaultId = frame["vaultId"] as? String,
              let siteKey = frame["siteKey"] as? String,
              CookieCodec.intValue(frame["epoch"]) != nil,
              frame["nodeId"] as? String != nil,
              let space = engine.spaces.first(where: { $0.id == vaultId }),
              !isSiteExcluded(siteKey, in: space),
              space.store?.httpCookieStore != nil
        else { return nil }

        let scope = SiteScope(vaultId: vaultId, siteKey: siteKey)
        let isNew = queuedFrames[vaultId]?[scope] == nil
        queuedFrames[vaultId, default: [:]][scope] = frame
        if isNew {
            queuedOrder[vaultId, default: []].append(scope)
        }
        ensureDrainLoop(for: vaultId, engine: engine)
        return Task { @MainActor [weak self] in
            await self?.waitForScope(scope)
        }
    }

    /// Applies an incoming `SiteBundleUpdate` from `sq` and waits for completion.
    func applyBundleUpdate(_ frame: Object, engine: SyncEngine) async {
        if let task = enqueueBundleUpdate(frame, engine: engine) {
            await task.value
        }
    }

    func recordApplied(_ frame: Object) {
        guard let vaultId = frame["vaultId"] as? String,
              let siteKey = frame["siteKey"] as? String,
              let epoch = CookieCodec.intValue(frame["epoch"]),
              let nodeId = frame["nodeId"] as? String,
              frame["applied"] as? Bool != false
        else { return }
        let scope = SiteScope(vaultId: vaultId, siteKey: siteKey)
        let key = versionKey(scope)
        var ver = versions[key] ?? SiteVersion(epoch: 0, nodeId: "", cookieDigest: "", storageDigest: "")
        ver.epoch = epoch
        ver.nodeId = nodeId
        versions[key] = ver
        saveVersions()
    }

    /// Returns any staged `localStorage` dictionary for `origin` in `vaultId` so a tab
    /// can inject a synchronous `.atDocumentStart` script before page scripts execute.
    func pendingLocalStorage(for url: URL, in space: Space) -> (origin: String, entries: [String: String])? {
        guard space.includes(url),
              let siteKey = SiteKey.forURL(url), !isSiteExcluded(siteKey, in: space),
              let origin = SiteKey.origin(of: url),
              let payload = pendingOrigins[space.id]?[origin],
              (payload["opfs"] as? [Object])?.isEmpty == true,
              let map = payload["localStorage"] as? [String: Any],
              !map.isEmpty
        else { return nil }
        var strings = [String: String]()
        for (k, v) in map { strings[k] = String(describing: v) }
        return (origin, strings)
    }

    func needsPreparation(for url: URL, in space: Space) -> Bool {
        guard space.includes(url), let siteKey = SiteKey.forURL(url),
              !isSiteExcluded(siteKey, in: space)
        else { return false }
        let scope = SiteScope(vaultId: space.id, siteKey: siteKey)
        return !activated.contains(scope) || hasPendingApply(for: scope)
    }

    /// Prioritizes and awaits any queued cookie hydration for `url`'s site BEFORE
    /// `WKWebView.load` sends the first HTTP request, and cooperatively activates
    /// the site with `sq` for fresh handoff.
    func prepareNavigation(to url: URL, in space: Space, engine: SyncEngine) async {
        guard space.includes(url), let siteKey = SiteKey.forURL(url),
              !isSiteExcluded(siteKey, in: space)
        else { return }
        engine.setForeground(vaultId: space.id, siteKey: siteKey)
        guard !suspended else { return }
        let scope = SiteScope(vaultId: space.id, siteKey: siteKey)

        // If a bundle for this site is already waiting in the bulk queue, apply it first.
        prioritize(scope, engine: engine)
        await waitForScope(scope)

        // Ask `sq` once per site per session to cooperatively flush any active desktop writer
        // before we make the first request on iOS.
        if engine.connected, !activated.contains(scope) {
            activated.insert(scope)
            try? await engine.activateSite(vaultId: space.id, siteKey: siteKey)
        }

        // Wait for any fresh `SiteBundleUpdate` delivered by `SiteActivate`.
        prioritize(scope, engine: engine)
        await waitForScope(scope)
    }

    /// Called after a `WKWebView` finishes loading a page. Hydrates any pending origin storage
    /// (IndexedDB/OPFS/localStorage) first; otherwise schedules a capture push of local changes.
    func handleDidFinishLoad(tab: Tab, in space: Space, engine: SyncEngine) async {
        guard !suspended, space.includes(tab.url),
              let web = tab.view,
              let origin = SiteKey.origin(of: tab.url),
              let siteKey = SiteKey.forURL(tab.url),
              !isSiteExcluded(siteKey, in: space)
        else { return }

        if let payload = pendingOrigins[space.id]?[origin] {
            let changed = await hydrateOrigin(payload, in: web, vaultId: space.id, origin: origin, engine: engine)
            if changed {
                web.reload()
                return
            }
        }

        // Capture any post-login localStorage/IndexedDB/OPFS changes after page settles
        let scope = SiteScope(vaultId: space.id, siteKey: siteKey)
        schedulePush(scope: scope, delay: .milliseconds(900), engine: engine)
    }

    func hydrateOrigin(_ payload: Object, in webView: WKWebView, vaultId: String, origin: String, engine: SyncEngine) async -> Bool {
        guard let url = URL(string: origin), let site = SiteKey.forURL(url), payload["origin"] as? String == origin,
              payload["opfsComplete"] as? Bool == true, let entries = payload["opfs"] as? [Object],
              let files = try? SiteFile.decode(entries, manifests: true), files.allSatisfy({ $0.origin == origin }),
              let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8),
              restoring[vaultId, default: []].insert(origin).inserted
        else { return false }
        defer { restoring[vaultId]?.remove(origin) }
        let scope = SiteScope(vaultId: vaultId, siteKey: site)
        guard !invalidStorage.contains(scope) else { return false }
        let previous = (localFiles[scope] ?? []).filter { $0.origin == origin }
        do {
            let restore = try SiteFileRestore(client: engine.requireClient(), vaultId: vaultId, files: files)
            let controller = webView.configuration.userContentController
            controller.addScriptMessageHandler(restore, contentWorld: .defaultClient, name: restore.name)
            defer {
                controller.removeScriptMessageHandler(forName: restore.name, contentWorld: .defaultClient)
                restore.cleanup()
            }
            let raw = try await webView.callAsyncJavaScript(
                SiteStorageBridge.hydrateFunctionBody,
                arguments: ["payloadJson": json, "restoreHandler": restore.name, "previousFiles": previous.map(\.wire)],
                in: nil, contentWorld: .defaultClient)
            if let text = raw as? String,
               let obj = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? Object,
               obj["ok"] as? Bool == true, let written = obj["files"] as? [Object],
               let current = pendingOrigins[vaultId]?[origin], storageDigest([current]) == storageDigest([payload])
            {
                let synced = try SiteFile.decode(written, manifests: true)
                localFiles[scope] = (localFiles[scope] ?? []).filter { $0.origin != origin } + synced
                pendingOrigins[vaultId]?.removeValue(forKey: origin)
                versions[versionKey(scope)]?.needsHydration = hasPending(scope)
                saveVersions()
                return obj["changed"] as? Bool == true
            }
        } catch {
            // Keep pending origin staged if page navigated away or DB was locked.
        }
        return false
    }

    private func hasPending(_ scope: SiteScope) -> Bool {
        pendingOrigins[scope.vaultId]?.keys.contains { key in
            guard let url = URL(string: key) else { return false }
            return SiteKey.forURL(url) == scope.siteKey
        } ?? false
    }

    private func handleCookieStoreChanged(vaultId: String, engine: SyncEngine) {
        guard !suspended, engine.connected, !applyingVaults.contains(vaultId) else { return }
        cookieObserverDebounce[vaultId]?.cancel()
        cookieObserverDebounce[vaultId] = Task { @MainActor [weak self, weak engine] in
            try? await Task.sleep(for: .milliseconds(350))
            guard !Task.isCancelled, let self, let engine, engine.connected,
                  !self.suspended, !self.applyingVaults.contains(vaultId),
                  let space = engine.spaces.first(where: { $0.id == vaultId }),
                  let cookieStore = space.store?.httpCookieStore
            else { return }
            let grouped = self.groupCookies(await cookieStore.allCookies(), in: space)
            guard !self.applyingVaults.contains(vaultId) else { return }
            var candidateSites = Set(grouped.keys)
            for scope in self.lastObservedCookieDigests.keys where scope.vaultId == vaultId {
                candidateSites.insert(scope.siteKey)
            }
            for key in self.versions.keys {
                let parts = key.split(separator: "\n", maxSplits: 1)
                if parts.count == 2 && String(parts[0]) == vaultId {
                    candidateSites.insert(String(parts[1]))
                }
            }
            for siteKey in candidateSites {
                let scope = SiteScope(vaultId: vaultId, siteKey: siteKey)
                guard !self.applying.contains(scope), !self.isSiteExcluded(siteKey, in: space) else { continue }
                let cookies = grouped[siteKey] ?? []
                let digest = CookieCodec.digest(cookies)
                let prev = self.lastObservedCookieDigests[scope] ?? self.versions[self.versionKey(scope)]?.cookieDigest
                if digest != prev {
                    self.lastObservedCookieDigests[scope] = digest
                    self.schedulePush(scope: scope, delay: .milliseconds(450), engine: engine)
                }
            }
        }
    }

    private func schedulePush(scope: SiteScope, delay: Duration, engine: SyncEngine) {
        guard !suspended else { return }
        siteDebounce[scope]?.cancel()
        siteDebounce[scope] = Task { @MainActor [weak self, weak engine] in
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled, let self, let engine, engine.connected,
                  !self.suspended else { return }
            _ = await self.flushSite(vaultId: scope.vaultId, siteKey: scope.siteKey, force: false, engine: engine)
        }
    }

    /// Handles a daemon `FlushRequest` (cooperative handoff to another paired device).
    func handleFlushRequest(_ frame: Object, engine: SyncEngine) async {
        guard let requestId = frame["requestId"] as? String,
              let vaultId = frame["vaultId"] as? String,
              let siteKey = frame["siteKey"] as? String
        else { return }
        let flushed = await flushSite(vaultId: vaultId, siteKey: siteKey, force: true, engine: engine)
        try? await engine.sendRaw([
            "tag": "FlushAck",
            "requestId": requestId,
            "flushed": flushed,
        ])
    }

    /// Flushes all open tabs' sites (used before app enters background).
    func flushAllOpenSites(engine: SyncEngine, deadline: ContinuousClock.Instant? = nil) async {
        let clock = ContinuousClock()
        for space in engine.spaces {
            var sites = Set<String>()
            for tab in space.tabs where space.includes(tab.url) {
                if let siteKey = SiteKey.forURL(tab.url), !isSiteExcluded(siteKey, in: space) {
                    sites.insert(siteKey)
                }
            }
            for siteKey in sites {
                if Task.isCancelled { return }
                var timeout: Duration?
                if let deadline {
                    let remaining = clock.now.duration(to: deadline)
                    guard remaining > .zero else { return }
                    timeout = remaining
                }
                _ = await flushSite(
                    vaultId: space.id, siteKey: siteKey, force: false, engine: engine, timeout: timeout)
            }
        }
    }

    /// Captures cookies and open-tab storage for `(vaultId, siteKey)` and pushes a
    /// `SiteBundlePush` if anything changed since the last synced version.
    @discardableResult
    func flushSite(
        vaultId: String, siteKey: String, force: Bool, engine: SyncEngine, timeout: Duration? = nil
    ) async -> Bool {
        guard engine.connected,
              let space = engine.spaces.first(where: { $0.id == vaultId }),
              !isSiteExcluded(siteKey, in: space),
              let cookieStore = space.store?.httpCookieStore
        else { return false }

        let scope = SiteScope(vaultId: vaultId, siteKey: siteKey)
        guard !applying.contains(scope) else { return false }

        let base = versions[versionKey(scope)]
        let cookies = groupCookies(await cookieStore.allCookies(), in: space)[siteKey] ?? []
        let cookieDigest = CookieCodec.digest(cookies)
        lastObservedCookieDigests[scope] = cookieDigest

        // Capture storage from open tabs on this site
        var origins = [Object]()
        var manifests = [SiteFile]()
        var captureFailed = invalidStorage.contains(scope) || hasPending(scope) || base?.needsHydration == true
        var seenOrigins = Set<String>()
        for tab in space.tabs {
            guard let web = tab.view, space.includes(tab.url),
                  SiteKey.forURL(tab.url) == siteKey,
                  let origin = SiteKey.origin(of: tab.url),
                  !seenOrigins.contains(origin)
            else { continue }
            // Never overwrite pending remote origin storage that hasn't been hydrated yet
            if pendingOrigins[vaultId]?[origin] != nil {
                captureFailed = true
                continue
            }
            seenOrigins.insert(origin)
            guard !captureFailed else { continue }
            do {
                let (captured, files) = try await captureOrigin(origin, in: web, vaultId: vaultId, engine: engine)
                if hasStorage(captured) || !files.isEmpty || base?.fileOrigins?.contains(origin) == true {
                    origins.append(captured)
                    manifests += files
                }
            } catch {
                captureFailed = true
            }
        }

        guard !Task.isCancelled, !applying.contains(scope), versions[versionKey(scope)] == base else { return false }
        let missingFiles = base?.fileOrigins?.contains { !seenOrigins.contains($0) } == true
        let preserveOrigins = seenOrigins.isEmpty || captureFailed || missingFiles || invalidStorage.contains(scope)
        let storageDigest = preserveOrigins ? (base?.storageDigest ?? "") : self.storageDigest(origins, files: manifests)

        // Skip pushing if nothing changed and not an explicit force flush
        if !force, let base, base.cookieDigest == cookieDigest, base.storageDigest == storageDigest {
            if !preserveOrigins { localFiles[scope] = manifests }
            return false
        }
        // Don't push completely empty bundles for never-synced sites
        if base == nil && cookies.isEmpty && origins.isEmpty {
            return false
        }

        let pushMsg: Object = [
            "tag": "SiteBundlePush",
            "vaultId": vaultId,
            "siteKey": siteKey,
            "baseEpoch": base?.epoch ?? 0,
            "baseNodeId": base?.nodeId ?? "",
            "preserveOrigins": preserveOrigins,
            "cookies": cookies,
            "origins": preserveOrigins ? [] : origins,
            "opfsManifests": preserveOrigins ? [] : manifests.map(\.wire),
        ]

        do {
            let reply: Object
            if let timeout {
                guard timeout > .zero else { return false }
                reply = try await engine.confirmedWithReply(pushMsg, timeout: timeout)
            } else {
                reply = try await engine.confirmedWithReply(pushMsg)
            }
            if let epoch = CookieCodec.intValue(reply["epoch"]),
               let nodeId = reply["nodeId"] as? String,
               reply["applied"] as? Bool != false
            {
                guard versions[versionKey(scope)] == base else { return false }
                if !preserveOrigins { localFiles[scope] = manifests }
                versions[versionKey(scope)] = SiteVersion(
                    epoch: epoch, nodeId: nodeId, cookieDigest: cookieDigest, storageDigest: storageDigest,
                    fileOrigins: preserveOrigins ? base?.fileOrigins : Array(Set(manifests.map(\.origin))),
                    needsHydration: preserveOrigins ? base?.needsHydration : false)
                saveVersions()
            }
            return true
        } catch {
            return false
        }
    }

    func captureOrigin(_ origin: String, in webView: WKWebView, vaultId: String, engine: SyncEngine)
        async throws -> (Object, [SiteFile])
    {
        guard let url = URL(string: origin), let site = SiteKey.forURL(url) else { throw URLError(.badURL) }
        let scope = SiteScope(vaultId: vaultId, siteKey: site)
        let raw = try await webView.callAsyncJavaScript(
            SiteStorageBridge.captureFunctionBody,
            arguments: ["expectedOrigin": origin, "bridgeToken": SiteStorageBridge.bridgeToken],
            in: nil, contentWorld: .page)
        guard let text = raw as? String, var obj = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? Object,
              obj["origin"] as? String == origin, CookieCodec.intValue(obj["skippedRecords"]) == 0
        else { throw BrowserError("Incomplete site snapshot.") }
        let files = try await SiteFile.capture(
            in: webView, origin: origin, vaultId: vaultId, client: engine.requireClient(), previous: localFiles[scope] ?? [])
        obj["opfs"] = []
        obj.removeValue(forKey: "opfsComplete")
        obj.removeValue(forKey: "opfsFileCount")
        if files.isEmpty { obj["opfsComplete"] = true }
        else { obj["opfsFileCount"] = files.count }
        return (obj, files)
    }

    private func hasStorage(_ origin: Object) -> Bool {
        if let ls = origin["localStorage"] as? [String: Any], !ls.isEmpty { return true }
        if let idb = origin["indexedDb"] as? [Any], !idb.isEmpty { return true }
        if let opfs = origin["opfs"] as? [Any], !opfs.isEmpty { return true }
        return false
    }

    private func storageDigest(_ states: [Object], files: [SiteFile] = []) -> String {
        let byOrigin = Dictionary(grouping: files, by: \.origin)
        let origins = states.map { state -> Object in
            var result = state
            result.removeValue(forKey: "opfsFileCount")
            result["opfsComplete"] = true
            let origin = state["origin"] as? String ?? ""
            let refs = byOrigin[origin]?.map(\.wire) ?? (state["opfs"] as? [Object] ?? [])
            let contents: [Object] = refs.map { file in file.filter { $0.key != "lastModified" } }
            result["opfs"] = contents.sorted { ($0["path"] as? String ?? "") < ($1["path"] as? String ?? "") }
            return result
        }.sorted { ($0["origin"] as? String ?? "") < ($1["origin"] as? String ?? "") }
        guard !origins.isEmpty,
              let data = try? JSONSerialization.data(withJSONObject: origins, options: [.sortedKeys])
        else { return "" }
        return SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }
}
