// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/import_cookies.h"

#include <array>
#include <map>
#include <memory>
#include <string>
#include <vector>

#include "base/compiler_specific.h"
#include "base/containers/span.h"
#include "base/files/file_util.h"
#include "base/files/scoped_temp_dir.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/time/time.h"
#include "build/build_config.h"
#include "crypto/aead.h"
#include "crypto/aes_cbc.h"
#include "crypto/hash.h"
#include "sql/initialization.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "third_party/sqlite/sqlite3.h"

#if BUILDFLAG(IS_WIN)
#include <windows.h>

#include <wincrypt.h>

#include "base/base64.h"
#include "base/win/scoped_localalloc.h"
#endif

namespace squishy_shell {
namespace {

// Vectors and keys below were computed independently with Python's hashlib
// (PBKDF2-HMAC-SHA1, salt "saltysalt") and the `cryptography` package, so a
// symmetric mistake in this code and its test helpers can't cancel out.
constexpr char kPeanutsKey[] = "fd621fe5a2b402539dfa147ca9272778";  // 1 round
constexpr char kMacKey[] = "ed08e8905b276856fba87bdcdfd1c809";  // 1003 rounds
constexpr char kKeyringKey[] = "c2663ca1abd94545491a9fcf3f0ba97c";  // 1 round

std::vector<uint8_t> Hex(std::string_view hex) {
  std::vector<uint8_t> bytes;
  EXPECT_TRUE(base::HexStringToBytes(hex, &bytes));
  return bytes;
}

std::vector<uint8_t> Bytes(std::string_view text) {
  return {text.begin(), text.end()};
}

// Chromium's os_crypt format on macOS and Linux: prefix || AES-128-CBC with a
// sixteen-space IV, optionally over SHA-256(host_key) || value.
std::vector<uint8_t> EncryptCbc(std::string_view derived_key_hex,
                                std::string_view prefix,
                                std::string_view value,
                                std::string_view host_for_hash = {}) {
  std::vector<uint8_t> plain;
  if (!host_for_hash.empty()) {
    const auto hash = crypto::hash::Sha256(host_for_hash);
    plain.assign(hash.begin(), hash.end());
  }
  plain.insert(plain.end(), value.begin(), value.end());
  std::array<uint8_t, crypto::aes_cbc::kBlockSize> iv;
  iv.fill(' ');
  auto encrypted = Bytes(prefix);
  const auto body = crypto::aes_cbc::Encrypt(Hex(derived_key_hex), iv, plain);
  encrypted.insert(encrypted.end(), body.begin(), body.end());
  return encrypted;
}

// Chromium's os_crypt format on Windows: prefix || nonce || AES-256-GCM.
std::vector<uint8_t> EncryptGcm(base::span<const uint8_t> key,
                                std::string_view value,
                                std::string_view host_for_hash = {}) {
  std::vector<uint8_t> plain;
  if (!host_for_hash.empty()) {
    const auto hash = crypto::hash::Sha256(host_for_hash);
    plain.assign(hash.begin(), hash.end());
  }
  plain.insert(plain.end(), value.begin(), value.end());
  std::vector<uint8_t> nonce(12, 7);
  auto encrypted = Bytes("v10");
  encrypted.insert(encrypted.end(), nonce.begin(), nonce.end());
  const auto body =
      crypto::aead::Seal(crypto::aead::AES_256_GCM, key, plain, nonce, {});
  encrypted.insert(encrypted.end(), body.begin(), body.end());
  return encrypted;
}

std::string KeyString(base::span<const uint8_t> key) {
  return std::string(key.begin(), key.end());
}

std::string Blob(base::span<const uint8_t> bytes) {
  return base::StrCat({"X'", base::HexEncode(bytes), "'"});
}

int64_t WindowsMicros(base::Time time) {
  return time.ToDeltaSinceWindowsEpoch().InMicroseconds();
}

TEST(ImportCookiesDecryptTest, DecryptsIndependentKnownAnswerVectors) {
  const auto mac = Hex(
      "763130416541c8d833b4e54bfefc8c76855151dac386618039e3de3e3c5ad905a9ea73cc"
      "07c7e69ed3b7e91e3a3e5f6e4c8a8e");
  EXPECT_EQ(DecryptChromiumValue(mac, "mac-secret", /*is_mac=*/true,
                                 /*is_win=*/false, /*has_domain_hash=*/true,
                                 ".example.test"),
            "session=abc");
  const auto linux_value = Hex("763130de80b475a05bf7a01e53e70781dbf6d5");
  EXPECT_EQ(DecryptChromiumValue(linux_value, "peanuts", false, false),
            "linux-value");
  std::vector<uint8_t> key(32);
  for (size_t i = 0; i < key.size(); ++i) {
    key[i] = static_cast<uint8_t>(i);
  }
  const auto win = Hex(
      "7631306465666768696a6b6c6d6e6f3f72b04b0f883aeb5b920b01338b2d1387b37fd04"
      "4025e3556");
  EXPECT_EQ(DecryptChromiumValue(win, KeyString(key), false, /*is_win=*/true),
            "win-value");
}

TEST(ImportCookiesDecryptTest, MacAndLinuxUseTheirOwnIterationCounts) {
  const auto mac = EncryptCbc(kMacKey, "v10", "mac");
  EXPECT_EQ(DecryptChromiumValue(mac, "mac-secret", true, false), "mac");
  // The same password with Linux's single round is a different key.
  EXPECT_NE(DecryptChromiumValue(mac, "mac-secret", false, false),
            std::optional<std::string>("mac"));

  const auto v10 = EncryptCbc(kPeanutsKey, "v10", "fixed");
  EXPECT_EQ(DecryptChromiumValue(v10, "peanuts", false, false), "fixed");
  const auto v11 = EncryptCbc(kKeyringKey, "v11", "keyring");
  EXPECT_EQ(DecryptChromiumValue(v11, "keyring-secret", false, false),
            "keyring");
  EXPECT_NE(DecryptChromiumValue(v11, "peanuts", false, false),
            std::optional<std::string>("keyring"));
}

TEST(ImportCookiesDecryptTest, VerifiesAndStripsTheDomainHash) {
  const auto value = EncryptCbc(kPeanutsKey, "v10", "token", "example.test");
  EXPECT_EQ(DecryptChromiumValue(value, "peanuts", false, false, true,
                                 "example.test"),
            "token");
  // A value copied onto another host's row is rejected.
  EXPECT_EQ(DecryptChromiumValue(value, "peanuts", false, false, true,
                                 ".example.test"),
            std::nullopt);
  // Older databases have no hash; the 32 bytes would otherwise leak through.
  EXPECT_NE(DecryptChromiumValue(value, "peanuts", false, false),
            std::optional<std::string>("token"));
  // Too short to hold a hash.
  const auto short_value = EncryptCbc(kPeanutsKey, "v10", "abc");
  EXPECT_EQ(DecryptChromiumValue(short_value, "peanuts", false, false, true,
                                 "example.test"),
            std::nullopt);
}

TEST(ImportCookiesDecryptTest, RejectsMalformedAndForeignValues) {
  auto value = EncryptCbc(kPeanutsKey, "v10", "value");
  EXPECT_EQ(DecryptChromiumValue(value, "wrong", false, false), std::nullopt);
  auto app_bound = value;
  app_bound[1] = '2';  // "v20": Windows app-bound encryption.
  EXPECT_EQ(DecryptChromiumValue(app_bound, "peanuts", false, false),
            std::nullopt);
  EXPECT_EQ(DecryptChromiumValue(base::span(value).first(3u), "peanuts", false,
                                 false),
            std::nullopt);
  EXPECT_EQ(DecryptChromiumValue(base::span(value).first(value.size() - 1),
                                 "peanuts", false, false),
            std::nullopt);
  const std::string invalid_utf8("\xff\xfe", 2);
  EXPECT_EQ(DecryptChromiumValue(EncryptCbc(kPeanutsKey, "v10", invalid_utf8),
                                 "peanuts", false, false),
            std::nullopt);
}

TEST(ImportCookiesDecryptTest, DecryptsWindowsAesGcm) {
  std::vector<uint8_t> key(32, 0x42);
  const auto value = EncryptGcm(key, "gcm", "example.test");
  EXPECT_EQ(DecryptChromiumValue(value, KeyString(key), false, true, true,
                                 "example.test"),
            "gcm");
  EXPECT_EQ(DecryptChromiumValue(value, KeyString(key), false, true, true,
                                 "other.test"),
            std::nullopt);
  auto tampered = value;
  tampered.back() ^= 1;
  EXPECT_EQ(DecryptChromiumValue(tampered, KeyString(key), false, true, true,
                                 "example.test"),
            std::nullopt);
  EXPECT_EQ(DecryptChromiumValue(value, std::string(16, 'k'), false, true),
            std::nullopt);
  EXPECT_EQ(DecryptChromiumValue(base::span(value).first(20u), KeyString(key),
                                 false, true),
            std::nullopt);
}

TEST(ImportCookiesDecryptTest, MapsEveryChromiumBrowserToItsSecretStore) {
  EXPECT_EQ(BrowserKeychainService("executor"), "Executor Browser Storage Key");
  EXPECT_EQ(BrowserKeychainService("helium"), "Helium Storage Key");
  EXPECT_EQ(BrowserKeychainService("chrome"), "Chrome Safe Storage");
  EXPECT_EQ(BrowserKeychainService("arc"), "Arc Safe Storage");
  EXPECT_EQ(BrowserKeychainService("brave"), "Brave Safe Storage");
  EXPECT_EQ(BrowserKeychainService("chromium"), "Chromium Safe Storage");
  EXPECT_EQ(BrowserKeychainService("edge"), "Microsoft Edge Safe Storage");
  EXPECT_EQ(BrowserKeychainService("vivaldi"), "Vivaldi Safe Storage");
  EXPECT_EQ(BrowserKeychainService("dia"), "Dia Safe Storage");
  EXPECT_EQ(BrowserKeychainService("aside"), "Aside Safe Storage");
  EXPECT_TRUE(BrowserKeychainService("firefox").empty());
  EXPECT_EQ(BrowserSecretApplication("executor"), "executor-browser");
  for (const auto* browser : {"helium", "chrome", "arc", "brave", "chromium",
                              "edge", "vivaldi", "dia", "aside"}) {
    EXPECT_EQ(BrowserSecretApplication(browser), browser);
  }
  EXPECT_TRUE(BrowserSecretApplication("safari").empty());
}

class ImportCookiesTest : public testing::Test {
 protected:
  void SetUp() override {
    ASSERT_TRUE(dir_.CreateUniqueTempDir());
    root_ = base::MakeAbsoluteFilePath(dir_.GetPath());
    ASSERT_FALSE(root_.empty());
    source_.path = root_.AppendASCII("Default");
    ASSERT_TRUE(base::CreateDirectory(source_.path));
    source_.browser = "chrome";
    source_.kinds = {"cookies"};
  }

  void Execute(const base::FilePath& path, const std::string& query) {
    sql::EnsureSqliteInitialized();
    ASSERT_TRUE(base::CreateDirectory(path.DirName()));
    sqlite3* raw = nullptr;
    int result = sqlite3_open(path.AsUTF8Unsafe().c_str(), &raw);
    std::unique_ptr<sqlite3, decltype(&sqlite3_close)> db(raw, sqlite3_close);
    ASSERT_EQ(result, SQLITE_OK);
    ASSERT_EQ(sqlite3_exec(raw, query.c_str(), nullptr, nullptr, nullptr),
              SQLITE_OK)
        << sqlite3_errmsg(raw);
  }

  // A version 24 cookies table, as Chromium creates it.
  void ChromiumDatabase(int version, const std::string& rows) {
    Execute(source_.path.AppendASCII("Network").AppendASCII("Cookies"),
            base::StrCat({R"sql(
      CREATE TABLE meta(key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY, value);
      INSERT INTO meta VALUES('version', ')sql",
                          base::NumberToString(version), R"sql(');
      CREATE TABLE cookies(creation_utc INTEGER, host_key TEXT,
        top_frame_site_key TEXT, name TEXT, value TEXT, encrypted_value BLOB,
        path TEXT, expires_utc INTEGER, is_secure INTEGER,
        is_httponly INTEGER, last_access_utc INTEGER, has_expires INTEGER,
        is_persistent INTEGER, priority INTEGER, samesite INTEGER,
        source_scheme INTEGER, source_port INTEGER);
    )sql",
                          rows}));
  }

  // (host, top_frame_site_key, name, value, encrypted, expires, has_expires,
  //  last_access, samesite, source_scheme)
  std::string Row(std::string_view host,
                  std::string_view partition,
                  std::string_view name,
                  std::string_view value,
                  base::span<const uint8_t> encrypted,
                  base::Time expires,
                  bool has_expires,
                  base::Time last_access,
                  int samesite = -1,
                  int scheme = 2) {
    return base::StrCat(
        {"INSERT INTO cookies VALUES(",
         base::NumberToString(WindowsMicros(creation_)),
         ",'",
         host,
         "','",
         partition,
         "','",
         name,
         "','",
         value,
         "',",
         encrypted.empty() ? std::string("X''") : Blob(encrypted),
         ",'/',",
         base::NumberToString(expires.is_null() ? 0 : WindowsMicros(expires)),
         ",1,0,",
         base::NumberToString(WindowsMicros(last_access)),
         ",",
         has_expires ? "1" : "0",
         ",1,1,",
         base::NumberToString(samesite),
         ",",
         base::NumberToString(scheme),
         ",443);"});
  }

  base::ScopedTempDir dir_;
  base::FilePath root_;
  ImportSource source_;
  const base::Time now_ = base::Time::Now();
  const base::Time creation_ = now_ - base::Days(30);
};

TEST_F(ImportCookiesTest, FindsCurrentChromiumAndFirefoxDatabases) {
  EXPECT_TRUE(FindCookieDatabase(source_).empty());
  ASSERT_TRUE(base::WriteFile(source_.path.AppendASCII("Cookies"), "x"));
  EXPECT_EQ(FindCookieDatabase(source_), source_.path.AppendASCII("Cookies"));
  const auto network = source_.path.AppendASCII("Network");
  ASSERT_TRUE(base::CreateDirectory(network));
  ASSERT_TRUE(base::WriteFile(network.AppendASCII("Cookies"), "x"));
  EXPECT_EQ(FindCookieDatabase(source_), network.AppendASCII("Cookies"));

  source_.browser = "zen";
  EXPECT_TRUE(FindCookieDatabase(source_).empty());
  ASSERT_TRUE(base::WriteFile(source_.path.AppendASCII("cookies.sqlite"), "x"));
  EXPECT_EQ(FindCookieDatabase(source_),
            source_.path.AppendASCII("cookies.sqlite"));
  source_.browser = "safari";
  EXPECT_TRUE(FindCookieDatabase(source_).empty());
}

TEST_F(ImportCookiesTest, ReadsLiveUnpartitionedPlaintextCookies) {
  const auto later = now_ + base::Days(10);
  ChromiumDatabase(23, base::StrCat({
                           Row(".example.test", "", "sid", "one", {}, later,
                               true, now_ - base::Hours(1), 1),
                           // Same (host, name, path) from another scheme: the
                           // most recently used copy wins.
                           Row(".example.test", "", "sid", "older", {}, later,
                               true, now_ - base::Hours(5), 1, 1),
                           Row("host.test", "", "session", "two", {},
                               base::Time(), false, now_ - base::Hours(2), 2),
                           Row("expired.test", "", "gone", "x", {},
                               now_ - base::Days(1), true, now_),
                           Row("embedded.test", "https://top.test", "chip", "x",
                               {}, later, true, now_),
                       }));
  EXPECT_EQ(CountImportCookies(source_), 2);
  ImportData data;
  ASSERT_TRUE(ReadImportCookies(source_, data));
  EXPECT_TRUE(data.errors.empty());
  ASSERT_EQ(data.cookies.size(), 2u);
  const auto& first = data.cookies[0];
  EXPECT_EQ(first.host_key, ".example.test");
  EXPECT_EQ(first.name, "sid");
  EXPECT_EQ(first.value, "one");
  EXPECT_EQ(first.path, "/");
  EXPECT_EQ(first.same_site, 1);
  EXPECT_TRUE(first.secure);
  EXPECT_FALSE(first.http_only);
  EXPECT_EQ(WindowsMicros(first.expiry_time), WindowsMicros(later));
  EXPECT_EQ(WindowsMicros(first.creation_time), WindowsMicros(creation_));
  EXPECT_EQ(WindowsMicros(first.last_access_time),
            WindowsMicros(now_ - base::Hours(1)));
  const auto& session = data.cookies[1];
  EXPECT_EQ(session.host_key, "host.test");
  EXPECT_EQ(session.value, "two");
  EXPECT_TRUE(session.expiry_time.is_null());
  EXPECT_EQ(session.same_site, 2);
}

TEST_F(ImportCookiesTest, ReadsDatabasesWithoutPartitionColumn) {
  Execute(source_.path.AppendASCII("Cookies"), base::StrCat({R"sql(
    CREATE TABLE meta(key, value);
    INSERT INTO meta VALUES('version', '10');
    CREATE TABLE cookies(creation_utc, host_key, name, value, encrypted_value,
      path, expires_utc, is_secure, is_httponly, last_access_utc, has_expires,
      samesite);
    INSERT INTO cookies VALUES(1, 'old.test', 'a', 'b', X'', '/p', 0, 0, 1, 1,
      0, -1);
  )sql"}));
  EXPECT_EQ(CountImportCookies(source_), 1);
  ImportData data;
  ASSERT_TRUE(ReadImportCookies(source_, data));
  ASSERT_EQ(data.cookies.size(), 1u);
  EXPECT_EQ(data.cookies[0].path, "/p");
  EXPECT_TRUE(data.cookies[0].http_only);
  EXPECT_EQ(data.cookies[0].same_site, -1);
}

TEST_F(ImportCookiesTest, MissingDatabaseIsAnError) {
  EXPECT_EQ(CountImportCookies(source_), std::nullopt);
  ImportData data;
  EXPECT_FALSE(ReadImportCookies(source_, data));
  EXPECT_TRUE(data.errors.contains("cookies"));
}

TEST_F(ImportCookiesTest, AppBoundOnlyCookiesReportAClearError) {
  auto value = Bytes("v20");
  value.resize(64, 1);
  ChromiumDatabase(24, Row("bound.test", "", "a", "", value,
                           now_ + base::Days(1), true, now_));
  EXPECT_EQ(CountImportCookies(source_), 1);
  ImportData data;
  EXPECT_FALSE(ReadImportCookies(source_, data));
  ASSERT_TRUE(data.errors.contains("cookies"));
  EXPECT_NE(data.errors["cookies"].find("app-bound"), std::string::npos);
  EXPECT_TRUE(data.cookies.empty());
}

#if BUILDFLAG(IS_LINUX)
// Linux v10 values use Chromium's fixed password, so the whole path from the
// database to the decrypted jar runs without a keyring.
TEST_F(ImportCookiesTest, DecryptsLinuxV10DatabaseWithDomainHashes) {
  const auto later = now_ + base::Days(3);
  const auto good = EncryptCbc(kPeanutsKey, "v10", "secret", ".bank.test");
  const auto moved = EncryptCbc(kPeanutsKey, "v10", "stolen", ".bank.test");
  ChromiumDatabase(
      24, base::StrCat({
              Row(".bank.test", "", "auth", "", good, later, true, now_),
              Row("evil.test", "", "auth", "", moved, later, true, now_),
              Row("plain.test", "", "p", "visible", {}, later, true, now_),
          }));
  ImportData data;
  ASSERT_TRUE(ReadImportCookies(source_, data));
  EXPECT_TRUE(data.errors.empty());
  ASSERT_EQ(data.cookies.size(), 2u);
  std::map<std::string, std::string> values;
  for (const auto& cookie : data.cookies) {
    values[cookie.host_key] = cookie.value;
  }
  EXPECT_EQ(values[".bank.test"], "secret");
  EXPECT_EQ(values["plain.test"], "visible");
  EXPECT_FALSE(values.contains("evil.test"));
}

TEST_F(ImportCookiesTest, UndecryptableJarFailsInsteadOfImportingNothing) {
  const auto wrong =
      EncryptCbc(kKeyringKey, "v10", "value", "locked.test");  // not peanuts
  ChromiumDatabase(24, Row("locked.test", "", "a", "", wrong,
                           now_ + base::Days(1), true, now_));
  EXPECT_EQ(CountImportCookies(source_), 1);
  ImportData data;
  EXPECT_FALSE(ReadImportCookies(source_, data));
  EXPECT_TRUE(data.errors.contains("cookies"));
  EXPECT_TRUE(data.cookies.empty());
}
#endif

#if BUILDFLAG(IS_WIN)
TEST_F(ImportCookiesTest, UnwrapsTheDpapiLocalStateKey) {
  std::vector<uint8_t> key(32, 0x5a);
  DATA_BLOB input = {static_cast<DWORD>(key.size()), key.data()};
  DATA_BLOB output = {};
  ASSERT_TRUE(::CryptProtectData(&input, nullptr, nullptr, nullptr, nullptr, 0,
                                 &output));
  auto owned = base::win::TakeLocalAlloc(output.pbData);
  auto wrapped = Bytes("DPAPI");
  wrapped.insert(wrapped.end(), owned.get(),
                 UNSAFE_BUFFERS(owned.get() + output.cbData));
  ASSERT_TRUE(
      base::WriteFile(root_.AppendASCII("Local State"),
                      base::StrCat({R"({"os_crypt":{"encrypted_key":")",
                                    base::Base64Encode(wrapped), R"("}})"})));
  EXPECT_EQ(ReadBrowserSafeStoragePassword(source_, "v10"), KeyString(key));

  ChromiumDatabase(
      24, Row("win.test", "", "a", "", EncryptGcm(key, "windows", "win.test"),
              now_ + base::Days(1), true, now_));
  ImportData data;
  ASSERT_TRUE(ReadImportCookies(source_, data));
  ASSERT_EQ(data.cookies.size(), 1u);
  EXPECT_EQ(data.cookies[0].value, "windows");
}
#endif

std::string FirefoxRow(int id,
                       std::string_view attributes,
                       std::string_view name,
                       std::string_view host,
                       std::string_view path,
                       int64_t expiry,
                       int64_t last_access,
                       int64_t creation,
                       bool secure,
                       bool http_only,
                       int same_site) {
  return base::StrCat({"INSERT INTO moz_cookies VALUES(",
                       base::NumberToString(id),
                       ",'",
                       attributes,
                       "','",
                       name,
                       "','v','",
                       host,
                       "','",
                       path,
                       "',",
                       base::NumberToString(expiry),
                       ",",
                       base::NumberToString(last_access),
                       ",",
                       base::NumberToString(creation),
                       ",",
                       secure ? "1" : "0",
                       ",",
                       http_only ? "1" : "0",
                       ",",
                       base::NumberToString(same_site),
                       ");"});
}

TEST_F(ImportCookiesTest, ReadsFirefoxDefaultJarInBothExpiryUnits) {
  source_.browser = "firefox";
  const int64_t seconds = (now_ - base::Time::UnixEpoch()).InSeconds();
  const int64_t micros = (now_ - base::Time::UnixEpoch()).InMicroseconds();
  Execute(
      source_.path.AppendASCII("cookies.sqlite"),
      base::StrCat({
          R"sql(CREATE TABLE moz_cookies(id INTEGER PRIMARY KEY,
                originAttributes TEXT, name TEXT, value TEXT, host TEXT,
                path TEXT, expiry INTEGER, lastAccessed INTEGER,
                creationTime INTEGER, isSecure INTEGER, isHttpOnly INTEGER,
                sameSite INTEGER);)sql",
          FirefoxRow(1, "", "seconds", ".fox.test", "/", seconds + 3600,
                     micros - 1000, micros - 5000000, true, true, 0),
          FirefoxRow(2, "", "millis", "fox.test", "/x", (seconds + 7200) * 1000,
                     micros - 2000, 1, false, false, 1),
          FirefoxRow(3, "", "expired", "fox.test", "/", seconds - 10, 1, 1,
                     false, false, 0),
          FirefoxRow(4, "", "expired-ms", "fox.test", "/",
                     (seconds - 10) * 1000, 1, 1, false, false, 0),
          FirefoxRow(5, "^userContextId=2", "container", "fox.test", "/",
                     seconds + 3600, 1, 1, false, false, 0),
          FirefoxRow(6, "", "insecure-none", "fox.test", "/", seconds + 3600, 3,
                     1, false, false, 0),
      }));
  EXPECT_EQ(CountImportCookies(source_), 3);
  ImportData data;
  ASSERT_TRUE(ReadImportCookies(source_, data));
  EXPECT_TRUE(data.errors.empty());
  ASSERT_EQ(data.cookies.size(), 3u);
  const auto& first = data.cookies[0];
  EXPECT_EQ(first.name, "seconds");
  EXPECT_EQ(first.host_key, ".fox.test");
  EXPECT_EQ(first.expiry_time,
            base::Time::FromSecondsSinceUnixEpoch(seconds + 3600));
  EXPECT_EQ(first.creation_time,
            base::Time::UnixEpoch() + base::Microseconds(micros - 5000000));
  EXPECT_TRUE(first.secure);
  EXPECT_TRUE(first.http_only);
  EXPECT_EQ(first.same_site, 0);
  const auto& millis = data.cookies[1];
  EXPECT_EQ(millis.name, "millis");
  EXPECT_EQ(millis.path, "/x");
  EXPECT_EQ(millis.expiry_time,
            base::Time::FromSecondsSinceUnixEpoch(seconds + 7200));
  EXPECT_EQ(millis.same_site, 1);
  EXPECT_FALSE(millis.secure);
  // Firefox stores 0 for cookies that never set SameSite.
  EXPECT_EQ(data.cookies[2].name, "insecure-none");
  EXPECT_EQ(data.cookies[2].same_site, -1);
}

}  // namespace
}  // namespace squishy_shell
