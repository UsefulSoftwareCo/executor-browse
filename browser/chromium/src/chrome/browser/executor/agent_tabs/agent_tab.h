// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_EXECUTOR_AGENT_TABS_AGENT_TAB_H_
#define CHROME_BROWSER_EXECUTOR_AGENT_TABS_AGENT_TAB_H_

#include "base/callback_list.h"
#include "base/functional/callback.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "content/public/browser/web_contents_observer.h"
#include "content/public/browser/web_contents_user_data.h"

namespace executor {

// What agents have to do with a tab, for the shell's Agents section. Set by
// the daemon's tab commands (squishy_sync/sync_commands.cc). Those carry no
// session, so a tab an agent opened stays the agent's until it closes, and
// one it borrows from the person is released once its commands stop.
//
// Separate from AgentRegistry, whose sessions also change how a tab behaves.
class AgentTab : public content::WebContentsUserData<AgentTab>,
                 public content::WebContentsObserver {
 public:
  enum class Kind { kNone, kOpened, kBorrowed };

  // The session restore extra data key of a tab an agent opened.
  static constexpr char kSessionKey[] = "executor_agent_tab";

  AgentTab(const AgentTab&) = delete;
  AgentTab& operator=(const AgentTab&) = delete;
  ~AgentTab() override;

  static Kind KindOf(const content::WebContents* contents);

  // An agent opened `contents`' tab, or a page of an agent's tab did.
  static void MarkOpened(content::WebContents* contents);

  // Whether an agent opened `contents` and it has never been in front.
  static bool IsUnseen(const content::WebContents* contents);

  // An agent's command acts on `contents`, such as a click, which borrows a tab
  // of the person's. Commands that only read a page don't count.
  static void NoteAction(content::WebContents* contents);

  // When an agent last acted on `contents`; null if none has.
  static base::TimeTicks LastActionTime(const content::WebContents* contents);

  // `to` takes the place of `from`: a discarded page, or one moved to another
  // Space.
  static void Transfer(const content::WebContents* from,
                       content::WebContents* to);

  // Runs after KindOf() changed for a tab.
  using ChangedCallback = base::RepeatingCallback<void(content::WebContents*)>;
  static base::CallbackListSubscription AddChangedCallback(
      ChangedCallback callback);

 private:
  friend class content::WebContentsUserData<AgentTab>;
  explicit AgentTab(content::WebContents* contents);

  // content::WebContentsObserver:
  void OnVisibilityChanged(content::Visibility visibility) override;

  void SetKind(Kind kind);

  Kind kind_ = Kind::kNone;
  bool seen_;
  base::TimeTicks last_action_;
  base::OneShotTimer release_timer_;

  WEB_CONTENTS_USER_DATA_KEY_DECL();
};

}  // namespace executor

#endif  // CHROME_BROWSER_EXECUTOR_AGENT_TABS_AGENT_TAB_H_
