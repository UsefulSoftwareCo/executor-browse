import CryptoKit
import SwiftUI
import WebKit

struct Receipt: Decodable { let ok: Bool }
struct Vaults: Decodable { let vaults: [Vault] }
struct Created: Decodable { let vault: Vault }
struct Ticket: Decodable { let code: String }
struct Bookmarks: Decodable { let bookmarks: [Entry] }
struct History: Decodable { let history: [Entry] }
struct Tabs: Decodable { let tabs: [SyncedTab] }
struct Conflicts: Decodable { let conflicts: [Conflict] }

struct Vault: Decodable, Equatable {
    let vaultId, instanceId, name, color: String
    let isDefault: Bool

    var storeID: UUID {
        var bytes = Array(SHA256.hash(data: Data("sq.webkit.v1/\(vaultId)/\(instanceId)".utf8)).prefix(16))
        bytes[6] = (bytes[6] & 0x0f) | 0x80
        bytes[8] = (bytes[8] & 0x3f) | 0x80
        return bytes.withUnsafeBytes { UUID(uuid: $0.loadUnaligned(as: uuid_t.self)) }
    }
}

struct Hosting: Decodable {
    let enabled, running, restoreRequired, irohOnline: Bool
    let pairingRevision: String
    let pairedDevices: [Peer]
}

struct Peer: Decodable, Identifiable {
    let deviceId, name: String
    let vaultIds: [String]
    let online: Bool
    var id: String { deviceId }
}

struct Conflict: Decodable, Identifiable {
    let conflictId, vaultId, siteKey: String
    let epoch, winnerEpoch: Int
    let createdAt: Double
    var id: String { conflictId }
}

struct Entry: Decodable {
    let id: String?
    let url: String?
    let title: String
    let visitCount: Int?
    let lastVisitTime: Double?
    var address: URL? { url.flatMap(Address.web) }
    var key: String { id ?? url ?? "" }
    var displayName: String { title.isEmpty ? address?.host ?? "Untitled" : title }
}

struct SyncedTab: Decodable {
    let url, device: String
    let title, status: String?
    let active: Bool?
    var address: URL? { Address.web(url) }
}

struct ForegroundSite: Equatable, Sendable {
    let vaultId: String
    let siteKey: String
}

enum SyncState: String, Decodable, Equatable, Sendable, CaseIterable {
    case connected, transferring, applying, synced, blocked, offline

    /// Local WebKit hydration work overrides a confirmed remote head until the
    /// queued cookies and origin storage have been applied.
    func overlaid(localApplying: Bool) -> SyncState {
        guard localApplying, self != .blocked, self != .offline else { return self }
        return .applying
    }

    var label: String {
        switch self {
        case .connected: return "Connected"
        case .transferring: return "Transferring"
        case .applying: return "Applying"
        case .synced: return "Synced"
        case .blocked: return "Blocked"
        case .offline: return "Offline"
        }
    }

    var symbol: String {
        switch self {
        case .connected: return "link.circle.fill"
        case .transferring: return "arrow.up.arrow.down.circle.fill"
        case .applying: return "arrow.triangle.2.circlepath.circle.fill"
        case .synced: return "checkmark.seal.fill"
        case .blocked: return "exclamationmark.triangle.fill"
        case .offline: return "wifi.slash"
        }
    }

    var tint: Color {
        switch self {
        case .connected: return .blue
        case .transferring: return .blue
        case .applying: return .orange
        case .synced: return .green
        case .blocked: return .red
        case .offline: return .gray
        }
    }
}

private func decodeFlexibleRevision<K: CodingKey>(
    _ container: KeyedDecodingContainer<K>, forKey key: K
) -> String? {
    if let value = try? container.decodeIfPresent(String.self, forKey: key) {
        return value
    }
    if let value = try? container.decodeIfPresent(Int64.self, forKey: key) {
        return String(value)
    }
    if let value = try? container.decodeIfPresent(Double.self, forKey: key) {
        return String(value)
    }
    return nil
}

struct SyncProgress: Decodable, Equatable, Sendable {
    let generatedAt: Double
    let spaces: [SpaceSyncProgress]
    let peers: [PeerSyncProgress]

    static func decode(event frame: Object) throws -> SyncProgress {
        let payload: Object =
            (frame["syncProgress"] as? Object)
            ?? (frame["progress"] as? Object)
            ?? frame
        let data = try JSONSerialization.data(withJSONObject: payload)
        return try JSONDecoder().decode(SyncProgress.self, from: data)
    }
}

struct SpaceSyncProgress: Decodable, Equatable, Identifiable, Sendable {
    let vaultId: String
    let state: SyncState
    let bytesVerified: Int
    let bytesNeeded: Int
    let blocksVerified: Int
    let blocksNeeded: Int
    let lastConfirmedRevision: String?
    let confirmedAt: Double?
    let currentAction: String?
    let blockingReason: String?
    let sites: [SiteSyncProgress]
    var id: String { vaultId }

    private enum CodingKeys: String, CodingKey {
        case vaultId, state, bytesVerified, bytesNeeded, blocksVerified, blocksNeeded
        case lastConfirmedRevision, confirmedAt, currentAction, blockingReason, sites
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        vaultId = try container.decode(String.self, forKey: .vaultId)
        state = try container.decode(SyncState.self, forKey: .state)
        bytesVerified = try container.decodeIfPresent(Int.self, forKey: .bytesVerified) ?? 0
        bytesNeeded = try container.decodeIfPresent(Int.self, forKey: .bytesNeeded) ?? 0
        blocksVerified = try container.decodeIfPresent(Int.self, forKey: .blocksVerified) ?? 0
        blocksNeeded = try container.decodeIfPresent(Int.self, forKey: .blocksNeeded) ?? 0
        lastConfirmedRevision = decodeFlexibleRevision(container, forKey: .lastConfirmedRevision)
        confirmedAt = try container.decodeIfPresent(Double.self, forKey: .confirmedAt)
        currentAction = try container.decodeIfPresent(String.self, forKey: .currentAction)
        blockingReason = try container.decodeIfPresent(String.self, forKey: .blockingReason)
        sites = try container.decodeIfPresent([SiteSyncProgress].self, forKey: .sites) ?? []
    }
}

struct SiteSyncProgress: Decodable, Equatable, Identifiable, Sendable {
    let siteKey: String
    let state: SyncState
    let bytesVerified: Int
    let bytesNeeded: Int
    let blocksVerified: Int
    let blocksNeeded: Int
    let lastConfirmedRevision: String?
    let confirmedAt: Double?
    let currentAction: String?
    let blockingReason: String?
    var id: String { siteKey }

    private enum CodingKeys: String, CodingKey {
        case siteKey, state, bytesVerified, bytesNeeded, blocksVerified, blocksNeeded
        case lastConfirmedRevision, confirmedAt, currentAction, blockingReason
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        siteKey = try container.decode(String.self, forKey: .siteKey)
        state = try container.decode(SyncState.self, forKey: .state)
        bytesVerified = try container.decodeIfPresent(Int.self, forKey: .bytesVerified) ?? 0
        bytesNeeded = try container.decodeIfPresent(Int.self, forKey: .bytesNeeded) ?? 0
        blocksVerified = try container.decodeIfPresent(Int.self, forKey: .blocksVerified) ?? 0
        blocksNeeded = try container.decodeIfPresent(Int.self, forKey: .blocksNeeded) ?? 0
        lastConfirmedRevision = decodeFlexibleRevision(container, forKey: .lastConfirmedRevision)
        confirmedAt = try container.decodeIfPresent(Double.self, forKey: .confirmedAt)
        currentAction = try container.decodeIfPresent(String.self, forKey: .currentAction)
        blockingReason = try container.decodeIfPresent(String.self, forKey: .blockingReason)
    }
}

struct PeerSyncProgress: Decodable, Equatable, Identifiable, Sendable {
    let deviceId: String
    let name: String
    let state: SyncState
    let bytesVerified: Int
    let bytesNeeded: Int
    let blocksVerified: Int
    let blocksNeeded: Int
    let lastConfirmedRevision: String?
    let confirmedAt: Double?
    let currentAction: String?
    let blockingReason: String?
    let spaces: [PeerSpaceProgress]
    var id: String { deviceId }

    private enum CodingKeys: String, CodingKey {
        case deviceId, name, state, bytesVerified, bytesNeeded, blocksVerified, blocksNeeded
        case lastConfirmedRevision, confirmedAt, currentAction, blockingReason, spaces
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        deviceId = try container.decode(String.self, forKey: .deviceId)
        name = try container.decodeIfPresent(String.self, forKey: .name) ?? deviceId
        state = try container.decode(SyncState.self, forKey: .state)
        bytesVerified = try container.decodeIfPresent(Int.self, forKey: .bytesVerified) ?? 0
        bytesNeeded = try container.decodeIfPresent(Int.self, forKey: .bytesNeeded) ?? 0
        blocksVerified = try container.decodeIfPresent(Int.self, forKey: .blocksVerified) ?? 0
        blocksNeeded = try container.decodeIfPresent(Int.self, forKey: .blocksNeeded) ?? 0
        lastConfirmedRevision = decodeFlexibleRevision(container, forKey: .lastConfirmedRevision)
        confirmedAt = try container.decodeIfPresent(Double.self, forKey: .confirmedAt)
        currentAction = try container.decodeIfPresent(String.self, forKey: .currentAction)
        blockingReason = try container.decodeIfPresent(String.self, forKey: .blockingReason)
        spaces = try container.decodeIfPresent([PeerSpaceProgress].self, forKey: .spaces) ?? []
    }
}

struct PeerSpaceProgress: Decodable, Equatable, Identifiable, Sendable {
    let vaultId: String
    let state: SyncState
    let bytesVerified: Int
    let bytesNeeded: Int
    let blocksVerified: Int
    let blocksNeeded: Int
    let lastConfirmedRevision: String?
    let confirmedAt: Double?
    let currentAction: String?
    let blockingReason: String?
    var id: String { vaultId }

    private enum CodingKeys: String, CodingKey {
        case vaultId, state, bytesVerified, bytesNeeded, blocksVerified, blocksNeeded
        case lastConfirmedRevision, confirmedAt, currentAction, blockingReason
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        vaultId = try container.decode(String.self, forKey: .vaultId)
        state = try container.decode(SyncState.self, forKey: .state)
        bytesVerified = try container.decodeIfPresent(Int.self, forKey: .bytesVerified) ?? 0
        bytesNeeded = try container.decodeIfPresent(Int.self, forKey: .bytesNeeded) ?? 0
        blocksVerified = try container.decodeIfPresent(Int.self, forKey: .blocksVerified) ?? 0
        blocksNeeded = try container.decodeIfPresent(Int.self, forKey: .blocksNeeded) ?? 0
        lastConfirmedRevision = decodeFlexibleRevision(container, forKey: .lastConfirmedRevision)
        confirmedAt = try container.decodeIfPresent(Double.self, forKey: .confirmedAt)
        currentAction = try container.decodeIfPresent(String.self, forKey: .currentAction)
        blockingReason = try container.decodeIfPresent(String.self, forKey: .blockingReason)
    }
}

struct SpaceMetadata: Decodable {
    let spaceId, contextId, vaultId, name, color, icon: String
    let deleted: Bool?
    let updatedAt: Int64
}

enum Address {
    static func web(_ value: String) -> URL? {
        guard let url = URL(string: value),
            ["http", "https"].contains(url.scheme?.lowercased()),
            let host = url.host, !host.isEmpty, url.user == nil, url.password == nil
        else { return nil }
        return url
    }

    struct Destination {
        let url: URL
        var searchTerm: String?
    }

    static func resolve(_ value: String) -> URL? { destination(value)?.url }

    static func destination(_ value: String) -> Destination? {
        let text = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        if let url = web(text) { return Destination(url: url) }
        if text.contains("://") && !text.contains(where: \.isWhitespace) { return nil }
        let host = text.prefix { $0 != "/" && $0 != ":" }
        if !text.contains(where: \.isWhitespace), !text.contains("://"),
            host.contains(".") || host == "localhost" || text.hasPrefix("["),
            let url = web("https://" + text)
        {
            return Destination(url: url)
        }
        var search = URLComponents()
        search.scheme = "https"
        search.host = "duckduckgo.com"
        search.queryItems = [.init(name: "q", value: text)]
        search.percentEncodedQuery = search.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        return search.url.map { Destination(url: $0, searchTerm: text) }
    }
}

@MainActor @Observable
final class Space: Identifiable {
    let id: String
    private let defaults: UserDefaults
    private(set) var store: WKWebsiteDataStore?
    var vault: Vault
    var metadata: SpaceMetadata?
    var bookmarks = [Entry]()
    var history = [Entry]()
    var remote = [SyncedTab]()
    var tabs = [Tab]()
    var selected: UUID?
    var excluded: Set<String>
    var restored = false
    var dirty = false
    var revision = 0

    init(_ vault: Vault, defaults: UserDefaults = .standard) {
        self.defaults = defaults
        self.id = vault.vaultId
        self.vault = vault
        self.store = WKWebsiteDataStore(forIdentifier: vault.storeID)
        self.excluded = Set(defaults.stringArray(forKey: "excluded.\(vault.instanceId)") ?? [])
    }

    var current: Tab? { tabs.first { $0.id == selected } }
    var name: String { metadata?.name.nonempty ?? vault.name }
    var color: String { metadata?.color.nonempty ?? vault.color }
    var icon: String { metadata?.icon.nonempty ?? (id == "work" ? "icon:briefcase" : "icon:home") }
    var swatch: Color { Color(hex: color) }
    var tint: Color { SpaceAccent(hex: color).tint }
    var binding: Object {
        ["vaultId": id, "instanceId": vault.instanceId, "contextId": vault.storeID.uuidString]
    }

    func retire() async throws {
        tabs.forEach { $0.discard() }
        tabs.removeAll()
        if let activeStore = store {
            await activeStore.removeData(
                ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(),
                modifiedSince: .distantPast
            )
        }
        store = nil
        // WebKit releases the network session asynchronously after its last view.
        let id = vault.storeID
        for delay in [50, 150, 400, 900] {
            do {
                try await WKWebsiteDataStore.remove(forIdentifier: id)
                try await Task.sleep(for: .milliseconds(delay))
                if await !WKWebsiteDataStore.allDataStoreIdentifiers.contains(id) { return }
            } catch let error as NSError where error.domain == "WKWebSiteDataStore" && error.code == 1 {
                try await Task.sleep(for: .milliseconds(delay))
            }
        }
        throw BrowserError("WebKit is still using the website data store.")
    }

    func setExcluded(_ host: String, _ exclude: Bool) {
        let normalized = host.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !normalized.isEmpty else { return }
        if exclude { excluded.insert(normalized) } else { excluded.remove(normalized) }
        defaults.set(Array(excluded), forKey: "excluded.\(vault.instanceId)")
    }

    func includes(_ url: URL) -> Bool {
        guard let host = url.host?.lowercased() else { return false }
        return !excluded.contains(host)
    }

    var snapshot: Object {
        let entries: [Object] = tabs.compactMap { tab in
            guard includes(tab.url) else { return nil }
            return [
                "tabId": tab.id.uuidString, "url": tab.url.absoluteString, "title": tab.title,
                "pinned": bookmarks.contains { $0.url == tab.url.absoluteString },
                "active": tab.id == selected,
            ]
        }
        return ["tag": "TabsSnapshot", "vaultId": id, "tabs": entries]
    }
}

extension String {
    var nonempty: String? { isEmpty ? nil : self }
}
