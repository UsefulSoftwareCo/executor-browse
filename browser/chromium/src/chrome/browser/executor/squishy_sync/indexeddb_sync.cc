// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/executor/squishy_sync/indexeddb_sync.h"

#include <sys/stat.h>

#include <algorithm>
#include <array>
#include <string_view>
#include <utility>

#include "base/containers/unique_ptr_adapters.h"
#include "base/files/file.h"
#include "base/files/file_enumerator.h"
#include "base/files/file_util.h"
#include "base/functional/bind.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/logging.h"
#include "base/numerics/byte_conversions.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_split.h"
#include "base/task/bind_post_task.h"
#include "base/task/thread_pool.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "chrome/browser/executor/squishy_sync/context_storage.h"
#include "chrome/browser/profiles/profile.h"
#include "components/services/storage/public/cpp/buckets/bucket_locator.h"
#include "content/public/browser/storage_partition.h"
#include "crypto/hash.h"
#include "mojo/public/cpp/bindings/callback_helpers.h"
#include "net/base/net_errors.h"
#include "net/base/request_priority.h"
#include "net/http/http_request_headers.h"
#include "net/http/http_response_headers.h"
#include "net/traffic_annotation/network_traffic_annotation.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/shared_url_loader_factory.h"
#include "services/network/public/cpp/simple_url_loader.h"
#include "services/network/public/mojom/url_response_head.mojom.h"
#include "third_party/blink/public/common/storage_key/storage_key.h"
#include "third_party/zlib/zlib.h"
#include "url/origin.h"
#include "url/url_constants.h"

#if BUILDFLAG(IS_WIN)
#include "chrome/browser/executor/malleable_config/win_files.h"
#endif

namespace squishy_sync {

namespace {

// After an origin's last change, how long it must stay quiet before it is
// snapshotted; and how often a snapshot refused by open connections (or a
// failed transfer) is tried again.
constexpr base::TimeDelta kQuietPeriod = base::Seconds(3);
constexpr base::TimeDelta kFirstRetry = base::Seconds(5);
constexpr base::TimeDelta kMaxRetry = base::Seconds(60);
constexpr base::TimeDelta kRequestTimeout = base::Minutes(10);
// This client's caps on one IndexedDB file and on an origin's file count.
constexpr int64_t kMaxBlobBytes = 512LL * 1024 * 1024;
constexpr size_t kMaxFiles = 100'000;
// Hashes per POST /v1/blobs/missing: the reply stays far below
// SimpleURLLoader's bounded string size.
constexpr size_t kMissingBatch = 20'000;
constexpr size_t kIoBufferBytes = 256 * 1024;
// The gzip header's "unknown" OS byte: the same bytes compress to the same
// blob on every platform.
constexpr int kGzipUnknownOs = 255;

constexpr net::NetworkTrafficAnnotationTag kBlobTrafficAnnotation =
    net::DefineNetworkTrafficAnnotation("squishy_sync_blobs", R"(
        semantics {
          sender: "Executor Browse sync client"
          description:
            "Uploads and downloads the compressed files of the IndexedDB "
            "databases of the person's own browser contexts to and from "
            "their Executor Browse sync hub, so each of their devices has the "
            "same IndexedDB data."
          trigger:
            "An origin's IndexedDB changed on this device, or another "
            "device changed it (with --malleable-sync-url)."
          data: "Compressed IndexedDB files and their SHA-256 hashes."
          destination: OTHER
          destination_other: "The sync hub named by --malleable-sync-url."
        }
        policy {
          cookies_allowed: NO
          setting: "Only runs with --malleable-sync-url."
          policy_exception_justification: "Not implemented."
        })");

bool IsLowerHex(std::string_view text) {
  return std::ranges::all_of(text, [](char c) {
    return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f');
  });
}

bool IsPathSegment(std::string_view segment) {
#if BUILDFLAG(IS_WIN)
  if (segment.ends_with('.') ||
      base::IsReservedNameOnWindows(
          base::FilePath::FromUTF8Unsafe(segment).value())) {
    return false;
  }
#endif
  if (segment.empty() || segment.front() == '.') {
    return false;
  }
  return std::ranges::all_of(segment, [](char c) {
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
           (c >= '0' && c <= '9') || c == '_' || c == '-' || c == '.';
  });
}

// A manifest path: a role directory and 1-8 plain segments. Checked on
// receipt too: a path from the hub becomes a file path.
bool IsManifestPath(std::string_view path) {
  if (path.size() > 512) {
    return false;
  }
  const std::vector<std::string_view> segments = base::SplitStringPiece(
      path, "/", base::KEEP_WHITESPACE, base::SPLIT_WANT_ALL);
  if (segments.size() < 2 || segments.size() > 9) {
    return false;
  }
  if (segments[0] != "leveldb" && segments[0] != "blob" &&
      segments[0] != "sqlite") {
    return false;
  }
  return std::ranges::all_of(base::span(segments).subspan(1u),
                             &IsPathSegment);
}

base::FilePath AppendManifestPath(const base::FilePath& base,
                                  std::string_view path) {
  base::FilePath result = base;
  for (std::string_view segment : base::SplitStringPiece(
           path, "/", base::KEEP_WHITESPACE, base::SPLIT_WANT_ALL)) {
    result = result.AppendASCII(segment);
  }
  return result;
}

std::optional<IndexedDbFile> FileFromJson(const base::Value& value) {
  const base::DictValue* dict = value.GetIfDict();
  if (!dict) {
    return std::nullopt;
  }
  const std::string* path = dict->FindString("path");
  const std::string* sha256 = dict->FindString("sha256");
  const std::optional<double> raw = dict->FindDouble("rawSize");
  const std::optional<double> compressed = dict->FindDouble("compressedSize");
  if (!path || !sha256 || !raw || !compressed || !IsManifestPath(*path) ||
      sha256->size() != 64 || !IsLowerHex(*sha256) || *raw < 0 ||
      *compressed < 0 || *compressed > kMaxBlobBytes) {
    return std::nullopt;
  }
  return IndexedDbFile{*path, *sha256, static_cast<int64_t>(*raw),
                       static_cast<int64_t>(*compressed)};
}

base::DictValue FileToJson(const IndexedDbFile& file) {
  return base::DictValue()
      .Set("path", file.path)
      .Set("sha256", file.sha256)
      .Set("rawSize", static_cast<double>(file.raw_size))
      .Set("compressedSize", static_cast<double>(file.compressed_size));
}

// Both lists are sorted by path. Paths cannot contain a newline, and the
// hash and sizes have fixed widths, so file boundaries are unambiguous.
std::string ManifestDigest(const std::vector<IndexedDbFile>& files) {
  crypto::hash::Hasher hasher(crypto::hash::kSha256);
  for (const auto& file : files) {
    hasher.Update(file.path);
    hasher.Update("\n");
    hasher.Update(file.sha256);
    hasher.Update(base::I64ToLittleEndian(file.raw_size));
    hasher.Update(base::I64ToLittleEndian(file.compressed_size));
  }
  std::array<uint8_t, crypto::hash::kSha256Size> digest;
  hasher.Finish(digest);
  return base::HexEncodeLower(digest);
}

std::string CacheKey(const IndexedDbSync::OriginKey& key) {
  return base::StrCat({key.first, "\n", key.second, "\n"});
}

// A file's inode, size and modification time (ns), if it is a regular file.
struct Stat {
  uint64_t inode = 0;
  int64_t size = 0;
  int64_t mtime_ns = 0;
};

std::optional<Stat> StatFile(const base::FilePath& path) {
#if BUILDFLAG(IS_WIN)
  auto file = malleable_win::OpenRegular(path, FILE_READ_ATTRIBUTES);
  BY_HANDLE_FILE_INFORMATION info;
  if (!file.IsValid() ||
      !GetFileInformationByHandle(file.GetPlatformFile(), &info)) {
    return std::nullopt;
  }
  return Stat{(uint64_t{info.nFileIndexHigh} << 32) | info.nFileIndexLow,
              file.GetLength(),
              (int64_t{info.ftLastWriteTime.dwHighDateTime} << 32) |
                  info.ftLastWriteTime.dwLowDateTime};
#else
  base::stat_wrapper_t info;
  if (base::File::Stat(path, &info) != 0 || !S_ISREG(info.st_mode)) {
    return std::nullopt;
  }
#if BUILDFLAG(IS_APPLE)
  const int64_t mtime_ns =
      static_cast<int64_t>(info.st_mtimespec.tv_sec) * 1'000'000'000 +
      info.st_mtimespec.tv_nsec;
#else
  const int64_t mtime_ns =
      static_cast<int64_t>(info.st_mtim.tv_sec) * 1'000'000'000 +
      info.st_mtim.tv_nsec;
#endif
  return Stat{static_cast<uint64_t>(info.st_ino),
              static_cast<int64_t>(info.st_size), mtime_ns};
#endif
}

struct Gzipped {
  std::string sha256;
  int64_t raw_size = 0;
  int64_t compressed_size = 0;
};

// Files at most this large are compressed to check whether a local copy is
// the manifest's blob, instead of downloading it.
constexpr int64_t kMaxVerifiedReuseBytes = 64 * 1024 * 1024;

// Gzips `from` into `to`, hashing the compressed stream as it is written.
std::optional<Gzipped> GzipFile(const base::FilePath& from,
                                const base::FilePath& to) {
  base::File in(from, base::File::FLAG_OPEN | base::File::FLAG_READ);
  base::File out(to, base::File::FLAG_CREATE_ALWAYS | base::File::FLAG_WRITE);
  if (!in.IsValid() || !out.IsValid()) {
    return std::nullopt;
  }
  z_stream stream = {};
  if (deflateInit2(&stream, Z_DEFAULT_COMPRESSION, Z_DEFLATED, MAX_WBITS + 16,
                   8, Z_DEFAULT_STRATEGY) != Z_OK) {
    return std::nullopt;
  }
  gz_header header = {};
  header.os = kGzipUnknownOs;
  deflateSetHeader(&stream, &header);
  crypto::hash::Hasher hasher(crypto::hash::kSha256);
  std::vector<uint8_t> input(kIoBufferBytes);
  std::vector<uint8_t> output(kIoBufferBytes);
  Gzipped result;
  bool ok = true;
  int status = Z_OK;
  while (ok && status != Z_STREAM_END) {
    const std::optional<size_t> read = in.ReadAtCurrentPos(input);
    if (!read) {
      ok = false;
      break;
    }
    result.raw_size += static_cast<int64_t>(*read);
    const int flush = *read == 0 ? Z_FINISH : Z_NO_FLUSH;
    stream.next_in = input.data();
    stream.avail_in = static_cast<uInt>(*read);
    do {
      stream.next_out = output.data();
      stream.avail_out = static_cast<uInt>(output.size());
      status = deflate(&stream, flush);
      if (status == Z_STREAM_ERROR) {
        ok = false;
        break;
      }
      const size_t produced = output.size() - stream.avail_out;
      const base::span<const uint8_t> bytes =
          base::span(output).first(produced);
      if (!out.WriteAtCurrentPosAndCheck(bytes)) {
        ok = false;
        break;
      }
      hasher.Update(bytes);
      result.compressed_size += static_cast<int64_t>(produced);
    } while (stream.avail_out == 0);
    if (flush == Z_FINISH && status != Z_STREAM_END) {
      ok = false;
    }
  }
  deflateEnd(&stream);
  if (!ok || result.compressed_size > kMaxBlobBytes) {
    return std::nullopt;
  }
  std::array<uint8_t, crypto::hash::kSha256Size> digest;
  hasher.Finish(digest);
  result.sha256 = base::HexEncodeLower(digest);
  return result;
}

// Inflates the downloaded blob `gzip` into `to`, verifying its SHA-256 and
// both sizes against the manifest. `gzip` is removed either way.
bool InflateBlob(const base::FilePath& gzip,
                 const IndexedDbFile& file,
                 const base::FilePath& to) {
  bool ok = base::CreateDirectory(to.DirName());
  base::File in(gzip, base::File::FLAG_OPEN | base::File::FLAG_READ);
  base::File out(to, base::File::FLAG_CREATE_ALWAYS | base::File::FLAG_WRITE);
  z_stream stream = {};
  ok = ok && in.IsValid() && out.IsValid() &&
       inflateInit2(&stream, MAX_WBITS + 16) == Z_OK;
  if (!ok) {
    base::DeleteFile(gzip);
    return false;
  }
  crypto::hash::Hasher hasher(crypto::hash::kSha256);
  std::vector<uint8_t> input(kIoBufferBytes);
  std::vector<uint8_t> output(kIoBufferBytes);
  int64_t compressed = 0;
  int64_t raw = 0;
  int status = Z_OK;
  while (ok) {
    const std::optional<size_t> read = in.ReadAtCurrentPos(input);
    if (!read) {
      ok = false;
      break;
    }
    if (*read == 0) {
      break;
    }
    const base::span<const uint8_t> chunk = base::span(input).first(*read);
    hasher.Update(chunk);
    compressed += static_cast<int64_t>(*read);
    stream.next_in = input.data();
    stream.avail_in = static_cast<uInt>(*read);
    while (ok && stream.avail_in > 0 && status != Z_STREAM_END) {
      stream.next_out = output.data();
      stream.avail_out = static_cast<uInt>(output.size());
      status = inflate(&stream, Z_NO_FLUSH);
      if (status != Z_OK && status != Z_STREAM_END) {
        ok = false;
        break;
      }
      const size_t produced = output.size() - stream.avail_out;
      raw += static_cast<int64_t>(produced);
      ok = raw <= file.raw_size &&
           out.WriteAtCurrentPosAndCheck(base::span(output).first(produced));
    }
    // Bytes after the gzip member are not part of any blob this client
    // writes.
    if (status == Z_STREAM_END && stream.avail_in > 0) {
      ok = false;
    }
  }
  inflateEnd(&stream);
  in.Close();
  base::DeleteFile(gzip);
  std::array<uint8_t, crypto::hash::kSha256Size> digest;
  hasher.Finish(digest);
  return ok && status == Z_STREAM_END && raw == file.raw_size &&
         compressed == file.compressed_size &&
         base::HexEncodeLower(digest) == file.sha256;
}

}  // namespace

// One origin's IndexedDB as this device syncs it.
struct IndexedDbSync::Origin {
  explicit Origin(IndexedDbSync* sync) : apply_callbacks(sync) {}

  // The hub manifest revision this device's files are (persisted), and that
  // manifest's files when known this session.
  int64_t revision = 0;
  std::optional<std::vector<IndexedDbFile>> files;
  // Pages changed the origin's IndexedDB since `files`; `generation` counts
  // each change, so an upload that started before one leaves it dirty.
  bool dirty = false;
  uint64_t generation = 0;
  // An upload or apply runs (one at a time).
  bool running = false;
  // Offer everything again once that is over: it began before the hub erased
  // its copy.
  bool offer_again = false;
  // The newest manifest from the hub not applied yet, and the one being
  // applied.
  std::shared_ptr<Manifest> pending_remote;
  std::shared_ptr<Manifest> pending_apply;
  // Flush() callers, run once the origin's changes are sent.
  std::vector<base::OnceClosure> flush_waiters;
  // An IndexedDbPut waiting for its answer, and the change it covers.
  std::shared_ptr<Snapshot> in_flight;
  uint64_t in_flight_generation = 0;
  // Survives a lost reply without retaining the uploaded snapshot.
  std::string sent_digest;
  bool retried_missing = false;
  base::OneShotTimer timer;
  base::TimeDelta retry = kFirstRetry;
  // Cancels only this origin's old downloads when its Space is rebound.
  base::WeakPtrFactory<IndexedDbSync> apply_callbacks;
};

struct IndexedDbSync::Manifest {
  base::OnceCallback<void(bool)> done;
  int64_t revision = 0;
  std::vector<IndexedDbFile> files;
};

// A snapshot of an origin's files, gzipped and hashed (sorted by path).
struct IndexedDbSync::Snapshot {
  base::FilePath dir;
  std::vector<IndexedDbFile> files;
  // Each file in the snapshot, and its gzip (empty when its hash came from
  // the cache and nothing was compressed).
  std::vector<base::FilePath> sources;
  std::vector<base::FilePath> gzips;
  // The origin's cache entries after this snapshot, by path.
  std::map<std::string, FileStamp> stamps;
  // Also runs when a disconnect cancels an asynchronous upload callback.
  base::ScopedClosureRunner cleanup;
};

namespace {

// Compressed blobs are siblings of the snapshot, so deleting its directory
// alone leaves a copy of every changed file until the next browser start.
void DeleteSnapshot(const base::FilePath& dir) {
  base::DeletePathRecursively(dir);
  base::DeletePathRecursively(dir.AddExtensionASCII("gz"));
}

// Builds the snapshot of `dir` (as SnapshotBucketFiles() wrote it): every
// file's manifest entry, compressing only files whose stamp is not in
// `cache` (by path). Runs on the file sequence.
template <typename SnapshotT, typename StampT>
std::optional<SnapshotT> BuildSnapshot(base::FilePath dir,
                                       std::map<std::string, StampT> cache,
                                       base::FilePath gzip_dir) {
  SnapshotT snapshot;
  snapshot.dir = dir;
  if (!base::CreateDirectory(gzip_dir)) {
    return std::nullopt;
  }
  std::vector<std::pair<std::string, base::FilePath>> found;
  base::FileEnumerator files(dir, /*recursive=*/true,
                             base::FileEnumerator::FILES);
  for (base::FilePath path = files.Next(); !path.empty(); path = files.Next()) {
    base::FilePath relative;
    if (!dir.AppendRelativePath(path, &relative)) {
      return std::nullopt;
    }
    std::string manifest_path = relative.AsUTF8Unsafe();
    std::ranges::replace(manifest_path, '\\', '/');
    if (!IsManifestPath(manifest_path) || found.size() >= kMaxFiles) {
      LOG(WARNING) << "Executor Browse sync: IndexedDB file " << manifest_path
                   << " can't be synced";
      return std::nullopt;
    }
    found.emplace_back(std::move(manifest_path), path);
  }
  std::ranges::sort(found);
  size_t index = 0;
  for (auto& [manifest_path, path] : found) {
    const std::optional<Stat> stat = StatFile(path);
    if (!stat) {
      return std::nullopt;
    }
    StampT stamp{stat->inode, stat->size, stat->mtime_ns, {}, 0};
    base::FilePath gzip;
    const auto cached = cache.find(manifest_path);
    if (cached != cache.end() && cached->second.inode == stamp.inode &&
        cached->second.size == stamp.size &&
        cached->second.mtime_ns == stamp.mtime_ns) {
      stamp.sha256 = cached->second.sha256;
      stamp.compressed_size = cached->second.compressed_size;
    } else {
      gzip = gzip_dir.AppendASCII(base::NumberToString(index) + ".gz");
      const std::optional<Gzipped> gzipped = GzipFile(path, gzip);
      if (!gzipped || gzipped->raw_size != stamp.size) {
        return std::nullopt;
      }
      stamp.sha256 = gzipped->sha256;
      stamp.compressed_size = gzipped->compressed_size;
    }
    ++index;
    snapshot.files.push_back(IndexedDbFile{manifest_path, stamp.sha256,
                                           stamp.size, stamp.compressed_size});
    snapshot.sources.push_back(path);
    snapshot.gzips.push_back(gzip);
    snapshot.stamps.emplace(manifest_path, std::move(stamp));
  }
  return snapshot;
}

// Moves into `staging` every file of `files` that `reuse_dir` (a quiesced
// snapshot of the live bucket) has with the same content: a hard-linked
// table or blob file whose stamp the cache recorded for that hash, or a
// smaller file (copied into the snapshot: CURRENT, MANIFEST, logs) that
// compresses to that very blob. Returns which files are staged.
template <typename StampT>
std::vector<bool> StageReusable(std::vector<IndexedDbFile> files,
                                std::map<std::string, StampT> cache,
                                base::FilePath reuse_dir,
                                base::FilePath staging) {
  std::vector<bool> staged(files.size(), false);
  base::CreateDirectory(staging);
  if (!reuse_dir.empty()) {
    for (size_t i = 0; i < files.size(); ++i) {
      const IndexedDbFile& file = files[i];
      const base::FilePath from = AppendManifestPath(reuse_dir, file.path);
      const std::optional<Stat> stat = StatFile(from);
      if (!stat || stat->size != file.raw_size) {
        continue;
      }
      const auto cached = cache.find(file.path);
      const bool same_stamp =
          cached != cache.end() && cached->second.sha256 == file.sha256 &&
          stat->inode == cached->second.inode &&
          stat->size == cached->second.size &&
          stat->mtime_ns == cached->second.mtime_ns;
      if (!same_stamp) {
        if (file.raw_size > kMaxVerifiedReuseBytes) {
          continue;
        }
        const base::FilePath check = staging.AddExtensionASCII("check.gz");
        const std::optional<Gzipped> gzipped = GzipFile(from, check);
        base::DeleteFile(check);
        if (!gzipped || gzipped->sha256 != file.sha256) {
          continue;
        }
      }
      const base::FilePath to = AppendManifestPath(staging, file.path);
      staged[i] = base::CreateDirectory(to.DirName()) && base::Move(from, to);
    }
    base::DeletePathRecursively(reuse_dir);
  }
  return staged;
}

// The stamps of every staged file, for the cache once they are the bucket's
// (a rename keeps them).
template <typename StampT>
std::optional<std::map<std::string, StampT>> StampStaged(
    std::vector<IndexedDbFile> files,
    base::FilePath staging) {
  std::map<std::string, StampT> stamps;
  for (const IndexedDbFile& file : files) {
    const std::optional<Stat> stat =
        StatFile(AppendManifestPath(staging, file.path));
    if (!stat || stat->size != file.raw_size) {
      return std::nullopt;
    }
    stamps.emplace(file.path,
                   StampT{stat->inode, stat->size, stat->mtime_ns, file.sha256,
                          file.compressed_size});
  }
  return stamps;
}

GURL BlobBase(const GURL& sync_url) {
  GURL::Replacements replacements;
  replacements.SetSchemeStr(sync_url.SchemeIs(url::kWssScheme)
                                ? url::kHttpsScheme
                                : url::kHttpScheme);
  replacements.ClearPath();
  replacements.ClearQuery();
  replacements.ClearRef();
  return sync_url.ReplaceComponents(replacements);
}

int ResponseCode(const network::SimpleURLLoader& loader) {
  const network::mojom::URLResponseHead* head = loader.ResponseInfo();
  return head && head->headers ? head->headers->response_code() : 0;
}

}  // namespace

IndexedDbSync::IndexedDbSync(Profile* profile,
                             Delegate* delegate,
                             const GURL& sync_url,
                             std::string token,
                             base::FilePath work_dir)
    : profile_(profile),
      delegate_(delegate),
      blob_base_(BlobBase(sync_url)),
      token_(std::move(token)),
      work_dir_(std::move(work_dir)),
      file_task_runner_(base::ThreadPool::CreateSequencedTaskRunner(
          {base::MayBlock(), base::TaskPriority::USER_VISIBLE,
           base::TaskShutdownBehavior::SKIP_ON_SHUTDOWN})) {
  // Snapshots and downloads of a previous run are never resumed.
  file_task_runner_->PostTask(FROM_HERE,
                              base::BindOnce(
                                  [](base::FilePath dir) {
                                    base::DeletePathRecursively(dir);
                                    base::CreateDirectory(dir);
                                  },
                                  work_dir_));
}

IndexedDbSync::~IndexedDbSync() = default;

// State ----------------------------------------------------------------------

void IndexedDbSync::LoadState(const base::DictValue* state) {
  if (!state) {
    return;
  }
  applied_through_ =
      static_cast<int64_t>(state->FindDouble("rev").value_or(0));
  hub_revision_ = applied_through_;
  // A changed bucket can have no revision yet. Its data already lives in
  // IndexedDB. The digest identifies a possible commit on the previous socket.
  const auto* sent = state->FindDict("sent");
  if (const auto* pending = state->FindDict("pending")) {
    for (const auto [context_id, origins] : *pending) {
      if (!origins.is_list() || !IsSyncContextId(context_id)) {
        continue;
      }
      const auto* digests = sent ? sent->FindDict(context_id) : nullptr;
      for (const auto& origin : origins.GetList()) {
        if (origin.is_string() &&
            ParseStorageOrigin(origin.GetString()).has_value()) {
          auto& entry = OriginFor({context_id, origin.GetString()});
          entry.dirty = true;
          const auto* digest =
              digests ? digests->FindString(origin.GetString()) : nullptr;
          if (digest && digest->size() == 64 && IsLowerHex(*digest)) {
            entry.sent_digest = *digest;
          }
        }
      }
    }
  }
  const base::DictValue* contexts = state->FindDict("origins");
  if (!contexts) {
    return;
  }
  for (const auto [context_id, origins] : *contexts) {
    const base::DictValue* by_origin = origins.GetIfDict();
    if (!by_origin || !IsSyncContextId(context_id)) {
      continue;
    }
    for (const auto [origin, revision] : *by_origin) {
      if (ParseStorageOrigin(origin).has_value() &&
          (revision.is_double() || revision.is_int())) {
        OriginFor({context_id, origin}).revision =
            static_cast<int64_t>(revision.GetDouble());
      }
    }
  }
}

base::DictValue IndexedDbSync::SaveState() const {
  base::DictValue origins;
  base::DictValue pending;
  base::DictValue sent;
  for (const auto& [key, origin] : origins_) {
    if (origin->dirty) {
      pending.EnsureList(key.first)->Append(key.second);
      if (!origin->sent_digest.empty()) {
        sent.EnsureDict(key.first)->Set(key.second, origin->sent_digest);
      }
    }
    if (origin->revision > 0) {
      origins.EnsureDict(key.first)->Set(
          key.second, static_cast<double>(origin->revision));
    }
  }
  base::DictValue state;
  state.Set("rev", static_cast<double>(applied_through_));
  state.Set("origins", std::move(origins));
  if (!pending.empty()) {
    state.Set("pending", std::move(pending));
  }
  if (!sent.empty()) {
    state.Set("sent", std::move(sent));
  }
  return state;
}

IndexedDbSync::Origin& IndexedDbSync::OriginFor(const OriginKey& key) {
  std::unique_ptr<Origin>& origin = origins_[key];
  if (!origin) {
    origin = std::make_unique<Origin>(this);
  }
  return *origin;
}

void IndexedDbSync::UpdateAppliedThrough() {
  // A later broadcast for another origin can arrive before the answer to our
  // put. Advancing past that unconfirmed commit would omit it from replay.
  for (const auto& [key, origin] : origins_) {
    if (origin->pending_remote || origin->pending_apply ||
        !origin->sent_digest.empty()) {
      return;
    }
  }
  if (applied_through_ != hub_revision_) {
    applied_through_ = hub_revision_;
    delegate_->OnIndexedDbStateChanged();
  }
}

// Observing ------------------------------------------------------------------

void IndexedDbSync::Watch(const std::string& context_id) {
  if (watched_contexts_.contains(context_id)) {
    return;
  }
  content::StoragePartition* partition =
      GetSyncContextPartition(profile_, context_id);
  if (!partition) {
    return;
  }
  watched_contexts_.insert(context_id);
  mojo::PendingRemote<storage::mojom::IndexedDBObserver> remote;
  observer_receivers_.Add(this, remote.InitWithNewPipeAndPassReceiver(),
                          context_id);
  partition->GetIndexedDBControl().AddObserver(std::move(remote));
}

void IndexedDbSync::OnIndexedDBListChanged(
    const storage::BucketLocator& bucket_locator) {
  // Also sent when a page only reads: opening the backing store, and the
  // blob journal a read of a stored Blob writes. Content changes (writes,
  // upgrades, deletions) come as OnIndexedDBContentChanged().
}

void IndexedDbSync::OnIndexedDBContentChanged(
    const storage::BucketLocator& bucket_locator,
    const std::u16string& database_name,
    const std::u16string& object_store_name) {
  MarkDirty(observer_receivers_.current_context(), bucket_locator);
}

void IndexedDbSync::MarkDirty(const std::string& context_id,
                              const storage::BucketLocator& bucket_locator) {
  // Only first-party default buckets of web origins: what a tab of the
  // origin uses, and what the hub keys by (contextId, origin).
  const url::Origin& origin = bucket_locator.storage_key.origin();
  if (!bucket_locator.is_default ||
      !bucket_locator.storage_key.IsFirstPartyContext() ||
      (origin.scheme() != url::kHttpsScheme &&
       origin.scheme() != url::kHttpScheme)) {
    return;
  }
  const OriginKey key{context_id, origin.Serialize()};
  Origin& state = OriginFor(key);
  if (!state.dirty) {
    state.dirty = true;
    delegate_->OnIndexedDbStateChanged();
  }
  ++state.generation;
  if (!state.running) {
    // Restarted by every change: a snapshot waits for a quiet moment.
    ScheduleUpload(key, kQuietPeriod);
  }
}

void IndexedDbSync::ScheduleUpload(const OriginKey& key,
                                   base::TimeDelta delay) {
  Origin& origin = OriginFor(key);
  origin.timer.Start(FROM_HERE, delay,
                     base::BindOnce(
                         [](base::WeakPtr<IndexedDbSync> self, OriginKey key) {
                           if (!self) {
                             return;
                           }
                           Origin& origin = self->OriginFor(key);
                           self->Pump(key);
                           if (!origin.running && origin.dirty &&
                               self->delegate_->PrepareIndexedDbUpload(key)) {
                             self->StartUpload(key, /*force=*/false);
                           }
                         },
                         weak_factory_.GetWeakPtr(), key));
}

void IndexedDbSync::Pump(const OriginKey& key) {
  Origin& origin = OriginFor(key);
  if (origin.running) {
    return;
  }
  // An acknowledgement can overtake a manifest waiting behind the put.
  if (origin.pending_remote &&
      origin.pending_remote->revision < origin.revision) {
    auto stale = std::move(origin.pending_remote);
    std::move(stale->done).Run(false);
    UpdateAppliedThrough();
  }
  if (origin.pending_remote) {
    const std::string sent = std::exchange(origin.sent_digest, {});
    const bool already_applied =
        origin.pending_remote->revision == origin.revision &&
        origin.files == origin.pending_remote->files && !origin.dirty;
    if (!already_applied &&
        (sent.empty() ||
         sent != ManifestDigest(origin.pending_remote->files))) {
      StartApply(key);
      return;
    }
    // Catch-up identified our own committed put. Advance the base, but keep
    // the live bucket dirty until its next snapshot proves it is unchanged.
    origin.revision = origin.pending_remote->revision;
    hub_revision_ = std::max(hub_revision_, origin.revision);
    origin.files = std::move(origin.pending_remote->files);
    auto applied = std::move(origin.pending_remote);
    origin.retry = kFirstRetry;
    delegate_->OnIndexedDbStateChanged();
    UpdateAppliedThrough();
    std::move(applied->done).Run(true);
  }
  if (!origin.flush_waiters.empty()) {
    if (origin.dirty && delegate_->PrepareIndexedDbUpload(key)) {
      StartUpload(key, /*force=*/true);
    } else {
      RunFlushWaiters(origin);
    }
  }
}

void IndexedDbSync::FinishOperation(const OriginKey& key) {
  Origin& origin = OriginFor(key);
  origin.running = false;
  origin.pending_apply.reset();
  if (std::exchange(origin.offer_again, false)) {
    OfferAgain(key);
  }
  Pump(key);
  if (!origin.running && origin.dirty && !origin.timer.IsRunning()) {
    ScheduleUpload(key, origin.retry);
  }
}

void IndexedDbSync::RunFlushWaiters(Origin& origin) {
  std::vector<base::OnceClosure> waiters = std::move(origin.flush_waiters);
  origin.flush_waiters.clear();
  for (base::OnceClosure& waiter : waiters) {
    std::move(waiter).Run();
  }
}

// Hub messages ---------------------------------------------------------------

void IndexedDbSync::ResetForNewHub(bool stop_watching) {
  weak_factory_.InvalidateWeakPtrs();
  upload_callbacks_.InvalidateWeakPtrs();
  if (stop_watching) {
    observer_receivers_.Clear();
    watched_contexts_.clear();
  }
  uploads_.clear();
  downloads_.clear();
  origins_.clear();
  applied_through_ = 0;
  hub_revision_ = 0;
}

void IndexedDbSync::ResetContext(const std::string& context_id) {
  for (auto& [key, origin] : origins_) {
    if (key.first == context_id) {
      origin = std::make_unique<Origin>(this);
      origin->dirty = true;
    }
  }
}

void IndexedDbSync::OnCaughtUp(int64_t hub_revision) {
  if (hub_revision < applied_through_) {
    // A new hub: nothing it has is what this device has applied.
    LOG(WARNING) << "Executor Browse sync: the hub's IndexedDB revision went back "
                 << "to " << hub_revision << "; uploading again";
    applied_through_ = 0;
    hub_revision_ = 0;
    for (auto& [key, origin] : origins_) {
      origin->revision = 0;
      origin->files.reset();
    }
  }
  hub_revision_ = std::max(hub_revision_, hub_revision);
  for (auto& [key, origin] : origins_) {
    // A complete replay with no matching manifest resolves an uncommitted
    // put. Never mistake an unrelated later broadcast for its acknowledgement.
    if (!origin->in_flight && !origin->pending_remote) {
      origin->sent_digest.clear();
    }
    Pump(key);
    if (!origin->running && origin->dirty &&
        delegate_->PrepareIndexedDbUpload(key)) {
      ScheduleUpload(key, kQuietPeriod);
    }
  }
  UpdateAppliedThrough();
  delegate_->OnIndexedDbStateChanged();
}

void IndexedDbSync::OnSocketClosed() {
  // Every stage of an upload belongs to the old connection's lease. Invalidate
  // callbacks before dropping loaders, even if the next socket is ready by
  // the time an outstanding snapshot or compression finishes.
  upload_callbacks_.InvalidateWeakPtrs();
  uploads_.clear();
  for (auto& [key, origin] : origins_) {
    if (origin->running && !origin->pending_apply) {
      AbandonUpload(key, "the sync socket closed");
    }
  }
}

void IndexedDbSync::OnIndexedDbSync(const base::DictValue& message,
                                    base::OnceCallback<void(bool)> done) {
  const std::string* context_id = message.FindString("contextId");
  const std::string* origin = message.FindString("origin");
  const base::ListValue* files = message.FindList("files");
  const int64_t revision =
      static_cast<int64_t>(message.FindDouble("revision").value_or(0));
  if (!context_id || !origin || !files || !IsSyncContextId(*context_id) ||
      !ParseStorageOrigin(*origin).has_value() || revision <= 0) {
    std::move(done).Run(false);
    return;
  }
  auto manifest = std::make_shared<Manifest>();
  manifest->revision = revision;
  std::set<std::string> paths;
  for (const base::Value& entry : *files) {
    std::optional<IndexedDbFile> file = FileFromJson(entry);
    if (!file || !paths.insert(file->path).second) {
      LOG(WARNING) << "Executor Browse sync: ignoring an invalid IndexedDB manifest "
                   << "of " << *origin;
      std::move(done).Run(false);
      return;
    }
    manifest->files.push_back(std::move(*file));
  }
  std::ranges::sort(manifest->files, {}, &IndexedDbFile::path);
  const OriginKey key{*context_id, *origin};
  Watch(*context_id);
  Origin& state = OriginFor(key);
  // A site serializes its bundles. Never displace an outstanding callback.
  if (state.pending_apply || state.pending_remote ||
      revision < state.revision) {
    std::move(done).Run(false);
    return;
  }
  manifest->done = std::move(done);
  state.pending_remote = std::move(manifest);
  Pump(key);
}

void IndexedDbSync::OnIndexedDbApplied(const base::DictValue& message) {
  const std::string* context_id = message.FindString("contextId");
  const std::string* origin_name = message.FindString("origin");
  if (!context_id || !origin_name) {
    return;
  }
  const OriginKey key{*context_id, *origin_name};
  Origin& origin = OriginFor(key);
  if (!origin.in_flight) {
    return;
  }
  origin.revision = std::max(
      origin.revision,
      static_cast<int64_t>(message.FindDouble("revision").value_or(0)));
  // The writer receives an acknowledgement instead of its own manifest.
  hub_revision_ = std::max(hub_revision_, origin.revision);
  origin.files = std::move(origin.in_flight->files);
  origin.sent_digest.clear();
  if (origin.in_flight_generation == origin.generation) {
    origin.dirty = false;
  }
  origin.retry = kFirstRetry;
  origin.in_flight.reset();
  delegate_->OnIndexedDbStateChanged();
  FinishOperation(key);
  UpdateAppliedThrough();
}

void IndexedDbSync::OnIndexedDbRejected(const base::DictValue& message) {
  const std::string* context_id = message.FindString("contextId");
  const std::string* origin_name = message.FindString("origin");
  const std::string* text = message.FindString("message");
  const int status = static_cast<int>(message.FindDouble("status").value_or(0));
  if (!context_id || !origin_name) {
    return;
  }
  const OriginKey key{*context_id, *origin_name};
  Origin& origin = OriginFor(key);
  if (!origin.in_flight) {
    return;
  }
  origin.sent_digest.clear();
  UpdateAppliedThrough();
  delegate_->OnIndexedDbStateChanged();
  const base::ListValue* missing = message.FindList("missing");
  if (status == 412 && missing && !origin.retried_missing) {
    // A sweep removed a blob between the check and the put: upload it again.
    origin.retried_missing = true;
    std::set<std::string> hashes;
    for (const base::Value& hash : *missing) {
      if (hash.is_string()) {
        hashes.insert(hash.GetString());
      }
    }
    std::shared_ptr<Snapshot> snapshot = std::move(origin.in_flight);
    OnMissingBlobs(key, origin.in_flight_generation, std::move(snapshot),
                   std::move(hashes));
    return;
  }
  LOG(WARNING) << "Executor Browse sync: the hub refused the IndexedDB of "
               << *origin_name << ": " << (text ? *text : std::string());
  if (status == 409 && message.contains("revision") &&
      origin.in_flight_generation == origin.generation) {
    // The hub has a newer manifest than this change was based on (it is on
    // its way here): the change yields to it. Refused only because another
    // device holds the lease (a handoff that outlasted the hub's flush
    // wait), it stays dirty and is offered again once the lease is free.
    origin.dirty = false;
    delegate_->OnIndexedDbStateChanged();
  }
  AbandonUpload(key, "refused");
}

void IndexedDbSync::OnLeaseGranted(const OriginKey& key) {
  Origin& origin = OriginFor(key);
  Watch(key.first);
  if (origin.revision == 0 && !origin.pending_remote && !origin.pending_apply &&
      !origin.dirty) {
    // The hub has none of this origin's IndexedDB: what this device has from
    // before sync is the first manifest.
    origin.dirty = true;
    ++origin.generation;
  }
  // An upload can lose its lease with the tab still open. Resume normally
  // after the grant so a page using the database keeps its connections.
  if (origin.dirty && !origin.running) {
    ScheduleUpload(key, kQuietPeriod);
  }
}

void IndexedDbSync::OfferAgain(const OriginKey& key) {
  Origin& origin = OriginFor(key);
  Watch(key.first);
  origin.dirty = true;
  ++origin.generation;
  if (origin.running) {
    origin.offer_again = true;
    return;
  }
  origin.revision = 0;
  origin.files.reset();
  ScheduleUpload(key, kQuietPeriod);
}

void IndexedDbSync::Flush(const OriginKey& key, base::OnceClosure done) {
  Origin& origin = OriginFor(key);
  origin.flush_waiters.push_back(std::move(done));
  origin.timer.Stop();
  Pump(key);
}

bool IndexedDbSync::HasUnsentChange(const OriginKey& key) const {
  const auto it = origins_.find(key);
  return it != origins_.end() && it->second->dirty && !it->second->in_flight;
}

// Upload ---------------------------------------------------------------------

void IndexedDbSync::StartUpload(const OriginKey& key, bool force) {
  Origin& origin = OriginFor(key);
  origin.timer.Stop();
  origin.running = true;
  origin.retried_missing = false;
  content::StoragePartition* partition =
      GetSyncContextPartition(profile_, key.first);
  const base::expected<url::Origin, std::string> parsed =
      ParseStorageOrigin(key.second);
  if (!partition || !parsed.has_value()) {
    origin.dirty = false;
    delegate_->OnIndexedDbStateChanged();
    AbandonUpload(key, "unknown context or origin");
    return;
  }
  const base::FilePath dir = NewWorkPath("snapshot");
  base::ScopedClosureRunner cleanup(base::BindPostTask(
      file_task_runner_, base::BindOnce(&DeleteSnapshot, dir)));
  partition->GetIndexedDBControl().SnapshotBucketFiles(
      blink::StorageKey::CreateFirstParty(*parsed), dir, force,
      base::BindOnce(&IndexedDbSync::OnSnapshotTaken,
                     upload_callbacks_.GetWeakPtr(), key, origin.generation,
                     dir, std::move(cleanup)));
}

void IndexedDbSync::OnSnapshotTaken(
    const OriginKey& key,
    uint64_t generation,
    base::FilePath snapshot_dir,
    base::ScopedClosureRunner cleanup,
    storage::mojom::IndexedDBSnapshotStatus status) {
  using Status = storage::mojom::IndexedDBSnapshotStatus;
  Origin& origin = OriginFor(key);
  switch (status) {
    case Status::kBusy:
      // A page has it open: tried again later, or flushed when the lease
      // leaves.
      origin.retry = std::min(origin.retry * 2, kMaxRetry);
      FinishOperation(key);
      return;
    case Status::kFailed:
      AbandonUpload(key, "the snapshot failed");
      return;
    case Status::kNoData:
      OnManifestBuilt(key, generation, std::move(cleanup),
                      Snapshot{snapshot_dir});
      return;
    case Status::kOk:
      break;
  }
  std::map<std::string, FileStamp> cache;
  const std::string prefix = CacheKey(key);
  for (auto it = hash_cache_.lower_bound(prefix);
       it != hash_cache_.end() && it->first.starts_with(prefix); ++it) {
    cache.emplace(it->first.substr(prefix.size()), it->second);
  }
  file_task_runner_->PostTaskAndReplyWithResult(
      FROM_HERE,
      base::BindOnce(&BuildSnapshot<Snapshot, FileStamp>, snapshot_dir,
                     std::move(cache), snapshot_dir.AddExtensionASCII("gz")),
      base::BindOnce(&IndexedDbSync::OnManifestBuilt,
                     upload_callbacks_.GetWeakPtr(), key, generation,
                     std::move(cleanup)));
}

void IndexedDbSync::OnManifestBuilt(const OriginKey& key,
                                    uint64_t generation,
                                    base::ScopedClosureRunner cleanup,
                                    std::optional<Snapshot> snapshot) {
  Origin& origin = OriginFor(key);
  if (!snapshot) {
    AbandonUpload(key, "its files could not be read");
    return;
  }
  snapshot->cleanup = std::move(cleanup);
  const std::string prefix = CacheKey(key);
  std::erase_if(hash_cache_, [&prefix](const auto& entry) {
    return entry.first.starts_with(prefix);
  });
  for (const auto& [path, stamp] : snapshot->stamps) {
    hash_cache_.emplace(prefix + path, stamp);
  }
  const bool unchanged =
      (origin.files && *origin.files == snapshot->files) ||
      (snapshot->files.empty() && origin.revision == 0 && !origin.files);
  if (unchanged) {
    // Pages only read (an open rewrites nothing), or they changed it back.
    if (generation == origin.generation) {
      origin.dirty = false;
      delegate_->OnIndexedDbStateChanged();
    }
    origin.retry = kFirstRetry;
    RunFlushWaiters(origin);
    FinishOperation(key);
    return;
  }
  auto shared = std::make_shared<Snapshot>(std::move(*snapshot));
  if (shared->files.empty()) {
    SendPut(key, generation, std::move(shared));
    return;
  }
  std::vector<std::string> hashes;
  for (const IndexedDbFile& file : shared->files) {
    hashes.push_back(file.sha256);
  }
  FindMissingBlobs(
      std::move(hashes),
      base::BindOnce(&IndexedDbSync::OnMissingBlobs,
                     upload_callbacks_.GetWeakPtr(), key, generation, shared));
}

void IndexedDbSync::OnMissingBlobs(
    const OriginKey& key,
    uint64_t generation,
    std::shared_ptr<Snapshot> snapshot,
    std::optional<std::set<std::string>> missing) {
  if (!missing) {
    AbandonUpload(key, "the hub's blob store did not answer");
    return;
  }
  // One upload per missing hash, even when several files share it.
  std::vector<size_t> pending;
  for (size_t i = 0; i < snapshot->files.size(); ++i) {
    if (missing->erase(snapshot->files[i].sha256) > 0) {
      pending.push_back(i);
    }
  }
  LOG(WARNING) << "Executor Browse sync: IndexedDB of " << key.second << " ("
               << key.first << "): " << snapshot->files.size() << " files, "
               << pending.size() << " new blobs to upload";
  std::ranges::reverse(pending);
  UploadNext(key, generation, std::move(snapshot), std::move(pending),
             /*ok=*/true);
}

void IndexedDbSync::UploadNext(const OriginKey& key,
                               uint64_t generation,
                               std::shared_ptr<Snapshot> snapshot,
                               std::vector<size_t> pending,
                               bool ok) {
  if (!ok) {
    AbandonUpload(key, "a blob upload failed");
    return;
  }
  if (pending.empty()) {
    SendPut(key, generation, std::move(snapshot));
    return;
  }
  const size_t index = pending.back();
  pending.pop_back();
  auto upload = base::BindOnce(
      [](base::WeakPtr<IndexedDbSync> self, OriginKey key, uint64_t generation,
         std::shared_ptr<Snapshot> snapshot, std::vector<size_t> pending,
         size_t index, bool compressed) {
        if (!self) {
          return;
        }
        if (!compressed) {
          self->UploadNext(key, generation, std::move(snapshot),
                           std::move(pending), /*ok=*/false);
          return;
        }
        if (!self->EnsureUploadLease(key)) {
          return;
        }
        const IndexedDbFile file = snapshot->files[index];
        const base::FilePath gzip = snapshot->gzips[index];
        self->UploadBlob(
            file, gzip,
            base::BindOnce(&IndexedDbSync::UploadNext, self, key, generation,
                           std::move(snapshot), std::move(pending)));
      },
      upload_callbacks_.GetWeakPtr(), key, generation, snapshot,
      std::move(pending), index);
  if (!snapshot->gzips[index].empty()) {
    std::move(upload).Run(/*compressed=*/true);
    return;
  }
  // Its hash came from the cache: compress it now, and check it is still
  // that blob.
  const base::FilePath gzip =
      snapshot->dir.AddExtensionASCII("gz").AppendASCII(
          base::NumberToString(index) + ".gz");
  snapshot->gzips[index] = gzip;
  file_task_runner_->PostTaskAndReplyWithResult(
      FROM_HERE,
      base::BindOnce(
          [](base::FilePath from, base::FilePath to, std::string sha256) {
            base::CreateDirectory(to.DirName());
            const std::optional<Gzipped> gzipped = GzipFile(from, to);
            return gzipped && gzipped->sha256 == sha256;
          },
          snapshot->sources[index], gzip, snapshot->files[index].sha256),
      std::move(upload));
}

bool IndexedDbSync::EnsureUploadLease(const OriginKey& key) {
  // Asking for a new lease writes to the socket. A synchronous disconnect
  // has already abandoned this upload and may have started the next one.
  auto connection = upload_callbacks_.GetWeakPtr();
  const bool ready =
      delegate_->IsSyncReady() && delegate_->PrepareIndexedDbUpload(key);
  if (!connection) {
    return false;
  }
  if (!ready) {
    AbandonUpload(key, "the connection or origin lease changed");
  }
  return ready;
}

void IndexedDbSync::SendPut(const OriginKey& key,
                            uint64_t generation,
                            std::shared_ptr<Snapshot> snapshot) {
  if (!EnsureUploadLease(key)) {
    return;
  }
  Origin& origin = OriginFor(key);
  base::ListValue files;
  for (const IndexedDbFile& file : snapshot->files) {
    files.Append(FileToJson(file));
  }
  const url::Origin parsed = *ParseStorageOrigin(key.second);
  base::DictValue put;
  put.Set("contextId", key.first);
  put.Set("origin", key.second);
  put.Set("storageKey", blink::StorageKey::CreateFirstParty(parsed).Serialize());
  put.Set("files", std::move(files));
  put.Set("expectedRevision", static_cast<double>(origin.revision));
  origin.in_flight = std::move(snapshot);
  origin.in_flight_generation = generation;
  origin.sent_digest = ManifestDigest(origin.in_flight->files);
  // A failed write can synchronously disconnect, abandon this upload and
  // release its waiters. Only its original connection may finish it here.
  auto connection = upload_callbacks_.GetWeakPtr();
  const bool sent =
      delegate_->SendIndexedDbMessage("IndexedDbPut", std::move(put));
  if (!connection) {
    return;
  }
  if (!sent) {
    AbandonUpload(key, "the sync socket is closed");
    return;
  }
  delegate_->OnIndexedDbStateChanged();
  // The hub handles this put before anything the waiters send next.
  RunFlushWaiters(origin);
}

void IndexedDbSync::AbandonUpload(const OriginKey& key,
                                  const std::string& why) {
  Origin& origin = OriginFor(key);
  if (origin.dirty) {
    LOG(WARNING) << "Executor Browse sync: IndexedDB of " << key.second
                 << " not uploaded yet: " << why;
  }
  origin.in_flight.reset();
  origin.retry = std::min(origin.retry * 2, kMaxRetry);
  // A lease leaving does not wait for an upload that can't finish.
  RunFlushWaiters(origin);
  FinishOperation(key);
}

// Apply ----------------------------------------------------------------------

void IndexedDbSync::StartApply(const OriginKey& key) {
  Origin& origin = OriginFor(key);
  origin.pending_apply = std::move(origin.pending_remote);
  const auto& manifest = origin.pending_apply;
  origin.running = true;
  origin.timer.Stop();
  content::StoragePartition* partition =
      GetSyncContextPartition(profile_, key.first);
  const base::expected<url::Origin, std::string> parsed =
      ParseStorageOrigin(key.second);
  if (!partition || !parsed.has_value()) {
    FailApply(key, {}, "unknown context or origin");
    return;
  }
  const base::FilePath staging = NewWorkPath("apply");
  std::map<std::string, FileStamp> cache;
  const std::string prefix = CacheKey(key);
  for (auto it = hash_cache_.lower_bound(prefix);
       it != hash_cache_.end() && it->first.starts_with(prefix); ++it) {
    cache.emplace(it->first.substr(prefix.size()), it->second);
  }
  auto stage = base::BindOnce(
      [](base::WeakPtr<IndexedDbSync> self, OriginKey key,
         std::shared_ptr<Manifest> manifest, base::FilePath staging,
         std::map<std::string, FileStamp> cache, base::FilePath reuse_dir) {
        if (!self) {
          return;
        }
        self->file_task_runner_->PostTaskAndReplyWithResult(
            FROM_HERE,
            base::BindOnce(&StageReusable<FileStamp>, manifest->files,
                           std::move(cache), reuse_dir, staging),
            base::BindOnce(
                [](base::WeakPtr<IndexedDbSync> self, OriginKey key,
                   std::shared_ptr<Manifest> manifest, base::FilePath staging,
                   std::vector<bool> staged) {
                  if (!self) {
                    return;
                  }
                  size_t reused = 0;
                  for (bool done : staged) {
                    reused += done ? 1 : 0;
                  }
                  LOG(WARNING) << "Executor Browse sync: applying IndexedDB of "
                               << key.second << " (" << key.first
                               << ") revision " << manifest->revision << ": "
                               << manifest->files.size() << " files, "
                               << reused << " reused, "
                               << manifest->files.size() - reused
                               << " to download";
                  // Downloads skip what is staged already; the full
                  // manifest is what gets applied.
                  auto remaining = std::make_shared<Manifest>();
                  remaining->revision = manifest->revision;
                  for (size_t i = 0; i < staged.size(); ++i) {
                    if (!staged[i]) {
                      remaining->files.push_back(manifest->files[i]);
                    }
                  }
                  self->DownloadNext(key, std::move(remaining), staging, 0,
                                     /*ok=*/true);
                },
                self, key, manifest, staging));
      },
      origin.apply_callbacks.GetWeakPtr(), key, manifest, staging,
      std::move(cache));
  if (!origin.files || origin.files->empty() || manifest->files.empty()) {
    std::move(stage).Run(base::FilePath());
    return;
  }
  // A quiesced copy of the live bucket (only when no page has it open), to
  // take unchanged tables and blob files from instead of downloading them.
  const base::FilePath reuse_dir = NewWorkPath("reuse");
  auto reuse =
      base::BindOnce(
          [](base::OnceCallback<void(base::FilePath)> stage,
             scoped_refptr<base::SequencedTaskRunner> files,
             base::FilePath reuse_dir,
             storage::mojom::IndexedDBSnapshotStatus status) {
            if (status == storage::mojom::IndexedDBSnapshotStatus::kOk) {
              std::move(stage).Run(reuse_dir);
              return;
            }
            files->PostTask(FROM_HERE,
                            base::GetDeletePathRecursivelyCallback(reuse_dir));
            std::move(stage).Run(base::FilePath());
          },
          std::move(stage), file_task_runner_, reuse_dir);
  partition->GetIndexedDBControl().SnapshotBucketFiles(
      blink::StorageKey::CreateFirstParty(*parsed), reuse_dir,
      /*force_close=*/false,
      mojo::WrapCallbackWithDefaultInvokeIfNotRun(
          std::move(reuse), storage::mojom::IndexedDBSnapshotStatus::kFailed));
}

void IndexedDbSync::DownloadNext(const OriginKey& key,
                                 std::shared_ptr<Manifest> manifest,
                                 base::FilePath staging,
                                 size_t index,
                                 bool ok) {
  if (!ok) {
    FailApply(key, staging, "a blob download failed");
    return;
  }
  if (index == manifest->files.size()) {
    OnStaged(key, staging, /*ok=*/true);
    return;
  }
  const IndexedDbFile file = manifest->files[index];
  const base::FilePath download = NewWorkPath("download");
  DownloadBlob(
      file, download,
      base::BindOnce(
          [](base::WeakPtr<IndexedDbSync> self, OriginKey key,
             std::shared_ptr<Manifest> manifest, base::FilePath staging,
             size_t index, IndexedDbFile file, base::FilePath download,
             bool downloaded) {
            if (!self) {
              return;
            }
            if (!downloaded) {
              self->file_task_runner_->PostTask(
                  FROM_HERE, base::GetDeleteFileCallback(download));
              self->DownloadNext(key, std::move(manifest), staging, index,
                                 /*ok=*/false);
              return;
            }
            self->file_task_runner_->PostTaskAndReplyWithResult(
                FROM_HERE,
                base::BindOnce(&InflateBlob, download, file,
                               AppendManifestPath(staging, file.path)),
                base::BindOnce(&IndexedDbSync::DownloadNext, self, key,
                               std::move(manifest), staging, index + 1));
          },
          OriginFor(key).apply_callbacks.GetWeakPtr(), key, manifest, staging, index, file,
          download));
}

void IndexedDbSync::OnStaged(const OriginKey& key,
                             base::FilePath staging,
                             bool ok) {
  Origin& origin = OriginFor(key);
  std::shared_ptr<Manifest> manifest = origin.pending_apply;
  if (!ok || !manifest) {
    FailApply(key, staging, "staging failed");
    return;
  }
  file_task_runner_->PostTaskAndReplyWithResult(
      FROM_HERE,
      base::BindOnce(&StampStaged<FileStamp>, manifest->files, staging),
      base::BindOnce(
          [](base::WeakPtr<IndexedDbSync> self, OriginKey key,
             std::shared_ptr<Manifest> manifest, base::FilePath staging,
             std::optional<std::map<std::string, FileStamp>> stamps) {
            if (!self) {
              return;
            }
            content::StoragePartition* partition =
                GetSyncContextPartition(self->profile_, key.first);
            if (!stamps || !partition) {
              self->FailApply(key, staging, "a staged file is missing");
              return;
            }
            if (!self->delegate_->CanApplyIndexedDb(key)) {
              self->FailApply(key, staging, "the local session changed");
              return;
            }
            partition->GetIndexedDBControl().ReplaceBucketFiles(
                blink::StorageKey::CreateFirstParty(
                    *ParseStorageOrigin(key.second)),
                staging, /*create_bucket=*/!manifest->files.empty(),
                mojo::WrapCallbackWithDefaultInvokeIfNotRun(
                    base::BindOnce(&IndexedDbSync::OnReplaced, self, key,
                                   manifest, staging, std::move(*stamps)),
                    false));
          },
          origin.apply_callbacks.GetWeakPtr(), key, manifest, staging));
}

void IndexedDbSync::OnReplaced(const OriginKey& key,
                               std::shared_ptr<Manifest> manifest,
                               base::FilePath staging,
                               std::map<std::string, FileStamp> stamps,
                               bool ok) {
  if (!ok) {
    FailApply(key, staging, "the bucket could not be replaced");
    return;
  }
  file_task_runner_->PostTask(FROM_HERE,
                              base::GetDeletePathRecursivelyCallback(staging));
  Origin& origin = OriginFor(key);
  origin.revision = manifest->revision;
  hub_revision_ = std::max(hub_revision_, origin.revision);
  origin.files = manifest->files;
  // What pages wrote here since the last upload is replaced, not merged.
  origin.dirty = false;
  ++origin.generation;
  origin.retry = kFirstRetry;
  const std::string prefix = CacheKey(key);
  std::erase_if(hash_cache_, [&prefix](const auto& entry) {
    return entry.first.starts_with(prefix);
  });
  for (auto& [path, stamp] : stamps) {
    hash_cache_.emplace(prefix + path, std::move(stamp));
  }
  LOG(WARNING) << "Executor Browse sync: applied IndexedDB of " << key.second
               << " (" << key.first << ") revision " << manifest->revision;
  delegate_->OnIndexedDbStateChanged();
  FinishOperation(key);
  UpdateAppliedThrough();
  std::move(manifest->done).Run(true);
}

void IndexedDbSync::FailApply(const OriginKey& key,
                              base::FilePath staging,
                              const std::string& why) {
  Origin& origin = OriginFor(key);
  LOG(WARNING) << "Executor Browse sync: applying IndexedDB of " << key.second
               << " failed (" << why << ")";
  if (!staging.empty()) {
    file_task_runner_->PostTask(
        FROM_HERE, base::GetDeletePathRecursivelyCallback(staging));
  }
  base::OnceCallback<void(bool)> done;
  if (origin.pending_apply) {
    done = std::move(origin.pending_apply->done);
  }
  FinishOperation(key);
  if (done) {
    std::move(done).Run(false);
  }
}

// HTTP -----------------------------------------------------------------------

GURL IndexedDbSync::BlobUrl(const std::string& path) const {
  GURL::Replacements replacements;
  const std::string full = "/v1/blobs/" + path;
  replacements.SetPathStr(full);
  return blob_base_.ReplaceComponents(replacements);
}

std::unique_ptr<network::SimpleURLLoader> IndexedDbSync::MakeLoader(
    const std::string& method,
    const GURL& url) {
  auto request = std::make_unique<network::ResourceRequest>();
  request->method = method;
  request->url = url;
  request->credentials_mode = network::mojom::CredentialsMode::kOmit;
  // At the default priority, saving the response waits until startup is over.
  request->priority = net::LOW;
  request->headers.SetHeader(net::HttpRequestHeaders::kAuthorization,
                             base::StrCat({"Bearer ", token_}));
  std::unique_ptr<network::SimpleURLLoader> loader =
      network::SimpleURLLoader::Create(std::move(request),
                                       kBlobTrafficAnnotation);
  loader->SetTimeoutDuration(kRequestTimeout);
  loader->SetAllowHttpErrorResults(true);
  return loader;
}

void IndexedDbSync::FindMissingBlobs(
    std::vector<std::string> hashes,
    base::OnceCallback<void(std::optional<std::set<std::string>>)> done) {
  // Batches of kMissingBatch, one after the other, merged.
  struct Batches {
    std::vector<std::string> hashes;
    size_t next = 0;
    std::set<std::string> missing;
    base::OnceCallback<void(std::optional<std::set<std::string>>)> done;
  };
  auto state = std::make_shared<Batches>();
  state->hashes = std::move(hashes);
  state->done = std::move(done);
  auto step = std::make_shared<base::RepeatingCallback<void()>>();
  *step = base::BindRepeating(
      [](base::WeakPtr<IndexedDbSync> self, std::shared_ptr<Batches> state,
         std::weak_ptr<base::RepeatingCallback<void()>> weak_step) {
        if (!self) {
          return;
        }
        if (!self->delegate_->IsSyncReady()) {
          std::move(state->done).Run(std::nullopt);
          return;
        }
        if (state->next >= state->hashes.size()) {
          std::move(state->done).Run(std::move(state->missing));
          return;
        }
        const size_t end =
            std::min(state->hashes.size(), state->next + kMissingBatch);
        base::ListValue batch;
        for (size_t i = state->next; i < end; ++i) {
          batch.Append(state->hashes[i]);
        }
        state->next = end;
        std::optional<std::string> body =
            base::WriteJson(base::DictValue().Set("hashes", std::move(batch)));
        std::unique_ptr<network::SimpleURLLoader> owned =
            self->MakeLoader("POST", self->BlobUrl("missing"));
        network::SimpleURLLoader* loader = owned.get();
        loader->AttachStringForUpload(body.value_or("{}"), "application/json");
        self->uploads_.insert(std::move(owned));
        std::shared_ptr<base::RepeatingCallback<void()>> step =
            weak_step.lock();
        loader->DownloadToString(
            self->profile_->GetDefaultStoragePartition()
                ->GetURLLoaderFactoryForBrowserProcess()
                .get(),
            base::BindOnce(
                [](base::WeakPtr<IndexedDbSync> self,
                   std::shared_ptr<Batches> state,
                   std::shared_ptr<base::RepeatingCallback<void()>> step,
                   network::SimpleURLLoader* loader,
                   std::optional<std::string> body) {
                  if (!self) {
                    return;
                  }
                  const int code = ResponseCode(*loader);
                  self->uploads_.erase(self->uploads_.find(loader));
                  std::optional<base::DictValue> reply =
                      code == 200 && body ? base::JSONReader::ReadDict(
                                                *body, base::JSON_PARSE_RFC)
                                          : std::nullopt;
                  const base::ListValue* missing =
                      reply ? reply->FindList("missing") : nullptr;
                  if (!missing) {
                    std::move(state->done).Run(std::nullopt);
                    return;
                  }
                  for (const base::Value& hash : *missing) {
                    if (hash.is_string()) {
                      state->missing.insert(hash.GetString());
                    }
                  }
                  step->Run();
                },
                self, state, step, loader),
            network::SimpleURLLoader::kMaxBoundedStringDownloadSize);
      },
      upload_callbacks_.GetWeakPtr(), state,
      std::weak_ptr<base::RepeatingCallback<void()>>(step));
  step->Run();
}

void IndexedDbSync::UploadBlob(const IndexedDbFile& file,
                               const base::FilePath& gzip,
                               base::OnceCallback<void(bool)> done) {
  if (!delegate_->IsSyncReady()) {
    std::move(done).Run(false);
    return;
  }
  std::unique_ptr<network::SimpleURLLoader> owned =
      MakeLoader("PUT", BlobUrl(file.sha256));
  network::SimpleURLLoader* loader = owned.get();
  loader->AttachFileForUpload(gzip, "application/octet-stream");
  uploads_.insert(std::move(owned));
  loader->DownloadToString(
      profile_->GetDefaultStoragePartition()
          ->GetURLLoaderFactoryForBrowserProcess()
          .get(),
      base::BindOnce(
          [](base::WeakPtr<IndexedDbSync> self,
             base::OnceCallback<void(bool)> done, std::string sha256,
             network::SimpleURLLoader* loader,
             std::optional<std::string> body) {
            if (!self) {
              return;
            }
            const int code = ResponseCode(*loader);
            self->uploads_.erase(self->uploads_.find(loader));
            if (code != 200 && code != 201) {
              LOG(WARNING) << "Executor Browse sync: uploading blob " << sha256
                           << " failed (HTTP " << code << ")";
            }
            std::move(done).Run(code == 200 || code == 201);
          },
          upload_callbacks_.GetWeakPtr(), std::move(done), file.sha256, loader),
      network::SimpleURLLoader::kMaxBoundedStringDownloadSize);
}

void IndexedDbSync::DownloadBlob(const IndexedDbFile& file,
                                 const base::FilePath& destination,
                                 base::OnceCallback<void(bool)> done) {
  std::unique_ptr<network::SimpleURLLoader> owned =
      MakeLoader("GET", BlobUrl(file.sha256));
  network::SimpleURLLoader* loader = owned.get();
  downloads_.insert(std::move(owned));
  loader->DownloadToFile(
      profile_->GetDefaultStoragePartition()
          ->GetURLLoaderFactoryForBrowserProcess()
          .get(),
      base::BindOnce(
          [](base::WeakPtr<IndexedDbSync> self,
             base::OnceCallback<void(bool)> done, std::string sha256,
             network::SimpleURLLoader* loader, base::FilePath path) {
            if (!self) {
              return;
            }
            const int code = ResponseCode(*loader);
            self->downloads_.erase(self->downloads_.find(loader));
            if (code != 200 || path.empty()) {
              LOG(WARNING) << "Executor Browse sync: downloading blob " << sha256
                           << " failed (HTTP " << code << ")";
            }
            std::move(done).Run(code == 200 && !path.empty());
          },
          weak_factory_.GetWeakPtr(), std::move(done), file.sha256, loader),
      destination, file.compressed_size + 1);
}

base::FilePath IndexedDbSync::NewWorkPath(const std::string& kind) {
  return work_dir_.AppendASCII(
      base::StrCat({kind, "-", base::NumberToString(++next_work_id_)}));
}

}  // namespace squishy_sync
