// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/executor/squishy_sync/sync_state_file.h"

#include <utility>

#include "base/base64.h"
#include "base/containers/span.h"
#include "base/files/file_util.h"
#include "base/files/important_file_writer.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/logging.h"
#include "base/rand_util.h"
#include "base/strings/string_view_util.h"
#include "crypto/aead.h"

namespace squishy_sync {
namespace {
constexpr auto kAlgorithm = crypto::aead::AES_256_GCM;
constexpr char kPending[] = "pendingChanges";
}  // namespace

SyncStateFile::SyncStateFile(base::FilePath profile,
                             std::string device_id,
                             std::optional<malleable_config::RecoveryKey> key)
    : path_(profile.AppendASCII("malleable-sync-state.json")),
      device_id_(std::move(device_id)),
      key_(std::move(key)) {}

SyncStateFile::~SyncStateFile() = default;

std::string SyncStateFile::AssociatedData(const base::DictValue& state) const {
  const auto* pairing = state.FindString("pairingId");
  const auto profile = path_.DirName().BaseName();
  return base::WriteJson(
             base::ListValue()
                 .Append(device_id_)
                 .Append(
                     base::Base64Encode(base::as_byte_span(profile.value())))
                 .Append(pairing ? *pairing : std::string())
                 .Append(*state.FindString("hubId"))
                 .Append(state.FindDouble("historyRev").value_or(0))
                 .Append(state.FindDouble("bookmarksRev").value_or(0)))
      .value();
}

std::optional<base::DictValue> SyncStateFile::Open(
    const base::DictValue& state,
    const base::Value& sealed) const {
  if (!key_ || !sealed.is_string() || !state.FindString("hubId")) {
    return std::nullopt;
  }
  const auto bytes = base::Base64Decode(sealed.GetString());
  const size_t size = crypto::aead::NonceSizeFor(kAlgorithm);
  if (!bytes || bytes->size() <= size) {
    return std::nullopt;
  }
  const auto [nonce, data] = base::span(*bytes).split_at(size);
  const auto plaintext =
      crypto::aead::Open(kAlgorithm, *key_, data, nonce,
                         base::as_byte_span(AssociatedData(state)));
  if (!plaintext) {
    return std::nullopt;
  }
  return base::JSONReader::ReadDict(base::as_string_view(*plaintext),
                                    base::JSON_PARSE_RFC);
}

std::optional<base::DictValue> SyncStateFile::Read() {
  std::string contents;
  if (!base::ReadFileToString(path_, &contents)) {
    return std::nullopt;
  }
  auto state = base::JSONReader::ReadDict(contents,
                                          base::JSON_PARSE_CHROMIUM_EXTENSIONS);
  if (!state) {
    LOG(WARNING) << "Ignoring unreadable " << path_;
    return std::nullopt;
  }
  if (auto sealed = state->Extract(kPending)) {
    if (auto edits = Open(*state, *sealed)) {
      state->Set(kPending, std::move(*edits));
    } else {
      LOG(WARNING) << "Could not authenticate pending sync changes";
    }
  }
  return state;
}

void SyncStateFile::Write(base::DictValue state, base::DictValue pending) {
  if (!pending.empty()) {
    const auto json = base::WriteJson(pending);
    if (!key_ || !json || !state.FindString("hubId")) {
      LOG(WARNING)
          << "Cannot persist private sync changes without a key and hub";
    } else {
      auto bytes =
          base::RandBytesAsVector(crypto::aead::NonceSizeFor(kAlgorithm));
      const auto sealed =
          crypto::aead::Seal(kAlgorithm, *key_, base::as_byte_span(*json),
                             bytes, base::as_byte_span(AssociatedData(state)));
      if (sealed.empty()) {
        LOG(ERROR) << "Could not encrypt pending sync changes";
        return;
      }
      bytes.insert(bytes.end(), sealed.begin(), sealed.end());
      state.Set(kPending, base::Base64Encode(bytes));
    }
  }
  auto json = base::WriteJson(state);
  if (!json || !base::ImportantFileWriter::WriteFileAtomically(path_, *json)) {
    LOG(WARNING) << "Could not write " << path_;
  }
}

}  // namespace squishy_sync
