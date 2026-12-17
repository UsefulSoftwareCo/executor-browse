// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/host_updates_mac.h"

#import <AppKit/AppKit.h>

#include <algorithm>

// Sparkle ships only in the signed outer app. Resolve its public controller
// there so Chromium helpers and unbundled builds have no load-time dependency.
@interface SPUStandardUpdaterController : NSObject
- (instancetype)initWithUpdaterDelegate:(id)delegate
                     userDriverDelegate:(id)driverDelegate;
- (IBAction)checkForUpdates:(id)sender;
@end

namespace squishy_shell {

void StartBrowserUpdates() {
  static SPUStandardUpdaterController* controller;
  NSBundle* app = NSBundle.mainBundle;
  if (controller || ![app objectForInfoDictionaryKey:@"SUFeedURL"]) {
    return;
  }

  NSURL* url = [app.privateFrameworksURL
      URLByAppendingPathComponent:@"Sparkle.framework"];
  NSBundle* framework = [NSBundle bundleWithURL:url];
  NSError* error = nil;
  if (![framework loadAndReturnError:&error]) {
    NSLog(@"Cannot load Executor Browse updates: %@", error);
    return;
  }
  Class updater = [framework classNamed:@"SPUStandardUpdaterController"];
  controller = [[updater alloc] initWithUpdaterDelegate:nil
                                    userDriverDelegate:nil];
  if (!controller) {
    NSLog(@"Cannot start Executor Browse updates");
    return;
  }

  NSMenu* menu = NSApp.mainMenu.itemArray.firstObject.submenu;
  NSMenuItem* check =
      [menu insertItemWithTitle:@"Check for Updates…"
                         action:@selector(checkForUpdates:)
                  keyEquivalent:@""
                        atIndex:std::min<NSInteger>(1, menu.numberOfItems)];
  check.target = controller;
}

}  // namespace squishy_shell
