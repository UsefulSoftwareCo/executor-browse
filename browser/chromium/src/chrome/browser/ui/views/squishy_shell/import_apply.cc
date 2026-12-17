// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/import_apply.h"

#include <algorithm>
#include <map>
#include <set>
#include <string>
#include <utility>
#include <vector>

#include "base/barrier_callback.h"
#include "base/functional/bind.h"
#include "base/memory/ref_counted.h"
#include "base/memory/weak_ptr.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/bind_post_task.h"
#include "base/timer/timer.h"
#include "chrome/browser/autofill/personal_data_manager_factory.h"
#include "chrome/browser/bookmarks/bookmark_model_factory.h"
#include "chrome/browser/history/history_service_factory.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/views/squishy_shell/import_apply_helpers.h"
#include "components/autofill/core/browser/data_manager/addresses/address_data_manager.h"
#include "components/autofill/core/browser/data_manager/personal_data_manager.h"
#include "components/autofill/core/browser/data_model/addresses/autofill_profile.h"
#include "components/autofill/core/browser/field_types.h"
#include "components/bookmarks/browser/bookmark_model.h"
#include "components/bookmarks/browser/bookmark_model_load_waiter.h"
#include "components/bookmarks/browser/bookmark_node.h"
#include "components/bookmarks/common/bookmark_pref_names.h"
#include "components/favicon_base/favicon_usage_data.h"
#include "components/history/core/browser/history_backend.h"
#include "components/history/core/browser/history_backend_notifier.h"
#include "components/history/core/browser/history_service.h"
#include "components/history/core/browser/history_types.h"
#include "components/history/core/browser/url_database.h"
#include "components/keyed_service/core/service_access_type.h"
#include "components/prefs/pref_service.h"
#include "content/public/browser/storage_partition.h"
#include "mojo/public/cpp/bindings/callback_helpers.h"
#include "net/cookies/canonical_cookie.h"
#include "net/cookies/cookie_access_result.h"
#include "net/cookies/cookie_options.h"
#include "net/cookies/cookie_util.h"
#include "services/network/public/mojom/cookie_manager.mojom.h"

namespace squishy_shell {
namespace {

using Done = base::OnceCallback<void(ImportOutcome)>;

// Run both the existence check and the write on the history sequence so a
// second import cannot add the same visit between them.
void WriteVisits(history::HistoryBackend& backend,
                 history::URLDatabase& db,
                 std::vector<ImportVisit> visits,
                 ImportOutcome& result) {
  auto& skipped = result.skipped["history"];
  history::URLRows rows;
  for (auto& visit : import_apply::UniqueVisits(std::move(visits),
                                                base::Time::Now(), skipped)) {
    if (backend.IsExpiredVisitTime(visit.last_visit) ||
        !backend.CanAddURL(visit.url)) {
      ++skipped;
      continue;
    }
    history::URLRow row(visit.url);
    if (db.GetRowForURL(visit.url, &row)) {
      // Bookmark-only rows can have a creation time but no visits.
      if (row.visit_count() > 0 && row.last_visit() >= visit.last_visit) {
        ++skipped;
        continue;
      }
      import_apply::MergeCounts(visit, row.visit_count(), row.typed_count());
    }
    if (!visit.title.empty()) {
      row.set_title(base::UTF8ToUTF16(visit.title));
    }
    row.set_last_visit(visit.last_visit);
    row.set_visit_count(visit.visit_count);
    row.set_typed_count(visit.typed_count);
    row.set_hidden(false);
    rows.push_back(std::move(row));
  }
  if (rows.empty()) {
    return;
  }
  // Chromium adds one representative visit per URL, but only inserts counts
  // and titles for brand-new rows. Update existing rows after verifying that
  // the corresponding visit was written, then notify the omnibox indexes.
  backend.AddPagesWithDetails(rows, history::SOURCE_OS_MIGRATION_IMPORTED);
  history::URLRows updated;
  for (auto& row : rows) {
    const auto id = row.id() ? row.id() : db.GetRowForURL(row.url(), nullptr);
    history::VisitRow latest;
    if (!id || !backend.GetMostRecentVisitForURL(
                   id, &latest, history::VisitQuery404sPolicy::kInclude404s) ||
        latest.visit_time != row.last_visit() ||
        (row.id() && !db.UpdateURLRow(id, row))) {
      result.errors["history"] = "Some history entries could not be saved.";
      continue;
    }
    if (row.id()) {
      updated.push_back(std::move(row));
    }
    ++result.imported["history"];
  }
  if (!updated.empty()) {
    history::HistoryBackendNotifier& notifier = backend;
    notifier.NotifyURLsModified(updated, /*is_from_expiration=*/false);
  }
}

void WriteIcons(history::HistoryBackend& backend,
                history::URLDatabase& db,
                std::vector<ImportIcon> icons,
                const std::string& category,
                ImportOutcome& result) {
  favicon_base::FaviconUsageDataList mappings;
  std::map<GURL, size_t> indexes;
  for (auto& icon : icons) {
    if (!import_apply::WebUrl(icon.page_url) ||
        !import_apply::WebUrl(icon.icon_url) || icon.png.empty()) {
      continue;
    }
    const auto [it, added] = indexes.emplace(icon.icon_url, mappings.size());
    if (added) {
      auto& mapping = mappings.emplace_back();
      mapping.favicon_url = icon.icon_url;
      mapping.png_data = std::move(icon.png);
    }
    mappings[it->second].urls.insert(icon.page_url);
  }
  if (mappings.empty()) {
    return;
  }
  backend.SetImportedFavicons(mappings);
  for (const auto& mapping : mappings) {
    for (const auto& page : mapping.urls) {
      if (db.GetRowForURL(page, nullptr) &&
          backend.GetFaviconURLsForURL(page).empty()) {
        result.errors.try_emplace(category, "Some site icons could not be saved.");
        return;
      }
    }
  }
}

void WriteHistory(std::vector<ImportVisit> visits,
                  std::vector<ImportIcon> icons,
                  ImportOutcome result,
                  Done done,
                  history::HistoryBackend* backend,
                  history::URLDatabase* db) {
  const std::string category = visits.empty() ? "bookmarks" : "history";
  if (!db) {
    result.errors[category] = "The history database is unavailable.";
  } else {
    if (!visits.empty()) {
      WriteVisits(*backend, *db, std::move(visits), result);
    }
    WriteIcons(*backend, *db, std::move(icons), category, result);
  }
  std::move(done).Run(std::move(result));
}

// AddressDataManager loads initially and writes asynchronously. Observe its
// queue instead of counting an attempted AddProfile as a successful import.
class AddressImport : public base::RefCounted<AddressImport>,
                      public autofill::AddressDataManager::Observer {
 public:
  AddressImport(autofill::AddressDataManager& manager,
                std::vector<ImportAddress> addresses,
                ImportOutcome result,
                Done done)
      : manager_(manager.GetWeakPtr()),
        addresses_(std::move(addresses)),
        result_(std::move(result)),
        done_(std::move(done)) {}

  void Start() {
    deadline_.Start(FROM_HERE, base::Seconds(30),
                    base::BindOnce(&AddressImport::Finish, base::RetainedRef(this)));
    manager_->AddObserver(this);
    OnAddressDataChanged();
  }

  void OnAddressDataChanged() override {
    if (writing_ || manager_->IsAwaitingPendingAddressChanges()) {
      return;
    }
    if (!addresses_.empty()) {
      writing_ = true;
      for (const auto& address : addresses_) {
        Add(address);
      }
      addresses_.clear();
      writing_ = false;
      if (manager_->IsAwaitingPendingAddressChanges()) {
        return;
      }
    }
    Finish();
  }

 private:
  friend class base::RefCounted<AddressImport>;
  ~AddressImport() override = default;

  void Add(const ImportAddress& address) {
    if (address.street.empty()) {
      ++result_.skipped["addresses"];
      return;
    }
    autofill::AutofillProfile profile(
        address.country.empty()
            ? manager_->GetDefaultCountryCodeForNewAddress()
            : autofill::AddressCountryCode(base::ToUpperASCII(address.country)));
    auto set = [&](autofill::FieldType type, const std::string& value) {
      if (!value.empty()) {
        profile.SetRawInfoWithVerificationStatus(
            type, base::UTF8ToUTF16(value), autofill::VerificationStatus::kObserved);
      }
    };
    set(autofill::NAME_FULL, address.name);
    set(autofill::EMAIL_ADDRESS, address.email);
    set(autofill::PHONE_HOME_WHOLE_NUMBER, address.phone);
    set(autofill::ADDRESS_HOME_STREET_ADDRESS, address.street);
    set(autofill::ADDRESS_HOME_CITY, address.city);
    set(autofill::ADDRESS_HOME_STATE, address.state);
    set(autofill::ADDRESS_HOME_ZIP, address.postal_code);
    if (!profile.FinalizeAfterImport()) {
      ++result_.skipped["addresses"];
      return;
    }
    if (std::ranges::any_of(manager_->GetProfiles(), [&](const auto* saved) {
          return saved->Compare(profile) == 0;
        }) ||
        std::ranges::any_of(pending_, [&](const auto& queued) {
          return queued.Compare(profile) == 0;
        })) {
      ++result_.skipped["addresses"];
      return;
    }
    pending_.push_back(profile);
    manager_->AddProfile(profile);
  }

  void Finish() {
    scoped_refptr<AddressImport> keep_alive(this);
    deadline_.Stop();
    if (manager_) {
      manager_->RemoveObserver(this);
    }
    int saved = 0;
    for (const auto& profile : pending_) {
      if (manager_ && manager_->GetProfileByGUID(profile.guid())) {
        ++saved;
      }
    }
    result_.imported["addresses"] = saved;
    if (!addresses_.empty() || static_cast<size_t>(saved) != pending_.size()) {
      result_.errors["addresses"] = "Some addresses could not be saved.";
    }
    std::move(done_).Run(std::move(result_));
  }

  base::WeakPtr<autofill::AddressDataManager> manager_;
  std::vector<ImportAddress> addresses_;
  std::vector<autofill::AutofillProfile> pending_;
  ImportOutcome result_;
  Done done_;
  bool writing_ = false;
  base::OneShotTimer deadline_;
};

// Write through the profile's network service cookie store and count only
// cookies that it accepted. A dropped reply counts as rejected.
void WriteCookies(base::WeakPtr<Profile> profile,
                  std::vector<ImportCookie> cookies,
                  Done done,
                  ImportOutcome result) {
  if (cookies.empty()) {
    std::move(done).Run(std::move(result));
    return;
  }
  auto* manager = profile && !profile->ShutdownStarted()
                      ? profile->GetDefaultStoragePartition()
                            ->GetCookieManagerForBrowserProcess()
                      : nullptr;
  if (!manager) {
    result.errors["cookies"] = "Saving cookies is unavailable.";
    std::move(done).Run(std::move(result));
    return;
  }
  const auto now = base::Time::Now();
  std::vector<std::unique_ptr<net::CanonicalCookie>> valid;
  for (const auto& cookie : cookies) {
    if (auto canonical = import_apply::ToCanonicalCookie(cookie, now)) {
      valid.push_back(std::move(canonical));
    } else {
      ++result.skipped["cookies"];
    }
  }
  if (valid.empty()) {
    std::move(done).Run(std::move(result));
    return;
  }
  auto saved = base::BarrierCallback<bool>(
      valid.size(),
      base::BindOnce(
          [](ImportOutcome result, Done done, std::vector<bool> accepted) {
            const int count =
                static_cast<int>(std::ranges::count(accepted, true));
            result.imported["cookies"] = count;
            result.skipped["cookies"] +=
                static_cast<int>(accepted.size()) - count;
            std::move(done).Run(std::move(result));
          },
          std::move(result), std::move(done)));
  for (const auto& cookie : valid) {
    // The source URL drops a domain cookie's leading dot.
    const GURL source = net::cookie_util::SimulatedCookieSource(
        *cookie, cookie->SecureAttribute() ? "https" : "http");
    manager->SetCanonicalCookie(
        *cookie, source, net::CookieOptions::MakeAllInclusive(),
        base::BindOnce(
            [](base::OnceCallback<void(bool)> reply,
               net::CookieAccessResult access) {
              std::move(reply).Run(access.status.IsInclude());
            },
            mojo::WrapCallbackWithDefaultInvokeIfNotRun(
                base::OnceCallback<void(bool)>(saved), false)));
  }
}

void WriteAddresses(base::WeakPtr<Profile> profile,
                    std::vector<ImportAddress> addresses,
                    Done done,
                    ImportOutcome result) {
  if (!addresses.empty()) {
    auto* data = profile && !profile->ShutdownStarted()
                     ? autofill::PersonalDataManagerFactory::GetForBrowserContext(
                           profile.get())
                     : nullptr;
    if (data && data->address_data_manager().IsAutofillProfileEnabled()) {
      base::MakeRefCounted<AddressImport>(
          data->address_data_manager(), std::move(addresses), std::move(result),
          std::move(done))->Start();
      return;
    }
    result.errors["addresses"] = "Saving addresses is unavailable.";
  }
  std::move(done).Run(std::move(result));
}

void WriteProfile(base::WeakPtr<Profile> profile, ImportData data, Done done) {
  ImportOutcome result;
  result.errors = std::move(data.errors);
  if (!profile || profile->ShutdownStarted() || !profile->IsRegularProfile()) {
    result.errors["profile"] = "Import requires an open, regular profile.";
    std::move(done).Run(std::move(result));
    return;
  }
  if (!data.bookmarks.empty()) {
    auto* model = BookmarkModelFactory::GetForBrowserContext(profile.get());
    if (!model || !profile->GetPrefs()->GetBoolean(
                      bookmarks::prefs::kEditBookmarksEnabled)) {
      result.errors["bookmarks"] = "Saving bookmarks is unavailable.";
    } else if (!model->loaded()) {
      data.errors = std::move(result.errors);
      bookmarks::ScheduleCallbackOnBookmarkModelLoad(
          *model, base::BindOnce(&WriteProfile, profile, std::move(data),
                                 std::move(done)));
      return;
    } else {
      model->BeginExtensiveChanges();
      import_apply::MergeBookmarks(*model, model->bookmark_bar_node(),
                                    data.bookmarks, false, result);
      import_apply::MergeBookmarks(*model, model->other_node(), data.bookmarks,
                                    true, result);
      model->EndExtensiveChanges();
    }
  }
  Done next =
      base::BindOnce(&WriteAddresses, profile, std::move(data.addresses),
                     base::BindOnce(&WriteCookies, profile,
                                    std::move(data.cookies), std::move(done)));
  if (!data.history.empty() || !data.icons.empty()) {
    auto* service = HistoryServiceFactory::GetForProfile(
        profile.get(), ServiceAccessType::IMPLICIT_ACCESS);
    if (service) {
      service->ScheduleDBTaskForUI(base::BindOnce(
          &WriteHistory, std::move(data.history), std::move(data.icons),
          std::move(result), base::BindPostTaskToCurrentDefault(std::move(next))));
      return;
    }
    result.errors[data.history.empty() ? "bookmarks" : "history"] =
        "The history database is unavailable.";
  }
  std::move(next).Run(std::move(result));
}

}  // namespace

void ApplyImport(Profile* profile, ImportData data, Done done) {
  WriteProfile(profile->GetWeakPtr(), std::move(data), std::move(done));
}

}  // namespace squishy_shell
