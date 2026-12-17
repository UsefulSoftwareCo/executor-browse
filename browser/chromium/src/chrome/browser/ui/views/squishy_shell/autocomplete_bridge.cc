// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/autocomplete_bridge.h"

#include <utility>

#include "base/functional/bind.h"
#include "base/location.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/sequenced_task_runner.h"
#include "chrome/browser/autocomplete/chrome_autocomplete_provider_client.h"
#include "chrome/browser/autocomplete/chrome_autocomplete_scheme_classifier.h"
#include "chrome/browser/favicon/favicon_service_factory.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_shell_host.h"
#include "components/favicon/core/favicon_service.h"
#include "components/favicon_base/favicon_types.h"
#include "components/keyed_service/core/service_access_type.h"
#include "components/omnibox/browser/autocomplete_classifier.h"
#include "components/omnibox/browser/autocomplete_controller_config.h"
#include "components/omnibox/browser/autocomplete_enums.h"
#include "components/omnibox/browser/autocomplete_input.h"
#include "components/omnibox/browser/autocomplete_match.h"
#include "components/omnibox/browser/autocomplete_match_type.h"
#include "components/omnibox/browser/autocomplete_provider.h"
#include "components/omnibox/browser/autocomplete_result.h"
#include "third_party/metrics_proto/omnibox_event.pb.h"

namespace squishy_shell {

namespace {

// Favicons kept in memory, so a match keeps its icon from keystroke to
// keystroke without a database read.
constexpr size_t kMaxCachedFavicons = 256;

// Whether `match` shows a site, whose favicon the profile may have cached.
bool WantsFavicon(const AutocompleteMatch& match) {
  return !AutocompleteMatch::IsSearchType(match.type) &&
         match.destination_url.SchemeIsHTTPOrHTTPS();
}

}  // namespace

AutocompleteBridge::AutocompleteBridge(SquishyShellHost& host)
    : host_(host), favicons_(kMaxCachedFavicons) {}

AutocompleteBridge::~AutocompleteBridge() {
  if (controller_) {
    controller_->RemoveObserver(this);
  }
}

AutocompleteController* AutocompleteBridge::controller() {
  if (!controller_) {
    AutocompleteControllerConfig config;
    config.provider_types = AutocompleteClassifier::DefaultOmniboxProviders();
    controller_ = std::make_unique<AutocompleteController>(
        std::make_unique<ChromeAutocompleteProviderClient>(host_->profile()),
        config);
    controller_->AddObserver(this);
  }
  return controller_.get();
}

void AutocompleteBridge::RegisterMethods(MethodTable& methods) {
  methods.Add("autocomplete.query",
              base::BindRepeating(&AutocompleteBridge::Query,
                                  weak_factory_.GetWeakPtr()));
  methods.Add("autocomplete.stop",
              base::BindRepeating(&AutocompleteBridge::StopQuery,
                                  weak_factory_.GetWeakPtr()));
}

void AutocompleteBridge::Query(const base::DictValue& params,
                               RpcCallback callback) {
  ASSIGN_OR_RETURN(std::string text, ReqString(params, "input"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  // A newer query supersedes any update still queued for the previous one.
  CancelUpdate();
  ++query_id_;
  active_ = true;
  current_input_ = text;

  // A typed query, as the omnibox of a page that is not the NTP runs it: every
  // default provider (history URL and quick, bookmarks, shortcuts, open tabs,
  // keywords, search) runs, and the best history match may be inlined.
  AutocompleteInput input(base::UTF8ToUTF16(text),
                          metrics::OmniboxEventProto::OTHER,
                          ChromeAutocompleteSchemeClassifier(host_->profile()));
  input.set_prevent_inline_autocomplete(
      params.FindBool("preventInlineAutocomplete").value_or(false));
  starting_ = true;
  controller()->Start(input);
  starting_ = false;
  // The synchronous pass is published before Start() returns; answer with it
  // now rather than waiting on the network.
  std::move(callback).Run(Ok(Snapshot()));
}

void AutocompleteBridge::StopQuery(const base::DictValue& params,
                                   RpcCallback callback) {
  active_ = false;
  current_input_.clear();
  CancelUpdate();
  favicon_tracker_.TryCancelAll();
  favicon_requests_.clear();
  if (controller_) {
    controller_->Stop(AutocompleteStopReason::kInteraction);
  }
  std::move(callback).Run(Ok());
}

void AutocompleteBridge::OnResultChanged(AutocompleteController* controller,
                                         bool default_match_changed) {
  if (!starting_) {
    ScheduleUpdate();
  }
}

base::DictValue AutocompleteBridge::Snapshot() {
  base::ListValue matches;
  bool done = true;
  if (controller_) {
    for (const AutocompleteMatch& match : controller_->result()) {
      matches.Append(MatchToDict(match));
    }
    done = controller_->done();
  }
  return base::DictValue()
      .Set("queryId", query_id_)
      .Set("input", current_input_)
      .Set("matches", std::move(matches))
      .Set("done", done);
}

base::DictValue AutocompleteBridge::MatchToDict(const AutocompleteMatch& match) {
  base::DictValue dict;
  dict.Set("contents", base::UTF16ToUTF8(match.contents));
  dict.Set("description", base::UTF16ToUTF8(match.description));
  dict.Set("destinationUrl", match.destination_url.spec());
  dict.Set("fillIntoEdit", base::UTF16ToUTF8(match.fill_into_edit));
  dict.Set("inlineAutocompletion",
           base::UTF16ToUTF8(match.inline_autocompletion));
  dict.Set("allowedToBeDefaultMatch", match.allowed_to_be_default_match);
  dict.Set("relevance", match.relevance);
  dict.Set("type", omnibox::AutocompleteMatchTypeToString(match.type));
  dict.Set("isSearch", AutocompleteMatch::IsSearchType(match.type));
  dict.Set("deletable", match.deletable);
  if (match.provider) {
    dict.Set("provider", match.provider->GetName());
  }
  if (!match.keyword.empty()) {
    dict.Set("keyword", base::UTF16ToUTF8(match.keyword));
  }
  if (WantsFavicon(match)) {
    auto it = favicons_.Get(match.destination_url);
    if (it != favicons_.end()) {
      dict.Set("faviconDataUrl", it->second);
    } else {
      RequestFavicon(match.destination_url);
    }
  }
  return dict;
}

void AutocompleteBridge::ScheduleUpdate() {
  if (!active_ || update_weak_factory_.HasWeakPtrs()) {
    return;
  }
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(&AutocompleteBridge::EmitUpdate,
                                update_weak_factory_.GetWeakPtr()));
}

void AutocompleteBridge::EmitUpdate() {
  CancelUpdate();
  if (!active_) {
    return;
  }
  host_->Emit("AutocompleteUpdated", Snapshot());
}

void AutocompleteBridge::CancelUpdate() {
  update_weak_factory_.InvalidateWeakPtrs();
}

void AutocompleteBridge::RequestFavicon(const GURL& page_url) {
  if (favicon_requests_.contains(page_url)) {
    return;
  }
  favicon::FaviconService* service = FaviconServiceFactory::GetForProfile(
      host_->profile(), ServiceAccessType::EXPLICIT_ACCESS);
  if (!service) {
    return;
  }
  favicon_requests_.insert(page_url);
  service->GetFaviconImageForPageURL(
      page_url,
      base::BindOnce(&AutocompleteBridge::OnFavicon, weak_factory_.GetWeakPtr(),
                     page_url),
      &favicon_tracker_);
}

void AutocompleteBridge::OnFavicon(
    const GURL& page_url,
    const favicon_base::FaviconImageResult& result) {
  favicon_requests_.erase(page_url);
  std::string data_url = PngDataUrl(result.image);
  if (data_url.empty()) {
    return;
  }
  favicons_.Put(page_url, std::move(data_url));
  if (!active_ || !controller_) {
    return;
  }
  for (const AutocompleteMatch& match : controller_->result()) {
    if (match.destination_url == page_url) {
      ScheduleUpdate();
      return;
    }
  }
}

}  // namespace squishy_shell
