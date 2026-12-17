import SwiftUI

struct Home: View {
    let engine: SyncEngine
    let space: Space
    let duo: DuoCutoutGeometry
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.colorScheme) private var scheme

    private var wide: Bool { duo.viewportSize.width >= 760 && !typeSize.isAccessibilitySize }

    private var fresh: Bool {
        space.tabs.isEmpty && space.bookmarks.isEmpty && space.history.isEmpty && space.remote.isEmpty
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 0) {
                masthead
                Group {
                    if fresh {
                        introduction
                    } else if wide && (space.current != nil || !space.bookmarks.isEmpty)
                        && (!space.history.isEmpty || !space.remote.isEmpty)
                    {
                        HStack(alignment: .top, spacing: 48) {
                            VStack(alignment: .leading, spacing: 20) { shortcuts }
                                .frame(maxWidth: .infinity, alignment: .leading)
                            VStack(alignment: .leading, spacing: 20) { activity }
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    } else {
                        VStack(alignment: .leading, spacing: 20) {
                            shortcuts
                            activity
                        }
                    }
                }
                .padding(.horizontal, 24)
                .padding(.top, fresh ? 30 : 16)
                .padding(.bottom, 24)
                .frame(maxWidth: wide ? 864 : 600, alignment: .leading)
                .frame(maxWidth: .infinity)
                .background(
                    Color(.systemBackground),
                    in: UnevenRoundedRectangle(topLeadingRadius: 26, topTrailingRadius: 26)
                )
                .padding(.top, -22)
            }
        }
        .scrollBounceBehavior(.basedOnSize)
        .scrollIndicators(.hidden)
        .id(space.id)
    }

    @ViewBuilder private var shortcuts: some View {
        if let tab = space.current { resume(tab) }
        if !space.bookmarks.isEmpty {
            VStack(alignment: .leading, spacing: 12) {
                sectionTitle("Favorites", panel: .library)
                Favorites(engine: engine, space: space)
            }
        }
    }

    @ViewBuilder private var activity: some View {
        if !space.history.isEmpty {
            VStack(alignment: .leading, spacing: 2) {
                sectionTitle("Recently visited", panel: .history)
                ForEach(space.history.prefix(5), id: \.key) { entry in
                    Button {
                        if let url = entry.address { engine.open(url, in: space) }
                    } label: {
                        SavedLink(item: entry, space: space, book: true).padding(.vertical, 5)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        if !space.remote.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                sectionTitle("Other devices", panel: .drawer)
                ForEach(Array(space.remote.prefix(3).enumerated()), id: \.offset) { _, row in
                    RemoteTab(engine: engine, space: space, row: row)
                }
            }
        }
    }

    private var masthead: some View {
        let size: CGFloat = fresh && !typeSize.isAccessibilitySize ? 104 : 68
        return Color(hex: scheme == .dark ? "#1c1b19" : "#f3efe7")
            .overlay {
                Canvas { context, bounds in
                    var grid = Path()
                    for x in stride(from: 0, through: bounds.width, by: 20) {
                        grid.move(to: CGPoint(x: x, y: 0))
                        grid.addLine(to: CGPoint(x: x, y: bounds.height))
                    }
                    for y in stride(from: 0, through: bounds.height, by: 20) {
                        grid.move(to: CGPoint(x: 0, y: y))
                        grid.addLine(to: CGPoint(x: bounds.width, y: y))
                    }
                    context.stroke(grid, with: .color(.primary.opacity(0.08)), lineWidth: 0.5)
                }
            }
            .overlay {
                Image("ExecutorMark").resizable().scaledToFit().frame(width: size)
                    .padding(.top, duo.topBarInset + 26)
                    .accessibilityHidden(true)
            }
            .frame(height: max(duo.topRightExclusionRect.maxY + 26, duo.topBarInset + size + 130))
            .overlay(alignment: .top) {
                HStack(spacing: 12) {
                    Menu {
                        SpaceMenu(engine: engine)
                    } label: {
                        HStack(spacing: 8) {
                            SpaceGlyph(icon: space.icon).foregroundStyle(space.tint)
                            Text(space.name).lineLimit(1)
                            Image(systemName: "chevron.down").font(.caption2.bold()).foregroundStyle(.secondary)
                        }
                        .font(.subheadline.weight(.semibold))
                        .padding(.horizontal, 15)
                        .frame(minHeight: 44)
                        .background(.regularMaterial, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Switch Space")
                    .accessibilityValue(space.name)
                    Spacer()
                    CircleAction(icon: "gearshape", title: "Settings") { engine.panel = .settings }
                        .background(.regularMaterial, in: Circle())
                }
                .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                .padding(.top, duo.topBarInset + 4)
                .padding(.horizontal, 18)
                .padding(.trailing, duo.topRightClearance)
            }
    }

    private var introduction: some View {
        let first = engine.spaces.count == 1 && engine.hosting?.pairedDevices.isEmpty != false
        return VStack(alignment: .leading, spacing: 14) {
            Text(first ? "Executor Browse" : space.name)
                .font(.system(.title, design: .rounded, weight: .bold))
                .accessibilityAddTraits(.isHeader)
            let layout = wide ? AnyLayout(HStackLayout(spacing: 40)) : AnyLayout(VStackLayout(spacing: 0))
            layout {
                homeLink("Pair a device", "Sync history, favorites and sign-ins.", "qrcode.viewfinder", .pairing)
                if !wide { Divider().padding(.leading, 60) }
                if engine.spaces.count == 1 {
                    homeLink("New Space", "Keep your accounts separate.", "square.stack.3d.up", .newSpace)
                } else {
                    homeLink("Edit Space", "Change the name, color or icon.", "slider.horizontal.3", .editSpace)
                }
            }
        }
    }

    private func homeLink(_ title: String, _ detail: String, _ icon: String, _ panel: Panel) -> some View {
        Button {
            engine.panel = panel
        } label: {
            HStack(spacing: 14) {
                Image(systemName: icon)
                    .font(.system(size: 22, weight: .medium))
                    .foregroundStyle(.tint)
                    .frame(width: 46, height: 46)
                    .background(space.tint.opacity(0.1), in: RoundedRectangle(cornerRadius: 14))
                VStack(alignment: .leading, spacing: 4) {
                    Text(title).font(.headline)
                    Text(detail).font(.subheadline).foregroundStyle(.secondary)
                }
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
            }
            .padding(.vertical, 16)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
        .accessibilityHint(detail)
    }

    private func sectionTitle(_ title: String, panel: Panel) -> some View {
        Button {
            engine.panel = panel
        } label: {
            HStack(spacing: 6) {
                Text(title).font(.title3.bold())
                Image(systemName: "chevron.right").font(.subheadline.bold()).foregroundStyle(.secondary)
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(.isHeader)
        .accessibilityHint("Show all")
    }

    private func resume(_ tab: Tab) -> some View {
        Button {
            engine.select(space, tab: tab)
        } label: {
            HStack(spacing: 14) {
                TabThumbnail(tab: tab, width: 80, height: 58)
                VStack(alignment: .leading, spacing: 4) {
                    Text("Continue browsing").font(.caption.weight(.semibold)).foregroundStyle(.tint)
                    Text(tab.title).font(.headline).lineLimit(1)
                    Text(tab.url.displayHost).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
                .multilineTextAlignment(.leading)
                Spacer(minLength: 0)
                Image(systemName: "arrow.up.forward").font(.subheadline.weight(.semibold)).foregroundStyle(
                    .secondary)
            }
            .padding(12)
            .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 18))
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("home.continue")
    }
}
