// Copyright 2026 The Malleable Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef THIRD_PARTY_BLINK_RENDERER_CORE_INSPECTOR_EXECUTOR_LAYER_PICTURES_H_
#define THIRD_PARTY_BLINK_RENDERER_CORE_INSPECTOR_EXECUTOR_LAYER_PICTURES_H_

#include <cstdint>
#include <memory>
#include <optional>

#include "third_party/blink/renderer/core/inspector/protocol/layer_tree.h"
#include "third_party/blink/renderer/platform/wtf/hash_map.h"
#include "third_party/blink/renderer/platform/wtf/hash_set.h"
#include "third_party/blink/renderer/platform/wtf/vector.h"
#include "third_party/skia/include/core/SkData.h"
#include "third_party/skia/include/core/SkImage.h"
#include "third_party/skia/include/core/SkRefCnt.h"
#include "third_party/skia/include/core/SkTypeface.h"

namespace cc {
class Layer;
}

namespace blink {

// Lets a DevTools client draw a page itself: the draw commands of each layer
// that changed since the last capture, plus the fonts and images they use.
// Each font and image is cut out of the commands and fetched once by id.
class ExecutorLayerPictures {
 public:
  ExecutorLayerPictures();
  ExecutorLayerPictures(const ExecutorLayerPictures&) = delete;
  ExecutorLayerPictures& operator=(const ExecutorLayerPictures&) = delete;
  ~ExecutorLayerPictures();

  // `layers` are in drawing order. `full` repeats unchanged pictures.
  std::unique_ptr<protocol::Array<protocol::LayerTree::ExecutorLayer>> Capture(
      const Vector<const cc::Layer*>& layers,
      bool full);

  // Null once no captured layer uses the resource.
  sk_sp<const SkData> Resource(int id) const;

 private:
  struct Part {
    // Where the resource belongs in `Picture::data`.
    wtf_size_t offset;
    int resource;
    friend bool operator==(const Part&, const Part&) = default;
  };
  struct Picture {
    Vector<uint8_t> data;
    Vector<Part> parts;
    friend bool operator==(const Picture&, const Picture&) = default;
  };
  struct Item {
    sk_sp<SkTypeface> font;
    sk_sp<const SkData> image;
  };
  // What one serialization replaced: resource ids and the bytes to cut out.
  using Used = HashMap<int, sk_sp<const SkData>>;
  struct Serialization;

  std::optional<Picture> Serialize(const cc::Layer* layer);
  sk_sp<const SkData> UseFont(SkTypeface* font, Used& used);
  sk_sp<const SkData> UseImage(SkImage* image, Used& used);
  void DropUnused();

  int last_resource_ = 0;
  HashMap<int, Item> resources_;
  // Skia's unique ids to resource ids.
  HashMap<uint32_t, int> fonts_;
  HashMap<uint32_t, int> images_;
  // Skia's unique ids of fonts that are too large to send.
  HashSet<uint32_t> large_fonts_;
  // By layer id.
  HashMap<int, Picture> pictures_;
};

}  // namespace blink

#endif  // THIRD_PARTY_BLINK_RENDERER_CORE_INSPECTOR_EXECUTOR_LAYER_PICTURES_H_
