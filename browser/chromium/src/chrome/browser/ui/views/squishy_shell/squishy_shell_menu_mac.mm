// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#import <AppKit/AppKit.h>

#include "base/apple/foundation_util.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/squishy_shell/shell_assets.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_host_controller.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_shell_host.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_shell_main_extra_parts.h"
#include "chrome/browser/ui/views/squishy_shell/window_input_bridge.h"

namespace {

// The shell of the key (or main) window, if it is a shell window.
squishy_shell::SquishyShellHost* FrontHost() {
  NSWindow* window = NSApp.keyWindow ?: NSApp.mainWindow;
  if (!window) {
    return nullptr;
  }
  BrowserView* view =
      BrowserView::GetBrowserViewForNativeWindow(gfx::NativeWindow(window));
  return view
             ? squishy_shell::SquishyShellHost::FromBrowser(view->browser())
             : nullptr;
}

}  // namespace

// The recovery rail in the menu bar: works whatever state the shell's own UI
// is in.
@interface SquishyShellMenuTarget : NSObject <NSMenuItemValidation>
- (void)reloadShell:(id)sender;
- (void)recoverStock:(id)sender;
- (void)stopHosting:(id)sender;
- (void)toggleStockChrome:(id)sender;
- (void)toggleOsMode:(id)sender;
@end

@implementation SquishyShellMenuTarget

- (void)reloadShell:(id)sender {
  if (squishy_shell::SquishyShellHost* host = FrontHost()) {
    host->ReloadShell();
  }
}

- (void)recoverStock:(id)sender {
  if (auto* host = FrontHost()) {
    host->RecoverStock();
  }
}

- (void)stopHosting:(id)sender {
  if (auto* controller = squishy_shell::SquishyHostController::Get()) {
    controller->Stop();
  }
}

- (void)toggleStockChrome:(id)sender {
  if (squishy_shell::SquishyShellHost* host = FrontHost()) {
    host->SetShellUiActive(!host->IsShellUiActive());
  }
}

// The way out of OS Mode even when the shell's own UI is broken: its key
// equivalent works with the menu bar hidden.
- (void)toggleOsMode:(id)sender {
  if (squishy_shell::SquishyShellHost* host = FrontHost();
      host && host->IsShellUiActive()) {
    squishy_shell::WindowInputBridge& window = host->window_input();
    window.SetOsMode(!window.IsOsMode());
  }
}

- (BOOL)validateMenuItem:(NSMenuItem*)item {
  squishy_shell::SquishyShellHost* host = FrontHost();
  if (item.action == @selector(stopHosting:)) {
    auto* controller = squishy_shell::SquishyHostController::Get();
    return controller && controller->enabled();
  }
  if (item.action == @selector(recoverStock:)) {
    return host && !squishy_shell::ShellAssets::Get().bundled.empty();
  }
  if (item.action == @selector(toggleStockChrome:)) {
    item.state = host && !host->IsShellUiActive() ? NSControlStateValueOn
                                                  : NSControlStateValueOff;
  }
  if (item.action == @selector(toggleOsMode:)) {
    item.state = host && host->window_input().IsOsMode()
                     ? NSControlStateValueOn
                     : NSControlStateValueOff;
    return host && host->IsShellUiActive();
  }
  return host != nullptr;
}

@end

namespace {

// The app menu reads Squishy Browser: its title and the product name in its
// items (About, Hide, Quit, ...).
void BrandAppMenu(NSMenu* main_menu) {
  NSMenuItem* app_item =
      main_menu.numberOfItems > 0 ? [main_menu itemAtIndex:0] : nil;
  NSMenu* app_menu = app_item.submenu;
  if (!app_menu) {
    return;
  }
  NSString* product = base::apple::ObjCCast<NSString>([NSBundle.mainBundle
      objectForInfoDictionaryKey:@"CFBundleName"]);
  app_item.title = @"Squishy Browser";
  app_menu.title = @"Squishy Browser";
  if (product.length == 0 || [product isEqualToString:@"Squishy Browser"]) {
    return;
  }
  for (NSMenuItem* item in app_menu.itemArray) {
    if ([item.title containsString:product]) {
      item.title = [item.title stringByReplacingOccurrencesOfString:product
                                                         withString:@"Squishy Browser"];
    }
  }
}

}  // namespace

namespace squishy_shell {

void InstallSquishyShellMenu() {
  static SquishyShellMenuTarget* target =
      [[SquishyShellMenuTarget alloc] init];
  NSMenu* main_menu = NSApp.mainMenu;
  if (!main_menu) {
    return;
  }
  // Once: the shell's own menu is the one titled Squishy after the app menu.
  for (NSInteger i = 1; i < main_menu.numberOfItems; ++i) {
    if ([[main_menu itemAtIndex:i].title isEqualToString:@"Squishy"]) {
      return;
    }
  }
  BrandAppMenu(main_menu);
  NSMenu* menu = [[NSMenu alloc] initWithTitle:@"Squishy"];
  NSMenuItem* reload = [[NSMenuItem alloc] initWithTitle:@"Reload Shell"
                                                  action:@selector(reloadShell:)
                                           keyEquivalent:@"r"];
  reload.keyEquivalentModifierMask = NSEventModifierFlagCommand |
                                     NSEventModifierFlagOption |
                                     NSEventModifierFlagShift;
  reload.target = target;
  [menu addItem:reload];
  [menu addItemWithTitle:@"Recover Stock Shell UI"
                  action:@selector(recoverStock:)
           keyEquivalent:@""]
      .target = target;
  [menu addItemWithTitle:@"Stop Hosting"
                  action:@selector(stopHosting:)
           keyEquivalent:@""]
      .target = target;
  NSMenuItem* toggle =
      [[NSMenuItem alloc] initWithTitle:@"Toggle Stock Chrome"
                                 action:@selector(toggleStockChrome:)
                          keyEquivalent:@""];
  toggle.target = target;
  [menu addItem:toggle];
  NSMenuItem* os_mode = [[NSMenuItem alloc] initWithTitle:@"Toggle OS Mode"
                                                  action:@selector(toggleOsMode:)
                                           keyEquivalent:@"m"];
  os_mode.keyEquivalentModifierMask = NSEventModifierFlagCommand |
                                      NSEventModifierFlagOption |
                                      NSEventModifierFlagShift;
  os_mode.target = target;
  [menu addItem:os_mode];

  NSMenuItem* item = [[NSMenuItem alloc] initWithTitle:@"Squishy"
                                                action:nil
                                         keyEquivalent:@""];
  item.submenu = menu;
  // Before Window and Help, like an app menu of its own.
  const NSInteger index = std::max<NSInteger>(0, main_menu.numberOfItems - 2);
  [main_menu insertItem:item atIndex:index];
}

}  // namespace squishy_shell
