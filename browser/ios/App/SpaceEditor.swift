import SwiftUI

struct SpaceEditor: View {
    let engine: SyncEngine
    let space: Space?
    @Environment(\.dismiss) private var dismiss
    @State private var color: Color
    @State private var icon: String
    @State private var name: String
    @State private var deleting = false
    @State private var busy = false
    @FocusState private var naming: Bool

    init(engine: SyncEngine, space: Space?) {
        self.engine = engine
        self.space = space
        _color = State(initialValue: space?.swatch ?? Color(hex: palette[2]))
        _icon = State(initialValue: space?.icon ?? "icon:briefcase")
        _name = State(initialValue: space?.name ?? "")
    }

    private var hex: String { color.hexRGB }

    private var title: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        let accent = SpaceAccent(hex: hex)
        NavigationStack {
            Form {
                Section {
                    HStack(spacing: 16) {
                        SpaceGlyph(icon: icon)
                            .font(.system(size: 25, weight: .medium))
                            .foregroundStyle(accent.foreground)
                            .frame(width: 54, height: 54)
                            .background(color, in: RoundedRectangle(cornerRadius: 16))
                            .accessibilityHidden(true)
                        TextField("Space name", text: $name)
                            .font(.title3.weight(.semibold))
                            .submitLabel(.done)
                            .focused($naming)
                            .accessibilityLabel("Space name")
                        if naming && !name.isEmpty {
                            CircleAction(icon: "xmark.circle.fill", title: "Clear name") { name = "" }
                                .foregroundStyle(.secondary)
                        }
                    }
                    .padding(.vertical, 6)
                } footer: {
                    if title.utf8.count > 80 {
                        Text("Choose a shorter name.").foregroundStyle(.red)
                    } else if space == nil {
                        Text("This Space will have its own sign-ins, tabs and history.")
                    }
                }
                Section("Color") {
                    let columns =
                        engine.duoGeometry.viewportSize.width >= 370
                        ? Array(repeating: GridItem(.flexible(minimum: 44), spacing: 0), count: 7)
                        : [GridItem(.adaptive(minimum: 44), spacing: 0)]
                    LazyVGrid(columns: columns, spacing: 4) {
                        ForEach(palette, id: \.self) { code in
                            Button {
                                color = Color(hex: code)
                            } label: {
                                Circle().fill(Color(hex: code)).frame(width: 30, height: 30)
                                    .overlay {
                                        if hex == code {
                                            Image(systemName: "checkmark").font(.subheadline.bold())
                                                .foregroundStyle(SpaceAccent(hex: code).foreground)
                                        }
                                    }
                                    .frame(width: 44, height: 44)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(colorNames[code] ?? code)
                            .accessibilityAddTraits(hex == code ? .isSelected : [])
                        }
                        ColorPicker("Custom color", selection: $color, supportsOpacity: false)
                            .labelsHidden().frame(width: 44, height: 44)
                    }
                    .listRowInsets(EdgeInsets(top: 8, leading: 10, bottom: 8, trailing: 10))
                }
                Section("Icon") {
                    LazyVGrid(
                        columns: Array(
                            repeating: GridItem(.flexible()), count: engine.duoGeometry.isWideDisplay ? 8 : 4),
                        spacing: 6
                    ) {
                        ForEach(symbols, id: \.0) { item in
                            Button {
                                icon = item.0
                            } label: {
                                SpaceGlyph(icon: item.0)
                                    .font(.system(size: 19, weight: .medium))
                                    .frame(maxWidth: .infinity, minHeight: 46)
                                    .foregroundStyle(icon == item.0 ? accent.tint : .secondary)
                                    .background(
                                        icon == item.0 ? accent.tint.opacity(0.12) : .clear,
                                        in: RoundedRectangle(cornerRadius: 13)
                                    )
                                    .overlay {
                                        if icon == item.0 {
                                            RoundedRectangle(cornerRadius: 13).strokeBorder(
                                                accent.tint, lineWidth: 1.5)
                                        }
                                    }
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(
                                String(item.0.dropFirst(5)).replacingOccurrences(of: "-", with: " ")
                            )
                            .accessibilityAddTraits(icon == item.0 ? .isSelected : [])
                        }
                    }
                }
                if let space {
                    Section {
                        LabeledContent(space.vault.isDefault ? "Default Identity" : "Identity", value: space.id)
                        if !space.vault.isDefault {
                            Button("Make default Identity") { run { try await engine.makeDefault(space) } }
                            Button("Delete Space and Identity", role: .destructive) { deleting = true }
                        }
                    } footer: {
                        if space.vault.isDefault {
                            Text("Choose another default Identity before deleting this Space.")
                        }
                    }
                }
            }
            .scrollDismissesKeyboard(.interactively)
            .disabled(busy)
            .navigationTitle(space == nil ? "New Space" : "Edit Space")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(busy) }
                ToolbarItem(placement: .confirmationAction) {
                    if busy {
                        ProgressView()
                    } else {
                        Button("Save") {
                            run { try await engine.save(space, name: title, color: hex, icon: icon) }
                        }
                        .disabled(title.isEmpty || title.utf8.count > 80)
                    }
                }
            }
            .alert("Delete this Space?", isPresented: $deleting) {
                Button("Cancel", role: .cancel) {}
                if let space {
                    Button("Delete Space and Identity", role: .destructive) {
                        run { try await engine.delete(space) }
                    }
                }
            } message: {
                Text(
                    "This removes the local tabs, website data and encrypted Identity for \(space?.name ?? title) from this iPhone."
                )
            }
        }
        .tint(accent.tint)
        .interactiveDismissDisabled(busy)
        .modifier(Notice(engine: engine))
    }

    private func run(_ operation: @escaping @MainActor () async throws -> Void) {
        busy = true
        engine.perform {
            defer { busy = false }
            try await operation()
            dismiss()
        }
    }
}

private let colorNames = [
    "#8b6cf6": "Purple", "#3b82f6": "Blue", "#22b07d": "Green", "#e29234": "Orange", "#da5570": "Rose",
    "#748091": "Slate",
]
