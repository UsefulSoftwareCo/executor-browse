// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SHELL_TYPES_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SHELL_TYPES_H_

#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "base/containers/flat_map.h"
#include "base/containers/span.h"
#include "base/functional/callback.h"
#include "base/time/time.h"
#include "base/types/expected.h"
#include "base/types/expected_macros.h"
#include "base/values.h"
#include "ui/gfx/geometry/rect.h"

class SkBitmap;

namespace gfx {
class Image;
class ImageSkia;
}  // namespace gfx

// Shared plumbing of the window.__malleableShell protocol
// (browser/shell-protocol/src/protocol.ts): JSON-RPC handlers keyed by method
// name, grouped in modules, and helpers for the protocol's JSON shapes.
namespace squishy_shell {

// A method's result: the JSON value it returns (base::Value() for `void`), or
// an error message, which rejects the caller's Promise.
using RpcResult = base::expected<base::Value, std::string>;
using RpcCallback = base::OnceCallback<void(RpcResult)>;
using RpcHandler = base::RepeatingCallback<void(const base::DictValue& params,
                                                RpcCallback callback)>;

// method name -> handler, filled by the modules of one window's shell.
class MethodTable {
 public:
  MethodTable();
  MethodTable(const MethodTable&) = delete;
  MethodTable& operator=(const MethodTable&) = delete;
  ~MethodTable();

  void Add(std::string method, RpcHandler handler);
  const RpcHandler* Find(std::string_view method) const;
  std::vector<std::string> Names() const;

 private:
  base::flat_map<std::string, RpcHandler, std::less<>> handlers_;
};

// A group of methods and the events that go with them (tabs, cdp, ...).
class BridgeModule {
 public:
  virtual ~BridgeModule() = default;
  virtual void RegisterMethods(MethodTable& methods) = 0;
};

RpcResult Ok();
RpcResult Ok(base::Value value);
RpcResult Ok(base::DictValue value);
RpcResult Ok(base::ListValue value);
RpcResult Error(std::string message);

// tabs.create, tabs.navigate and the bookmarks methods take no javascript:
// URL: whatever the shell was given, it runs no script in a page.
inline constexpr char kJavaScriptUrlError[] =
    "javascript: URLs are not allowed from shell UI";

// Parameter readers. Required ones fail with "<key> must be a <type>".
std::optional<std::string> OptString(const base::DictValue& params,
                                     std::string_view key);
base::expected<std::string, std::string> ReqString(
    const base::DictValue& params,
    std::string_view key);
std::optional<double> OptNumber(const base::DictValue& params,
                                std::string_view key);
base::expected<double, std::string> ReqNumber(const base::DictValue& params,
                                              std::string_view key);
std::optional<bool> OptBool(const base::DictValue& params,
                            std::string_view key);
base::expected<bool, std::string> ReqBool(const base::DictValue& params,
                                          std::string_view key);

// Rect <-> {x, y, width, height} (DIP).
base::expected<gfx::Rect, std::string> RectFromValue(const base::Value* value);
base::DictValue RectToDict(const gfx::Rect& rect);
base::expected<std::vector<gfx::Rect>, std::string> RectsFromValue(
    const base::Value* value);

// data: URLs for images handed to the shell.
std::string PngDataUrl(const SkBitmap& bitmap);
std::string PngDataUrl(const gfx::ImageSkia& image, float scale = 1.0f);
std::string PngDataUrl(const gfx::Image& image);
std::string JpegDataUrl(const SkBitmap& bitmap, int quality);
std::string DataUrl(std::string_view mime_type,
                    base::span<const uint8_t> bytes);

// Milliseconds since the Unix epoch, the protocol's timestamps.
double JsTime(base::Time time);

// The protocol's "default" context: the profile's own StoragePartition.
inline constexpr char kDefaultContextId[] = "default";

}  // namespace squishy_shell

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SHELL_TYPES_H_
