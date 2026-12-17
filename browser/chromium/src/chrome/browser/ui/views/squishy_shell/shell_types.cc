// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/shell_types.h"

#include <utility>

#include "base/base64.h"
#include "base/strings/strcat.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "ui/gfx/codec/jpeg_codec.h"
#include "ui/gfx/codec/png_codec.h"
#include "ui/gfx/image/image.h"
#include "ui/gfx/image/image_skia.h"
#include "ui/gfx/image/image_skia_rep.h"

namespace squishy_shell {

MethodTable::MethodTable() = default;
MethodTable::~MethodTable() = default;

void MethodTable::Add(std::string method, RpcHandler handler) {
  handlers_[std::move(method)] = std::move(handler);
}

const RpcHandler* MethodTable::Find(std::string_view method) const {
  auto it = handlers_.find(method);
  return it == handlers_.end() ? nullptr : &it->second;
}

std::vector<std::string> MethodTable::Names() const {
  std::vector<std::string> names;
  for (const auto& [name, handler] : handlers_) {
    names.push_back(name);
  }
  return names;
}

RpcResult Ok() {
  return base::Value();
}
RpcResult Ok(base::Value value) {
  return value;
}
RpcResult Ok(base::DictValue value) {
  return base::Value(std::move(value));
}
RpcResult Ok(base::ListValue value) {
  return base::Value(std::move(value));
}
RpcResult Error(std::string message) {
  return base::unexpected(std::move(message));
}

std::optional<std::string> OptString(const base::DictValue& params,
                                     std::string_view key) {
  const std::string* value = params.FindString(key);
  return value ? std::optional<std::string>(*value) : std::nullopt;
}

base::expected<std::string, std::string> ReqString(
    const base::DictValue& params,
    std::string_view key) {
  const std::string* value = params.FindString(key);
  if (!value) {
    return base::unexpected(base::StrCat({key, " must be a string"}));
  }
  return base::ok(*value);
}

std::optional<double> OptNumber(const base::DictValue& params,
                                std::string_view key) {
  return params.FindDouble(key);
}

base::expected<double, std::string> ReqNumber(const base::DictValue& params,
                                              std::string_view key) {
  std::optional<double> value = params.FindDouble(key);
  if (!value) {
    return base::unexpected(base::StrCat({key, " must be a number"}));
  }
  return *value;
}

std::optional<bool> OptBool(const base::DictValue& params,
                            std::string_view key) {
  return params.FindBool(key);
}

base::expected<bool, std::string> ReqBool(const base::DictValue& params,
                                          std::string_view key) {
  std::optional<bool> value = params.FindBool(key);
  if (!value) {
    return base::unexpected(base::StrCat({key, " must be a boolean"}));
  }
  return *value;
}

base::expected<gfx::Rect, std::string> RectFromValue(const base::Value* value) {
  if (!value || !value->is_dict()) {
    return base::unexpected(
        std::string("a rect must be {x, y, width, height}"));
  }
  const base::DictValue& dict = value->GetDict();
  std::optional<double> x = dict.FindDouble("x");
  std::optional<double> y = dict.FindDouble("y");
  std::optional<double> width = dict.FindDouble("width");
  std::optional<double> height = dict.FindDouble("height");
  if (!x || !y || !width || !height) {
    return base::unexpected(
        std::string("a rect must be {x, y, width, height}"));
  }
  if (*width < 0 || *height < 0) {
    return base::unexpected(std::string("a rect cannot be negative"));
  }
  return gfx::Rect(static_cast<int>(*x), static_cast<int>(*y),
                   static_cast<int>(*width), static_cast<int>(*height));
}

base::DictValue RectToDict(const gfx::Rect& rect) {
  return base::DictValue()
      .Set("x", rect.x())
      .Set("y", rect.y())
      .Set("width", rect.width())
      .Set("height", rect.height());
}

base::expected<std::vector<gfx::Rect>, std::string> RectsFromValue(
    const base::Value* value) {
  std::vector<gfx::Rect> rects;
  if (!value) {
    return rects;
  }
  if (!value->is_list()) {
    return base::unexpected(std::string("rects must be an array"));
  }
  for (const base::Value& item : value->GetList()) {
    ASSIGN_OR_RETURN(gfx::Rect rect, RectFromValue(&item));
    rects.push_back(rect);
  }
  return rects;
}

std::string DataUrl(std::string_view mime_type,
                    base::span<const uint8_t> bytes) {
  return base::StrCat(
      {"data:", mime_type, ";base64,", base::Base64Encode(bytes)});
}

std::string PngDataUrl(const SkBitmap& bitmap) {
  if (bitmap.drawsNothing()) {
    return std::string();
  }
  std::optional<std::vector<uint8_t>> png =
      gfx::PNGCodec::EncodeBGRASkBitmap(bitmap, /*discard_transparency=*/false);
  return png ? DataUrl("image/png", *png) : std::string();
}

std::string PngDataUrl(const gfx::ImageSkia& image, float scale) {
  if (image.isNull()) {
    return std::string();
  }
  return PngDataUrl(image.GetRepresentation(scale).GetBitmap());
}

std::string PngDataUrl(const gfx::Image& image) {
  if (image.IsEmpty()) {
    return std::string();
  }
  return PngDataUrl(image.AsImageSkia(), 2.0f);
}

std::string JpegDataUrl(const SkBitmap& bitmap, int quality) {
  if (bitmap.drawsNothing()) {
    return std::string();
  }
  std::optional<std::vector<uint8_t>> jpeg =
      gfx::JPEGCodec::Encode(bitmap, quality);
  return jpeg ? DataUrl("image/jpeg", *jpeg) : std::string();
}

double JsTime(base::Time time) {
  return time.InMillisecondsFSinceUnixEpoch();
}

}  // namespace squishy_shell
