// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/shell_assets.h"

#include "build/build_config.h"
#if BUILDFLAG(IS_WIN)
#include "chrome/browser/executor/malleable_config/win_files.h"
#else
#include <fcntl.h>
#include <sys/stat.h>
#endif

#include <algorithm>

#include "base/base_paths.h"
#include "base/command_line.h"
#include "base/files/file_util.h"
#include "base/files/scoped_file.h"
#include "base/functional/bind.h"
#include "base/json/json_reader.h"
#include "base/no_destructor.h"
#include "base/path_service.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "base/task/thread_pool.h"
#include "chrome/browser/executor/malleable_config/malleable_config.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_sidecar.h"
#include "chrome/common/chrome_paths.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/web_contents.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "mojo/public/cpp/system/data_pipe.h"
#include "net/base/mime_util.h"
#include "net/http/http_response_headers.h"
#include "services/network/public/cpp/parsed_headers.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/self_deleting_url_loader_factory.h"
#include "services/network/public/cpp/url_loader_completion_status.h"
#include "services/network/public/mojom/url_loader.mojom.h"
#include "services/network/public/mojom/url_response_head.mojom.h"
#if BUILDFLAG(IS_MAC)
#include "base/apple/bundle_locations.h"
#endif

namespace squishy_shell {
namespace {
constexpr char kOwnerKey[] = "squishy-asset-origin";
struct Owner : base::SupportsUserData::Data {
  explicit Owner(const GURL& url) : origin(url::Origin::Create(url)) {}
  const url::Origin origin;
};

// Walk relative to open directory descriptors. A concurrent rebuild cannot
// replace a checked directory with a symlink to the profile or its parent.
base::File OpenAsset(const base::FilePath& root, const base::FilePath& path) {
  if (!root.IsAbsolute() || path.IsAbsolute() || path.ReferencesParent() ||
      path.empty()) {
    return {};
  }
#if BUILDFLAG(IS_WIN)
  malleable_win::Directory dir;
  const auto parts = path.GetComponents();
  if (!dir.Open(root) || parts.empty()) {
    return {};
  }
  for (const auto& part : base::span(parts).first(parts.size() - 1)) {
    if (!dir.Descend(part, false)) {
      return {};
    }
  }
  return malleable_win::OpenRegular(dir.path().Append(parts.back()),
                                    GENERIC_READ);
#else
  base::ScopedFD dir(open(root.value().c_str(),
                          O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC));
  auto parts = path.GetComponents();
  for (size_t i = 0; dir.is_valid() && i < parts.size(); ++i) {
    dir.reset(openat(dir.get(), parts[i].c_str(),
                     O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK |
                         (i + 1 < parts.size() ? O_DIRECTORY : 0)));
  }
  struct stat st;
  if (!dir.is_valid() || fstat(dir.get(), &st) || !S_ISREG(st.st_mode)) {
    return {};
  }
  return base::File(std::move(dir));
#endif
}

struct Asset {
  std::string type;
  std::string bytes;
};
using Client = mojo::PendingRemote<network::mojom::URLLoaderClient>;
void Respond(Client endpoint, const GURL& url, std::optional<Asset> asset) {
  mojo::Remote<network::mojom::URLLoaderClient> client(std::move(endpoint));
  if (!asset) {
    client->OnComplete(
        network::URLLoaderCompletionStatus(net::ERR_FILE_NOT_FOUND));
    return;
  }
  mojo::ScopedDataPipeProducerHandle writer;
  mojo::ScopedDataPipeConsumerHandle reader;
  if (mojo::CreateDataPipe(std::max<size_t>(1, asset->bytes.size()), writer,
                           reader) != MOJO_RESULT_OK ||
      (!asset->bytes.empty() && writer->WriteAllData(base::as_byte_span(
                                    asset->bytes)) != MOJO_RESULT_OK)) {
    client->OnComplete(network::URLLoaderCompletionStatus(net::ERR_FAILED));
    return;
  }
  auto head = network::mojom::URLResponseHead::New();
  const std::string policy =
      "object-src 'none'; frame-ancestors 'none'; base-uri 'none'";
  auto headers = net::HttpResponseHeaders::Builder({1, 1}, "200 OK")
                     .AddHeader("Content-Type", asset->type)
                     .AddHeader("Cache-Control", "no-store")
                     .AddHeader("X-Content-Type-Options", "nosniff")
                     .AddHeader("Cross-Origin-Resource-Policy", "same-origin")
                     .AddHeader("Content-Security-Policy", policy)
                     .Build();
  head->headers = headers;
  head->parsed_headers = network::PopulateParsedHeaders(headers.get(), url);
  head->mime_type = asset->type;
  head->content_length = asset->bytes.size();
  client->OnReceiveResponse(std::move(head), std::move(reader), std::nullopt);
  network::URLLoaderCompletionStatus status(net::OK);
  status.decoded_body_length = status.encoded_body_length =
      status.encoded_data_length = base::ByteSize(asset->bytes.size());
  client->OnComplete(status);
}

std::optional<Asset> ReadAsset(base::FilePath root, GURL url) {
  auto relative = url.path().substr(1);
  if (relative.empty() ||
      (url.SchemeIs("squishy-shell") && relative.starts_with("chrome/"))) {
    relative = "index.html";
  }
  const auto path = base::FilePath::FromUTF8Unsafe(relative);
  auto file = OpenAsset(root, path);
  if (!file.IsValid()) {
    return std::nullopt;
  }
  base::ScopedFILE stream(base::FileToFILE(std::move(file), "rb"));
  Asset asset;
  if (!stream ||
      !base::ReadStreamToStringWithMaxSize(stream.get(), 32 * 1024 * 1024,
                                           &asset.bytes) ||
      !net::GetWellKnownMimeTypeFromFile(path, &asset.type)) {
    return std::nullopt;
  }
  return asset;
}

class Factory : public network::SelfDeletingURLLoaderFactory {
 public:
  Factory(mojo::PendingReceiver<network::mojom::URLLoaderFactory> receiver,
          url::Origin origin,
          bool navigation,
          base::SelfDeletingPassKey key)
      : SelfDeletingURLLoaderFactory(std::move(receiver), key),
        origin_(std::move(origin)),
        navigation_(navigation) {}
  void CreateLoaderAndStart(
      mojo::PendingReceiver<network::mojom::URLLoader>,
      int32_t,
      uint32_t,
      const network::ResourceRequest& request,
      Client client,
      const net::MutableNetworkTrafficAnnotationTag&) override {
    const GURL& url = request.url;
    if (origin_.opaque() || !origin_.IsSameOriginWith(url) ||
        request.method != "GET" || url.has_username() || url.has_password() ||
        (!navigation_ && request.request_initiator != origin_)) {
      Respond(std::move(client), url, std::nullopt);
      return;
    }
    auto& assets = ShellAssets::Get();
    base::FilePath root;
    if (origin_.IsSameOriginWith(GURL(kBundledUrl))) {
      root = assets.bundled;
    } else if (origin_.IsSameOriginWith(GURL(kOverrideUrl))) {
      root = assets.override_dir;
    }
    base::ThreadPool::PostTaskAndReplyWithResult(
        FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
        base::BindOnce(&ReadAsset, root, url),
        base::BindOnce(&Respond, std::move(client), url));
  }

 private:
  ~Factory() override = default;
  const url::Origin origin_;
  const bool navigation_;
};
mojo::PendingRemote<network::mojom::URLLoaderFactory> CreateFactory(
    url::Origin origin,
    bool navigation) {
  mojo::PendingRemote<network::mojom::URLLoaderFactory> remote;
  base::MakeSelfDeleting<Factory>(remote.InitWithNewPipeAndPassReceiver(),
                                  std::move(origin), navigation);
  return remote;
}
}  // namespace

ShellAssets& ShellAssets::Get() {
  static base::NoDestructor<ShellAssets> assets;
  return *assets;
}
bool HasIndex(const base::FilePath& root) {
  return OpenAsset(root, base::FilePath(FILE_PATH_LITERAL("index.html")))
      .IsValid();
}
void ShellAssets::Initialize() {
  auto& command = *base::CommandLine::ForCurrentProcess();
  config_dir = malleable_config::ResolveConfigPath().DirName();
  user_data = base::PathService::CheckedGet(chrome::DIR_USER_DATA);
#if BUILDFLAG(IS_MAC)
  auto resources =
      base::apple::OuterBundlePath().AppendASCII("Contents/Resources");
#else
  auto resources =
      base::PathService::CheckedGet(base::DIR_EXE).AppendASCII("resources");
#endif
  auto bundle = [&](const char* name, const char* flag) {
    auto path = command.HasSwitch(flag) ? command.GetSwitchValuePath(flag)
                                        : resources.AppendASCII(name);
    return HasIndex(path) ? path : base::FilePath();
  };
  bundled = bundle("shell", "malleable-shell-bundled-dir");
  packaged =
      sidecar::FindBundledBinary(base::PathService::CheckedGet(base::DIR_EXE),
                                 [](const base::FilePath& path) {
                                   return base::PathExists(path) &&
                                          !base::DirectoryExists(path);
                                 })
          .has_value();
  const auto* config = malleable_config::Get();
  auto dir = config && config->ui_override_dir ? *config->ui_override_dir
                                               : base::FilePath();
  std::string data;
  if (base::ReadFileToStringWithMaxSize(
          user_data.AppendASCII("shell-ui-config.json"), &data, 65536)) {
    if (auto settings =
            base::JSONReader::ReadDict(data, base::JSON_PARSE_RFC)) {
      if (settings->contains("overrideDir")) {
        const auto* path = settings->FindString("overrideDir");
        dir = path ? base::FilePath::FromUTF8Unsafe(*path) : base::FilePath();
      } else if (settings->FindBool("enabled").value_or(false)) {
        dir = user_data.AppendASCII("shell-override");
      }
      reset_dev = settings->FindBool("resetDev").value_or(false);
    }
  }
  if (HasIndex(dir)) {
    override_dir = dir;
  }
  if (base::ReadFileToStringWithMaxSize(
          user_data.AppendASCII("squishy-host-config.json"), &data, 65536)) {
    if (auto settings =
            base::JSONReader::ReadDict(data, base::JSON_PARSE_RFC)) {
      hosting = settings->FindBool("hostEnabled");
    }
  }
  if (!hosting && config) {
    hosting = config->host_enabled;
  }
  if (!hosting && base::ReadFileToStringWithMaxSize(
                      user_data.AppendASCII("squishy-shell-prefs.json"), &data,
                      4 * 1024 * 1024)) {
    if (auto prefs = base::JSONReader::ReadDict(data, base::JSON_PARSE_RFC)) {
      hosting = prefs->FindBool("hostEnabled");
    }
  }
}
void AllowAssetNavigation(content::WebContents* contents, const GURL& url) {
  if (url.SchemeIs("squishy-shell")) {
    contents->SetUserData(kOwnerKey, std::make_unique<Owner>(url));
  }
}
mojo::PendingRemote<network::mojom::URLLoaderFactory>
CreateAssetNavigationFactory(content::FrameTreeNodeId id) {
  auto* contents = content::WebContents::FromFrameTreeNodeId(id);
  auto* owner =
      contents && contents->GetPrimaryMainFrame()->GetFrameTreeNodeId() == id
          ? static_cast<Owner*>(contents->GetUserData(kOwnerKey))
          : nullptr;
  return CreateFactory(owner ? owner->origin : url::Origin(), true);
}
void RegisterAssetFactory(
    const std::optional<url::Origin>& initiator,
    content::ContentBrowserClient::NonNetworkURLLoaderFactoryMap* factories,
    int process_id,
    int frame_id) {
  // The frame no longer matters: no asset answers a particular frame.
  if (initiator && initiator->scheme() == "squishy-shell") {
    factories->emplace(initiator->scheme(), CreateFactory(*initiator, false));
  }
}
}  // namespace squishy_shell
