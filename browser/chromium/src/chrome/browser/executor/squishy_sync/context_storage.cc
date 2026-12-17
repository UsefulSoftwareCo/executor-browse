// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/executor/squishy_sync/context_storage.h"

#include <cstdint>
#include <memory>
#include <optional>
#include <set>
#include <utility>
#include <vector>

#include "base/barrier_callback.h"
#include "base/functional/bind.h"
#include "base/functional/callback.h"
#include "base/functional/callback_helpers.h"
#include "base/memory/weak_ptr.h"
#include "base/strings/strcat.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "chrome/browser/executor/context_partition.h"
#include "components/services/storage/public/mojom/local_storage_control.mojom.h"
#include "content/public/browser/browser_context.h"
#include "content/public/browser/storage_partition.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "third_party/blink/public/common/storage_key/storage_key.h"
#include "third_party/blink/public/mojom/dom_storage/storage_area.mojom.h"
#include "url/gurl.h"

namespace squishy_sync {

namespace {

// third_party/blink/renderer/modules/storage/cached_storage_area.cc: a
// localStorage key or value is one format byte, then Latin-1 bytes or
// UTF-16 code units (native byte order, little endian on every platform we
// ship). Blink picks Latin-1 whenever every code unit fits in a byte.
constexpr uint8_t kStorageFormatUtf16 = 0;
constexpr uint8_t kStorageFormatLatin1 = 1;

std::vector<uint8_t> EncodeStorageString(std::string_view utf8) {
  const std::u16string text = base::UTF8ToUTF16(utf8);
  bool latin1 = true;
  for (char16_t unit : text) {
    if (unit > 0xFF) {
      latin1 = false;
      break;
    }
  }
  std::vector<uint8_t> bytes;
  if (latin1) {
    bytes.reserve(text.size() + 1);
    bytes.push_back(kStorageFormatLatin1);
    for (char16_t unit : text) {
      bytes.push_back(static_cast<uint8_t>(unit));
    }
    return bytes;
  }
  bytes.reserve(text.size() * 2 + 1);
  bytes.push_back(kStorageFormatUtf16);
  for (char16_t unit : text) {
    bytes.push_back(static_cast<uint8_t>(unit & 0xFF));
    bytes.push_back(static_cast<uint8_t>(unit >> 8));
  }
  return bytes;
}

std::optional<std::string> DecodeStorageString(
    const std::vector<uint8_t>& bytes) {
  if (bytes.empty()) {
    return std::string();
  }
  std::u16string text;
  if (bytes[0] == kStorageFormatLatin1) {
    text.reserve(bytes.size() - 1);
    for (size_t i = 1; i < bytes.size(); ++i) {
      text.push_back(bytes[i]);
    }
  } else if (bytes[0] == kStorageFormatUtf16 && bytes.size() % 2 == 1) {
    text.reserve((bytes.size() - 1) / 2);
    for (size_t i = 1; i + 1 < bytes.size(); i += 2) {
      text.push_back(static_cast<char16_t>(bytes[i] | (bytes[i + 1] << 8)));
    }
  } else {
    return std::nullopt;
  }
  return base::UTF16ToUTF8(text);
}

// Check the final snapshot before deleting anything. Blink charges two
// bytes per UTF-16 code unit, even when it can store a string as Latin-1.
bool FitsStorageQuota(const StorageItems& puts,
                      const StorageItems& before = {},
                      const std::vector<std::string>& deletes = {}) {
  const auto units = [](const std::string& value) {
    return base::IsStringASCII(value) ? value.size()
                                      : base::UTF8ToUTF16(value).size();
  };
  size_t used = 0;
  for (const auto& [key, value] : puts) {
    used += units(key) + units(value);
  }
  const std::set<std::string_view> removed(deletes.begin(), deletes.end());
  for (const auto& [key, value] : before) {
    if (!puts.contains(key) && !removed.contains(key)) {
      used += units(key) + units(value);
    }
  }
  return used <= blink::mojom::StorageArea::kPerStorageAreaQuota / 2;
}

// One StorageArea connection for one read or one replace. Owns itself until
// its callback has run: on the reply, or with an error when the storage
// service drops the pipe.
class StorageAreaOperation {
 public:
  static StorageAreaOperation* Start(content::StoragePartition* partition,
                                     const url::Origin& origin) {
    auto* operation = new StorageAreaOperation();
    partition->GetLocalStorageControl()->BindStorageArea(
        blink::StorageKey::CreateFirstParty(origin),
        operation->area_.BindNewPipeAndPassReceiver());
    return operation;
  }

  StorageAreaOperation(const StorageAreaOperation&) = delete;
  StorageAreaOperation& operator=(const StorageAreaOperation&) = delete;

  void Get(GetStorageCallback callback) {
    get_callback_ = std::move(callback);
    area_.set_disconnect_handler(base::BindOnce(
        &StorageAreaOperation::Fail, base::Unretained(this),
        std::string("The storage service closed the area")));
    area_->GetAll(/*new_observer=*/mojo::NullRemote(),
                  base::BindOnce(&StorageAreaOperation::OnGetAll,
                                 base::Unretained(this)));
  }

  void Replace(StorageItems items, SetStorageCallback callback) {
    set_callback_ = std::move(callback);
    area_.set_disconnect_handler(base::BindOnce(
        &StorageAreaOperation::Fail, base::Unretained(this),
        std::string("The storage service closed the area")));
    // Every key is absent after DeleteAll(), so each Put()'s old value is
    // nullopt: exactly what the area's observers must be told.
    area_->DeleteAll(/*source=*/nullptr, /*new_observer=*/mojo::NullRemote(),
                     base::DoNothing());
    if (items.empty()) {
      // Ordered after DeleteAll() on the same pipe.
      area_->GetAll(mojo::NullRemote(),
                    base::BindOnce(&StorageAreaOperation::OnReplaced,
                                   base::Unretained(this), true));
      return;
    }
    auto barrier = base::BarrierCallback<bool>(
        items.size(), base::BindOnce(&StorageAreaOperation::OnPuts,
                                     base::Unretained(this)));
    for (const auto& [key, value] : items) {
      area_->Put(EncodeStorageString(key), EncodeStorageString(value),
                 /*client_old_value=*/std::nullopt, /*source=*/nullptr,
                 barrier);
    }
  }

  void Update(const StorageItems& before,
              StorageItems puts,
              std::vector<std::string> deletes,
              SetStorageCallback callback) {
    set_callback_ = std::move(callback);
    area_.set_disconnect_handler(base::BindOnce(
        &StorageAreaOperation::Fail, base::Unretained(this),
        std::string("The storage service closed the area")));
    if (puts.empty() && deletes.empty()) {
      // A reply on the pipe, so the callback never runs re-entrantly.
      area_->GetAll(mojo::NullRemote(),
                    base::BindOnce(&StorageAreaOperation::OnReplaced,
                                   base::Unretained(this), true));
      return;
    }
    const auto old_value =
        [&before](const std::string& key)
        -> std::optional<std::vector<uint8_t>> {
      const auto it = before.find(key);
      if (it == before.end()) {
        return std::nullopt;
      }
      return EncodeStorageString(it->second);
    };
    auto barrier = base::BarrierCallback<bool>(
        puts.size() + deletes.size(),
        base::BindOnce(&StorageAreaOperation::OnPuts,
                       base::Unretained(this)));
    for (const std::string& key : deletes) {
      area_->Delete(EncodeStorageString(key), old_value(key),
                    /*source=*/nullptr, base::BindOnce(barrier, true));
    }
    for (const auto& [key, value] : puts) {
      area_->Put(EncodeStorageString(key), EncodeStorageString(value),
                 old_value(key), /*source=*/nullptr, barrier);
    }
  }

 private:
  StorageAreaOperation() = default;
  ~StorageAreaOperation() = default;

  void OnGetAll(std::vector<blink::mojom::KeyValuePtr> data) {
    StorageItems items;
    for (const blink::mojom::KeyValuePtr& entry : data) {
      std::optional<std::string> key = DecodeStorageString(entry->key);
      std::optional<std::string> value = DecodeStorageString(entry->value);
      if (key && value) {
        items.emplace(std::move(*key), std::move(*value));
      }
    }
    std::move(get_callback_).Run(std::move(items));
    delete this;
  }

  void OnPuts(std::vector<bool> results) {
    bool ok = true;
    for (bool result : results) {
      ok = ok && result;
    }
    OnReplaced(ok, {});
  }

  void OnReplaced(bool ok, std::vector<blink::mojom::KeyValuePtr>) {
    if (ok) {
      std::move(set_callback_).Run(base::ok());
    } else {
      std::move(set_callback_)
          .Run(base::unexpected(std::string(
              "localStorage rejected an item (quota exceeded?)")));
    }
    delete this;
  }

  void Fail(std::string error) {
    if (get_callback_) {
      std::move(get_callback_).Run(base::unexpected(error));
    }
    if (set_callback_) {
      std::move(set_callback_).Run(base::unexpected(error));
    }
    delete this;
  }

  mojo::Remote<blink::mojom::StorageArea> area_;
  GetStorageCallback get_callback_;
  SetStorageCallback set_callback_;
};

}  // namespace

bool IsSyncContextId(std::string_view context_id) {
  return context_id == kDefaultContextId ||
         executor::IsValidContextId(context_id);
}

content::StoragePartition* GetSyncContextPartition(
    content::BrowserContext* browser_context,
    std::string_view context_id) {
  if (context_id == kDefaultContextId) {
    return browser_context->GetDefaultStoragePartition();
  }
  if (!executor::IsValidContextId(context_id)) {
    return nullptr;
  }
  return executor::GetContextStoragePartition(browser_context, context_id);
}

base::expected<url::Origin, std::string> ParseStorageOrigin(
    std::string_view text) {
  const GURL url(text);
  if (!url.is_valid() || !url.SchemeIsHTTPOrHTTPS()) {
    return base::unexpected(
        base::StrCat({"'", text, "' is not an http(s) origin"}));
  }
  url::Origin origin = url::Origin::Create(url);
  if (origin.opaque() || origin.Serialize() != text) {
    return base::unexpected(base::StrCat(
        {"'", text, "' is not an origin as URL.origin prints it"}));
  }
  return origin;
}

void GetOriginStorage(content::BrowserContext* browser_context,
                      std::string_view context_id,
                      const url::Origin& origin,
                      GetStorageCallback callback) {
  content::StoragePartition* partition =
      GetSyncContextPartition(browser_context, context_id);
  if (!partition) {
    std::move(callback).Run(base::unexpected(
        std::string("contextId must be \"default\" or a lowercase UUID v4")));
    return;
  }
  StorageAreaOperation::Start(partition, origin)->Get(std::move(callback));
}

void SetOriginStorage(content::BrowserContext* browser_context,
                      std::string_view context_id,
                      const url::Origin& origin,
                      StorageItems items,
                      SetStorageCallback callback) {
  content::StoragePartition* partition =
      GetSyncContextPartition(browser_context, context_id);
  if (!partition) {
    std::move(callback).Run(base::unexpected(
        std::string("contextId must be \"default\" or a lowercase UUID v4")));
    return;
  }
  if (!FitsStorageQuota(items)) {
    std::move(callback).Run(base::unexpected(
        std::string("The replacement exceeds the localStorage quota")));
    return;
  }
  StorageAreaOperation::Start(partition, origin)
      ->Replace(std::move(items), std::move(callback));
}

void UpdateOriginStorage(content::BrowserContext* browser_context,
                         std::string_view context_id,
                         const url::Origin& origin,
                         const StorageItems& before,
                         StorageItems puts,
                         std::vector<std::string> deletes,
                         SetStorageCallback callback) {
  content::StoragePartition* partition =
      GetSyncContextPartition(browser_context, context_id);
  if (!partition) {
    std::move(callback).Run(base::unexpected(
        std::string("contextId must be \"default\" or a lowercase UUID v4")));
    return;
  }
  if (!FitsStorageQuota(puts, before, deletes)) {
    std::move(callback).Run(base::unexpected(
        std::string("The merged snapshot exceeds the localStorage quota")));
    return;
  }
  StorageAreaOperation::Start(partition, origin)
      ->Update(before, std::move(puts), std::move(deletes),
               std::move(callback));
}

}  // namespace squishy_sync
