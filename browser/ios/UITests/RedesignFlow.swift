import XCTest

final class RedesignFlow: XCTestCase {
    private func open(_ panel: String? = nil, address: String? = nil) -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchEnvironment["SQ_UI_TEST"] = "1"
        app.launchEnvironment["SQ_START_PANEL"] = panel
        app.launchEnvironment["SQ_START_URL"] = address
        app.launch()
        return app
    }

    func testReturningToOpenTabDoesNotShowSyncAlert() {
        let app = open(address: "https://resume.example.invalid/")
        let address = app.buttons["Address bar"]
        XCTAssertTrue(address.waitForExistence(timeout: 15))
        for _ in 0..<3 {
            XCUIDevice.shared.press(.home)
            XCTAssertTrue(app.wait(for: .runningBackground, timeout: 5))
            app.activate()
            XCTAssertTrue(address.waitForExistence(timeout: 5))
            XCTAssertFalse(app.alerts["Executor Browse"].exists)
            XCTAssertTrue(address.isHittable)
            XCTAssertEqual(address.value as? String, "resume.example.invalid")
        }
    }

    func testHomeHasOneSearchFieldAndCanOpenLibraryAndTabs() {
        let app = open()
        let search = app.buttons["New tab"]
        XCTAssertTrue(search.waitForExistence(timeout: 15))
        XCTAssertTrue(app.staticTexts["Executor Browse"].exists)
        XCTAssertTrue(search.isHittable)
        XCTAssertEqual(app.buttons.matching(identifier: "New tab").count, 1)
        XCTAssertFalse(app.buttons["Address bar"].exists)
        XCTAssertFalse(app.buttons["Forward"].exists)
        XCTAssertFalse(app.buttons["Back"].exists)
        let library = app.buttons["Library"]
        XCTAssertTrue(library.isHittable)
        XCTAssertTrue(app.buttons["Tab drawer"].isHittable)
        XCTAssertLessThanOrEqual(library.frame.maxX, search.frame.minX + 1)
        XCTAssertLessThanOrEqual(search.frame.maxX, app.buttons["Tab drawer"].frame.minX + 1)
        library.tap()
        XCTAssertTrue(app.navigationBars["Library"].waitForExistence(timeout: 4))
        app.navigationBars.buttons["Done"].tap()
        search.tap()
        let field = app.textFields["Search or enter address"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        field.typeText("swift")
        XCTAssertTrue(app.buttons["Search for “swift”"].waitForExistence(timeout: 4))
        app.buttons["Clear"].tap()
        XCTAssertTrue(app.buttons["Search for “swift”"].waitForNonExistence(timeout: 4))
        app.buttons["Cancel"].tap()
        app.buttons["Tab drawer"].tap()
        XCTAssertTrue(app.staticTexts["No open tabs"].waitForExistence(timeout: 4))
    }

    func testPairingRejectsMissingCodeAndLetsYouReviewOrCancel() {
        let app = open("pairing")
        let field = app.secureTextFields["Paste sq-pair: code"]
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        let join = app.buttons["Join"]
        XCTAssertFalse(join.isEnabled)
        field.tap()
        field.typeText("sq-pair:")
        XCTAssertFalse(join.isEnabled)
        field.typeText("invalid")
        XCTAssertTrue(join.isEnabled)
        join.tap()
        let alert = app.alerts["Pair with this device?"]
        XCTAssertTrue(alert.waitForExistence(timeout: 5))
        XCTAssertTrue(alert.buttons["Pair and sync"].isHittable)
        alert.buttons["Cancel"].tap()
        XCTAssertTrue(alert.waitForNonExistence(timeout: 4))
        XCTAssertTrue(field.exists)
    }

    func testCancellingSpaceRenameLeavesNameIntact() {
        let app = open("drawer")
        let edit = app.buttons["Edit Space"]
        XCTAssertTrue(edit.waitForExistence(timeout: 15))
        edit.tap()
        let name = app.textFields["Space name"]
        XCTAssertTrue(name.waitForExistence(timeout: 5))
        XCTAssertEqual(name.value as? String, "Personal")
        name.tap()
        name.typeText(" revised")
        app.navigationBars.buttons["Cancel"].tap()
        XCTAssertTrue(edit.waitForExistence(timeout: 4))
        edit.tap()
        XCTAssertTrue(name.waitForExistence(timeout: 4))
        XCTAssertEqual(name.value as? String, "Personal")
    }

    func testHomeKeepsPageAndAddressEditingReplacesIt() {
        let app = open(address: "https://one.example.invalid/")
        let address = app.buttons["Address bar"]
        XCTAssertTrue(address.waitForExistence(timeout: 15))
        XCTAssertEqual(address.value as? String, "one.example.invalid")
        app.buttons["Home"].tap()
        let resume = app.buttons["home.continue"]
        XCTAssertTrue(resume.waitForExistence(timeout: 5))
        XCTAssertFalse(address.exists)
        resume.tap()
        XCTAssertTrue(address.waitForExistence(timeout: 5))
        address.tap()
        let field = app.textFields["Search or enter address"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        XCTAssertEqual(field.value as? String, "https://one.example.invalid/")
        let share = app.buttons["Share page"]
        XCTAssertTrue(share.waitForExistence(timeout: 4))
        XCTAssertGreaterThan(share.frame.midY, app.frame.height * 0.25)
        XCTAssertLessThan(share.frame.midY, field.frame.minY)
        field.typeText("https://two.example.invalid/\n")
        XCTAssertTrue(address.waitForExistence(timeout: 5))
        XCTAssertEqual(address.value as? String, "two.example.invalid")
        XCTAssertEqual(app.buttons["Tab drawer"].value as? String, "1 open in Personal")
    }

    func testLibraryCanFindAndOpenANewFavorite() {
        let app = open("site", address: "https://library.example.invalid/")
        let save = app.buttons["Add to favorites"]
        XCTAssertTrue(save.waitForExistence(timeout: 15))
        save.tap()
        XCTAssertTrue(app.buttons["Remove favorite"].waitForExistence(timeout: 4))
        app.buttons["Library"].firstMatch.tap()
        XCTAssertTrue(app.navigationBars["Library"].waitForExistence(timeout: 5))
        let search = app.searchFields.firstMatch
        XCTAssertTrue(search.waitForExistence(timeout: 4))
        search.tap()
        search.typeText("other.site")
        XCTAssertTrue(app.staticTexts["No Results for “other.site”"].waitForExistence(timeout: 5))
        search.buttons.firstMatch.tap()
        search.typeText("library")
        let saved = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "library.example.invalid"))
            .firstMatch
        XCTAssertTrue(saved.waitForExistence(timeout: 4))
        saved.tap()
        XCTAssertTrue(app.buttons["Address bar"].waitForExistence(timeout: 6))
        XCTAssertEqual(app.buttons["Tab drawer"].value as? String, "2 open in Personal")
    }

    func testSwipeOnTabRevealsCloseWhileHeadingSwitchesSpaces() {
        let app = open("drawer", address: "https://close.example.invalid/")
        let add = app.buttons["drawer.add"]
        XCTAssertTrue(add.waitForExistence(timeout: 15))
        add.tap()
        let name = app.textFields["Space name"]
        XCTAssertTrue(name.waitForExistence(timeout: 5))
        name.tap()
        name.typeText("Work")
        app.navigationBars.buttons["Save"].tap()
        let work = app.buttons["space.work"]
        let personal = app.buttons["space.personal"]
        XCTAssertTrue(work.waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["No open tabs"].waitForExistence(timeout: 5))
        XCTAssertTrue(work.isSelected)
        app.staticTexts["Open tabs"].swipeRight()
        let row = app.buttons.matching(
            NSPredicate(
                format: "label CONTAINS %@ AND NOT (label BEGINSWITH 'Close ')", "close.example.invalid")
        ).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        XCTAssertTrue(personal.isSelected)
        row.swipeLeft()
        let close = app.buttons["Close"]
        XCTAssertTrue(close.waitForExistence(timeout: 4))
        XCTAssertTrue(personal.isSelected)
        close.tap()
        XCTAssertTrue(app.staticTexts["No open tabs"].waitForExistence(timeout: 4))
        XCTAssertTrue(personal.isSelected)
        XCTAssertFalse(row.exists)
    }

    func testSwipeAddressToCreateAndSwitchTabs() {
        let app = open(address: "https://first.example.invalid/")
        let bar = app.buttons["Address bar"]
        XCTAssertTrue(bar.waitForExistence(timeout: 15))
        XCTAssertTrue(app.buttons["Site controls"].isHittable)
        XCTAssertTrue(app.buttons["Reload"].isHittable)
        let menu = app.buttons["Site controls"].frame
        let reload = app.buttons["Reload"].frame
        XCTAssertEqual(bar.frame.midX, (menu.midX + reload.midX) / 2, accuracy: 1)
        XCTAssertGreaterThanOrEqual(bar.frame.minX, menu.maxX - 1)
        XCTAssertLessThanOrEqual(bar.frame.maxX, reload.minX + 1)
        bar.swipeLeft()
        let field = app.textFields["Search or enter address"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        XCTAssertGreaterThan(field.frame.midY, app.frame.height * 0.36)
        XCTAssertTrue(app.staticTexts["Switch to tab"].exists)
        XCTAssertFalse(app.buttons["Clear"].exists)
        field.typeText("https://last.example.invalid/\n")
        XCTAssertTrue(bar.waitForExistence(timeout: 5))
        XCTAssertEqual(bar.value as? String, "last.example.invalid")
        XCTAssertEqual(app.buttons["Tab drawer"].value as? String, "2 open in Personal")
        bar.swipeRight()
        XCTAssertEqual(app.buttons["Address bar"].value as? String, "first.example.invalid")
        app.buttons["Address bar"].swipeLeft()
        XCTAssertEqual(app.buttons["Address bar"].value as? String, "last.example.invalid")
    }
}
