import Foundation
import SwiftUI

struct Settings: View {
    let engine: SyncEngine
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @State private var pairing = false
    @State private var creating = false
    @State private var editing: Space?
    @State private var revoking: Peer?
    @State private var pausing = false
    @State private var resetting = false

    var body: some View {
        NavigationStack {
            List {
                sync
                syncStatus
                if let status = engine.hosting, !status.pairedDevices.isEmpty {
                    devices(status)
                }
                ConflictRows(engine: engine, conflicts: engine.conflicts)
                spaces
                Section("Privacy") {
                    NavigationLink {
                        Exclusions(engine: engine)
                    } label: {
                        HStack {
                            SettingsLabel(title: "Excluded sites", icon: "hand.raised.fill", color: .blue)
                            let total = engine.spaces.reduce(0) { $0 + $1.excluded.count }
                            if total > 0 {
                                Spacer()
                                Text("\(total)").foregroundStyle(.secondary).monospacedDigit()
                            }
                        }
                    }
                }
                if engine.duoGeometry.hasTopRightCutout
                    || DuoLayout.currentModelIdentifier == DuoLayout.duoModelIdentifier
                {
                    display
                }
            }
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("Done") { dismiss() } }
            .task(id: engine.connected && scenePhase == .active) {
                guard engine.connected, scenePhase == .active else { return }
                while !Task.isCancelled, engine.connected, scenePhase == .active {
                    await engine.refreshProgressQuietly()
                    do { try await Task.sleep(for: .milliseconds(500)) } catch { return }
                }
            }
            .refreshable { await engine.perform { try await engine.refreshStatus() }.value }
            .sheet(isPresented: $pairing) { Pairing(engine: engine) }
            .sheet(isPresented: $creating) { SpaceEditor(engine: engine, space: nil) }
            .sheet(item: $editing) { SpaceEditor(engine: engine, space: $0) }
        }
        .modifier(Notice(engine: engine))
    }

    private var sync: some View {
        Section {
            Toggle(
                isOn: Binding(
                    get: { engine.hosting?.enabled == true },
                    set: { enabled in engine.perform { try await engine.setSync(enabled) } })
            ) {
                SettingsLabel(title: "Sync with devices", icon: "arrow.triangle.2.circlepath", color: .indigo)
            }.disabled(!engine.connected)
            Button {
                pairing = true
            } label: {
                HStack {
                    SettingsLabel(title: "Pair a device", icon: "qrcode.viewfinder", color: .blue)
                    Spacer()
                    DisclosureArrow()
                }.contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Pair a device")
        } footer: {
            if !engine.connected {
                Text("Reconnecting to Executor Browse…")
            } else if engine.hosting?.restoreRequired == true {
                Text("Device connections are paused.")
            } else if engine.hosting?.enabled == true && !engine.syncing {
                Text("Starting device sync…")
            } else if !engine.syncing {
                Text("New visits and sign-ins stay on this iPhone while sync is off.")
            }
        }
    }

    private var syncStatus: some View {
        Section("Sync status") {
            if let progress = engine.progress {
                if progress.spaces.isEmpty && progress.peers.isEmpty {
                    Text("No sync activity yet.")
                        .font(.subheadline).foregroundStyle(.secondary)
                } else {
                    ForEach(progress.spaces) { space in
                        SyncSpaceRow(engine: engine, space: space)
                    }
                    ForEach(progress.peers) { peer in
                        SyncPeerRow(peer: peer)
                    }
                }
            } else {
                Text(
                    engine.connected
                        ? "Sync diagnostics are unavailable on this daemon."
                        : "Reconnecting to Executor Browse…"
                )
                .font(.subheadline).foregroundStyle(.secondary)
            }
        }
    }

    private func devices(_ status: Hosting) -> some View {
        Section("Paired devices") {
            ForEach(status.pairedDevices) { peer in
                HStack(spacing: 12) {
                    Circle().fill(peer.online ? .green : .secondary).frame(width: 9, height: 9)
                    let names = peer.vaultIds.map { id in
                        engine.spaces.first(where: { $0.id == id })?.name ?? id
                    }
                    VStack(alignment: .leading, spacing: 3) {
                        Text(peer.name).fontWeight(.medium)
                        Text(([peer.online ? "Connected" : "Offline"] + names).joined(separator: " · "))
                            .font(.footnote).foregroundStyle(.secondary)
                    }
                    Spacer(minLength: 0)
                    Button("Revoke", role: .destructive) { revoking = peer }
                        .font(.subheadline.weight(.medium))
                        .buttonStyle(.borderless)
                        .frame(minHeight: 44)
                        .accessibilityHint("Stop syncing with \(peer.name)")
                }
            }
            if status.restoreRequired {
                Button("Reconnect devices", systemImage: "arrow.triangle.2.circlepath") {
                    engine.perform { try await engine.deviceAction("restore") }
                }
            } else {
                Button("Disconnect all devices", systemImage: "pause.circle") { pausing = true }
            }
        }
        .alert(
            "Revoke this device?",
            isPresented: Binding(
                get: { revoking != nil }, set: { if !$0 { revoking = nil } }
            ), presenting: revoking
        ) { peer in
            Button("Cancel", role: .cancel) {}
            Button("Revoke", role: .destructive) {
                engine.perform { try await engine.deviceAction("revoke", peer: peer) }
            }
        } message: { peer in
            Text("This stops sync with \(peer.name). Previously shared data stays on both devices.")
        }
        .alert("Disconnect all devices?", isPresented: $pausing) {
            Button("Cancel", role: .cancel) {}
            Button("Disconnect") { engine.perform { try await engine.deviceAction("disconnect") } }
        } message: {
            Text("This pauses the connections. You can reconnect here without pairing again.")
        }
    }

    private var spaces: some View {
        Section {
            ForEach(engine.spaces) { space in
                Button {
                    editing = space
                } label: {
                    HStack(spacing: 12) {
                        SpaceBadge(space: space, size: 30)
                        Text(space.name).fontWeight(.medium)
                        Spacer()
                        if space.vault.isDefault {
                            Text("Default").font(.subheadline).foregroundStyle(.secondary)
                        }
                        DisclosureArrow()
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            Button("New Space", systemImage: "plus") { creating = true }
        } header: {
            Text("Spaces")
        } footer: {
            Text("Each Space keeps its own sign-ins, tabs and history.")
        }
    }

    private var display: some View {
        Section {
            Toggle(
                isOn: Binding(
                    get: { engine.duoAvoidance.enabled },
                    set: {
                        engine.duoAvoidance.enabled = $0
                        engine.refreshDuoAvoidance()
                    })
            ) {
                SettingsLabel(title: "Avoid camera cutout", icon: "iphone.gen3", color: .teal)
            }
            Toggle(
                isOn: Binding(
                    get: { engine.duoAvoidance.aiAssistEnabled },
                    set: {
                        engine.duoAvoidance.aiAssistEnabled = $0
                        engine.refreshDuoAvoidance()
                    })
            ) {
                SettingsLabel(title: "Smart layout", icon: "sparkles", color: .purple)
            }
            .disabled(!engine.duoAvoidance.enabled)
            if engine.duoAvoidance.cachedOriginCount > 0 {
                Button("Reset learned layouts (\(engine.duoAvoidance.cachedOriginCount))", role: .destructive)
                {
                    resetting = true
                }
            }
        } header: {
            Text("iPhone Duo")
        } footer: {
            if !engine.duoAvoidance.enabled {
                Text("Turn on camera avoidance to move website controls away from the cutout.")
            } else if !engine.duoAvoidance.isAIAvailable {
                Text(
                    "Website controls move clear of the camera using standard layout. \(engine.duoAvoidance.aiStatusDescription)."
                )
            } else {
                Text(
                    "Smart layout uses Apple Intelligence on this iPhone to move website controls away from the camera."
                )
            }
        }
        .alert("Reset learned layouts?", isPresented: $resetting) {
            Button("Cancel", role: .cancel) {}
            Button("Reset", role: .destructive) {
                engine.duoAvoidance.clearCache()
                engine.refreshDuoAvoidance()
            }
        } message: {
            Text("Executor Browse will work out where to place website controls again on your next visit.")
        }
    }
}

private struct SettingsLabel: View {
    let title: String
    let icon: String
    let color: Color

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: icon).font(.system(size: 16, weight: .medium))
                .foregroundStyle(.white)
                .frame(width: 30, height: 30)
                .background(color, in: RoundedRectangle(cornerRadius: 8))
                .accessibilityHidden(true)
            Text(title)
        }
    }
}

private struct DisclosureArrow: View {
    var body: some View {
        Image(systemName: "chevron.right").font(.footnote.bold()).foregroundStyle(.tertiary)
            .accessibilityHidden(
                true)
    }
}

private struct Exclusions: View {
    let engine: SyncEngine

    var body: some View {
        let excluded = engine.spaces.filter { !$0.excluded.isEmpty }
        Group {
            if excluded.isEmpty {
                ContentUnavailableView {
                    Label("No excluded sites", systemImage: "hand.raised")
                } description: {
                    Text(
                        "To exclude a site, open Site controls in the address bar and turn off Sync this site."
                    )
                }
            } else {
                List {
                    ForEach(excluded) { space in
                        Section(space.name) {
                            ForEach(space.excluded.sorted(), id: \.self) { host in
                                HStack(spacing: 12) {
                                    Text(host)
                                    Spacer()
                                    Button("Include") { engine.setExcluded(host, false, in: space) }
                                        .buttonStyle(.borderless)
                                        .accessibilityHint("Allow sync for \(host) in \(space.name)")
                                }
                            }
                        }
                    }
                }
            }
        }
        .navigationTitle("Excluded sites").navigationBarTitleDisplayMode(.inline)
    }
}

struct SyncStateBadge: View {
    let state: SyncState

    var body: some View {
        Label(state.label, systemImage: state.symbol)
            .font(.caption.weight(.semibold))
            .foregroundStyle(state.tint)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(state.tint.opacity(0.14), in: Capsule())
            .accessibilityLabel("Sync state: \(state.label)")
    }
}

private struct SyncDetailRows: View {
    let state: SyncState
    let bytesVerified: Int
    let bytesNeeded: Int
    let blocksVerified: Int
    let blocksNeeded: Int
    let lastConfirmedRevision: String?
    let confirmedAt: Double?
    let currentAction: String?
    let blockingReason: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if bytesVerified > 0 || bytesNeeded > 0 {
                Text(byteSummary)
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
            }
            if blocksVerified > 0 || blocksNeeded > 0 {
                Text("\(blocksVerified) of \(blocksNeeded) blocks")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
            }
            if let lastConfirmedRevision {
                Text("Last confirmed revision \(lastConfirmedRevision)")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            if let confirmedAt, confirmedAt > 0 {
                Text("Confirmed \(timestamp(confirmedAt))")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            if let currentAction, !currentAction.isEmpty {
                Text(currentAction)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            if let blockingReason, !blockingReason.isEmpty {
                Label(blockingReason, systemImage: "exclamationmark.triangle.fill")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(state == .blocked ? Color.red : Color.orange)
            }
        }
    }

    private var byteSummary: String {
        let style = ByteCountFormatStyle(style: .file)
        return "\(style.format(Int64(bytesVerified))) of \(style.format(Int64(bytesNeeded))) verified"
    }

    private func timestamp(_ value: Double) -> String {
        let seconds = value > 100_000_000_000 ? value / 1000 : value
        return Date(timeIntervalSince1970: seconds).formatted(date: .abbreviated, time: .shortened)
    }
}

private struct SyncSpaceRow: View {
    let engine: SyncEngine
    let space: SpaceSyncProgress

    var body: some View {
        let state = engine.displayState(for: space)
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(engine.spaces.first { $0.id == space.vaultId }?.name ?? space.vaultId)
                    .font(.subheadline.weight(.semibold))
                Spacer()
                SyncStateBadge(state: state)
            }
            SyncDetailRows(
                state: state,
                bytesVerified: space.bytesVerified,
                bytesNeeded: space.bytesNeeded,
                blocksVerified: space.blocksVerified,
                blocksNeeded: space.blocksNeeded,
                lastConfirmedRevision: space.lastConfirmedRevision,
                confirmedAt: space.confirmedAt,
                currentAction: space.currentAction,
                blockingReason: space.blockingReason)
            ForEach(space.sites) { site in
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 8) {
                        Text(site.siteKey).font(.caption.monospaced()).lineLimit(1)
                        Spacer()
                        if let action = site.currentAction, !action.isEmpty {
                            Text(action).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                        }
                        SyncStateBadge(state: site.state)
                    }
                    if let reason = site.blockingReason, !reason.isEmpty {
                        Label(reason, systemImage: "exclamationmark.triangle.fill")
                            .font(.caption)
                            .foregroundStyle(site.state == .blocked ? Color.red : Color.orange)
                    }
                }
            }
        }
        .padding(.vertical, 2)
    }
}

private struct SyncPeerRow: View {
    let peer: PeerSyncProgress

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(peer.name).font(.subheadline.weight(.semibold))
                Spacer()
                SyncStateBadge(state: peer.state)
            }
            SyncDetailRows(
                state: peer.state,
                bytesVerified: peer.bytesVerified,
                bytesNeeded: peer.bytesNeeded,
                blocksVerified: peer.blocksVerified,
                blocksNeeded: peer.blocksNeeded,
                lastConfirmedRevision: peer.lastConfirmedRevision,
                confirmedAt: peer.confirmedAt,
                currentAction: peer.currentAction,
                blockingReason: peer.blockingReason)
            ForEach(peer.spaces) { space in
                HStack(spacing: 8) {
                    Text(space.vaultId).font(.caption.monospaced()).lineLimit(1)
                    Spacer()
                    SyncStateBadge(state: space.state)
                }
            }
        }
        .padding(.vertical, 2)
    }
}

private struct PairedDeviceRow: View {
    let peer: Peer
    let progress: PeerSyncProgress?
    let revoke: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Circle().fill(peer.online ? .green : .gray).frame(width: 9, height: 9)
                LinkLabel(
                    title: peer.name,
                    detail: (peer.online ? "Connected" : "Offline") + " · "
                        + peer.vaultIds.joined(separator: ", "))
                SyncStateBadge(state: progress?.state ?? (peer.online ? .connected : .offline))
                Button("Revoke", role: .destructive) { revoke() }.font(.subheadline)
            }
            if let progress {
                SyncDetailRows(
                    state: progress.state,
                    bytesVerified: progress.bytesVerified,
                    bytesNeeded: progress.bytesNeeded,
                    blocksVerified: progress.blocksVerified,
                    blocksNeeded: progress.blocksNeeded,
                    lastConfirmedRevision: progress.lastConfirmedRevision,
                    confirmedAt: progress.confirmedAt,
                    currentAction: progress.currentAction,
                    blockingReason: progress.blockingReason)
                ForEach(progress.spaces) { space in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 8) {
                            Text(space.vaultId).font(.caption.monospaced()).lineLimit(1)
                            Spacer()
                            SyncStateBadge(state: space.state)
                        }
                        SyncDetailRows(
                            state: space.state,
                            bytesVerified: space.bytesVerified,
                            bytesNeeded: space.bytesNeeded,
                            blocksVerified: space.blocksVerified,
                            blocksNeeded: space.blocksNeeded,
                            lastConfirmedRevision: space.lastConfirmedRevision,
                            confirmedAt: space.confirmedAt,
                            currentAction: space.currentAction,
                            blockingReason: space.blockingReason)
                    }
                }
            }
        }
        .padding(.vertical, 2)
    }
}

struct ConflictRows: View {
    let engine: SyncEngine
    let conflicts: [Conflict]
    @State private var pending: Conflict?

    var body: some View {
        if !conflicts.isEmpty {
            Section("Sync conflicts") {
                ForEach(conflicts) { conflict in
                    Button {
                        pending = conflict
                    } label: {
                        HStack(spacing: 12) {
                            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
                            let name =
                                engine.spaces.first { $0.id == conflict.vaultId }?.name ?? conflict.vaultId
                            LinkLabel(
                                title: conflict.siteKey,
                                detail:
                                    "\(name) · Saved version \(conflict.epoch) · Current \(conflict.winnerEpoch)",
                                detailLines: nil)
                            DisclosureArrow()
                        }.contentShape(Rectangle())
                    }.buttonStyle(.plain)
                }
            }.alert(
                "Which version should sync?",
                isPresented: Binding(get: { pending != nil }, set: { if !$0 { pending = nil } }),
                presenting: pending
            ) { item in
                Button("Keep current") { engine.perform { try await engine.resolve(item, restore: false) } }
                Button("Restore saved version", role: .destructive) {
                    engine.perform { try await engine.resolve(item, restore: true) }
                }
                Button("Cancel", role: .cancel) {}
            } message: { item in
                Text(
                    "Restoring version \(item.epoch) replaces version \(item.winnerEpoch) of \(item.siteKey) on this iPhone and paired devices."
                )
            }
        }
    }
}
