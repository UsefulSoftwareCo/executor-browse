import Observation
import SwiftUI
import WebKit
import XCTest

@testable import Squishy

final class BrowserTests: XCTestCase {
    func testAddresses() {
        XCTAssertEqual(
            Address.resolve("news.ycombinator.com/newest")?.absoluteString, "https://news.ycombinator.com/newest")
        XCTAssertEqual(Address.resolve("  http://example.org  ")?.scheme, "http")
        XCTAssertEqual(Address.resolve("C++ guide")?.absoluteString, "https://duckduckgo.com?q=C%2B%2B%20guide")
        XCTAssertNil(Address.web("javascript:alert(1)"))
        XCTAssertNil(Address.web("file:///private"))
        XCTAssertNil(Address.web("https://user:pass@example.org"))
        XCTAssertNil(Address.resolve("   "))
        XCTAssertNil(Address.resolve("https://user:pass@example.org"))
    }

    @MainActor
    func testPersistentStoresAreIsolatedByIdentityAndIncarnation() async throws {
        let name = UUID().uuidString
        func vault(_ id: String, _ instance: String) -> Vault {
            Vault(vaultId: id, instanceId: instance, name: id, color: "#123456", isDefault: false)
        }
        let a = vault("personal", name)
        let b = vault("work", name)
        XCTAssertEqual(a.storeID, vault("personal", name).storeID)
        XCTAssertNotEqual(a.storeID, b.storeID)
        XCTAssertNotEqual(a.storeID, vault("personal", "new").storeID)
        let first = Space(a)
        let other = Space(b)
        let cookie = try XCTUnwrap(
            HTTPCookie(properties: [.name: "theme", .value: "purple", .domain: "example.org", .path: "/"]))
        await first.store?.httpCookieStore.setCookie(cookie)
        let saved = await first.store?.httpCookieStore.allCookies()
        let isolated = await other.store?.httpCookieStore.allCookies()
        XCTAssertEqual(saved?.map(\.name), ["theme"])
        XCTAssertEqual(isolated?.count, 0)
        await first.store?.httpCookieStore.deleteCookie(cookie)
        try await first.retire()
        try await other.retire()
        let stores = await WKWebsiteDataStore.allDataStoreIdentifiers
        XCTAssertFalse(stores.contains(a.storeID))
        XCTAssertFalse(stores.contains(b.storeID))
    }

    @MainActor
    func testSameOriginWebsiteStorageIsIsolated() async throws {
        let personal = Space(
            Vault(
                vaultId: "personal", instanceId: UUID().uuidString, name: "Personal",
                color: "#4f46e5", isDefault: true))
        let work = Space(
            Vault(
                vaultId: "work", instanceId: UUID().uuidString, name: "Work",
                color: "#22b07d", isDefault: false))
        try await verifyThemeStorage(personal, work)
        try await personal.retire()
        try await work.retire()
    }

    @MainActor
    private func verifyThemeStorage(_ personal: Space, _ work: Space) async throws {
        let ready = expectation(description: "Both pages loaded")
        ready.expectedFulfillmentCount = 2
        let observer = LoadObserver(ready)
        @MainActor func page(_ space: Space) throws -> WKWebView {
            let config = WKWebViewConfiguration()
            config.websiteDataStore = try XCTUnwrap(space.store)
            let view = WKWebView(frame: .zero, configuration: config)
            view.navigationDelegate = observer
            view.loadHTMLString("<title>Theme test</title>", baseURL: URL(string: "https://squishy.invalid/"))
            return view
        }
        let first = try page(personal)
        let second = try page(work)
        await fulfillment(of: [ready], timeout: 10)
        withExtendedLifetime(observer) {}
        let write = """
            localStorage.setItem('theme', 'purple');
            const cache = await caches.open('palette');
            await cache.put('/color', new Response('violet'));
            return true;
            """
        let read = """
            const color = await caches.match('/color');
            return [localStorage.getItem('theme') || 'none', color ? await color.text() : 'none'];
            """
        _ = try await first.callAsyncJavaScript(write, in: nil, contentWorld: .page)
        let a = try await first.callAsyncJavaScript(read, in: nil, contentWorld: .page)
        let b = try await second.callAsyncJavaScript(read, in: nil, contentWorld: .page)
        XCTAssertEqual(a as? [String], ["purple", "violet"])
        XCTAssertEqual(b as? [String], ["none", "none"])
    }

    @MainActor
    func testColdStartRestoresOnlyOwnNonExcludedTabs() async throws {
        let id = UUID().uuidString
        let root = URL.temporaryDirectory.appending(path: id)
        let defaults = try XCTUnwrap(UserDefaults(suiteName: id))
        let first = SyncEngine(directory: root, defaults: defaults)
        await first.activate()
        let home = try XCTUnwrap(first.current)
        try await first.save(nil, name: "Work", color: "#22b07d", icon: "icon:briefcase")
        let work = try XCTUnwrap(first.current)
        let kept = try XCTUnwrap(URL(string: "https://example.org/"))
        let hidden = try XCTUnwrap(URL(string: "https://private.invalid/"))
        work.tabs = [Tab(kept, in: work, engine: first), Tab(hidden, in: work, engine: first)]
        work.setExcluded("private.invalid", true)
        first.changed(work)
        first.select(home)
        await first.suspend()
        let next = SyncEngine(directory: root, defaults: defaults)
        await next.activate()
        XCTAssertNil(next.failure)
        XCTAssertEqual(next.current?.id, home.id)
        let restored = try XCTUnwrap(next.spaces.first { $0.id == work.id })
        XCTAssertEqual(restored.tabs.map(\.url), [kept])
        XCTAssertEqual(restored.excluded, ["private.invalid"])
        XCTAssertTrue(restored.remote.isEmpty)
        XCTAssertNil(restored.current?.view)
        await next.suspend()
        defaults.removePersistentDomain(forName: id)
        try FileManager.default.removeItem(at: root)
    }

    @MainActor
    func testEmbeddedSyncAndRestart() async throws {
        try await withBrowsers { first, _ in
            let personal = try XCTUnwrap(first.current)
            try await first.save(nil, name: "Work", color: "#22b07d", icon: "icon:briefcase")
            let work = try XCTUnwrap(first.current)
            XCTAssertNotEqual(work.id, personal.id)
            let url = try XCTUnwrap(URL(string: "https://example.org/"))
            let tab = Tab(url, in: work, engine: first)
            work.tabs.append(tab)
            work.selected = tab.id
            first.changed(work)
            try await first.toggleBookmark(tab, in: work)
            XCTAssertEqual(work.bookmarks.map(\.url), [url.absoluteString])
            XCTAssertTrue(personal.bookmarks.isEmpty)
            first.visit(tab, in: work)
            await first.perform {}.value
            let visit = try XCTUnwrap(work.history.first)
            try await first.remove(visit, from: work, bookmark: false)
            XCTAssertTrue(work.history.isEmpty)
            work.setExcluded("example.org", true)
            XCTAssertEqual((work.snapshot["tabs"] as? [Object])?.count, 0)
            work.setExcluded("example.org", false)
            try await first.flush()
            first.select(personal)
            await first.suspend()
            await first.activate()
            XCTAssertTrue(first.connected)
            XCTAssertNil(first.failure)
            XCTAssertEqual(work.bookmarks.count, 1)
            try await first.toggleBookmark(tab, in: work)
            XCTAssertTrue(work.bookmarks.isEmpty)
            try await first.delete(work)
            XCTAssertEqual(first.spaces.count, 1)
        }
    }

    @MainActor
    func testSelectivePairingAndBidirectionalItems() async throws {
        try await withBrowsers { first, second in
            let personal = try XCTUnwrap(first.current)
            try await first.save(nil, name: "Work", color: "#22b07d", icon: "icon:briefcase")
            let code = try await first.ticket([personal.id])
            XCTAssertTrue(code.hasPrefix("sq-pair:"))
            XCTAssertNotNil(Pairing.qr(code))
            try await second.join(code)
            let remote = try XCTUnwrap(second.current)
            let url = try XCTUnwrap(URL(string: "https://example.org/"))
            let tab = Tab(url, in: personal, engine: first)
            try await first.toggleBookmark(tab, in: personal)
            personal.tabs.append(tab)
            personal.selected = tab.id
            first.changed(personal)
            try await first.flush()
            first.visit(tab, in: personal)
            await first.perform {}.value
            let change = expectation(description: "Peer applied bookmark, history and Space metadata")
            first.select(personal)
            try await first.save(personal, name: "Home", color: "#8b6cf6", icon: "icon:star")
            @MainActor func check() {
                if remote.bookmarks.first?.url == url.absoluteString && remote.name == "Home"
                    && remote.history.first?.url == url.absoluteString
                {
                    change.fulfill()
                } else {
                    withObservationTracking {
                        _ = remote.bookmarks
                        _ = remote.metadata
                        _ = remote.history
                    } onChange: {
                        Task { @MainActor in check() }
                    }
                }
            }
            check()
            await fulfillment(of: [change], timeout: 15)
            try await second.refreshTabs(in: remote)
            XCTAssertEqual(remote.remote.map(\.url), [url.absoluteString])
            XCTAssertEqual(remote.remote.first?.status, "remote")
            XCTAssertTrue(remote.tabs.isEmpty)
            XCTAssertEqual(second.spaces.count, 1)
            XCTAssertEqual(second.hosting?.pairedDevices.first?.vaultIds, ["personal"])
            let deleted = expectation(description: "Sender applied deletion")
            withObservationTracking {
                _ = personal.bookmarks
            } onChange: {
                deleted.fulfill()
            }
            try await second.remove(try XCTUnwrap(remote.bookmarks.first), from: remote, bookmark: true)
            await fulfillment(of: [deleted], timeout: 10)
            XCTAssertTrue(personal.bookmarks.isEmpty)
            try await second.setSync(false)
            XCTAssertFalse(second.syncing)
            try await second.setSync(true)
            XCTAssertTrue(second.syncing)
            let peer = try XCTUnwrap(second.hosting?.pairedDevices.first)
            try await second.deviceAction("revoke", peer: peer)
            XCTAssertEqual(second.hosting?.pairedDevices.count, 0)
        }
    }

    func testSiteKeyCanonicalization() {
        XCTAssertEqual(SiteKey.forHost("sub.example.co.uk"), "example.co.uk")
        XCTAssertEqual(SiteKey.forHost(".api.github.com"), "github.com")
        XCTAssertEqual(SiteKey.forHost("localhost"), "localhost")
        XCTAssertNil(SiteKey.forHost(""))

        let urlWithPort = URL(string: "https://sub.example.co.uk:8443/path?q=1")!
        XCTAssertEqual(SiteKey.forURL(urlWithPort), "example.co.uk")
        XCTAssertEqual(SiteKey.origin(of: urlWithPort), "https://sub.example.co.uk:8443")

        let defaultPort = URL(string: "https://sub.example.co.uk:443/path")!
        XCTAssertEqual(SiteKey.origin(of: defaultPort), "https://sub.example.co.uk")
    }

    @MainActor
    func testCookieCodecRoundTripThroughWKHTTPCookieStore() async throws {
        let space = Space(
            Vault(
                vaultId: "cookie-test", instanceId: UUID().uuidString, name: "CookieTest",
                color: "#4f46e5", isDefault: false))
        let cookieStore = try XCTUnwrap(space.store?.httpCookieStore)
        let futureExp = Date().timeIntervalSince1970 + 86_400

        let inputs: [Object] = [
            [
                "name": "sid",
                "value": "http-only-secret",
                "domain": "app.example.org",
                "path": "/",
                "secure": true,
                "httpOnly": true,
                "hostOnly": true,
                "sameSite": "lax",
                "session": false,
                "expirationDate": futureExp,
            ],
            [
                "name": "domain_strict",
                "value": "v2",
                "domain": ".example.org",
                "path": "/auth",
                "secure": true,
                "httpOnly": false,
                "hostOnly": false,
                "sameSite": "strict",
                "session": false,
                "expirationDate": futureExp,
            ],
            [
                "name": "sess",
                "value": "ephemeral",
                "domain": "app.example.org",
                "path": "/",
                "secure": false,
                "httpOnly": true,
                "hostOnly": true,
                "sameSite": "unspecified",
                "session": true,
            ],
        ]

        let expired: Object = [
            "name": "old",
            "value": "gone",
            "domain": "app.example.org",
            "path": "/",
            "session": false,
            "expirationDate": Date().timeIntervalSince1970 - 60,
        ]
        XCTAssertTrue(CookieCodec.isExpired(expired))
        XCTAssertFalse(CookieCodec.isExpired(inputs[0]))
        XCTAssertFalse(CookieCodec.isExpired(inputs[2]))

        for wire in inputs {
            let cookie = try XCTUnwrap(CookieCodec.toHTTPCookie(wire))
            await cookieStore.setCookie(cookie)
        }

        let live = await cookieStore.allCookies()
        let byName = Dictionary(uniqueKeysWithValues: live.map { ($0.name, $0) })

        let sid = try XCTUnwrap(byName["sid"])
        XCTAssertEqual(sid.value, "http-only-secret")
        XCTAssertTrue(sid.isHTTPOnly)
        XCTAssertTrue(sid.isSecure)
        XCTAssertEqual(sid.domain, "app.example.org")
        XCTAssertEqual(sid.sameSitePolicy, .sameSiteLax)
        XCTAssertFalse(sid.isSessionOnly)
        let sidWire = CookieCodec.toWire(sid)
        XCTAssertEqual(sidWire["httpOnly"] as? Bool, true)
        XCTAssertEqual(sidWire["hostOnly"] as? Bool, true)
        XCTAssertEqual(sidWire["sameSite"] as? String, "lax")
        XCTAssertEqual(sidWire["session"] as? Bool, false)

        let strict = try XCTUnwrap(byName["domain_strict"])
        XCTAssertEqual(strict.domain, ".example.org")
        XCTAssertEqual(strict.path, "/auth")
        XCTAssertEqual(strict.sameSitePolicy, .sameSiteStrict)
        XCTAssertFalse(strict.isHTTPOnly)
        let strictWire = CookieCodec.toWire(strict)
        XCTAssertEqual(strictWire["hostOnly"] as? Bool, false)
        XCTAssertEqual(strictWire["sameSite"] as? String, "strict")

        let sess = try XCTUnwrap(byName["sess"])
        XCTAssertTrue(sess.isSessionOnly)
        XCTAssertTrue(sess.isHTTPOnly)
        let sessWire = CookieCodec.toWire(sess)
        XCTAssertEqual(sessWire["session"] as? Bool, true)
        XCTAssertNil(sessWire["expirationDate"])

        try await space.retire()
    }

    @MainActor
    func testIndexedDBHydrationRollbackEmptyStoreAndCryptoKey() async throws {
        let spaceA = Space(
            Vault(
                vaultId: "idb-a", instanceId: UUID().uuidString, name: "A",
                color: "#4f46e5", isDefault: false))
        let spaceB = Space(
            Vault(
                vaultId: "idb-b", instanceId: UUID().uuidString, name: "B",
                color: "#22b07d", isDefault: false))
        try await verifyIndexedDBRollbackEmptyStoreAndCryptoKey(spaceA, spaceB)
        try await spaceA.retire()
        try await spaceB.retire()
    }

    @MainActor
    private func verifyIndexedDBRollbackEmptyStoreAndCryptoKey(_ spaceA: Space, _ spaceB: Space) async throws {
        let origin = "https://storage-test.invalid"
        let webA = try await loadTestPage(in: spaceA, origin: origin, installShim: true)
        let webB = try await loadTestPage(in: spaceB, origin: origin, installShim: true)

        // 1. Seed existing localStorage + IndexedDB with a unique index in webA, then test rollback on conflict
        _ = try await webA.callAsyncJavaScript(
            """
            localStorage.setItem('keep', 'yes');
            await new Promise((resolve, reject) => {
              const req = indexedDB.open('usersDb', 1);
              req.onupgradeneeded = () => {
                const os = req.result.createObjectStore('users', { keyPath: 'id' });
                os.createIndex('byEmail', 'email', { unique: true });
                os.add({ id: 1, email: 'alice@example.com' });
              };
              req.onsuccess = () => { req.result.close(); resolve(); };
              req.onerror = () => reject(req.error);
            });
            return true;
            """, in: nil, contentWorld: .page)

        // Attempt to hydrate duplicate unique email — must fail cleanly and roll back without losing Alice or localStorage
        let badPayload: Object = [
            "origin": origin,
            "localStorage": ["keep": "corrupted"],
            "indexedDb": [
                [
                    "name": "usersDb",
                    "version": 1,
                    "stores": [
                        [
                            "name": "users",
                            "keyPath": "id",
                            "autoIncrement": false,
                            "indexes": [
                                ["name": "byEmail", "keyPath": "email", "unique": true, "multiEntry": false]
                            ],
                            "records": [
                                ["value": ["id": 1, "email": "dup@example.com"]],
                                ["value": ["id": 2, "email": "dup@example.com"]],
                            ],
                        ]
                    ],
                ]
            ],
        ]
        let badJSON = String(data: try JSONSerialization.data(withJSONObject: badPayload), encoding: .utf8)!
        let badRes = try await webA.callAsyncJavaScript(
            SiteStorageBridge.hydrateFunctionBody,
            arguments: ["payloadJson": badJSON],
            in: nil, contentWorld: .page) as? String
        let badObj = try JSONSerialization.jsonObject(with: Data(try XCTUnwrap(badRes).utf8)) as? Object
        XCTAssertEqual(badObj?["ok"] as? Bool, false)

        let afterRollback = try await webA.callAsyncJavaScript(
            """
            const email = await new Promise((resolve, reject) => {
              const req = indexedDB.open('usersDb', 1);
              req.onsuccess = () => {
                const db = req.result;
                const tx = db.transaction('users', 'readonly');
                const getReq = tx.objectStore('users').get(1);
                getReq.onsuccess = () => { db.close(); resolve(getReq.result?.email || 'missing'); };
                getReq.onerror = () => reject(getReq.error);
              };
              req.onerror = () => reject(req.error);
            });
            return [localStorage.getItem('keep') || 'missing', email];
            """, in: nil, contentWorld: .page) as? [String]
        XCTAssertEqual(afterRollback, ["yes", "alice@example.com"])

        // 2. Empty object store hydration succeeds
        let emptyStorePayload: Object = [
            "origin": origin,
            "localStorage": ["fresh": "1"],
            "indexedDb": [
                [
                    "name": "emptyDb",
                    "version": 1,
                    "stores": [
                        [
                            "name": "emptyStore",
                            "keyPath": "id",
                            "autoIncrement": false,
                            "indexes": [],
                            "records": [],
                        ]
                    ],
                ]
            ],
        ]
        let emptyJSON = String(data: try JSONSerialization.data(withJSONObject: emptyStorePayload), encoding: .utf8)!
        let emptyRes = try await webB.callAsyncJavaScript(
            SiteStorageBridge.hydrateFunctionBody,
            arguments: ["payloadJson": emptyJSON],
            in: nil, contentWorld: .page) as? String
        let emptyObj = try JSONSerialization.jsonObject(with: Data(try XCTUnwrap(emptyRes).utf8)) as? Object
        XCTAssertEqual(emptyObj?["ok"] as? Bool, true)

        // 3. Non-extractable CryptoKey capture + security gate + hydrate round-trip across Spaces
        let cipherB64 = try await webA.callAsyncJavaScript(
            """
            const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
            if (key.extractable !== false) throw Error('expected non-extractable key');
            if (window.__sqMirroredKey('wrong-token', key) !== undefined) throw Error('token gate failed');
            const iv = new Uint8Array([1,2,3,4,5,6,7,8,9,10,11,12]);
            const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode('hello-sync')));
            await new Promise((resolve, reject) => {
              const req = indexedDB.open('cryptoDb', 1);
              req.onupgradeneeded = () => { req.result.createObjectStore('keys'); };
              req.onsuccess = () => {
                const db = req.result;
                const tx = db.transaction('keys', 'readwrite');
                tx.objectStore('keys').put({ secret: key }, 'main');
                tx.oncomplete = () => { db.close(); resolve(); };
                tx.onerror = () => reject(tx.error);
              };
              req.onerror = () => reject(req.error);
            });
            return btoa(String.fromCharCode(...ct));
            """, in: nil, contentWorld: .page) as? String
        let ciphertext = try XCTUnwrap(cipherB64)

        let capturedStr = try await webA.callAsyncJavaScript(
            SiteStorageBridge.captureFunctionBody,
            arguments: ["expectedOrigin": origin, "bridgeToken": SiteStorageBridge.bridgeToken],
            in: nil, contentWorld: .page) as? String
        let captured = try XCTUnwrap(
            try JSONSerialization.jsonObject(with: Data(try XCTUnwrap(capturedStr).utf8)) as? Object)
        XCTAssertEqual(CookieCodec.intValue(captured["skippedRecords"]), 0)

        let hydrateRes = try await webB.callAsyncJavaScript(
            SiteStorageBridge.hydrateFunctionBody,
            arguments: ["payloadJson": try XCTUnwrap(capturedStr)],
            in: nil, contentWorld: .page) as? String
        let hydrateObj = try JSONSerialization.jsonObject(with: Data(try XCTUnwrap(hydrateRes).utf8)) as? Object
        XCTAssertEqual(hydrateObj?["ok"] as? Bool, true)

        let decrypted = try await webB.callAsyncJavaScript(
            """
            const rec = await new Promise((resolve, reject) => {
              const req = indexedDB.open('cryptoDb', 1);
              req.onsuccess = () => {
                const db = req.result;
                const tx = db.transaction('keys', 'readonly');
                const getReq = tx.objectStore('keys').get('main');
                getReq.onsuccess = () => { db.close(); resolve(getReq.result); };
                getReq.onerror = () => reject(getReq.error);
              };
              req.onerror = () => reject(req.error);
            });
            if (!rec?.secret || rec.secret.extractable !== false) throw Error('hydrated key mismatch');
            const iv = new Uint8Array([1,2,3,4,5,6,7,8,9,10,11,12]);
            const bin = atob(ciphertext);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, rec.secret, bytes);
            return new TextDecoder().decode(pt);
            """,
            arguments: ["ciphertext": ciphertext],
            in: nil, contentWorld: .page) as? String
        XCTAssertEqual(decrypted, "hello-sync")
    }

    func testSiteFileManifestRequiresExactInventory() throws {
        let origin = "https://site.invalid"
        let file: Object = [
            "origin": origin, "path": "nested/db", "size": 7, "lastModified": 1,
            "rootHash": String(repeating: "a", count: 64),
        ]
        func join(_ markers: Object, _ refs: [Object]) throws -> [Object] {
            var state: Object = ["origin": origin, "opfs": []]
            state.merge(markers) { _, new in new }
            return try SiteFile.joinedOrigins(["origins": [state], "opfsManifests": refs])
        }
        let joined = try join(["opfsFileCount": 1], [file])
        XCTAssertEqual(joined.first?["opfsComplete"] as? Bool, true)
        XCTAssertEqual((joined.first?["opfs"] as? [Object])?.first?["path"] as? String, "nested/db")
        XCTAssertNoThrow(try join(["opfsComplete": true], [file]))
        XCTAssertThrowsError(try join([:], [file]))
        XCTAssertThrowsError(try join(["opfsFileCount": 1], []))
        XCTAssertThrowsError(try join(["opfsFileCount": 0], []))
        XCTAssertThrowsError(try join(["opfsFileCount": 2], [file, file]))
        XCTAssertThrowsError(try join(["opfsFileCount": 1, "opfsComplete": true], [file]))
        XCTAssertThrowsError(try join(["opfsComplete": false], []))
        for (key, value) in ["path": "../bad", "origin": "https://other.invalid", "rootHash": "invalid"] {
            var bad = file
            bad[key] = value
            XCTAssertThrowsError(try join(["opfsComplete": true], [bad]))
        }
    }

    @MainActor
    func testSiteFilesStreamAndRollbackWithEmbeddedDaemon() async throws {
        try await withBrowsers { engine, other in
            let space = try XCTUnwrap(engine.current)
            let source = try XCTUnwrap(other.current)
            let origin = "https://files.invalid"
            let from = try await loadTestPage(in: source, origin: origin, installShim: false)
            let to = try await loadTestPage(in: space, origin: origin, installShim: false)
            _ = try await from.callAsyncJavaScript("""
                const root = await navigator.storage.getDirectory();
                const dir = await root.getDirectoryHandle("nested", { create: true });
                const file = await dir.getFileHandle("data +&", { create: true });
                const writer = await file.createWritable();
                await writer.write(new Uint8Array(1048576).fill(41));
                await writer.write(new Uint8Array([42, 43]));
                await writer.close();
                await root.getFileHandle("empty", { create: true });
                return true;
                """, in: nil, contentWorld: .page)
            let (state, files) = try await engine.siteSync.captureOrigin(origin, in: from, vaultId: space.id, engine: engine)
            XCTAssertEqual(state["opfsFileCount"] as? Int, 2)
            XCTAssertNil(state["opfsComplete"])
            XCTAssertEqual((state["opfs"] as? [Object])?.count, 0)
            XCTAssertEqual(files.map(\.size).sorted(), [0, 1048578])
            _ = try await to.callAsyncJavaScript("""
                const root = await navigator.storage.getDirectory();
                await root.getDirectoryHandle("occupied", { create: true });
                const file = await root.getFileHandle("empty", { create: true });
                const writer = await file.createWritable();
                await writer.write("original");
                await writer.close();
                localStorage.setItem("key", "before");
                return true;
                """, in: nil, contentWorld: .page)
            @MainActor
            func restore(_ refs: [SiteFile], epoch: Int) async throws -> Bool {
                let frame: Object = [
                    "vaultId": space.id, "siteKey": "files.invalid", "epoch": epoch, "nodeId": "peer",
                    "cookies": [], "origins": [state], "opfsManifests": refs.map(\.wire),
                ]
                await engine.siteSync.applyBundleUpdate(frame, engine: engine)
                let pending = try XCTUnwrap(engine.siteSync.pendingOrigins[space.id]?[origin])
                return await engine.siteSync.hydrateOrigin(pending, in: to, vaultId: space.id, origin: origin, engine: engine)
            }
            var broken = files
            let index = try XCTUnwrap(files.firstIndex { $0.size > 0 })
            broken[index].rootHash = String(repeating: "0", count: 64)
            let failed = try await restore(broken, epoch: 1)
            XCTAssertFalse(failed)
            // The first file has already been replaced when the second path hits a directory.
            let collision = SiteFile(origin: origin, path: "occupied", size: files[index].size,
                                     lastModified: 1, rootHash: files[index].rootHash)
            let rolledBack = try await restore([try XCTUnwrap(files.first { $0.size == 0 }), collision], epoch: 2)
            XCTAssertFalse(rolledBack)
            let original = try await to.callAsyncJavaScript("""
                const root = await navigator.storage.getDirectory();
                const old = await (await root.getFileHandle("empty")).getFile();
                return [await old.text(), localStorage.getItem("key")];
                """, in: nil, contentWorld: .page) as? [String]
            XCTAssertEqual(original, ["original", "before"])
            XCTAssertNotNil(engine.siteSync.pendingOrigins[space.id]?[origin])
            XCTAssertFalse(engine.siteSync.knownHeads.contains { $0["siteKey"] as? String == "files.invalid" })
            let changed = try await restore(files, epoch: 3)
            XCTAssertTrue(changed)
            let result = try await to.callAsyncJavaScript("""
                const root = await navigator.storage.getDirectory();
                const dir = await root.getDirectoryHandle("nested");
                const file = await (await dir.getFileHandle("data +&")).getFile();
                const empty = await (await root.getFileHandle("empty")).getFile();
                return [empty.size, file.size, ...new Uint8Array(await file.slice(-3).arrayBuffer())];
                """, in: nil, contentWorld: .page) as? [Int]
            XCTAssertEqual(result, [0, 1048578, 41, 42, 43])
            let (_, captured) = try await engine.siteSync.captureOrigin(origin, in: to, vaultId: space.id, engine: engine)
            XCTAssertEqual(captured.map(\.rootHash), files.map(\.rootHash))
        }
    }

    @MainActor
    func testOPFSWorkerHydrationReadBackAndRollback() async throws {
        try await withBrowsers { engine, other in
            let space = try XCTUnwrap(engine.current)
            let source = try XCTUnwrap(other.current)
            let origin = "https://worker-opfs.invalid"
            let from = try await loadTestPage(in: source, origin: origin, installShim: false)
            let to = try await loadTestPage(in: space, origin: origin, installShim: false)

            let seedWorkerJS = #"""
            const code = `
              self.onmessage = async (e) => {
                try {
                  const root = await navigator.storage.getDirectory();
                  for (const item of e.data.files) {
                    const parts = item.path.split("/");
                    let dir = root;
                    for (let i = 0; i < parts.length - 1; i++) {
                      dir = await dir.getDirectoryHandle(parts[i], { create: true });
                    }
                    const fh = await dir.getFileHandle(parts[parts.length - 1], { create: true });
                    const access = await fh.createSyncAccessHandle();
                    try {
                      access.truncate(0);
                      if (item.size > 0) {
                        const buf = new Uint8Array(item.size);
                        for (let i = 0; i < item.size; i++) {
                          buf[i] = (i * 31 + (i >> 16) + item.seed) & 255;
                        }
                        const written = access.write(buf, { at: 0 });
                        if (written !== item.size) throw Error("Short worker seed write");
                      }
                      access.flush();
                    } finally {
                      access.close();
                    }
                  }
                  self.postMessage({ ok: true });
                } catch (err) {
                  self.postMessage({ ok: false, error: String(err?.message || err) });
                }
              };
            `;
            const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
            const worker = new Worker(url);
            try {
              const reply = await new Promise((resolve, reject) => {
                worker.onmessage = (ev) => resolve(ev.data);
                worker.onerror = () => reject(Error("Seed worker failed"));
                worker.postMessage({ files });
              });
              if (!reply.ok) throw Error(reply.error);
            } finally {
              worker.terminate();
              URL.revokeObjectURL(url);
            }
            return true;
            """#

            // Seed source origin via Dedicated Web Worker (> 2.5 MiB nested, 0-byte, and small shrink target).
            let multiSize = 2_621_477
            let shrinkNewSize = 43
            let shrinkOldSize = 1_572_941
            let obsoleteSize = 31

            let sourceSpecs: [Object] = [
                ["path": "deep/nested/multi.bin", "size": multiSize, "seed": 29],
                ["path": "empty.bin", "size": 0, "seed": 0],
                ["path": "shrink.bin", "size": shrinkNewSize, "seed": 47],
            ]
            _ = try await from.callAsyncJavaScript(
                seedWorkerJS,
                arguments: ["files": sourceSpecs],
                in: nil, contentWorld: .page)

            let (state, files) = try await engine.siteSync.captureOrigin(
                origin, in: from, vaultId: space.id, engine: engine)
            XCTAssertEqual(state["opfsFileCount"] as? Int, 3)
            XCTAssertEqual(files.map(\.size).sorted(), [0, shrinkNewSize, multiSize])

            // Seed destination origin with a much larger shrink.bin, an obsolete file, a colliding directory, and localStorage.
            let destSpecs: [Object] = [
                ["path": "shrink.bin", "size": shrinkOldSize, "seed": 11],
                ["path": "obsolete.bin", "size": obsoleteSize, "seed": 13],
            ]
            _ = try await to.callAsyncJavaScript(
                seedWorkerJS,
                arguments: ["files": destSpecs],
                in: nil, contentWorld: .page)
            _ = try await to.callAsyncJavaScript(
                """
                const root = await navigator.storage.getDirectory();
                await root.getDirectoryHandle("occupied", { create: true });
                localStorage.setItem("key", "before");
                return true;
                """, in: nil, contentWorld: .page)

            // Explicitly remove createWritable in .defaultClient so hydration is guaranteed to use
            // the Dedicated Web Worker createSyncAccessHandle() path even if simulator WebKit exposes it.
            let workerPathForced = try await to.callAsyncJavaScript(
                """
                if (typeof FileSystemFileHandle !== "undefined" && FileSystemFileHandle.prototype) {
                  delete FileSystemFileHandle.prototype.createWritable;
                }
                return typeof FileSystemFileHandle === "undefined"
                  || typeof FileSystemFileHandle.prototype?.createWritable !== "function";
                """, in: nil, contentWorld: .defaultClient) as? Bool
            XCTAssertEqual(workerPathForced, true)

            @MainActor
            func restore(_ refs: [SiteFile], epoch: Int) async throws -> Bool {
                var originState = state
                originState.removeValue(forKey: "opfsFileCount")
                originState.removeValue(forKey: "opfsComplete")
                if refs.isEmpty {
                    originState["opfsComplete"] = true
                } else {
                    originState["opfsFileCount"] = refs.count
                }
                let frame: Object = [
                    "vaultId": space.id, "siteKey": "worker-opfs.invalid", "epoch": epoch, "nodeId": "peer",
                    "cookies": [], "origins": [originState], "opfsManifests": refs.map(\.wire),
                ]
                await engine.siteSync.applyBundleUpdate(frame, engine: engine)
                let pending = try XCTUnwrap(engine.siteSync.pendingOrigins[space.id]?[origin])
                return await engine.siteSync.hydrateOrigin(
                    pending, in: to, vaultId: space.id, origin: origin, engine: engine)
            }

            // 1. Rollback test: overwrite shrink.bin and create deep/nested/multi.bin, then collide with "occupied" directory.
            let shrinkRef = try XCTUnwrap(files.first { $0.path == "shrink.bin" })
            let multiRef = try XCTUnwrap(files.first { $0.path == "deep/nested/multi.bin" })
            let collision = SiteFile(
                origin: origin, path: "occupied", size: shrinkRef.size,
                lastModified: 1, rootHash: shrinkRef.rootHash)
            let rolledBack = try await restore([shrinkRef, multiRef, collision], epoch: 1)
            XCTAssertFalse(rolledBack)

            let verifyBytesJS = #"""
            const root = await navigator.storage.getDirectory();
            const verifyFile = async (filePath, expectedSize, seed) => {
              const parts = filePath.split("/");
              let dir = root;
              for (let i = 0; i < parts.length - 1; i++) {
                dir = await dir.getDirectoryHandle(parts[i]);
              }
              const file = await (await dir.getFileHandle(parts[parts.length - 1])).getFile();
              if (file.size !== expectedSize) return false;
              const bytes = new Uint8Array(await file.arrayBuffer());
              for (let i = 0; i < expectedSize; i++) {
                if (bytes[i] !== ((i * 31 + (i >> 16) + seed) & 255)) return false;
              }
              return true;
            };
            const topEntries = [];
            for await (const [name] of root.entries()) topEntries.push(name);
            topEntries.sort();
            const matches = [];
            for (const spec of expected) {
              matches.push(await verifyFile(spec.path, spec.size, spec.seed));
            }
            return {
              topEntries,
              matches,
              ls: localStorage.getItem("key") || "",
            };
            """#

            let expectedAfterRollback: [Object] = [
                ["path": "shrink.bin", "size": shrinkOldSize, "seed": 11],
                ["path": "obsolete.bin", "size": obsoleteSize, "seed": 13],
            ]
            let afterRollback = try await to.callAsyncJavaScript(
                verifyBytesJS,
                arguments: ["expected": expectedAfterRollback],
                in: nil, contentWorld: .page) as? Object
            XCTAssertEqual(afterRollback?["topEntries"] as? [String], ["obsolete.bin", "occupied", "shrink.bin"])
            XCTAssertEqual(afterRollback?["matches"] as? [Bool], [true, true])
            XCTAssertEqual(afterRollback?["ls"] as? String, "before")

            // 2. Full hydration via Worker: multi-chunk nested file, 0-byte file, shrunk overwrite, and obsolete removal.
            let hydrated = try await restore(files, epoch: 2)
            XCTAssertTrue(hydrated)

            let expectedAfterHydrate: [Object] = [
                ["path": "deep/nested/multi.bin", "size": multiSize, "seed": 29],
                ["path": "empty.bin", "size": 0, "seed": 0],
                ["path": "shrink.bin", "size": shrinkNewSize, "seed": 47],
            ]
            let afterHydrate = try await to.callAsyncJavaScript(
                verifyBytesJS,
                arguments: ["expected": expectedAfterHydrate],
                in: nil, contentWorld: .page) as? Object
            XCTAssertEqual(afterHydrate?["topEntries"] as? [String], ["deep", "empty.bin", "occupied", "shrink.bin"])
            XCTAssertEqual(afterHydrate?["matches"] as? [Bool], [true, true, true])

            // 3. Re-capture hydrated origin and verify exact content hashes match source.
            let (_, captured) = try await engine.siteSync.captureOrigin(
                origin, in: to, vaultId: space.id, engine: engine)
            XCTAssertEqual(captured.map(\.rootHash), files.map(\.rootHash))

            // 4. Verify zero leaked SyncAccessHandles by immediately writing to shrink.bin again via Worker.
            let followupSpecs: [Object] = [
                ["path": "shrink.bin", "size": 19, "seed": 77]
            ]
            _ = try await to.callAsyncJavaScript(
                seedWorkerJS,
                arguments: ["files": followupSpecs],
                in: nil, contentWorld: .page)
            let afterFollowup = try await to.callAsyncJavaScript(
                verifyBytesJS,
                arguments: ["expected": followupSpecs],
                in: nil, contentWorld: .page) as? Object
            XCTAssertEqual(afterFollowup?["matches"] as? [Bool], [true])
        }
    }

    @MainActor
    func testP2PSiteBundleAuthStorageDeletionPreserveOriginsAndFlush() async throws {
        try await withBrowsers { first, second in
            let personalOne = try XCTUnwrap(first.current)
            let code = try await first.ticket([personalOne.id])
            try await second.join(code)
            let personalTwo = try XCTUnwrap(second.current)

            // Create an isolated Work Space on Browser Two that is NOT paired with Browser One
            try await second.save(nil, name: "Work", color: "#22b07d", icon: "icon:briefcase")
            let workTwo = try XCTUnwrap(second.spaces.first { $0.id != personalTwo.id })

            let siteKey = "squishy.invalid"
            let origin = "https://squishy.invalid"
            let originURL = try XCTUnwrap(URL(string: origin + "/"))
            let futureExp = Date().timeIntervalSince1970 + 86_400

            // 1. Seed HttpOnly auth cookie + persistent cookie + localStorage + IndexedDB on Browser One
            let cookieStoreOne = try XCTUnwrap(personalOne.store?.httpCookieStore)
            let authCookie = try XCTUnwrap(
                CookieCodec.toHTTPCookie([
                    "name": "sid",
                    "value": "secret-jwt-token",
                    "domain": "squishy.invalid",
                    "path": "/",
                    "secure": true,
                    "httpOnly": true,
                    "hostOnly": true,
                    "sameSite": "lax",
                    "session": false,
                    "expirationDate": futureExp,
                ]))
            let prefCookie = try XCTUnwrap(
                CookieCodec.toHTTPCookie([
                    "name": "theme",
                    "value": "indigo",
                    "domain": ".squishy.invalid",
                    "path": "/",
                    "secure": false,
                    "httpOnly": false,
                    "hostOnly": false,
                    "sameSite": "lax",
                    "session": false,
                    "expirationDate": futureExp,
                ]))
            await cookieStoreOne.setCookie(authCookie)
            await cookieStoreOne.setCookie(prefCookie)

            let webOne = try await loadTestPage(in: personalOne, origin: origin, installShim: true)
            _ = try await webOne.callAsyncJavaScript(
                """
                localStorage.setItem('authToken', 'jwt-123');
                await new Promise((resolve, reject) => {
                  const req = indexedDB.open('sessionDb', 1);
                  req.onupgradeneeded = () => {
                    const os = req.result.createObjectStore('kv', { keyPath: 'k' });
                    os.add({ k: 'user', v: 'rhys' });
                  };
                  req.onsuccess = () => { req.result.close(); resolve(); };
                  req.onerror = () => reject(req.error);
                });
                return true;
                """, in: nil, contentWorld: .page)

            let (capturedOrigin, files) = try await first.siteSync.captureOrigin(
                origin, in: webOne, vaultId: personalOne.id, engine: first)
            XCTAssertTrue(files.isEmpty)
            let pushReply = try await first.confirmedWithReply([
                "tag": "SiteBundlePush",
                "vaultId": personalOne.id,
                "siteKey": siteKey,
                "baseEpoch": 0,
                "baseNodeId": "",
                "preserveOrigins": false,
                "cookies": [CookieCodec.toWire(authCookie), CookieCodec.toWire(prefCookie)],
                "origins": [capturedOrigin],
                "opfsManifests": [],
            ])
            first.siteSync.recordApplied(pushReply)

            // Wait for Browser Two's Personal Space to receive cookies and stage origin storage
            let cookieStoreTwo = try XCTUnwrap(personalTwo.store?.httpCookieStore)
            try await waitUntil(timeout: 15) {
                let cookies = await cookieStoreTwo.allCookies()
                let hasSid = cookies.contains { $0.name == "sid" && $0.value == "secret-jwt-token" && $0.isHTTPOnly }
                let hasTheme = cookies.contains { $0.name == "theme" && $0.value == "indigo" }
                let hasLS = second.siteSync.pendingLocalStorage(for: originURL, in: personalTwo)?.entries["authToken"] == "jwt-123"
                return hasSid && hasTheme && hasLS
            }

            // Verify Work Space on Browser Two stays 100% isolated
            let workCookies = await workTwo.store?.httpCookieStore.allCookies() ?? []
            XCTAssertTrue(workCookies.isEmpty)
            XCTAssertNil(second.siteSync.pendingLocalStorage(for: originURL, in: workTwo))

            // Hydrate localStorage (pre-load script) + IndexedDB into Browser Two's Personal WKWebView
            let stagedLS = try XCTUnwrap(second.siteSync.pendingLocalStorage(for: originURL, in: personalTwo))
            let preloadScript = try XCTUnwrap(
                SiteStorageBridge.preLoadLocalStorageScript(origin: stagedLS.origin, entries: stagedLS.entries))
            let webTwo = try await loadTestPage(
                in: personalTwo, origin: origin, installShim: true, extraScript: preloadScript)
            let pendingPayload = try XCTUnwrap(second.siteSync.pendingOrigins[personalTwo.id]?[origin])
            let hydratedChanged = await second.siteSync.hydrateOrigin(
                pendingPayload, in: webTwo, vaultId: personalTwo.id, origin: origin, engine: second)
            XCTAssertTrue(hydratedChanged)

            let readTwo = try await webTwo.callAsyncJavaScript(
                """
                const user = await new Promise((resolve, reject) => {
                  const req = indexedDB.open('sessionDb', 1);
                  req.onsuccess = () => {
                    const db = req.result;
                    const tx = db.transaction('kv', 'readonly');
                    const getReq = tx.objectStore('kv').get('user');
                    getReq.onsuccess = () => { db.close(); resolve(getReq.result?.v || 'none'); };
                    getReq.onerror = () => reject(getReq.error);
                  };
                  req.onerror = () => reject(req.error);
                });
                return [localStorage.getItem('authToken') || 'none', user];
                """, in: nil, contentWorld: .page) as? [String]
            XCTAssertEqual(readTwo, ["jwt-123", "rhys"])

            // Verify Work Space WKWebView has zero Personal storage
            let webWork = try await loadTestPage(in: workTwo, origin: origin, installShim: false)
            let readWork = try await webWork.callAsyncJavaScript(
                """
                const dbs = (await indexedDB.databases()).map(d => d.name);
                return [localStorage.getItem('authToken') || 'none', dbs.join(',')];
                """, in: nil, contentWorld: .page) as? [String]
            XCTAssertEqual(readWork, ["none", ""])

            // 2. Verify preserveOrigins: true cookie-only update rotates cookie WITHOUT erasing storage
            let scopeTwo = SiteScope(vaultId: personalTwo.id, siteKey: siteKey)
            let storageDigestBefore = try XCTUnwrap(second.siteSync.version(for: scopeTwo)?.storageDigest)
            XCTAssertFalse(storageDigestBefore.isEmpty)
            let rotatedCookie = try XCTUnwrap(
                CookieCodec.toHTTPCookie([
                    "name": "sid",
                    "value": "rotated-jwt-token",
                    "domain": "squishy.invalid",
                    "path": "/",
                    "secure": true,
                    "httpOnly": true,
                    "hostOnly": true,
                    "sameSite": "lax",
                    "session": false,
                    "expirationDate": futureExp,
                ]))
            await cookieStoreOne.setCookie(rotatedCookie)
            // personalOne has no open tabs -> flushSite uses preserveOrigins: true
            let pushedRotated = await first.flushSite(vaultId: personalOne.id, siteKey: siteKey, force: true)
            XCTAssertTrue(pushedRotated)

            try await waitUntil(timeout: 15) {
                let cookies = await cookieStoreTwo.allCookies()
                return cookies.contains { $0.name == "sid" && $0.value == "rotated-jwt-token" && $0.isHTTPOnly }
            }
            // Storage in Browser Two's Personal WebView AND in daemon bundle remains intact
            XCTAssertEqual(second.siteSync.version(for: scopeTwo)?.storageDigest, storageDigestBefore)
            let afterRotate = try await webTwo.callAsyncJavaScript(
                """
                const user = await new Promise((resolve, reject) => {
                  const req = indexedDB.open('sessionDb', 1);
                  req.onsuccess = () => {
                    const db = req.result;
                    const tx = db.transaction('kv', 'readonly');
                    const getReq = tx.objectStore('kv').get('user');
                    getReq.onsuccess = () => { db.close(); resolve(getReq.result?.v || 'none'); };
                    getReq.onerror = () => reject(getReq.error);
                  };
                  req.onerror = () => reject(req.error);
                });
                return [localStorage.getItem('authToken') || 'none', user];
                """, in: nil, contentWorld: .page) as? [String]
            XCTAssertEqual(afterRotate, ["jwt-123", "rhys"])

            // 3. Verify cooperative FlushRequest -> FlushAck handoff from Browser One to Browser Two
            let handoffCookie = try XCTUnwrap(
                CookieCodec.toHTTPCookie([
                    "name": "handoff",
                    "value": "live-42",
                    "domain": "squishy.invalid",
                    "path": "/",
                    "secure": true,
                    "httpOnly": true,
                    "hostOnly": true,
                    "sameSite": "lax",
                    "session": false,
                    "expirationDate": futureExp,
                ]))
            await cookieStoreOne.setCookie(handoffCookie)
            // Immediately ask Browser Two to activate the site BEFORE debounce fires;
            // Browser Two's daemon sends P2P flush -> Browser One handles FlushRequest -> FlushAck!
            let activateReply = try await second.activateSite(vaultId: personalTwo.id, siteKey: siteKey)
            XCTAssertEqual(activateReply["flushed"] as? Bool, true)
            try await waitUntil(timeout: 15) {
                let cookies = await cookieStoreTwo.allCookies()
                return cookies.contains { $0.name == "handoff" && $0.value == "live-42" && $0.isHTTPOnly }
            }

            // 4. Verify cookie deletion / sign-out on Browser One removes cookies on Browser Two
            for cookie in await cookieStoreOne.allCookies() {
                await cookieStoreOne.deleteCookie(cookie)
            }
            let pushedSignOut = await first.flushSite(vaultId: personalOne.id, siteKey: siteKey, force: true)
            XCTAssertTrue(pushedSignOut)

            try await waitUntil(timeout: 15) {
                let cookies = await cookieStoreTwo.allCookies()
                return cookies.filter { SiteKey.forHost(CookieCodec.bareDomain($0.domain)) == siteKey }.isEmpty
            }

            // 5. Verify host exclusion stops syncing
            first.setExcluded("excluded.invalid", true, in: personalOne)
            let excludedCookie = try XCTUnwrap(
                CookieCodec.toHTTPCookie([
                    "name": "secret",
                    "value": "local-only",
                    "domain": "excluded.invalid",
                    "path": "/",
                    "secure": true,
                    "httpOnly": true,
                    "hostOnly": true,
                    "sameSite": "lax",
                    "session": false,
                    "expirationDate": futureExp,
                ]))
            await cookieStoreOne.setCookie(excludedCookie)
            let pushedExcluded = await first.flushSite(vaultId: personalOne.id, siteKey: "excluded.invalid", force: true)
            XCTAssertFalse(pushedExcluded)
            let afterExcludedCookies = await cookieStoreTwo.allCookies()
            XCTAssertTrue(afterExcludedCookies.filter { $0.domain.contains("excluded.invalid") }.isEmpty)
        }
    }

    @MainActor
    func testBulkInitialSyncPrioritizesNavigationAndClearsPreparationState() async throws {
        let id = UUID().uuidString
        let root = URL.temporaryDirectory.appending(path: id)
        let defaults = UserDefaults(suiteName: id)!
        let engine = SyncEngine(directory: root, defaults: defaults, name: "BulkTest")
        await engine.activate()
        let cleanup: @MainActor () async -> Void = {
            await engine.suspend()
            for space in engine.spaces { try? await space.retire() }
            UserDefaults.standard.removePersistentDomain(forName: id)
            try? FileManager.default.removeItem(at: root)
        }

        do {
            let space = try XCTUnwrap(engine.spaces.first)
            let cookieStore = try XCTUnwrap(space.store?.httpCookieStore)
            let futureExp = Date().timeIntervalSince1970 + 86_400
            let totalSites = 400
            let targetSite = "site-\(totalSites - 1).invalid"
            let targetURL = try XCTUnwrap(URL(string: "https://\(targetSite)/home"))

            // Enqueue 400 sites (1,200 cookies) at once, mimicking initial pairing with a large desktop vault.
            let started = Date()
            for i in 0..<totalSites {
                let site = "site-\(i).invalid"
                let cookies: [Object] = (0..<3).map { j in
                    [
                        "name": "c\(j)",
                        "value": "val-\(i)-\(j)",
                        "domain": site,
                        "path": "/",
                        "secure": true,
                        "httpOnly": j == 0,
                        "hostOnly": true,
                        "sameSite": "lax",
                        "session": false,
                        "expirationDate": futureExp,
                    ]
                }
                engine.siteSync.enqueueBundleUpdate(
                    [
                        "tag": "SiteBundleUpdate",
                        "vaultId": space.id,
                        "siteKey": site,
                        "epoch": 1,
                        "nodeId": "desktop",
                        "cookies": cookies,
                        "origins": [],
                        "opfsManifests": [],
                    ],
                    engine: engine)
            }

            // Navigating to the LAST site in the 400-site backlog must prioritize it immediately
            // without waiting for all 399 preceding sites.
            let navStart = Date()
            await engine.siteSync.prepareNavigation(to: targetURL, in: space, engine: engine)
            let navElapsed = Date().timeIntervalSince(navStart)
            XCTAssertLessThan(navElapsed, 5.0, "Prioritized site navigation should not block behind bulk sync")

            let targetCookies = (await cookieStore.allCookies()).filter { $0.domain == targetSite }
            XCTAssertEqual(targetCookies.count, 3)
            XCTAssertFalse(
                engine.siteSync.needsPreparation(for: targetURL, in: space),
                "needsPreparation must clear after the target site finishes applying")

            // The full 400-site / 1,200-cookie drain must also finish promptly without O(N^2) stalls.
            await engine.siteSync.waitForPendingApplies()
            let totalElapsed = Date().timeIntervalSince(started)
            XCTAssertLessThan(totalElapsed, 15.0, "Bulk 400-site sync should complete quickly")
            let allCookies = await cookieStore.allCookies()
            XCTAssertGreaterThanOrEqual(allCookies.count, totalSites * 3)
        } catch {
            await cleanup()
            throw error
        }
        await cleanup()
    }

    func testDuoLayoutGeometryDetection() {
        // 1. iOS 27.1+ reserved occlusion region in top-right corner takes precedence.
        let fromReserved = DuoLayout.resolve(
            DuoLayout.Input(
                viewportSize: CGSize(width: 466, height: 678),
                safeAreaInsets: UIEdgeInsets(top: 0, left: 0, bottom: 34, right: 84),
                horizontalAdaptedSafeArea: UIEdgeInsets(top: 0, left: 2, bottom: 34, right: 84),
                verticalAdaptedSafeArea: UIEdgeInsets(top: 17, left: 0, bottom: 34, right: 84),
                occlusionRegions: [CGRect(x: 386, y: 8, width: 72, height: 156)],
                statusBarFrame: CGRect(x: 0, y: 0, width: 466, height: 2),
                modelIdentifier: "iPhone19,4"))
        XCTAssertTrue(fromReserved.hasTopRightCutout)
        XCTAssertEqual(fromReserved.source, "reservedRegions")
        XCTAssertEqual(fromReserved.topRightExclusionRect.minX, 380)
        XCTAssertEqual(fromReserved.topRightExclusionRect.maxX, 466)
        XCTAssertEqual(fromReserved.topRightExclusionRect.minY, 0)
        XCTAssertEqual(fromReserved.topRightExclusionRect.maxY, 170)
        XCTAssertFalse(fromReserved.isWideDisplay)

        // 2. Asymmetric trailing safe area on iPhone Duo (verified real simulator metrics: 466x678, right=84).
        let fromAsymmetric = DuoLayout.resolve(
            DuoLayout.Input(
                viewportSize: CGSize(width: 466, height: 678),
                safeAreaInsets: UIEdgeInsets(top: 0, left: 0, bottom: 34, right: 84),
                horizontalAdaptedSafeArea: UIEdgeInsets(top: 0, left: 2.33, bottom: 34, right: 84),
                verticalAdaptedSafeArea: UIEdgeInsets(top: 17.33, left: 0, bottom: 34, right: 84),
                occlusionRegions: [],
                statusBarFrame: CGRect(x: 0, y: 0, width: 466, height: 2),
                modelIdentifier: "iPhone19,4"))
        XCTAssertTrue(fromAsymmetric.hasTopRightCutout)
        XCTAssertEqual(fromAsymmetric.source, "asymmetricSafeArea")
        XCTAssertEqual(fromAsymmetric.topRightExclusionRect, CGRect(x: 376, y: 0, width: 90, height: 174))
        XCTAssertEqual(fromAsymmetric.topRightClearance, 90)

        // 3. Wide unfolded Duo with top-right vertical status cluster.
        let unfolded = DuoLayout.resolve(
            DuoLayout.Input(
                viewportSize: CGSize(width: 951, height: 669),
                safeAreaInsets: UIEdgeInsets(top: 0, left: 0, bottom: 20, right: 78),
                horizontalAdaptedSafeArea: nil,
                verticalAdaptedSafeArea: nil,
                occlusionRegions: [],
                statusBarFrame: CGRect(x: 878, y: 12, width: 62, height: 144),
                modelIdentifier: "iPhone19,4"))
        XCTAssertTrue(unfolded.hasTopRightCutout)
        XCTAssertTrue(unfolded.isWideDisplay)
        XCTAssertEqual(unfolded.source, "statusBarCluster")
        XCTAssertLessThanOrEqual(unfolded.topRightExclusionRect.minX, 873)

        // 4. Standard iPhone portrait (Dynamic Island at top-center) has NO top-right Duo cutout.
        let standardPortrait = DuoLayout.resolve(
            DuoLayout.Input(
                viewportSize: CGSize(width: 393, height: 852),
                safeAreaInsets: UIEdgeInsets(top: 59, left: 0, bottom: 34, right: 0),
                horizontalAdaptedSafeArea: nil,
                verticalAdaptedSafeArea: nil,
                occlusionRegions: [],
                statusBarFrame: CGRect(x: 0, y: 0, width: 393, height: 54),
                modelIdentifier: "iPhone17,1"))
        XCTAssertFalse(standardPortrait.hasTopRightCutout)
        XCTAssertEqual(standardPortrait.topRightExclusionRect, .zero)
        XCTAssertEqual(standardPortrait.source, "none")

        // 5. Standard iPhone landscape (symmetric left/right insets) has NO top-right Duo cutout.
        let standardLandscape = DuoLayout.resolve(
            DuoLayout.Input(
                viewportSize: CGSize(width: 852, height: 393),
                safeAreaInsets: UIEdgeInsets(top: 0, left: 59, bottom: 21, right: 59),
                horizontalAdaptedSafeArea: nil,
                verticalAdaptedSafeArea: nil,
                occlusionRegions: [],
                statusBarFrame: .zero,
                modelIdentifier: "iPhone17,1"))
        XCTAssertFalse(standardLandscape.hasTopRightCutout)
        XCTAssertEqual(standardLandscape.topRightExclusionRect, .zero)

        // 6. Explicit iPhone Duo hardware fallback when safeAreaInsets are stripped on outer display.
        let fallback = DuoLayout.resolve(
            DuoLayout.Input(
                viewportSize: CGSize(width: 466, height: 678),
                safeAreaInsets: .zero,
                horizontalAdaptedSafeArea: nil,
                verticalAdaptedSafeArea: nil,
                occlusionRegions: [],
                statusBarFrame: .zero,
                modelIdentifier: "iPhone19,4"))
        XCTAssertTrue(fallback.hasTopRightCutout)
        XCTAssertEqual(fallback.source, "duoHardwareFallback")
        XCTAssertEqual(fallback.topRightExclusionRect.maxX, 466)
    }

    @MainActor
    func testDuoTier1DOMAvoidanceShiftsOnlyOverlappingControlsAndKeepsFullWidthHeader() async throws {
        let config = WKWebViewConfiguration()
        config.userContentController.addUserScript(DuoAvoidanceCoordinator.makeUserScript())
        let web = WKWebView(frame: CGRect(x: 0, y: 0, width: 466, height: 678), configuration: config)
        let ready = expectation(description: "Fixture loaded")
        let observer = LoadObserver(ready)
        web.navigationDelegate = observer

        let html = """
            <!doctype html>
            <html>
            <head>
              <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
              <style>
                * { box-sizing: border-box; margin: 0; padding: 0; }
                body { width: 100%; min-height: 100vh; font-family: -apple-system, sans-serif; }
                header#site-header {
                  width: 100%;
                  height: 56px;
                  background: #111;
                  display: flex;
                  align-items: center;
                  justify-content: space-between;
                  padding: 0 12px;
                }
                #header-actions { display: flex; gap: 8px; }
                a, button { display: inline-block; padding: 8px 12px; font-size: 14px; }
                #floating-cta {
                  position: fixed;
                  top: 86px;
                  right: 10px;
                  width: 68px;
                  height: 36px;
                }
                #hero-bg { width: 100%; height: 140px; background: #223; }
                #lower-wrap { margin-top: 80px; display: flex; justify-content: flex-end; padding: 0 12px; }
              </style>
            </head>
            <body>
              <header id="site-header">
                <a id="brand-link" href="/">Squishy</a>
                <div id="header-actions">
                  <a id="login-btn" href="/login">Sign in</a>
                  <button id="menu-btn">Menu</button>
                </div>
              </header>
              <div id="hero-bg"></div>
              <button id="floating-cta">Help</button>
              <div id="lower-wrap">
                <button id="main-cta">Get Started</button>
              </div>
            </body>
            </html>
            """
        web.loadHTMLString(html, baseURL: URL(string: "https://duo-fixture.invalid/"))
        await fulfillment(of: [ready], timeout: 10)
        withExtendedLifetime(observer) {}

        func measureRects() async throws -> [String: [String: Double]] {
            let js = """
                const ids = ["site-header", "brand-link", "login-btn", "menu-btn", "floating-cta", "hero-bg", "main-cta", "dynamic-btn"];
                const out = {};
                for (const id of ids) {
                  const el = document.getElementById(id);
                  if (!el) continue;
                  const r = el.getBoundingClientRect();
                  out[id] = { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width };
                }
                return out;
                """
            let raw = try await web.callAsyncJavaScript(js, in: nil, contentWorld: .page)
            return try XCTUnwrap(raw as? [String: [String: Double]])
        }

        let before = try await measureRects()
        XCTAssertGreaterThan(try XCTUnwrap(before["menu-btn"]?["right"]), 376, "Fixture menu button starts inside cutout")
        XCTAssertGreaterThan(try XCTUnwrap(before["floating-cta"]?["right"]), 376, "Fixture floating CTA starts inside cutout")
        let initialBrandLeft = try XCTUnwrap(before["brand-link"]?["left"])
        let initialMainCtaRight = try XCTUnwrap(before["main-cta"]?["right"])

        // Activate Tier 1 camera avoidance for Duo exclusion rect (x: 376, y: 0, w: 90, h: 174).
        let duoGeometry = DuoCutoutGeometry(
            viewportSize: CGSize(width: 466, height: 678),
            safeAreaInsets: EdgeInsets(top: 0, leading: 0, bottom: 34, trailing: 84),
            topRightExclusionRect: CGRect(x: 376, y: 0, width: 90, height: 174),
            hasTopRightCutout: true,
            isWideDisplay: false,
            source: "asymmetricSafeArea")
        let coordinator = DuoAvoidanceCoordinator(
            defaults: UserDefaults(suiteName: UUID().uuidString)!,
            advisor: StubDuoAdvisor(available: false, plan: nil))
        let updateJS = coordinator.updateInvocationJS(
            for: URL(string: "https://duo-fixture.invalid/"), geometry: duoGeometry)
        _ = try await web.evaluateJavaScript(updateJS, in: nil, in: .defaultClient)

        let after = try await measureRects()
        // Header & hero backgrounds stay 100% edge-to-edge full width.
        XCTAssertEqual(try XCTUnwrap(after["site-header"]?["width"]), 466, accuracy: 1.0)
        XCTAssertEqual(try XCTUnwrap(after["hero-bg"]?["width"]), 466, accuracy: 1.0)
        // Overlapping top-right controls shifted cleanly left of x=376.
        XCTAssertLessThanOrEqual(try XCTUnwrap(after["menu-btn"]?["right"]), 372)
        XCTAssertLessThanOrEqual(try XCTUnwrap(after["login-btn"]?["right"]), 372)
        XCTAssertLessThanOrEqual(try XCTUnwrap(after["floating-cta"]?["right"]), 372)
        // Non-overlapping left brand and lower-page CTA did NOT move.
        XCTAssertEqual(try XCTUnwrap(after["brand-link"]?["left"]), initialBrandLeft, accuracy: 1.0)
        XCTAssertEqual(try XCTUnwrap(after["main-cta"]?["right"]), initialMainCtaRight, accuracy: 1.0)

        // Idempotency: re-running recomputeNow() must not drift or double-shift elements.
        let menuRightFirst = try XCTUnwrap(after["menu-btn"]?["right"])
        let floatingRightFirst = try XCTUnwrap(after["floating-cta"]?["right"])
        _ = try await web.evaluateJavaScript("window.__sqDuoAvoidance.recomputeNow();", in: nil, in: .defaultClient)
        let afterRepeat = try await measureRects()
        XCTAssertEqual(try XCTUnwrap(afterRepeat["menu-btn"]?["right"]), menuRightFirst, accuracy: 0.5)
        XCTAssertEqual(try XCTUnwrap(afterRepeat["floating-cta"]?["right"]), floatingRightFirst, accuracy: 0.5)

        // A saved plan must not shift a full-width row again when its buttons already fit.
        _ = try await web.evaluateJavaScript(
            """
            window.__sqDuoAvoidance.update({
              enabled: true, exclusion: {x: 376, y: 0, width: 90, height: 174},
              aiPlan: {keepTier1: false, adjustments: [{candidateId: 0, strategy: 'paddingRight', shiftPx: 158}]}
            });
            """, in: nil, in: .defaultClient)
        let resolved = try await measureRects()
        XCTAssertEqual(try XCTUnwrap(resolved["menu-btn"]?["right"]), menuRightFirst, accuracy: 0.5)
        XCTAssertEqual(try XCTUnwrap(resolved["floating-cta"]?["right"]), floatingRightFirst, accuracy: 0.5)

        // Once the native bar covers the camera, restore the whole width of the page.
        let covered = coordinator.updateInvocationJS(
            for: URL(string: "https://duo-fixture.invalid/"), geometry: duoGeometry, obscuredTop: 174)
        _ = try await web.evaluateJavaScript(covered, in: nil, in: .defaultClient)
        let uncoveredPage = try await measureRects()
        XCTAssertEqual(try XCTUnwrap(uncoveredPage["menu-btn"]?["right"]),
                       try XCTUnwrap(before["menu-btn"]?["right"]), accuracy: 0.5)
        XCTAssertEqual(try XCTUnwrap(uncoveredPage["floating-cta"]?["right"]),
                       try XCTUnwrap(before["floating-cta"]?["right"]), accuracy: 0.5)
        _ = try await web.evaluateJavaScript(updateJS, in: nil, in: .defaultClient)

        // MutationObserver: dynamically inserted top-right fixed button gets shifted automatically.
        _ = try await web.callAsyncJavaScript(
            """
            const b = document.createElement('button');
            b.id = 'dynamic-btn';
            b.textContent = 'New';
            b.style.cssText = 'position:fixed;top:24px;right:8px;width:54px;height:32px;';
            document.body.appendChild(b);
            return true;
            """, in: nil, contentWorld: .page)
        try await waitUntil(timeout: 3) {
            let rects = (try? await measureRects()) ?? [:]
            if let right = rects["dynamic-btn"]?["right"] {
                return right <= 372
            }
            return false
        }

        // Disabling avoidance immediately restores every shifted element to original geometry.
        coordinator.enabled = false
        let disableJS = coordinator.updateInvocationJS(
            for: URL(string: "https://duo-fixture.invalid/"), geometry: duoGeometry)
        _ = try await web.evaluateJavaScript(disableJS, in: nil, in: .defaultClient)
        let restored = try await measureRects()
        XCTAssertGreaterThan(try XCTUnwrap(restored["menu-btn"]?["right"]), 376)
        XCTAssertGreaterThan(try XCTUnwrap(restored["floating-cta"]?["right"]), 376)
    }

    @MainActor
    func testDuoFoundationModelsFallbackAndTier2Caching() async throws {
        // 1. Real FoundationModels advisor must never crash and must gracefully fall back when unavailable (e.g. simulator).
        let systemAdvisor = FoundationModelsDuoAdvisor()
        XCTAssertFalse(systemAdvisor.availabilityDescription.isEmpty)
        let sampleCandidates = [
            DuoLayoutCandidate(
                candidateId: 0, tag: "header", role: "banner", position: "sticky", display: "flex",
                x: 0, y: 0, width: 466, height: 56, parentChain: "body>header",
                isInteractive: false, interactiveChildCount: 3,
                tier1Strategy: "paddingRight", tier1ShiftPx: 92, clearedAfterTier1: true),
            DuoLayoutCandidate(
                candidateId: 1, tag: "button", role: "button", position: "fixed", display: "inline-block",
                x: 400, y: 20, width: 54, height: 36, parentChain: "body>div>button",
                isInteractive: true, interactiveChildCount: 0,
                tier1Strategy: "translateX", tier1ShiftPx: 86, clearedAfterTier1: false),
        ]
        if !systemAdvisor.isAvailable {
            let fallbackResult = await systemAdvisor.advise(
                exclusion: CGRect(x: 376, y: 0, width: 90, height: 174),
                viewportWidth: 466,
                candidates: sampleCandidates)
            XCTAssertNil(fallbackResult, "Unavailable FoundationModels must cleanly fall back to nil (Tier 1)")
        }

        // 2. Plan validation clamps out-of-range shifts, removes invalid IDs and .none entries.
        let rawPlan = DuoAvoidancePlan(
            keepTier1: false,
            adjustments: [
                DuoElementAdjustment(candidateId: 0, strategy: .paddingRight, shiftPx: 999),
                DuoElementAdjustment(candidateId: 99, strategy: .translateX, shiftPx: 50),
                DuoElementAdjustment(candidateId: 1, strategy: .none, shiftPx: 40),
            ])
        let validated = rawPlan.validated(validCandidateIDs: [0, 1])
        XCTAssertFalse(validated.keepTier1)
        XCTAssertEqual(validated.adjustments, [DuoElementAdjustment(candidateId: 0, strategy: .paddingRight, shiftPx: 160)])

        // 3. Per-origin caching and opt-out persistence.
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }

        let stub = StubDuoAdvisor(
            available: true,
            plan: DuoAvoidancePlan(
                keepTier1: false,
                adjustments: [DuoElementAdjustment(candidateId: 0, strategy: .paddingRight, shiftPx: 96)]))
        let coordinator = DuoAvoidanceCoordinator(defaults: defaults, advisor: stub)
        let origin = "https://example.org"
        let url = try XCTUnwrap(URL(string: "https://example.org/docs"))
        let excl = CGRect(x: 376, y: 0, width: 90, height: 174)

        let firstPlan = await coordinator.evaluateCandidates(
            origin: origin, viewportWidth: 466, exclusion: excl, candidates: sampleCandidates)
        XCTAssertEqual(firstPlan?.adjustments.first?.shiftPx, 96)
        XCTAssertEqual(stub.callCount, 1)
        XCTAssertEqual(coordinator.cachedOriginCount, 1)

        // Second evaluation for same origin + viewport bucket hits cache without invoking advisor again.
        let secondPlan = await coordinator.evaluateCandidates(
            origin: origin, viewportWidth: 466, exclusion: excl, candidates: sampleCandidates)
        XCTAssertEqual(secondPlan, firstPlan)
        XCTAssertEqual(stub.callCount, 1)

        // Re-initializing coordinator restores cached plan from UserDefaults.
        let reloaded = DuoAvoidanceCoordinator(defaults: defaults, advisor: stub)
        XCTAssertEqual(reloaded.cachedPlan(for: url, viewportWidth: 466), firstPlan)

        // Per-origin exclusion disables avoidance only for that origin.
        let duoGeom = DuoCutoutGeometry(
            viewportSize: CGSize(width: 466, height: 678),
            safeAreaInsets: EdgeInsets(top: 0, leading: 0, bottom: 34, trailing: 84),
            topRightExclusionRect: excl,
            hasTopRightCutout: true,
            isWideDisplay: false,
            source: "asymmetricSafeArea")
        XCTAssertTrue(reloaded.isActive(for: url, geometry: duoGeom))
        reloaded.aiAssistEnabled = false
        let disabledConfig = reloaded.configJSON(for: url, geometry: duoGeom, obscuredTop: 84)
        let disabled = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(disabledConfig.utf8)) as? [String: Any])
        XCTAssertEqual(disabled["enabled"] as? Bool, true)
        XCTAssertEqual(disabled["requestCandidates"] as? Bool, false)
        XCTAssertNil(disabled["aiPlan"], "Disabling Smart layout must also disable saved adjustments")
        let disabledPlan = await reloaded.evaluateCandidates(
            origin: origin, viewportWidth: 466, exclusion: excl, candidates: sampleCandidates)
        XCTAssertNil(disabledPlan)
        reloaded.aiAssistEnabled = true
        reloaded.setOriginExcluded(true, for: url)
        XCTAssertFalse(reloaded.isActive(for: url, geometry: duoGeom))
        XCTAssertTrue(reloaded.isActive(for: URL(string: "https://other.org/"), geometry: duoGeom))

        reloaded.clearCache()
        XCTAssertEqual(reloaded.cachedOriginCount, 0)
    }

    @MainActor
    private func loadTestPage(
        in space: Space, origin: String, installShim: Bool, extraScript: WKUserScript? = nil
    ) async throws -> WKWebView {
        let ready = expectation(description: "Loaded \(origin)")
        let observer = LoadObserver(ready)
        let config = WKWebViewConfiguration()
        config.websiteDataStore = try XCTUnwrap(space.store)
        if installShim {
            config.userContentController.addUserScript(
                WKUserScript(
                    source: SiteStorageBridge.documentStartShim,
                    injectionTime: .atDocumentStart,
                    forMainFrameOnly: true))
        }
        if let extraScript {
            config.userContentController.addUserScript(extraScript)
        }
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = observer
        view.loadHTMLString("<title>Test</title>", baseURL: try XCTUnwrap(URL(string: origin + "/")))
        await fulfillment(of: [ready], timeout: 10)
        withExtendedLifetime(observer) {}
        return view
    }

    @MainActor
    private func waitUntil(timeout: TimeInterval, condition: @escaping @MainActor () async -> Bool) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if await condition() { return }
            try await Task.sleep(for: .milliseconds(50))
        }
        XCTFail("Timed out waiting for sync condition")
    }

    @MainActor
    private func withBrowsers(_ test: (SyncEngine, SyncEngine) async throws -> Void) async throws {
        let id = UUID().uuidString
        let root = URL.temporaryDirectory.appending(path: id)
        func engine(_ name: String) -> SyncEngine {
            SyncEngine(
                directory: root.appending(path: name), defaults: UserDefaults(suiteName: id + name)!, name: name)
        }
        let first = engine("One")
        let second = engine("Two")
        await first.activate()
        await second.activate()
        let cleanup = {
            await first.suspend()
            await second.suspend()
            for suffix in ["One", "Two"] { UserDefaults.standard.removePersistentDomain(forName: id + suffix) }
            try FileManager.default.removeItem(at: root)
        }
        do {
            XCTAssertNil(first.failure)
            XCTAssertNil(second.failure)
            try await test(first, second)
        } catch {
            try await cleanup()
            throw error
        }
        try await cleanup()
    }
}

@MainActor
private final class LoadObserver: NSObject, WKNavigationDelegate {
    private let ready: XCTestExpectation
    init(_ ready: XCTestExpectation) { self.ready = ready }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { ready.fulfill() }
}

private final class StubDuoAdvisor: DuoLayoutAdvisor, @unchecked Sendable {
    let isAvailable: Bool
    var availabilityDescription: String { isAvailable ? "Stub ready" : "Stub unavailable" }
    private let plan: DuoAvoidancePlan?
    private let lock = NSLock()
    private var calls = 0

    var callCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return calls
    }

    init(available: Bool, plan: DuoAvoidancePlan?) {
        self.isAvailable = available
        self.plan = plan
    }

    func advise(
        exclusion: CGRect, viewportWidth: CGFloat, candidates: [DuoLayoutCandidate]
    ) async -> DuoAvoidancePlan? {
        lock.lock()
        calls += 1
        lock.unlock()
        return plan
    }
}
