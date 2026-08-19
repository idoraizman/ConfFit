# ConfFit - Agentic System for Academic Conference Submission

An author-facing agent that adapts a research paper to a target academic conference: it
re-frames the contribution for that venue and checks the manuscript against the venue's
submission rules, then returns **one revised manuscript** that applies both.

Course project · Itay Krausz, Ido Raizman, Roi Teichman

- **Live app:** https://conffit.vercel.app
- **Repository:** https://github.com/idoraizman/ConfFit
- **Architecture diagram:** https://conffit.vercel.app/api/model_architecture

---

## The problem

The same core research goes to many venues. Each rejection cycle burns weeks on
re-positioning rather than science, because every venue has (a) a different focus and a
different sense of what a good paper looks like, and (b) different formatting rules -
template, citation style, page limits, double-blind anonymity.

ConfFit does both passes in one run, grounded in the venue's own Call-for-Papers.

## Architecture

A thin **Supervisor** coordinating one Reflection worker and two ReAct workers.

```
POST /api/execute { prompt, files? }
        │
   Supervisor ──────────── route · monitor · merge          (1 LLM call)
        │ dispatch
   ConferenceProfiler ──── ReAct + RAG over the CFP          (0 calls when cached)
        │                  ├─ cache HIT  → straight to the workers
        │ cache MISS       └─ cache MISS → HUMAN-IN-THE-LOOP GATES
        │                                  1. ask for the source (link · files · text)
        │                                  2. ask before saving what was read
        ├──────────────────────────────┐
   FramingAgent                   FormatComplianceAgent
   Reflection: Generate →         ReAct over a deterministic core
   FramingReflect → repeat N≤2    rules_lookup only when a rule is ambiguous
        │ framing report               │ format report
        └──────────────┬───────────────┘
              UnifiedFixer ──────────── both reports, one pass, targeted edits
                     │
              Supervisor: merge ─────── response + steps[]
```

`Supervisor · ConferenceProfiler · FramingAgent · FramingReflect · FormatComplianceAgent ·
UnifiedFixer` - these six names are declared once in [`lib/modules.ts`](lib/modules.ts) and
consumed by the diagram renderer, `/api/agent_info` and every `steps` entry, so the three
surfaces cannot drift apart. `scripts/render_architecture.py` fails the render if a box
label and `lib/modules.ts` disagree.

### Why this shape

| Rejected as top level | Why not |
| --- | --- |
| A single flat ReAct loop | Mixes writing, rule checks and tool use; every step logs under one module, so the trace says nothing. |
| Plan-and-Execute | Its strength is re-planning one evolving task. Here the two tasks are known up front, so a planner is pure overhead. |

**Chosen: Supervisor.** It makes one runtime routing decision (which venue, which workers)
and one merge - that runtime choice is what makes this an agent rather than a fixed
pipeline. Framing uses **Reflection** because re-positioning is a judgement task with no
single right answer; format uses **ReAct** because rule checking is mostly deterministic and
only needs a tool when a rule is genuinely unclear.

## Cost discipline

The project budget is $13 total, so the design spends tokens only where judgement is
required:

- **Parsing is code, not tokens.** Splitting the manuscript into sections, counting words,
  detecting citation style, and scanning for anonymity leaks all run in `lib/manuscript.ts`
  and `lib/checks.ts`.
- **A cached venue costs nothing.** `ConferenceProfiler` returns a cached profile with zero
  LLM calls. Eight major venues ship pre-seeded - but only for the edition their rules were
  read from (see below), so the free path is a hit rather than a guess.
- **The router never sees the manuscript.** `parsePrompt` extracts the template fields in
  code and hands the routing call a short header.
- **Each worker gets only its slice.** `FramingAgent` sees the title, abstract, contributions
  and introduction opening - never the whole paper. `UnifiedFixer` sees only the spans it may
  edit and returns targeted edits, which code splices in.
- **Calls are skipped when they would say nothing.** `FormatComplianceAgent` makes no LLM call
  at all if every rule passes and none is ambiguous; the reflection critic is not re-run when
  no further revision is affordable.
- **Structure recovery is a fallback, not a pass.** Asking the model to read the manuscript's
  shape on every run would cost ~10k prompt tokens and, worse, make a *checking* tool
  non-deterministic - the same paper could report a different page count twice. Code parses
  LaTeX, markdown and numbered headings; the model is only asked when that finds nothing, and
  it returns verbatim anchors that code locates, so edit offsets stay exact.
- **The reflection loop is capped** at N ≤ 2 in code, not by prompt instruction.
- **Citation conversion is deterministic.** Choosing `\citet` vs `\citep` was tried as a
  model call and measured: it misread the common "named system, then citation" pattern often
  enough to emit ungrammatical text (`Marble Cheng et al. (2025) performs ...`). A rule that
  claims `\citet` only on two high-precision signals - the citation opens the clause and is
  followed by a verb, or it follows a construction needing a noun - is both safer and free.

Measured on the committed `/api/agent_info` traces: a `both` run on a cached venue is **7 LLM
calls**, a `format`-only run is **3**, the first turn for an unknown venue is **1** (the routing
call, then the gate), reading a source the author supplied and running both workers is **8**, and
answering the save gate is **0**. The worst case is a link that needs two ReAct steps before its
rules are found, at **10**. Every response ends with the exact call and token count for that run.

## Human-in-the-loop RAG

Two gates, and ConfFit never crosses either one on its own: it does not choose the document
its rules come from, and it does not decide what to remember.

**Gate 1 - where the rules come from.** A venue that is not in the knowledge base stops the
run. `/api/execute` returns a normal `status:"ok"` whose `response` asks for the source, and
the trace shows `ConferenceProfiler` reporting `cache_hit: false`, `searched_the_web: false`,
`wrote_to_knowledge_base: false`. The author answers with any of:

| Reply | What happens |
| --- | --- |
| a link | Fetched and read. HTML or PDF - the text layer of a PDF is extracted server-side. |
| attached files | Up to 5 PDFs or text files, 3 MB total, sent as `files: [{name, data}]` (base64). |
| pasted text | Used verbatim. Nothing is fetched at all. |
| `yes` | Only when the author gave a URL as the venue; reads that. |
| `baseline` | Only when a built-in baseline exists for that family in another edition - see below. |

Earlier versions searched the web here and offered what they found. That was removed after
measuring it against the deployed app rather than a laptop: DuckDuckGo - which does return the
right page - is blocked from Vercel's IPs, and Bing's RSS view, the only endpoint that answers
there, entity-matches instead of searching. It returned genealogy forums and a supermarket for
"SIGGRAPH 2027 author guidelines", pizza delivery for a Eurographics query, and on a good day
the *parent* conference's rules for a sub-conference - plausible, authoritative-looking and
wrong. A wrong page produces a confident profile, and no amount of ranking fixes a search that
cannot reach the web. The author knows which document governs their submission; asking costs
one turn and is always right.

**Gate 2 - whether to remember it.** The rules are read, used for that run, and shown in the
report. Only then does the answer ask whether to keep them, so the decision is made against
visible consequences rather than a promise. Until the author says yes, nothing has been
written: the extracted profile and its source text wait in the pending row, which is why
answering costs **zero LLM calls** - saving writes exactly what was displayed, and it cannot
come back different the second time.

`yes` stores the profile and indexes its passages for retrieval; `no` leaves the knowledge base
untouched and the venue is asked about again next time. Both answers are recognised in code.

The `web_search` tool still exists in the catalogue and the ReAct loop may reach for it *after*
the author has named a source, when the page they gave turns out not to state a rule. It is
told to prefer the guide-looking links harvested from that page, because those come from the
venue itself. What was removed is search choosing the source in the first place.

**Baselines are edition-scoped.** Eight venue families ship with built-in rules, each stamped
with the edition it was read from - currently 2026. Asking about ICML 2026 is answered from
that baseline for free; asking about ICML **2027** is not, because page limits and anonymity
policies change between editions and answering the 2027 request with 2026's rules under the
2027 name is exactly the confident-but-wrong failure the gates exist to prevent. So an
uncovered year reaches gate 1, which offers the baseline as one of the choices:

```
- yes - read <the link you gave with the venue>
- baseline - use the built-in ICML rules from 2026 as they stand, and I will say so
- attach the guidelines, or paste them in
```

Answering `baseline` costs nothing, states in the report which edition the rules came from, and
still goes through gate 2 before anything is stored.

Two rules make the readings trustworthy rather than merely present:

- **A source that states no rule is not a profile.** If nothing resolves - no page limit,
  anonymity policy, template, citation style, abstract limit or required section - the read is
  reported as failed and gate 1 stays open. Caching a profile whose every field is unknown
  would serve it from the cache forever with no gate left to correct it.
- **Long sources are filtered, not truncated.** One five-page formatting-instructions PDF
  already exceeds the synthesis budget, and the author may attach several files. Passages are
  scored against the vocabulary rules are written in and the highest-scoring ones are kept in
  order, so a page limit stated in the last file still lands. Slicing the concatenation would
  drop it silently and produce a confident profile with a hole in it.

## API

| Endpoint | Purpose |
| --- | --- |
| `GET /` | The web UI. No authentication of any kind. |
| `GET /api/team_info` | Team and student details. |
| `GET /api/agent_info` | Description, purpose, prompt template, and worked examples with their full `steps` traces (captured from real runs and committed, so hitting this endpoint costs nothing). |
| `GET /api/model_architecture` | The architecture diagram as `image/png`. |
| `POST /api/execute` | `{ "prompt": "…" }` → `{ status, error, response, steps }`. Optionally accepts `session_id` for follow-ups and `files` (base64 guideline attachments answering gate 1). |

### Prompt template

```
Target conference: <venue name or CFP URL, e.g. "ICLR 2026">
Task: <framing | format | both>
Paper: <paste the manuscript text, or title + abstract + contributions + section headings>
Notes: <optional, e.g. "rejected from NeurIPS for being too applied">
```

Free-form prompts work too - the Supervisor's routing call fills in whatever the template
does not.

### Input formats

**ConfFit is built for LaTeX.** Paste your `.tex` source, or drop a `.tex` file onto the composer
in the web UI (the browser reads it and fills the `Paper:` field - the API contract stays
`{"prompt": "..."}`). Markdown and plain text are also accepted, but the format checks -
preamble, citation commands, anonymity surgery - are most precise on `.tex`.

| Input | Handling |
| --- | --- |
| **LaTeX source** | Preamble checked against the venue template (style package, `\bibliographystyle`, forbidden layout overrides, de-anonymising options) and fixed in place. Citation commands are converted to the venue's required style. Parsed natively: `\section`, `\subsection`, `\begin{abstract}`, `\title`, `\author`, `\thanks`, `\bibliographystyle` and `\cite`. Word counts exclude markup, maths and floats. The revision is returned as compilable LaTeX - macros, citations and equations survive untouched, anonymisation rewrites `\author{...}` in place, and a required section is inserted as `\section*{...}` before the bibliography. |
| **Markdown / plain text** | `#` headings, `1. Introduction`, and ALL-CAPS headings. |
| **Text copied out of a PDF** | Usually parses fine, since rendered headings survive the copy. If they do not, the Supervisor spends one call to recover the structure and says so in the response. |
| **PDF / .docx as the manuscript** | Not accepted. Programmatic extraction mangles two-column layouts badly enough to corrupt section parsing; copying the text out of a viewer gives much cleaner input. |
| **PDF as the venue's guidelines** | Accepted, and often the only form the rules exist in. Attach it at gate 1 and the text layer is extracted server-side; a scanned PDF is reported as having no text rather than as empty. Column mangling matters far less here, since what is read is prose about page limits rather than a structure to parse. |

**Bibliography checking is opt-in by attaching the `.bib`.** A `.tex` on its own is checked for
everything except its reference list - `\bibliography{references}` points at a file the agent
cannot open, and the format report says so. Attach the `.bib` too (the composer has a dedicated
**Attach .bib…** button, or drop the file on the panel) and ConfFit also checks the bibliography:

- **Consistency** (deterministic, free): every `\cite{key}` resolves to a BibTeX entry and every
  entry is cited; no duplicate keys; each entry has a title, author and year.
- **Existence** (best-effort, over the network): each reference is looked up in OpenAlex (Crossref
  as fallback) to flag fabricated or non-existent papers. A reference the services cannot be
  reached for is reported as *unverified*, never as fabricated.

## Running locally

```bash
npm install
cp .env.example .env          # fill in LLMOD_API_KEY at minimum
npm run dev                   # http://localhost:3000
```

Without any credentials the app still runs in development: `MOCK_LLM` engages automatically
when `LLMOD_API_KEY` is empty, Supabase falls back to an in-process store, and Pinecone falls
back to an in-process cosine search. That is enough to exercise every code path for free. In
production a missing key is an error instead - serving mock text from the deployed app would
look like a working agent.

### Tests

```bash
npm test                                   # contract test against localhost:3000
npm run test:live                          # …plus full agent runs and both gates
node scripts/smoke-test.mjs https://… --live   # against the deployed app
```

The contract test asserts the exact response shapes the specification requires: the four
endpoints, the `status/error/response/steps` top-level keys, every `steps` entry's module
name against `lib/modules.ts`, both prompt-key spellings, the PNG magic bytes, and that the
GUI loads without an auth redirect.

`--live` adds the behaviour that is easy to break silently: a cached-venue run reaching every
module, a `format`-only run skipping `FramingAgent`, an unknown venue stopping at gate 1
without searching or writing, a seeded family in an uncovered year refusing to answer from the
baseline, an attached guidelines file answering the gate, the save gate offering to store what
it read while having written nothing, declining it writing nothing at zero token cost, and an
unreadable attachment saying so instead of complaining about a missing venue. 254 checks in
total against a mock-mode server; all of them are free except the two full runs.

### Regenerating the diagram

```bash
python3 -m venv .venv && .venv/bin/pip install Pillow
.venv/bin/python scripts/render_architecture.py
```

Writes `public/architecture.png` and the base64 module `lib/architecture-png.ts` that
`/api/model_architecture` serves. Bundling the bytes as a module rather than reading
`public/` at request time keeps the endpoint independent of the serverless bundle layout.

### Regenerating the `agent_info` examples

```bash
npm run dev                       # with a real LLMOD_API_KEY
node scripts/capture-examples.mjs
```

Captures five real runs - a cached-venue `both` run, a `format`-only run that shows routing
skipping `FramingAgent`, gate 1 for an unknown venue, gate 1 answered with pasted guidelines,
and gate 2 answered - into `lib/agent-examples.json`. It refuses to write mock output.

The last two use a deliberately fictional venue, because that example has to write a profile
and invented rules stored under a real venue's name would be read as fact by every later run.
Since it writes one, re-running needs that row cleared first; the script says so and prints the
`delete` statement when it detects a cache hit where it expected the gate.

## Deployment

Deployed on Vercel. All routes run on the Node.js runtime; `/api/execute` declares
`maxDuration = 300` to match the platform ceiling, though a real run finishes far inside it.

`next.config.ts` keeps the Pinecone SDK and pdf.js out of the bundle (`serverExternalPackages`)
and names `pdf.worker.mjs` in `outputFileTracingIncludes`. pdf.js loads that worker by path at
runtime, so nothing references it statically and file tracing leaves it out - which made every
guidelines upload fail on the deployed app while working locally, where `node_modules` is
simply present.

Environment variables to set in the Vercel project:

| Variable | Required | Notes |
| --- | --- | --- |
| `LLMOD_API_KEY` | yes | LLMod.ai key for the group. |
| `LLMOD_BASE_URL` | yes | OpenAI-compatible base that serves `/chat/completions` and `/embeddings`. |
| `LLM_TEXT_MODEL` | no | Defaults to `MB5R2CF-azure/gpt-5.4-mini`. |
| `LLM_EMBED_MODEL` | no | Defaults to `MB5R2CF-azure/text-embedding-3-small`. |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | no | Profile cache, pending approvals, run history. Falls back to memory. |
| `PINECONE_API_KEY`, `PINECONE_INDEX` | no | RAG store. Falls back to memory. Create the index with `npm run setup:pinecone`. |
| `TEAM_BATCH_ORDER`, `TEAM_EMAIL_*` | no | Override the values in `lib/team.ts` without a code change. |

Supabase schema: [`docs/supabase.sql`](docs/supabase.sql).

## Scope

Deliberately **out of scope**: plagiarism checking, and verifying that a citation supports the
claim it is attached to. When a `.bib` is provided ConfFit does check that each reference is
internally consistent and that it corresponds to a real paper (via OpenAlex/Crossref), but it does
not read the cited work to judge whether it says what the manuscript claims. ConfFit reads source
text, not a compiled PDF, so page counts are estimates from word count and the format report says
so on every run.

## Layout

```
app/
  page.tsx                 GUI - prompt, Run Agent, response, full steps trace
  api/{team_info,agent_info,model_architecture,execute}/route.ts
lib/
  modules.ts               the six module names - single source of truth
  agents/                  supervisor · profiler · framing · format · fixer · structure
  manuscript.ts            deterministic parsing and per-agent context slices
  checks.ts                deterministic rule checks
  bibliography.ts          BibTeX parsing, \cite<->entry consistency, existence lookups
  mechanical.ts            mechanical fixes and edit splicing
  guidelines.ts            PDF text extraction and rule-passage selection
  llm.ts                   LLMod.ai client (dialect fallback, retries, usage)
  trace.ts                 the steps[] recorder
  store/                   Supabase + Pinecone with in-memory fallbacks
  tools/                   MCP-style web_search · web_fetch · vector_search · rules_lookup
  seed/venues.ts           pre-seeded venue baselines and CFP corpus
scripts/
  render_architecture.py   diagram → PNG → base64 module
  capture-examples.mjs     records agent_info examples from real runs
  smoke-test.mjs           endpoint contract test
  setup-pinecone.mjs       creates the vector index
```
