import SwiftUI

/// Keep suggestions local to the selected Space. A tab takes precedence over
/// a saved link or history entry with the same URL.
struct Suggestions {
    let tabs: [Tab]
    let favorites: [Entry]
    let history: [Entry]

    @MainActor
    init(space: Space, query: String, newTab: Bool) {
        let text = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let limit = text.isEmpty ? 5 : 20
        let editing = newTab ? nil : space.current
        let matches = space.tabs.filter {
            $0 !== editing
                && (text.isEmpty || $0.title.localizedCaseInsensitiveContains(text)
                    || $0.url.absoluteString.localizedCaseInsensitiveContains(text))
        }
        tabs = matches
        var seen = Set(matches.map { $0.url.absoluteString })
        if let editing { seen.insert(editing.url.absoluteString) }
        func unique(_ entries: [Entry]) -> [Entry] {
            var result = [Entry]()
            for entry in entries where entry.matches(text) {
                guard let url = entry.url, seen.insert(url).inserted else { continue }
                result.append(entry)
                if result.count == limit { break }
            }
            return result
        }
        favorites = unique(space.bookmarks)
        history = unique(space.history)
    }
}

extension Entry {
    func matches(_ text: String) -> Bool {
        text.isEmpty || title.localizedCaseInsensitiveContains(text)
            || url?.localizedCaseInsensitiveContains(text) == true
    }
}

struct Omnibox: View {
    let engine: SyncEngine
    let space: Space
    let newTab: Bool
    @Environment(\.dynamicTypeSize) private var typeSize
    @FocusState private var focused: Bool
    @State private var query = ""
    @State private var selectedAddress = false

    var body: some View {
        let editingAddress = !newTab && query == space.current?.url.absoluteString
        let term = editingAddress ? "" : query
        let suggestions = Suggestions(space: space, query: term, newTab: newTab)
        let others = engine.spaces.filter {
            $0 !== space && (term.isEmpty || $0.name.localizedCaseInsensitiveContains(term))
        }
        let compact =
            !typeSize.isAccessibilitySize && suggestions.tabs.isEmpty
            && suggestions.favorites.isEmpty && suggestions.history.isEmpty && others.isEmpty
        VStack(spacing: 0) {
            List {
                if editingAddress, let tab = space.current {
                    HStack(spacing: 12) {
                        SiteIcon(url: tab.url, image: tab.icon)
                        Text(tab.title).font(.headline).lineLimit(2)
                        Spacer(minLength: 0)
                        ShareLink(item: tab.url) {
                            Image(systemName: "square.and.arrow.up").frame(width: 44, height: 44)
                        }
                        .accessibilityLabel("Share page")
                        .buttonStyle(.plain)
                    }
                    .listRowSeparator(.hidden)
                } else if let destination = Address.destination(query) {
                    let title =
                        destination.searchTerm.map { "Search for “\($0)”" }
                        ?? "Open \(destination.url.absoluteString)"
                    Button(action: submit) {
                        HStack(spacing: 12) {
                            Image(systemName: destination.searchTerm == nil ? "globe" : "magnifyingglass")
                                .foregroundStyle(.tint).frame(width: 36)
                            Text(title).fontWeight(.medium).lineLimit(2).truncationMode(.middle)
                            Spacer(minLength: 4)
                            Image(systemName: "arrow.up.right").foregroundStyle(.secondary)
                        }
                        .frame(minHeight: 44).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .listRowInsets(EdgeInsets(top: 5, leading: 20, bottom: 5, trailing: 20))
                    .accessibilityLabel(title)
                } else if !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Label(
                        "Enter a web address that starts with http or https.",
                        systemImage: "exclamationmark.circle"
                    )
                    .font(.subheadline).foregroundStyle(.secondary)
                } else {
                    HStack(spacing: 10) {
                        SpaceBadge(space: space, size: 30)
                        Text(space.name).font(.subheadline.weight(.semibold)).lineLimit(1)
                        Spacer()
                        Text("Search with DuckDuckGo").font(.footnote).foregroundStyle(.secondary)
                    }
                    .listRowSeparator(.hidden)
                }
                if !suggestions.tabs.isEmpty {
                    Section("Switch to tab") {
                        ForEach(suggestions.tabs) { tab in
                            Button {
                                engine.select(space, tab: tab)
                                engine.panel = nil
                            } label: {
                                HStack(spacing: 13) {
                                    SiteIcon(url: tab.url, image: tab.icon)
                                    LinkLabel(title: tab.title, detail: tab.url.displayHost)
                                    Image(systemName: "rectangle.on.rectangle").foregroundStyle(.secondary)
                                }
                                .frame(minHeight: 48).contentShape(Rectangle())
                            }.buttonStyle(.plain)
                                .listRowInsets(EdgeInsets(top: 7, leading: 20, bottom: 7, trailing: 20))
                        }
                    }
                }
                if !suggestions.favorites.isEmpty {
                    Section("Favorites") {
                        LinkRows(
                            engine: engine, space: space, entries: suggestions.favorites, bookmark: true,
                            newTab: newTab)
                    }
                }
                if !suggestions.history.isEmpty {
                    Section("History") {
                        LinkRows(
                            engine: engine, space: space, entries: suggestions.history, bookmark: false,
                            newTab: newTab)
                    }
                }
                if !others.isEmpty {
                    Section("Switch Space") {
                        ForEach(others) { other in
                            Button {
                                engine.select(other)
                                engine.panel = nil
                            } label: {
                                HStack(spacing: 13) {
                                    SpaceBadge(space: other)
                                    Text(other.name)
                                    Spacer()
                                    Image(systemName: "arrow.right").foregroundStyle(.secondary)
                                }.frame(minHeight: 44).contentShape(Rectangle())
                            }.buttonStyle(.plain)
                                .listRowInsets(EdgeInsets(top: 7, leading: 20, bottom: 7, trailing: 20))
                        }
                    }
                }
            }
            .listStyle(.plain)
            .listSectionSpacing(.compact)
            .scrollDismissesKeyboard(.interactively)
            .padding(.top, 22)
            input
        }
        .presentationDetents(compact ? [.height(166)] : [.large])
        .presentationBackground(Color(.systemBackground))
        .modifier(Notice(engine: engine))
        .onAppear {
            if !newTab { query = space.current?.url.absoluteString ?? "" }
            focused = true
        }
        .onReceive(NotificationCenter.default.publisher(for: UITextField.textDidBeginEditingNotification)) {
            notification in
            // Select only the original address. Refocusing after editing must preserve the insertion point.
            guard !newTab, !selectedAddress, let field = notification.object as? UITextField,
                field.isFirstResponder, field.text == space.current?.url.absoluteString
            else { return }
            selectedAddress = true
            field.selectAll(nil)
        }
    }

    private var input: some View {
        HStack(spacing: 12) {
            HStack(spacing: 9) {
                Image(systemName: "magnifyingglass").font(.body).foregroundStyle(.secondary)
                TextField("Search or enter address", text: $query)
                    .keyboardType(.webSearch).textInputAutocapitalization(.never).autocorrectionDisabled()
                    .submitLabel(.go).focused($focused).onSubmit(submit)
                    .accessibilityLabel("Search or enter address")
                if !query.isEmpty {
                    CircleAction(icon: "xmark.circle.fill", title: "Clear") {
                        query = ""
                        focused = true
                    }
                    .foregroundStyle(.secondary)
                }
            }
            .padding(.leading, 16)
            .padding(.trailing, query.isEmpty ? 12 : 0)
            .frame(minHeight: 50)
            .contentShape(Capsule())
            .browserGlass()
            .onTapGesture { focused = true }
            Button("Cancel") { engine.panel = nil }
                .frame(minHeight: 44).fixedSize()
        }
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .padding(.horizontal, 18)
        .padding(.vertical, 10)
        .ignoresSafeArea(.container, edges: .horizontal)
    }

    private func submit() {
        if let url = Address.resolve(query) { engine.open(url, in: space, newTab: newTab) }
    }
}
