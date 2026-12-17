import SwiftUI
import WebKit

struct BrowserView: View {
    @Bindable var engine: SyncEngine
    @Environment(\.scenePhase) private var phase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var findAfterDismiss = false

    private var foregroundKey: String {
        let space = engine.current
        return "\(space?.id ?? "")\n\(space?.current?.id.uuidString ?? "")"
    }

    var body: some View {
        let duo = engine.duoGeometry
        ZStack {
            DuoMetricsReader { engine.updateDuoGeometry($0) }
                .allowsHitTesting(false)
                .ignoresSafeArea()
            if let space = engine.current {
                VStack(spacing: 0) {
                    if !engine.showingHome, let tab = space.current, let web = tab.view {
                        let page = Page(tab: tab, web: web, duo: duo).id(tab.id)
                        let toolbar = BrowserBar(engine: engine, space: space, tab: tab)
                        let address = BrowserBar(engine: engine, space: space, tab: tab, compact: true)
                        if #available(iOS 27, *), duo.usesTopToolbar {
                            ZStack(alignment: .top) {
                                page.ignoresSafeArea(.container, edges: .bottom)
                                toolbar
                            }
                            .toolbarVisibility(tab.collapseProgress > 0.5 ? .hidden : .automatic, for: .statusBar)
                        } else if #available(iOS 26, *) {
                            ZStack(alignment: .bottom) {
                                page.ignoresSafeArea(.container, edges: .bottom)
                                Group {
                                    if tab.collapsed {
                                        address.frame(maxHeight: .infinity, alignment: .top)
                                            .transition(.opacity.combined(with: .offset(y: -12)))
                                    } else {
                                        toolbar.transition(
                                            .opacity.combined(with: .offset(y: 20)))
                                    }
                                }
                                .animation(reduceMotion ? nil : .snappy(duration: 0.24), value: tab.collapsed)
                            }
                        } else {
                            if tab.collapsed { address }
                            page
                            if !tab.collapsed { toolbar }
                        }
                    } else {
                        if duo.usesTopToolbar {
                            BrowserBar(engine: engine, space: space, tab: nil)
                        }
                        Home(engine: engine, space: space, duo: duo)
                        if !duo.usesTopToolbar {
                            BrowserBar(engine: engine, space: space, tab: nil)
                        }
                    }
                }
                .ignoresSafeArea(.container, edges: duo.usesTopToolbar ? [.top, .horizontal] : .top)
                .tint(space.tint)
                .modifier(Notice(engine: engine))
            } else {
                Startup(engine: engine)
            }
        }
        .onChange(of: foregroundKey, initial: true) { _, _ in
            engine.refreshForeground()
        }
        .sheet(
            item: $engine.panel,
            onDismiss: {
                if findAfterDismiss {
                    findAfterDismiss = false
                    engine.current?.current?.view?.findInteraction?.presentFindNavigator(showingReplace: false)
                }
            }
        ) { panel in
            if let space = engine.current {
                Group {
                    switch panel {
                    case .drawer: Drawer(engine: engine)
                    case .search, .newTab: Omnibox(engine: engine, space: space, newTab: panel == .newTab)
                    case .settings: Settings(engine: engine)
                    case .site:
                        SiteControls(engine: engine, space: space) {
                            findAfterDismiss = true
                            engine.panel = nil
                        }
                    case .library, .history: Library(engine: engine, space: space, history: panel == .history)
                    case .newSpace, .editSpace:
                        SpaceEditor(engine: engine, space: panel == .editSpace ? space : nil)
                    case .pairing: Pairing(engine: engine)
                    }
                }
                .tint(space.tint)
                .presentationDragIndicator(.visible)
                .overlay { if phase == .background { Color(.systemBackground).ignoresSafeArea() } }
            }
        }
        .overlay { if phase == .background { Color(.systemBackground).ignoresSafeArea() } }
    }
}

private struct Startup: View {
    let engine: SyncEngine

    var body: some View {
        VStack(spacing: 18) {
            Image("Pip").resizable().scaledToFit().frame(width: 76).accessibilityHidden(true)
            if let failure = engine.failure {
                Text("Couldn’t open Squishy").font(.title2.bold())
                Text(failure).foregroundStyle(.secondary).multilineTextAlignment(.center)
                Button("Try again") {
                    engine.failure = nil
                    Task { await engine.activate() }
                }
                .buttonStyle(.borderedProminent).controlSize(.large).tint(.indigo)
            } else {
                ProgressView().accessibilityLabel("Opening Squishy")
            }
        }
        .padding(24)
    }
}

private struct Page: View {
    let tab: Tab
    let web: WKWebView
    let duo: DuoCutoutGeometry

    var body: some View {
        WebContent(web: web, duoGeometry: duo, progress: tab.collapseProgress, tabCount: tab.space?.tabs.count ?? 0) {
            tab.updateViewport(of: web)
        }
        .overlay {
            if let failure = tab.failure {
                ContentUnavailableView {
                    Label("Can’t open page", systemImage: "globe")
                } description: {
                    Text(failure)
                } actions: {
                    Button("Try again") { tab.navigate(tab.url) }
                        .buttonStyle(.borderedProminent).controlSize(.large)
                }
                .padding(.top, duo.topBarInset)
                .padding(.trailing, duo.topRightClearance)
                .background(.background)
            }
        }
    }
}
