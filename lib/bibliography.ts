import { findCiteSites } from './citations'
import { hasExternalBibliography } from './latex'
import type { CheckResult, ParsedManuscript } from './types'

/**
 * Bibliography checking — two halves, both in code, both zero LLM tokens.
 *
 *  1. Consistency (deterministic, free): every \cite{key} resolves to a BibTeX
 *     entry and vice-versa; no duplicate keys; entries have the fields their type
 *     needs. This is the honest core and never touches the network.
 *
 *  2. Existence (network, best-effort): each entry is looked up in a free
 *     scholarly index (OpenAlex, Crossref as fallback) to catch fabricated or
 *     non-existent references — the failure a language model cannot be trusted to
 *     judge from its own memory. If the service cannot be reached the entry is
 *     reported "unverified", never "fabricated": a confident-but-wrong flag is
 *     exactly what the rest of ConfFit is built to avoid.
 */

export interface BibEntry {
  key: string
  type: string
  title: string | null
  author: string | null
  year: string | null
  doi: string | null
  /** Lower-cased field names present on the entry. */
  fields: Set<string>
}

// ─── BibTeX parsing ──────────────────────────────────────────────────────────

/** Reads a `{...}` group starting at `openIdx`, honouring nesting. */
function readBalanced(src: string, openIdx: number): { content: string; end: number } | null {
  if (src[openIdx] !== '{') return null
  let depth = 0
  for (let i = openIdx; i < src.length; i++) {
    const c = src[i]
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) return { content: src.slice(openIdx + 1, i), end: i + 1 }
    }
  }
  return null
}

/** Strips BibTeX braces/quotes and collapses whitespace for a field value. */
function cleanValue(raw: string): string {
  return raw
    .replace(/[{}"]/g, '')
    .replace(/\\[a-zA-Z]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Parses the `field = value, field = value` body of one entry. */
function parseFields(s: string): Record<string, string> {
  const out: Record<string, string> = {}
  let i = 0
  const n = s.length
  while (i < n) {
    while (i < n && /[\s,]/.test(s[i])) i++
    let nameStart = i
    while (i < n && s[i] !== '=' && !/\s/.test(s[i]) && s[i] !== ',') i++
    const name = s.slice(nameStart, i).trim().toLowerCase()
    while (i < n && s[i] !== '=') i++
    if (i >= n) break
    i++ // '='
    while (i < n && /\s/.test(s[i])) i++
    let value = ''
    if (s[i] === '{') {
      const g = readBalanced(s, i)
      if (!g) break
      value = g.content
      i = g.end
    } else if (s[i] === '"') {
      let j = i + 1
      let depth = 0
      while (j < n) {
        const c = s[j]
        if (c === '{') depth++
        else if (c === '}') depth--
        else if (c === '"' && depth === 0) break
        j++
      }
      value = s.slice(i + 1, j)
      i = j + 1
    } else {
      let j = i
      while (j < n && s[j] !== ',') j++
      value = s.slice(i, j)
      i = j
    }
    if (name) out[name] = cleanValue(value)
  }
  return out
}

/** Extracts BibTeX entries from anywhere in the source (a pasted .bib block). */
export function parseBibtex(src: string): BibEntry[] {
  const entries: BibEntry[] = []
  const at = /@(\w+)\s*\{/g
  let m: RegExpExecArray | null
  while ((m = at.exec(src))) {
    const type = m[1].toLowerCase()
    const openIdx = m.index + m[0].length - 1
    const grp = readBalanced(src, openIdx)
    if (!grp) continue
    at.lastIndex = grp.end
    // @string / @preamble / @comment are not references.
    if (type === 'string' || type === 'preamble' || type === 'comment') continue

    const body = grp.content
    const comma = body.indexOf(',')
    const key = (comma === -1 ? body : body.slice(0, comma)).trim()
    if (!key) continue
    const fields = parseFields(comma === -1 ? '' : body.slice(comma + 1))
    entries.push({
      key,
      type,
      title: fields.title ?? null,
      author: fields.author ?? fields.editor ?? null,
      year: fields.year ?? null,
      doi: fields.doi ?? null,
      fields: new Set(Object.keys(fields)),
    })
  }
  return entries
}

/** Every key referenced by a \cite command, expanded across `\cite{a,b}`. */
export function citedKeys(src: string): Set<string> {
  const set = new Set<string>()
  for (const site of findCiteSites(src)) {
    for (const k of site.keys.split(',')) {
      const t = k.trim()
      if (t) set.add(t)
    }
  }
  return set
}

// ─── Consistency (deterministic) ─────────────────────────────────────────────

/** Fields we expect for a given entry type; absence is a warning, not a failure. */
function missingRequiredFields(e: BibEntry): string[] {
  const need = ['title', 'author', 'year']
  return need.filter((f) => !e.fields.has(f))
}

export interface ConsistencyResult {
  checks: CheckResult[]
  entries: BibEntry[]
}

/**
 * Deterministic bibliography checks. LaTeX only — plain prose has no cite keys or
 * BibTeX entries to cross-reference. Returns the parsed entries so the caller can
 * run the (network) existence check on them without parsing twice.
 */
export function bibliographyConsistencyChecks(m: ParsedManuscript): ConsistencyResult {
  if (m.format !== 'latex') return { checks: [], entries: [] }

  const entries = parseBibtex(m.raw)
  // No BibTeX entries: the misleading "no reference list" case is handled by the
  // references row in checks.ts (it distinguishes an external .bib that was not
  // provided), so there is nothing to add here.
  if (!entries.length) return { checks: [], entries: [] }

  const cited = citedKeys(m.raw)
  const keys = entries.map((e) => e.key)
  const keySet = new Set(keys)
  const orphans = [...cited].filter((k) => !keySet.has(k))
  const unused = keys.filter((k) => !cited.has(k))
  const dupes = [...new Set(keys.filter((k, i) => keys.indexOf(k) !== i))]
  const missing = entries.filter((e) => missingRequiredFields(e).length > 0)

  const checks: CheckResult[] = []

  // ── cite ↔ entry linkage ───────────────────────────────────────────────────
  const linkageStatus = orphans.length ? 'fail' : unused.length ? 'warn' : 'pass'
  checks.push({
    rule: 'bibliography_citations',
    status: linkageStatus,
    detail: orphans.length
      ? `${orphans.length} \\cite key(s) have no entry in the .bib: ${orphans.slice(0, 10).join(', ')}${orphans.length > 10 ? ', …' : ''}.${
          unused.length ? ` ${unused.length} entr${unused.length === 1 ? 'y is' : 'ies are'} never cited.` : ''
        }`
      : unused.length
        ? `All ${cited.size} cited key(s) resolve, but ${unused.length} .bib entr${unused.length === 1 ? 'y is' : 'ies are'} never cited: ${unused.slice(0, 10).join(', ')}${unused.length > 10 ? ', …' : ''}.`
        : `All ${cited.size} cited key(s) resolve to a .bib entry, and every entry is used.`,
    suggestion: orphans.length
      ? 'Add the missing BibTeX entries or correct the \\cite keys — an unresolved \\cite renders as "?" and reads as a broken reference.'
      : unused.length
        ? 'Remove the uncited entries, or cite them — reviewers notice a padded bibliography.'
        : 'No action needed.',
    evidence: orphans.length ? orphans.join(', ') : undefined,
  })

  // ── entry hygiene: duplicate keys, missing fields ──────────────────────────
  const hygieneStatus = dupes.length ? 'fail' : missing.length ? 'warn' : 'pass'
  checks.push({
    rule: 'bibliography_entries',
    status: hygieneStatus,
    detail: [
      dupes.length ? `Duplicate BibTeX key(s): ${dupes.join(', ')}.` : '',
      missing.length
        ? `${missing.length} entr${missing.length === 1 ? 'y is' : 'ies are'} missing a title, author or year: ${missing
            .slice(0, 8)
            .map((e) => `${e.key} (no ${missingRequiredFields(e).join('/')})`)
            .join('; ')}${missing.length > 8 ? '; …' : ''}.`
        : '',
      dupes.length || missing.length ? '' : `All ${entries.length} entr${entries.length === 1 ? 'y has' : 'ies have'} a title, author and year, with unique keys.`,
    ]
      .filter(Boolean)
      .join(' '),
    suggestion: dupes.length
      ? 'Give each entry a unique key — BibTeX silently keeps only one of the duplicates.'
      : missing.length
        ? 'Fill in the missing fields; a reference without a year or author is often desk-checked.'
        : 'No action needed.',
  })

  return { checks, entries }
}

// ─── Existence (network, best-effort) ────────────────────────────────────────

const UA = 'ConfFit/1.0 (academic course project; reference existence check)'

export interface ExistenceOptions {
  /** Most entries to verify in one run. */
  max?: number
  /** Concurrent lookups. */
  concurrency?: number
  /** Per-request timeout. */
  timeoutMs?: number
  /** Whole-check wall-clock budget, so /api/execute stays well under 300 s. */
  budgetMs?: number
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch
}

type Verdict = 'found' | 'not_found' | 'unverified'

/** Normalises a title to a bag of words for fuzzy matching. */
function titleTokens(t: string): Set<string> {
  return new Set(
    t
      .toLowerCase()
      .replace(/\\[a-zA-Z]+/g, ' ')
      .replace(/[^a-z0-9]+/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 2),
  )
}

/** Jaccard overlap of two title token sets. */
function similarity(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0
  let inter = 0
  for (const w of a) if (b.has(w)) inter++
  return inter / (a.size + b.size - inter)
}

async function fetchJson(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<unknown | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchImpl(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: controller.signal })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** Looks one entry up in OpenAlex, then Crossref. Returns a verdict + best match. */
async function verifyEntry(
  entry: BibEntry,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<{ verdict: Verdict; matched: string | null }> {
  if (!entry.title) return { verdict: 'unverified', matched: null }
  const want = titleTokens(entry.title)
  const enc = encodeURIComponent(entry.title)
  let reached = false

  // OpenAlex first — generous rate limits, no key.
  const oa = (await fetchJson(
    `https://api.openalex.org/works?search=${enc}&per-page=5&select=title,publication_year`,
    fetchImpl,
    timeoutMs,
  )) as { results?: { title?: string }[] } | null
  if (oa) {
    reached = true
    for (const r of oa.results ?? []) {
      if (r.title && similarity(want, titleTokens(r.title)) >= 0.7) return { verdict: 'found', matched: r.title }
    }
  }

  // Crossref fallback.
  const cr = (await fetchJson(
    `https://api.crossref.org/works?query.bibliographic=${enc}&rows=5&select=title`,
    fetchImpl,
    timeoutMs,
  )) as { message?: { items?: { title?: string[] }[] } } | null
  if (cr) {
    reached = true
    for (const item of cr.message?.items ?? []) {
      const t = item.title?.[0]
      if (t && similarity(want, titleTokens(t)) >= 0.7) return { verdict: 'found', matched: t }
    }
  }

  return { verdict: reached ? 'not_found' : 'unverified', matched: null }
}

/**
 * Checks a bibliography for fabricated / non-existent references.
 *
 * Best-effort and bounded: at most `max` entries, `concurrency` at a time, each
 * with its own timeout, and a global wall-clock budget after which the rest are
 * left "unverified". Any entry the services could not answer for is "unverified",
 * never "fabricated".
 */
export async function bibliographyExistenceCheck(
  entries: BibEntry[],
  opts: ExistenceOptions = {},
  nowMs = 0,
): Promise<CheckResult> {
  const max = opts.max ?? 25
  const concurrency = opts.concurrency ?? 4
  const timeoutMs = opts.timeoutMs ?? 8000
  const budgetMs = opts.budgetMs ?? 45000
  const fetchImpl = opts.fetchImpl ?? fetch

  const withTitle = entries.filter((e) => e.title)
  const queue = withTitle.slice(0, max)
  const skipped = withTitle.length - queue.length

  const results = new Map<string, { verdict: Verdict; matched: string | null }>()
  const start = nowMs || elapsedBase()
  let index = 0
  let outOfBudget = false

  async function worker() {
    for (;;) {
      const i = index++
      if (i >= queue.length) return
      if (elapsedBase() - start > budgetMs) {
        outOfBudget = true
        return
      }
      results.set(queue[i].key, await verifyEntry(queue[i], fetchImpl, timeoutMs))
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker))

  const verdicts = [...results.values()]
  const notFound = queue.filter((e) => results.get(e.key)?.verdict === 'not_found')
  const found = verdicts.filter((v) => v.verdict === 'found').length
  const anyReached = verdicts.some((v) => v.verdict !== 'unverified')

  const notes: string[] = []
  if (skipped > 0) notes.push(`${skipped} further entr${skipped === 1 ? 'y was' : 'ies were'} not checked (per-run cap ${max}).`)
  if (outOfBudget) notes.push('Some lookups were skipped after the time budget was reached.')
  const uncheckable = entries.length - withTitle.length
  if (uncheckable > 0) notes.push(`${uncheckable} entr${uncheckable === 1 ? 'y has' : 'ies have'} no title to look up.`)

  if (!anyReached) {
    return {
      rule: 'bibliography_existence',
      status: 'warn',
      detail: `Could not reach OpenAlex or Crossref, so none of the ${queue.length} reference(s) could be verified for existence. ${notes.join(' ')}`.trim(),
      suggestion: 'Existence could not be checked automatically; verify the references by hand, or re-run later.',
    }
  }

  const remainingUnverified = queue.length - found - notFound.length
  return {
    rule: 'bibliography_existence',
    status: notFound.length ? 'fail' : remainingUnverified ? 'warn' : 'pass',
    detail: `Checked ${queue.length} reference(s) against OpenAlex/Crossref: ${found} found, ${notFound.length} with no match, ${remainingUnverified} unverified. ${notes.join(' ')}`.trim(),
    suggestion: notFound.length
      ? `No scholarly record matched ${notFound.length} reference(s): ${notFound
          .slice(0, 6)
          .map((e) => e.key)
          .join(', ')}. Confirm these are real and correctly titled — a fabricated or mistitled reference is a serious integrity problem.`
      : remainingUnverified
        ? 'Some references could not be matched automatically; a manual check is worthwhile.'
        : 'Every checked reference matched a real scholarly record.',
    evidence: notFound.length ? notFound.map((e) => `${e.key}: ${e.title}`).join('\n') : undefined,
  }
}

/**
 * Monotonic-ish clock. `Date.now()` is unavailable in some sandboxes; fall back to
 * performance.now() where present so the wall-clock budget still advances.
 */
function elapsedBase(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') return performance.now()
  return Date.now()
}

/** True when the manuscript points at a .bib that was not provided. */
export function bibliographyIsExternalOnly(m: ParsedManuscript): boolean {
  return m.format === 'latex' && hasExternalBibliography(m.raw)
}
