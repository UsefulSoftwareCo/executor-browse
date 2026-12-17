import SwiftUI
import UIKit
import WebKit

enum Panel: String, Identifiable {
    case drawer, search, newTab, site, settings, newSpace, editSpace, pairing, library, history
    var id: String { rawValue }
}

@MainActor @Observable
final class SyncEngine {
    let siteSync: SiteSyncCoordinator
    let duoAvoidance: DuoAvoidanceCoordinator
    private let core = EmbeddedCore()
    private let directory: URL
    private let clientID: String
    private let deviceName: String
    private var daemon: Daemon?
    private var serial: Task<Void, Never>?
    private var retry: Task<Void, Never>?
    private var debounce: Task<Void, Never>?
    private var foreground = false
    private var lifecycleGeneration = 0
    private var backgroundCheckpoint: Task<Void, Never>?
    private var backgroundExpiry: Task<Void, Never>?
    private var backgroundExpiryGeneration = 0
    private var backgroundTaskID: UIBackgroundTaskIdentifier = .invalid
    private var backgroundTaskGeneration = 0
    private(set) var foregroundGeneration = 0
    private(set) var foregroundSite: ForegroundSite?
    private var foregroundSyncedSite: ForegroundSite?
    private var foregroundDirty = false
    private var foregroundLeaseSupported = true
    private var foregroundDrain: Task<Void, Never>?
    private var leaseRenewal: Task<Void, Never>?
    private let foregroundLeaseMs = 15_000
    private(set) var connected = false
    private(set) var spaces = [Space]()
    private(set) var selectedID: String
    private(set) var hosting: Hosting?
    private(set) var conflicts = [Conflict]()
    private(set) var progress: SyncProgress?
    private(set) var duoGeometry = DuoCutoutGeometry.none
    var panel: Panel?
    private(set) var showingHome = false
    var failure: String?

    var current: Space? { spaces.first { $0.id == selectedID } ?? spaces.first }
    var syncing: Bool { connected && hosting?.running == true && hosting?.restoreRequired == false }

    init(
        directory: URL = URL.applicationSupportDirectory.appending(path: "Squishy"),
        defaults: UserDefaults = .standard, name: String? = nil,
        duoAdvisor: any DuoLayoutAdvisor = FoundationModelsDuoAdvisor()
    ) {
        self.directory = directory
        self.siteSync = SiteSyncCoordinator(directory: directory)
        self.duoAvoidance = DuoAvoidanceCoordinator(defaults: defaults, advisor: duoAdvisor)
        deviceName = name ?? UIDevice.current.name
        clientID = defaults.string(forKey: "browserID") ?? "ios-" + UUID().uuidString.lowercased()
        defaults.set(clientID, forKey: "browserID")
        selectedID = defaults.string(forKey: "selectedSpace") ?? "personal"
        self.defaults = defaults
    }

    func updateDuoGeometry(_ next: DuoCutoutGeometry) {
        guard duoGeometry != next else { return }
        duoGeometry = next
    }

    func refreshDuoAvoidance() {
        for space in spaces {
            for tab in space.tabs {
                tab.applyDuoLayout()
            }
        }
    }
    private let defaults: UserDefaults

    // Serialize rebinds, edits and lifecycle transitions. The socket reader always
    // runs independently so an Ack can complete the operation at the front.
    @discardableResult
    func perform(_ operation: @escaping @MainActor () async throws -> Void) -> Task<Void, Never> {
        let previous = serial
        let task = Task {
            await previous?.value
            do {
                try await operation()
            } catch is CancellationError, URLError.cancelled {
                // Closing the daemon session during suspension cancels in-flight requests.
            } catch {
                failure = error.localizedDescription
            }
        }
        serial = task
        return task
    }

    func setForeground(vaultId: String, siteKey: String?) {
        applyForeground(siteKey.map { ForegroundSite(vaultId: vaultId, siteKey: $0) })
    }

    func foreground(_ tab: Tab, in space: Space) {
        guard space.includes(tab.url), let siteKey = SiteKey.forURL(tab.url) else { return }
        applyForeground(ForegroundSite(vaultId: space.id, siteKey: siteKey))
    }

    func clearForeground() {
        applyForeground(nil)
    }

    func refreshForeground() {
        guard foreground else {
            if foregroundSite != nil || foregroundSyncedSite != nil { clearForeground() }
            return
        }
        if let space = current, let tab = space.current, space.includes(tab.url),
            let siteKey = SiteKey.forURL(tab.url)
        {
            applyForeground(ForegroundSite(vaultId: space.id, siteKey: siteKey))
        } else {
            applyForeground(nil)
        }
    }

    private var currentTabForegroundSite: ForegroundSite? {
        guard let space = current, let tab = space.current, space.includes(tab.url),
            let siteKey = SiteKey.forURL(tab.url)
        else { return nil }
        return ForegroundSite(vaultId: space.id, siteKey: siteKey)
    }

    private func applyForeground(_ next: ForegroundSite?) {
        foregroundGeneration += 1
        let changed = next != foregroundSite
        foregroundSite = next
        let needsSync = next != foregroundSyncedSite
        if changed || (needsSync && foregroundDrain == nil) {
            foregroundDirty = true
        }
        if connected && foregroundLeaseSupported && (foreground || next == nil) {
            startForegroundDrain()
        }
        if next == nil || !foregroundLeaseSupported {
            stopLeaseRenewal()
        } else if foreground {
            startLeaseRenewal()
        }
    }

    private func resetForegroundLeaseState() {
        stopLeaseRenewal()
        foregroundDrain?.cancel()
        foregroundDrain = nil
        foregroundGeneration += 1
        foregroundSite = nil
        foregroundSyncedSite = nil
        foregroundDirty = false
        foregroundLeaseSupported = true
    }

    private func startForegroundDrain() {
        guard foregroundLeaseSupported, foregroundDrain == nil else { return }
        foregroundDrain = Task { @MainActor [weak self] in
            await self?.drainForeground()
        }
    }

    private func drainForeground() async {
        defer { foregroundDrain = nil }
        while !Task.isCancelled {
            guard foregroundLeaseSupported else {
                foregroundDirty = false
                stopLeaseRenewal()
                return
            }
            let desired = foregroundSite
            let generation = foregroundGeneration
            guard desired != foregroundSyncedSite || foregroundDirty else { return }
            guard let daemon, connected else { return }
            foregroundDirty = false
            if let desired {
                let status = (try? await daemon.http(
                    "sync/foreground", method: "POST",
                    body: [
                        "vaultId": desired.vaultId, "siteKey": desired.siteKey,
                        "leaseMs": foregroundLeaseMs, "generation": generation,
                    ])) ?? 0
                if status == 404 {
                    foregroundLeaseSupported = false
                    foregroundSyncedSite = nil
                    foregroundDirty = false
                    stopLeaseRenewal()
                    return
                }
                guard (200..<300).contains(status) else {
                    foregroundDirty = true
                    return
                }
                foregroundSyncedSite = desired
            } else if let synced = foregroundSyncedSite {
                let status = (try? await daemon.http(
                    "sync/foreground", method: "DELETE",
                    query: ["vaultId": synced.vaultId, "generation": String(generation)])) ?? 0
                if status == 404 {
                    foregroundLeaseSupported = false
                    foregroundSyncedSite = nil
                    foregroundDirty = false
                    stopLeaseRenewal()
                    return
                }
                guard (200..<300).contains(status) else {
                    foregroundDirty = true
                    return
                }
                foregroundSyncedSite = nil
            } else {
                foregroundDirty = false
                return
            }
            if foregroundSite == desired && foregroundGeneration == generation {
                foregroundDirty = false
            }
        }
    }

    private func startLeaseRenewal() {
        guard foreground, foregroundLeaseSupported, foregroundSite != nil else { return }
        guard leaseRenewal == nil else { return }
        leaseRenewal = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(5)) } catch { return }
                guard !Task.isCancelled, let self, self.foreground,
                    self.foregroundLeaseSupported, self.foregroundSite != nil
                else {
                    return
                }
                self.foregroundGeneration += 1
                self.foregroundDirty = true
                self.startForegroundDrain()
            }
        }
    }

    private func stopLeaseRenewal() {
        leaseRenewal?.cancel()
        leaseRenewal = nil
    }

    func sceneChanged(_ phase: ScenePhase) {
        switch phase {
        case .active:
            lifecycleGeneration += 1
            let generation = lifecycleGeneration
            backgroundCheckpoint?.cancel()
            backgroundCheckpoint = nil
            endCheckpointTask()
            foreground = true
            retry?.cancel()
            retry = nil
            enqueueActivate(generation: generation)
        case .inactive:
            lifecycleGeneration += 1
            foreground = false
            retry?.cancel()
            retry = nil
            debounce?.cancel()
            debounce = nil
            stopLeaseRenewal()
            clearForeground()
        case .background:
            lifecycleGeneration += 1
            let generation = lifecycleGeneration
            foreground = false
            retry?.cancel()
            retry = nil
            debounce?.cancel()
            debounce = nil
            stopLeaseRenewal()
            clearForeground()
            beginCheckpointTask(generation: generation)
            let deadline = ContinuousClock().now.advanced(by: .seconds(20))
            backgroundCheckpoint = perform { [weak self] in
                guard let self else { return }
                defer { self.endCheckpointTask(ifGeneration: generation) }
                await self.suspendBody(deadline: deadline, generation: generation)
            }
        @unknown default:
            break
        }
    }

    func expireBackground() {
        lifecycleGeneration += 1
        let generation = lifecycleGeneration
        if backgroundTaskID != .invalid {
            backgroundTaskGeneration = generation
        }
        backgroundCheckpoint?.cancel()
        backgroundCheckpoint = nil
        retry?.cancel()
        retry = nil
        debounce?.cancel()
        debounce = nil
        resetForegroundLeaseState()
        siteSync.beginSuspension()
        siteSync.detachAll()
        connected = false
        let client = daemon
        daemon = nil
        client?.close()
        let coreRef = core
        backgroundExpiryGeneration = generation
        backgroundExpiry = Task { @MainActor [weak self] in
            defer {
                if let self {
                    if self.backgroundExpiryGeneration == generation {
                        self.backgroundExpiry = nil
                    }
                    self.endCheckpointTask(ifGeneration: generation)
                }
            }
            guard let self, self.lifecycleGeneration == generation else { return }
            await coreRef.stop(timeoutMs: 250)
        }
    }

    private func beginCheckpointTask(generation: Int) {
        endCheckpointTask()
        backgroundTaskGeneration = generation
        backgroundTaskID = UIApplication.shared.beginBackgroundTask(withName: "Executor Browse checkpoint") {
            [weak self] in
            MainActor.assumeIsolated {
                if let self { self.expireBackground() }
            }
        }
    }

    private func endCheckpointTask(ifGeneration generation: Int? = nil) {
        if let generation, backgroundTaskGeneration != generation { return }
        guard backgroundTaskID != .invalid else { return }
        let token = backgroundTaskID
        backgroundTaskID = .invalid
        UIApplication.shared.endBackgroundTask(token)
    }

    @discardableResult
    private func enqueueActivate(generation: Int) -> Task<Void, Never> {
        perform { [weak self] in
            guard let self else { return }
            try await self.activateBody(generation: generation)
            #if DEBUG && targetEnvironment(simulator)
                if let raw = ProcessInfo.processInfo.environment["SQ_START_URL"],
                    let url = Address.resolve(raw),
                    let space = self.current,
                    space.current?.url != url
                {
                    self.open(url, in: space, newTab: false)
                }
                if let panelRaw = ProcessInfo.processInfo.environment["SQ_START_PANEL"],
                    let panel = Panel(rawValue: panelRaw)
                {
                    self.panel = panel
                }
            #endif
        }
    }

    func activate() async {
        lifecycleGeneration += 1
        let generation = lifecycleGeneration
        backgroundCheckpoint?.cancel()
        backgroundCheckpoint = nil
        foreground = true
        retry?.cancel()
        retry = nil
        await enqueueActivate(generation: generation).value
    }

    private func activateBody(generation: Int) async throws {
        retry?.cancel()
        retry = nil
        if let expiry = backgroundExpiry {
            await expiry.value
        }
        guard foreground, lifecycleGeneration == generation else { return }
        siteSync.endSuspension()
        if connected {
            failure = nil
            siteSync.attachObservers(for: spaces, engine: self)
            refreshForeground()
            return
        }
        let endpoint = try await core.start(in: directory, name: deviceName)
        guard foreground, lifecycleGeneration == generation else { return }
        foregroundLeaseSupported = true
        let client = Daemon(endpoint)
        daemon?.close()
        daemon = client
        client.onEvent = { [weak self] event in self?.event(event) }
        client.onClose = { [weak self] _ in
            self?.connected = false
            self?.scheduleRetry()
        }
        do {
            try await reconcile(client, rebind: true)
            guard foreground, lifecycleGeneration == generation else {
                connected = false
                client.close()
                if daemon === client { daemon = nil }
                return
            }
            try await refreshStatus()
            try await flush()
            current?.current?.activate()
        } catch {
            connected = false
            client.close()
            if daemon === client { daemon = nil }
            scheduleRetry()
            throw error
        }
        failure = nil
        if foreground && lifecycleGeneration == generation {
            refreshForeground()
            startLeaseRenewal()
        }
    }

    private func scheduleRetry() {
        guard foreground else { return }
        retry?.cancel()
        retry = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled, let self, self.foreground else { return }
            self.retry = nil
            await self.activate()
        }
    }

    func suspend(
        deadline: ContinuousClock.Instant = ContinuousClock().now.advanced(by: .seconds(20))
    ) async {
        let generation = lifecycleGeneration
        await enqueueSuspend(deadline: deadline, generation: generation).value
    }

    @discardableResult
    private func enqueueSuspend(deadline: ContinuousClock.Instant, generation: Int) -> Task<Void, Never> {
        perform { [weak self] in
            guard let self else { return }
            await self.suspendBody(deadline: deadline, generation: generation)
        }
    }

    private func suspendBody(deadline: ContinuousClock.Instant, generation: Int) async {
        let clock = ContinuousClock()
        func stillCurrent() -> Bool {
            lifecycleGeneration == generation && !Task.isCancelled
        }
        guard stillCurrent() else { return }
        foreground = false
        retry?.cancel()
        retry = nil
        debounce?.cancel()
        debounce = nil
        stopLeaseRenewal()
        clearForeground()
        siteSync.beginSuspension()
        let remainingMs = millisecondsRemaining(until: deadline, clock: clock)
        let settleMs = min(1500, max(0, remainingMs / 4))
        if settleMs > 0 {
            let settleDeadline = clock.now.advanced(by: .milliseconds(settleMs))
            await siteSync.settleActiveApplies(until: settleDeadline)
        }
        guard stillCurrent() else { return }
        siteSync.detachAll()
        guard stillCurrent() else { return }
        if connected, daemon != nil {
            await siteSync.flushAllOpenSites(engine: self, deadline: deadline)
            guard stillCurrent() else { return }
            do {
                try await flush(deadline: deadline)
            } catch {
                // Background checkpoint timeouts are routine; dirty state retries on foreground.
            }
        }
        guard stillCurrent() else { return }
        connected = false
        let client = daemon
        daemon = nil
        client?.close()
        let remaining = millisecondsRemaining(until: deadline, clock: clock)
        await core.stop(timeoutMs: UInt64(max(0, remaining)))
    }

    private func millisecondsRemaining(until deadline: ContinuousClock.Instant, clock: ContinuousClock)
        -> Int64
    {
        let remaining = clock.now.duration(to: deadline)
        let components = remaining.components
        let milliseconds =
            components.seconds * 1000 + components.attoseconds / 1_000_000_000_000_000
        return max(0, milliseconds)
    }

    func requireClient() throws -> Daemon {
        guard let daemon else { throw BrowserError("Executor Browse is starting. Please try again.") }
        return daemon
    }

    private func reconcile(_ client: Daemon, rebind: Bool = false) async throws {
        let list = try await client.api("vaults", Vaults.self).vaults
        let old = spaces
        let next = list.map { vault in
            if let space = old.first(where: { $0.vault.instanceId == vault.instanceId }) {
                space.vault = vault
                return space
            }
            return Space(vault, defaults: defaults)
        }
        let changed = next.map(\.vault.instanceId) != old.map(\.vault.instanceId)
        spaces = next
        if let current { selectedID = current.id }
        guard rebind || changed else { return }

        connected = false
        var hello: Object = [
            "tag": "Hello", "protocolVersion": 1, "clientId": clientID, "clientKind": "ios",
            "deviceName": deviceName,
            "capabilities": [
                "site-bundles", "flush", "apply-bundle", "bookmarks", "history",
                "tabs-sync", "multi-vault", "space-metadata",
                "cookie-snapshots", "session-cookie-preservation", "opfs", "opfs-ranges",
            ],
            "vaultBindings": spaces.map(\.binding),
            "siteHeads": siteSync.knownHeads,
        ]
        if let foreground = currentTabForegroundSite {
            hello["foregroundSite"] = [
                "vaultId": foreground.vaultId, "siteKey": foreground.siteKey,
            ]
        }
        try await client.connect(hello: hello)
        connected = true
        siteSync.attachObservers(for: spaces, engine: self)
        for space in spaces {
            try await refreshTabs(in: space)
            try await refreshItems(in: space)
        }
        current?.current?.activate()
        refreshForeground()
    }

    func event(_ frame: Object) {
        switch frame["tag"] as? String {
        case "VaultsChanged":
            perform { [self] in try await reconcile(requireClient()) }
        case "HostingStatusChanged", "SiteConflictDetected":
            perform { [self] in try await refreshStatus() }
        case "SpaceMetadataSync":
            do {
                let data = try JSONSerialization.data(withJSONObject: frame["spaces"] ?? [])
                let items = try JSONDecoder().decode([SpaceMetadata].self, from: data)
                for space in spaces {
                    let candidates = items.filter { $0.vaultId == space.id && $0.deleted != true }
                    space.metadata = candidates.max { $0.updatedAt < $1.updatedAt }
                }
            } catch { failure = error.localizedDescription }
        case "BookmarksSync", "HistorySync":
            guard frame["more"] as? Bool != true, frame["full"] as? Bool != true,
                let space = spaces.first(where: { $0.id == frame["vaultId"] as? String })
            else { return }
            // Read the merged collection including our own writes, which the
            // server deliberately omits from the stream. Reads never send deltas.
            perform { [self] in try await refreshItems(in: space) }
        case "SiteBundleUpdate":
            siteSync.enqueueBundleUpdate(frame, engine: self)
        case "SiteBundleApplied":
            siteSync.recordApplied(frame)
        case "FlushRequest":
            Task { @MainActor [self] in
                await siteSync.handleFlushRequest(frame, engine: self)
            }
        case "SyncProgress":
            do {
                progress = try SyncProgress.decode(event: frame)
            } catch {
                // Diagnostics updates are best-effort; refreshStatus recovers.
            }
        case "Error":
            failure = frame["message"] as? String
        default:
            break
        }
    }

    func refreshStatus() async throws {
        let client = try requireClient()
        hosting = try await client.api("hosting/status", Hosting.self)
        conflicts = try await client.api("conflicts", Conflicts.self).conflicts
        progress = try await client.apiIfPresent("sync/progress", SyncProgress.self)
    }

    func refreshProgressQuietly() async {
        guard !Task.isCancelled, foreground, connected, let client = daemon else { return }
        if let nextProgress = try? await client.apiIfPresent("sync/progress", SyncProgress.self) {
            guard !Task.isCancelled, foreground, connected, daemon === client else { return }
            progress = nextProgress
        }
        guard !Task.isCancelled, foreground, connected, daemon === client else { return }
        if let nextHosting = try? await client.api("hosting/status", Hosting.self) {
            guard !Task.isCancelled, foreground, connected, daemon === client else { return }
            hosting = nextHosting
        }
        guard !Task.isCancelled, foreground, connected, daemon === client else { return }
        if let nextConflicts = try? await client.api("conflicts", Conflicts.self).conflicts {
            guard !Task.isCancelled, foreground, connected, daemon === client else { return }
            conflicts = nextConflicts
        }
    }

    func displayState(for space: SpaceSyncProgress) -> SyncState {
        space.state.overlaid(localApplying: siteSync.localProgress()[space.vaultId] == .applying)
    }

    func tabDidDiscard(_ tab: Tab, in space: Space) {
        guard foregroundSite?.vaultId == space.id else { return }
        if space.current?.id == tab.id { clearForeground() }
    }

    func refreshTabs(in space: Space) async throws {
        let tabs = try await requireClient().api("tabs?vault=\(space.id)", Tabs.self).tabs
        space.remote = tabs.filter { $0.device != clientID && $0.address != nil }
        guard !space.restored else { return }
        space.restored = true
        for row in tabs where row.device == clientID {
            guard let url = row.address, space.includes(url) else { continue }
            let tab = Tab(url, in: space, engine: self, restoredTitle: row.title ?? "")
            space.tabs.append(tab)
            if row.active == true { space.selected = tab.id }
        }
        if space.selected == nil { space.selected = space.tabs.first?.id }
    }

    private func refreshItems(in space: Space) async throws {
        let client = try requireClient()
        let query = "?vault=\(space.id)&limit=5000"
        space.bookmarks = try await client.api("bookmarks" + query, Bookmarks.self).bookmarks.filter {
            $0.address != nil
        }
        space.history = try await client.api("history" + query, History.self).history
            .filter { $0.address != nil }.sorted { ($0.lastVisitTime ?? 0) > ($1.lastVisitTime ?? 0) }
    }

    func showHome() {
        current?.current?.snapshot()
        showingHome = true
        panel = nil
    }

    func select(_ space: Space, tab: Tab? = nil) {
        guard spaces.contains(where: { $0 === space }) else { return }
        current?.current?.snapshot()
        showingHome = false
        selectedID = space.id
        defaults.set(selectedID, forKey: "selectedSpace")
        if let tab {
            space.selected = tab.id
            changed(space)
        }
        space.current?.activate()
        refreshForeground()
    }

    func open(_ url: URL, in space: Space, newTab: Bool = true) {
        guard Address.web(url.absoluteString) != nil else { return }
        if newTab || space.current == nil {
            let tab = Tab(url, in: space, engine: self)
            space.tabs.append(tab)
            select(space, tab: tab)
        } else {
            select(space)
            space.current?.navigate(url)
            changed(space)
        }
        refreshForeground()
        panel = nil
    }

    func close(_ tab: Tab, in space: Space) {
        guard let index = space.tabs.firstIndex(where: { $0 === tab }) else { return }
        tab.discard()
        space.tabs.remove(at: index)
        if space.selected == tab.id {
            space.selected = space.tabs.isEmpty ? nil : space.tabs[min(index, space.tabs.count - 1)].id
            if space === current { space.current?.activate() }
        }
        changed(space)
        refreshForeground()
    }

    func changed(_ space: Space) {
        space.revision += 1
        space.dirty = true
        debounce?.cancel()
        debounce = nil
        guard foreground else { return }
        debounce = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(300))
            guard !Task.isCancelled, let self, self.connected else { return }
            self.perform { try await self.flush() }
        }
    }

    func flush() async throws {
        try await flush(deadline: nil)
    }

    private func flush(deadline: ContinuousClock.Instant?) async throws {
        let client = try requireClient()
        let dirty = spaces.filter(\.dirty).map { ($0, $0.revision) }
        let clock = ContinuousClock()
        for (space, _) in dirty {
            if let deadline, clock.now.duration(to: deadline) <= .zero { throw URLError(.timedOut) }
            try await client.send(space.snapshot)
        }
        let timeout: Duration
        if let deadline {
            let remaining = clock.now.duration(to: deadline)
            guard remaining > .zero else { throw URLError(.timedOut) }
            timeout = remaining
        } else {
            timeout = .seconds(5)
        }
        // TabsSnapshot has no Ack. Pong follows the snapshot commit on this socket.
        try await client.confirmedWithReply(["tag": "Ping"], timeout: timeout)
        for (space, revision) in dirty where space.revision == revision { space.dirty = false }
    }

    func visit(_ tab: Tab, in space: Space) {
        let url = tab.url.absoluteString
        guard space.includes(tab.url) else { return }
        let title = tab.title
        let time = Date().timeIntervalSince1970 * 1000
        perform { [self] in
            guard connected, spaces.contains(where: { $0 === space }) else { return }
            let count = space.history.first { $0.url == url }?.visitCount ?? 0
            try await delta(
                "HistoryDelta", space,
                upserts: [
                    ["url": url, "title": title, "lastVisitTime": time, "visitCount": count + 1]
                ])
        }
    }

    func toggleBookmark(_ tab: Tab, in space: Space) async throws {
        let url = tab.url.absoluteString
        if let entry = space.bookmarks.first(where: { $0.url == url }) {
            try await remove(entry, from: space, bookmark: true)
        } else {
            try await delta(
                "BookmarksDelta", space,
                upserts: [
                    [
                        "id": UUID().uuidString, "url": url, "title": tab.title,
                        "dateAdded": Date().timeIntervalSince1970 * 1000,
                    ]
                ])
        }
    }

    func remove(_ entry: Entry, from space: Space, bookmark: Bool) async throws {
        try await delta(bookmark ? "BookmarksDelta" : "HistoryDelta", space, deletes: [entry.key])
    }

    private func delta(_ tag: String, _ space: Space, upserts: [Object] = [], deletes: [String] = []) async throws
    {
        guard spaces.contains(where: { $0 === space }) else { throw CancellationError() }
        try await requireClient().confirmed([
            "tag": tag, "vaultId": space.id, "upserts": upserts, "deletes": deletes,
        ])
        try await refreshItems(in: space)
        if tag == "BookmarksDelta" { changed(space) }
    }

    func save(_ existing: Space?, name: String, color: String, icon: String) async throws {
        let client = try requireClient()
        let vault: Vault
        if let existing {
            try await client.change("vaults/\(existing.id)", ["name": name, "color": color], method: "PATCH")
            vault = existing.vault
        } else {
            vault = try await client.api(
                "vaults", Created.self, method: "POST", body: ["name": name, "color": color]
            ).vault
        }
        try await reconcile(client)
        guard let space = spaces.first(where: { $0.vault.instanceId == vault.instanceId }) else {
            throw BrowserError("Identity changed. Reopen Spaces and try again.")
        }
        let meta: Object = [
            "spaceId": space.metadata?.spaceId ?? "ios-\(space.id)",
            "contextId": space.metadata?.contextId ?? "ios-\(space.id)",
            "vaultId": space.id, "name": name, "color": color, "icon": icon,
        ]
        try await client.confirmed(["tag": "SpaceMetadataUpdate", "spaces": [meta]])
        select(space)
    }

    func delete(_ space: Space) async throws {
        let client = try requireClient()
        try await client.change("vaults/\(space.id)", [:], method: "DELETE")
        defaults.removeObject(forKey: "excluded.\(space.vault.instanceId)")
        try await reconcile(client)
        try await space.retire()
        refreshForeground()
    }

    func makeDefault(_ space: Space) async throws {
        let client = try requireClient()
        try await client.change("vaults/\(space.id)", ["makeDefault": true], method: "PATCH")
        try await reconcile(client)
    }

    func setSync(_ enabled: Bool) async throws {
        try await requireClient().change("hosting/enabled", ["enabled": enabled])
        try await refreshStatus()
    }

    func deviceAction(_ action: String, peer: Peer? = nil) async throws {
        guard let hosting else { return }
        var body: Object = ["pairingRevision": hosting.pairingRevision]
        if let peer { body["deviceId"] = peer.id }
        try await requireClient().change("hosting/\(action)", body)
        try await refreshStatus()
    }

    func ticket(_ ids: Set<String>) async throws -> String {
        guard !ids.isEmpty else { throw BrowserError("Choose an Identity to share.") }
        if hosting?.running != true { try await setSync(true) }
        return try await requireClient().api(
            "hosting/pair", Ticket.self, method: "POST",
            body: ["vaultIds": ids.sorted()]
        ).code
    }

    func join(_ code: String) async throws {
        let code = code.trimmingCharacters(in: .whitespacesAndNewlines)
        guard code.hasPrefix("sq-pair:") else { throw BrowserError("Enter an Executor Browse pairing code.") }
        let client = try requireClient()
        if hosting?.running != true { try await setSync(true) }
        try await client.change("hosting/connect", ["host": "iroh", "code": code])
        try await reconcile(client)
        try await refreshStatus()
    }

    func sendRaw(_ frame: Object) async throws {
        try await requireClient().send(frame)
    }

    @discardableResult
    func confirmedWithReply(_ frame: Object, timeout: Duration = .seconds(5)) async throws -> Object {
        try await requireClient().confirmedWithReply(frame, timeout: timeout)
    }

    @discardableResult
    func activateSite(vaultId: String, siteKey: String) async throws -> Object {
        let reply = try await requireClient().confirmedWithReply(
            [
                "tag": "SiteActivate",
                "vaultId": vaultId,
                "siteKey": siteKey,
            ],
            timeout: .milliseconds(1500))
        // Drain any SiteBundleUpdate already queued on the loopback socket behind SiteActivated.
        _ = try? await requireClient().confirmedWithReply(["tag": "Ping"], timeout: .milliseconds(750))
        return reply
    }

    @discardableResult
    func flushSite(vaultId: String, siteKey: String, force: Bool = false, timeout: Duration? = nil) async -> Bool {
        await siteSync.flushSite(
            vaultId: vaultId, siteKey: siteKey, force: force, engine: self, timeout: timeout)
    }

    func setExcluded(_ host: String, _ exclude: Bool, in space: Space) {
        space.setExcluded(host, exclude)
        siteSync.handleExclusionChanged(host: host, excluded: exclude, in: space)
        changed(space)
    }

    func resolve(_ conflict: Conflict, restore: Bool) async throws {
        let action = restore ? "restore" : "dismiss"
        try await requireClient().change("conflicts/\(conflict.id)/\(action)", ["vaultId": conflict.vaultId])
        try await refreshStatus()
    }
}
