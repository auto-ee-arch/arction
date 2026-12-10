import type { SearchIndexEntry } from '../types/graph';

export interface NormalizedSearchEntry {
  entry: SearchIndexEntry;
  idLower: string;
  nameLower: string;
  blob: string;
}

/**
 * Pre-normalize search index entries for sub-10ms repeated queries on 1,500+ entities.
 */
export function prepareSearchIndex(entries: readonly SearchIndexEntry[]): NormalizedSearchEntry[] {
  return entries.map((entry) => ({
    entry,
    idLower: entry.id.toLowerCase(),
    nameLower: entry.name.toLowerCase(),
    blob: [
      entry.id,
      entry.name,
      entry.subtitle,
      entry.asil,
      entry.kind,
      ...entry.req_refs,
      ...entry.tags,
    ]
      .join('\t')
      .toLowerCase(),
  }));
}

/**
 * Multi-term deterministic search across `id`, `name`, `subtitle`, `asil`, `req_refs`, and `tags`.
 */
export function searchPreparedIndex(
  prepared: readonly NormalizedSearchEntry[],
  query: string,
  kindFilter?: string,
  limit = 100,
): SearchIndexEntry[] {
  const trimmed = query.trim().toLowerCase();
  const terms = trimmed ? trimmed.split(/\s+/).filter(Boolean) : [];
  const normalizedKind = kindFilter && kindFilter !== 'all' ? kindFilter : null;

  const scored: Array<{ entry: SearchIndexEntry; score: number }> = [];

  for (let i = 0; i < prepared.length; i++) {
    const item = prepared[i];
    if (!item) {
      continue;
    }
    if (normalizedKind && item.entry.kind !== normalizedKind) {
      continue;
    }
    if (terms.length > 0) {
      let allMatch = true;
      for (let t = 0; t < terms.length; t++) {
        const term = terms[t];
        if (term && !item.blob.includes(term)) {
          allMatch = false;
          break;
        }
      }
      if (!allMatch) {
        continue;
      }
    }

    let score = 0;
    if (trimmed) {
      if (item.idLower === trimmed || item.nameLower === trimmed) {
        score = 100;
      } else if (item.idLower.startsWith(trimmed) || item.nameLower.startsWith(trimmed)) {
        score = 60;
      } else if (item.nameLower.includes(trimmed)) {
        score = 30;
      } else if (item.idLower.includes(trimmed)) {
        score = 20;
      } else {
        score = 10;
      }
    }

    scored.push({ entry: item.entry, score });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    const kindCmp = a.entry.kind.localeCompare(b.entry.kind);
    if (kindCmp !== 0) {
      return kindCmp;
    }
    return a.entry.id.localeCompare(b.entry.id);
  });

  return scored.slice(0, limit).map((s) => s.entry);
}

/**
 * Convenience search over raw `SearchIndexEntry[]`.
 */
export function searchEntities(
  entries: readonly SearchIndexEntry[],
  query: string,
  kindFilter?: string,
  limit = 100,
): SearchIndexEntry[] {
  return searchPreparedIndex(prepareSearchIndex(entries), query, kindFilter, limit);
}
