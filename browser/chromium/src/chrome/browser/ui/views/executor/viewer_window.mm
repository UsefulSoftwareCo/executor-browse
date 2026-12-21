// Copyright 2026 The Executor Browser Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/executor/viewer_window.h"

#import <AppKit/AppKit.h>

#include <map>
#include <memory>
#include <optional>
#include <string>
#include <utility>

#include "base/apple/foundation_util.h"
#include "base/callback_list.h"
#include "base/command_line.h"
#include "base/functional/bind.h"
#include "base/location.h"
#include "base/logging.h"
#include "base/memory/raw_ptr.h"
#include "base/no_destructor.h"
#include "base/task/sequenced_task_runner.h"
#include "chrome/browser/executor/agent_registry.h"
#include "chrome/browser/executor/context_partition.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/create_browser_window.h"
#include "chrome/browser/ui/tabs/tab_model.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/tabs/tab_strip_model_observer.h"
#include "chrome/common/chrome_paths_internal.h"
#import "components/remote_cocoa/app_shim/native_widget_mac_nswindow.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/web_contents.h"
#include "ui/base/base_window.h"
#include "ui/display/display.h"
#include "ui/display/screen.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/size.h"
#include "ui/gfx/native_ui_types.h"

namespace executor {

namespace {

// Also read, as a literal, by NativeWidgetNSWindowBridge::InitWindow() and
// SetVisibilityState() (components/remote_cocoa cannot depend on //chrome)
// and by ChromeBrowserMainPartsMac::PreCreateThreads().
constexpr char kViewerWindowsSwitch[] = "executor-viewer-windows";

// Not a web app's name (web_app::GetAppIdFromApplicationName() finds no app
// id in it), so the window gets no app controller and no app toolbar.
constexpr char kViewerAppName[] = "executor-viewer";

constexpr char kDefaultTitle[] = "Executor Browse";

constexpr gfx::Size kDefaultSize(1280, 860);
constexpr gfx::Size kMinimumSize(320, 240);

// By window id; defined below the class they manage.
void EraseViewer(int window_id);
void CloseViewer(int window_id);

// One viewer window: the browser window, the one tab it may hold and the
// context that tab is pinned to.
class ViewerWindow : public TabStripModelObserver {
 public:
  ViewerWindow(BrowserWindowInterface* browser,
               tabs::TabHandle tab,
               std::string context_id)
      : browser_(browser),
        window_id_(browser->GetSessionID().id()),
        tab_(tab),
        context_id_(std::move(context_id)) {
    browser_->GetTabStripModel()->AddObserver(this);
    did_close_subscription_ =
        browser_->RegisterBrowserDidClose(base::BindRepeating(
            &ViewerWindow::OnBrowserDidClose, base::Unretained(this)));
  }
  ViewerWindow(const ViewerWindow&) = delete;
  ViewerWindow& operator=(const ViewerWindow&) = delete;
  ~ViewerWindow() override = default;

  // Null once the window has closed.
  BrowserWindowInterface* browser() const { return browser_; }
  tabs::TabHandle tab() const { return tab_; }

  // TabStripModelObserver:
  void OnTabStripModelChanged(
      TabStripModel* tab_strip_model,
      const TabStripModelChange& change,
      const TabStripSelectionChange& selection) override {
    bool allowed = true;
    if (change.type() == TabStripModelChange::kInserted) {
      for (const auto& inserted : change.GetInsert()->contents) {
        allowed = allowed && inserted.tab &&
                  inserted.tab->GetHandle() == tab_ &&
                  IsInContext(inserted.contents);
      }
    } else if (change.type() == TabStripModelChange::kReplaced) {
      allowed = IsInContext(change.GetReplace()->new_contents);
    }
    if (!allowed) {
      Reject();
    }
  }

 private:
  bool IsInContext(content::WebContents* contents) const {
    return contents && GetContextIdForWebContents(contents) == context_id_;
  }

  // Something other than the presented tab got into the window. Nothing in
  // the browser does that today; if it ever happens, the person must not see
  // it. Hidden now, and closed from a task because the tab strip cannot be
  // changed while it notifies its observers.
  void Reject() {
    if (!browser_ || rejected_) {
      return;
    }
    rejected_ = true;
    LOG(ERROR) << "Closing viewer window " << window_id_
               << ": it received a tab that is not the one presented";
    browser_->GetWindow()->Hide();
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&CloseViewer, window_id_));
  }

  void OnBrowserDidClose(BrowserWindowInterface* browser) {
    browser_ = nullptr;
    // Not erased here: that would destroy the subscription that is running
    // this callback.
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&EraseViewer, window_id_));
  }

  raw_ptr<BrowserWindowInterface> browser_;
  const int window_id_;
  const tabs::TabHandle tab_;
  const std::string context_id_;
  bool rejected_ = false;
  base::CallbackListSubscription did_close_subscription_;
};

// Viewer windows by window id. An entry is erased after its window closed.
std::map<int, std::unique_ptr<ViewerWindow>>& Viewers() {
  static base::NoDestructor<std::map<int, std::unique_ptr<ViewerWindow>>>
      viewers;
  return *viewers;
}

void EraseViewer(int window_id) {
  Viewers().erase(window_id);
}

void CloseViewer(int window_id) {
  auto it = Viewers().find(window_id);
  if (it == Viewers().end() || !it->second->browser()) {
    return;
  }
  it->second->browser()->GetWindow()->Close();
}

// The viewer window that shows `tab`, if it is presented.
ViewerWindow* FindViewerOf(tabs::TabInterface* tab) {
  BrowserWindowInterface* browser = tab->GetBrowserWindowInterface();
  if (!browser) {
    return nullptr;
  }
  for (const auto& [window_id, viewer] : Viewers()) {
    if (viewer->browser() == browser && viewer->tab() == tab->GetHandle()) {
      return viewer.get();
    }
  }
  return nullptr;
}

gfx::Rect ViewerBounds(const ViewerWindowRequest& request) {
  const gfx::Rect work_area =
      display::Screen::Get()->GetPrimaryDisplay().work_area();
  gfx::Size size(request.width.value_or(kDefaultSize.width()),
                 request.height.value_or(kDefaultSize.height()));
  size.SetToMax(kMinimumSize);
  if (!work_area.IsEmpty()) {
    size.SetToMin(work_area.size());
  }
  gfx::Rect bounds = work_area;
  bounds.ClampToCenteredSize(size);
  if (bounds.IsEmpty()) {
    bounds = gfx::Rect(size);
  }
  return bounds;
}

// Takes the window of `browser` out of the off-screen state every window of
// a viewer process starts in, so that showing it shows it. False when the
// window is not one this can be done for.
bool PutOnScreen(BrowserWindowInterface* browser, const gfx::Rect& bounds) {
  NativeWidgetMacNSWindow* window =
      base::apple::ObjCCast<NativeWidgetMacNSWindow>(
          browser->GetWindow()->GetNativeWindow().GetNativeNSWindow());
  if (!window) {
    return false;
  }
  [window setIsHeadless:NO];
  // While it was off screen the window only recorded the frame it was given.
  // Give it to the real window.
  browser->GetWindow()->SetBounds(bounds);
  return true;
}

void Activate(BrowserWindowInterface* browser) {
  ui::BaseWindow* window = browser->GetWindow();
  if (window->IsMinimized()) {
    window->Restore();
  }
  window->Show();
  window->Activate();
}

}  // namespace

const char kViewerWindowsDisabledMessage[] =
    "Viewer windows need a browser started with --executor-viewer-windows, "
    "without --headless and with its own --user-data-dir";

bool ViewerWindowsRequested() {
  return base::CommandLine::ForCurrentProcess()->HasSwitch(
      kViewerWindowsSwitch);
}

bool ViewerWindowsEnabled() {
  static const bool enabled = [] {
    const base::CommandLine* command_line =
        base::CommandLine::ForCurrentProcess();
    if (!command_line->HasSwitch(kViewerWindowsSwitch)) {
      return false;
    }
    if (command_line->HasSwitch("headless")) {
      LOG(WARNING) << "--" << kViewerWindowsSwitch
                   << " shows no window with --headless";
      return false;
    }
    if (chrome::IsUsingDefaultDataDirectory() != std::optional<bool>(false)) {
      LOG(WARNING) << "--" << kViewerWindowsSwitch
                   << " shows no window without a non-default "
                      "--user-data-dir";
      return false;
    }
    return true;
  }();
  return enabled;
}

base::expected<void, std::string> CheckViewerTab(tabs::TabInterface* tab,
                                                 const std::string& context_id,
                                                 const void* owner) {
  const AgentRegistry& registry = AgentRegistry::Get();
  const AgentTabEntry* entry = registry.FindTab(tab->GetHandle());
  if (!entry || entry->kind != AgentTabKind::kOpened ||
      registry.OwnerOf(tab->GetHandle()) != owner) {
    return base::unexpected(std::string(
        "Only a tab this client opened with createTab can be presented"));
  }
  if (GetContextIdForWebContents(tab->GetContents()) != context_id) {
    return base::unexpected(
        std::string("The tab is not pinned to this contextId"));
  }
  BrowserWindowInterface* browser = tab->GetBrowserWindowInterface();
  if (!browser || !browser->GetTabStripModel() ||
      browser->IsDeleteScheduled()) {
    return base::unexpected(std::string("The tab is not in a window"));
  }
  if (!browser->GetProfile()->IsRegularProfile()) {
    return base::unexpected(std::string(
        "Tabs of incognito or guest windows cannot be presented"));
  }
  return base::ok();
}

base::expected<int, std::string> PresentTabInViewerWindow(
    tabs::TabInterface* tab,
    ViewerWindowRequest request) {
  if (ViewerWindow* viewer = FindViewerOf(tab)) {
    Activate(viewer->browser());
    return viewer->browser()->GetSessionID().id();
  }

  BrowserWindowInterface* source = tab->GetBrowserWindowInterface();
  TabStripModel* source_tabs = source->GetTabStripModel();
  const int index = source_tabs->GetIndexOfTab(tab);
  if (index == TabStripModel::kNoTab) {
    return base::unexpected(std::string("The tab is not in a window"));
  }
  Profile* profile = source->GetProfile();
  // CreateBrowserWindow() CHECKs this. It fails during shutdown and for a
  // profile that is being deleted.
  if (GetBrowserWindowCreationStatusForProfile(*profile) !=
      BrowserWindowInterface::CreationStatus::kOk) {
    return base::unexpected(std::string("Cannot open a window now"));
  }

  const gfx::Rect bounds = ViewerBounds(request);
  // An app popup from a trusted source: a native title bar and the page, with
  // no tab strip, no toolbar and no location bar.
  BrowserWindowCreateParams params =
      BrowserWindowCreateParams::CreateForAppPopup(
          kViewerAppName, /*trusted_source=*/true, bounds, profile,
          /*user_gesture=*/false);
  // With no address bar the title is all that says what the window is, so
  // the page does not get to write it.
  params.user_title = request.title.empty() ? kDefaultTitle : request.title;
  // A page in fullscreen would cover that title too.
  params.can_fullscreen = false;
  params.omit_from_session_restore = true;
  params.should_trigger_session_restore = false;
  BrowserWindowInterface* browser = CreateBrowserWindow(std::move(params));
  if (!browser || !browser->GetTabStripModel() || !browser->GetWindow()) {
    return base::unexpected(std::string("Failed to create a viewer window"));
  }
  if (!PutOnScreen(browser, bounds)) {
    browser->GetWindow()->Close();
    return base::unexpected(std::string("Failed to create a viewer window"));
  }

  const int window_id = browser->GetSessionID().id();
  // Watches the window's tab strip from before its tab arrives.
  Viewers()[window_id] = std::make_unique<ViewerWindow>(
      browser, tab->GetHandle(), std::move(request.context_id));

  // The tab keeps its WebContents, so its targetId, its DevTools sessions,
  // its agent tag and its StoragePartition stay as they are.
  std::unique_ptr<tabs::TabModel> detached =
      source_tabs->DetachTabAtForInsertion(index);
  browser->GetTabStripModel()->AppendTab(std::move(detached),
                                         /*foreground=*/true);
  Activate(browser);
  return window_id;
}

}  // namespace executor
