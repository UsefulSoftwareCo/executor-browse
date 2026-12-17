import Foundation
import Observation
import WebKit

#if canImport(FoundationModels)
    import FoundationModels
#endif

/// Compact, privacy-preserving structural metadata for one top-right DOM candidate.
/// Contains only layout/tag geometry — never page text, URLs, form values, or secrets.
struct DuoLayoutCandidate: Codable, Equatable, Sendable {
    let candidateId: Int
    let tag: String
    let role: String
    let position: String
    let display: String
    let x: Int
    let y: Int
    let width: Int
    let height: Int
    let parentChain: String
    let isInteractive: Bool
    let interactiveChildCount: Int
    let tier1Strategy: String
    let tier1ShiftPx: Int
    let clearedAfterTier1: Bool
}

enum DuoAdjustmentStrategy: String, Codable, Equatable, Sendable {
    case paddingRight
    case marginRight
    case translateX
    case none
}

struct DuoElementAdjustment: Codable, Equatable, Sendable {
    let candidateId: Int
    let strategy: DuoAdjustmentStrategy
    let shiftPx: Int
}

struct DuoAvoidancePlan: Codable, Equatable, Sendable {
    let keepTier1: Bool
    let adjustments: [DuoElementAdjustment]

    /// Validates and clamps adjustments against the known candidate list and safe pixel limits.
    func validated(validCandidateIDs: Set<Int>, maxShiftPx: Int = 160) -> DuoAvoidancePlan {
        if keepTier1 {
            return DuoAvoidancePlan(keepTier1: true, adjustments: [])
        }
        var seen = Set<Int>()
        let filtered = adjustments.compactMap { adj -> DuoElementAdjustment? in
            guard validCandidateIDs.contains(adj.candidateId),
                !seen.contains(adj.candidateId),
                adj.strategy != .none
            else { return nil }
            let clamped = max(0, min(maxShiftPx, adj.shiftPx))
            guard clamped > 0 else { return nil }
            seen.insert(adj.candidateId)
            return DuoElementAdjustment(candidateId: adj.candidateId, strategy: adj.strategy, shiftPx: clamped)
        }
        return DuoAvoidancePlan(keepTier1: filtered.isEmpty, adjustments: Array(filtered.prefix(4)))
    }
}

protocol DuoLayoutAdvisor: Sendable {
    var isAvailable: Bool { get }
    var availabilityDescription: String { get }
    func advise(
        exclusion: CGRect, viewportWidth: CGFloat, candidates: [DuoLayoutCandidate]
    ) async -> DuoAvoidancePlan?
}

#if canImport(FoundationModels)
    @available(iOS 26.0, *)
    @Generable(description: "Minimal CSS adjustment plan to keep top-right web controls clear of the iPhone Duo camera cutout while keeping page and header backgrounds edge-to-edge.")
    struct GenerableDuoLayoutPlan: Sendable {
        @Guide(description: "Set true if Tier 1 already cleared all interactive top-right controls cleanly.")
        var keepTier1: Bool

        @Guide(description: "At most 4 specific candidate CSS shifts to clear the cutout; empty when keepTier1 is true.", .maximumCount(4))
        var adjustments: [GenerableDuoElementAdjustment]
    }

    @available(iOS 26.0, *)
    @Generable(description: "One horizontal CSS shift for a structural DOM candidate.")
    struct GenerableDuoElementAdjustment: Sendable {
        @Guide(description: "Exact candidateId integer from the provided candidate list.")
        var candidateId: Int

        @Guide(description: "One of: paddingRight, marginRight, translateX, none.")
        var strategy: String

        @Guide(description: "Horizontal shift left in CSS pixels, between 0 and 160.", .range(0...160))
        var shiftPx: Int
    }
#endif

/// Tier 2 on-device Apple Intelligence layout advisor backed by `FoundationModels.SystemLanguageModel`.
/// Gracefully reports unavailable and falls back to Tier 1 on unsupported hardware or Simulator.
struct FoundationModelsDuoAdvisor: DuoLayoutAdvisor {
    var isAvailable: Bool {
        #if canImport(FoundationModels)
            if #available(iOS 26.0, *) {
                return SystemLanguageModel.default.availability == .available
            }
        #endif
        return false
    }

    var availabilityDescription: String {
        #if canImport(FoundationModels)
            if #available(iOS 26.0, *) {
                switch SystemLanguageModel.default.availability {
                case .available:
                    return "Apple Intelligence ready"
                case .unavailable(.deviceNotEligible):
                    return "This device uses standard layout"
                case .unavailable(.appleIntelligenceNotEnabled):
                    return "Apple Intelligence is off"
                case .unavailable(.modelNotReady):
                    return "The on-device model isn’t ready"
                case .unavailable:
                    return "The on-device model is unavailable"
                @unknown default:
                    return "Standard layout is active"
                }
            }
        #endif
        return "Smart layout requires iOS 26 or later"
    }

    func advise(
        exclusion: CGRect, viewportWidth: CGFloat, candidates: [DuoLayoutCandidate]
    ) async -> DuoAvoidancePlan? {
        #if canImport(FoundationModels)
            if #available(iOS 26.0, *) {
                guard SystemLanguageModel.default.availability == .available, !candidates.isEmpty else {
                    return nil
                }
                let instructions = """
                    You optimize web page top-right header layout for iPhone Duo's top-right camera cutout.
                    Rules:
                    - Keep full-width header and page backgrounds 100% edge-to-edge.
                    - Prefer paddingRight on a full-width header/nav flex/grid container over shifting individual buttons.
                    - Use translateX or marginRight only for fixed/sticky/absolute right-aligned buttons or button groups.
                    - Never shift elements that do not overlap the exclusion rect.
                    - If Tier 1 already cleared all overlapping interactive controls cleanly, return keepTier1 = true and empty adjustments.
                    """

                let summaryLines = candidates.prefix(12).map { c in
                    "id=\(c.candidateId) <\(c.tag)> role=\(c.role) pos=\(c.position) disp=\(c.display) rect=(\(c.x),\(c.y),\(c.width)x\(c.height)) chain=\(c.parentChain) interactive=\(c.isInteractive) children=\(c.interactiveChildCount) tier1=\(c.tier1Strategy):\(c.tier1ShiftPx)px cleared=\(c.clearedAfterTier1)"
                }.joined(separator: "\n")

                let prompt = """
                    Viewport width: \(Int(viewportWidth.rounded()))px
                    Top-right camera/status exclusion rect: x=\(Int(exclusion.minX.rounded()))..\(Int(exclusion.maxX.rounded())), y=\(Int(exclusion.minY.rounded()))..\(Int(exclusion.maxY.rounded())) (width \(Int(exclusion.width.rounded()))px, height \(Int(exclusion.height.rounded()))px)
                    Candidates:
                    \(summaryLines)
                    """

                do {
                    let session = LanguageModelSession(model: .default, instructions: instructions)
                    let response = try await session.respond(to: prompt, generating: GenerableDuoLayoutPlan.self)
                    let generated = response.content
                    let mapped = generated.adjustments.compactMap { item -> DuoElementAdjustment? in
                        guard let strategy = DuoAdjustmentStrategy(rawValue: item.strategy) else { return nil }
                        return DuoElementAdjustment(
                            candidateId: item.candidateId,
                            strategy: strategy,
                            shiftPx: item.shiftPx)
                    }
                    let validIDs = Set(candidates.map(\.candidateId))
                    return DuoAvoidancePlan(keepTier1: generated.keepTier1, adjustments: mapped)
                        .validated(validCandidateIDs: validIDs)
                } catch {
                    return nil
                }
            }
        #endif
        return nil
    }
}

/// Manages camera-avoidance settings, per-origin exclusions, and cached Tier 2 plans.
@MainActor @Observable
final class DuoAvoidanceCoordinator {
    static let messageHandlerName = "sqDuoAvoidance"

    private static let enabledKey = "duo.cameraAvoidance.enabled"
    private static let aiAssistKey = "duo.cameraAvoidance.aiAssist"
    private static let excludedOriginsKey = "duo.cameraAvoidance.excludedOrigins"
    private static let planCacheKey = "duo.cameraAvoidance.planCache.v1"
    private static let maxCachedPlans = 128

    private let defaults: UserDefaults
    private let advisor: any DuoLayoutAdvisor
    private var inFlightKeys = Set<String>()

    var enabled: Bool {
        didSet { defaults.set(enabled, forKey: Self.enabledKey) }
    }

    var aiAssistEnabled: Bool {
        didSet { defaults.set(aiAssistEnabled, forKey: Self.aiAssistKey) }
    }

    private(set) var excludedOrigins: Set<String>
    private(set) var cachedPlans: [String: DuoAvoidancePlan]

    var isAIAvailable: Bool { advisor.isAvailable }
    var aiStatusDescription: String { advisor.availabilityDescription }
    var cachedOriginCount: Int { cachedPlans.count }

    init(defaults: UserDefaults = .standard, advisor: any DuoLayoutAdvisor = FoundationModelsDuoAdvisor()) {
        self.defaults = defaults
        self.advisor = advisor
        if defaults.object(forKey: Self.enabledKey) == nil {
            self.enabled = true
        } else {
            self.enabled = defaults.bool(forKey: Self.enabledKey)
        }
        if defaults.object(forKey: Self.aiAssistKey) == nil {
            self.aiAssistEnabled = true
        } else {
            self.aiAssistEnabled = defaults.bool(forKey: Self.aiAssistKey)
        }
        self.excludedOrigins = Set(defaults.stringArray(forKey: Self.excludedOriginsKey) ?? [])
        if let data = defaults.data(forKey: Self.planCacheKey),
            let decoded = try? JSONDecoder().decode([String: DuoAvoidancePlan].self, from: data)
        {
            self.cachedPlans = decoded
        } else {
            self.cachedPlans = [:]
        }
    }

    func isActive(for url: URL?, geometry: DuoCutoutGeometry) -> Bool {
        guard enabled, geometry.hasTopRightCutout else { return false }
        if let url, let origin = SiteKey.origin(of: url), excludedOrigins.contains(origin) {
            return false
        }
        return true
    }

    func isOriginExcluded(_ url: URL?) -> Bool {
        guard let url, let origin = SiteKey.origin(of: url) else { return false }
        return excludedOrigins.contains(origin)
    }

    func setOriginExcluded(_ excluded: Bool, for url: URL) {
        guard let origin = SiteKey.origin(of: url) else { return }
        if excluded {
            excludedOrigins.insert(origin)
        } else {
            excludedOrigins.remove(origin)
        }
        defaults.set(Array(excludedOrigins).sorted(), forKey: Self.excludedOriginsKey)
    }

    func cacheKey(origin: String, viewportWidth: CGFloat) -> String {
        let bucket = Int((viewportWidth / 20).rounded()) * 20
        return "\(origin)|\(bucket)"
    }

    func cachedPlan(for url: URL?, viewportWidth: CGFloat) -> DuoAvoidancePlan? {
        guard let url, let origin = SiteKey.origin(of: url) else { return nil }
        return cachedPlans[cacheKey(origin: origin, viewportWidth: viewportWidth)]
    }

    func clearCache() {
        cachedPlans.removeAll()
        inFlightKeys.removeAll()
        defaults.removeObject(forKey: Self.planCacheKey)
    }

    private func storePlan(_ plan: DuoAvoidancePlan, for key: String) {
        if cachedPlans.count >= Self.maxCachedPlans {
            cachedPlans.removeAll(keepingCapacity: true)
        }
        cachedPlans[key] = plan
        if let data = try? JSONEncoder().encode(cachedPlans) {
            defaults.set(data, forKey: Self.planCacheKey)
        }
    }

    /// Evaluates structural candidates from Tier 1 using Tier 2 (if enabled and available) and caches the result per origin.
    func evaluateCandidates(
        origin: String,
        viewportWidth: CGFloat,
        exclusion: CGRect,
        candidates: [DuoLayoutCandidate]
    ) async -> DuoAvoidancePlan? {
        guard enabled, aiAssistEnabled, !excludedOrigins.contains(origin),
            candidates.contains(where: { !$0.clearedAfterTier1 }) else { return nil }
        let key = cacheKey(origin: origin, viewportWidth: viewportWidth)
        if let cached = cachedPlans[key] {
            return cached
        }
        guard advisor.isAvailable else {
            return nil
        }
        guard !inFlightKeys.contains(key) else { return nil }
        inFlightKeys.insert(key)
        defer { inFlightKeys.remove(key) }

        guard let plan = await advisor.advise(exclusion: exclusion, viewportWidth: viewportWidth, candidates: candidates),
            enabled, aiAssistEnabled, !excludedOrigins.contains(origin)
        else {
            return nil
        }
        let validated = plan.validated(validCandidateIDs: Set(candidates.map(\.candidateId)))
        storePlan(validated, for: key)
        return validated
    }

    /// Builds the serialized JSON configuration payload for the Tier 1 script.
    func configJSON(for url: URL?, geometry: DuoCutoutGeometry, obscuredTop: CGFloat = 0) -> String {
        let rect = geometry.webExclusion(below: obscuredTop)
        let active = !rect.isEmpty && isActive(for: url, geometry: geometry)
        let plan = active && aiAssistEnabled ? cachedPlan(for: url, viewportWidth: geometry.viewportSize.width) : nil
        let shouldRequestCandidates = active && aiAssistEnabled && advisor.isAvailable && plan == nil

        var payload: [String: Any] = [
            "enabled": active,
            "exclusion": [
                "x": Int(rect.minX.rounded(.down)),
                "y": Int(rect.minY.rounded(.down)),
                "width": Int(rect.width.rounded(.up)),
                "height": Int(rect.height.rounded(.up)),
            ],
            "requestCandidates": shouldRequestCandidates,
        ]

        if let plan {
            payload["aiPlan"] = [
                "keepTier1": plan.keepTier1,
                "adjustments": plan.adjustments.map {
                    [
                        "candidateId": $0.candidateId,
                        "strategy": $0.strategy.rawValue,
                        "shiftPx": $0.shiftPx,
                    ]
                },
            ]
        }

        return (try? JSONSerialization.data(withJSONObject: payload, options: .sortedKeys))
            .flatMap { String(data: $0, encoding: .utf8) } ?? "{\"enabled\":false}"
    }

    /// Builds the JS invocation string to push the latest exclusion rect & cached Tier 2 plan into a live WKWebView.
    func updateInvocationJS(for url: URL?, geometry: DuoCutoutGeometry, obscuredTop: CGFloat = 0) -> String {
        let json = configJSON(for: url, geometry: geometry, obscuredTop: obscuredTop)
        return "window.__sqDuoAvoidance && window.__sqDuoAvoidance.update(\(json));"
    }

    /// Builds a `WKUserScript` injected into `.defaultClient` (isolated from page JS) at `.atDocumentEnd`.
    static func makeUserScript(initialConfigJSON: String? = nil) -> WKUserScript {
        var source = tier1AvoidanceScript
        if let initialConfigJSON, !initialConfigJSON.isEmpty {
            source += "\nwindow.__sqDuoAvoidance && window.__sqDuoAvoidance.update(\(initialConfigJSON));\n"
        }
        return WKUserScript(
            source: source,
            injectionTime: .atDocumentEnd,
            forMainFrameOnly: true,
            in: .defaultClient)
    }

    /// Tier 1 deterministic DOM geometry engine injected into `.defaultClient`.
    /// Detects top-right interactive controls & header action groups colliding with the Duo camera/status cutout
    /// and shifts them cleanly left while keeping full-width page & header backgrounds 100% edge-to-edge.
    static let tier1AvoidanceScript: String = #"""
    (() => {
      if (window.__sqDuoAvoidance) return;

      const STYLE_ID = "__sq_duo_avoidance_style";
      const INTERACTIVE_SELECTOR = [
        "a[href]",
        "button",
        "input:not([type='hidden'])",
        "select",
        "textarea",
        "summary",
        "[role='button']",
        "[role='link']",
        "[role='menuitem']",
        "[role='tab']",
        "[role='switch']",
        "[role='combobox']",
        "[tabindex]:not([tabindex='-1'])",
        "label[for]"
      ].join(",");

      const HEADER_TAGS = new Set(["HEADER", "NAV"]);
      const HEADER_ROLES = new Set(["banner", "navigation"]);
      const SKIP_TAGS = new Set(["HTML", "BODY", "HEAD", "SCRIPT", "STYLE", "LINK", "META", "NOSCRIPT"]);

      const originals = new Map();
      const candidateElements = new Map();

      let state = {
        enabled: false,
        exclusion: { x: 0, y: 0, width: 0, height: 0 },
        aiPlan: null,
        requestCandidates: false
      };

      let observer = null;
      let scheduledTimer = null;
      let postedSignature = null;
      let isApplying = false;

      function ensureStyleSheet() {
        let el = document.getElementById(STYLE_ID);
        if (!el && document.head) {
          el = document.createElement("style");
          el.id = STYLE_ID;
          el.textContent = `[data-sq-duo-shifted="1"] { scroll-margin-right: var(--sq-duo-cutout-width, 0px); }`;
          document.head.appendChild(el);
        }
      }

      function removeStyleSheet() {
        const el = document.getElementById(STYLE_ID);
        if (el && el.parentNode) el.parentNode.removeChild(el);
      }

      function setRootVars(excl, enabled) {
        const root = document.documentElement;
        if (!root) return;
        if (!enabled || excl.width <= 0 || excl.height <= 0) {
          root.style.removeProperty("--sq-duo-cutout-width");
          root.style.removeProperty("--sq-duo-cutout-height");
          root.style.removeProperty("--sq-duo-cutout-left");
          root.style.removeProperty("--sq-duo-cutout-bottom");
          return;
        }
        root.style.setProperty("--sq-duo-cutout-width", excl.width + "px");
        root.style.setProperty("--sq-duo-cutout-height", excl.height + "px");
        root.style.setProperty("--sq-duo-cutout-left", excl.x + "px");
        root.style.setProperty("--sq-duo-cutout-bottom", (excl.y + excl.height) + "px");
      }

      function rememberOriginal(el) {
        if (originals.has(el)) return originals.get(el);
        const snap = {
          paddingRight: el.style.getPropertyValue("padding-right"),
          paddingRightPriority: el.style.getPropertyPriority("padding-right"),
          marginRight: el.style.getPropertyValue("margin-right"),
          marginRightPriority: el.style.getPropertyPriority("margin-right"),
          transform: el.style.getPropertyValue("transform"),
          transformPriority: el.style.getPropertyPriority("transform"),
          boxSizing: el.style.getPropertyValue("box-sizing"),
          boxSizingPriority: el.style.getPropertyPriority("box-sizing")
        };
        originals.set(el, snap);
        return snap;
      }

      function restoreProp(el, prop, value, priority) {
        if (value) {
          el.style.setProperty(prop, value, priority || "");
        } else {
          el.style.removeProperty(prop);
        }
      }

      function restoreAll() {
        for (const [el, snap] of originals.entries()) {
          if (!el || !el.style) continue;
          restoreProp(el, "padding-right", snap.paddingRight, snap.paddingRightPriority);
          restoreProp(el, "margin-right", snap.marginRight, snap.marginRightPriority);
          restoreProp(el, "transform", snap.transform, snap.transformPriority);
          restoreProp(el, "box-sizing", snap.boxSizing, snap.boxSizingPriority);
          el.removeAttribute("data-sq-duo-shifted");
          el.removeAttribute("data-sq-duo-strategy");
        }
        originals.clear();
      }

      function isVisible(el, cs) {
        if (!cs) cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse") return false;
        const opacity = parseFloat(cs.opacity);
        if (!Number.isNaN(opacity) && opacity <= 0.05) return false;
        return true;
      }

      function intersects(rect, excl) {
        return (
          rect.width >= 6 &&
          rect.height >= 6 &&
          rect.right > excl.x &&
          rect.left < excl.x + excl.width &&
          rect.bottom > excl.y &&
          rect.top < excl.y + excl.height
        );
      }

      function applyPaddingRight(el, deltaPx) {
        if (deltaPx <= 0) return;
        const cs = getComputedStyle(el);
        const basePR = parseFloat(cs.paddingRight) || 0;
        rememberOriginal(el);
        el.style.setProperty("box-sizing", "border-box", "important");
        el.style.setProperty("padding-right", Math.round(basePR + deltaPx) + "px", "important");
        el.setAttribute("data-sq-duo-shifted", "1");
        el.setAttribute("data-sq-duo-strategy", "paddingRight");
      }

      function applyMarginRight(el, deltaPx) {
        if (deltaPx <= 0) return;
        const cs = getComputedStyle(el);
        const baseMR = parseFloat(cs.marginRight) || 0;
        rememberOriginal(el);
        el.style.setProperty("margin-right", Math.round(baseMR + deltaPx) + "px", "important");
        el.setAttribute("data-sq-duo-shifted", "1");
        el.setAttribute("data-sq-duo-strategy", "marginRight");
      }

      function applyTranslateX(el, deltaPx) {
        if (deltaPx <= 0) return;
        const cs = getComputedStyle(el);
        const existingInline = el.style.getPropertyValue("transform");
        const existingComputed = cs.transform;
        rememberOriginal(el);
        const shift = `translateX(${-Math.round(deltaPx)}px)`;
        if (existingInline && existingInline !== "none") {
          el.style.setProperty("transform", `${existingInline} ${shift}`, "important");
        } else if (existingComputed && existingComputed !== "none") {
          el.style.setProperty("transform", `${existingComputed} ${shift}`, "important");
        } else {
          el.style.setProperty("transform", shift, "important");
        }
        el.setAttribute("data-sq-duo-shifted", "1");
        el.setAttribute("data-sq-duo-strategy", "translateX");
      }

      function findHeaderContainer(el, excl, vw) {
        let cur = el;
        let flowBrokenByPosition = false;
        let depth = 0;
        let best = null;

        while (cur && depth < 9) {
          if (SKIP_TAGS.has(cur.tagName)) break;
          const cs = getComputedStyle(cur);
          if (cur !== el && (cs.position === "absolute" || cs.position === "fixed")) {
            flowBrokenByPosition = true;
          }
          if (cur === el && (cs.position === "absolute" || cs.position === "fixed")) {
            flowBrokenByPosition = true;
          }

          const rect = cur.getBoundingClientRect();
          const role = (cur.getAttribute("role") || "").toLowerCase();
          const isWideTopBar =
            rect.width >= vw * 0.65 &&
            rect.height >= 24 &&
            rect.height <= 148 &&
            rect.top <= excl.y + excl.height &&
            rect.bottom > excl.y;

          const isHeaderSemantic =
            HEADER_TAGS.has(cur.tagName) ||
            HEADER_ROLES.has(role) ||
            cs.position === "fixed" ||
            cs.position === "sticky";

          if (isWideTopBar && isHeaderSemantic && !flowBrokenByPosition) {
            best = cur;
            // Prefer the inner flex/grid bar if an outer header wraps it, otherwise keep this header.
            if (cs.display.includes("flex") || cs.display.includes("grid")) {
              return cur;
            }
          }

          // If this is a wide flex/grid row directly inside a header/nav, prefer padding it so header bg stays full-bleed.
          if (
            isWideTopBar &&
            !flowBrokenByPosition &&
            (cs.display.includes("flex") || cs.display.includes("grid")) &&
            cur.parentElement &&
            (HEADER_TAGS.has(cur.parentElement.tagName) ||
              HEADER_ROLES.has((cur.parentElement.getAttribute("role") || "").toLowerCase()) ||
              ["fixed", "sticky"].includes(getComputedStyle(cur.parentElement).position))
          ) {
            return cur;
          }

          cur = cur.parentElement;
          depth++;
        }
        return best;
      }

      function findRightCluster(el, excl, vw) {
        let target = el;
        let cur = el.parentElement;
        let depth = 0;

        while (cur && depth < 6) {
          if (SKIP_TAGS.has(cur.tagName)) break;
          const rect = cur.getBoundingClientRect();
          const cs = getComputedStyle(cur);
          if (
            rect.width <= vw * 0.56 &&
            rect.height <= 136 &&
            rect.left >= vw * 0.28 &&
            rect.right > excl.x &&
            rect.top <= excl.y + excl.height &&
            !HEADER_TAGS.has(cur.tagName)
          ) {
            target = cur;
            if (cs.position === "fixed" || cs.position === "absolute" || cs.position === "sticky") {
              break;
            }
            cur = cur.parentElement;
            depth++;
          } else {
            break;
          }
        }
        return target;
      }

      function parentChainOf(el) {
        const parts = [];
        let cur = el;
        let depth = 0;
        while (cur && depth < 4 && !SKIP_TAGS.has(cur.tagName)) {
          parts.unshift(cur.tagName.toLowerCase());
          cur = cur.parentElement;
          depth++;
        }
        return parts.join(">");
      }

      function collectCollidingControls(excl, vw) {
        if (!document.body) return [];
        const nodes = document.querySelectorAll(INTERACTIVE_SELECTOR);
        const hits = [];

        for (let i = 0; i < nodes.length; i++) {
          const el = nodes[i];
          if (SKIP_TAGS.has(el.tagName)) continue;
          const rect = el.getBoundingClientRect();
          if (!intersects(rect, excl)) continue;
          if (rect.width > vw * 0.62 || rect.height > 140) continue;
          const cs = getComputedStyle(el);
          if (!isVisible(el, cs)) continue;
          hits.push({ el, rect, cs });
        }

        // Prune descendants whose interactive ancestor is already in hits (avoid double-counting icon inside button/link).
        const hitSet = new Set(hits.map((h) => h.el));
        return hits.filter((h) => {
          let p = h.el.parentElement;
          while (p) {
            if (hitSet.has(p)) return false;
            p = p.parentElement;
          }
          return true;
        });
      }

      function buildCandidates(entries, excl) {
        candidateElements.clear();
        const out = [];
        let id = 0;
        for (const entry of entries) {
          if (id >= 12) break;
          const el = entry.el;
          const cs = getComputedStyle(el);
          const rect = entry.initialRect;
          const interactiveChildCount = el.querySelectorAll(INTERACTIVE_SELECTOR).length;
          candidateElements.set(id, el);
          out.push({
            candidateId: id,
            tag: el.tagName.toLowerCase(),
            role: (el.getAttribute("role") || "none").toLowerCase().slice(0, 24),
            position: cs.position,
            display: cs.display,
            x: Math.round(rect.left),
            y: Math.round(rect.top),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            parentChain: parentChainOf(el),
            isInteractive: el.matches(INTERACTIVE_SELECTOR),
            interactiveChildCount: Math.min(interactiveChildCount, 20),
            tier1Strategy: entry.strategy,
            tier1ShiftPx: Math.round(entry.shiftPx),
            clearedAfterTier1: !entry.controls.some(control => intersects(control.getBoundingClientRect(), excl))
          });
          id++;
        }
        return out;
      }

      function recompute() {
        if (isApplying) return;
        isApplying = true;
        if (observer) observer.disconnect();

        try {
          restoreAll();

          const vw =
            window.innerWidth ||
            document.documentElement.clientWidth ||
            Math.round(document.documentElement.getBoundingClientRect().width) ||
            0;
          const excl = state.exclusion;
          const active =
            Boolean(state.enabled) &&
            vw > 0 &&
            excl &&
            excl.width >= 16 &&
            excl.height >= 16 &&
            excl.x < vw;

          setRootVars(excl, active);

          if (!active) {
            removeStyleSheet();
            candidateElements.clear();
            return;
          }

          ensureStyleSheet();

          const safeRightEdge = Math.max(48, excl.x - 8);
          const maxShift = Math.min(excl.width + 28, Math.floor(vw * 0.40));
          const hits = collectCollidingControls(excl, vw);

          if (hits.length === 0) {
            return;
          }

          // Track structural entries for optional Tier 2 refinement.
          const candidateMap = new Map();
          const recordEntry = (el, initialRect, strategy, shiftPx) => {
            if (!candidateMap.has(el)) {
              candidateMap.set(el, { el, initialRect, strategy, shiftPx, controls: hits.filter(h => el.contains(h.el)).map(h => h.el) });
            } else {
              const prev = candidateMap.get(el);
              prev.strategy = strategy;
              prev.shiftPx = Math.max(prev.shiftPx, shiftPx);
            }
          };

          // Pass 1: Shift wide header/nav containers via padding-right so backgrounds stay 100% edge-to-edge.
          const headerTargets = new Map();
          for (const hit of hits) {
            const container = findHeaderContainer(hit.el, excl, vw);
            if (container) {
              const prevRight = headerTargets.get(container) || 0;
              if (hit.rect.right > prevRight) {
                headerTargets.set(container, hit.rect.right);
              }
            }
          }

          // Avoid padding both an outer header and its inner bar.
          const headerList = Array.from(headerTargets.keys()).filter((el) => {
            for (const other of headerTargets.keys()) {
              if (other !== el && el.contains(other)) return false;
            }
            return true;
          });

          for (const header of headerList) {
            const initialRect = header.getBoundingClientRect();
            const maxChildRight = headerTargets.get(header) || initialRect.right;
            const delta = Math.max(0, Math.min(maxShift, Math.ceil(maxChildRight - safeRightEdge)));
            if (delta > 0) {
              applyPaddingRight(header, delta);
              recordEntry(header, initialRect, "paddingRight", delta);
            }
          }

          // Pass 2: Re-measure controls; shift any still overlapping via cohesive right cluster translateX / marginRight.
          const clusterTargets = new Map();
          for (const hit of hits) {
            const postRect = hit.el.getBoundingClientRect();
            if (postRect.right <= safeRightEdge + 4) continue;
            const cluster = findRightCluster(hit.el, excl, vw);
            const clusterRect = cluster.getBoundingClientRect();
            const prev = clusterTargets.get(cluster);
            const neededRight = Math.max(postRect.right, clusterRect.right);
            if (!prev || neededRight > prev.right) {
              clusterTargets.set(cluster, { rect: clusterRect, right: neededRight });
            }
          }

          const clusterList = Array.from(clusterTargets.keys()).filter((el) => {
            for (const other of clusterTargets.keys()) {
              if (other !== el && other.contains(el)) return false;
            }
            return true;
          });

          for (const cluster of clusterList) {
            const info = clusterTargets.get(cluster);
            const rawDelta = Math.ceil(info.right - safeRightEdge);
            const maxLeftRoom = Math.max(0, Math.floor(info.rect.left - 8));
            const delta = Math.max(0, Math.min(maxShift, rawDelta, maxLeftRoom));
            if (delta <= 0) continue;

            const cs = getComputedStyle(cluster);
            const parentCS = cluster.parentElement ? getComputedStyle(cluster.parentElement) : null;
            const isFlowFlexChild =
              cs.position !== "fixed" &&
              cs.position !== "absolute" &&
              parentCS &&
              parentCS.display.includes("flex");

            if (isFlowFlexChild) {
              applyMarginRight(cluster, delta);
              recordEntry(cluster, info.rect, "marginRight", delta);
            } else {
              applyTranslateX(cluster, delta);
              recordEntry(cluster, info.rect, "translateX", delta);
            }
          }

          const candidates = buildCandidates(Array.from(candidateMap.values()), excl);
          if (candidates.every(candidate => candidate.clearedAfterTier1)) return;

          // If a cached/validated Tier 2 AI plan exists and overrides Tier 1, apply it cleanly.
          if (state.aiPlan && state.aiPlan.keepTier1 === false && Array.isArray(state.aiPlan.adjustments) && state.aiPlan.adjustments.length > 0) {
            restoreAll();
            for (const adj of state.aiPlan.adjustments) {
              const target = candidateElements.get(adj.candidateId);
              if (!target) continue;
              const shift = Math.max(0, Math.min(160, Number(adj.shiftPx) || 0));
              if (shift <= 0) continue;
              if (adj.strategy === "paddingRight") applyPaddingRight(target, shift);
              else if (adj.strategy === "marginRight") applyMarginRight(target, shift);
              else if (adj.strategy === "translateX") applyTranslateX(target, shift);
            }
            return;
          }

          // Post compact structural snapshot to Swift for optional Tier 2 Apple Intelligence refinement.
          if (
            state.requestCandidates &&
            candidates.length > 0 &&
            window.webkit &&
            window.webkit.messageHandlers &&
            window.webkit.messageHandlers.sqDuoAvoidance
          ) {
            const sig = `${location.origin}|${Math.round(vw / 20)}|${candidates.length}|${candidates.map((c) => `${c.tag}:${c.x}:${c.width}:${c.clearedAfterTier1 ? 1 : 0}`).join(",")}`;
            if (sig !== postedSignature) {
              postedSignature = sig;
              window.webkit.messageHandlers.sqDuoAvoidance.postMessage({
                origin: location.origin,
                viewportWidth: vw,
                exclusion: excl,
                candidates
              });
            }
          }
        } finally {
          isApplying = false;
          if (state.enabled) startObserver();
        }
      }

      function scheduleRecompute(delayMs) {
        if (!state.enabled) return;
        if (scheduledTimer) clearTimeout(scheduledTimer);
        scheduledTimer = setTimeout(() => {
          scheduledTimer = null;
          recompute();
        }, delayMs);
      }

      function startObserver() {
        if (!document.documentElement) return;
        if (!observer) {
          observer = new MutationObserver((mutations) => {
            if (isApplying) return;
            for (let i = 0; i < mutations.length; i++) {
              const m = mutations[i];
              if (m.target && m.target.id === STYLE_ID) continue;
              if (m.type === "attributes" && m.attributeName && m.attributeName.startsWith("data-sq-duo-")) continue;
              scheduleRecompute(80);
              return;
            }
          });
        }
        observer.observe(document.documentElement, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["class", "style", "hidden"]
        });
      }

      window.addEventListener("resize", () => scheduleRecompute(40), { passive: true });
      window.addEventListener("load", () => scheduleRecompute(40), { passive: true });
      if (window.visualViewport) {
        window.visualViewport.addEventListener("resize", () => scheduleRecompute(40), { passive: true });
      }
      window.addEventListener("scroll", () => {
        if (state.enabled && state.exclusion.width > 0) {
          scheduleRecompute(120);
        }
      }, { passive: true });

      window.__sqDuoAvoidance = {
        update(nextConfig) {
          if (!nextConfig || typeof nextConfig !== "object") return;
          const prevOriginSig = postedSignature;
          state = {
            enabled: Boolean(nextConfig.enabled),
            exclusion: nextConfig.exclusion || { x: 0, y: 0, width: 0, height: 0 },
            aiPlan: nextConfig.aiPlan || null,
            requestCandidates: Boolean(nextConfig.requestCandidates)
          };
          if (!state.enabled) {
            postedSignature = null;
          } else if (state.aiPlan) {
            postedSignature = prevOriginSig;
          }
          recompute();
        },
        recomputeNow() {
          recompute();
          return {
            shiftedCount: originals.size,
            candidateCount: candidateElements.size
          };
        }
      };
    })();
    """#
}

/// Weak script message handler proxy so `WKUserContentController` never retains `Tab`.
final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    private weak var delegate: (any WKScriptMessageHandler)?

    init(_ delegate: any WKScriptMessageHandler) {
        self.delegate = delegate
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        delegate?.userContentController(userContentController, didReceive: message)
    }
}
