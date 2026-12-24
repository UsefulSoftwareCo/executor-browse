// CHROME=/path/to/packaged/browser node browser/chromium/tools/e2e-layer-pictures.mjs
import assert from "node:assert/strict";
import { chromium } from "playwright";

assert.ok(process.env.CHROME, "set CHROME to the patched browser");
const linux = process.platform === "linux";
const browser = await chromium.launch({
  executablePath: process.env.CHROME,
  chromiumSandbox: true,
  headless: true,
  args: [
    ...(linux ? ["--ozone-platform=headless", "--disable-gpu"] : []),
    "--squishy-no-sidecar",
    "--executor-disable-agent-server",
  ],
});
try {
  const page = await browser.newPage({ viewport: { width: 600, height: 500 } });
  await page.setContent(`<!doctype html><style>
      body { margin: 0; font: 16px sans-serif }
      .layer { will-change: transform }
      #scroller { width: 200px; height: 100px; overflow: hidden; border-radius: 12px }
      #tall { height: 400px; background: linear-gradient(red, blue) }
      #faded { opacity: 0.5 }
      #moving { animation: move 10s infinite; width: 40px; height: 40px; background: navy }
      @keyframes move { to { transform: translateX(300px) } }
      #blurred { filter: blur(3px); width: 40px; height: 40px; background: green }
    </style>
    <p id="text" class="layer">First</p><img id="image" class="layer">
    <div id="scroller"><div id="tall" class="layer">Clipped</div></div>
    <div id="faded" class="layer">Faded</div>
    <div id="moving"></div><div id="blurred" class="layer"></div><canvas id="canvas" class="layer"></canvas>`);
  await page.evaluate(async () => {
    const source = document.createElement("canvas");
    source.width = source.height = 32;
    const paint = source.getContext("2d");
    paint.fillStyle = "orange";
    paint.fillRect(4, 4, 20, 20);
    const image = document.getElementById("image");
    image.src = source.toDataURL();
    await image.decode();
    document.getElementById("canvas").getContext("webgl").clear(0x4000);
  });

  const client = await page.context().newCDPSession(page);
  await assert.rejects(
    client.send("LayerTree.getExecutorResource", { resourceId: "1" }),
    /Unknown resource/,
  );
  await client.send("DOM.enable");
  const change = async (run) => {
    const changed = new Promise((resolve) => client.once("LayerTree.layerTreeDidChange", resolve));
    await run();
    await changed;
    await page.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
    );
  };
  const capture = async (options = {}) =>
    (await client.send("LayerTree.captureExecutorLayers", options)).layers;
  const { root } = await client.send("DOM.getDocument");
  const ids = new Map();
  client.on("LayerTree.layerTreeDidChange", ({ layers = [] }) => {
    for (const { layerId, backendNodeId } of layers) ids.set(backendNodeId, layerId);
  });
  await change(async () => {
    await client.send("LayerTree.enable");
    await page.evaluate(() => (document.getElementById("text").textContent = "Second"));
  });
  const find = async (layers, id) => {
    const selector = "#" + id;
    const { nodeId } = await client.send("DOM.querySelector", { nodeId: root.nodeId, selector });
    const { node } = await client.send("DOM.describeNode", { nodeId });
    const layer = layers.find(({ layerId }) => layerId === ids.get(node.backendNodeId));
    assert.ok(layer, "no layer for " + selector);
    return layer;
  };

  const first = await capture();
  assert.equal((await find(first, "faded")).opacity, 0.5);
  assert.equal((await find(first, "blurred")).unsupported, "effect");
  assert.equal((await find(first, "moving")).unsupported, "motion");
  const canvas = await find(first, "canvas");
  assert.equal(canvas.unsupported, "content");
  assert.equal(canvas.picture, undefined);
  const { clips } = await find(first, "tall");
  assert.ok(clips.some(({ rect }) => rect.width === 200 && rect.height === 100));
  assert.ok(clips.some(({ radii }) => radii?.every((radius) => radius === 12)));

  // Rebuild pictures from their parts and let the browser draw both versions.
  const resources = new Map();
  const rebuild = async ({ data, parts }) => {
    const bytes = Buffer.from(data, "base64");
    const pieces = [];
    let from = 0;
    for (const { offset, resourceId } of parts) {
      if (!resources.has(resourceId)) {
        const resource = await client.send("LayerTree.getExecutorResource", { resourceId });
        resources.set(resourceId, Buffer.from(resource.data, "base64"));
      }
      pieces.push(bytes.subarray(from, offset), resources.get(resourceId));
      from = offset;
    }
    return Buffer.concat([...pieces, bytes.subarray(from)]);
  };
  const draw = async (snapshotId) =>
    (await client.send("LayerTree.replaySnapshot", { snapshotId })).dataURL;
  for (const id of ["text", "image", "tall"]) {
    const { layerId, picture } = await find(first, id);
    assert.ok(picture.parts.length > 0, id + " has no fonts or images");
    const whole = await rebuild(picture);
    assert.equal(whole.subarray(0, 8).toString(), "skiapict");
    const ours = await client.send("LayerTree.loadSnapshot", {
      tiles: [{ x: 0, y: 0, picture: whole.toString("base64") }],
    });
    const original = await client.send("LayerTree.makeSnapshot", { layerId });
    assert.equal(await draw(ours.snapshotId), await draw(original.snapshotId), id);
  }

  assert.ok((await capture()).every(({ picture }) => !picture));
  const known = resources.size;
  await change(() =>
    page.evaluate(() => (document.getElementById("text").textContent = "Third")),
  );
  const second = await capture();
  const text = await find(second, "text");
  assert.deepEqual(
    second.filter(({ picture }) => picture),
    [text],
  );
  await rebuild(text.picture);
  assert.equal(resources.size, known, "the font was sent again");
  const full = await capture({ full: true });
  assert.ok(full.every(({ picture, unsupported }) => picture || unsupported === "content"));

  await client.send("LayerTree.disable");
  await assert.rejects(
    client.send("LayerTree.getExecutorResource", { resourceId: [...resources.keys()][0] }),
    /Unknown resource/,
  );
} finally {
  await browser.close();
}
