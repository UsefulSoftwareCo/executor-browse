import SwiftUI

let palette = ["#8b6cf6", "#3b82f6", "#22b07d", "#e29234", "#da5570", "#748091"]
let symbols = [
    ("icon:home", "house.fill"), ("icon:briefcase", "briefcase.fill"),
    ("icon:person", "person.fill"), ("icon:star", "star.fill"),
    ("icon:heart", "heart.fill"), ("icon:globe", "globe.americas.fill"),
    ("icon:book-open", "book.fill"), ("icon:code", "chevron.left.forwardslash.chevron.right"),
    ("icon:leaf", "leaf.fill"), ("icon:camera", "camera.fill"),
    ("icon:coffee", "cup.and.saucer.fill"), ("icon:plane", "airplane"),
    ("icon:moon", "moon.fill"), ("icon:gamepad-2", "gamecontroller.fill"),
    ("icon:music", "music.note"), ("icon:palette", "paintpalette.fill"),
]

struct SpaceGlyph: View {
    let icon: String
    var body: some View {
        if let symbol = symbols.first(where: { $0.0 == icon })?.1 {
            Image(systemName: symbol)
        } else if icon.hasPrefix("emoji:") {
            Text(String(icon.dropFirst(6).prefix(1)))
        } else {
            Image(systemName: "square.stack.3d.up.fill")
        }
    }
}

struct Notice: ViewModifier {
    @Bindable var engine: SyncEngine
    func body(content: Content) -> some View {
        content.alert(
            "Executor Browse",
            isPresented: Binding(get: { engine.failure != nil }, set: { if !$0 { engine.failure = nil } })
        ) {
            Button("OK") { engine.failure = nil }
        } message: {
            Text(engine.failure ?? "")
        }
    }
}

/// Derive legible controls from any Space swatch without changing its saved color.
struct SpaceAccent {
    let red: Double
    let green: Double
    let blue: Double

    init(hex: String) {
        let value = UInt64(hex.dropFirst(), radix: 16) ?? 0x4f46e5
        red = Double(value >> 16 & 255) / 255
        green = Double(value >> 8 & 255) / 255
        blue = Double(value & 255) / 255
    }

    var swatch: Color { Color(.sRGB, red: red, green: green, blue: blue) }

    var tint: Color {
        Color(
            uiColor: UIColor { traits in
                resolved(dark: traits.userInterfaceStyle == .dark)
            })
    }

    private func linear(_ channel: Double) -> Double {
        channel <= 0.04045 ? channel / 12.92 : pow((channel + 0.055) / 1.055, 2.4)
    }

    private var luminance: Double {
        0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue)
    }

    var foreground: Color { luminance > 0.179 ? .black : .white }

    func resolved(dark: Bool) -> UIColor {
        // Keep text at 4.5:1 or better on grouped backgrounds while preserving hue.
        let luminance = self.luminance
        let lift = dark && luminance < 0.335 ? (0.335 - luminance) / (1 - luminance) : 0
        let scale = !dark && luminance > 0.155 ? 0.155 / luminance : 1
        func channel(_ value: Double) -> CGFloat {
            let c = linear(value)
            let corrected = c * scale + (1 - c) * lift
            return corrected <= 0.0031308 ? corrected * 12.92 : 1.055 * pow(corrected, 1 / 2.4) - 0.055
        }
        return UIColor(red: channel(red), green: channel(green), blue: channel(blue), alpha: 1)
    }
}

extension Color {
    init(hex: String) {
        self = SpaceAccent(hex: hex).swatch
    }

    var hexRGB: String {
        let rgb = resolve(in: EnvironmentValues())
        let bytes = [rgb.red, rgb.green, rgb.blue].map { Int((min(1, max(0, $0)) * 255).rounded()) }
        return String(format: "#%02x%02x%02x", bytes[0], bytes[1], bytes[2])
    }
}

extension URL {
    var displayHost: String {
        guard let host else { return absoluteString }
        return host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
    }
}

struct SiteIcon: View {
    let url: URL?
    var image: UIImage?
    var size: CGFloat = 36

    private var monogramColor: Color {
        let colors = ["#6354de", "#147969", "#ac4a29", "#4078cc", "#b63360", "#8768b8"]
        let seed = (url?.displayHost ?? "").utf8.reduce(0) { ($0 * 31 + Int($1)) % colors.count }
        return SpaceAccent(hex: colors[seed]).tint
    }

    var body: some View {
        ZStack {
            if let image {
                Color.white
                Image(uiImage: image).resizable().scaledToFit().padding(size * 0.16)
            } else {
                monogramColor.opacity(0.11)
                Text(String((url?.displayHost ?? "?").prefix(1)).uppercased())
                    .font(.system(size: size * 0.46, weight: .semibold, design: .rounded))
                    .foregroundStyle(monogramColor)
            }
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: size * 0.29, style: .continuous))
        .accessibilityHidden(true)
    }
}

struct SpaceBadge: View {
    let space: Space
    var size: CGFloat = 34

    var body: some View {
        SpaceGlyph(icon: space.icon)
            .font(.system(size: size * 0.45, weight: .medium))
            .foregroundStyle(space.tint)
            .frame(width: size, height: size)
            .background(space.tint.opacity(0.12), in: RoundedRectangle(cornerRadius: size * 0.32))
            .accessibilityHidden(true)
    }
}

struct CircleAction: View {
    let icon: String
    let title: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.system(size: 18, weight: .medium))
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
    }
}

struct LinkLabel: View {
    let title: String
    let detail: String
    var detailLines: Int? = 1

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title).font(.body.weight(.medium)).lineLimit(2).foregroundStyle(.primary)
            if !detail.isEmpty && detail != title {
                Text(detail).font(.subheadline).foregroundStyle(.secondary).lineLimit(detailLines)
                    .truncationMode(.middle)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .multilineTextAlignment(.leading)
    }
}

struct SavedLink: View {
    let item: Entry
    let space: Space
    var book: Bool = false

    var body: some View {
        HStack(spacing: 13) {
            SiteIcon(url: item.address, image: space.icon(for: item.address))
            LinkLabel(title: item.displayName, detail: book ? item.address?.displayHost ?? "" : item.url ?? "")
        }
        .frame(minHeight: 48)
        .contentShape(Rectangle())
    }
}

extension Space {
    func icon(for url: URL?) -> UIImage? {
        guard let host = url?.host else { return nil }
        return tabs.first { $0.url.host == host && $0.icon != nil }?.icon
    }
}

struct Favorites: View {
    let engine: SyncEngine
    let space: Space
    @Environment(\.dynamicTypeSize) private var typeSize

    private var columns: [GridItem] {
        if typeSize.isAccessibilitySize {
            return [GridItem(.adaptive(minimum: 110), spacing: 8)]
        }
        return Array(repeating: GridItem(.flexible(), spacing: 8), count: 4)
    }

    var body: some View {
        LazyVGrid(columns: columns, spacing: 18) {
            ForEach(space.bookmarks.prefix(8), id: \.key) { entry in
                Button {
                    if let url = entry.address { engine.open(url, in: space) }
                } label: {
                    VStack(spacing: 8) {
                        SiteIcon(url: entry.address, image: space.icon(for: entry.address), size: 52)
                        Text(entry.displayName).font(.caption.weight(.medium))
                            .lineLimit(1).truncationMode(.tail)
                    }
                    .frame(maxWidth: .infinity).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .contextMenu {
                    Button("Remove favorite", systemImage: "star.slash", role: .destructive) {
                        engine.perform { try await engine.remove(entry, from: space, bookmark: true) }
                    }
                }
            }
        }
    }
}
