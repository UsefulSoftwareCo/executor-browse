// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/executor/agent_tabs/agent_tab.h"

#include <utility>

#include "base/functional/bind.h"
#include "base/no_destructor.h"
#include "content/public/browser/web_contents.h"

namespace executor {

namespace {

// How long after an agent's last action a borrowed tab still counts as used.
constexpr base::TimeDelta kBorrowedFor = base::Minutes(1);

using ChangedCallbacks =
    base::RepeatingCallbackList<void(content::WebContents*)>;

ChangedCallbacks& Callbacks() {
  static base::NoDestructor<ChangedCallbacks> callbacks;
  return *callbacks;
}

}  // namespace

AgentTab::AgentTab(content::WebContents* contents)
    : content::WebContentsUserData<AgentTab>(*contents),
      content::WebContentsObserver(contents),
      seen_(contents->GetVisibility() == content::Visibility::VISIBLE) {}

AgentTab::~AgentTab() = default;

// static
AgentTab::Kind AgentTab::KindOf(const content::WebContents* contents) {
  const AgentTab* tab = contents ? FromWebContents(contents) : nullptr;
  return tab ? tab->kind_ : Kind::kNone;
}

// static
void AgentTab::MarkOpened(content::WebContents* contents) {
  CreateForWebContents(contents);
  AgentTab* tab = FromWebContents(contents);
  tab->release_timer_.Stop();
  tab->SetKind(Kind::kOpened);
}

// static
bool AgentTab::IsUnseen(const content::WebContents* contents) {
  const AgentTab* tab = contents ? FromWebContents(contents) : nullptr;
  return tab && tab->kind_ == Kind::kOpened && !tab->seen_;
}

// static
void AgentTab::NoteAction(content::WebContents* contents) {
  CreateForWebContents(contents);
  AgentTab* tab = FromWebContents(contents);
  tab->last_action_ = base::TimeTicks::Now();
  if (tab->kind_ == Kind::kOpened) {
    return;
  }
  // The timer goes with `tab`, so it can't outlive it.
  tab->release_timer_.Start(FROM_HERE, kBorrowedFor,
                            base::BindOnce(&AgentTab::SetKind,
                                           base::Unretained(tab), Kind::kNone));
  tab->SetKind(Kind::kBorrowed);
}

// static
base::TimeTicks AgentTab::LastActionTime(const content::WebContents* contents) {
  const AgentTab* tab = contents ? FromWebContents(contents) : nullptr;
  return tab ? tab->last_action_ : base::TimeTicks();
}

// static
void AgentTab::Transfer(const content::WebContents* from,
                        content::WebContents* to) {
  switch (to ? KindOf(from) : Kind::kNone) {
    case Kind::kNone:
      break;
    case Kind::kOpened:
      MarkOpened(to);
      FromWebContents(to)->seen_ |= !IsUnseen(from);
      break;
    case Kind::kBorrowed:
      NoteAction(to);
      break;
  }
}

// static
base::CallbackListSubscription AgentTab::AddChangedCallback(
    ChangedCallback callback) {
  return Callbacks().Add(std::move(callback));
}

void AgentTab::OnVisibilityChanged(content::Visibility visibility) {
  seen_ |= visibility == content::Visibility::VISIBLE;
}

void AgentTab::SetKind(Kind kind) {
  if (kind_ != kind) {
    kind_ = kind;
    Callbacks().Notify(&GetWebContents());
  }
}

WEB_CONTENTS_USER_DATA_KEY_IMPL(AgentTab);

}  // namespace executor
