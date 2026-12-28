import type { ModelListEntry } from "./types";

const RECENT_LIMIT = 20;

function searchText(text: string): string {
  return text.normalize("NFC").toLowerCase();
}

/** Search terms may match different fields. A null history means the full library. */
export function filterLibrary(
  models: ModelListEntry[],
  query: string,
  recent: readonly string[] | null,
): ModelListEntry[] {
  const terms = searchText(query).split(/\s+/u).filter(Boolean);
  let candidates = models;
  if (recent !== null) {
    if (!recent.length) return [];
    // Keep file identity exact even when the search is case insensitive.
    const paths = new Set(recent);
    const entries = new Map<string, ModelListEntry>();
    for (const model of models) {
      if (paths.has(model.path)) entries.set(model.path, model);
    }
    candidates = [];
    for (const path of paths) {
      const model = entries.get(path);
      if (model) candidates.push(model);
    }
  }
  if (!terms.length) return candidates;
  return candidates.filter(({ name, format, path }) => {
    const text = searchText([name, "." + format, path].join("\n"));
    return terms.every((term) => text.includes(term));
  });
}

/** Session-local most-recent-first paths. Reopening a model moves it to the front. */
export function updateRecent(recent: readonly string[], path: string): string[] {
  const paths = new Set([path]);
  for (const previous of recent) {
    paths.add(previous);
    if (paths.size === RECENT_LIMIT) break;
  }
  return Array.from(paths);
}
