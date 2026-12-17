// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/executor/squishy_sync/oauth_flow.h"

#include <algorithm>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <utility>

#include "base/functional/bind.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/strings/strcat.h"
#include "base/strings/string_split.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/sequenced_task_runner.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "chrome/browser/executor/squishy_sync/context_storage.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/navigator/browser_navigator.h"
#include "chrome/browser/ui/navigator/browser_navigator_params.h"
#include "chrome/common/chrome_isolated_world_ids.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/navigation_throttle.h"
#include "content/public/browser/navigation_throttle_registry.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/render_widget_host.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_observer.h"
#include "content/public/common/referrer.h"
#include "net/base/net_errors.h"
#include "net/http/http_response_headers.h"
#include "third_party/blink/public/common/input/web_input_event.h"
#include "third_party/blink/public/common/input/web_mouse_event.h"
#include "ui/base/page_transition_types.h"
#include "ui/base/window_open_disposition.h"
#include "url/gurl.h"
#include "url/origin.h"
#include "url/url_constants.h"

namespace squishy_sync {

namespace {

using CommandResult = base::expected<base::Value, std::string>;

constexpr base::TimeDelta kProbeInterval = base::Milliseconds(200);
constexpr base::TimeDelta kReclickAfter = base::Milliseconds(1500);
constexpr int kMaxClicks = 3;

// Same source as the spike's driver/classify.ts. Read-only: it never types,
// never clicks and never touches a challenge widget; it only reports.
constexpr char16_t kClassifier[] = uR"JS((() => {
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const q = (sel) => [...document.querySelectorAll(sel)];
  const title = (document.title || '').toLowerCase();
  const text = ((document.body && document.body.innerText) || '').slice(0, 4000).toLowerCase();
  const hay = title + '\n' + text;
  if (q('iframe[src*="challenges.cloudflare.com"],script[src*="challenges.cloudflare.com"],.cf-turnstile,' +
        '#challenge-form,#cf-challenge-running,.g-recaptcha,iframe[src*="/recaptcha/"],.h-captcha,' +
        'iframe[src*="hcaptcha.com"],#px-captcha,[data-sitekey]').length > 0 ||
      /just a moment|verify you are human|checking your browser|are you a robot|not a robot|captcha|unusual traffic/.test(hay))
    return { kind: 'challenge', title: document.title };
  if (q('input[autocomplete="one-time-code"],input[name*="otp" i],input[name*="totp" i],input[name*="2fa" i]').some(vis) ||
      /2-step verification|two-factor|verification code|authenticator app|security key|use your passkey/.test(hay))
    return { kind: 'mfa', title: document.title };
  if (q('input[type="password"],input[type="email"],input[autocomplete="username"],' +
        'input[autocomplete="current-password"],input[name="identifier"]').some(vis))
    return { kind: 'login', title: document.title };
  const label = (b) => (b.innerText || b.value || b.getAttribute('aria-label') || '').trim();
  return { kind: 'candidate', title: document.title,
    buttons: q('button,input[type="submit"],[role="button"]').filter(vis).filter((b) => !b.disabled)
      .slice(0, 20).map((b) => { const r = b.getBoundingClientRect();
        return { label: label(b).slice(0, 60), x: r.x + r.width / 2, y: r.y + r.height / 2 }; }) };
})())JS";

bool IsLoopback(const GURL& url) {
  return url.host() == "localhost" || url.host() == "127.0.0.1" ||
         url.host() == "[::1]";
}

// Scheme, port and path must match exactly; localhost, 127.0.0.1 and [::1]
// are one host, because providers normalise the redirect_uri differently.
bool MatchesCallback(const GURL& candidate, const GURL& callback) {
  if (!candidate.is_valid() || candidate.scheme() != callback.scheme() ||
      candidate.EffectiveIntPort() != callback.EffectiveIntPort() ||
      candidate.path() != callback.path()) {
    return false;
  }
  return IsLoopback(callback) ? IsLoopback(candidate)
                              : candidate.host() == callback.host();
}

// Never report a query string: it can carry a code.
std::string Strip(const GURL& url) {
  return url.SchemeIsHTTPOrHTTPS()
             ? base::StrCat({url.DeprecatedGetOriginAsURL().spec(),
                             url.path().substr(1)})
             : std::string(url.scheme());
}

std::optional<std::string> QueryValue(const GURL& url, std::string_view key) {
  std::string value;
  // net::GetValueForKeyInQuery lives in //net/base/url_util.h; inlined here to
  // keep the dep list unchanged.
  for (std::string_view pair :
       base::SplitStringPiece(url.query(), "&", base::KEEP_WHITESPACE,
                              base::SPLIT_WANT_NONEMPTY)) {
    size_t eq = pair.find('=');
    if (pair.substr(0, eq) == key) {
      return std::string(eq == std::string_view::npos ? std::string_view()
                                                      : pair.substr(eq + 1));
    }
  }
  return std::nullopt;
}

class OAuthFlow;

// Flows by the tab they own. UI thread only.
std::map<const content::WebContents*, OAuthFlow*>& Flows() {
  static base::NoDestructor<std::map<const content::WebContents*, OAuthFlow*>>
      flows;
  return *flows;
}

struct FlowParams {
  GURL url;
  std::string context_id = std::string(kDefaultContextId);
  GURL callback;
  std::string state;
  bool may_click = false;
  std::vector<url::Origin> consent_origins;
  std::vector<std::string> consent_labels;  // lowercased
  base::TimeDelta timeout;
  base::TimeDelta settle;
};

base::expected<FlowParams, std::string> ParseParams(
    const base::DictValue& params) {
  FlowParams out;
  const std::string* url = params.FindString("url");
  out.url = GURL(url ? *url : std::string());
  if (!out.url.is_valid() || !out.url.SchemeIs(url::kHttpsScheme)) {
    return base::unexpected(std::string("oauthFlow needs an https url"));
  }
  if (const std::string* context_id = params.FindString("contextId")) {
    if (!IsSyncContextId(*context_id)) {
      return base::unexpected(std::string(
          "contextId must be \"default\" or a lowercase UUID v4"));
    }
    out.context_id = *context_id;
  }
  const base::DictValue* callback = params.FindDict("callback");
  const std::string* callback_url =
      callback ? callback->FindString("url") : nullptr;
  const std::string* state = callback ? callback->FindString("state") : nullptr;
  if (!callback_url || !state || state->empty()) {
    return base::unexpected(
        std::string("oauthFlow needs callback.url and callback.state"));
  }
  out.callback = GURL(*callback_url);
  // Only loopback http callbacks: this command must never become a way to
  // intercept arbitrary navigations.
  if (!out.callback.is_valid() || !out.callback.SchemeIs(url::kHttpScheme) ||
      !IsLoopback(out.callback)) {
    return base::unexpected(std::string(
        "callback.url must be http://localhost, 127.0.0.1 or [::1]"));
  }
  out.state = *state;
  if (const base::DictValue* consent = params.FindDict("consent")) {
    const base::ListValue* origins = consent->FindList("origins");
    const base::ListValue* labels = consent->FindList("labels");
    if (origins && labels) {
      for (const base::Value& origin : *origins) {
        if (origin.is_string()) {
          url::Origin parsed = url::Origin::Create(GURL(origin.GetString()));
          if (!parsed.opaque() && parsed.scheme() == url::kHttpsScheme) {
            out.consent_origins.push_back(std::move(parsed));
          }
        }
      }
      for (const base::Value& label : *labels) {
        if (label.is_string()) {
          out.consent_labels.push_back(base::ToLowerASCII(label.GetString()));
        }
      }
      out.may_click =
          !out.consent_origins.empty() && !out.consent_labels.empty();
    }
  }
  out.timeout = base::Milliseconds(
      std::clamp(params.FindInt("timeoutMs").value_or(60000), 1000, 300000));
  out.settle = base::Milliseconds(
      std::clamp(params.FindInt("settleMs").value_or(5000), 500, 30000));
  return out;
}

class OAuthFlow : public content::WebContentsObserver {
 public:
  OAuthFlow(FlowParams params, CommandCallback callback)
      : params_(std::move(params)),
        callback_(std::move(callback)),
        started_(base::TimeTicks::Now()) {}

  static OAuthFlow* ForContents(const content::WebContents* contents) {
    auto it = Flows().find(contents);
    return it == Flows().end() ? nullptr : it->second;
  }

  // One flow per (context, provider origin): concurrent flows share the
  // provider's per-transaction cookies (CSRF, txn) and clobber each other.
  static bool IsBusy(const FlowParams& params) {
    for (const auto& [contents, flow] : Flows()) {
      if (flow->params_.context_id == params.context_id &&
          url::Origin::Create(flow->params_.url)
              .IsSameOriginWith(url::Origin::Create(params.url))) {
        return true;
      }
    }
    return false;
  }

  void Start(Profile* profile) {
    // An inactive new window, not a background tab: a hidden tab has no
    // compositor frames, and input to it waited ~5s in the spike.
    NavigateParams navigate(profile, GURL(url::kAboutBlankURL),
                            ui::PAGE_TRANSITION_AUTO_TOPLEVEL);
    navigate.disposition = WindowOpenDisposition::NEW_WINDOW;
    navigate.window_action = NavigateParams::WindowAction::kShowWindowInactive;
    if (params_.context_id != std::string_view(kDefaultContextId)) {
      navigate.executor_context_id = params_.context_id;
    }
    Navigate(&navigate);
    content::WebContents* contents = navigate.navigated_or_inserted_contents;
    if (!contents) {
      Reply(base::unexpected(std::string("The flow's tab could not be opened")));
      delete this;
      return;
    }
    Observe(contents);
    Flows()[contents] = this;
    deadline_.Start(FROM_HERE, params_.timeout,
                    base::BindOnce(&OAuthFlow::OnDeadline,
                                   weak_factory_.GetWeakPtr()));
    probe_.Start(FROM_HERE, kProbeInterval,
                 base::BindRepeating(&OAuthFlow::Probe,
                                     weak_factory_.GetWeakPtr()));
    last_change_ = base::TimeTicks::Now();
    contents->GetController().LoadURL(params_.url, content::Referrer(),
                                      ui::PAGE_TRANSITION_AUTO_TOPLEVEL,
                                      std::string());
  }

  bool Owns(const GURL& url) const {
    return !finished_ && MatchesCallback(url, params_.callback);
  }

  // From the throttle, which has already cancelled the navigation. Posted:
  // finishing closes the tab, which must not happen inside a throttle event.
  void OnCallback(const GURL& url) {
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&OAuthFlow::Captured,
                                  weak_factory_.GetWeakPtr(), url));
  }

  // content::WebContentsObserver:
  void DidStartNavigation(content::NavigationHandle* handle) override {
    if (handle->IsInPrimaryMainFrame()) {
      loading_ = true;
      last_change_ = base::TimeTicks::Now();
    }
  }

  void DidFinishNavigation(content::NavigationHandle* handle) override {
    if (finished_ || !handle->IsInPrimaryMainFrame()) {
      return;
    }
    last_change_ = base::TimeTicks::Now();
    if (handle->HasCommitted()) {
      committed_ = handle->GetURL();
      const net::HttpResponseHeaders* headers = handle->GetResponseHeaders();
      doc_status_ = headers ? headers->response_code() : 0;
      return;
    }
    const int error = handle->GetNetErrorCode();
    // ERR_ABORTED is our own CANCEL_AND_IGNORE or a superseded navigation.
    if (error != net::OK && error != net::ERR_ABORTED &&
        committed_.is_empty()) {
      base::DictValue result = Outcome("NavigationFailed");
      result.Set("netError", net::ErrorToString(error));
      result.Set("at", Strip(handle->GetURL()));
      Finish(std::move(result));
    }
  }

  void DidStopLoading() override {
    loading_ = false;
    last_change_ = base::TimeTicks::Now();
    Probe();
  }

  void PrimaryMainFrameRenderProcessGone(base::TerminationStatus) override {
    base::DictValue result = Outcome("NavigationFailed");
    result.Set("netError", "renderer gone");
    result.Set("at", Strip(committed_));
    Finish(std::move(result));
  }

  void WebContentsDestroyed() override {
    // The person closed the window.
    tab_closed_ = true;
    Finish(Outcome("Cancelled"));
  }

 private:
  ~OAuthFlow() override = default;

  base::DictValue Outcome(std::string_view outcome) const {
    base::DictValue result;
    result.Set("outcome", outcome);
    // Every outcome says how often the flow clicked: a NeedsHuman after a
    // click means the page did not take it.
    result.Set("clicks", clicks_);
    result.Set("elapsedMs", static_cast<int>(
                                (base::TimeTicks::Now() - started_)
                                    .InMilliseconds()));
    return result;
  }

  void Captured(const GURL& url) {
    if (finished_) {
      return;
    }
    if (QueryValue(url, "state") != params_.state) {
      Finish(Outcome("StateMismatch"));  // Possible CSRF: never forwarded.
      return;
    }
    base::DictValue result = Outcome("Redirected");
    result.Set("redirectUrl", url.spec());
    if (std::optional<std::string> error = QueryValue(url, "error")) {
      result.Set("providerError", *error);
    }
    Finish(std::move(result));
  }

  void OnDeadline() {
    base::DictValue result = Outcome("Timeout");
    result.Set("at", Strip(committed_.is_empty() ? params_.url : committed_));
    Finish(std::move(result));
  }

  void Probe() {
    if (finished_ || committed_.is_empty() || probing_ || !web_contents()) {
      return;
    }
    probing_ = true;
    web_contents()->GetPrimaryMainFrame()->ExecuteJavaScriptInIsolatedWorld(
        kClassifier,
        base::BindOnce(&OAuthFlow::OnClassified, weak_factory_.GetWeakPtr(),
                       committed_),
        ISOLATED_WORLD_ID_CHROME_INTERNAL);
  }

  void OnClassified(GURL page, base::Value value) {
    probing_ = false;
    if (finished_ || page != committed_ || !value.is_dict()) {
      return;
    }
    const base::DictValue& dict = value.GetDict();
    const std::string* kind = dict.FindString("kind");
    const std::string* title = dict.FindString("title");
    if (!kind) {
      return;
    }
    if (*kind != "candidate") {  // challenge, mfa or login: stop, touch nothing
      NeedsHuman(*kind, title);
      return;
    }
    const base::ListValue* buttons = dict.FindList("buttons");
    const base::DictValue* hit = nullptr;
    int hits = 0;
    const bool origin_ok =
        params_.may_click &&
        std::ranges::any_of(params_.consent_origins,
                            [&](const url::Origin& origin) {
                              return origin.IsSameOriginWith(
                                  url::Origin::Create(page));
                            });
    const base::ListValue no_buttons;
    for (const base::Value& button : buttons ? *buttons : no_buttons) {
      const std::string* label =
          button.is_dict() ? button.GetDict().FindString("label") : nullptr;
      if (label && std::ranges::find(params_.consent_labels,
                                     base::ToLowerASCII(*label)) !=
                       params_.consent_labels.end()) {
        hit = &button.GetDict();
        ++hits;
      }
    }
    const base::TimeTicks now = base::TimeTicks::Now();
    const bool first = clicked_page_ != page;
    // A freshly launched browser can drop a trusted click (seen on the first
    // flow after launch, once even twice in a row): click again every
    // kReclickAfter while the page stays, up to kMaxClicks. The consent
    // transaction is single-use, so an extra submit only fails CSRF while
    // the first redirect is still captured.
    const bool reclick = !first && now - last_click_ > kReclickAfter;
    // Exactly one matching button on an allowed origin, else nothing.
    if (origin_ok && hits == 1 && (first || reclick) && clicks_ < kMaxClicks) {
      Click(*hit->FindDouble("x"), *hit->FindDouble("y"));
      clicked_page_ = page;
      last_click_ = now;
      last_change_ = now;
      return;
    }
    if (doc_status_ >= 400 && (!buttons || buttons->empty())) {
      NeedsHuman("provider-error-page", title);
      return;
    }
    if (!loading_ && now - last_change_ > params_.settle) {
      NeedsHuman("unrecognized", title);
    }
  }

  // A trusted click marked kFromDebugger, so agent_input_attribution counts
  // it as the agent's input, never the person's.
  void Click(double x, double y) {
    content::RenderWidgetHost* widget =
        web_contents()->GetPrimaryMainFrame()->GetRenderWidgetHost();
    if (!widget) {
      return;
    }
    ++clicks_;
    const int modifiers = blink::WebInputEvent::kFromDebugger;
    for (blink::WebInputEvent::Type type :
         {blink::WebInputEvent::Type::kMouseMove,
          blink::WebInputEvent::Type::kMouseDown,
          blink::WebInputEvent::Type::kMouseUp}) {
      blink::WebMouseEvent event(
          type,
          type == blink::WebInputEvent::Type::kMouseDown
              ? modifiers | blink::WebInputEvent::kLeftButtonDown
              : modifiers,
          base::TimeTicks::Now());
      event.SetPositionInWidget(x, y);
      event.button = type == blink::WebInputEvent::Type::kMouseMove
                         ? blink::WebPointerProperties::Button::kNoButton
                         : blink::WebPointerProperties::Button::kLeft;
      event.click_count = 1;
      widget->ForwardMouseEvent(event);
    }
  }

  void NeedsHuman(std::string_view reason, const std::string* title) {
    base::DictValue result = Outcome("NeedsHuman");
    result.Set("reason", reason);
    result.Set("at", Strip(committed_));
    result.Set("title", title ? *title : std::string());
    Finish(std::move(result));
  }

  void Finish(base::DictValue result) {
    if (finished_) {
      return;
    }
    finished_ = true;
    deadline_.Stop();
    probe_.Stop();
    content::WebContents* contents = web_contents();
    Flows().erase(contents);
    Observe(nullptr);
    if (contents && !tab_closed_) {
      if (tabs::TabInterface* tab =
              tabs::TabInterface::MaybeGetFromContents(contents)) {
        tab->Close();
      }
    }
    Reply(base::Value(std::move(result)));
    base::SequencedTaskRunner::GetCurrentDefault()->DeleteSoon(FROM_HERE,
                                                               this);
  }

  void Reply(CommandResult result) {
    if (callback_) {
      std::move(callback_).Run(std::move(result));
    }
  }

  friend class base::DeleteHelper<OAuthFlow>;

  const FlowParams params_;
  CommandCallback callback_;
  const base::TimeTicks started_;
  base::OneShotTimer deadline_;
  base::RepeatingTimer probe_;
  GURL committed_;
  GURL clicked_page_;
  int doc_status_ = 0;
  int clicks_ = 0;
  bool loading_ = true;
  bool probing_ = false;
  bool finished_ = false;
  bool tab_closed_ = false;
  base::TimeTicks last_change_;
  base::TimeTicks last_click_;
  base::WeakPtrFactory<OAuthFlow> weak_factory_{this};
};

// Cancels the provider's redirect to the loopback callback before a request
// is made: no connection to the callback port, no error page, no History row.
class OAuthCallbackThrottle : public content::NavigationThrottle {
 public:
  explicit OAuthCallbackThrottle(content::NavigationThrottleRegistry& registry)
      : content::NavigationThrottle(registry) {}

  ThrottleCheckResult WillStartRequest() override { return Check(); }
  // A 302 from the provider, a consent POST answered with 302, or a script's
  // location.replace() (a new navigation: WillStartRequest).
  ThrottleCheckResult WillRedirectRequest() override { return Check(); }
  const char* GetNameForLogging() override {
    return "MalleableOAuthCallbackThrottle";
  }

 private:
  ThrottleCheckResult Check() {
    content::NavigationHandle* handle = navigation_handle();
    OAuthFlow* flow = OAuthFlow::ForContents(handle->GetWebContents());
    if (!flow || !flow->Owns(handle->GetURL())) {
      return PROCEED;
    }
    flow->OnCallback(handle->GetURL());
    return CANCEL_AND_IGNORE;
  }
};

}  // namespace

void RunOAuthFlow(Profile* profile,
                  const base::DictValue& params,
                  CommandCallback callback) {
  base::expected<FlowParams, std::string> parsed = ParseParams(params);
  if (!parsed.has_value()) {
    std::move(callback).Run(base::unexpected(parsed.error()));
    return;
  }
  if (OAuthFlow::IsBusy(*parsed)) {
    std::move(callback).Run(base::unexpected(base::StrCat(
        {"An oauthFlow for ", url::Origin::Create(parsed->url).Serialize(),
         " is already running in context ", parsed->context_id})));
    return;
  }
  // Owns itself until Finish().
  (new OAuthFlow(std::move(*parsed), std::move(callback)))->Start(profile);
}

void MaybeAddOAuthCallbackThrottle(
    content::NavigationThrottleRegistry& registry) {
  content::NavigationHandle& handle = registry.GetNavigationHandle();
  if (!handle.IsInPrimaryMainFrame() || Flows().empty() ||
      !OAuthFlow::ForContents(handle.GetWebContents())) {
    return;
  }
  registry.AddThrottle(std::make_unique<OAuthCallbackThrottle>(registry));
}

}  // namespace squishy_sync
