// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/import_cookies.h"

#include <algorithm>
#include <array>
#include <map>
#include <set>
#include <tuple>
#include <utility>
#include <vector>

#include "base/compiler_specific.h"
#include "base/containers/span.h"
#include "base/files/file_util.h"
#include "base/no_destructor.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "base/synchronization/lock.h"
#include "base/time/time.h"
#include "build/build_config.h"
#include "chrome/browser/ui/views/squishy_shell/import_sources.h"
#include "chrome/browser/ui/views/squishy_shell/import_sql.h"
#include "crypto/aead.h"
#include "crypto/aes_cbc.h"
#include "crypto/hash.h"
#include "third_party/boringssl/src/include/openssl/evp.h"
#include "third_party/sqlite/sqlite3.h"

#if BUILDFLAG(IS_MAC) || BUILDFLAG(IS_LINUX)
#include "base/process/launch.h"
#endif

#if BUILDFLAG(IS_MAC)
#include <Security/Security.h>

#include "crypto/apple/security_framework_lock.h"
#endif

#if BUILDFLAG(IS_WIN)
#include <windows.h>

#include <wincrypt.h>

#include "base/base64.h"
#include "base/json/json_reader.h"
#include "base/values.h"
#include "base/win/scoped_localalloc.h"
#endif

namespace squishy_shell {
namespace {

// From this cookie database version on, every plaintext value starts with
// SHA-256(host_key), binding the value to its host.
constexpr int kDomainHashVersion = 24;
constexpr size_t kDomainHashLength = crypto::hash::kSha256Size;
constexpr size_t kPrefixLength = 3;
constexpr size_t kCbcKeyLength = 16;
constexpr size_t kGcmKeyLength = 32;
constexpr size_t kGcmNonceLength = 12;
constexpr size_t kGcmTagLength = 16;

constexpr char kReadError[] =
    "Couldn't read this data. Check file access and retry.";
constexpr char kDecryptError[] =
    "Couldn't decrypt any cookies. Allow access to the browser's Safe Storage "
    "key when asked (Keychain, keyring or Windows profile) and retry.";
constexpr char kAppBoundError[] =
    "This browser protects its cookies with app-bound encryption, which only "
    "the browser itself can unlock.";

bool IsFirefoxFamily(std::string_view browser) {
  return browser == "firefox" || browser == "zen";
}

bool IsChromiumFamily(std::string_view browser) {
  return !browser.empty() && browser != "safari" && !IsFirefoxFamily(browser);
}

bool IsKnownPrefix(base::span<const uint8_t> prefix) {
  return prefix.size() == kPrefixLength && prefix[0] == 'v' &&
         prefix[1] == '1' && (prefix[2] == '0' || prefix[2] == '1');
}

std::string PrefixOf(base::span<const uint8_t> encrypted) {
  if (encrypted.size() < kPrefixLength) {
    return {};
  }
  const auto prefix = encrypted.first<kPrefixLength>();
  return std::string(prefix.begin(), prefix.end());
}

// Chromium's macOS/Linux os_crypt key: PBKDF2-HMAC-SHA1 over "saltysalt",
// 1003 rounds on macOS and one round on Linux, 128 bits.
std::optional<std::vector<uint8_t>> DeriveCbcKey(std::string_view password,
                                                 bool is_mac) {
  constexpr std::string_view kSalt = "saltysalt";
  std::vector<uint8_t> key(kCbcKeyLength);
  if (!PKCS5_PBKDF2_HMAC_SHA1(password.data(), password.size(),
                              reinterpret_cast<const uint8_t*>(kSalt.data()),
                              kSalt.size(), is_mac ? 1003 : 1, key.size(),
                              key.data())) {
    return std::nullopt;
  }
  return key;
}

// The key material ReadBrowserSafeStoragePassword returns, ready to decrypt:
// a derived AES-128 key on macOS/Linux and the raw AES-256 key on Windows.
std::optional<std::vector<uint8_t>> PrepareKey(std::string_view material,
                                               bool is_mac,
                                               bool is_win) {
  if (is_win) {
    if (material.size() != kGcmKeyLength) {
      return std::nullopt;
    }
    return std::vector<uint8_t>(material.begin(), material.end());
  }
  return DeriveCbcKey(material, is_mac);
}

std::optional<std::string> DecryptWithKey(base::span<const uint8_t> encrypted,
                                          base::span<const uint8_t> key,
                                          bool is_win,
                                          bool has_domain_hash,
                                          std::string_view host_key,
                                          bool require_utf8 = true) {
  if (encrypted.size() <= kPrefixLength ||
      !IsKnownPrefix(encrypted.first<kPrefixLength>())) {
    return std::nullopt;
  }
  const auto body = encrypted.subspan(kPrefixLength);
  std::optional<std::vector<uint8_t>> plain;
  if (is_win) {
    if (key.size() != kGcmKeyLength ||
        body.size() < kGcmNonceLength + kGcmTagLength) {
      return std::nullopt;
    }
    plain = crypto::aead::Open(crypto::aead::AES_256_GCM, key,
                               body.subspan(kGcmNonceLength),
                               body.first(kGcmNonceLength), {});
  } else {
    if (key.size() != kCbcKeyLength || body.empty() ||
        body.size() % crypto::aes_cbc::kBlockSize != 0) {
      return std::nullopt;
    }
    std::array<uint8_t, crypto::aes_cbc::kBlockSize> iv;
    iv.fill(' ');
    plain = crypto::aes_cbc::Decrypt(key, iv, body);
  }
  if (!plain) {
    return std::nullopt;
  }
  base::span<const uint8_t> value(*plain);
  if (has_domain_hash) {
    if (value.size() < kDomainHashLength ||
        !std::ranges::equal(value.first(kDomainHashLength),
                            crypto::hash::Sha256(host_key))) {
      return std::nullopt;
    }
    value = value.subspan(kDomainHashLength);
  }
  std::string text(value.begin(), value.end());
  if (require_utf8 && !base::IsStringUTF8(text)) {
    return std::nullopt;
  }
  return text;
}

#if BUILDFLAG(IS_MAC) || BUILDFLAG(IS_LINUX)
// Runs a helper that prints a secret on stdout. Its stderr is discarded.
std::optional<std::string> SecretOutput(std::vector<std::string> argv) {
  std::string output;
  if (!base::GetAppOutput(argv, &output)) {
    return std::nullopt;
  }
  while (!output.empty() && (output.back() == '\n' || output.back() == '\r')) {
    output.pop_back();
  }
  if (output.empty()) {
    return std::nullopt;
  }
  return output;
}
#endif

#if BUILDFLAG(IS_MAC)
std::optional<std::string> KeychainPassword(std::string_view service) {
  {
    // May show the system "allow access" prompt for the source browser's item.
    base::AutoLock lock(crypto::apple::GetSecurityFrameworkLock());
    UInt32 length = 0;
    void* data = nullptr;
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    const OSStatus status = SecKeychainFindGenericPassword(
        nullptr, static_cast<UInt32>(service.size()), service.data(), 0,
        nullptr, &length, &data, nullptr);
#pragma clang diagnostic pop
    if (status == errSecSuccess && data) {
      // SAFETY: Keychain returns exactly |length| bytes at |data|.
      const auto bytes = UNSAFE_BUFFERS(
          base::span(static_cast<const char*>(data), static_cast<size_t>(length)));
      std::string password(bytes.begin(), bytes.end());
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
      SecKeychainItemFreeContent(nullptr, data);
#pragma clang diagnostic pop
      if (!password.empty()) {
        return password;
      }
    }
    // The user denied access; don't ask a second time through the CLI.
    if (status == errSecUserCanceled || status == errSecAuthFailed) {
      return std::nullopt;
    }
  }
  // The legacy API can fail where the CLI still works (e.g. data protection
  // keychains); `security` shows its own access prompt.
  return SecretOutput({"/usr/bin/security", "find-generic-password", "-w", "-s",
                       std::string(service)});
}
#endif

#if BUILDFLAG(IS_WIN)
std::optional<std::string> LocalStateKey(const ImportSource& source) {
  const auto state = base::JSONReader::ReadDict(
      ReadImportFile(source.path.DirName().AppendASCII("Local State"),
                     16 * 1024 * 1024),
      base::JSON_PARSE_RFC);
  const auto* encoded =
      state ? state->FindStringByDottedPath("os_crypt.encrypted_key") : nullptr;
  if (!encoded) {
    return std::nullopt;
  }
  auto wrapped = base::Base64Decode(*encoded);
  constexpr std::string_view kDpapiPrefix = "DPAPI";
  if (!wrapped || wrapped->size() <= kDpapiPrefix.size() ||
      !std::ranges::equal(base::span(*wrapped).first(kDpapiPrefix.size()),
                          base::as_byte_span(kDpapiPrefix))) {
    return std::nullopt;
  }
  const auto ciphertext = base::span(*wrapped).subspan(kDpapiPrefix.size());
  DATA_BLOB input = {};
  input.pbData = const_cast<BYTE*>(ciphertext.data());
  input.cbData = static_cast<DWORD>(ciphertext.size());
  DATA_BLOB output = {};
  if (!::CryptUnprotectData(&input, nullptr, nullptr, nullptr, nullptr, 0,
                            &output)) {
    return std::nullopt;
  }
  auto owned = base::win::TakeLocalAlloc(output.pbData);
  // SAFETY: CryptUnprotectData returns exactly cbData bytes at pbData.
  const auto bytes = UNSAFE_BUFFERS(base::span(
      reinterpret_cast<const char*>(owned.get()),
      static_cast<size_t>(output.cbData)));
  std::string key(bytes.begin(), bytes.end());
  if (key.size() != kGcmKeyLength) {
    return std::nullopt;
  }
  return key;
}
#endif

base::Time WindowsEpochTime(int64_t microseconds) {
  return microseconds > 0 ? base::Time::FromDeltaSinceWindowsEpoch(
                                base::Microseconds(microseconds))
                          : base::Time();
}

base::Time UnixMicrosTime(int64_t microseconds) {
  return microseconds > 0
             ? base::Time::UnixEpoch() + base::Microseconds(microseconds)
             : base::Time();
}

base::span<const uint8_t> SqlBlob(sqlite3_stmt* row, int index) {
  if (sqlite3_column_type(row, index) != SQLITE_BLOB) {
    return {};
  }
  const auto* data =
      static_cast<const uint8_t*>(sqlite3_column_blob(row, index));
  const int size = sqlite3_column_bytes(row, index);
  if (!data || size <= 0) {
    return {};
  }
  // SAFETY: sqlite3_column_bytes returns the exact BLOB length. The view
  // doesn't outlive the current row.
  return UNSAFE_BUFFERS(base::span(data, static_cast<size_t>(size)));
}

int64_t NowSinceWindowsEpoch() {
  return base::Time::Now().ToDeltaSinceWindowsEpoch().InMicroseconds();
}

// A Chromium database stores one cookie per (host, name, path) and also per
// partition, source scheme and port. Partitioned cookies have no place in the
// imported jar; of the rest, the most recently used copy wins.
std::string LivePartitionlessQuery(const char* columns, bool partitions) {
  return base::StrCat(
      {"SELECT ", columns,
       " FROM cookies WHERE (has_expires=0 OR expires_utc=0 OR expires_utc>",
       base::NumberToString(NowSinceWindowsEpoch()), ")",
       partitions ? " AND top_frame_site_key=''" : ""});
}

std::string FirefoxQuery(const char* columns) {
  // Container and partitioned (first-party isolated) cookies carry origin
  // attributes; only the default jar is imported.
  return base::StrCat(
      {"SELECT ", columns, " FROM moz_cookies WHERE originAttributes=''"});
}

// Firefox stored expiry in seconds and newer versions store milliseconds.
// Seconds values stay below 1e11 until the year 5138.
base::Time FirefoxExpiry(int64_t expiry) {
  if (expiry <= 0) {
    return base::Time();
  }
  return expiry < 100'000'000'000LL
             ? base::Time::FromSecondsSinceUnixEpoch(expiry)
             : base::Time::FromMillisecondsSinceUnixEpoch(expiry);
}

int ChromiumSameSite(int value) {
  return value >= 0 && value <= 2 ? value : -1;
}

// Firefox: 0 none, 1 lax, 2 strict, 256 unset. Chromium rejects SameSite=None
// without Secure, which Firefox stores for cookies that never set SameSite.
int FirefoxSameSite(int value, bool secure) {
  if (value == 1 || value == 2) {
    return value;
  }
  return value == 0 && secure ? 0 : -1;
}

void Finish(std::vector<ImportCookie> cookies, ImportData& data) {
  // Most recently used first, so a jar limit drops the least useful ones.
  std::ranges::stable_sort(cookies, [](const auto& a, const auto& b) {
    return a.last_access_time > b.last_access_time;
  });
  std::set<std::tuple<std::string, std::string, std::string>> seen;
  for (auto& cookie : cookies) {
    if (!seen.emplace(cookie.host_key, cookie.name, cookie.path).second) {
      continue;
    }
    if (data.cookies.size() >= kImportMaxCookies) {
      ++data.omitted["cookies"];
      continue;
    }
    data.cookies.push_back(std::move(cookie));
  }
}

bool ReadChromiumCookies(const ImportSource& source,
                         ImportDatabase& db,
                         ImportData& data) {
  constexpr bool kIsMac = BUILDFLAG(IS_MAC);
  constexpr bool kIsWin = BUILDFLAG(IS_WIN);
  int64_t version = 0;
  db.Read("SELECT value FROM meta WHERE key='version'", [&](sqlite3_stmt* row) {
    base::StringToInt64(SqlText(row, 0), &version);
    return false;
  });
  const bool has_domain_hash = version >= kDomainHashVersion;

  // Loaded lazily, once per prefix, so a profile without encrypted cookies
  // never touches the keychain.
  std::map<std::string, std::optional<std::vector<uint8_t>>> keys;
  std::vector<ImportCookie> cookies;
  size_t encrypted = 0, decrypted = 0, app_bound = 0;
  constexpr char kColumns[] =
      "host_key,name,value,encrypted_value,path,creation_utc,expires_utc,"
      "last_access_utc,is_secure,is_httponly,samesite,has_expires";
  auto visit = [&](sqlite3_stmt* row) {
    ImportCookie cookie;
    cookie.host_key = SqlText(row, 0);
    if (cookie.host_key.empty()) {
      return true;
    }
    cookie.name = SqlText(row, 1);
    const auto blob = SqlBlob(row, 3);
    if (blob.empty()) {
      cookie.value = SqlText(row, 2);
    } else {
      ++encrypted;
      const auto prefix = PrefixOf(blob);
      if (prefix != "v10" && prefix != "v11") {
        app_bound += prefix == "v20";
        return true;
      }
      auto key = keys.find(prefix);
      if (key == keys.end()) {
        std::optional<std::vector<uint8_t>> prepared;
        if (auto material = ReadBrowserSafeStoragePassword(source, prefix)) {
          prepared = PrepareKey(*material, kIsMac, kIsWin);
        }
        key = keys.emplace(prefix, std::move(prepared)).first;
      }
      if (!key->second) {
        return true;
      }
      auto value = DecryptWithKey(blob, *key->second, kIsWin, has_domain_hash,
                                  cookie.host_key);
      if (!value) {
        return true;
      }
      ++decrypted;
      cookie.value = std::move(*value);
    }
    cookie.path = SqlText(row, 4);
    if (cookie.path.empty()) {
      cookie.path = "/";
    }
    cookie.creation_time = WindowsEpochTime(sqlite3_column_int64(row, 5));
    if (sqlite3_column_int(row, 11) != 0) {
      cookie.expiry_time = WindowsEpochTime(sqlite3_column_int64(row, 6));
    }
    cookie.last_access_time = WindowsEpochTime(sqlite3_column_int64(row, 7));
    cookie.secure = sqlite3_column_int(row, 8) != 0;
    cookie.http_only = sqlite3_column_int(row, 9) != 0;
    cookie.same_site = ChromiumSameSite(sqlite3_column_int(row, 10));
    cookies.push_back(std::move(cookie));
    return true;
  };
  // Databases older than version 13 have no partition column.
  bool read = false;
  for (bool partitions : {true, false}) {
    cookies.clear();
    encrypted = decrypted = app_bound = 0;
    if (db.Read(LivePartitionlessQuery(kColumns, partitions).c_str(), visit)) {
      read = true;
      break;
    }
  }
  if (!read) {
    data.errors["cookies"] = kReadError;
    return false;
  }
  if (encrypted > 0 && decrypted == 0) {
    data.errors["cookies"] =
        app_bound == encrypted ? kAppBoundError : kDecryptError;
    return false;
  }
  Finish(std::move(cookies), data);
  return true;
}

bool ReadFirefoxCookies(ImportDatabase& db, ImportData& data) {
  const int64_t now = base::Time::Now().InMillisecondsSinceUnixEpoch();
  std::vector<ImportCookie> cookies;
  const bool read = db.Read(
      FirefoxQuery("host,name,value,path,creationTime,expiry,lastAccessed,"
                   "isSecure,isHttpOnly,sameSite")
          .c_str(),
      [&](sqlite3_stmt* row) {
        ImportCookie cookie;
        cookie.host_key = SqlText(row, 0);
        if (cookie.host_key.empty()) {
          return true;
        }
        cookie.expiry_time = FirefoxExpiry(sqlite3_column_int64(row, 5));
        if (!cookie.expiry_time.is_null() &&
            cookie.expiry_time.InMillisecondsSinceUnixEpoch() <= now) {
          return true;
        }
        cookie.name = SqlText(row, 1);
        cookie.value = SqlText(row, 2);
        cookie.path = SqlText(row, 3);
        if (cookie.path.empty()) {
          cookie.path = "/";
        }
        cookie.creation_time = UnixMicrosTime(sqlite3_column_int64(row, 4));
        cookie.last_access_time = UnixMicrosTime(sqlite3_column_int64(row, 6));
        cookie.secure = sqlite3_column_int(row, 7) != 0;
        cookie.http_only = sqlite3_column_int(row, 8) != 0;
        cookie.same_site =
            FirefoxSameSite(sqlite3_column_int(row, 9), cookie.secure);
        cookies.push_back(std::move(cookie));
        return true;
      });
  if (!read) {
    data.errors["cookies"] = kReadError;
    return false;
  }
  Finish(std::move(cookies), data);
  return true;
}

}  // namespace

base::FilePath FindCookieDatabase(const ImportSource& source) {
  std::vector<base::FilePath> candidates;
  if (IsFirefoxFamily(source.browser)) {
    candidates.push_back(source.path.AppendASCII("cookies.sqlite"));
  } else if (IsChromiumFamily(source.browser)) {
    // Chromium moved the database into Network/ in version 96 and leaves a
    // stale copy behind; prefer the current location.
    candidates.push_back(
        source.path.AppendASCII("Network").AppendASCII("Cookies"));
    candidates.push_back(source.path.AppendASCII("Cookies"));
  }
  for (const auto& path : candidates) {
    if (IsImportFile(path)) {
      return path;
    }
  }
  return {};
}

std::string_view BrowserKeychainService(std::string_view browser) {
  static constexpr std::pair<std::string_view, std::string_view> kServices[] = {
      {"executor", "Executor Browser Storage Key"},
      {"helium", "Helium Storage Key"},
      {"chrome", "Chrome Safe Storage"},
      {"arc", "Arc Safe Storage"},
      {"brave", "Brave Safe Storage"},
      {"chromium", "Chromium Safe Storage"},
      {"edge", "Microsoft Edge Safe Storage"},
      {"vivaldi", "Vivaldi Safe Storage"},
      {"dia", "Dia Safe Storage"},
      {"aside", "Aside Safe Storage"},
  };
  for (const auto& [slug, service] : kServices) {
    if (slug == browser) {
      return service;
    }
  }
  return {};
}

std::string_view BrowserSecretApplication(std::string_view browser) {
  static constexpr std::pair<std::string_view, std::string_view> kApps[] = {
      {"executor", "executor-browser"},
      {"helium", "helium"},
      {"chrome", "chrome"},
      {"arc", "arc"},
      {"brave", "brave"},
      {"chromium", "chromium"},
      {"edge", "edge"},
      {"vivaldi", "vivaldi"},
      {"dia", "dia"},
      {"aside", "aside"},
  };
  for (const auto& [slug, application] : kApps) {
    if (slug == browser) {
      return application;
    }
  }
  return {};
}

struct CachedPassword {
  std::string material;
  base::TimeTicks expires;
};

std::optional<std::string> ReadBrowserSafeStoragePasswordUncached(
    const ImportSource& source,
    std::string_view prefix) {
#if BUILDFLAG(IS_MAC)
  const auto service = BrowserKeychainService(source.browser);
  if (prefix != "v10" || service.empty()) {
    return std::nullopt;
  }
  return KeychainPassword(service);
#elif BUILDFLAG(IS_LINUX)
  if (prefix == "v10") {
    // Chromium's fixed password when no keyring was available.
    return std::string("peanuts");
  }
  const auto application = BrowserSecretApplication(source.browser);
  if (application.empty()) {
    return std::nullopt;
  }
  return SecretOutput(
      {"secret-tool", "lookup", "application", std::string(application)});
#elif BUILDFLAG(IS_WIN)
  return LocalStateKey(source);
#else
  return std::nullopt;
#endif
}

std::optional<std::string> ReadBrowserSafeStoragePassword(
    const ImportSource& source,
    std::string_view prefix) {
  if (prefix != "v10" && prefix != "v11") {
    return std::nullopt;
  }
  // Cache briefly so importing both cookies and encrypted tabs prompts the OS
  // keychain at most once.
  static base::NoDestructor<base::Lock> cache_lock;
  static base::NoDestructor<
      std::map<std::tuple<std::string, base::FilePath, std::string>,
               CachedPassword>>
      cache;
  const auto cache_key =
      std::make_tuple(source.browser, source.path.DirName(),
                      std::string(prefix));
  const auto now = base::TimeTicks::Now();
  {
    base::AutoLock guard(*cache_lock);
    if (auto it = cache->find(cache_key);
        it != cache->end() && it->second.expires > now) {
      return it->second.material;
    }
  }
  auto material = ReadBrowserSafeStoragePasswordUncached(source, prefix);
  if (material) {
    base::AutoLock guard(*cache_lock);
    (*cache)[cache_key] = {*material, now + base::Seconds(60)};
  }
  return material;
}

std::optional<std::vector<uint8_t>> PrepareChromiumKey(
    std::string_view key_material,
    bool is_mac,
    bool is_win) {
  return PrepareKey(key_material, is_mac, is_win);
}

std::optional<std::string> DecryptChromiumWithKey(
    base::span<const uint8_t> encrypted,
    base::span<const uint8_t> key,
    bool is_win,
    bool has_domain_hash,
    std::string_view host_key,
    bool require_utf8) {
  return DecryptWithKey(encrypted, key, is_win, has_domain_hash, host_key,
                        require_utf8);
}

std::optional<std::string> DecryptChromiumValue(
    base::span<const uint8_t> encrypted,
    std::string_view key_material,
    bool is_mac,
    bool is_win,
    bool has_domain_hash,
    std::string_view host_key) {
  const auto key = PrepareKey(key_material, is_mac, is_win);
  if (!key) {
    return std::nullopt;
  }
  return DecryptWithKey(encrypted, *key, is_win, has_domain_hash, host_key);
}

std::optional<int> CountImportCookies(const ImportSource& source) {
  const auto path = FindCookieDatabase(source);
  auto db = path.empty() ? nullptr : ImportDatabase::Open(path);
  if (!db) {
    return std::nullopt;
  }
  std::optional<int64_t> count;
  if (IsFirefoxFamily(source.browser)) {
    const int64_t now =
        (base::Time::Now() - base::Time::UnixEpoch()).InSeconds();
    // Count both expiry encodings without decoding each row.
    count = db->ReadInt(
        base::StrCat(
            {"SELECT COUNT(*) FROM (SELECT DISTINCT host,name,path FROM "
             "moz_cookies WHERE originAttributes='' AND (expiry>",
             base::NumberToString(now * 1000),
             " OR (expiry<100000000000 AND "
             "expiry>",
             base::NumberToString(now), ")))"})
            .c_str());
  } else {
    for (bool partitions : {true, false}) {
      count = db->ReadInt(
          base::StrCat({"SELECT COUNT(*) FROM (",
                        LivePartitionlessQuery("DISTINCT host_key,name,path",
                                               partitions),
                        ")"})
              .c_str());
      if (count) {
        break;
      }
    }
  }
  if (!count) {
    return std::nullopt;
  }
  return static_cast<int>(
      std::min<int64_t>(*count, static_cast<int64_t>(kImportMaxCookies)));
}

bool ReadImportCookies(const ImportSource& source, ImportData& data) {
  const auto path = FindCookieDatabase(source);
  auto db = path.empty() ? nullptr : ImportDatabase::Open(path);
  if (!db) {
    data.errors["cookies"] = kReadError;
    return false;
  }
  return IsFirefoxFamily(source.browser)
             ? ReadFirefoxCookies(*db, data)
             : ReadChromiumCookies(source, *db, data);
}

}  // namespace squishy_shell
