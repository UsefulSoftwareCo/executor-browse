import SwiftUI
import WebKit

@MainActor @Observable
final class Tab: NSObject, Identifiable, WKNavigationDelegate, WKUIDelegate, UIScrollViewDelegate,
    WKScriptMessageHandler
{
    let id = UUID()
    var url: URL
    var title: String
    var preview: UIImage?
    var icon: UIImage?
    private(set) var collapseProgress: CGFloat = 0
    var collapsed: Bool {
        get { collapseProgress == 1 }
        set {
            stopSettling()
            collapseProgress = newValue ? 1 : 0
        }
    }
    var canBack = false
    var canForward = false
    var progress = 0.0
    private(set) var pageColor: UIColor?
    var failure: String?
    private var restoring: Bool
    @ObservationIgnored private var previousOffset: CGFloat = 0
    @ObservationIgnored private var displayLink: CADisplayLink?
    @ObservationIgnored private var settling: (start: CFTimeInterval, from: CGFloat, to: CGFloat, velocity: CGFloat)?
    private var observations = [NSKeyValueObservation]()
    private var loadTask: Task<Void, Never>?
    private var installedPreloadOrigin: String?
    private var installedDuoConfig: String?
    @ObservationIgnored private var appliedWebExclusion: CGRect = .zero
    private(set) var view: WKWebView?
    weak var space: Space?
    weak var engine: SyncEngine?

    init(_ url: URL, in space: Space, engine: SyncEngine, restoredTitle: String? = nil) {
        self.url = url
        self.space = space
        self.engine = engine
        self.title = restoredTitle?.nonempty ?? url.host ?? "New Tab"
        self.restoring = restoredTitle != nil
        super.init()
    }

    func activate() {
        if let space, let engine { engine.foreground(self, in: space) }
        guard view == nil, let store = space?.store else { return }
        let config = WKWebViewConfiguration()
        config.websiteDataStore = store
        config.allowsInlineMediaPlayback = true
        config.applicationNameForUserAgent = "Version/18.0 Mobile/15E148 Safari/604.1"
        config.userContentController.add(
            WeakScriptMessageHandler(self),
            contentWorld: .defaultClient,
            name: DuoAvoidanceCoordinator.messageHandlerName)
        installCoreUserScripts(on: config.userContentController, targetURL: url)
        let web = WKWebView(frame: .zero, configuration: config)
        web.allowsBackForwardNavigationGestures = true
        web.isFindInteractionEnabled = true
        web.navigationDelegate = self
        web.uiDelegate = self
        web.scrollView.delegate = self
        view = web
        applyDuoScrollInsets(to: web)
        observations = [
            web.observe(\.underPageBackgroundColor, options: [.initial, .new]) { [weak self] web, _ in
                Task { @MainActor in self?.pageColor = web.underPageBackgroundColor }
            },
            web.observe(\.estimatedProgress) { [weak self] web, _ in
                Task { @MainActor in self?.progress = web.estimatedProgress }
            },
            web.observe(\.canGoBack) { [weak self] web, _ in
                Task { @MainActor in self?.canBack = web.canGoBack }
            },
            web.observe(\.canGoForward) { [weak self] web, _ in
                Task { @MainActor in self?.canForward = web.canGoForward }
            },
            web.observe(\.title) { [weak self] web, _ in
                Task { @MainActor in
                    guard let self, let title = web.title?.nonempty else { return }
                    self.title = title
                }
            },
            web.observe(\.url) { [weak self] web, _ in
                Task { @MainActor in
                    guard let self, let space = self.space, let next = web.url,
                        Address.web(next.absoluteString) != nil, self.url != next
                    else { return }
                    self.url = next
                    self.engine?.changed(space)
                }
            },
        ]
        loadPrepared(url, in: web)
    }

    func navigate(_ next: URL) {
        restoring = false
        failure = nil
        url = next
        title = next.host ?? "New Tab"
        icon = nil
        preview = nil
        if let space, let engine { engine.foreground(self, in: space) }
        if let view { loadPrepared(next, in: view) } else { activate() }
    }

    private func loadPrepared(_ targetURL: URL, in web: WKWebView) {
        loadTask?.cancel()
        if progress <= 0 || progress >= 1 { progress = 0.08 }
        loadTask = Task { @MainActor [weak self, weak web] in
            guard let self, let web, self.view === web else { return }
            if let space = self.space, let engine = self.engine {
                await engine.siteSync.prepareNavigation(to: targetURL, in: space, engine: engine)
                guard !Task.isCancelled, self.view === web, self.url == targetURL else { return }
                self.installUserScripts(for: targetURL, in: space, on: web, engine: engine)
            }
            guard !Task.isCancelled, self.view === web else { return }
            web.load(URLRequest(url: targetURL))
        }
    }

    private var barLayout: BrowserBarLayout {
        BrowserBarLayout(
            geometry: engine?.duoGeometry ?? .none, progress: collapseProgress, tabCount: space?.tabs.count ?? 0)
    }

    private func installCoreUserScripts(on controller: WKUserContentController, targetURL: URL?) {
        controller.addUserScript(
            WKUserScript(
                source: SiteStorageBridge.documentStartShim,
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true))
        let duoConfig = engine.map {
            $0.duoAvoidance.configJSON(for: targetURL, geometry: $0.duoGeometry, obscuredTop: barLayout.top)
        }
        installedDuoConfig = duoConfig
        controller.addUserScript(DuoAvoidanceCoordinator.makeUserScript(initialConfigJSON: duoConfig))
    }

    private func installUserScripts(for targetURL: URL, in space: Space, on web: WKWebView, engine: SyncEngine) {
        let staged = engine.siteSync.pendingLocalStorage(for: targetURL, in: space)
        let desiredOrigin = staged?.origin
        let desiredDuoConfig = engine.duoAvoidance.configJSON(
            for: targetURL, geometry: engine.duoGeometry, obscuredTop: barLayout.top)
        guard desiredOrigin != nil || installedPreloadOrigin != nil || desiredDuoConfig != installedDuoConfig else {
            return
        }
        let controller = web.configuration.userContentController
        controller.removeAllUserScripts()
        installCoreUserScripts(on: controller, targetURL: targetURL)
        if let staged, let script = SiteStorageBridge.preLoadLocalStorageScript(
            origin: staged.origin, entries: staged.entries)
        {
            controller.addUserScript(script)
            installedPreloadOrigin = staged.origin
        } else {
            installedPreloadOrigin = nil
        }
    }

    func applyDuoLayout() {
        guard let web = view, let engine else { return }
        applyDuoScrollInsets(to: web)
        appliedWebExclusion = engine.duoGeometry.webExclusion(below: barLayout.top)
        let targetURL = web.url ?? url
        if let space {
            installUserScripts(for: targetURL, in: space, on: web, engine: engine)
        }
        let js = engine.duoAvoidance.updateInvocationJS(
            for: targetURL, geometry: engine.duoGeometry, obscuredTop: barLayout.top)
        web.evaluateJavaScript(js, in: nil, in: .defaultClient) { _ in }
    }

    // A status-bar change halfway through a drag can expose a temporary sliver of
    // the exclusion rectangle. Only adjust the site when the visible bar settles.
    func updateViewport(of web: WKWebView) {
        if (collapseProgress == 0 || collapseProgress == 1), let geometry = engine?.duoGeometry,
            appliedWebExclusion != geometry.webExclusion(below: barLayout.top)
        {
            applyDuoLayout()
        } else {
            applyDuoScrollInsets(to: web)
        }
    }

    func applyDuoScrollInsets(to web: WKWebView) {
        guard let geometry = engine?.duoGeometry else { return }
        let scroll = web.scrollView
        let behavior: UIScrollView.ContentInsetAdjustmentBehavior =
            geometry.usesTopToolbar ? .never : .automatic
        if scroll.contentInsetAdjustmentBehavior != behavior {
            scroll.contentInsetAdjustmentBehavior = behavior
        }
        var bottom: CGFloat = 0
        var indicatorTop = geometry.topRightExclusionRect.maxY
        if #available(iOS 26, *) {
            // Keep the document anchored while fixed controls follow the visible edge.
            let layout = barLayout
            bottom = layout.bottom + geometry.safeAreaInsets.bottom
            indicatorTop = layout.indicatorTop
            let obscured = UIEdgeInsets(top: layout.top, left: 0, bottom: bottom, right: 0)
            if web.obscuredContentInsets != obscured { web.obscuredContentInsets = obscured }
            let extra = geometry.usesTopToolbar ? bottom : layout.bottom
            let inset = UIEdgeInsets(top: layout.documentTop, left: 0, bottom: extra, right: 0)
            if scroll.contentInset != inset {
                let atTop = scroll.contentOffset.y <= -scroll.adjustedContentInset.top + 1
                scroll.contentInset = inset
                if atTop && !scroll.isDragging {
                    scroll.contentOffset.y = -scroll.adjustedContentInset.top
                }
            }
        }
        let indicator = UIEdgeInsets(top: indicatorTop, left: 0, bottom: bottom, right: 0)
        if scroll.verticalScrollIndicatorInsets != indicator {
            scroll.verticalScrollIndicatorInsets = indicator
        }
    }

    func userContentController(
        _ userContentController: WKUserContentController, didReceive message: WKScriptMessage
    ) {
        guard message.name == DuoAvoidanceCoordinator.messageHandlerName,
            message.frameInfo.isMainFrame,
            let body = message.body as? [String: Any],
            let origin = body["origin"] as? String,
            let vw = (body["viewportWidth"] as? NSNumber)?.doubleValue,
            let rawExcl = body["exclusion"] as? [String: Any],
            let rawCandidates = body["candidates"] as? [[String: Any]],
            engine != nil
        else { return }

        let excl = CGRect(
            x: (rawExcl["x"] as? NSNumber)?.doubleValue ?? 0,
            y: (rawExcl["y"] as? NSNumber)?.doubleValue ?? 0,
            width: (rawExcl["width"] as? NSNumber)?.doubleValue ?? 0,
            height: (rawExcl["height"] as? NSNumber)?.doubleValue ?? 0)

        let candidates: [DuoLayoutCandidate] = rawCandidates.compactMap { item in
            guard let id = (item["candidateId"] as? NSNumber)?.intValue,
                let tag = item["tag"] as? String,
                let role = item["role"] as? String,
                let position = item["position"] as? String,
                let display = item["display"] as? String,
                let x = (item["x"] as? NSNumber)?.intValue,
                let y = (item["y"] as? NSNumber)?.intValue,
                let w = (item["width"] as? NSNumber)?.intValue,
                let h = (item["height"] as? NSNumber)?.intValue,
                let parentChain = item["parentChain"] as? String
            else { return nil }
            return DuoLayoutCandidate(
                candidateId: id,
                tag: tag,
                role: role,
                position: position,
                display: display,
                x: x,
                y: y,
                width: w,
                height: h,
                parentChain: parentChain,
                isInteractive: (item["isInteractive"] as? Bool) ?? false,
                interactiveChildCount: (item["interactiveChildCount"] as? NSNumber)?.intValue ?? 0,
                tier1Strategy: (item["tier1Strategy"] as? String) ?? "none",
                tier1ShiftPx: (item["tier1ShiftPx"] as? NSNumber)?.intValue ?? 0,
                clearedAfterTier1: (item["clearedAfterTier1"] as? Bool) ?? true)
        }

        Task { @MainActor [weak self] in
            guard let self, let engine = self.engine else { return }
            if let plan = await engine.duoAvoidance.evaluateCandidates(
                origin: origin, viewportWidth: vw, exclusion: excl, candidates: candidates),
                !plan.keepTier1
            {
                self.applyDuoLayout()
            }
        }
    }

    func discard() {
        if let space, let engine { engine.tabDidDiscard(self, in: space) }
        stopSettling()
        loadTask?.cancel()
        loadTask = nil
        installedPreloadOrigin = nil
        installedDuoConfig = nil
        observations.removeAll()
        view?.configuration.userContentController.removeScriptMessageHandler(
            forName: DuoAvoidanceCoordinator.messageHandlerName,
            contentWorld: .defaultClient)
        view?.stopLoading()
        view?.navigationDelegate = nil
        view?.uiDelegate = nil
        view?.scrollView.delegate = nil
        view = nil
        preview = nil
        space = nil
    }

    func snapshot() {
        guard let view, view.bounds.width > 0 else { return }
        let config = WKSnapshotConfiguration()
        config.snapshotWidth = 240
        let address = url
        view.takeSnapshot(with: config) { [weak self] image, _ in
            if self?.url == address, let image { self?.preview = image }
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async
        -> WKNavigationActionPolicy
    {
        guard action.targetFrame?.isMainFrame != false else { return .allow }
        guard let url = action.request.url, Address.web(url.absoluteString) != nil else { return .cancel }
        if action.targetFrame == nil {
            if let space, action.navigationType == .linkActivated { engine?.open(url, in: space) }
            return .cancel
        }
        if let space, let engine {
            let currentSite = SiteKey.forURL(self.url)
            let nextSite = SiteKey.forURL(url)
            if nextSite != nil && (nextSite != currentSite || engine.siteSync.needsPreparation(for: url, in: space)) {
                await engine.siteSync.prepareNavigation(to: url, in: space, engine: engine)
            }
            installUserScripts(for: url, in: space, on: webView, engine: engine)
        }
        return .allow
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        collapsed = false
        failure = nil
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        applyDuoLayout()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let space, let url = webView.url, Address.web(url.absoluteString) != nil else { return }
        self.url = url
        title = webView.title?.nonempty ?? url.host ?? url.absoluteString
        applyDuoLayout()
        if !restoring { engine?.visit(self, in: space) }
        restoring = false
        engine?.changed(space)
        snapshot()
        Task { [weak self] in
            guard let self, let space = self.space, let engine = self.engine else { return }
            await engine.siteSync.handleDidFinishLoad(tab: self, in: space, engine: engine)
        }
        Task { [weak self] in
            guard let iconURL = URL(string: "/favicon.ico", relativeTo: url)?.absoluteURL,
                iconURL.scheme == "https"
            else { return }
            let config = URLSessionConfiguration.ephemeral
            config.httpCookieStorage = nil
            config.urlCredentialStorage = nil
            config.timeoutIntervalForRequest = 5
            let session = URLSession(configuration: config)
            defer { session.invalidateAndCancel() }
            guard let (bytes, response) = try? await session.bytes(from: iconURL),
                response.mimeType?.hasPrefix("image/") == true
            else { return }
            var data = Data()
            do {
                for try await byte in bytes {
                    guard data.count < 256 * 1024 else { return }
                    data.append(byte)
                }
            } catch { return }
            if self?.url == url { self?.icon = UIImage(data: data) }
        }
    }

    func webView(
        _ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error
    ) {
        if (error as NSError).code != NSURLErrorCancelled { failure = error.localizedDescription }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        self.webView(webView, didFailProvisionalNavigation: navigation, withError: error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        failure = "This page closed unexpectedly."
    }

    func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
        stopSettling()
        previousOffset = scrollOffset(in: scrollView)
    }

    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        guard scrollView.isDragging, !scrollView.isZooming else { return }
        let offset = scrollOffset(in: scrollView)
        let delta = offset - previousOffset
        if engine?.duoGeometry.usesTopToolbar == true {
            let next = barLayout.dragging(from: collapseProgress, by: delta, offset: offset)
            if next != collapseProgress { collapseProgress = next }
        } else {
            guard abs(delta) > 22 else { return }
            collapsed = offset > 64 && delta > 0
        }
        previousOffset = offset
    }

    private func scrollOffset(in scroll: UIScrollView, y: CGFloat? = nil) -> CGFloat {
        let inset = scroll.adjustedContentInset
        let limit = scroll.contentSize.height + inset.top + inset.bottom - scroll.bounds.height
        return max(0, min(limit, (y ?? scroll.contentOffset.y) + inset.top))
    }

    func scrollViewWillEndDragging(
        _ scrollView: UIScrollView, withVelocity velocity: CGPoint, targetContentOffset: UnsafeMutablePointer<CGPoint>
    ) {
        guard engine?.duoGeometry.usesTopToolbar == true else { return }
        let layout = barLayout
        let speed = velocity.y * 1000 / layout.scrollDistance
        let target = scrollOffset(in: scrollView, y: targetContentOffset.pointee.y)
        let compact = layout.shouldCollapse(progress: collapseProgress, velocity: speed, targetOffset: target)
        settleToolbar(compact: compact, velocity: speed)
    }

    func scrollViewDidScrollToTop(_ scrollView: UIScrollView) {
        showToolbar()
    }

    func showToolbar() {
        settleToolbar(compact: false, velocity: 0)
    }

    private func settleToolbar(compact: Bool, velocity: CGFloat) {
        stopSettling()
        let target: CGFloat = compact ? 1 : 0
        guard collapseProgress != target else { return }
        guard !UIAccessibility.isReduceMotionEnabled, engine?.duoGeometry.usesTopToolbar == true else {
            collapsed = compact
            return
        }
        settling = (CACurrentMediaTime(), collapseProgress, target, max(-10, min(10, velocity)))
        let link = CADisplayLink(target: self, selector: #selector(advanceToolbar(_:)))
        if let rate = view?.window?.windowScene?.screen.maximumFramesPerSecond, rate > 60 {
            link.preferredFrameRateRange = CAFrameRateRange(minimum: 60, maximum: Float(rate), preferred: Float(rate))
        }
        displayLink = link
        link.add(to: .main, forMode: .common)
    }

    // The field, tab strip and WebKit's fixed-position content share the same presentation value.
    @objc private func advanceToolbar(_ link: CADisplayLink) {
        guard let motion = settling else { return }
        let time = link.targetTimestamp - motion.start
        let value = Spring(response: 0.32, dampingRatio: 0.92).value(
            fromValue: motion.from, toValue: motion.to, initialVelocity: motion.velocity, time: time)
        let reachedTarget = motion.to == 0 ? value <= 0.001 : value >= 0.999
        if time >= 0.42 || reachedTarget {
            stopSettling()
            collapseProgress = motion.to
        } else {
            collapseProgress = max(0, min(1, value))
        }
    }

    private func stopSettling() {
        displayLink?.invalidate()
        displayLink = nil
        settling = nil
    }
}

struct WebContent: UIViewRepresentable {
    let web: WKWebView
    let duoGeometry: DuoCutoutGeometry
    let progress: CGFloat
    let tabCount: Int
    let onGeometryUpdate: () -> Void

    func makeUIView(context: Context) -> WKWebView { web }

    func updateUIView(_ uiView: WKWebView, context: Context) {
        onGeometryUpdate()
    }
}
