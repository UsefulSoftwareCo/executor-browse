// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/executor/squishy_sync/extension_prompts.h"

#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "base/containers/fixed_flat_set.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/memory/weak_ptr.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/sequenced_task_runner.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "chrome/common/chrome_isolated_world_ids.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/render_widget_host.h"
#include "content/public/browser/render_widget_host_view.h"
#include "content/public/browser/weak_document_ptr.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_observer.h"
#include "extensions/browser/extension_registry.h"
#include "extensions/common/constants.h"
#include "extensions/common/extension.h"
#include "third_party/blink/public/common/input/web_input_event.h"
#include "third_party/blink/public/common/input/web_mouse_event.h"
#include "ui/gfx/geometry/point_f.h"
#include "ui/gfx/geometry/size.h"
#include "url/gurl.h"
#include "url/origin.h"

namespace squishy_sync {

namespace {

using CommandResult = base::expected<base::Value, std::string>;

// 1Password, its beta and its nightly build.
constexpr auto kPasswordManagers = base::MakeFixedFlatSet<std::string_view>({
    "aeblfdkhhhdcdjpifhhbdiojplfjncoa",
    "khgocmkkpikpnmmkgmdnfckapcdkgfaf",
    "gejiddohjgogedgjnonbofjigllpkmbf",
});

constexpr int kMaxPrompts = 8;
// A password manager ignores a click on a prompt that only just came up, and
// a tab out of sight needs a moment to draw.
constexpr base::TimeDelta kDrawFirst = base::Milliseconds(600);
// How often, and how long, to look whether a pressed prompt has gone.
constexpr base::TimeDelta kLookAgain = base::Milliseconds(200);
constexpr base::TimeDelta kGoneWithin = base::Seconds(3);
constexpr base::TimeDelta kTimeout = base::Seconds(10);

// Lists what the prompt says and its buttons, or with an index finds one.
// Never a field's value: a password field, and all text a prompt puts beside
// it in a field, stays out.
constexpr std::string_view kReadScript = R"JS(((wanted) => {
  const clip = (s, n) => (s || '').replace(/\s+/g, ' ').trim().slice(0, n);
  const shown = (el) => {
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return box.width > 2 && box.height > 2 && style.visibility === 'visible' &&
        Number(style.opacity) > 0.1;
  };
  const all = [...document.querySelectorAll(
      'button, a[href], [role=button], [role=option], [role=menuitem], ' +
      'input[type=button], input[type=submit]')].filter(shown);
  const label = (el) => clip(el.innerText || el.getAttribute('aria-label') ||
      (el.matches('input') ? el.value : '') || el.title, 200);
  const buttons = all.map((el, ref) => ({
    ref, label: label(el),
    ...(el.disabled || el.getAttribute('aria-disabled') === 'true'
        ? {disabled: true} : {}),
  }));
  const heading = [...document.querySelectorAll(
      'h1, h2, h3, [role=heading], strong')].find(shown);
  const page = {
    title: clip(heading?.innerText || document.title, 200),
    text: clip(document.body?.innerText, 1500),
    save: document.querySelector('[data-testid="save-passkey"]') !== null,
    buttons: buttons.slice(0, 60),
  };
  if (wanted === null) return page;
  const el = all[wanted];
  if (!el || buttons[wanted].disabled) return {...page, at: null};
  el.scrollIntoView({block: 'nearest'});
  const box = el.getBoundingClientRect();
  const x = box.left + box.width / 2, y = box.top + box.height / 2;
  const top = document.elementFromPoint(x, y);
  // Something of the prompt's own lies over it.
  if (!top || !(el.contains(top) || top.contains(el))) return {...page, at: null};
  return {...page, label: buttons[wanted].label, at: {x, y, width: innerWidth}};
})(%WANTED%))JS";

std::u16string ReadScript(std::optional<int> wanted) {
  std::string script(kReadScript);
  constexpr std::string_view kSlot = "%WANTED%";
  script.replace(script.find(kSlot), kSlot.size(),
                 wanted ? base::NumberToString(*wanted) : "null");
  return base::UTF8ToUTF16(script);
}

std::string IdOf(content::RenderFrameHost* frame) {
  return frame->GetDevToolsFrameToken().ToString();
}

// The extension frames directly over the page. Each is its own process, so
// it has its own widget to send input to.
std::vector<content::RenderFrameHost*> PromptFrames(
    content::WebContents* contents) {
  std::vector<content::RenderFrameHost*> frames;
  contents->GetPrimaryMainFrame()->ForEachRenderFrameHost(
      [&](content::RenderFrameHost* frame) {
        content::RenderFrameHost* parent = frame->GetParent();
        if (frame->IsActive() && parent && frame->GetView() &&
            frame->GetView() != parent->GetView() &&
            frame->GetLastCommittedURL().SchemeIs(extensions::kExtensionScheme) &&
            frames.size() < kMaxPrompts) {
          const gfx::Size size = frame->GetView()->GetViewBounds().size();
          if (size.width() > 2 && size.height() > 2) {
            frames.push_back(frame);
          }
        }
      });
  return frames;
}

content::RenderFrameHost* FindPrompt(content::WebContents* contents,
                                     const std::string& id) {
  for (content::RenderFrameHost* frame : PromptFrames(contents)) {
    if (IdOf(frame) == id) {
      return frame;
    }
  }
  return nullptr;
}

std::string OriginOf(content::WebContents* contents) {
  return contents->GetPrimaryMainFrame()->GetLastCommittedOrigin().Serialize();
}

// What agents may do with the prompt in `frame`. One over a frame of another
// site is closed to them: the site they check is the page's, and such a frame
// could ask for an account of its own.
PromptAccess AccessTo(content::RenderFrameHost* frame) {
  const url::Origin& page = frame->GetMainFrame()->GetLastCommittedOrigin();
  for (content::RenderFrameHost* parent = frame->GetParent(); parent;
       parent = parent->GetParent()) {
    if (!parent->GetLastCommittedOrigin().IsSameOriginWith(page)) {
      return PromptAccess::kClosed;
    }
  }
  return PromptAccessFor(frame->GetLastCommittedURL());
}

std::string_view KindOf(PromptAccess access, const base::DictValue& page) {
  if (access == PromptAccess::kOpen) {
    return "prompt";
  }
  if (access == PromptAccess::kSignInOnly) {
    return "sign-in";
  }
  return "closed";
}

// 1Password shows its passkey prompts in the same page as offers to save a
// login or a warning about a password. Only the first two are for agents.
std::string_view PasswordManagerKind(const GURL& url,
                                     PromptAccess access,
                                     const base::DictValue& page) {
  if (access != PromptAccess::kSignInOnly ||
      !url.path().ends_with("/notification.html")) {
    return KindOf(access, page);
  }
  if (page.FindBool("save").value_or(false)) {
    return "save-passkey";
  }
  const std::string* title = page.FindString("title");
  return title && *title == "Sign in with a passkey" ? "sign-in" : "closed";
}

// Reads every prompt of one tab, one after another. Owns itself.
class PromptList : public content::WebContentsObserver {
 public:
  PromptList(content::WebContents* contents, CommandCallback callback)
      : content::WebContentsObserver(contents), callback_(std::move(callback)) {
    for (content::RenderFrameHost* frame : PromptFrames(contents)) {
      frames_.push_back(frame->GetWeakDocumentPtr());
    }
    timer_.Start(FROM_HERE, kTimeout, this, &PromptList::Finish);
    Next();
  }

 private:
  void Next() {
    while (at_ < frames_.size()) {
      content::RenderFrameHost* frame =
          frames_[at_++].AsRenderFrameHostIfValid();
      if (!frame) {
        continue;
      }
      const GURL& url = frame->GetLastCommittedURL();
      const PromptAccess access = AccessTo(frame);
      const extensions::Extension* extension =
          extensions::ExtensionRegistry::Get(frame->GetBrowserContext())
              ->enabled_extensions()
              .GetByID(std::string(url.host()));
      base::DictValue prompt;
      prompt.Set("id", IdOf(frame));
      prompt.Set("extension", extension ? extension->name() : std::string());
      if (access == PromptAccess::kClosed) {
        prompt.Set("kind", "closed");
        prompts_.Append(std::move(prompt));
        continue;
      }
      frame->ExecuteJavaScriptInIsolatedWorld(
          ReadScript(std::nullopt),
          base::BindOnce(&PromptList::OnRead, weak_factory_.GetWeakPtr(), url,
                         access, std::move(prompt)),
          ISOLATED_WORLD_ID_CHROME_INTERNAL);
      return;
    }
    Finish();
  }

  void OnRead(GURL url,
              PromptAccess access,
              base::DictValue prompt,
              base::Value read) {
    if (read.is_dict()) {
      base::DictValue& page = read.GetDict();
      const std::string_view kind = PasswordManagerKind(url, access, page);
      prompt.Set("kind", kind);
      if (kind != "closed") {
        for (const char* key : {"title", "text", "buttons"}) {
          if (std::optional<base::Value> value = page.Extract(key)) {
            prompt.Set(key, std::move(*value));
          }
        }
      }
      prompts_.Append(std::move(prompt));
    }
    Next();
  }

  void WebContentsDestroyed() override {
    Observe(nullptr);
    Answer(base::unexpected(std::string("The tab closed")));
  }

  void Finish() {
    base::DictValue result;
    if (web_contents()) {
      result.Set("origin", OriginOf(web_contents()));
    }
    result.Set("prompts", std::move(prompts_));
    Answer(base::Value(std::move(result)));
  }

  void Answer(CommandResult result) {
    if (!callback_) {
      return;
    }
    timer_.Stop();
    weak_factory_.InvalidateWeakPtrs();
    std::move(callback_).Run(std::move(result));
    base::SequencedTaskRunner::GetCurrentDefault()->DeleteSoon(FROM_HERE, this);
  }

  CommandCallback callback_;
  std::vector<content::WeakDocumentPtr> frames_;
  size_t at_ = 0;
  base::ListValue prompts_;
  base::OneShotTimer timer_;
  base::WeakPtrFactory<PromptList> weak_factory_{this};
};

// One press. While it lives the tab is drawn as if it were captured, wherever
// it is, so the prompt takes the click. Owns itself.
class PromptPress : public content::WebContentsObserver {
 public:
  PromptPress(content::WebContents* contents,
              std::string origin,
              std::string prompt,
              int ref,
              std::string label,
              bool save,
              CommandCallback callback)
      : content::WebContentsObserver(contents),
        origin_(std::move(origin)),
        prompt_(std::move(prompt)),
        ref_(ref),
        label_(std::move(label)),
        save_(save),
        callback_(std::move(callback)),
        drawn_(contents->IncrementCapturerCount(gfx::Size(),
                                                /*stay_hidden=*/false,
                                                /*stay_awake=*/false,
                                                /*is_activity=*/false)) {
    timeout_.Start(FROM_HERE, kTimeout,
                   base::BindOnce(&PromptPress::Fail, base::Unretained(this),
                                  "The prompt did not answer in time"));
    step_.Start(FROM_HERE, kDrawFirst, this, &PromptPress::Find);
  }

 private:
  void Find() {
    content::RenderFrameHost* frame = Prompt();
    if (!frame) {
      return;
    }
    frame->ExecuteJavaScriptInIsolatedWorld(
        ReadScript(ref_),
        base::BindOnce(&PromptPress::OnFound, weak_factory_.GetWeakPtr(),
                       frame->GetWeakDocumentPtr()),
        ISOLATED_WORLD_ID_CHROME_INTERNAL);
  }

  // The prompt's frame, checked anew before each step.
  content::RenderFrameHost* Prompt() {
    if (OriginOf(web_contents()) != origin_) {
      Fail("The page is at another site now, so nothing was pressed");
      return nullptr;
    }
    content::RenderFrameHost* frame = FindPrompt(web_contents(), prompt_);
    if (!frame || AccessTo(frame) == PromptAccess::kClosed) {
      Fail("That prompt is gone, so nothing was pressed");
      return nullptr;
    }
    return frame;
  }

  void OnFound(content::WeakDocumentPtr document, base::Value read) {
    content::RenderFrameHost* frame = document.AsRenderFrameHostIfValid();
    if (!callback_ || Prompt() != frame || !callback_) {
      if (callback_) {
        Fail("That prompt is gone, so nothing was pressed");
      }
      return;
    }
    const base::DictValue* page = read.GetIfDict();
    if (!page) {
      Fail("The prompt could not be read, so nothing was pressed");
      return;
    }
    const GURL& url = frame->GetLastCommittedURL();
    const std::string_view kind =
        PasswordManagerKind(url, AccessTo(frame), *page);
    if (kind == "closed" || (kind == "save-passkey") != save_) {
      Fail(save_ ? "That prompt doesn't save a passkey, so nothing was pressed"
                 : "That prompt isn't for agents, so nothing was pressed");
      return;
    }
    const std::string* label = page->FindString("label");
    const base::DictValue* at = page->FindDict("at");
    const std::optional<double> x = at ? at->FindDouble("x") : std::nullopt;
    const std::optional<double> y = at ? at->FindDouble("y") : std::nullopt;
    const std::optional<double> width =
        at ? at->FindDouble("width") : std::nullopt;
    if (!label || *label != label_ || !x || !y || !width || *width <= 0) {
      Fail("That button changed or is covered, so nothing was pressed");
      return;
    }
    // Page zoom scales CSS pixels; the widget counts in DIPs.
    const float scale = frame->GetView()->GetViewBounds().width() / *width;
    Click(frame->GetRenderWidgetHost(),
          gfx::PointF(static_cast<float>(*x) * scale,
                      static_cast<float>(*y) * scale));
    pressed_at_ = base::TimeTicks::Now();
    step_.Start(FROM_HERE, kLookAgain, this, &PromptPress::Pressed);
  }

  // Marked as a debugger's, so it counts as the agent's input, never the
  // person's (agent_input_attribution).
  static void Click(content::RenderWidgetHost* widget, gfx::PointF at) {
    for (blink::WebInputEvent::Type type :
         {blink::WebInputEvent::Type::kMouseMove,
          blink::WebInputEvent::Type::kMouseDown,
          blink::WebInputEvent::Type::kMouseUp}) {
      const bool down = type == blink::WebInputEvent::Type::kMouseDown;
      blink::WebMouseEvent event(
          type,
          down ? blink::WebInputEvent::kFromDebugger |
                     blink::WebInputEvent::kLeftButtonDown
               : blink::WebInputEvent::kFromDebugger,
          base::TimeTicks::Now());
      event.SetPositionInWidget(at.x(), at.y());
      event.button = type == blink::WebInputEvent::Type::kMouseMove
                         ? blink::WebPointerProperties::Button::kNoButton
                         : blink::WebPointerProperties::Button::kLeft;
      event.click_count = down || event.button ==
                                      blink::WebPointerProperties::Button::kLeft
                              ? 1
                              : 0;
      widget->ForwardMouseEvent(event);
    }
  }

  void Pressed() {
    const bool gone = FindPrompt(web_contents(), prompt_) == nullptr;
    if (!gone && base::TimeTicks::Now() - pressed_at_ < kGoneWithin) {
      step_.Start(FROM_HERE, kLookAgain, this, &PromptPress::Pressed);
      return;
    }
    base::DictValue result;
    result.Set("pressed", true);
    result.Set("gone", gone);
    Answer(base::Value(std::move(result)));
  }

  void WebContentsDestroyed() override {
    Observe(nullptr);
    Answer(base::unexpected(std::string("The tab closed")));
  }

  void Fail(std::string_view why) {
    Answer(base::unexpected(std::string(why)));
  }

  void Answer(CommandResult result) {
    if (!callback_) {
      return;
    }
    timeout_.Stop();
    step_.Stop();
    weak_factory_.InvalidateWeakPtrs();
    drawn_.RunAndReset();
    std::move(callback_).Run(std::move(result));
    base::SequencedTaskRunner::GetCurrentDefault()->DeleteSoon(FROM_HERE, this);
  }

  const std::string origin_;
  const std::string prompt_;
  const int ref_;
  const std::string label_;
  const bool save_;
  CommandCallback callback_;
  base::ScopedClosureRunner drawn_;
  base::TimeTicks pressed_at_;
  base::OneShotTimer timeout_;
  base::OneShotTimer step_;
  base::WeakPtrFactory<PromptPress> weak_factory_{this};
};

}  // namespace

PromptAccess PromptAccessFor(const GURL& url) {
  if (!url.SchemeIs(extensions::kExtensionScheme)) {
    return PromptAccess::kClosed;
  }
  if (!kPasswordManagers.contains(url.host())) {
    return PromptAccess::kOpen;
  }
  return url.path() == "/inline/universal-sign-on/universal-sign-on.html" ||
                 url.path() == "/inline/notification/notification.html"
             ? PromptAccess::kSignInOnly
             : PromptAccess::kClosed;
}

void ListExtensionPrompts(content::WebContents* contents,
                          CommandCallback callback) {
  new PromptList(contents, std::move(callback));
}

void PressExtensionPrompt(content::WebContents* contents,
                          const base::DictValue& params,
                          CommandCallback callback) {
  const std::string* origin = params.FindString("origin");
  const std::string* prompt = params.FindString("prompt");
  const std::string* label = params.FindString("label");
  const std::optional<int> ref = params.FindInt("ref");
  if (!origin || !prompt || !label || label->empty() || !ref || *ref < 0) {
    std::move(callback).Run(base::unexpected(std::string(
        "pressPrompt needs origin, prompt, ref and the button's label")));
    return;
  }
  new PromptPress(contents, *origin, *prompt, *ref, *label,
                  params.FindBool("save").value_or(false), std::move(callback));
}

}  // namespace squishy_sync
