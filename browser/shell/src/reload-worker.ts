const ports = new Set<MessagePort>();

interface VersionStream {
  source?: EventSource;
  latest?: string;
}

const stream: VersionStream = {};

function connect(port: MessagePort) {
  ports.add(port);

  if (stream.source === undefined) {
    stream.source = new EventSource("/api/shell-reload");
    stream.source.addEventListener("version", (message: MessageEvent<string>) => {
      stream.latest = message.data;

      for (const client of ports) {
        client.postMessage(message.data);
      }
    });
  } else if (stream.latest !== undefined) {
    port.postMessage(stream.latest);
  }

  port.onmessage = () => {
    ports.delete(port);
    port.close();

    if (ports.size === 0) {
      stream.source?.close();
      delete stream.source;
      delete stream.latest;
    }
  };
}

globalThis.addEventListener("connect", {
  handleEvent(event: MessageEvent) {
    connect(event.ports[0]);
  },
});
