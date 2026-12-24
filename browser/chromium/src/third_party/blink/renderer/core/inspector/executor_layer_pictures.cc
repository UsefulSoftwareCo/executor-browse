// Copyright 2026 The Malleable Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "third_party/blink/renderer/core/inspector/executor_layer_pictures.h"

#include <algorithm>
#include <string_view>
#include <utility>

#include "base/containers/span.h"
#include "base/numerics/byte_conversions.h"
#include "base/strings/string_view_util.h"
#include "cc/layers/layer.h"
#include "cc/trees/clip_node.h"
#include "cc/trees/effect_node.h"
#include "cc/trees/layer_tree_host.h"
#include "cc/trees/property_tree.h"
#include "cc/trees/transform_node.h"
#include "skia/ext/codec_utils.h"
#include "third_party/skia/include/core/SkPicture.h"
#include "third_party/skia/include/core/SkSerialProcs.h"
#include "ui/gfx/geometry/mask_filter_info.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/rrect_f.h"
#include "ui/gfx/geometry/transform.h"

namespace blink {

namespace {

using protocol::Array;
using protocol::LayerTree::ExecutorClip;
using protocol::LayerTree::ExecutorLayer;
using protocol::LayerTree::ExecutorPicture;
using protocol::LayerTree::ExecutorPicturePart;

// Fonts can be far larger than the commands around them, so a marker stands in
// for each while serializing. Nothing records the length of a font's bytes.
constexpr std::string_view kFontMarker = "ExecutorFont";

// Some systems have emoji and CJK fonts of more than 100 MB.
constexpr size_t kMaxFontBytes = 32 * 1024 * 1024;

bool IsTooLarge(const SkTypeface& font) {
  Vector<SkFontTableTag> tags(font.countTables());
  font.readTableTags(SkSpan<SkFontTableTag>(tags.data(), tags.size()));
  size_t size = 0;
  for (const SkFontTableTag tag : tags) {
    size += font.getTableSize(tag);
  }
  return size > kMaxFontBytes;
}

base::span<const uint8_t> Bytes(const SkData& data) {
  // SAFETY: SkData holds `size()` bytes at `bytes()`.
  return UNSAFE_BUFFERS(base::span(data.bytes(), data.size()));
}

std::unique_ptr<Array<double>> Matrix(const gfx::Transform& transform) {
  if (transform.IsIdentity()) {
    return nullptr;
  }
  auto matrix = std::make_unique<Array<double>>(16);
  transform.GetColMajor(base::span(*matrix).first<16>());
  return matrix;
}

std::unique_ptr<ExecutorClip> Clip(const gfx::RectF& rect,
                                   const gfx::Transform& to_screen) {
  auto clip = ExecutorClip::create()
                  .setRect(protocol::DOM::Rect::create()
                               .setX(rect.x())
                               .setY(rect.y())
                               .setWidth(rect.width())
                               .setHeight(rect.height())
                               .build())
                  .build();
  if (auto matrix = Matrix(to_screen)) {
    clip->setTransform(std::move(matrix));
  }
  return clip;
}

// The property trees are the ones the compositor just used: this runs after
// LayerTree.layerTreeDidChange, which follows cc's own update.
std::unique_ptr<Array<ExecutorClip>> Clips(const cc::PropertyTrees& trees,
                                           const cc::Layer* layer) {
  auto clips = std::make_unique<Array<ExecutorClip>>();
  const auto& transforms = trees.transform_tree();
  // A clip that moves on its own does not limit where something shows.
  const auto moves = [&](int transform_id) {
    return transforms.Node(transform_id).to_screen_is_potentially_animated;
  };
  // The first two nodes are the root and the viewport, which the client's own
  // surface already clips to.
  for (int id = layer->clip_tree_index(); id > cc::kContentsRootPropertyNodeId;
       id = trees.clip_tree().Node(id).parent_id) {
    const cc::ClipNode& node = trees.clip_tree().Node(id);
    if (node.AppliesLocalClip() && !moves(node.transform_id)) {
      clips->emplace_back(
          Clip(node.clip, transforms.ToScreen(node.transform_id)));
    }
  }
  for (int id = layer->effect_tree_index();
       id > cc::kContentsRootPropertyNodeId;
       id = trees.effect_tree().Node(id).parent_id) {
    const cc::EffectNode& node = trees.effect_tree().Node(id);
    if (!node.mask_filter_info.HasRoundedCorners() ||
        moves(node.transform_id)) {
      continue;
    }
    const gfx::RRectF& rounded = node.mask_filter_info.rounded_corner_bounds();
    auto clip = Clip(rounded.rect(), transforms.ToScreen(node.transform_id));
    auto radii = std::make_unique<Array<double>>();
    for (auto corner :
         {gfx::RRectF::Corner::kUpperLeft, gfx::RRectF::Corner::kUpperRight,
          gfx::RRectF::Corner::kLowerRight, gfx::RRectF::Corner::kLowerLeft}) {
      const gfx::Vector2dF radius = rounded.GetCornerRadii(corner);
      radii->emplace_back(radius.x());
      radii->emplace_back(radius.y());
    }
    clip->setRadii(std::move(radii));
    clips->emplace_back(std::move(clip));
  }
  return clips;
}

// Multiplies the opacity of every effect around the layer. Returns false when
// one of them needs more than a fixed opacity, such as a blur or a fade.
bool ReadEffects(const cc::PropertyTrees& trees,
                 const cc::Layer* layer,
                 double* opacity) {
  bool simple = true;
  for (int id = layer->effect_tree_index(); id > cc::kRootPropertyNodeId;
       id = trees.effect_tree().Node(id).parent_id) {
    const cc::EffectNode& node = trees.effect_tree().Node(id);
    *opacity *= node.opacity;
    simple &= node.filters.IsEmpty() && node.backdrop_filters.IsEmpty() &&
              node.blend_mode == SkBlendMode::kSrcOver &&
              !node.mask_filter_info.HasGradientMask() &&
              !node.has_potential_opacity_animation &&
              !node.has_potential_filter_animation &&
              !node.has_potential_backdrop_filter_animation;
  }
  return simple;
}

}  // namespace

struct ExecutorLayerPictures::Serialization {
  STACK_ALLOCATED();

 public:
  ExecutorLayerPictures& pictures;
  Used used;
  bool too_large = false;
};

ExecutorLayerPictures::ExecutorLayerPictures() = default;
ExecutorLayerPictures::~ExecutorLayerPictures() = default;

std::unique_ptr<Array<ExecutorLayer>> ExecutorLayerPictures::Capture(
    const Vector<const cc::Layer*>& layers,
    bool full) {
  auto result = std::make_unique<Array<ExecutorLayer>>();
  HashMap<int, Picture> current;
  for (const cc::Layer* layer : layers) {
    const cc::PropertyTrees& trees = *layer->layer_tree_host()->property_trees();
    double opacity = 1;
    const bool simple = ReadEffects(trees, layer, &opacity);
    auto item = ExecutorLayer::create()
                    .setLayerId(String::Number(layer->id()))
                    .setWidth(layer->bounds().width())
                    .setHeight(layer->bounds().height())
                    .setOpacity(opacity)
                    .setClips(Clips(trees, layer))
                    .build();
    if (auto matrix = Matrix(layer->ScreenSpaceTransform())) {
      item->setTransform(std::move(matrix));
    }
    if (!simple) {
      item->setUnsupported(ExecutorLayer::UnsupportedEnum::Effect);
    }
    const bool moves = trees.transform_tree()
                           .Node(layer->transform_tree_index())
                           .to_screen_is_potentially_animated;
    if (moves) {
      item->setUnsupported(ExecutorLayer::UnsupportedEnum::Motion);
    }
    if (std::optional<Picture> picture = Serialize(layer)) {
      const auto previous = pictures_.find(layer->id());
      if (full || previous == pictures_.end() || previous->value != *picture) {
        auto parts = std::make_unique<Array<ExecutorPicturePart>>();
        for (const Part& part : picture->parts) {
          parts->emplace_back(ExecutorPicturePart::create()
                                  .setOffset(static_cast<int>(part.offset))
                                  .setResourceId(String::Number(part.resource))
                                  .build());
        }
        item->setPicture(
            ExecutorPicture::create()
                .setData(protocol::Binary::fromSpan(picture->data))
                .setParts(std::move(parts))
                .build());
      }
      current.insert(layer->id(), std::move(*picture));
    } else if (!moves) {
      // Canvas, video and frames from other processes have no commands here.
      item->setUnsupported(ExecutorLayer::UnsupportedEnum::Content);
    }
    result->emplace_back(std::move(item));
  }
  pictures_ = std::move(current);
  DropUnused();
  return result;
}

sk_sp<const SkData> ExecutorLayerPictures::Resource(int id) const {
  // WTF's hash tables reserve these two keys.
  if (id <= 0) {
    return nullptr;
  }
  const auto found = resources_.find(id);
  if (found == resources_.end()) {
    return nullptr;
  }
  return found->value.font
             ? found->value.font->serialize(
                   SkTypeface::SerializeBehavior::kDoIncludeData)
             : found->value.image;
}

std::optional<ExecutorLayerPictures::Picture> ExecutorLayerPictures::Serialize(
    const cc::Layer* layer) {
  const sk_sp<const SkPicture> commands = layer->GetPicture();
  if (!commands) {
    return std::nullopt;
  }
  Serialization context{*this};
  SkSerialProcs procs;
  procs.fTypefaceCtx = &context;
  procs.fTypefaceProc = [](SkTypeface* font, void* data) -> SkSerialReturnType {
    auto& to = *static_cast<Serialization*>(data);
    sk_sp<const SkData> marker = to.pictures.UseFont(font, to.used);
    to.too_large |= to.pictures.large_fonts_.Contains(font->uniqueID());
    return marker;
  };
  procs.fImageCtx = &context;
  procs.fImageProc = [](SkImage* image, void* data) -> SkSerialReturnType {
    auto& to = *static_cast<Serialization*>(data);
    return to.pictures.UseImage(image, to.used);
  };
  const sk_sp<const SkData> serialized = commands->serialize(&procs);
  if (!serialized || context.too_large) {
    return std::nullopt;
  }

  struct Cut {
    size_t from;
    size_t size;
    int resource;
  };
  Vector<Cut> cuts;
  const base::span<const uint8_t> whole = Bytes(*serialized);
  const std::string_view text = base::as_string_view(whole);
  for (const auto& [resource, bytes] : context.used) {
    const std::string_view needle = base::as_string_view(Bytes(*bytes));
    for (size_t at = text.find(needle); at != std::string_view::npos;
         at = text.find(needle, at + needle.size())) {
      cuts.push_back(Cut{at, needle.size(), resource});
    }
  }
  std::ranges::sort(cuts, {}, &Cut::from);

  Picture picture;
  size_t from = 0;
  for (const Cut& cut : cuts) {
    // One image's bytes can sit inside another's.
    if (cut.from < from) {
      continue;
    }
    picture.data.append_range(whole.subspan(from, cut.from - from));
    picture.parts.push_back(Part{picture.data.size(), cut.resource});
    from = cut.from + cut.size;
  }
  picture.data.append_range(whole.subspan(from));
  return picture;
}

sk_sp<const SkData> ExecutorLayerPictures::UseFont(SkTypeface* font,
                                                   Used& used) {
  const auto known = fonts_.insert(font->uniqueID(), last_resource_ + 1);
  if (known.is_new_entry) {
    resources_.insert(++last_resource_, Item{.font = sk_ref_sp(font)});
    if (!large_fonts_.Contains(font->uniqueID()) && IsTooLarge(*font)) {
      large_fonts_.insert(font->uniqueID());
    }
  }
  const int id = known.stored_value->value;
  Vector<uint8_t> marker;
  marker.append_range(base::as_byte_span(kFontMarker));
  marker.append_range(base::span(base::U32ToLittleEndian(id)));
  sk_sp<const SkData> data =
      SkData::MakeWithCopy(marker.data(), marker.size());
  used.Set(id, data);
  return data;
}

sk_sp<const SkData> ExecutorLayerPictures::UseImage(SkImage* image,
                                                    Used& used) {
  const auto known = images_.find(image->uniqueID());
  if (known != images_.end()) {
    const sk_sp<const SkData> data = resources_.find(known->value)->value.image;
    used.Set(known->value, data);
    return data;
  }
  sk_sp<const SkData> data = skia::EncodePngAsSkData(nullptr, image);
  if (!data) {
    return nullptr;
  }
  // A repaint can wrap the same pixels in a new SkImage.
  int id = 0;
  for (const auto& [other, item] : resources_) {
    if (item.image && item.image->equals(data.get())) {
      id = other;
      data = item.image;
      break;
    }
  }
  if (!id) {
    id = ++last_resource_;
    resources_.insert(id, Item{.image = data});
  }
  images_.insert(image->uniqueID(), id);
  used.Set(id, data);
  return data;
}

void ExecutorLayerPictures::DropUnused() {
  HashSet<int> used;
  for (const auto& [layer, picture] : pictures_) {
    for (const Part& part : picture.parts) {
      used.insert(part.resource);
    }
  }
  resources_.erase_if([&](const auto& entry) { return !used.Contains(entry.key); });
  const auto gone = [&](const auto& entry) {
    return !used.Contains(entry.value);
  };
  fonts_.erase_if(gone);
  images_.erase_if(gone);
}

}  // namespace blink
