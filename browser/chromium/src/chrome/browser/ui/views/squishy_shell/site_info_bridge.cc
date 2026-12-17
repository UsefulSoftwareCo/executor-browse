// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/site_info_bridge.h"

#include <optional>
#include <string_view>
#include <utility>

#include "base/auto_reset.h"
#include "base/functional/bind.h"
#include "base/functional/callback.h"
#include "base/scoped_observation.h"
#include "base/strings/strcat.h"
#include "base/time/time.h"
#include "chrome/browser/content_settings/host_content_settings_map_factory.h"
#include "chrome/browser/permissions/permission_decision_auto_blocker_factory.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ssl/chrome_security_state_util.h"
#include "chrome/browser/ui/navigator/browser_navigator.h"
#include "chrome/browser/ui/navigator/browser_navigator_params.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_shell_host.h"
#include "chrome/browser/ui/views/squishy_shell/tabs_bridge.h"
#include "chrome/common/webui_url_constants.h"
#include "components/content_settings/core/browser/host_content_settings_map.h"
#include "components/content_settings/core/browser/permission_settings_info.h"
#include "components/content_settings/core/browser/permission_settings_registry.h"
#include "components/content_settings/core/common/content_settings.h"
#include "components/content_settings/core/common/content_settings_pattern.h"
#include "components/content_settings/core/common/content_settings_types.h"
#include "components/content_settings/core/common/content_settings_utils.h"
#include "components/permissions/permission_decision_auto_blocker.h"
#include "components/security_state/core/security_state.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/browser_context.h"
#include "content/public/browser/browsing_data_filter_builder.h"
#include "content/public/browser/browsing_data_remover.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/navigation_entry.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/ssl_status.h"
#include "content/public/browser/storage_partition.h"
#include "content/public/browser/storage_partition_config.h"
#include "content/public/browser/web_contents.h"
#include "net/base/is_potentially_trustworthy.h"
#include "net/base/registry_controlled_domains/registry_controlled_domain.h"
#include "net/base/url_util.h"
#include "net/cert/x509_certificate.h"
#include "ui/base/page_transition_types.h"
#include "ui/base/window_open_disposition.h"
#include "url/gurl.h"
#include "url/origin.h"
#include "url/url_constants.h"

namespace squishy_shell {

namespace {

// The permissions siteInfo reads and sets, by protocol name, in the order
// siteInfo.get lists them.
struct SitePermission {
  std::string_view name;
  ContentSettingsType (*type)();
};
constexpr SitePermission kSitePermissions[] = {
    {"camera", [] { return ContentSettingsType::MEDIASTREAM_CAMERA; }},
    {"microphone", [] { return ContentSettingsType::MEDIASTREAM_MIC; }},
    // GEOLOCATION, or GEOLOCATION_WITH_OPTIONS (a GeolocationSetting, not a
    // ContentSetting) under kApproximateGeolocationPermission: the
    // PermissionSetting API below reads and writes either.
    {"geolocation", &content_settings::GeolocationContentSettingsType},
    {"notifications", [] { return ContentSettingsType::NOTIFICATIONS; }},
    {"popups", [] { return ContentSettingsType::POPUPS; }},
    {"clipboard", [] { return ContentSettingsType::CLIPBOARD_READ_WRITE; }},
    {"sound", [] { return ContentSettingsType::SOUND; }},
};

const SitePermission* FindSitePermission(std::string_view name) {
  for (const SitePermission& permission : kSitePermissions) {
    if (permission.name == name) {
      return &permission;
    }
  }
  return nullptr;
}

// A setting's protocol name, as Page Info classifies it.
std::string_view SettingName(const content_settings::PermissionSettingsInfo& info,
                             const PermissionSetting& setting) {
  if (info.delegate().IsAnyPermissionAllowed(setting)) {
    return "allow";
  }
  if (info.delegate().IsUndecided(setting)) {
    return "ask";
  }
  return "block";
}

// One entry of siteInfo.get's permissions: `setting` is "default" while no
// rule for the site overrides the profile's default, whose value is
// `effective`.
std::optional<base::DictValue> DescribePermission(HostContentSettingsMap* map,
                                                  const GURL& site,
                                                  const SitePermission& entry) {
  const ContentSettingsType type = entry.type();
  const content_settings::PermissionSettingsInfo* info =
      content_settings::PermissionSettingsRegistry::GetInstance()->Get(type);
  if (!info) {
    return std::nullopt;
  }
  content_settings::SettingInfo setting_info;
  const PermissionSetting setting =
      map->GetPermissionSetting(site, site, type, &setting_info);
  const bool is_set =
      setting_info.primary_pattern != ContentSettingsPattern::Wildcard() ||
      setting_info.secondary_pattern != ContentSettingsPattern::Wildcard();
  const std::string_view effective = SettingName(*info, setting);
  return base::DictValue()
      .Set("type", entry.name)
      .Set("setting", is_set ? effective : "default")
      .Set("effective", effective)
      .Set("isSet", is_set)
      .Set("managed",
           setting_info.source != content_settings::SettingSource::kUser &&
               setting_info.source != content_settings::SettingSource::kNone);
}

// The http(s) site a call is about, as an origin URL ("https://host/"): the
// `origin` parameter, else the page of `tabId` (or of the active tab).
// Internal, file and opaque origins have no site settings.
base::expected<GURL, std::string> SiteUrl(TabsBridge& tabs,
                                          const base::DictValue& params) {
  GURL url;
  if (const base::Value* origin = params.Find("origin")) {
    if (!origin->is_string()) {
      return base::unexpected(std::string("origin must be a string"));
    }
    url = GURL(origin->GetString());
  } else {
    base::expected<tabs::TabInterface*, std::string> tab =
        tabs.FindTabOrActive(params);
    if (!tab.has_value()) {
      return base::unexpected(tab.error());
    }
    url = (*tab)->GetContents()->GetLastCommittedURL();
  }
  if (!url.is_valid() || !url.SchemeIsHTTPOrHTTPS()) {
    return base::unexpected(
        std::string("Only http(s) sites have site settings and data"));
  }
  return url::Origin::Create(url).GetURL();
}

// Answers siteInfo.clearData once the BrowsingDataRemover is done, then goes.
class ClearDataObserver : public content::BrowsingDataRemover::Observer {
 public:
  ClearDataObserver(content::BrowsingDataRemover* remover,
                    std::string site,
                    RpcCallback callback)
      : site_(std::move(site)), callback_(std::move(callback)) {
    observation_.Observe(remover);
  }
  ClearDataObserver(const ClearDataObserver&) = delete;
  ClearDataObserver& operator=(const ClearDataObserver&) = delete;
  ~ClearDataObserver() override = default;

  // content::BrowsingDataRemover::Observer:
  void OnBrowsingDataRemoverDone(uint64_t failed_data_types) override {
    RpcCallback callback = std::move(callback_);
    std::string site = std::move(site_);
    delete this;
    if (failed_data_types) {
      std::move(callback).Run(
          Error("Some of " + site + "'s data could not be cleared"));
      return;
    }
    std::move(callback).Run(
        Ok(base::DictValue().Set("ok", true).Set("site", site)));
  }

 private:
  std::string site_;
  RpcCallback callback_;
  base::ScopedObservation<content::BrowsingDataRemover,
                          content::BrowsingDataRemover::Observer>
      observation_{this};
};

}  // namespace

SiteInfoBridge::SiteInfoBridge(SquishyShellHost& host) : host_(host) {}

SiteInfoBridge::~SiteInfoBridge() = default;

// static
std::string SiteInfoBridge::SecurityState(content::WebContents* contents) {
  switch (chrome_security_state::GetSecurityLevel(contents)) {
    case security_state::SECURE:
      return "secure";
    case security_state::DANGEROUS:
      return "error";
    case security_state::WARNING:
      return "insecure";
    default:
      return contents->GetVisibleURL().SchemeIs(url::kHttpScheme) ? "insecure"
                                                                  : "neutral";
  }
}

void SiteInfoBridge::RegisterMethods(MethodTable& methods) {
  auto add = [&](const char* name, auto handler) {
    methods.Add(name, base::BindRepeating(handler, weak_factory_.GetWeakPtr()));
  };
  add("siteInfo.get", &SiteInfoBridge::Get);
  add("siteInfo.setPermission", &SiteInfoBridge::SetPermission);
  add("siteInfo.clearData", &SiteInfoBridge::ClearData);
  add("siteInfo.openSettings", &SiteInfoBridge::OpenSettings);
}

void SiteInfoBridge::Get(const base::DictValue& params, RpcCallback callback) {
  ASSIGN_OR_RETURN(tabs::TabInterface * tab,
                   host_->tabs().FindTabOrActive(params),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  content::WebContents* contents = tab->GetContents();
  // The committed page: its permissions and certificate, not those of a
  // navigation still in flight.
  const GURL url = contents->GetLastCommittedURL().is_valid()
                       ? contents->GetLastCommittedURL()
                       : contents->GetVisibleURL();
  base::DictValue result;
  result.Set("tabId", TabsBridge::IdOf(tab));
  result.Set("url", url.spec());
  result.Set("origin", url::Origin::Create(url).Serialize());
  result.Set("securityState", SecurityState(contents));

  if (content::NavigationEntry* entry =
          contents->GetController().GetLastCommittedEntry();
      entry && url.SchemeIsCryptographic() && entry->GetSSL().certificate) {
    const net::X509Certificate& certificate = *entry->GetSSL().certificate;
    result.Set("certSubject", certificate.subject().GetDisplayName());
    // The issuing organization ("Let's Encrypt") reads better than its
    // intermediate's common name ("R11").
    const net::CertPrincipal& issuer = certificate.issuer();
    result.Set("certIssuer", issuer.organization_names.empty()
                                 ? issuer.GetDisplayName()
                                 : issuer.organization_names.front());
    if (!certificate.valid_expiry().is_null()) {
      result.Set("certValidUntil", JsTime(certificate.valid_expiry()));
    }
  }

  base::ListValue permissions;
  if (url.SchemeIsHTTPOrHTTPS()) {
    const GURL site = url::Origin::Create(url).GetURL();
    HostContentSettingsMap* map = HostContentSettingsMapFactory::GetForProfile(
        Profile::FromBrowserContext(contents->GetBrowserContext()));
    for (const SitePermission& entry : kSitePermissions) {
      if (std::optional<base::DictValue> permission =
              DescribePermission(map, site, entry)) {
        permissions.Append(std::move(*permission));
      }
    }
  }
  result.Set("permissions", std::move(permissions));
  std::move(callback).Run(Ok(std::move(result)));
}

void SiteInfoBridge::SetPermission(const base::DictValue& params,
                                   RpcCallback callback) {
  auto fail = [&](std::string error) {
    std::move(callback).Run(Error(std::move(error)));
  };
  ASSIGN_OR_RETURN(std::string type_name, ReqString(params, "type"), fail);
  ASSIGN_OR_RETURN(std::string setting_name, ReqString(params, "setting"),
                   fail);
  const SitePermission* entry = FindSitePermission(type_name);
  if (!entry) {
    fail(
        "type must be camera, microphone, geolocation, notifications, popups, "
        "clipboard or sound");
    return;
  }
  std::optional<ContentSetting> content_setting;
  if (setting_name == "allow") {
    content_setting = CONTENT_SETTING_ALLOW;
  } else if (setting_name == "block") {
    content_setting = CONTENT_SETTING_BLOCK;
  } else if (setting_name == "ask") {
    content_setting = CONTENT_SETTING_ASK;
  } else if (setting_name != "default") {
    fail("setting must be allow, block, ask or default");
    return;
  }
  ASSIGN_OR_RETURN(GURL site, SiteUrl(host_->tabs(), params), fail);

  const ContentSettingsType type = entry->type();
  const content_settings::PermissionSettingsInfo* info =
      content_settings::PermissionSettingsRegistry::GetInstance()->Get(type);
  if (!info) {
    fail("The " + type_name + " permission is not available here");
    return;
  }
  // "default" removes the site's rule (CONTENT_SETTING_DEFAULT).
  std::optional<PermissionSetting> setting;
  if (content_setting) {
    setting = info->delegate().ToPermissionSetting(*content_setting);
    if (!info->delegate().IsValid(*setting)) {
      fail(base::StrCat({type_name, " cannot be set to ", setting_name}));
      return;
    }
  }
  HostContentSettingsMap* map =
      HostContentSettingsMapFactory::GetForProfile(host_->profile());
  if (setting && map->IsRestrictedToSecureOrigins(type) &&
      !net::IsUrlPotentiallyTrustworthy(site)) {
    fail(base::StrCat(
        {type_name, " can only be set for secure (https) sites"}));
    return;
  }
  // Policy, extension and supervision rules are not the person's to change.
  if (!map->CanSetNarrowestContentSetting(site, site, type)) {
    fail(base::StrCat({"The ", type_name, " setting of ",
                       url::Origin::Create(site).Serialize(),
                       " is managed"}));
    return;
  }
  // As Page Info: a site no longer blocked gets out of embargo too (else
  // repeated dismissals keep blocking its prompts), and the narrowest rule
  // that decides the setting changes, so "default" removes it.
  if (!setting || !info->delegate().IsBlocked(*setting)) {
    if (permissions::PermissionDecisionAutoBlocker* blocker =
            PermissionDecisionAutoBlockerFactory::GetForProfile(
                host_->profile())) {
      blocker->RemoveEmbargoAndResetCounts(site, type);
    }
  }
  map->SetNarrowestContentSetting(site, site, type, setting);

  base::DictValue result;
  result.Set("ok", true);
  if (std::optional<base::DictValue> permission =
          DescribePermission(map, site, *entry)) {
    result.Set("permission", std::move(*permission));
  }
  std::move(callback).Run(Ok(std::move(result)));
}

void SiteInfoBridge::ClearData(const base::DictValue& params,
                               RpcCallback callback) {
  auto fail = [&](std::string error) {
    std::move(callback).Run(Error(std::move(error)));
  };
  // The tab says whose data: its Space's StoragePartition holds the site's
  // cookies, storage and cache, and the remover clears the default one's
  // unless told which.
  ASSIGN_OR_RETURN(tabs::TabInterface * tab,
                   host_->tabs().FindTabOrActive(params), fail);
  content::WebContents* contents = tab->GetContents();
  if (Profile::FromBrowserContext(contents->GetBrowserContext()) !=
      host_->profile()) {
    fail("Tab " + TabsBridge::IdOf(tab) + " is not in this window's profile");
    return;
  }
  const GURL page = contents->GetLastCommittedURL();
  if (!page.is_valid() || !page.SchemeIsHTTPOrHTTPS()) {
    fail("Only http(s) sites have site settings and data");
    return;
  }
  const url::Origin page_origin = url::Origin::Create(page);
  // An `origin` is the tab's site when the call was made: a tab since
  // navigated to another site must not have that site's data cleared.
  if (const base::Value* origin = params.Find("origin")) {
    if (!origin->is_string()) {
      fail("origin must be a string");
      return;
    }
    if (!page_origin.IsSameOriginWith(GURL(origin->GetString()))) {
      fail("Tab " + TabsBridge::IdOf(tab) + " is no longer on " +
           origin->GetString());
      return;
    }
  }
  const GURL site = page_origin.GetURL();
  // Cookies are scoped to a registrable domain, not an origin (an origin
  // filter cannot delete cookies): the site's whole domain is cleared, as
  // Chromium's own per-site deletions do.
  std::string domain = net::registry_controlled_domains::GetDomainAndRegistry(
      site, net::registry_controlled_domains::INCLUDE_PRIVATE_REGISTRIES);
  if (domain.empty()) {
    // An IP address or an internal hostname (localhost).
    domain = site.GetHost();
  }
  std::unique_ptr<content::BrowsingDataFilterBuilder> filter =
      content::BrowsingDataFilterBuilder::Create(
          content::BrowsingDataFilterBuilder::Mode::kDelete);
  filter->AddRegisterableDomain(domain);
  // Only the tab's Space: every data type below lives in a StoragePartition.
  filter->SetStoragePartitionConfig(
      contents->GetPrimaryMainFrame()->GetStoragePartition()->GetConfig());
  content::BrowsingDataRemover* remover =
      contents->GetBrowserContext()->GetBrowsingDataRemover();
  // Owns itself until the remover is done.
  auto* observer = new ClearDataObserver(remover, domain, std::move(callback));
  remover->RemoveWithFilterAndReply(
      base::Time(), base::Time::Max(),
      content::BrowsingDataRemover::DATA_TYPE_COOKIES |
          content::BrowsingDataRemover::DATA_TYPE_DOM_STORAGE |
          content::BrowsingDataRemover::DATA_TYPE_CACHE,
      content::BrowsingDataRemover::ORIGIN_TYPE_UNPROTECTED_WEB,
      std::move(filter), observer);
}

void SiteInfoBridge::OpenSettings(const base::DictValue& params,
                                  RpcCallback callback) {
  // The site's own settings page, or the content settings of every site
  // when the tab's page is not an http(s) site (chrome://, file:). An
  // `origin` must be an http(s) one.
  GURL destination(chrome::kChromeUIContentSettingsURL);
  GURL page;
  if (params.Find("origin")) {
    ASSIGN_OR_RETURN(page, SiteUrl(host_->tabs(), params),
                     [&](std::string error) {
                       std::move(callback).Run(Error(std::move(error)));
                     });
  } else {
    ASSIGN_OR_RETURN(tabs::TabInterface * tab,
                     host_->tabs().FindTabOrActive(params),
                     [&](std::string error) {
                       std::move(callback).Run(Error(std::move(error)));
                     });
    page = tab->GetContents()->GetLastCommittedURL();
  }
  if (page.is_valid() && page.SchemeIsHTTPOrHTTPS()) {
    destination = net::AppendQueryParameter(
        GURL(chrome::kChromeUISettingsURL).Resolve(chrome::kSiteDetailsSubpage),
        "site", url::Origin::Create(page).Serialize());
  }
  NavigateParams nav(host_->browser(), destination, ui::PAGE_TRANSITION_TYPED);
  nav.disposition = WindowOpenDisposition::NEW_FOREGROUND_TAB;
  nav.window_action = NavigateParams::WindowAction::kNoAction;
  {
    // As tabs.create: the new tab's activation is this call's.
    base::AutoReset<bool> own = host_->OwnTabActivation();
    ::Navigate(&nav);
  }
  tabs::TabInterface* tab = nav.navigated_or_inserted_contents
                                ? tabs::TabInterface::MaybeGetFromContents(
                                      nav.navigated_or_inserted_contents)
                                : nullptr;
  if (!tab) {
    std::move(callback).Run(Error("The settings page could not be opened"));
    return;
  }
  base::DictValue result;
  result.Set("ok", true);
  result.Set("tabId", TabsBridge::IdOf(tab));
  // Settings never open in an incognito window: Navigate() picks a regular
  // one, which declares its own focus.
  if (tab->GetBrowserWindowInterface() == host_->browser()) {
    host_->DeclareFocusTarget(SquishyShellHost::FocusTargetKind::kTab, tab);
  }
  host_->tabs().FlushNow();
  std::move(callback).Run(Ok(std::move(result)));
}

}  // namespace squishy_shell
