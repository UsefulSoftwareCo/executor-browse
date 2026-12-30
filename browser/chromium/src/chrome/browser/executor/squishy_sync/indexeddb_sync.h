// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_INDEXEDDB_SYNC_H_
#define CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_INDEXEDDB_SYNC_H_

#include <cstdint>
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <utility>
#include <vector>

#include "base/containers/unique_ptr_adapters.h"
#include "base/files/file_path.h"
#include "base/functional/callback.h"
#include "base/functional/callback_helpers.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/scoped_refptr.h"
#include "base/memory/weak_ptr.h"
#include "base/task/sequenced_task_runner.h"
#include "base/values.h"
#include "components/services/storage/privileged/mojom/indexed_db_control.mojom.h"
#include "mojo/public/cpp/bindings/receiver_set.h"
#include "url/gurl.h"

class Profile;

namespace network {
class SimpleURLLoader;
}  // namespace network

namespace squishy_sync {

// One file of an origin's IndexedDB as the hub's manifest names it: `path`
// is relative to its role directory ("leveldb/…", "blob/…", "sqlite/…"),
// `sha256` the hash of its gzip stream (the blob in /v1/blobs).
struct IndexedDbFile {
  std::string path;
  std::string sha256;
  int64_t raw_size = 0;
  int64_t compressed_size = 0;

  friend bool operator==(const IndexedDbFile&, const IndexedDbFile&) = default;
};

// The IndexedDB lane of the Squishy sync client: every IndexedDB database
// of every (contextId, origin), as content-addressed gzip blobs over the
// hub's /v1/blobs plus a manifest over /v1/sync, with no size cap beyond the
// hub's per-file ceiling.
//
//  - Reading: a page changes an origin's IndexedDB (a write, an upgrade or a
//    deletion: OnIndexedDBContentChanged(), never a mere read); after a quiet
//    period its files are snapshotted by IndexedDBControl's
//    SnapshotBucketFiles() on the bucket's own sequence with its backing
//    store closed, so the copy is consistent. Open connections make it wait
//    (an open tab is never disturbed) until they close, or until the origin's
//    lease leaves the device (Flush(), which closes them). Each file is
//    gzipped and hashed; only blobs the hub lacks are uploaded, then the
//    manifest is sent (IndexedDbPut, under the origin's write lease). An
//    unchanged LevelDB table or blob file is never uploaded twice.
//  - Applying: a newer manifest (IndexedDbSync) is downloaded, verified,
//    inflated into a staging directory and swapped into the bucket by
//    ReplaceBucketFiles(), which also creates the bucket for an origin the
//    device never visited. The swap tells no observer, so it is not echoed.
//
// One operation runs per origin at a time; manifests and flushes queue
// behind it. UI thread only.
class IndexedDbSync : public storage::mojom::IndexedDBObserver {
 public:
  using OriginKey = std::pair<std::string, std::string>;  // contextId, origin

  class Delegate {
   public:
    virtual ~Delegate() = default;
    // Sends a /v1/sync client message only on a caught-up connection.
    virtual bool SendIndexedDbMessage(const std::string& tag,
                                      base::DictValue message) = 0;
    // The socket is open and caught up.
    virtual bool IsSyncReady() const = 0;
    // Returns false offline or while an origin reacquires its write lease.
    // A grant flushes a closed origin or resumes an open one's quiet timer.
    virtual bool PrepareIndexedDbUpload(const OriginKey& key) = 0;
    // Recheck after asynchronous staging, just before replacing the bucket.
    virtual bool CanApplyIndexedDb(const OriginKey& key) = 0;
    // Revisions changed: the delegate persists SaveState() soon.
    virtual void OnIndexedDbStateChanged() = 0;
  };

  // `sync_url` is the hub's ws(s) /v1/sync URL; blobs go to the same host
  // over http(s). `work_dir` holds snapshots and downloads in flight; it
  // must be on the profile's file system, so snapshots can hard-link.
  IndexedDbSync(Profile* profile,
                Delegate* delegate,
                const GURL& sync_url,
                std::string token,
                base::FilePath work_dir);
  IndexedDbSync(const IndexedDbSync&) = delete;
  IndexedDbSync& operator=(const IndexedDbSync&) = delete;
  ~IndexedDbSync() override;

  // Applied revisions and dirty origins, including a digest of any put whose
  // acknowledgement is outstanding. No file contents are copied into state.
  void LoadState(const base::DictValue* state);
  base::DictValue SaveState() const;
  // What Hello sends as `indexedDbRev`.
  int64_t applied_revision() const { return applied_through_; }

  // Observes the IndexedDB of `context_id`'s partition from now on.
  void Watch(const std::string& context_id);

  // Hub messages.
  void ResetForNewHub(bool stop_watching);
  // The partition stays local, but its revisions belonged to another vault.
  void ResetContext(const std::string& context_id);
  void OnCaughtUp(int64_t hub_revision);
  void OnSocketClosed();
  // Reports the bucket swap (or a verified replay) to the site bundle.
  // The caller owns retries for the whole bundle.
  void OnIndexedDbSync(const base::DictValue& message,
                       base::OnceCallback<void(bool)> done);
  void OnIndexedDbApplied(const base::DictValue& message);
  void OnIndexedDbRejected(const base::DictValue& message);

  // The origin's lease came to this device: when the hub has no manifest of
  // it yet, local data (from before sync) is uploaded.
  void OnLeaseGranted(const OriginKey& key);

  // The hub erased the origin's manifest and files, and may have them again:
  // local data is uploaded, even if it did not change since.
  void OfferAgain(const OriginKey& key);

  // The origin's lease is leaving this device (handoff or last tab closed):
  // its unsynced changes are snapshotted now, closing open connections, and
  // `done` runs once their manifest is sent (the hub handles it before
  // anything this device sends later), or at once when nothing changed.
  void Flush(const OriginKey& key, base::OnceClosure done);
  // Whether the origin has a change that no upload covers, as when its
  // snapshot failed.
  bool HasUnsentChange(const OriginKey& key) const;

  // storage::mojom::IndexedDBObserver:
  void OnIndexedDBListChanged(
      const storage::BucketLocator& bucket_locator) override;
  void OnIndexedDBContentChanged(
      const storage::BucketLocator& bucket_locator,
      const std::u16string& database_name,
      const std::u16string& object_store_name) override;

 private:
  struct Origin;
  struct Manifest;
  struct Snapshot;
  // A file's identity in the live bucket: hard-linked snapshot files of an
  // unchanged table keep it, so their hash is not computed again.
  struct FileStamp {
    uint64_t inode = 0;
    int64_t size = 0;
    int64_t mtime_ns = 0;
    std::string sha256;
    int64_t compressed_size = 0;
  };
  using HashCache = std::map<std::string, FileStamp>;

  Origin& OriginFor(const OriginKey& key);
  void MarkDirty(const std::string& context_id,
                 const storage::BucketLocator& bucket_locator);
  void ScheduleUpload(const OriginKey& key, base::TimeDelta delay);
  // Runs the origin's next queued work, if it is idle.
  void Pump(const OriginKey& key);
  void FinishOperation(const OriginKey& key);
  void RunFlushWaiters(Origin& origin);
  void UpdateAppliedThrough();

  // Upload: snapshot, manifest, missing blobs, IndexedDbPut.
  void StartUpload(const OriginKey& key, bool force);
  void OnSnapshotTaken(const OriginKey& key,
                       uint64_t generation,
                       base::FilePath snapshot_dir,
                       base::ScopedClosureRunner cleanup,
                       storage::mojom::IndexedDBSnapshotStatus status);
  void OnManifestBuilt(const OriginKey& key,
                       uint64_t generation,
                       base::ScopedClosureRunner cleanup,
                       std::optional<Snapshot> snapshot);
  void OnMissingBlobs(const OriginKey& key,
                      uint64_t generation,
                      std::shared_ptr<Snapshot> snapshot,
                      std::optional<std::set<std::string>> missing);
  void UploadNext(const OriginKey& key,
                  uint64_t generation,
                  std::shared_ptr<Snapshot> snapshot,
                  std::vector<size_t> pending,
                  bool ok);
  bool EnsureUploadLease(const OriginKey& key);
  void SendPut(const OriginKey& key,
               uint64_t generation,
               std::shared_ptr<Snapshot> snapshot);
  void AbandonUpload(const OriginKey& key, const std::string& why);

  // Apply: download, verify, inflate, ReplaceBucketFiles().
  void StartApply(const OriginKey& key);
  // Downloads `remaining` (what could not be reused) into `staging`.
  void DownloadNext(const OriginKey& key,
                    std::shared_ptr<Manifest> remaining,
                    base::FilePath staging,
                    size_t index,
                    bool ok);
  void OnStaged(const OriginKey& key, base::FilePath staging, bool ok);
  void OnReplaced(const OriginKey& key,
                  std::shared_ptr<Manifest> manifest,
                  base::FilePath staging,
                  std::map<std::string, FileStamp> stamps,
                  bool ok);
  void FailApply(const OriginKey& key,
                 base::FilePath staging,
                 const std::string& why);

  // /v1/blobs over http(s), authenticated like /v1/sync.
  GURL BlobUrl(const std::string& path) const;
  std::unique_ptr<network::SimpleURLLoader> MakeLoader(
      const std::string& method,
      const GURL& url);
  void FindMissingBlobs(
      std::vector<std::string> hashes,
      base::OnceCallback<void(std::optional<std::set<std::string>>)> done);
  void UploadBlob(const IndexedDbFile& file,
                  const base::FilePath& gzip,
                  base::OnceCallback<void(bool)> done);
  void DownloadBlob(const IndexedDbFile& file,
                    const base::FilePath& destination,
                    base::OnceCallback<void(bool)> done);

  base::FilePath NewWorkPath(const std::string& kind);

  const raw_ptr<Profile> profile_;
  const raw_ptr<Delegate> delegate_;
  const GURL blob_base_;
  const std::string token_;
  const base::FilePath work_dir_;
  scoped_refptr<base::SequencedTaskRunner> file_task_runner_;

  std::map<OriginKey, std::unique_ptr<Origin>> origins_;
  std::set<std::string> watched_contexts_;
  mojo::ReceiverSet<storage::mojom::IndexedDBObserver, std::string>
      observer_receivers_;
  // A disconnect invalidates upload leases, but a verified download of the
  // same hub's data can continue.
  using Loaders = std::set<std::unique_ptr<network::SimpleURLLoader>,
                           base::UniquePtrComparator>;
  Loaders uploads_;
  Loaders downloads_;
  HashCache hash_cache_;
  uint64_t next_work_id_ = 0;

  // The hub revision every manifest up to which is applied here, and the
  // newest one seen.
  int64_t applied_through_ = 0;
  int64_t hub_revision_ = 0;

  base::WeakPtrFactory<IndexedDbSync> weak_factory_{this};
  base::WeakPtrFactory<IndexedDbSync> upload_callbacks_{this};
};

}  // namespace squishy_sync

#endif  // CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_INDEXEDDB_SYNC_H_
