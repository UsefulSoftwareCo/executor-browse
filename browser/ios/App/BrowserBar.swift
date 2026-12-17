import SwiftUI
import WebKit

enum BrowserSwipe {
    static func target(from index: Int, translation: CGSize, direction: LayoutDirection) -> Int? {
        guard abs(translation.width) > max(48, abs(translation.height) * 2) else { return nil }
        let forward = direction == .leftToRight ? translation.width < 0 : translation.width > 0
        return index + (forward ? 1 : -1)
    }
}

struct BrowserBarLayout {
    static let expandedHeight: CGFloat = 64
    static let compactHeight: CGFloat = 46

    let top: CGFloat
    let bottom: CGFloat
    let indicatorTop: CGFloat
    let documentTop: CGFloat
    let showsTabs: Bool
    let trailingClearance: CGFloat

    init(geometry: DuoCutoutGeometry, progress: CGFloat, tabCount: Int = 1) {
        let atTop = geometry.usesTopToolbar
        showsTabs = atTop && geometry.isWideDisplay && tabCount > 1
        // The unfolded clock briefly changes the system's trailing inset as it fades.
        // Reserve its row for the whole gesture, including when the clock is hidden.
        trailingClearance = geometry.isWideDisplay && geometry.isDuo ? 128 : geometry.topRightClearance
        // Keep the scroll origin stable as the two rows fold into the address.
        documentTop = atTop ? (showsTabs ? 132 : 84) : 0
        let header = documentTop + (Self.compactHeight - documentTop) * progress
        top = (atTop ? 0 : geometry.safeAreaInsets.top) + header
        bottom = atTop ? 0 : Self.expandedHeight * (1 - progress)
        indicatorTop = max(geometry.topRightExclusionRect.maxY, header)
    }

    var scrollDistance: CGFloat { max(64, documentTop - Self.compactHeight) }

    func dragging(from progress: CGFloat, by delta: CGFloat, offset: CGFloat) -> CGFloat {
        max(0, min(1, progress + delta / scrollDistance, offset / scrollDistance))
    }

    func shouldCollapse(progress: CGFloat, velocity: CGFloat, targetOffset: CGFloat) -> Bool {
        targetOffset >= scrollDistance && progress + velocity * 0.15 >= 0.5
    }
}

// Keep one glass field and one domain label alive from the full row down to the pill.
private struct DuoToolbarRow: Layout {
    let progress: CGFloat
    let clearance: CGFloat
    let gap: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        CGSize(width: proposal.width ?? 0, height: 84 - 38 * progress)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let leading = subviews[0], address = subviews[1], trailing = subviews[2]
        let left = bounds.minX + 16
        let right = bounds.maxX - 16 - clearance
        let start = left + leading.sizeThatFits(.unspecified).width + gap
        let end = right - trailing.sizeThatFits(.unspecified).width - gap
        let rowY = bounds.minY + 48 - 34 * progress
        leading.place(at: CGPoint(x: left, y: rowY), anchor: .leading, proposal: .unspecified)
        trailing.place(at: CGPoint(x: right, y: rowY), anchor: .trailing, proposal: .unspecified)

        let expanded = max(0, end - start)
        let compact = min(expanded, address.sizeThatFits(.unspecified).width)
        let width = expanded + (compact - expanded) * progress
        let center = (start + end) / 2
        let x = center + (bounds.midX - center) * progress
        address.place(
            at: CGPoint(x: x, y: bounds.minY + 48 - 21 * progress), anchor: .center,
            proposal: ProposedViewSize(width: width, height: 48))
    }
}

private extension View {
    func recede(with progress: CGFloat) -> some View {
        scaleEffect(1 - 0.36 * progress)
            .opacity(max(0, 1 - progress * 1.85))
            .allowsHitTesting(progress < 0.4)
            .accessibilityHidden(progress >= 0.4)
    }
}

struct BrowserBar: View {
    let engine: SyncEngine
    let space: Space
    let tab: Tab?
    var compact = false
    @Environment(\.layoutDirection) private var direction
    @Environment(\.colorScheme) private var appearance
    @ScaledMetric(relativeTo: .subheadline) private var expandedText: CGFloat = 15
    @ScaledMetric(relativeTo: .caption2) private var compactText: CGFloat = 11

    var body: some View {
        Group {
            if engine.duoGeometry.usesTopToolbar {
                duoToolbar
            } else if let tab, compact {
                compactAddress(tab)
            } else {
                toolbar
            }
        }
        .buttonStyle(.plain)
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .environment(\.colorScheme, barAppearance)
    }

    private func compactAddress(_ tab: Tab) -> some View {
        let geometry = engine.duoGeometry
        let layout = BrowserBarLayout(geometry: geometry, progress: 1)
        return Button {
            tab.collapsed = false
        } label: {
            domain(tab, compact: true)
                .padding(.horizontal, 13)
                .frame(minHeight: 24)
                .browserGlass()
                .padding(.top, 8)
                .frame(minWidth: 64, minHeight: BrowserBarLayout.compactHeight)
                .contentShape(Rectangle())
        }
        .accessibilityLabel("Show toolbar")
        .accessibilityValue(tab.url.displayHost)
        .padding(.horizontal, max(16, geometry.topRightClearance))
        .frame(maxWidth: 640)
        .frame(maxWidth: .infinity)
        .frame(height: layout.top, alignment: .bottom)
        .background(headerBackground)
        .overlay(alignment: .bottom) { Divider().allowsHitTesting(false) }
    }

    private var headerBackground: some View {
        Rectangle().fill(.ultraThinMaterial)
            .overlay(Color(uiColor: pageColor ?? .systemBackground).opacity(0.8))
            .allowsHitTesting(false)
    }

    private var duoToolbar: some View {
        let geometry = engine.duoGeometry
        let progress = tab?.collapseProgress ?? 0
        let layout = BrowserBarLayout(
            geometry: geometry, progress: progress, tabCount: tab == nil ? 0 : space.tabs.count)
        let wide = geometry.isWideDisplay
        let gap: CGFloat = wide ? 12 : 8
        return ZStack(alignment: .top) {
            if layout.showsTabs {
                TabStrip(engine: engine, space: space)
                    .padding(.horizontal, 16)
                    .offset(y: 84 - 70 * progress)
                    .opacity(max(0, 1 - progress * 2.5))
                    .allowsHitTesting(progress < 0.3)
                    .accessibilityHidden(progress >= 0.3)
            }
            DuoToolbarRow(progress: progress, clearance: layout.trailingClearance, gap: gap) {
                HStack(spacing: gap) {
                    if let tab { navigation(tab) }
                    if wide || tab == nil {
                        barButton("book", "Library") { engine.panel = .library }
                    }
                }
                .recede(with: progress)
                if let tab { address(tab, progress: progress) } else { search }
                HStack(spacing: 0) {
                    if wide, tab != nil {
                        Button { engine.panel = .newTab } label: {
                            Image(systemName: "plus").font(.system(size: 21, weight: .medium))
                                .frame(width: 48, height: 48).contentShape(Rectangle())
                        }
                        .accessibilityLabel("New tab")
                    }
                    tabs
                }
                .browserGlass()
                .recede(with: progress)
            }
        }
        .frame(height: layout.top, alignment: .top)
        .background(headerBackground)
        .overlay(alignment: .bottom) { Divider().allowsHitTesting(false) }
    }

    private var controlSize: CGFloat { engine.duoGeometry.usesTopToolbar ? 48 : 50 }

    private var toolbar: some View {
        HStack(spacing: 10) {
            if let tab {
                navigation(tab)
                address(tab)
            } else {
                barButton("book", "Library") { engine.panel = .library }
                search
            }
            tabs.browserGlass()
        }
        .frame(maxWidth: 640)
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 14)
        .frame(height: BrowserBarLayout.expandedHeight)
        .background {
            if #available(iOS 26, *), let pageColor {
                let color = Color(uiColor: pageColor)
                Rectangle().fill(.ultraThinMaterial)
                    .overlay(color.opacity(0.5))
                    .mask(
                        LinearGradient(
                            stops: [
                                .init(color: .clear, location: 0),
                                .init(color: .black, location: 0.4),
                            ], startPoint: .top, endPoint: .bottom)
                    )
                    .padding(.top, -26)
                    .ignoresSafeArea(.container, edges: .bottom)
                    .allowsHitTesting(false)
            }
        }
    }

    private var pageColor: UIColor? {
        guard tab?.failure == nil else { return nil }
        return tab?.pageColor
    }

    private var barAppearance: ColorScheme {
        guard #available(iOS 26, *), let pageColor else { return appearance }
        var brightness: CGFloat = 0
        var alpha: CGFloat = 0
        guard pageColor.getWhite(&brightness, alpha: &alpha), alpha > 0.5 else { return appearance }
        return brightness < 0.5 ? .dark : .light
    }

    private func barButton(_ icon: String, _ title: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.system(size: 19, weight: .medium))
                .frame(width: controlSize, height: controlSize)
                .contentShape(Circle())
                .browserGlass()
        }
        .accessibilityLabel(title)
    }

    private func navigation(_ tab: Tab) -> some View {
        barButton(tab.canBack || engine.duoGeometry.usesTopToolbar ? "chevron.backward" : "house", tab.canBack ? "Back" : "Home") {
            if tab.canBack { tab.view?.goBack() } else { engine.showHome() }
        }
        .contextMenu {
            if tab.canForward {
                Button("Forward", systemImage: "chevron.forward") { tab.view?.goForward() }
            }
            Button("Home", systemImage: "house") { engine.showHome() }
            Button("Library", systemImage: "book") { engine.panel = .library }
        }
    }

    private var search: some View {
        Button {
            engine.panel = .newTab
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass").imageScale(.small)
                ViewThatFits(in: .horizontal) {
                    Text("Search or enter address").fixedSize()
                    Text("Search").lineLimit(1)
                }
            }
            .font(.body)
            .foregroundStyle(.secondary)
            .padding(.horizontal, 10)
            .frame(maxWidth: .infinity, minHeight: controlSize)
            .contentShape(Capsule())
            .browserGlass()
        }
        .accessibilityLabel("Search or enter address")
        .accessibilityIdentifier("New tab")
    }

    private func address(_ tab: Tab, progress: CGFloat = 0) -> some View {
        let side = 46 * max(0, 1 - progress * 1.85)
        return HStack(spacing: 0) {
            Button {
                engine.panel = .site
            } label: {
                Group {
                    if tab.url.scheme == "https" && engine.duoGeometry.usesTopToolbar {
                        Image(systemName: "text.alignleft").font(.system(size: 16, weight: .medium))
                    } else if tab.url.scheme == "https" {
                        PageMenuIcon()
                    } else {
                        Image(systemName: "exclamationmark.triangle")
                    }
                }
                .frame(width: 46, height: controlSize)
                .contentShape(Rectangle())
            }
            .accessibilityLabel("Site controls")
            .accessibilityValue(tab.url.scheme == "https" ? "HTTPS" : "Not secure")
            .recede(with: progress)
            .frame(width: side)
            Button {
                if progress >= 0.5 { tab.showToolbar() } else { engine.panel = .search }
            } label: {
                domain(tab, compact: progress >= 0.5, progress: progress)
                    .padding(.horizontal, 13 * progress)
                    .frame(maxWidth: .infinity, minHeight: controlSize)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel(progress >= 0.5 ? "Show toolbar" : "Address bar")
            .accessibilityValue(tab.url.displayHost)
            Button {
                if tab.failure == nil { tab.view?.reload() } else { tab.navigate(tab.url) }
            } label: {
                Image(systemName: "arrow.clockwise")
                    .font(.system(size: 16, weight: .medium))
                    .frame(width: 46, height: controlSize)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("Reload")
            .recede(with: progress)
            .frame(width: side)
        }
        .frame(height: controlSize - progress * 24)
        .browserGlass()
        .overlay(alignment: .bottom) {
            if tab.failure == nil && tab.progress > 0 && tab.progress < 1 {
                ProgressView(value: tab.progress)
                    .progressViewStyle(.linear)
                    .padding(.horizontal, 24).offset(y: 1)
                    .opacity(max(0, 1 - 2 * progress))
                    .accessibilityLabel("Loading page")
            }
        }
        .highPriorityGesture(
            DragGesture(minimumDistance: 20).onEnded { value in
                guard let index = space.tabs.firstIndex(where: { $0 === tab }),
                    let target = BrowserSwipe.target(
                        from: index, translation: value.translation, direction: direction)
                else { return }
                if space.tabs.indices.contains(target) {
                    engine.select(space, tab: space.tabs[target])
                } else if target == space.tabs.endIndex {
                    engine.panel = .newTab
                }
            })
    }

    private func domain(_ tab: Tab, compact: Bool, progress: CGFloat = 0) -> some View {
        let size = expandedText + (compactText - expandedText) * progress
        return HStack(spacing: 5) {
            if compact && tab.url.scheme != "https" {
                Image(systemName: "exclamationmark.triangle")
            }
            Text(tab.url.displayHost).lineLimit(1).truncationMode(.middle).minimumScaleFactor(0.82)
        }
        .font(engine.duoGeometry.usesTopToolbar ? .system(size: size, weight: .medium)
            : compact ? .caption2.weight(.medium) : .body)
    }

    private var tabs: some View {
        Button {
            tab?.snapshot()
            engine.panel = .drawer
        } label: {
            Image(systemName: "square.on.square").font(.system(size: 19, weight: .medium))
                .frame(width: controlSize, height: controlSize).contentShape(Rectangle())
        }
        .accessibilityLabel("Tab drawer")
        .accessibilityValue("\(space.tabs.count) open in \(space.name)")
        .accessibilityAction(named: "New tab") { engine.panel = .newTab }
        .contextMenu {
            Button("New tab", systemImage: "plus") { engine.panel = .newTab }
            Divider()
            SpaceMenu(engine: engine)
        }
    }
}

private struct TabStrip: View {
    let engine: SyncEngine
    let space: Space
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        GeometryReader { proxy in
            let width = max(106, proxy.size.width / CGFloat(max(1, space.tabs.count)))
            ScrollViewReader { reader in
                ScrollView(.horizontal) {
                    HStack(spacing: 0) {
                        ForEach(space.tabs) { tab in
                            let selected = tab.id == space.selected
                            HStack(spacing: 0) {
                                if selected {
                                    Button { engine.close(tab, in: space) } label: {
                                        Image(systemName: "xmark.circle.fill").font(.system(size: 14))
                                            .frame(width: 32, height: 36).contentShape(Rectangle())
                                    }
                                    .accessibilityLabel("Close \(tab.title)")
                                }
                                Button {
                                    tab.collapsed = false
                                    engine.select(space, tab: tab)
                                } label: {
                                    HStack(spacing: 7) {
                                        if !selected { SiteIcon(url: tab.url, image: tab.icon, size: 16) }
                                        Text(tab.title).lineLimit(1).font(.footnote.weight(.medium))
                                    }
                                    .padding(.leading, selected ? 0 : 10)
                                    .padding(.trailing, 10)
                                    .frame(maxWidth: .infinity, minHeight: 36)
                                    .contentShape(Rectangle())
                                }
                                .accessibilityAddTraits(selected ? .isSelected : [])
                            }
                            .frame(width: width, height: 36)
                            .background {
                                if selected {
                                    Capsule().fill(.clear).browserGlass().padding(2)
                                }
                            }
                            .overlay(alignment: .leading) {
                                if !selected && space.tabs.first !== tab {
                                    Divider().padding(.vertical, 5)
                                }
                            }
                            .id(tab.id)
                        }
                    }
                }
                .scrollIndicators(.hidden)
                .onChange(of: space.selected, initial: true) { old, selected in
                    if let selected {
                        withAnimation(old == nil || reduceMotion ? nil : .snappy) {
                            reader.scrollTo(selected, anchor: .center)
                        }
                    }
                }
            }
        }
        .frame(height: 36)
        .background(.primary.opacity(0.1), in: Capsule())
        .clipShape(Capsule())
        .dynamicTypeSize(...DynamicTypeSize.xxLarge)
    }
}

private struct PageMenuIcon: View {
    var body: some View {
        VStack(spacing: 2.5) {
            RoundedRectangle(cornerRadius: 2).strokeBorder(lineWidth: 1.5).frame(height: 9)
            Capsule().frame(height: 1.5)
            Capsule().frame(height: 1.5)
        }.frame(width: 16)
    }
}

extension View {
    @ViewBuilder
    func browserGlass() -> some View {
        if #available(iOS 26, *) {
            glassEffect(.regular, in: Capsule())
        } else {
            background(.regularMaterial, in: Capsule())
                .overlay(Capsule().strokeBorder(.quaternary))
                .shadow(color: .black.opacity(0.1), radius: 6, y: 3)
        }
    }
}

struct SpaceMenu: View {
    let engine: SyncEngine

    var body: some View {
        ForEach(engine.spaces) { item in
            Button {
                engine.select(item)
            } label: {
                Label {
                    Text(item.name)
                } icon: {
                    if engine.current === item {
                        Image(systemName: "checkmark")
                    } else {
                        SpaceGlyph(icon: item.icon)
                    }
                }
            }
        }
        Divider()
        Button("New Space", systemImage: "plus") { engine.panel = .newSpace }
        Button("Edit Space", systemImage: "pencil") { engine.panel = .editSpace }
        Button("Settings", systemImage: "gearshape") { engine.panel = .settings }
    }
}
