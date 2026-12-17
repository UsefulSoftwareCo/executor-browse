import SwiftUI
import WebKit
import XCTest

@testable import Squishy

final class InterfaceTests: XCTestCase {
    func testAppBranding() {
        XCTAssertEqual(Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String, "Executor Browse")
        XCTAssertEqual(Bundle.main.object(forInfoDictionaryKey: "CFBundleName") as? String, "Executor Browse")
        XCTAssertNotNil(UIImage(named: "ExecutorMark"))
    }

    func testHorizontalSwipesRespectDirectionAndIgnoreVerticalScrolling() {
        let left = CGSize(width: -90, height: 10)
        let right = CGSize(width: 90, height: -10)
        XCTAssertEqual(BrowserSwipe.target(from: 2, translation: left, direction: .leftToRight), 3)
        XCTAssertEqual(BrowserSwipe.target(from: 2, translation: right, direction: .leftToRight), 1)
        XCTAssertEqual(BrowserSwipe.target(from: 2, translation: left, direction: .rightToLeft), 1)
        XCTAssertEqual(BrowserSwipe.target(from: 2, translation: right, direction: .rightToLeft), 3)
        XCTAssertNil(
            BrowserSwipe.target(from: 0, translation: CGSize(width: 15, height: 0), direction: .leftToRight))
        XCTAssertNil(
            BrowserSwipe.target(from: 0, translation: CGSize(width: 80, height: 95), direction: .leftToRight))
    }

    func testSearchOffersAQueryOnlyWhenInputIsNotAlreadyAnAddress() throws {
        let term = try XCTUnwrap(Address.destination("  best espresso + Chicago  "))
        XCTAssertEqual(term.searchTerm, "best espresso + Chicago")
        XCTAssertEqual(term.url.absoluteString, "https://duckduckgo.com?q=best%20espresso%20%2B%20Chicago")
        let direct = try XCTUnwrap(Address.destination("duckduckgo.com/about"))
        XCTAssertNil(direct.searchTerm)
        XCTAssertEqual(direct.url.absoluteString, "https://duckduckgo.com/about")
        XCTAssertEqual(try XCTUnwrap(Address.destination("www.swift.org")).url.displayHost, "swift.org")
        XCTAssertNil(Address.destination("   "))
        XCTAssertNil(Address.destination("file:///private"))
    }

    @MainActor
    func testSuggestionsPreferTabsThenFavoritesAndOnlyFromTheActiveSpace() async throws {
        let id = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: id))
        defer { defaults.removePersistentDomain(forName: id) }
        let engine = SyncEngine(defaults: defaults)
        let space = Space(
            Vault(vaultId: "personal", instanceId: id, name: "Personal", color: "#123456", isDefault: true),
            defaults: defaults)
        let first = try XCTUnwrap(URL(string: "https://example.org/one"))
        let second = try XCTUnwrap(URL(string: "https://example.org/two"))
        let tab = Tab(first, in: space, engine: engine)
        tab.title = "Example one"
        space.tabs = [tab]
        space.selected = tab.id
        let current = Entry(
            id: "a", url: first.absoluteString, title: "Example one", visitCount: nil, lastVisitTime: nil)
        let saved = Entry(
            id: "b", url: second.absoluteString, title: "Second", visitCount: nil, lastVisitTime: nil)
        let other = Entry(
            id: "c", url: "https://swift.org/", title: "Example three", visitCount: 4, lastVisitTime: 1)
        space.bookmarks = [current, saved]
        space.history = [current, saved, other]
        let matches = Suggestions(space: space, query: " ExAmple ", newTab: true)
        XCTAssertEqual(matches.tabs.map(\.id), [tab.id])
        XCTAssertEqual(matches.favorites.map(\.key), [saved.key])
        XCTAssertEqual(matches.history.map(\.key), [other.key])
        let editing = Suggestions(space: space, query: "one", newTab: false)
        XCTAssertTrue(editing.tabs.isEmpty)
        XCTAssertTrue(editing.favorites.isEmpty, "Do not suggest the current address while editing it")
        XCTAssertTrue(editing.history.isEmpty)
        let empty = Suggestions(space: space, query: "Missing", newTab: true)
        XCTAssertTrue(empty.tabs.isEmpty && empty.favorites.isEmpty && empty.history.isEmpty)
        XCTAssertEqual(space.history.count, 3)
        try await space.retire()
    }

    @MainActor
    func testWebKitMovesTheToolbarInsetBetweenEdgesWithoutLosingTheSafeArea() async throws {
        let id = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: id))
        defer { defaults.removePersistentDomain(forName: id) }
        let engine = SyncEngine(defaults: defaults)
        let space = Space(
            Vault(vaultId: "work", instanceId: id, name: "Work", color: "#ffffff", isDefault: true),
            defaults: defaults)
        let url = try XCTUnwrap(URL(string: "https://test.invalid/"))
        let tab = Tab(url, in: space, engine: engine)
        let web = WKWebView(frame: CGRect(x: 0, y: 0, width: 466, height: 678))
        for duo in [true, false] {
            let geometry = DuoCutoutGeometry(
                viewportSize: web.frame.size,
                safeAreaInsets: EdgeInsets(top: duo ? 0 : 59, leading: 0, bottom: 34, trailing: duo ? 84 : 0),
                topRightExclusionRect: duo ? CGRect(x: 376, y: 0, width: 90, height: 174) : .zero,
                hasTopRightCutout: duo, isWideDisplay: false, source: "test")
            engine.updateDuoGeometry(geometry)
            for compact in [false, true, false] {
                tab.collapsed = compact
                tab.applyDuoScrollInsets(to: web)
                let scroll = web.scrollView
                XCTAssertEqual(scroll.contentInsetAdjustmentBehavior, duo ? .never : .automatic)
                if #available(iOS 26, *) {
                    XCTAssertEqual(scroll.verticalScrollIndicatorInsets.top, duo ? 174 : (compact ? 46 : 0))
                    let bar: CGFloat = duo || compact ? 0 : 64
                    let top: CGFloat = duo ? (compact ? 46 : 84) : (compact ? 105 : 59)
                    XCTAssertEqual(web.obscuredContentInsets.top, top)
                    XCTAssertEqual(web.obscuredContentInsets.bottom, bar + 34)
                    XCTAssertEqual(scroll.contentInset.bottom, duo ? bar + 34 : bar)
                    XCTAssertEqual(scroll.verticalScrollIndicatorInsets.bottom, bar + 34)
                    XCTAssertEqual(scroll.contentInset.top, duo ? 84 : 0, "Keep the scroll origin stable")
                } else {
                    XCTAssertEqual(scroll.verticalScrollIndicatorInsets.top, duo ? 174 : 0)
                    XCTAssertEqual(scroll.contentInset.bottom, 0)
                }
            }
        }
        try await space.retire()
    }

    @MainActor
    func testDuoToolbarCollapseKeepsStatusBarVisible() async throws {
        let id = UUID().uuidString
        let root = URL.temporaryDirectory.appending(path: id)
        let defaults = try XCTUnwrap(UserDefaults(suiteName: id))
        let engine = SyncEngine(directory: root, defaults: defaults)
        await engine.activate()
        addTeardownBlock { @MainActor in
            await engine.suspend()
            for space in engine.spaces { try await space.retire() }
            defaults.removePersistentDomain(forName: id)
            try FileManager.default.removeItem(at: root)
        }
        let space = try XCTUnwrap(engine.current)
        let duo = DuoCutoutGeometry(
            viewportSize: CGSize(width: 669, height: 951),
            safeAreaInsets: EdgeInsets(top: 82, leading: 0, bottom: 34, trailing: 0),
            topRightExclusionRect: .zero, hasTopRightCutout: false, isWideDisplay: true,
            source: "test", isDuo: true)
        engine.updateDuoGeometry(duo)
        engine.open(try XCTUnwrap(URL(string: "https://scroll.invalid/")), in: space)
        let tab = try XCTUnwrap(space.current)
        let web = try XCTUnwrap(tab.view)
        let host = UIHostingController(rootView: BrowserView(engine: engine))
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }
        for compact in [false, true, false] {
            tab.collapsed = compact
            host.view.setNeedsLayout()
            host.view.layoutIfNeeded()
            if #available(iOS 27, *) {
                XCTAssertEqual(web.obscuredContentInsets.top, compact ? 46 : 84)
            }
            XCTAssertFalse(host.prefersStatusBarHidden)
        }
    }

    func testUnfoldedDuoCollapsesBothRowsWithoutMovingTheScrollOrigin() {
        let duo = DuoCutoutGeometry(
            viewportSize: CGSize(width: 669, height: 951),
            safeAreaInsets: EdgeInsets(top: 80, leading: 0, bottom: 34, trailing: 0),
            topRightExclusionRect: .zero, hasTopRightCutout: false, isWideDisplay: true,
            source: "test", isDuo: true)
        let single = BrowserBarLayout(geometry: duo, progress: 0)
        let expanded = BrowserBarLayout(geometry: duo, progress: 0, tabCount: 6)
        let compact = BrowserBarLayout(geometry: duo, progress: 1, tabCount: 6)
        XCTAssertFalse(single.showsTabs)
        XCTAssertEqual(single.top, 84)
        XCTAssertTrue(expanded.showsTabs)
        XCTAssertEqual(expanded.top, 132)
        XCTAssertEqual(expanded.indicatorTop, 132)
        XCTAssertEqual(compact.top, 46)
        XCTAssertEqual(expanded.bottom, 0)
        XCTAssertEqual(compact.bottom, 0)
        XCTAssertEqual(compact.documentTop, expanded.documentTop)
        let halfway = BrowserBarLayout(geometry: duo, progress: 0.5, tabCount: 6)
        XCTAssertEqual(halfway.top, 89)
        XCTAssertEqual(halfway.indicatorTop, 89)
        XCTAssertEqual(halfway.documentTop, 132)
        let partial = expanded.dragging(from: 0, by: 43, offset: 43)
        XCTAssertEqual(partial, 0.5)
        XCTAssertEqual(expanded.dragging(from: partial, by: -21.5, offset: 21.5), 0.25)
        XCTAssertEqual(expanded.dragging(from: 1, by: -20, offset: 0), 0)
        XCTAssertEqual(expanded.dragging(from: 0, by: 160, offset: 160), 1)
        XCTAssertFalse(expanded.shouldCollapse(progress: 0.7, velocity: 0, targetOffset: 60))
        XCTAssertTrue(expanded.shouldCollapse(progress: 0.3, velocity: 3, targetOffset: 200))
        XCTAssertFalse(expanded.shouldCollapse(progress: 0.7, velocity: -3, targetOffset: 400))
    }

    @MainActor
    func testWebExclusionOnlyCoversTheExposedPartOfTheCamera() throws {
        let geometry = DuoLayout.resolve(
            .init(viewportSize: CGSize(width: 669, height: 951), safeAreaInsets: .zero,
                  horizontalAdaptedSafeArea: nil, verticalAdaptedSafeArea: nil, occlusionRegions: [],
                  statusBarFrame: CGRect(x: 522, y: 24, width: 128, height: 48), modelIdentifier: "iPhone19,4"))
        XCTAssertTrue(geometry.hasTopRightCutout)
        XCTAssertEqual(geometry.webExclusion(below: 84), .zero)
        let hidden = DuoLayout.resolve(
            .init(viewportSize: geometry.viewportSize, safeAreaInsets: .zero,
                  horizontalAdaptedSafeArea: nil, verticalAdaptedSafeArea: nil, occlusionRegions: [],
                  statusBarFrame: .zero, modelIdentifier: "iPhone19,4"))
        let before = BrowserBarLayout(geometry: geometry, progress: 0.5)
        let after = BrowserBarLayout(geometry: hidden, progress: 0.5)
        XCTAssertEqual(before.trailingClearance, 128)
        XCTAssertEqual(before.trailingClearance, after.trailingClearance)
        XCTAssertEqual(before.top, after.top)
        let id = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: id))
        defer { defaults.removePersistentDomain(forName: id) }
        let coordinator = DuoAvoidanceCoordinator(defaults: defaults)
        let json = coordinator.configJSON(for: URL(string: "https://example.org"), geometry: geometry, obscuredTop: 84)
        let config = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
        XCTAssertEqual(config["enabled"] as? Bool, false)
        XCTAssertEqual(config["requestCandidates"] as? Bool, false)
        XCTAssertNil(config["aiPlan"])

        let cover = DuoCutoutGeometry(
            viewportSize: CGSize(width: 466, height: 678), safeAreaInsets: EdgeInsets(),
            topRightExclusionRect: CGRect(x: 376, y: 0, width: 90, height: 174),
            hasTopRightCutout: true, isWideDisplay: false, source: "test")
        XCTAssertEqual(cover.webExclusion(below: 84), CGRect(x: 376, y: 0, width: 90, height: 90))
    }

    func testCustomSpaceColorsRemainLegibleInBothAppearances() {
        for hex in palette + ["#ffffff", "#000000", "#ffff00", "#ff00ff", "#0000ff", "#004422", "#4f46e5"] {
            let accent = SpaceAccent(hex: hex)
            XCTAssertEqual(accent.swatch.hexRGB, hex)
            let day = luminance(accent.resolved(dark: false))
            let night = luminance(accent.resolved(dark: true))
            XCTAssertGreaterThanOrEqual((0.89 + 0.05) / (day + 0.05), 4.5, "\(hex) on grouped background")
            XCTAssertGreaterThanOrEqual(
                (night + 0.05) / (0.027 + 0.05), 4.5, "\(hex) on elevated dark background")
            let swatch = luminance(UIColor(Color(hex: hex)))
            let foreground = luminance(UIColor(accent.foreground))
            XCTAssertGreaterThanOrEqual(
                (max(swatch, foreground) + 0.05) / (min(swatch, foreground) + 0.05), 4.5, "\(hex) swatch")
        }
    }

    private func luminance(_ color: UIColor) -> CGFloat {
        var r: CGFloat = 0
        var g: CGFloat = 0
        var b: CGFloat = 0
        var a: CGFloat = 0
        XCTAssertTrue(color.getRed(&r, green: &g, blue: &b, alpha: &a))
        func linear(_ c: CGFloat) -> CGFloat { c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4) }
        return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
    }
}
