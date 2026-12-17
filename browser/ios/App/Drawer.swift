import SwiftUI

struct Drawer: View {
    let engine: SyncEngine
    private var page: String { engine.selectedID }
    @State private var creating = false
    @State private var settings = false
    @State private var editing: Space?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 14) {
                Text("Tabs").font(.title2.bold()).accessibilityAddTraits(.isHeader)
                Spacer()
                CircleAction(icon: "gearshape", title: "Settings") { settings = true }
                Button("Done") { engine.panel = nil }
                    .font(.body.weight(.semibold)).frame(minWidth: 44, minHeight: 44)
            }
            .padding(.top, 20).padding(.horizontal, 22)
            spaces
            Divider()
            if let space = engine.current {
                SpacePage(engine: engine, space: space)
                    .id(space.id)
                    .ignoresSafeArea(.container, edges: .horizontal)
            }
            actions.ignoresSafeArea(.container, edges: .horizontal)
        }
        .modifier(Notice(engine: engine))
        .sheet(isPresented: $creating) { SpaceEditor(engine: engine, space: nil) }
        .sheet(isPresented: $settings) { Settings(engine: engine) }
        .sheet(item: $editing) { SpaceEditor(engine: engine, space: $0) }
    }

    private var spaces: some View {
        HStack(spacing: 2) {
            ScrollViewReader { reader in
                ScrollView(.horizontal) {
                    HStack(spacing: 4) {
                        ForEach(engine.spaces) { space in
                            let selected = page == space.id
                            Button {
                                engine.select(space)
                            } label: {
                                HStack(spacing: 7) {
                                    SpaceGlyph(icon: space.icon).foregroundStyle(space.tint)
                                    Text(space.name).lineLimit(1)
                                }
                                .font(.subheadline.weight(selected ? .bold : .medium))
                                .foregroundStyle(selected ? space.tint : .primary)
                                .padding(.horizontal, 14)
                                .frame(maxWidth: 210, minHeight: 44)
                                .background(selected ? space.tint.opacity(0.12) : .clear, in: Capsule())
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(space.name)
                            .accessibilityIdentifier("space." + space.id)
                            .accessibilityAddTraits(selected ? .isSelected : [])
                            .id(space.id)
                        }
                    }
                }
                .scrollIndicators(.hidden)
                .onChange(of: page, initial: true) { _, id in
                    withAnimation(reduceMotion ? nil : .snappy) { reader.scrollTo(id, anchor: .center) }
                }
            }
            Divider().frame(height: 22)
            CircleAction(icon: "slider.horizontal.3", title: "Edit Space") { editing = engine.current }
            CircleAction(icon: "plus", title: "New Space") { creating = true }
                .accessibilityIdentifier("drawer.add")
        }
        .padding(.leading, 16)
        .padding(.trailing, 12)
        .padding(.vertical, 10)
    }

    private var actions: some View {
        HStack {
            CircleAction(icon: "house", title: "Home") { engine.showHome() }
            Spacer()
            Button {
                engine.panel = .newTab
            } label: {
                Label("New tab", systemImage: "plus")
                    .font(.headline)
                    .padding(.horizontal, 24)
                    .frame(minHeight: 46)
                    .background(.tint, in: Capsule())
                    .foregroundStyle(Color(.systemBackground))
            }
            .buttonStyle(.plain)
            Spacer()
            CircleAction(icon: "book", title: "Library") { engine.panel = .library }
        }
        .padding(.horizontal, 16).padding(.vertical, 10)
        .background(Color(.systemBackground))
        .overlay(alignment: .top) { Divider() }
    }
}

private struct SpacePage: View {
    let engine: SyncEngine
    let space: Space
    @State private var editing = false
    @Environment(\.layoutDirection) private var direction

    var body: some View {
        List {
            HStack {
                Text("Open tabs").font(.headline).accessibilityAddTraits(.isHeader)
                Text("\(space.tabs.count)").font(.subheadline).foregroundStyle(.secondary).monospacedDigit()
                Spacer()
                if space.tabs.count > 1 {
                    Button(editing ? "Finish" : "Reorder") { withAnimation { editing.toggle() } }
                        .buttonStyle(.borderless).font(.subheadline.weight(.medium))
                        .frame(minHeight: 44)
                }
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
            .simultaneousGesture(switchSpace)
            .listRowSeparator(.hidden)
            .listRowInsets(EdgeInsets(top: 14, leading: 22, bottom: 0, trailing: 22))
            if space.tabs.isEmpty {
                VStack(spacing: 10) {
                    Image("ExecutorMark").resizable().scaledToFit().frame(width: 66).accessibilityHidden(true)
                    Text("No open tabs").font(.headline)
                    Text("Open a new tab in \(space.name) to get started.")
                        .font(.subheadline).multilineTextAlignment(.center).foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity).padding(.vertical, 30)
                .contentShape(Rectangle())
                .simultaneousGesture(switchSpace)
                .listRowSeparator(.hidden)
            }
            ForEach(space.tabs) { tab in
                row(tab)
                    .swipeActions(allowsFullSwipe: false) {
                        Button("Close", systemImage: "xmark", role: .destructive) {
                            engine.close(tab, in: space)
                        }
                        .tint(.red)
                    }
                    .listRowInsets(EdgeInsets(top: 4, leading: 12, bottom: 4, trailing: 12))
                    .listRowSeparator(.hidden)
            }
            .onMove { offsets, target in
                space.tabs.move(fromOffsets: offsets, toOffset: target)
                engine.changed(space)
            }
            if !space.remote.isEmpty {
                DisclosureGroup {
                    ForEach(Array(space.remote.enumerated()), id: \.offset) { _, row in
                        RemoteTab(engine: engine, space: space, row: row)
                    }
                } label: {
                    HStack {
                        Text("Other devices").font(.headline).accessibilityAddTraits(.isHeader)
                        Spacer()
                        Text(space.remote.count == 1 ? "1 tab" : "\(space.remote.count) tabs")
                            .font(.subheadline).foregroundStyle(.secondary).monospacedDigit()
                    }
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .listRowSeparator(.hidden)
            }
            if !space.bookmarks.isEmpty {
                VStack(alignment: .leading, spacing: 16) {
                    Text("Favorites").font(.headline).accessibilityAddTraits(.isHeader)
                    Favorites(engine: engine, space: space)
                }
                .padding(.vertical, 12)
                .listRowSeparator(.hidden)
            }
        }
        .listStyle(.plain)
        .environment(\.editMode, .constant(editing ? .active : .inactive))
        .task { await engine.perform { try await engine.refreshTabs(in: space) }.value }
        .refreshable { await engine.perform { try await engine.refreshTabs(in: space) }.value }
    }

    // Limit paging to the header and empty state so rows keep the native Close swipe.
    private var switchSpace: some Gesture {
        DragGesture(minimumDistance: 20).onEnded { value in
            guard !editing, let index = engine.spaces.firstIndex(where: { $0 === space }),
                let target = BrowserSwipe.target(
                    from: index, translation: value.translation, direction: direction),
                engine.spaces.indices.contains(target)
            else { return }
            engine.select(engine.spaces[target])
        }
    }

    private func row(_ tab: Tab) -> some View {
        let active = tab.id == space.selected
        return HStack(spacing: 4) {
            Button {
                engine.select(space, tab: tab)
                engine.panel = nil
            } label: {
                HStack(spacing: 13) {
                    TabThumbnail(tab: tab, width: editing ? 54 : 84, height: 66)
                    VStack(alignment: .leading, spacing: 6) {
                        Text(tab.title).font(.subheadline.weight(.semibold)).lineLimit(2)
                        HStack(spacing: 5) {
                            SiteIcon(url: tab.url, image: tab.icon, size: 16)
                            Text(tab.url.displayHost).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                        }
                    }
                    .multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .contentShape(Rectangle())
            }
            .accessibilityAddTraits(active ? .isSelected : [])
            if !editing {
                CircleAction(icon: "xmark", title: "Close \(tab.title)") { engine.close(tab, in: space) }
                    .foregroundStyle(.secondary)
            }
        }
        .buttonStyle(.plain)
        .padding(.vertical, 9)
        .padding(.leading, 10)
        .padding(.trailing, 4)
        .background(active ? space.tint.opacity(0.09) : .clear, in: RoundedRectangle(cornerRadius: 18))
        .overlay {
            if active {
                RoundedRectangle(cornerRadius: 18).strokeBorder(space.tint.opacity(0.6), lineWidth: 1.5)
                    .allowsHitTesting(false)
            }
        }
    }
}

struct TabThumbnail: View {
    let tab: Tab
    let width: CGFloat
    let height: CGFloat

    var body: some View {
        Color(.secondarySystemBackground)
            .frame(width: width, height: height)
            .overlay(alignment: .top) {
                if let image = tab.preview {
                    Image(uiImage: image).resizable().scaledToFill()
                } else {
                    SiteIcon(url: tab.url, image: tab.icon, size: 36)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(.quaternary))
            .accessibilityHidden(true)
    }
}

struct RemoteTab: View {
    let engine: SyncEngine
    let space: Space
    let row: SyncedTab

    var body: some View {
        Button {
            if let url = row.address { engine.open(url, in: space) }
        } label: {
            HStack(spacing: 13) {
                SiteIcon(url: row.address, image: space.icon(for: row.address))
                LinkLabel(
                    title: row.title?.nonempty ?? row.url,
                    detail: row.device + (row.status.map { " · " + $0 } ?? ""))
                Image(systemName: "arrow.up.right").foregroundStyle(.secondary)
            }.frame(minHeight: 48).contentShape(Rectangle())
        }.buttonStyle(.plain)
    }
}
