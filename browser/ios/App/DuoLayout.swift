import SwiftUI
import UIKit

/// Snapshot of the active display's iPhone Duo cutout and safe-area geometry in points.
struct DuoCutoutGeometry: Equatable, Sendable {
    let viewportSize: CGSize
    let safeAreaInsets: EdgeInsets
    /// Top-right camera + vertical status-bar exclusion rectangle in viewport points (top-left origin),
    /// or `.zero` when no asymmetric top-right exclusion is active.
    let topRightExclusionRect: CGRect
    let hasTopRightCutout: Bool
    let isWideDisplay: Bool
    let source: String
    var isDuo: Bool = false

    // The unfolded display can report a conventional top safe area. Its
    // hardware model stays the same when the status cluster disappears.
    var usesTopToolbar: Bool { isDuo || hasTopRightCutout }

    static let none = DuoCutoutGeometry(
        viewportSize: .zero,
        safeAreaInsets: EdgeInsets(),
        topRightExclusionRect: .zero,
        hasTopRightCutout: false,
        isWideDisplay: false,
        source: "none")

    /// Horizontal clearance from the right edge needed for top-right native chrome controls.
    var topRightClearance: CGFloat {
        guard hasTopRightCutout, viewportSize.width > 0 else { return 0 }
        return max(0, viewportSize.width - topRightExclusionRect.minX)
    }

    // DOM coordinates begin at the visible page, below the browser controls.
    func webExclusion(below toolbar: CGFloat) -> CGRect {
        guard hasTopRightCutout, topRightExclusionRect.maxY > toolbar else { return .zero }
        return CGRect(
            x: topRightExclusionRect.minX, y: 0, width: topRightExclusionRect.width,
            height: topRightExclusionRect.maxY - toolbar)
    }

    /// Top inset to apply to top-bar native chrome when horizontal safe areas are ignored on Duo.
    var topBarInset: CGFloat {
        if hasTopRightCutout {
            return max(safeAreaInsets.top, 14)
        }
        return safeAreaInsets.top
    }
}

/// Pure, testable geometry solver that determines whether the current display has an asymmetric
/// iPhone Duo top-right camera/status-bar cutout and computes the exact exclusion rectangle.
enum DuoLayout {
    static let duoModelIdentifier = "iPhone19,4"

    struct Input: Equatable, Sendable {
        let viewportSize: CGSize
        let safeAreaInsets: UIEdgeInsets
        let horizontalAdaptedSafeArea: UIEdgeInsets?
        let verticalAdaptedSafeArea: UIEdgeInsets?
        let occlusionRegions: [CGRect]
        let statusBarFrame: CGRect
        let modelIdentifier: String
    }

    static var currentModelIdentifier: String {
        #if targetEnvironment(simulator)
            if let sim = ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"], !sim.isEmpty {
                return sim
            }
        #endif
        var systemInfo = utsname()
        uname(&systemInfo)
        return withUnsafePointer(to: &systemInfo.machine) {
            $0.withMemoryRebound(to: CChar.self, capacity: 1) { String(cString: $0) }
        }
    }

    static func resolve(_ input: Input) -> DuoCutoutGeometry {
        let size = input.viewportSize
        let isDuoDevice = input.modelIdentifier == duoModelIdentifier
        let edgeInsets = EdgeInsets(
            top: input.safeAreaInsets.top,
            leading: input.safeAreaInsets.left,
            bottom: input.safeAreaInsets.bottom,
            trailing: input.safeAreaInsets.right)
        let isWide = size.width >= 600

        guard size.width > 0, size.height > 0 else {
            return DuoCutoutGeometry(
                viewportSize: size,
                safeAreaInsets: edgeInsets,
                topRightExclusionRect: .zero,
                hasTopRightCutout: false,
                isWideDisplay: isWide,
                source: "none", isDuo: isDuoDevice)
        }

        // 1. Official iOS 27.1+ UIView.reservedRegions(kind: .occlusion) rects in the top-right corner.
        let topRightOcclusions = input.occlusionRegions.filter { rect in
            rect.width > 12 && rect.height > 12
                && rect.maxX >= size.width - 36
                && rect.minY <= 80
                && rect.width < size.width * 0.45
                && rect.height < size.height * 0.50
        }
        if !topRightOcclusions.isEmpty {
            var union = topRightOcclusions.reduce(CGRect.null) { $0.union($1) }
            if isTopRightStatusBar(input.statusBarFrame, in: size) {
                union = union.union(input.statusBarFrame)
            }
            let exclusion = clampTopRightExclusion(union, in: size, breathing: 6)
            return DuoCutoutGeometry(
                viewportSize: size,
                safeAreaInsets: edgeInsets,
                topRightExclusionRect: exclusion,
                hasTopRightCutout: true,
                isWideDisplay: isWide,
                source: "reservedRegions", isDuo: isDuoDevice)
        }

        // 2. Asymmetric trailing safe area or vertical top-right status bar cluster (iPhone Duo outer/unfolded).
        let asymmetricRight = input.safeAreaInsets.right >= 44
            && (input.safeAreaInsets.right - input.safeAreaInsets.left) >= 36
            && input.safeAreaInsets.top <= 30
        let hasRightStatusBar = isTopRightStatusBar(input.statusBarFrame, in: size)

        if hasRightStatusBar || asymmetricRight {
            let rightWidth: CGFloat
            if let horizontal = input.horizontalAdaptedSafeArea, horizontal.right >= 44,
               horizontal.right - horizontal.left >= 36
            {
                rightWidth = max(horizontal.right, input.safeAreaInsets.right)
            } else {
                rightWidth = max(input.safeAreaInsets.right, hasRightStatusBar ? (size.width - input.statusBarFrame.minX) : 84)
            }

            let minX: CGFloat
            if hasRightStatusBar {
                minX = min(input.statusBarFrame.minX, size.width - rightWidth)
            } else {
                minX = size.width - rightWidth
            }

            let verticalClusterBottom: CGFloat
            if hasRightStatusBar {
                // On the open display the clock sits beside the camera, entirely in the first row.
                verticalClusterBottom = input.statusBarFrame.maxY
            } else if isWide && isDuoDevice {
                verticalClusterBottom = max(input.verticalAdaptedSafeArea?.top ?? 0, input.safeAreaInsets.top)
            } else if let vertical = input.verticalAdaptedSafeArea, vertical.top >= 44 {
                verticalClusterBottom = max(vertical.top, 152)
            } else {
                verticalClusterBottom = min(168, size.height * 0.28)
            }

            let raw = CGRect(
                x: minX,
                y: 0,
                width: size.width - minX,
                height: verticalClusterBottom)
            let exclusion = clampTopRightExclusion(raw, in: size, breathing: 6)
            return DuoCutoutGeometry(
                viewportSize: size,
                safeAreaInsets: edgeInsets,
                topRightExclusionRect: exclusion,
                hasTopRightCutout: true,
                isWideDisplay: isWide,
                source: hasRightStatusBar ? "statusBarCluster" : "asymmetricSafeArea", isDuo: isDuoDevice)
        }

        // 3. Explicit iPhone Duo hardware fallback if safe areas are stripped (e.g. embedded/headless window)
        // on the outer portrait display (466 x 678 pt) where the top-right punch-hole camera is always present.
        if isDuoDevice && input.safeAreaInsets.top <= 24 && size.width >= 420 && size.width <= 500 && size.height >= 620 {
            let raw = CGRect(x: size.width - 84, y: 0, width: 84, height: 164)
            let exclusion = clampTopRightExclusion(raw, in: size, breathing: 6)
            return DuoCutoutGeometry(
                viewportSize: size,
                safeAreaInsets: edgeInsets,
                topRightExclusionRect: exclusion,
                hasTopRightCutout: true,
                isWideDisplay: isWide,
                source: "duoHardwareFallback", isDuo: isDuoDevice)
        }

        return DuoCutoutGeometry(
            viewportSize: size,
            safeAreaInsets: edgeInsets,
            topRightExclusionRect: .zero,
            hasTopRightCutout: false,
            isWideDisplay: isWide,
            source: "none", isDuo: isDuoDevice)
    }

    private static func isTopRightStatusBar(_ rect: CGRect, in size: CGSize) -> Bool {
        guard rect.width > 12, rect.height > 12 else { return false }
        let nearRightEdge = rect.maxX >= size.width - 36
        let narrowColumn = rect.width < size.width * 0.40
        let nearTop = rect.minY <= 80
        let notFullWidthTopBar = rect.width < size.width * 0.5
        return nearRightEdge && narrowColumn && nearTop && notFullWidthTopBar
    }

    private static func clampTopRightExclusion(_ rect: CGRect, in size: CGSize, breathing: CGFloat) -> CGRect {
        let minX = max(size.width * 0.55, floor(rect.minX - breathing))
        let maxY = min(size.height * 0.42, ceil(rect.maxY + breathing))
        return CGRect(
            x: minX,
            y: 0,
            width: max(0, size.width - minX),
            height: max(0, maxY))
    }

    @MainActor
    static func measure(in view: UIView) -> DuoCutoutGeometry {
        let container = view.window ?? view
        let size = container.bounds.size
        let safe = container.safeAreaInsets

        var horizontalAdapted: UIEdgeInsets?
        var verticalAdapted: UIEdgeInsets?
        if #available(iOS 26.0, *) {
            horizontalAdapted = container.edgeInsets(for: .safeArea(cornerAdaptation: .horizontal))
            verticalAdapted = container.edgeInsets(for: .safeArea(cornerAdaptation: .vertical))
        }

        var occlusionRects = [CGRect]()
        #if compiler(>=6.4.1)
            if #available(iOS 27.1, *) {
                let regions = container.reservedRegions(kind: .occlusion)
                occlusionRects = regions.filter(\.isActive).map(\.frame)
            }
        #endif

        let statusBarFrame = view.window?.windowScene?.statusBarManager?.statusBarFrame ?? .zero
        return resolve(
            Input(
                viewportSize: size,
                safeAreaInsets: safe,
                horizontalAdaptedSafeArea: horizontalAdapted,
                verticalAdaptedSafeArea: verticalAdapted,
                occlusionRegions: occlusionRects,
                statusBarFrame: statusBarFrame,
                modelIdentifier: currentModelIdentifier))
    }
}

/// Invisible, non-interactive view attached behind the root scene that keeps `DuoCutoutGeometry`
/// synchronized with window bounds, safe area changes, orientation changes, and iOS 27.1+ reserved regions.
struct DuoMetricsReader: UIViewRepresentable {
    let onChange: (DuoCutoutGeometry) -> Void

    func makeUIView(context: Context) -> ProbeView {
        let view = ProbeView()
        view.onChange = onChange
        return view
    }

    func updateUIView(_ uiView: ProbeView, context: Context) {
        uiView.onChange = onChange
        uiView.reportIfNeeded()
    }

    final class ProbeView: UIView {
        var onChange: ((DuoCutoutGeometry) -> Void)?
        private var lastReported: DuoCutoutGeometry?

        override init(frame: CGRect) {
            super.init(frame: frame)
            isUserInteractionEnabled = false
            backgroundColor = .clear
        }

        required init?(coder: NSCoder) { nil }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            reportIfNeeded()
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            reportIfNeeded()
        }

        override func safeAreaInsetsDidChange() {
            super.safeAreaInsetsDidChange()
            reportIfNeeded()
        }

        override func traitCollectionDidChange(_ previousTraitCollection: UITraitCollection?) {
            super.traitCollectionDidChange(previousTraitCollection)
            reportIfNeeded()
        }

        func reportIfNeeded() {
            guard window != nil else { return }
            let next = DuoLayout.measure(in: self)
            guard next != lastReported else { return }
            lastReported = next
            let callback = onChange
            DispatchQueue.main.async {
                callback?(next)
            }
        }
    }
}
