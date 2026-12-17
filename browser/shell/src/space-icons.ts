import { Array, Order, Record, Schema as S, String as Str } from "effect";
import nodes from "lucide-static/icon-nodes.json" with { type: "json" };
import tags from "lucide-static/tags.json" with { type: "json" };
import emojiData from "unicode-emoji-json/data-by-emoji.json" with { type: "json" };

const primitive = S.Tuple([
  S.Literals(["path", "circle", "rect", "line", "ellipse", "polyline"]),
  S.Record(S.String, S.String),
]);

const drawings: Readonly<Record<string, unknown>> = nodes;

const isDrawing = S.is(S.Array(primitive));

export function drawing(name: string) {
  const parts = drawings[name];

  return isDrawing(parts) ? parts : undefined;
}

const keywords: Readonly<Record<string, readonly string[]>> = tags;

const emojiNames: Readonly<Record<string, { readonly name: string }>> = emojiData;

const starterIcons = [
  { value: "icon:home", label: "Home", keywords: "house default" },
  { value: "icon:briefcase", label: "Briefcase", keywords: "work job office" },
  { value: "icon:person", label: "Person", keywords: "user personal profile" },
];

const favorites = [
  "star",
  "heart",
  "globe",
  "folder",
  "code",
  "terminal",
  "book-open",
  "graduation-cap",
  "palette",
  "camera",
  "rocket",
  "headphones",
  "gamepad-2",
  "coffee",
  "shopping-bag",
  "plane",
  "mountain",
  "leaf",
  "sun",
  "moon",
  "sparkles",
  "zap",
  "laptop",
  "dumbbell",
  "cat",
];

const icons = [
  ...starterIcons,
  ...Array.map(Array.dedupe([...favorites, ...Record.keys(drawings)]), (name) => ({
    value: "lucide:" + name,
    label:
      Str.capitalize(Str.replaceAll(name, "-", " ")) +
      (name === "briefcase" || name === "person" ? " (Lucide)" : ""),
    keywords: Array.join(keywords[name] ?? [], " "),
  })),
];

const emoji = Array.map(
  Array.dedupe([
    "🎨",
    "🚀",
    "🎧",
    "🏠",
    "💼",
    "💻",
    "📚",
    "🎮",
    "🍀",
    "🌊",
    "🌙",
    "☀️",
    "🔥",
    "✨",
    "❤️",
    "🧠",
    "🐱",
    ...Record.keys(emojiNames),
  ]),
  (value) => ({ value, label: Str.capitalize(emojiNames[value].name), keywords: "" }),
);

const graphemes = new Intl.Segmenter();

export const isEmoji = (value: string) =>
  /[\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3]/u.test(value) &&
  graphemes.segment(value).containing(0)?.segment === value;

export function spaceIconChoices(emojiOnly: boolean, query: string) {
  const text = Str.toLowerCase(Str.trim(query));

  if (isEmoji(text)) {
    return [{ value: text, label: emojiNames[text]?.name ?? text, keywords: "" }];
  }

  const choices = emojiOnly ? emoji : icons;

  if (text === "") {
    return choices;
  }

  const terms = Str.split(text, /[\s-]+/);

  const matches = (words: string) => Array.every(terms, (term) => Str.includes(words, term));

  const results = Array.filter(choices, ({ label, keywords }) =>
    matches(Str.toLowerCase(label + " " + keywords)),
  );

  return Array.sort(
    results,
    Order.mapInput(Order.Number, ({ label, value }: (typeof choices)[number]) => {
      const name = Str.toLowerCase(label);

      if (name === text || Str.startsWith(value, "icon:")) {
        return 0;
      }

      return matches(name) ? 1 : 2;
    }),
  );
}
