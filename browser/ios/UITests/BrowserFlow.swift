import XCTest

final class BrowserFlow: XCTestCase {
    func testBrowseSpacesAndPairing() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchEnvironment["SQ_UI_TEST"] = "1"
        app.launch()
        let tabs = app.buttons["Tab drawer"]
        XCTAssertTrue(tabs.waitForExistence(timeout: 15))
        capture("Browser")

        for (index, address) in ["https://www.swift.org/", "https://rust-lang.org/"].enumerated() {
            if index > 0 {
                tabs.tap()
                XCTAssertTrue(app.buttons["New tab"].waitForExistence(timeout: 5))
            }
            app.buttons["New tab"].firstMatch.tap()
            let field = app.textFields["Search or enter address"]
            XCTAssertTrue(field.waitForExistence(timeout: 5))
            field.tap()
            field.typeText(address + "\n")
            let controls = app.buttons["Site controls"]
            XCTAssertTrue(controls.waitForExistence(timeout: 10))
            controls.tap()
            let add = app.buttons["Add to favorites"]
            XCTAssertTrue(add.waitForExistence(timeout: 5))
            add.tap()
            XCTAssertTrue(app.buttons["Remove favorite"].waitForExistence(timeout: 5))
            app.navigationBars.buttons["Done"].tap()
        }

        tabs.tap()
        XCTAssertTrue(app.staticTexts["Open tabs"].waitForExistence(timeout: 5))
        let heading = app.staticTexts["Open tabs"].firstMatch
        XCTAssertGreaterThanOrEqual(heading.frame.minX, app.frame.minX + 12)
        XCTAssertTrue(app.buttons["Reorder"].isHittable)
        let work = app.buttons["space.work"]
        app.buttons["drawer.add"].tap()
        let name = app.textFields["Space name"]
        XCTAssertTrue(name.waitForExistence(timeout: 5))
        name.tap()
        name.typeText("Work")
        app.navigationBars.buttons["Save"].tap()
        XCTAssertTrue(work.waitForExistence(timeout: 5))
        work.tap()
        XCTAssertTrue(app.staticTexts["No open tabs"].waitForExistence(timeout: 5))
        app.buttons["space.personal"].tap()
        XCTAssertTrue(app.buttons["Reorder"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["space.personal"].isSelected)
        XCTAssertGreaterThanOrEqual(heading.frame.minX, app.frame.minX + 12)
        capture("Drawer")
        app.buttons["Settings"].firstMatch.tap()
        let pair = app.buttons["Pair a device"].firstMatch
        XCTAssertTrue(pair.waitForExistence(timeout: 5))
        pair.tap()
        XCTAssertTrue(app.buttons["Generate pairing code"].waitForExistence(timeout: 5))
        capture("Pairing")
        XCTAssertTrue(app.buttons["Scan QR code"].exists)
        XCTAssertTrue(app.secureTextFields["Paste sq-pair: code"].exists)
    }

    private func capture(_ name: String) {
        XCTContext.runActivity(named: "Capture \(name)") { activity in
            let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            attachment.name = name
            attachment.lifetime = .keepAlways
            activity.add(attachment)
        }
    }
}
