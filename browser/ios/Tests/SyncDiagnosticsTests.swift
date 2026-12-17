import XCTest

@testable import Squishy

final class SyncDiagnosticsTests: XCTestCase {
    @MainActor
    func testCancelledSyncRequestsDoNotPresentAnAlertOnResume() async throws {
        let id = UUID().uuidString
        let root = URL.temporaryDirectory.appending(path: id)
        let defaults = try XCTUnwrap(UserDefaults(suiteName: id))
        let engine = SyncEngine(directory: root, defaults: defaults)
        await engine.activate()
        XCTAssertTrue(engine.connected)

        let refresh = engine.perform { try await engine.refreshStatus() }
        refresh.cancel()
        await refresh.value
        XCTAssertNil(engine.failure)

        engine.sceneChanged(.inactive)
        engine.sceneChanged(.background)
        engine.sceneChanged(.active)
        await engine.perform {
            throw NSError(domain: NSURLErrorDomain, code: NSURLErrorCancelled)
        }.value
        XCTAssertNil(engine.failure)
        XCTAssertTrue(engine.connected)

        await engine.perform { try await engine.refreshStatus() }.value
        XCTAssertNil(engine.failure)
        await engine.suspend()
        defaults.removePersistentDomain(forName: id)
        try FileManager.default.removeItem(at: root)
    }

    @MainActor
    func testSyncCancellationDoesNotMaskOtherFailures() async throws {
        let id = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: id))
        defer { defaults.removePersistentDomain(forName: id) }
        let engine = SyncEngine(directory: URL.temporaryDirectory.appending(path: id), defaults: defaults)
        let timeout = URLError(.timedOut)
        await engine.perform { throw timeout }.value
        XCTAssertEqual(engine.failure, timeout.localizedDescription)
        await engine.perform { throw URLError(.cancelled) }.value
        XCTAssertEqual(engine.failure, timeout.localizedDescription)

        let other = NSError(domain: "SquishyTests", code: NSURLErrorCancelled)
        await engine.perform { throw other }.value
        XCTAssertEqual(engine.failure, other.localizedDescription)
    }

    func testSyncProgressDecodesAllStatesNullBlockingReasonAndOfflinePeer() throws {
        let json = """
            {
              "generatedAt": 1700000000.25,
              "spaces": [
                {
                  "vaultId": "connected-vault",
                  "state": "connected",
                  "bytesVerified": 1024,
                  "bytesNeeded": 4096,
                  "blocksVerified": 2,
                  "blocksNeeded": 8,
                  "lastConfirmedRevision": "12:node",
                  "confirmedAt": 1700000000.1,
                  "currentAction": "Checking head",
                  "blockingReason": null,
                  "sites": [
                    {
                      "siteKey": "example.com",
                      "state": "applying",
                      "bytesVerified": 512,
                      "bytesNeeded": 1024,
                      "blocksVerified": 1,
                      "blocksNeeded": 2,
                      "lastConfirmedRevision": null,
                      "confirmedAt": null,
                      "currentAction": "Hydrating cookies and OPFS",
                      "blockingReason": null
                    }
                  ]
                },
                {
                  "vaultId": "transferring-vault",
                  "state": "transferring",
                  "bytesVerified": 10,
                  "bytesNeeded": 20,
                  "blocksVerified": 1,
                  "blocksNeeded": 2,
                  "lastConfirmedRevision": "13:node",
                  "confirmedAt": null,
                  "currentAction": null,
                  "blockingReason": null,
                  "sites": []
                },
                {
                  "vaultId": "applying-vault",
                  "state": "applying",
                  "bytesVerified": 0,
                  "bytesNeeded": 0,
                  "blocksVerified": 0,
                  "blocksNeeded": 0,
                  "lastConfirmedRevision": null,
                  "confirmedAt": null,
                  "currentAction": null,
                  "blockingReason": null,
                  "sites": []
                },
                {
                  "vaultId": "synced-vault",
                  "state": "synced",
                  "bytesVerified": 100,
                  "bytesNeeded": 100,
                  "blocksVerified": 5,
                  "blocksNeeded": 5,
                  "lastConfirmedRevision": "14:node",
                  "confirmedAt": 1700000000.2,
                  "currentAction": null,
                  "blockingReason": null,
                  "sites": []
                },
                {
                  "vaultId": "blocked-vault",
                  "state": "blocked",
                  "bytesVerified": 0,
                  "bytesNeeded": 50,
                  "blocksVerified": 0,
                  "blocksNeeded": 1,
                  "lastConfirmedRevision": null,
                  "confirmedAt": null,
                  "currentAction": "Waiting for peer",
                  "blockingReason": "Peer is offline",
                  "sites": []
                },
                {
                  "vaultId": "offline-vault",
                  "state": "offline",
                  "bytesVerified": 0,
                  "bytesNeeded": 0,
                  "blocksVerified": 0,
                  "blocksNeeded": 0,
                  "lastConfirmedRevision": null,
                  "confirmedAt": null,
                  "currentAction": null,
                  "blockingReason": null,
                  "sites": []
                }
              ],
              "peers": [
                {
                  "deviceId": "peer-offline",
                  "name": "Laptop",
                  "state": "offline",
                  "bytesVerified": 0,
                  "bytesNeeded": 0,
                  "blocksVerified": 0,
                  "blocksNeeded": 0,
                  "lastConfirmedRevision": null,
                  "confirmedAt": null,
                  "currentAction": null,
                  "blockingReason": null,
                  "spaces": [
                    {
                      "vaultId": "connected-vault",
                      "state": "offline",
                      "bytesVerified": 0,
                      "bytesNeeded": 0,
                      "blocksVerified": 0,
                      "blocksNeeded": 0,
                      "lastConfirmedRevision": null,
                      "confirmedAt": null,
                      "currentAction": null,
                      "blockingReason": null
                    }
                  ]
                }
              ]
            }
            """
        let progress = try JSONDecoder().decode(SyncProgress.self, from: Data(json.utf8))

        XCTAssertEqual(progress.generatedAt, 1700000000.25)
        XCTAssertEqual(progress.spaces.map(\.state), SyncState.allCases)
        XCTAssertEqual(progress.spaces[0].vaultId, "connected-vault")
        XCTAssertEqual(progress.spaces[0].bytesVerified, 1024)
        XCTAssertEqual(progress.spaces[0].bytesNeeded, 4096)
        XCTAssertEqual(progress.spaces[0].blocksVerified, 2)
        XCTAssertEqual(progress.spaces[0].blocksNeeded, 8)
        XCTAssertEqual(progress.spaces[0].lastConfirmedRevision, "12:node")
        XCTAssertNil(progress.spaces[0].blockingReason)
        XCTAssertEqual(progress.spaces[0].sites.first?.siteKey, "example.com")
        XCTAssertEqual(progress.spaces[0].sites.first?.state, .applying)
        XCTAssertEqual(progress.spaces[4].blockingReason, "Peer is offline")
        XCTAssertEqual(progress.peers.first?.deviceId, "peer-offline")
        XCTAssertEqual(progress.peers.first?.state, .offline)
        XCTAssertNil(progress.peers.first?.blockingReason)
        XCTAssertEqual(progress.peers.first?.spaces.first?.vaultId, "connected-vault")
        XCTAssertEqual(progress.peers.first?.spaces.first?.state, .offline)

        XCTAssertEqual(SyncState.connected.overlaid(localApplying: true), .applying)
        XCTAssertEqual(SyncState.synced.overlaid(localApplying: true), .applying)
        XCTAssertEqual(SyncState.transferring.overlaid(localApplying: true), .applying)
        XCTAssertEqual(SyncState.blocked.overlaid(localApplying: true), .blocked)
        XCTAssertEqual(SyncState.offline.overlaid(localApplying: true), .offline)
        XCTAssertEqual(SyncState.synced.overlaid(localApplying: false), .synced)
    }

    @MainActor
    func testSyncProgressEventDecodesBothWrappedAndFlatShapes() throws {
        let payload: Object = [
            "generatedAt": 1700000010.5,
            "spaces": [
                [
                    "vaultId": "personal",
                    "state": "transferring",
                    "bytesVerified": 64,
                    "bytesNeeded": 128,
                    "blocksVerified": 1,
                    "blocksNeeded": 2,
                    "currentAction": "Fetching blocks",
                    "blockingReason": "Retrying",
                    "sites": [],
                ] as Object
            ],
            "peers": [],
        ]
        let wrappedFrame: Object = [
            "tag": "SyncProgress",
            "syncProgress": payload,
        ]
        var flatFrame = payload
        flatFrame["tag"] = "SyncProgress"

        let wrapped = try SyncProgress.decode(event: wrappedFrame)
        let flat = try SyncProgress.decode(event: flatFrame)
        XCTAssertEqual(wrapped, flat)
        XCTAssertEqual(wrapped.generatedAt, 1700000010.5)
        XCTAssertEqual(wrapped.spaces.first?.vaultId, "personal")
        XCTAssertEqual(wrapped.spaces.first?.state, .transferring)
        XCTAssertEqual(wrapped.spaces.first?.blockingReason, "Retrying")

        let id = UUID().uuidString
        let root = URL.temporaryDirectory.appending(path: id)
        let defaults = UserDefaults(suiteName: id)!
        let engine = SyncEngine(directory: root, defaults: defaults)
        defer {
            defaults.removePersistentDomain(forName: id)
            try? FileManager.default.removeItem(at: root)
        }
        engine.event(wrappedFrame)
        XCTAssertEqual(engine.progress, wrapped)
        engine.event(flatFrame)
        XCTAssertEqual(engine.progress, flat)
    }

    @MainActor
    func testForegroundGenerationIsMonotonicAndCoalesces() {
        let id = UUID().uuidString
        let root = URL.temporaryDirectory.appending(path: id)
        let defaults = UserDefaults(suiteName: id)!
        let engine = SyncEngine(directory: root, defaults: defaults)

        XCTAssertNil(engine.foregroundSite)
        let initial = engine.foregroundGeneration
        engine.setForeground(vaultId: "personal", siteKey: "example.com")
        let first = engine.foregroundGeneration
        XCTAssertGreaterThan(first, initial)
        XCTAssertEqual(
            engine.foregroundSite, ForegroundSite(vaultId: "personal", siteKey: "example.com"))

        engine.setForeground(vaultId: "personal", siteKey: "example.com")
        XCTAssertGreaterThan(engine.foregroundGeneration, first)

        engine.setForeground(vaultId: "work", siteKey: "github.com")
        let second = engine.foregroundGeneration
        XCTAssertGreaterThan(second, first)
        XCTAssertEqual(engine.foregroundSite?.vaultId, "work")
        XCTAssertEqual(engine.foregroundSite?.siteKey, "github.com")

        engine.clearForeground()
        let cleared = engine.foregroundGeneration
        XCTAssertGreaterThan(cleared, second)
        XCTAssertNil(engine.foregroundSite)

        engine.setForeground(vaultId: "personal", siteKey: "example.com")
        let restored = engine.foregroundGeneration
        XCTAssertGreaterThan(restored, cleared)
        XCTAssertEqual(
            engine.foregroundSite, ForegroundSite(vaultId: "personal", siteKey: "example.com"))

        defaults.removePersistentDomain(forName: id)
        try? FileManager.default.removeItem(at: root)
    }

    @MainActor
    func testLocalProgressOverlayTracksPendingHydrationQueue() async throws {
        let id = UUID().uuidString
        let root = URL.temporaryDirectory.appending(path: id)
        let defaults = UserDefaults(suiteName: id)!
        let engine = SyncEngine(directory: root, defaults: defaults, name: "ProgressTest")
        await engine.activate()
        let cleanup: @MainActor () async -> Void = {
            await engine.suspend()
            for space in engine.spaces { try? await space.retire() }
            defaults.removePersistentDomain(forName: id)
            try? FileManager.default.removeItem(at: root)
        }
        do {
            let space = try XCTUnwrap(engine.spaces.first)
            XCTAssertNil(engine.siteSync.localProgress()[space.id])

            let frame: Object = [
                "vaultId": space.id,
                "siteKey": "progress.invalid",
                "epoch": 1,
                "nodeId": "peer",
                "cookies": [],
                "origins": [],
                "opfsManifests": [],
            ]
            let task = engine.siteSync.enqueueBundleUpdate(frame, engine: engine)
            XCTAssertNotNil(task)
            XCTAssertEqual(engine.siteSync.localProgress()[space.id], Optional(SyncState.applying))

            if let task { await task.value }
            await engine.siteSync.waitForPendingApplies()
            XCTAssertNil(engine.siteSync.localProgress()[space.id])

            let unvisitedFrame: Object = [
                "vaultId": space.id,
                "siteKey": "unvisited.invalid",
                "epoch": 2,
                "nodeId": "peer",
                "cookies": [],
                "origins": [
                    [
                        "origin": "https://unvisited.invalid",
                        "localStorage": ["token": "abc"],
                        "indexedDb": [],
                        "opfs": [],
                        "opfsComplete": true,
                    ] as Object
                ],
                "opfsManifests": [],
            ]
            if let unvisitedTask = engine.siteSync.enqueueBundleUpdate(unvisitedFrame, engine: engine) {
                await unvisitedTask.value
            }
            await engine.siteSync.waitForPendingApplies()
            XCTAssertEqual(
                engine.siteSync.version(for: SiteScope(vaultId: space.id, siteKey: "unvisited.invalid"))?
                    .needsHydration,
                true)
            XCTAssertNotNil(engine.siteSync.pendingOrigins[space.id]?["https://unvisited.invalid"])
            XCTAssertNil(engine.siteSync.localProgress()[space.id])

            let json = """
                {
                  "vaultId": "\(space.id)",
                  "state": "synced",
                  "bytesVerified": 10,
                  "bytesNeeded": 10,
                  "blocksVerified": 1,
                  "blocksNeeded": 1,
                  "lastConfirmedRevision": "7:node",
                  "confirmedAt": 1700000000.3,
                  "currentAction": null,
                  "blockingReason": null,
                  "sites": []
                }
                """
            let progress = try JSONDecoder().decode(SpaceSyncProgress.self, from: Data(json.utf8))
            XCTAssertEqual(engine.displayState(for: progress), .synced)
        } catch {
            await cleanup()
            throw error
        }
        await cleanup()
    }
}
