import { Context, Effect, Layer, Option, Queue, Schema as S, Stream } from "effect";
import { Command, Subscription } from "effect/ui";
import { Bus } from "./bus-message.ts";

export { Bus, nativeBus, shellBus, windowBus } from "./bus-message.ts";

const decode = S.decodeUnknownOption(Bus);

const encode = S.encodeEffect(Bus);

export class ShellBus extends Context.Service<
  ShellBus,
  {
    readonly name: string;
    readonly post: (message: Bus) => Effect.Effect<void>;
    readonly messages: Stream.Stream<Bus>;
  }
>()("@squishy/shell-app/bus/ShellBus") {
  /** A `BroadcastChannel` bus. Every subscriber opens its own channel, so posts reach other layers of the page too. */
  static readonly make = (name: string) =>
    Effect.map(open(name), (channel) =>
      ShellBus.of({
        name,
        post: (message) =>
          encode(message).pipe(
            Effect.flatMap((encoded) => Effect.sync(() => channel.postMessage(encoded))),
            Effect.catch((error) => Effect.logError("Shell bus message not posted", error.message)),
          ),
        messages: Stream.callback<Bus>((queue) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              const listener = new BroadcastChannel(name);
              listener.onmessage = (event: MessageEvent<unknown>) =>
                Option.map(decode(event.data), (message) => Queue.offerUnsafe(queue, message));

              return listener;
            }),
            (listener) => Effect.sync(() => listener.close()),
          ),
        ),
      }),
    );

  static readonly layer = (name: string) => Layer.effect(this, this.make(name));
}

const open = (name: string) =>
  Effect.acquireRelease(
    Effect.sync(() => new BroadcastChannel(name)),
    (channel) => Effect.sync(() => channel.close()),
  );

export class Post extends Command.Service<Post>()("shell/Post", {
  args: { message: Bus },
  success: S.Void,
  error: S.Never,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const bus = yield* ShellBus;

      return ({ message }: { readonly message: Bus }) => bus.post(message);
    }),
  );
}

export const post = (message: Bus) => Post.make({ message }).pipe(Command.asNoop);

export const onBus = <Msg>(map: (message: Bus) => Msg) =>
  Subscription.make("shell/bus", Stream.unwrap(ShellBus.useSync((bus) => Stream.map(bus.messages, map))));

export const busLayer = (name: string) => Post.layer.pipe(Layer.provideMerge(ShellBus.layer(name)));
