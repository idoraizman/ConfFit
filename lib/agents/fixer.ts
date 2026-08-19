import { applyEdits } from '../mechanical'
import { parseManuscript, sectionDigests, sectionProse } from '../manuscript'
import { MODULES } from '../modules'
import type { Tracer } from '../trace'
import type { Edit, FormatReport, FramingReport, ParsedManuscript } from '../types'

/**
 * UnifiedFixer — one pass, one LLM call, one revised manuscript.
 *
 * The framing report and the format report are applied together so the author
 * gets a single coherent revision rather than two conflicting ones.
 *
 * Whole-document coverage: when a framing pass ran, the fixer reads the prose of
 * every section and may rewrite any of them for clarity and venue fit — not just
 * the title, abstract and introduction opening. It still returns targeted edits
 * (a full new body per section it chooses to touch), and code splices them in, so
 * sections it leaves alone come through byte-identical and the call stays bounded.
 */

/** Ceiling on sections rewritten in one pass — keeps output (and cost) bounded. */
const MAX_SECTION_EDITS = 12

const FIXER_SYSTEM = `You are UnifiedFixer. You apply a framing report and a format report to one manuscript in a single pass, and you improve the writing throughout the whole document — not only its opening.
Return a JSON object only:
{"edits":[{"target":"<target>","action":"replace"|"insert"|"delete","new_text":"<full text for that target>","reason":"<short>"}],
 "summary":"<2-3 sentences describing what you changed across the paper and why>"}

Valid targets:
- "title"                — replace the paper title
- "abstract"             — replace the whole abstract
- "intro_opening"        — replace the FIRST PARAGRAPH of the introduction only
- "section:<Name>"       — action "replace" to rewrite that section's body (use a section name
                           EXACTLY as it appears in the SECTIONS list you are given); action
                           "insert" to add a section the paper is missing (for example
                           "section:Limitations"); action "delete" to remove one.
Any other target is discarded.

The whole-document pass:
- You are given the prose of every section. Read each one and rewrite the ones whose writing can be made clearer, tighter, or better aligned with what the venue rewards (per the framing report): fix weak topic sentences, vague or hedged claims, redundancy, and poor flow.
- Only emit an edit where you are genuinely changing the text; leave a section that already reads well untouched. Do not rewrite more than ${MAX_SECTION_EDITS} sections — spend the edits on the ones that most need them.
- new_text is the COMPLETE new body for that target, in the manuscript's own voice, using only claims the paper already makes. Never invent results, citations, or numbers, and never drop a result, citation or equation the section already contains.
- For "section:<Name>", new_text is the section BODY only. Do not repeat the heading — code writes it.
- Reconcile the two reports: if the framing report rewrites the abstract and the format report says the abstract is over the word limit, emit one abstract edit that satisfies both.
- Mechanical fixes (anonymisation, removed acknowledgements, template setup) have already been applied by code; do not redo them.`

export interface FixerInput {
  tracer: Tracer
  /** Manuscript text after the mechanical fixes. */
  text: string
  original: ParsedManuscript
  framing: FramingReport | null
  format: FormatReport | null
}

export interface FixerOutput {
  fixed: string
  summary: string
  applied: string[]
  skipped: string[]
  /** True when nothing needed judgement, so no LLM call was made. */
  skippedCall: boolean
}

export async function runUnifiedFixer(input: FixerInput): Promise<FixerOutput> {
  const { tracer, text, framing, format } = input

  // Which format findings actually need judgement? Everything mechanical has
  // already been handled in code.
  const judgementRules = new Set(['abstract_length', 'abstract', 'page_limit', 'required_sections'])
  const needsJudgement =
    format?.checklist.filter((c) => (c.status === 'fail' || c.status === 'warn') && judgementRules.has(c.rule)) ?? []

  const mechanicalOnly = format?.mechanical_fixes ?? []

  if (!framing && !needsJudgement.length) {
    tracer.addDeterministic(
      MODULES.FIXER,
      {
        system: 'Apply the framing and format reports to the manuscript in one pass.',
        user: 'No framing report and no findings that need judgement.',
      },
      {
        edits: [],
        summary: mechanicalOnly.length
          ? 'Only mechanical fixes were required; they were applied in code without a model call.'
          : 'The manuscript already complies; no revision was needed.',
        mechanical_fixes: mechanicalOnly,
      },
    )
    return {
      fixed: text,
      summary: mechanicalOnly.length
        ? 'Applied mechanical fixes only.'
        : 'No changes were needed.',
      applied: mechanicalOnly,
      skipped: [],
      skippedCall: true,
    }
  }

  const current = parseManuscript(text)
  const introProse = sectionProse(current, 'Introduction')

  // Whole-document pass runs only when a framing report is in play; a format-only
  // run keeps to the specific spans its findings name and spends nothing reading
  // the rest of the paper.
  const READ_LIMIT = 16
  const digests = framing ? sectionDigests(current) : []
  const shown = digests.slice(0, READ_LIMIT)
  if (digests.length > shown.length) {
    console.warn(`[fixer] ${digests.length} body sections; sent the first ${shown.length} to the whole-document pass`)
  }
  const sectionsBlock = shown.length
    ? shown.map((s) => `### section:${s.name}\n${s.prose}`).join('\n\n')
    : null

  const user = [
    current.format === 'latex'
      ? 'SOURCE FORMAT: LaTeX. Every new_text must be valid LaTeX that compiles in place — keep \\cite{...}, \\ref{...} and math intact, and do not introduce markdown.'
      : 'SOURCE FORMAT: plain text.',
    `--- CURRENT TEXT OF THE SPANS YOU MAY EDIT ---`,
    `title: ${current.title ?? '(none)'}`,
    `abstract: ${current.abstract ?? '(none)'}`,
    introProse ? `intro_opening: ${introProse.split(/\n\s*\n/)[0]?.trim().slice(0, 1200)}` : null,
    sectionsBlock
      ? `--- SECTIONS (full prose — rewrite any that needs it with a "section:<Name>" replace, using the name after "section:") ---\n${sectionsBlock}`
      : `sections currently present: ${current.sections.map((s) => s.name).join(', ') || '(unstructured text)'}`,
    framing
      ? `--- FRAMING REPORT (${framing.venue}) ---\n${JSON.stringify({
          angle: framing.proposal.angle,
          foreground: framing.proposal.foreground,
          background: framing.proposal.background,
          suggested_title: framing.proposal.suggested_title,
          suggested_abstract: framing.proposal.suggested_abstract,
          intro_opening: framing.proposal.intro_opening,
          critic_cons: framing.critique.cons,
          unsupported_claims_to_avoid: framing.critique.unsupported_claims,
        })}`
      : null,
    needsJudgement.length
      ? `--- FORMAT FINDINGS NEEDING JUDGEMENT ---\n${needsJudgement
          .map((c) => `- ${c.rule} [${c.status}]: ${c.detail} → ${c.suggestion}`)
          .join('\n')}`
      : null,
    mechanicalOnly.length ? `--- ALREADY APPLIED IN CODE (do not repeat) ---\n${mechanicalOnly.join('\n')}` : null,
  ]
    .filter(Boolean)
    .join('\n\n')

  const result = await tracer.callJson<{ edits?: Edit[]; summary?: string }>(MODULES.FIXER, {
    system: FIXER_SYSTEM,
    // Room for several full section bodies in the whole-document pass; a format-
    // only run returns far less but the ceiling does no harm.
    maxTokens: framing ? 4000 : 1400,
    user,
    mock: {
      edits: framing
        ? [
            {
              target: 'title',
              action: 'replace',
              new_text: framing.proposal.suggested_title,
              reason: '(mock) apply framing',
            },
          ]
        : [],
      summary: '(mock) unified fix',
    },
  })

  const edits = (result.edits ?? []).filter(
    (e): e is Edit =>
      Boolean(e) &&
      typeof e.target === 'string' &&
      (e.action === 'replace' || e.action === 'delete' || e.action === 'insert') &&
      typeof e.new_text === 'string',
  )

  // Enforce the whole-document cap in code, not just in the prompt: keep every
  // structural edit (title/abstract/intro, section insert/delete) and the first
  // MAX_SECTION_EDITS section rewrites, so a model that ignores the instruction
  // still cannot balloon the revision.
  const capped: Edit[] = []
  let sectionReplaces = 0
  for (const e of edits) {
    if (e.action === 'replace' && /^section:/i.test(e.target.trim())) {
      if (sectionReplaces >= MAX_SECTION_EDITS) continue
      sectionReplaces++
    }
    capped.push(e)
  }

  const spliced = applyEdits(text, capped)

  return {
    fixed: spliced.text,
    summary: typeof result.summary === 'string' ? result.summary : '',
    applied: [...mechanicalOnly, ...spliced.applied],
    skipped: spliced.skipped,
    skippedCall: false,
  }
}
