// =====================================================================
// "analyst" Edge Function: Claude reads the library and writes analysis.
//
// kinds:  ask | insights | connections | timeline   (from the website, signed-in members)
//         monthly                                    (from the Supabase monthly schedule)
//
// Secrets (Supabase > Edge Functions > Secrets):
//   ANTHROPIC_API_KEY   required
//   CRON_SECRET         optional (else read from the server-only app_secrets table)
//   LIBRARY_MODEL       optional, default claude-sonnet-5-5
//   LIBRARY_DEEP_MODEL  optional, default claude-opus-5-5
//   LIBRARY_FAST_MODEL  optional, default claude-haiku-5-5 (search keyword expansion)
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase automatically.
// =====================================================================
import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANTHROPIC_API_KEY = Deno.env.get("ANTHROPIC_API_KEY") ?? "";
const CRON_SECRET = Deno.env.get("CRON_SECRET") ?? "";
const MODEL = Deno.env.get("LIBRARY_MODEL") ?? "claude-sonnet-5-5";
const DEEP_MODEL = Deno.env.get("LIBRARY_DEEP_MODEL") ?? "claude-opus-5-5";
const FAST_MODEL = Deno.env.get("LIBRARY_FAST_MODEL") ?? "claude-haiku-5-5";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

type Kind = "ask" | "insights" | "connections" | "timeline" | "monthly";
type Filters = { doc_type?: string[]; subject?: string[]; source_kind?: string[]; doc_ids?: number[] };
type Source = {
  sid: string; chunk_id: number; doc_id: number; title: string; page: number | null;
  doc_type: string; subject: string; published: string | null; modified: string | null;
  url: string | null; text: string;
};

const admin = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

// ------------------------------------------------------------------ prompts
const BASE_RULES = `You are the senior research analyst of a family office and its investment platform.
You work ONLY from the numbered library sources supplied ([S1], [S2] ...), which are the team's curated
reports, studies, e-mails, web pages and notes.

Rules:
- Cite every factual statement with its source tag, e.g. [S3] or [S1][S4]. Never invent figures, names or dates.
- Keep three things visibly separate: **Facts** (sourced), **Analysis** (your reasoning from the facts) and
  **Projections / hypotheses** (forward-looking, always labelled, with the assumptions and a confidence level: High / Medium / Low).
- Note how old each key data point is (use the source's year where visible) and flag stale data.
- Point out contradictions between sources, weak evidence, single-source claims and blind spots.
- Expand every acronym on first use with a short explanation, e.g. "ADR (Average Daily Rate: room revenue / rooms sold)".
- Show formulas when you compute anything (e.g. RevPAR = Occupancy x ADR).
- Lead with the key takeaways. Executive, institutional-grade tone. Concise. Use Markdown headings, bullets and tables.
- End with "Gaps & next steps": what the library does not cover and which outside research or analytical framework would close the gap.`;

const KIND_PROMPTS: Record<Kind, string> = {
  ask: `Task: answer the user's question.
Structure: 1) Key takeaway (2-3 lines) 2) Evidence by source 3) Implications for the business 4) Gaps & next steps.`,

  insights: `Task: extract business insights and investment opportunities on the user's topic.
Structure:
1. Key takeaways (3-5 bullets)
2. Opportunities: for each: thesis, why now, evidence [S#], indicative size or economics if the sources give it, fit with the organisation's business lines
3. Risks & mitigants (table: risk | likelihood | impact | mitigant)
4. Leading indicators to monitor
5. Suggested frameworks to deepen the work (e.g. PESTEL, Porter's Five Forces, TAM/SAM/SOM, scenario analysis): one line each on why it fits
6. Gaps & next steps`,

  connections: `Task: find connections across the sources on the user's topic: shared themes, cause-and-effect links,
contradictions and non-obvious links between documents from different sectors or countries.
Structure:
1. Key takeaways
2. Connection map (table: Source(s) | Source(s) | Link | So what for investment)
3. Themes that recur across 3+ sources
4. Contradictions and how to resolve them
5. Hypotheses worth testing (labelled, with confidence)
6. Gaps & next steps`,

  timeline: `Task: build a HYPOTHETICAL investment timeline for the opportunity the user describes, grounded in the sources.
Structure:
1. Key takeaways (incl. headline time-to-stabilisation and the critical path)
2. Phase plan (table: Phase | Indicative duration | Key milestones | Go/no-go gate | Evidence or assumption).
   Typical phases: sourcing & screening, due diligence, structuring & financing, approvals/licensing,
   development/construction or set-up, opening/launch, ramp-up, stabilisation, exit or hold.
   Mark every duration as sourced [S#] or as an assumption.
3. Scenarios: Base / Upside / Downside: timing, triggers, what changes in the economics
4. Dependencies and critical risks to the schedule
5. Key assumptions to validate first
6. Gaps & next steps
State clearly at the top that this is a hypothetical planning timeline, not a forecast.`,

  monthly: `Task: write the "Monthly library intelligence note".
The NEW sources are the documents added to the library this month; the RELATED sources are older library documents connected to them.
Structure:
1. Key takeaways of the month (3-5 bullets)
2. What's new: one line per new source: what it says and why it matters [S#]
3. Connections to the existing library and what they change in our view
4. Opportunities & risks spotted (with confidence)
5. Watch list for next month (indicators, events, data to collect)
6. Suggested actions by business line
7. Gaps & next steps`,
};

// ------------------------------------------------------------------ Claude
async function claude(model: string, system: string, user: string, maxTokens: number) {
  if (!ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY is not set in the Edge Function secrets.");
  let lastErr = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({ model, max_tokens: maxTokens, system, messages: [{ role: "user", content: user }] }),
    });
    if (res.ok) {
      const data = await res.json();
      const text = (data.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
      return { text, usage: data.usage ?? {}, model: data.model ?? model };
    }
    lastErr = `${res.status} ${(await res.text()).slice(0, 400)}`;
    if (![429, 500, 502, 503, 529].includes(res.status)) break;   // only retry overload / rate limit
    await new Promise((r) => setTimeout(r, 1500 * (attempt + 1) ** 2));
  }
  throw new Error(`Claude API error: ${lastErr}`);
}

// Ask a small model for English + French search keywords (helps a keyword index find the right passages)
async function expandKeywords(question: string): Promise<string[]> {
  const base = question.split(/[^\p{L}\p{N}'-]+/u).filter((w) => w.length > 2);
  try {
    const { text } = await claude(
      FAST_MODEL,
      "You turn research questions into search keywords for a bilingual (English/French) full-text index of business documents. " +
        'Reply with JSON only: {"keywords": ["..."]}. 8-16 short keywords or 2-word phrases, include French equivalents, ' +
        "synonyms, country/city names and sector terms. No explanations.",
      question,
      300,
    );
    const m = text.match(/\{[\s\S]*\}/);
    const kw: string[] = m ? JSON.parse(m[0]).keywords ?? [] : [];
    return [...new Set([...kw, ...base])].slice(0, 24);
  } catch {
    return base;
  }
}

// ------------------------------------------------------------------ retrieval
async function retrieve(terms: string[], filters: Filters, k: number, perDoc: number, exclude?: number[]) {
  const { data, error } = await admin.rpc("search_chunks", {
    q: terms.join(" "),
    mode: "or",
    max_results: k,
    per_doc: perDoc,
    f_doc_type: filters.doc_type?.length ? filters.doc_type : null,
    f_subject: filters.subject?.length ? filters.subject : null,
    f_source_kind: filters.source_kind?.length ? filters.source_kind : null,
    f_doc_ids: filters.doc_ids?.length ? filters.doc_ids : null,
    f_exclude_ids: exclude?.length ? exclude : null,
  });
  if (error) throw new Error(`search failed: ${error.message}`);
  return (data ?? []) as any[];
}

function toSources(rows: any[], start = 1): Source[] {
  return rows.map((r, i) => ({
    sid: `S${start + i}`, chunk_id: r.chunk_id ?? r.id, doc_id: r.doc_id, title: r.title, page: r.page,
    doc_type: r.doc_type, subject: r.subject, published: r.published, modified: r.modified,
    url: r.url, text: r.text,
  }));
}

function sourceBlock(sources: Source[], label = "") {
  return sources.map((s) =>
    `[${s.sid}] ${label}${s.title} | ${s.doc_type} | ${s.subject} | ` +
    `${s.published ? "published " + s.published : s.modified ? "file dated " + s.modified : "date n/a"} | ` +
    `page ${s.page ?? "n/a"}\n${s.text}`
  ).join("\n\n---\n\n");
}

async function orgContext() {
  const { data } = await admin.from("app_settings").select("value").eq("key", "org_context").maybeSingle();
  return data?.value ? `\n\nOrganisation context (use it to judge fit and relevance):\n${data.value}` : "";
}

// ------------------------------------------------------------------ monthly report
async function buildMonthly() {
  const end = new Date();
  const start = new Date(end); start.setMonth(start.getMonth() - 1);
  const { data: newDocs, error } = await admin.from("docs")
    .select("id,title,doc_type,subject,published,modified,url")
    .gte("first_seen_at", start.toISOString())
    .order("first_seen_at", { ascending: false })
    .limit(25);
  if (error) throw new Error(error.message);
  if (!newDocs?.length) {
    return { question: "Monthly note: no new sources this month", sources: [] as Source[], userPrompt: "" };
  }
  const ids = newDocs.map((d) => d.id);
  // first passages of each new document = its summary
  const { data: firstChunks } = await admin.from("chunks")
    .select("id,doc_id,page,seq,text").in("doc_id", ids).lte("seq", 1).order("seq");
  const byId = new Map(newDocs.map((d) => [d.id, d]));
  const newRows = (firstChunks ?? []).map((c) => ({ ...byId.get(c.doc_id), ...c, chunk_id: c.id }));
  const newSources = toSources(newRows);
  // related older passages, found with keywords drawn from the new titles
  const terms = await expandKeywords(newDocs.map((d) => d.title).join("; "));
  const related = toSources(await retrieve(terms, {}, 20, 2, ids), newSources.length + 1);
  const monthName = start.toLocaleString("en-GB", { month: "long", year: "numeric" });
  const userPrompt =
    `Period: ${start.toISOString().slice(0, 10)} to ${end.toISOString().slice(0, 10)}\n\n` +
    `NEW SOURCES (${newDocs.length} documents):\n\n${sourceBlock(newSources, "NEW: ")}\n\n` +
    `RELATED OLDER SOURCES:\n\n${sourceBlock(related)}`;
  return { question: `Monthly library intelligence note: ${monthName}`, sources: [...newSources, ...related], userPrompt };
}

// ------------------------------------------------------------------ handler
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  let body: any;
  try { body = await req.json(); } catch { return json({ error: "invalid JSON body" }, 400); }
  const kind: Kind = body.kind ?? "ask";
  if (!(kind in KIND_PROMPTS)) return json({ error: `unknown kind ${kind}` }, 400);

  // ---- who is calling?
  let caller = "";
  const cronHeader = req.headers.get("x-cron-secret") ?? "";
  if (kind === "monthly") {
    const expected = CRON_SECRET || await storedCronSecret();
    if (!expected || cronHeader !== expected) {
      // admins may also trigger it by hand from the website
      const email = await memberEmail(req, true);
      if (!email) return json({ error: "not allowed" }, 403);
      caller = email;
    } else caller = "scheduled";
  } else {
    const email = await memberEmail(req, false);
    if (!email) return json({ error: "Sign in with an approved e-mail to use the analyst." }, 403);
    caller = email;
  }

  try {
    const deep = body.depth === "deep";
    const model = deep ? DEEP_MODEL : MODEL;
    let question: string, sources: Source[], userPrompt: string;

    if (kind === "monthly") {
      ({ question, sources, userPrompt } = await buildMonthly());
      if (!sources.length) {
        const answer = "_No new sources were added to the library this month._";
        await admin.from("insights").insert({ kind, question, answer_md: answer, sources: [], model: "none", created_by: caller });
        return json({ answer, sources: [], model: "none" });
      }
    } else {
      question = String(body.question ?? "").trim();
      if (question.length < 3) return json({ error: "Please type a question or topic." }, 400);
      if (question.length > 4000) return json({ error: "Question too long (4,000 characters max)." }, 400);
      const filters: Filters = body.filters ?? {};
      const terms = await expandKeywords(question);
      const k = kind === "ask" ? (deep ? 24 : 14) : (deep ? 40 : 26);
      const perDoc = kind === "connections" ? 2 : 3;
      sources = toSources(await retrieve(terms, filters, k, perDoc));
      if (!sources.length) {
        return json({ answer: "No matching passages in the library for this topic. Try other words or remove filters.", sources: [], model: "none" });
      }
      userPrompt = `Request: ${question}\n\nSearch keywords used: ${terms.join(", ")}\n\nSOURCES:\n\n${sourceBlock(sources)}`;
    }

    const system = `${BASE_RULES}\n\n${KIND_PROMPTS[kind]}${await orgContext()}`;
    const out = await claude(model, system, userPrompt, deep ? 6000 : 3500);
    const meta = sources.map(({ text, ...m }) => m);   // store references, not the full text

    const { data: saved } = await admin.from("insights").insert({
      kind, question, answer_md: out.text, sources: meta, model: out.model, created_by: caller,
      input_tokens: out.usage.input_tokens ?? null, output_tokens: out.usage.output_tokens ?? null,
    }).select("id").single();

    return json({ id: saved?.id, answer: out.text, sources: meta, model: out.model, usage: out.usage });
  } catch (e) {
    return json({ error: String((e as Error).message ?? e) }, 502);
  }
});

// Monthly-job password kept in a table nobody but the server can read (RLS on, no policies).
async function storedCronSecret(): Promise<string> {
  const { data } = await admin.from("app_secrets").select("value").eq("key", "cron_secret").maybeSingle();
  return data?.value ?? "";
}

// Returns the caller's e-mail if they are signed in AND on the access list (and an admin when required).
async function memberEmail(req: Request, needAdmin: boolean): Promise<string | null> {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const { data, error } = await admin.auth.getUser(token);
  const email = data?.user?.email?.toLowerCase();
  if (error || !email) return null;
  const { data: row } = await admin.from("allowed_users").select("role").eq("email", email).maybeSingle();
  if (!row) return null;
  if (needAdmin && row.role !== "admin") return null;
  return email;
}
