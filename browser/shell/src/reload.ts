function versions(receive: (version: string) => void) {
  if (typeof SharedWorker === "undefined") {
    const source = new EventSource("/api/shell-reload");
    source.addEventListener("version", (event: MessageEvent<string>) => receive(event.data));

    return () => source.close();
  }

  const worker = new SharedWorker(new URL("./reload-worker.ts", import.meta.url), { type: "module" });
  worker.port.onmessage = (event: MessageEvent<string>) => receive(event.data);

  return () => {
    worker.port.postMessage("disconnect");
    worker.port.close();
  };
}

export function watchShellVersion(reload: () => void) {
  if (location.protocol !== "http:" && location.protocol !== "https:") {
    return () => undefined;
  }

  let initial = "";
  let stopped = false;

  const stop = () => {
    if (!stopped) {
      stopped = true;
      window.removeEventListener("pagehide", stop);
      disconnect();
    }
  };

  const disconnect = versions((version) => {
    if (initial === "") {
      initial = version;
    }

    if (!stopped && version !== initial) {
      stop();
      reload();
    }
  });

  window.addEventListener("pagehide", stop);

  return stop;
}
