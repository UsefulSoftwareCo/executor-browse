// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license in the LICENSE file.

#include <vector>

#include "base/base_paths.h"
#include "base/environment.h"
#include "base/files/file_util.h"
#include "base/files/scoped_temp_dir.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/path_service.h"
#include "base/scoped_environment_variable_override.h"
#include "base/strings/utf_string_conversions.h"
#include "base/uuid.h"
#include "base/win/registry.h"
#include "base/win/security_descriptor.h"
#include "chrome/browser/executor/malleable_config/win_files.h"
#include "chrome/browser/ui/views/squishy_shell/host_startup.h"
#include "chrome/chrome_elf/nt_registry/nt_registry.h"
#include "chrome/install_static/install_modes.h"
#include "chrome/install_static/squishy_startup_win.h"
#include "chrome/install_static/user_data_dir.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace squishy_shell {
namespace {

TEST(HostWindowsTest, CrashHandlerCannotInheritHostSecrets) {
  std::vector<base::ScopedEnvironmentVariableOverride> overrides;
  auto env = base::Environment::Create();
  for (auto* name : install_static::kHostVariables) {
    overrides.emplace_back(base::WideToUTF8(name), "synthetic-host-value");
    ASSERT_TRUE(overrides.back().IsOverridden());
  }
  bool initialized = false;
  ASSERT_TRUE(install_static::InitializeWithoutHostSecrets([&] {
    initialized = true;
    for (auto* name : install_static::kHostVariables) {
      EXPECT_FALSE(env->HasVar(base::WideToUTF8(name)));
    }
  }));
  EXPECT_TRUE(initialized);
  for (auto* name : install_static::kHostVariables) {
    EXPECT_EQ(env->GetVar(base::WideToUTF8(name)), "synthetic-host-value");
  }
}

TEST(HostWindowsTest, EarlyHostDetectionUsesExecutableDirectory) {
  base::ScopedTempDir temp;
  ASSERT_TRUE(temp.CreateUniqueTempDir());
  const auto exe = temp.GetPath().Append(L"chrome.exe");
  const auto host = temp.GetPath().Append(L"resources").Append(L"host");
  EXPECT_FALSE(install_static::HasSquishyHost(exe.value()));
  ASSERT_TRUE(base::CreateDirectory(host));
  ASSERT_TRUE(base::WriteFile(host.Append(L"index.html"), "bundled"));
  EXPECT_FALSE(install_static::HasSquishyHost(exe.value()));
  const auto sidecar = temp.GetPath().Append(L"sq.exe");
  ASSERT_TRUE(base::WriteFile(sidecar, "bundled"));
  EXPECT_TRUE(install_static::HasSquishyHost(exe.value()));
  ASSERT_TRUE(base::Move(sidecar, host.DirName().Append(L"sq.exe")));
  EXPECT_TRUE(install_static::HasSquishyHost(exe.value()));
}

TEST(HostWindowsTest, HeadlessProfileRespectsBundleAndManagedPolicy) {
  base::ScopedTempDir temp;
  ASSERT_TRUE(temp.CreateUniqueTempDir());
  const auto root = temp.GetPath();
  base::ScopedEnvironmentVariableOverride local("LOCALAPPDATA",
                                                root.AsUTF8Unsafe());
  base::ScopedEnvironmentVariableOverride tmp("TMP", root.AsUTF8Unsafe());
  base::ScopedEnvironmentVariableOverride tmp2("TEMP", root.AsUTF8Unsafe());
  ASSERT_TRUE(local.IsOverridden() && tmp.IsOverridden() &&
              tmp2.IsOverridden());

  // Redirect only chrome_elf's registry lookups. Never write a live policy.
  auto sandbox =
      L"Software\\SquishyTest-" +
      base::UTF8ToWide(base::Uuid::GenerateRandomV4().AsLowercaseString());
  base::ScopedClosureRunner cleanup(base::BindOnce(
      [](std::wstring path) {
        nt::SetTestingOverride(nt::HKLM, L"");
        nt::SetTestingOverride(nt::HKCU, L"");
        RegDeleteTreeW(HKEY_CURRENT_USER, path.c_str());
      },
      sandbox));
  ASSERT_TRUE(nt::SetTestingOverride(nt::HKCU, sandbox));
  ASSERT_TRUE(nt::SetTestingOverride(nt::HKLM, sandbox + L"\\machine"));
  std::wstring result, invalid;
  ASSERT_TRUE(install_static::GetUserDataDirectoryImpl(
      L"chrome.exe --headless", install_static::kInstallModes[0], &result,
      &invalid));
  const auto exe = base::PathService::CheckedGet(base::FILE_EXE);
  const bool bundled = install_static::HasSquishyHost(exe.value());
  EXPECT_EQ(install_static::IsTemporaryUserDataDirectoryCreatedForHeadless(),
            !bundled);
  if (bundled) {
    EXPECT_TRUE(base::IsDirectoryEmpty(root));
  } else {
    EXPECT_TRUE(root.IsParent(base::FilePath(result)));
  }

  const auto managed = root.Append(L"managed");
  const auto policy = sandbox + L"\\SOFTWARE\\Policies\\Chromium";
  base::win::RegKey key(HKEY_CURRENT_USER, policy.c_str(), KEY_WRITE);
  ASSERT_EQ(key.WriteValue(L"UserDataDir", managed.value().c_str()),
            ERROR_SUCCESS);
  ASSERT_TRUE(install_static::GetUserDataDirectoryImpl(
      L"chrome.exe --headless", install_static::kInstallModes[0], &result,
      &invalid));
  EXPECT_EQ(result, managed.value());
  EXPECT_FALSE(
      install_static::IsTemporaryUserDataDirectoryCreatedForHeadless());

  // HostProfile reads the same policy through Win32, not chrome_elf's nt
  // API.
  base::win::RegKey user(HKEY_CURRENT_USER, sandbox.c_str(), KEY_READ);
  base::win::RegKey machine(HKEY_CURRENT_USER, (sandbox + L"\\machine").c_str(),
                            KEY_ALL_ACCESS);
  ASSERT_TRUE(user.Valid() && machine.Valid());
  base::ScopedClosureRunner reset(base::BindOnce([] {
    RegOverridePredefKey(HKEY_LOCAL_MACHINE, nullptr);
    RegOverridePredefKey(HKEY_CURRENT_USER, nullptr);
  }));
  ASSERT_EQ(RegOverridePredefKey(HKEY_CURRENT_USER, user.Handle()),
            ERROR_SUCCESS);
  ASSERT_EQ(RegOverridePredefKey(HKEY_LOCAL_MACHINE, machine.Handle()),
            ERROR_SUCCESS);
  base::ScopedEnvironmentVariableOverride profile("SQUISHY_PROFILE");
  const auto install = root.Append(L"desktop");
  base::CommandLine command(base::CommandLine::NO_PROGRAM);
  command.AppendSwitch("headless");
  EXPECT_EQ(HostProfile(command, install), managed);
  EXPECT_FALSE(base::PathExists(install.Append(L"profile")));
  // Asking for another profile than the policy's is refused.
  command.AppendSwitchPath("user-data-dir", root.Append(L"other"));
  EXPECT_TRUE(HostProfile(command, install).empty());
}

TEST(HostWindowsTest, ExclusiveLockAndPrivateCredentials) {
  base::ScopedTempDir temp;
  ASSERT_TRUE(temp.CreateUniqueTempDir());
  auto root = temp.GetPath().Append(L"Squishy \u2603");
  auto lock = malleable_win::Lock(root, "lock");
  ASSERT_TRUE(lock.is_valid());
  EXPECT_FALSE(malleable_win::Lock(root, "lock").is_valid());
  lock.Close();
  EXPECT_TRUE(malleable_win::Lock(root, "lock").is_valid());
  auto token = root.Append(L"token");
  ASSERT_TRUE(base::WriteFile(token, "secret"));
  EXPECT_EQ(malleable_win::ReadPrivate(token, 6), "secret");
  EXPECT_FALSE(malleable_win::ReadPrivate(token, 5));
  auto sd = base::win::SecurityDescriptor::FromSddl(L"D:P(A;;FA;;;WD)");
  ASSERT_TRUE(sd);
  ASSERT_TRUE(sd->WriteToFile(token, DACL_SECURITY_INFORMATION));
  EXPECT_FALSE(malleable_win::ReadPrivate(token, 6));
  EXPECT_FALSE(malleable_win::OpenRegular(root.Append(L"token:stream"),
                                          GENERIC_WRITE, CREATE_NEW)
                   .IsValid());
}

}  // namespace
}  // namespace squishy_shell
