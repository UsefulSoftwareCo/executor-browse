import SwiftUI

@main
struct SquishyApp: App {
    @Environment(\.scenePhase) private var phase
    @State private var engine: SyncEngine

    init() {
        #if DEBUG && targetEnvironment(simulator)
            if ProcessInfo.processInfo.environment["SQ_UI_TEST"] == "1" {
                let id = UUID().uuidString
                _engine = State(
                    initialValue: SyncEngine(
                        directory: URL.temporaryDirectory.appending(path: id),
                        defaults: UserDefaults(suiteName: id)!))
                return
            }
        #endif
        _engine = State(initialValue: SyncEngine())
    }

    var body: some Scene {
        WindowGroup {
            BrowserView(engine: engine)
                .onChange(of: phase, initial: true) { _, phase in
                    engine.sceneChanged(phase)
                }
        }
    }
}
