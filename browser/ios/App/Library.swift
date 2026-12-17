import SwiftUI

struct Library: View {
    let engine: SyncEngine
    let space: Space
    @State var history: Bool
    @State private var query = ""

    var body: some View {
        let items = history ? space.history : space.bookmarks
        let text = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let filtered = text.isEmpty ? items : items.filter { $0.matches(text) }
        NavigationStack {
            VStack(spacing: 0) {
                Picker("Library", selection: $history) {
                    Text("Favorites").tag(false)
                    Text("History").tag(true)
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 20).padding(.vertical, 12)
                if filtered.isEmpty {
                    if text.isEmpty {
                        ContentUnavailableView {
                            Label(
                                history ? "No history yet" : "No favorites yet",
                                systemImage: history ? "clock" : "star")
                        } description: {
                            Text(
                                history
                                    ? "Pages you visit in \(space.name) will appear here."
                                    : "Open the page menu in the address bar and tap Favorite.")
                        }
                    } else {
                        ContentUnavailableView.search(text: text)
                    }
                } else {
                    List {
                        LinkRows(engine: engine, space: space, entries: filtered, bookmark: !history)
                    }
                    .listStyle(.plain)
                    .scrollDismissesKeyboard(.interactively)
                }
            }
            .navigationTitle("Library")
            .navigationBarTitleDisplayMode(.inline)
            .searchable(
                text: $query, placement: .navigationBarDrawer(displayMode: .always),
                prompt: "Search \(space.name)"
            )
            .toolbar { Button("Done") { engine.panel = nil } }
        }
        .modifier(Notice(engine: engine))
    }
}

struct LinkRows: View {
    let engine: SyncEngine
    let space: Space
    let entries: [Entry]
    let bookmark: Bool
    var newTab = true

    var body: some View {
        ForEach(entries, id: \.key) { item in
            Button {
                if let url = item.address { engine.open(url, in: space, newTab: newTab) }
            } label: {
                SavedLink(item: item, space: space, book: bookmark)
            }
            .buttonStyle(.plain)
            .listRowInsets(EdgeInsets(top: 7, leading: 20, bottom: 7, trailing: 20))
            .swipeActions {
                Button(
                    bookmark ? "Remove" : "Delete", systemImage: bookmark ? "star.slash" : "trash",
                    role: .destructive
                ) {
                    engine.perform { try await engine.remove(item, from: space, bookmark: bookmark) }
                }
            }
        }
    }
}
