import SwiftUI
import WebKit

struct SiteControls: View {
    let engine: SyncEngine
    let space: Space
    let find: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var saving = false

    var body: some View {
        NavigationStack {
            if let tab = space.current, let host = tab.url.host?.lowercased() {
                List {
                    Section {
                        HStack(spacing: 14) {
                            SiteIcon(url: tab.url, image: tab.icon, size: 44)
                            VStack(alignment: .leading, spacing: 4) {
                                Text(host).font(.headline).textSelection(.enabled)
                                Label(
                                    tab.url.scheme == "https" ? "HTTPS" : "Not secure",
                                    systemImage: tab.url.scheme == "https"
                                        ? "lock.fill" : "exclamationmark.triangle.fill"
                                )
                                .font(.footnote).foregroundStyle(.secondary)
                            }
                        }.padding(.vertical, 5)
                        actions(tab)
                    }
                    Section {
                        Button {
                            engine.showHome()
                        } label: {
                            HStack {
                                Label("Home", systemImage: "house")
                                Spacer()
                                Text(space.name).foregroundStyle(.secondary).lineLimit(1)
                            }
                        }
                        Button("Library", systemImage: "book") { engine.panel = .library }
                        if tab.canForward {
                            Button("Forward", systemImage: "chevron.forward") {
                                tab.view?.goForward()
                                engine.panel = nil
                            }
                        }
                        if engine.duoGeometry.hasTopRightCutout {
                            Toggle(
                                "Avoid camera cutout",
                                isOn: Binding(
                                    get: { !engine.duoAvoidance.isOriginExcluded(tab.url) },
                                    set: { enabled in
                                        engine.duoAvoidance.setOriginExcluded(!enabled, for: tab.url)
                                        engine.refreshDuoAvoidance()
                                    })
                            )
                            .disabled(!engine.duoAvoidance.enabled)
                        }
                    }
                    Section {
                        Toggle(
                            "Sync this site",
                            isOn: Binding(
                                get: { !space.excluded.contains(host) },
                                set: { engine.setExcluded(host, !$0, in: space) })
                        )
                    } footer: {
                        if space.excluded.contains(host) {
                            Text(
                                "Sign-ins, tabs and site data stay on this iPhone. New visits won’t appear in History."
                            )
                        } else if !engine.syncing {
                            Text("Device sync is off. This site will sync when you turn it on for \(space.name).")
                        } else {
                            Text("Syncs history, sign-ins and site data in \(space.name). Paired devices can see open tabs.")
                        }
                    }
                    ConflictRows(
                        engine: engine,
                        conflicts: engine.conflicts.filter {
                            $0.vaultId == space.id && (host == $0.siteKey || host.hasSuffix("." + $0.siteKey))
                        })
                }
                .navigationTitle("Site controls").navigationBarTitleDisplayMode(.inline)
                .toolbar { Button("Done") { engine.panel = nil } }
            }
        }
        .presentationBackground(Color(.systemGroupedBackground))
        .presentationDetents(
            typeSize.isAccessibilitySize || engine.duoGeometry.viewportSize.height < 760
                ? [.large] : [.height(555), .large]
        )
        .modifier(Notice(engine: engine))
        .task { await engine.perform { try await engine.refreshStatus() }.value }
    }

    private func actions(_ tab: Tab) -> some View {
        let favorite = space.bookmarks.contains { $0.url == tab.url.absoluteString }
        return LazyVGrid(
            columns: Array(
                repeating: GridItem(.flexible(), spacing: 4), count: typeSize.isAccessibilitySize ? 2 : 4),
            spacing: typeSize.isAccessibilitySize ? 20 : 8
        ) {
            Button {
                saving = true
                engine.perform {
                    defer { saving = false }
                    try await engine.toggleBookmark(tab, in: space)
                }
            } label: {
                actionLabel(favorite ? "Saved" : "Favorite", favorite ? "star.fill" : "star")
            }
            .disabled(saving)
            .accessibilityLabel(favorite ? "Remove favorite" : "Add to favorites")
            ShareLink(item: tab.url) { actionLabel("Share", "square.and.arrow.up") }
            Button(action: find) { actionLabel("Find", "doc.text.magnifyingglass") }
                .accessibilityLabel("Find on page")
            Button {
                if tab.failure == nil { tab.view?.reload() } else { tab.navigate(tab.url) }
                engine.panel = nil
            } label: {
                actionLabel("Reload", "arrow.clockwise")
            }
        }
        .buttonStyle(.plain)
        .padding(.vertical, 4)
    }

    private func actionLabel(_ title: String, _ icon: String) -> some View {
        VStack(spacing: 7) {
            Image(systemName: icon).font(.title3).foregroundStyle(.tint).frame(minHeight: 28)
            Text(title).font(.caption.weight(.medium)).minimumScaleFactor(0.8)
        }
        .frame(maxWidth: .infinity, minHeight: 50)
        .contentShape(Rectangle())
    }
}
