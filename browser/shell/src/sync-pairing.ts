import { Effect, Predicate, String as Str } from "effect";
import { encodeQR } from "qr";
import decodeQR from "qr/decode.js";

// A single-use iroh pairing ticket. It carries the host's node identity and
// relay/direct addressing, so no host address is needed alongside it.
const ticketPattern = /^sq-pair:[A-Za-z0-9_-]+$/;

/** The trimmed `sq-pair:...` ticket in `value`, or `undefined` when it isn't a complete ticket. */
export function readPairingTicket(value: string) {
  const trimmed = Str.trim(value);

  return ticketPattern.test(trimmed) ? trimmed : undefined;
}

export const invalidTicket = "Paste the complete pairing code, starting with sq-pair:.";

export const pairingQr = (ticket: string) =>
  encodeQR(ticket, "data-url", { ecc: "medium", border: 4, scale: 4 });

const unreadable = "Couldn’t read an Executor Browse pairing QR code. Paste a clearer image or the pairing code.";

export function readPairingImage(file: File) {
  if (file.size > 10 * 1024 * 1024 || !/^image\/(png|jpeg|gif|webp)$/.test(file.type)) {
    return Effect.fail(unreadable);
  }

  return Effect.gen(function* () {
    const image = yield* Effect.acquireRelease(
      Effect.tryPromise({ try: () => createImageBitmap(file), catch: () => unreadable }),
      (bitmap) => Effect.sync(() => bitmap.close()),
    );

    return yield* Effect.try({
      try: () => {
        const scale = Math.min(1, 2048 / Math.max(image.width, image.height));
        const width = Math.round(image.width * scale);
        const height = Math.round(image.height * scale);
        const context = new OffscreenCanvas(width, height).getContext("2d");

        if (context === null) {
          return undefined;
        }

        context.drawImage(image, 0, 0, width, height);

        return readPairingTicket(decodeQR(context.getImageData(0, 0, width, height)));
      },
      catch: () => unreadable,
    });
  }).pipe(
    Effect.filterOrFail(Predicate.isNotUndefined, () => unreadable),
    Effect.scoped,
  );
}
