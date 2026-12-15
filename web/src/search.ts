// Typo-tolerant search: ignores case and accents, and allows a few wrong, missing or extra letters.

export const fold = (s: string) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().trim()

/** Typos allowed for a query of this length: none for short ones, where any slip matches too much. */
const allowed = (n: number) => (n <= 3 ? 0 : n <= 6 ? 1 : 2)

/** Fewest edits (a wrong, missing or extra letter, or two letters swapped) that turn the query into
 * some part of the text (0 = it is in there as typed), or undefined when it needs more edits than
 * the query's length allows. */
export function typos(text: string, query: string): number | undefined {
  const t = fold(text)
  const q = fold(query)
  if (t.includes(q)) return 0
  // Edit distance of q against the best-matching substring of t: the first row is all zeros,
  // so a match may start anywhere in t, and the answer is the best cell of the last row.
  let before: number[] = []
  let prev = Array<number>(t.length + 1).fill(0)
  for (let i = 1; i <= q.length; i++) {
    const row = [i]
    for (let j = 1; j <= t.length; j++) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (q[i - 1] === t[j - 1] ? 0 : 1))
      if (i > 1 && j > 1 && q[i - 1] === t[j - 2] && q[i - 2] === t[j - 1]) row[j] = Math.min(row[j], before[j - 2] + 1)
    }
    before = prev
    prev = row
  }
  const best = Math.min(...prev)
  return best <= allowed(q.length) ? best : undefined
}

/** The items whose text matches the query, closest first (the original order among equals). */
export const search = <T>(items: T[], query: string, text: (item: T) => string) =>
  items
    .map((item) => ({ item, typos: typos(text(item), query) }))
    .filter((m) => m.typos !== undefined)
    .sort((a, b) => a.typos! - b.typos!)
    .map((m) => m.item)
