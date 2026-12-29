import { Array, Order, Record } from "effect";
import type { Shell } from "@squishy/shell";

/**
 * When each tab was last used, where the host's `lastActiveAt` can't say: a switch it hasn't
 * confirmed yet, or a tab nobody has looked at (`0`), which the host stamps with its creation.
 */
export type TabUses = Readonly<Record<string, number>>;

type Tab = Shell.Tab;

const lastUsed = (uses: TabUses, tab: Tab) => (uses[tab.id] === 0 ? 0 : Math.max(tab.lastActiveAt, uses[tab.id] ?? 0));

export const markUsed = (uses: TabUses, tabs: readonly Tab[], tabId: string): TabUses => ({
  ...uses,
  [tabId]: Array.reduce(tabs, 0, (latest, tab) => Math.max(latest, lastUsed(uses, tab))) + 1,
});

/**
 * Forgets closed tabs and marks new background ones as unseen, so a page an agent opens doesn't
 * become the next stop. A link the person opens in the background does.
 */
export function trackTabs(
  uses: TabUses,
  previous: readonly Tab[],
  incoming: readonly Tab[],
  link?: Shell.PointedLink,
): TabUses {
  const known = new Set(Array.map(previous, (tab) => tab.id));
  const live = new Set(Array.map(incoming, (tab) => tab.id));
  const opened = (tab: Tab) => tab.openerTabId === link?.tabId && tab.url === link?.url;
  const unseen = Array.filter(incoming, (tab) => !known.has(tab.id) && !tab.active && !opened(tab));

  return {
    ...Record.filter(uses, (_, id) => live.has(id)),
    ...Record.fromEntries(Array.map(unseen, (tab) => [tab.id, 0])),
  };
}

/**
 * One press of Ctrl+Tab. `walk` is the order of the presses before it with Ctrl still down, the
 * tab they reached first. The result is the new order, again with the tab to show first.
 */
export function stepCycle(
  tabs: readonly Tab[],
  uses: TabUses,
  currentId: string | undefined,
  step: 1 | -1,
  walk: readonly string[] = [],
): readonly string[] {
  const live = new Set(Array.map(tabs, (tab) => tab.id));
  const reached = walk[0];
  // Something other than Ctrl+Tab moved on, so the walk is over.
  const kept = reached === currentId || !live.has(reached) ? Array.filter(walk, (id) => live.has(id)) : [];

  const recent = Order.mapInput(Order.Number, (tab: Tab) => (tab.id === currentId ? -Infinity : -lastUsed(uses, tab)));
  const order = kept.length > 0 ? kept : Array.map(Array.sort(tabs, recent), (tab) => tab.id);

  // The tab reached last has closed: the one after it is next, unless it's already showing.
  if (order.length === 0 || (step === 1 && order[0] !== currentId)) {
    return order;
  }

  return step === 1 ? [...order.slice(1), order[0]] : [order[order.length - 1], ...order.slice(0, -1)];
}
