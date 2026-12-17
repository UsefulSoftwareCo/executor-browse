import { expect, it } from "@effect/vitest";
import { Array, Effect, String as Str } from "effect";
import { encodeQR } from "qr";
import { vi } from "vitest";
import { invalidTicket, pairingQr, readPairingImage, readPairingTicket } from "../src/sync-pairing.ts";

const ticket = "sq-pair:" + Str.repeat("AbC_d-123", 8);

it("reads complete sq-pair tickets and rejects anything else", () => {
  expect(readPairingTicket(ticket)).toBe(ticket);
  expect(readPairingTicket("  " + ticket + "\n")).toBe(ticket);
  expect(pairingQr(ticket)).toMatch(/^data:image\/gif;base64,/);
  expect(invalidTicket).toContain("sq-pair");

  for (const invalid of [
    "",
    "sq-pair:",
    "sq-pair:not valid!",
    "sq-pair:abc#x",
    "sq-pair:abc?x=1",
    "SQ-PAIR:abc",
    Str.slice(ticket, 1),
    Str.repeat("x", 43) + "." + Str.repeat("A", 43),
    "squishy://pair/192.168.0.1#" + ticket,
    "192.168.0.1",
  ]) {
    expect(readPairingTicket(invalid)).toBeUndefined();
  }
});

it.effect("decodes locally rendered QR pixels and releases the image after reading", () =>
  Effect.gen(function* () {
    const pixels = encodeQR(ticket, "raw", { ecc: "medium", border: 4, scale: 4 });
    const width = pixels.length;

    const data = Uint8ClampedArray.from(
      Array.flatMap(Array.flatten(pixels), (black) => (black ? [0, 0, 0, 255] : [255, 255, 255, 255])),
    );

    const close = vi.fn();
    const bitmap = { width, height: width, close };
    const drawImage = vi.fn();

    vi.stubGlobal("createImageBitmap", () => Promise.resolve(bitmap));
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        getContext() {
          return { drawImage, getImageData: () => ({ data, width, height: width }) };
        }
      },
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
    const result = yield* readPairingImage(new File(["fixture"], "pair.png", { type: "image/png" }));
    expect(result).toBe(ticket);
    expect(drawImage).toHaveBeenCalledExactlyOnceWith(bitmap, 0, 0, width, width);
    expect(close).toHaveBeenCalledTimes(1);
  }),
);
