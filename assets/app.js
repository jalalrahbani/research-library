/* =====================================================================================
 * Research Library: website behaviour (assets/app.js)
 *
 * READ ME FIRST
 * This is a "single-page app": one HTML page (index.html) whose screens are shown and hidden
 * by this script. There is no server code of our own: the browser talks directly to Supabase,
 * which is both the database (Postgres) and the sign-in service (Auth) and the file store.
 * Security does NOT depend on this file: Supabase's Row Level Security (RLS) rules only return
 * data to signed-in e-mails that are on the access list. This file can be read by anyone.
 *
 * HOW THE FILE IS ORGANISED (search for the "====" banners)
 *   1. Setup ............ libraries, Supabase client, small helpers, app state
 *   2. Sign-in .......... e-mail link login, access check, routing between screens
 *   3. Data loading ..... sources (docs) + taxonomy (aspect/region colours) + Overview numbers
 *   4. Filtering ........ the one pipeline every view uses: chips + custom rules + text search
 *   5. Library view ..... tiles grouped by aspect/region/type, and the timeline
 *   6. Custom filter .... the rule builder and saved presets
 *   7. Table view ....... sortable table
 *   8. Document drawer .. details, extracted text, open/download the original file
 *   9. AI analyst ....... calls the "analyst" Edge Function (needs the paid API key)
 *  10. Insights ......... archive of saved analyses
 *  11. Admin ............ access list, AI organisation context, monthly note
 *
 * KEY IDEAS
 *   - `state.docs` holds every source (one row of the `docs` table each), loaded once after sign-in.
 *     Filtering, grouping and sorting happen here in the browser: instant, no extra queries.
 *   - Text search is the exception: it asks Postgres (`search_chunks`) which passages match,
 *     then the Library keeps only the sources that have matches and shows the best snippet.
 * ===================================================================================== */

// ===================================================================================== 1. Setup
// Libraries are loaded from a CDN (no build step needed): Supabase client, Markdown renderer
// and DOMPurify (cleans HTML so analysis text can never inject scripts into the page).
import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";
import { marked } from "https://cdn.jsdelivr.net/npm/marked@15/+esm";
import DOMPurify from "https://cdn.jsdelivr.net/npm/dompurify@3/+esm";

const CFG = window.LIBRARY_CONFIG;                         // from assets/config.js
const sb = createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY);

/** Shortcuts: $ = first matching element, $$ = all matching elements (as an array). */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
/** Escape text before putting it inside HTML (prevents broken layout and script injection). */
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
/** localStorage can be unavailable (private browsing): never let that break the page. */
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } },
};

/** Everything the page knows at a given moment. */
const state = {
  user: null, isAdmin: false,
  docs: [], byId: new Map(),               // all sources, and a lookup by id
  taxonomy: { aspect: [], region: [] },    // labels + colours, from the `taxonomy` table
  filters: {
    aspects: new Set(), regions: new Set(),          // chip selections
    custom: { match: "all", rules: [] },             // custom filter rules
    text: null,                                      // { q, hits: Map(doc_id -> {rank, snippet, chunk}) }
  },
  view: store.get("rl.view", "tiles"),     // "tiles" | "timeline" (remembered per browser)
  groupBy: store.get("rl.groupBy", "aspects"),
  sortBy: store.get("rl.sortBy", "year_desc"),
  tableSort: { key: "title", dir: 1 },
  kind: "ask", focusDoc: null,
};

const KIND_HELP = {
  ask: ["Ask any question; the answer cites the library.", "e.g. What occupancy and ADR (Average Daily Rate) do the sources report for Abidjan hotels?"],
  insights: ["Business insights, opportunities and risks on a topic.", "e.g. Opportunities in serviced apartments and branded residences in West Africa"],
  connections: ["Links, recurring themes and contradictions across sources.", "e.g. How do the Egypt reports connect with the Africa hotel pipeline studies?"],
  timeline: ["A hypothetical investment timeline with phases, gates and scenarios.", "e.g. Developing a 120-key upscale hotel in Abidjan with an international operator"],
};
const KIND_LABEL = { ask: "Question", insights: "Business insights", connections: "Connections", timeline: "Investment timeline", monthly: "Monthly note" };

/** Short badge shown on each tile for the file format. */
function formatBadge(d) {
  const k = (d.source_kind || "").toLowerCase();
  if (k.includes("linkedin")) return "LinkedIn";
  if (k.includes("web")) return "Web";
  if (k.includes("note")) return "Note";
  const ext = (d.ext || "").replace(".", "").toUpperCase();
  return { MSG: "E-mail", JPG: "Image", JPEG: "Image", PNG: "Image", JFIF: "Image", LINK: "Link" }[ext] || ext || "File";
}
/** Colour of an aspect/region label (falls back to grey for unknown labels). */
const colorOf = (kind, label) => state.taxonomy[kind].find((t) => t.label === label)?.color || "#7b736e";

// ===================================================================================== 2. Sign-in
/** Start: check the configuration, then react to the sign-in state (also after clicking the e-mail link). */
async function boot() {
  if (CFG.SUPABASE_URL.startsWith("__")) {
    document.body.innerHTML = "<p style='padding:40px'>Site not configured yet: fill in assets/config.js.</p>";
    return;
  }
  // Fires on sign-in / sign-out (and once the e-mail link has been processed).
  sb.auth.onAuthStateChange((_e, session) => {
    if ((session?.user?.id ?? null) !== (state.user?.id ?? null)) route(session);
  });
  const { data } = await sb.auth.getSession();
  route(data.session);
}

/** Decide which screen to show: login, "no access", or the app. */
async function route(session) {
  state.user = session?.user ?? null;
  $$(".view").forEach((v) => (v.hidden = true));
  $("#tabs").hidden = true;
  if (!state.user) { $("#user").innerHTML = ""; $("#view-login").hidden = false; return; }

  $("#user").innerHTML = `<span>${esc(state.user.email)}</span><button id="signOut">Sign out</button>`;
  $("#signOut").onclick = () => sb.auth.signOut();
  // is_member() / is_admin() are database functions that check the access list.
  const { data: member } = await sb.rpc("is_member");
  if (!member) { $("#deniedEmail").textContent = state.user.email; $("#view-denied").hidden = false; return; }
  const { data: isAdmin } = await sb.rpc("is_admin");
  state.isAdmin = !!isAdmin;
  $("#adminTab").hidden = !state.isAdmin;
  $("#tabs").hidden = false;
  await loadData();
  showTab(location.hash.replace("#", "") || "overview");
}

$("#loginForm").onsubmit = async (e) => {
  e.preventDefault();
  const email = $("#loginEmail").value.trim().toLowerCase();
  const msg = $("#loginMsg");
  msg.className = "msg"; msg.textContent = "Sending…";
  // Supabase e-mails a one-time link that brings the user back to this page, signed in.
  const { error } = await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: location.origin + location.pathname } });
  if (error) { msg.className = "msg err"; msg.textContent = error.message; }
  else { msg.className = "msg ok"; msg.textContent = "Check your inbox and click the sign-in link (it can take a minute)."; }
};
$("#deniedSignOut").onclick = () => sb.auth.signOut();

/** Switch between tabs; the tab name is kept in the address (#library, #insights...). */
$$("#tabs button").forEach((b) => (b.onclick = () => showTab(b.dataset.tab)));
function showTab(tab) {
  if (tab === "search") tab = "library";                    // old links
  if (tab === "admin" && !state.isAdmin) tab = "library";
  if (!$(`#view-${tab}`)) tab = "overview";
  $$(".view").forEach((v) => (v.hidden = v.id !== `view-${tab}`));
  $$("#tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  history.replaceState(null, "", `#${tab}`);
  if (tab === "overview") renderOverview();
  if (tab === "library") renderLibrary();
  if (tab === "browse") renderTable();
  if (tab === "insights") loadInsights();
  if (tab === "admin") loadAdmin();
}

// ===================================================================================== 3. Data loading
/** Load every source (no passage text: that stays in the database until needed) + the taxonomy. */
async function loadData() {
  const cols = "id,title,doc_type,subject,subjects,source_kind,ext,pages,modified,published,url,author,folder," +
               "rel_path,storage_path,first_seen_at,status,tags,notes,size,aspects,regions,year,tagline";
  let all = [], from = 0;
  for (;;) {                                         // the API returns at most 1,000 rows per request
    const { data, error } = await sb.from("docs").select(cols).order("title").range(from, from + 999);
    if (error) { alert(error.message); break; }
    all = all.concat(data);
    if (data.length < 1000) break;
    from += 1000;
  }
  state.docs = all;
  state.byId = new Map(all.map((d) => [d.id, d]));

  const { data: tax } = await sb.from("taxonomy").select("kind,label,color,sort").order("sort");
  state.taxonomy = { aspect: (tax || []).filter((t) => t.kind === "aspect"), region: (tax || []).filter((t) => t.kind === "region") };

  const { data: s } = await sb.from("app_settings").select("value").eq("key", "last_sync").maybeSingle();
  const files = all.filter((d) => d.storage_path).length;
  $("#stats").textContent = `${all.length} sources · ${files} originals online${s?.value ? " · synced " + s.value : ""}`;
  state.lastSync = s?.value || "";

  restoreLibraryControls();
  buildAnalystFilters();
}

/** Overview tab: fill the four headline numbers above the diagram (the rest of the page is static HTML). */
async function renderOverview() {
  const docs = state.docs || [];
  $("#ovDocs").textContent = docs.length.toLocaleString();
  $("#ovFiles").textContent = docs.filter((d) => d.storage_path).length.toLocaleString();
  $("#ovSync").textContent = state.lastSync ? state.lastSync.slice(0, 10) : "–";
  // head:true asks only for the number of rows, not the rows themselves
  const { count } = await sb.from("insights").select("id", { count: "exact", head: true });
  $("#ovInsights").textContent = (count ?? 0).toLocaleString();
}

// ===================================================================================== 4. Filtering
/*
 * One pipeline for every view. A source is shown when it passes ALL of:
 *   - aspect chips:  has ANY of the selected aspects (no selection = no restriction)
 *   - region chips:  has ANY of the selected regions
 *   - custom filter: matches all (or any) of the custom rules
 *   - text search:   has at least one passage matching the search box (if a search is active)
 * `except` lets the chip counters ignore their own group (classic "faceted search" counts).
 */
function passes(d, except = null) {
  const f = state.filters;
  if (except !== "aspects" && f.aspects.size && !(d.aspects || []).some((a) => f.aspects.has(a))) return false;
  if (except !== "regions" && f.regions.size && !(d.regions || []).some((r) => f.regions.has(r))) return false;
  if (f.custom.rules.length && !customMatch(d)) return false;
  if (f.text && !f.text.hits.has(d.id)) return false;
  return true;
}
const visibleDocs = () => state.docs.filter((d) => passes(d));

/** Sort a list of sources according to the "Sort" menu (text search: by relevance first). */
function sortDocs(list) {
  const by = state.sortBy;
  const yr = (d) => d.year ?? -1;
  const cmp = {
    year_desc: (a, b) => yr(b) - yr(a) || a.title.localeCompare(b.title),
    year_asc: (a, b) => (a.year ?? 9999) - (b.year ?? 9999) || a.title.localeCompare(b.title),
    title: (a, b) => (a.title || "").localeCompare(b.title || ""),
    pages: (a, b) => (b.pages || 0) - (a.pages || 0),
    added: (a, b) => String(b.first_seen_at).localeCompare(String(a.first_seen_at)),
  }[by];
  const hits = state.filters.text?.hits;
  return [...list].sort((a, b) => (hits ? hits.get(b.id).rank - hits.get(a.id).rank : 0) || cmp(a, b));
}

/** Text search: ask Postgres which passages match, keep the best one per source. */
$("#searchForm").onsubmit = async (e) => {
  e.preventDefault();
  const q = $("#q").value.trim();
  if (!q) { state.filters.text = null; renderLibrary(); return; }
  $("#libInfo").textContent = "Searching…";
  const { data, error } = await sb.rpc("search_chunks", { q, mode: $("#qmode").value, max_results: 200, per_doc: 3 });
  if (error) { $("#libInfo").textContent = error.message; return; }
  const hits = new Map();
  for (const r of data) {                 // results come best-first; the first row per source wins
    const h = hits.get(r.doc_id);
    if (h) h.count++; else hits.set(r.doc_id, { rank: r.rank, snippet: r.snippet, chunk: r.chunk_id, page: r.page, count: 1 });
  }
  state.filters.text = { q, hits };
  renderLibrary();
};
$("#q").addEventListener("search", () => { if (!$("#q").value) { state.filters.text = null; renderLibrary(); } });

// ===================================================================================== 5. Library view
/** Put the view/group/sort menus back to what this browser used last time, and wire them. */
function restoreLibraryControls() {
  $("#groupBy").value = state.groupBy;
  $("#sortBy").value = state.sortBy;
  $$("#viewSeg button").forEach((b) => b.classList.toggle("active", b.dataset.view === state.view));
  $("#groupBy").onchange = () => { state.groupBy = $("#groupBy").value; store.set("rl.groupBy", state.groupBy); renderLibrary(); };
  $("#sortBy").onchange = () => { state.sortBy = $("#sortBy").value; store.set("rl.sortBy", state.sortBy); renderLibrary(); };
  $$("#viewSeg button").forEach((b) => (b.onclick = () => {
    state.view = b.dataset.view; store.set("rl.view", state.view);
    $$("#viewSeg button").forEach((x) => x.classList.toggle("active", x === b));
    renderLibrary();
  }));
  $("#clearAll").onclick = () => {
    state.filters.aspects.clear(); state.filters.regions.clear();
    state.filters.custom.rules = []; state.filters.text = null; $("#q").value = "";
    renderRules(); renderLibrary();
  };
}

/** Redraw chips (with live counts), then the tiles or the timeline. */
function renderLibrary() {
  renderChips("aspect", "aspects", "#aspectChips");
  renderChips("region", "regions", "#regionChips");
  const list = sortDocs(visibleDocs());
  const n = state.filters.custom.rules.length;
  $("#customBadge").hidden = !n; $("#customBadge").textContent = n;
  $("#libInfo").textContent = `${list.length} of ${state.docs.length} sources` +
    (state.filters.text ? ` matching “${state.filters.text.q}”` : "");
  $("#libraryOut").innerHTML = !list.length
    ? `<div class="empty">No source matches these filters.${state.filters.text && $("#qmode").value === "and" ? " Try “Any word”." : ""}</div>`
    : state.view === "timeline" ? timelineHtml(list) : tilesHtml(list);
  $$("#libraryOut [data-doc]").forEach((el) => (el.onclick = () => openDoc(+el.dataset.doc, +el.dataset.chunk || null)));
  $$("#libraryOut [data-year-jump]").forEach((el) => (el.onclick = () =>
    $(`#yr-${el.dataset.yearJump}`)?.scrollIntoView({ behavior: "smooth", block: "start" })));
}

/** Clickable chips. Counts show how many sources each chip would add given the other filters. */
function renderChips(kind, field, target) {
  const sel = state.filters[field];
  const pool = state.docs.filter((d) => passes(d, field));
  const count = (label) => pool.filter((d) => (d[field] || []).includes(label)).length;
  const untagged = pool.filter((d) => !(d[field] || []).length).length;
  $(target).innerHTML = state.taxonomy[kind].map((t) => {
    const c = count(t.label);
    return `<button class="chip${sel.has(t.label) ? " on" : ""}${c ? "" : " zero"}" data-label="${esc(t.label)}" style="--c:${t.color}">
      <span class="dot"></span>${esc(t.label)}<span class="n">${c}</span></button>`;
  }).join("") + (untagged ? `<span class="muted small untagged">${untagged} not tagged yet</span>` : "");
  $$(`${target} .chip`).forEach((b) => (b.onclick = () => {
    const l = b.dataset.label;
    sel.has(l) ? sel.delete(l) : sel.add(l);
    renderLibrary();
  }));
}

/** One tile ("marketplace card") for a source. */
function tileHtml(d) {
  const hit = state.filters.text?.hits.get(d.id);
  const main = (d.aspects || [])[0];
  const isNew = new Date(d.first_seen_at) > Date.now() - 30 * 864e5;
  const body = hit
    ? `<div class="tile-snip">${highlight(hit.snippet)}</div><div class="muted small">${hit.count} matching passage${hit.count > 1 ? "s" : ""}${hit.page ? ` · p. ${hit.page}` : ""}</div>`
    : `<div class="tile-desc">${esc(d.tagline || d.subject || "")}</div>`;
  return `<article class="tile" data-doc="${d.id}" data-chunk="${hit?.chunk ?? ""}" style="--c:${main ? colorOf("aspect", main) : "#b9b0aa"}">
    <div class="tile-top"><span class="fmt">${esc(formatBadge(d))}</span>
      <span class="yr">${d.year ?? "n.d."}</span>${isNew ? '<span class="pill new">new</span>' : ""}${d.storage_path ? "" : '<span class="pill" title="Original file not uploaded yet">text only</span>'}</div>
    <h4 class="tile-title">${esc(d.title)}</h4>
    ${body}
    <div class="tile-tags">${(d.aspects || []).map((a) => `<span class="tag" style="--c:${colorOf("aspect", a)}">${esc(a)}</span>`).join("")}
      ${(d.regions || []).map((r) => `<span class="tag region">${esc(r)}</span>`).join("")}</div>
    <div class="tile-foot">${esc(d.doc_type || "")}${d.pages ? ` · ${d.pages} p.` : ""}</div>
  </article>`;
}

/** Tiles, grouped by the "Group by" menu. A source with 2 aspects appears in both aspect groups. */
function tilesHtml(list) {
  const g = state.groupBy;
  if (g === "none") return `<div class="tiles">${list.map(tileHtml).join("")}</div>`;
  const groups = new Map();
  const order = g === "aspects" ? state.taxonomy.aspect.map((t) => t.label)
              : g === "regions" ? state.taxonomy.region.map((t) => t.label) : [];
  order.forEach((l) => groups.set(l, []));
  for (const d of list) {
    let keys = Array.isArray(d[g]) ? d[g] : [d[g]];
    // when chips are selected, group only under the selected labels (keeps groups relevant)
    const sel = g === "aspects" ? state.filters.aspects : g === "regions" ? state.filters.regions : null;
    if (sel?.size) keys = keys.filter((k) => sel.has(k));
    if (!keys.length || !keys[0]) keys = ["Not tagged yet"];
    keys.forEach((k) => { if (!groups.has(k)) groups.set(k, []); groups.get(k).push(d); });
  }
  return [...groups].filter(([, ds]) => ds.length).map(([label, ds]) => `
    <section class="group">
      <h3 class="group-title"><span class="dot" style="--c:${colorOf(g === "regions" ? "region" : "aspect", label)}"></span>${esc(label)} <span class="muted">${ds.length}</span></h3>
      <div class="tiles">${ds.map(tileHtml).join("")}</div>
    </section>`).join("");
}

/** Timeline: a bar per year (click to jump), then the sources in chronological order. */
function timelineHtml(list) {
  const asc = state.sortBy === "year_asc";
  const byYear = new Map();
  for (const d of list) { const y = d.year ?? "Undated"; if (!byYear.has(y)) byYear.set(y, []); byYear.get(y).push(d); }
  const years = [...byYear.keys()].sort((a, b) => a === "Undated" ? 1 : b === "Undated" ? -1 : asc ? a - b : b - a);
  const max = Math.max(...[...byYear.values()].map((v) => v.length));
  const bars = [...years].filter((y) => y !== "Undated").sort((a, b) => a - b).map((y) => `
    <button class="bar" data-year-jump="${y}" title="${byYear.get(y).length} sources">
      <span style="height:${Math.max(8, (byYear.get(y).length / max) * 64)}px"></span><em>${y}</em></button>`).join("");
  return `<div class="histogram">${bars}</div>
    <div class="timeline">${years.map((y) => `
      <section class="tl-year" id="yr-${y}">
        <div class="tl-marker"><span>${y}</span><em>${byYear.get(y).length}</em></div>
        <div class="tl-items">${byYear.get(y).map((d) => `
          <div class="tl-item" data-doc="${d.id}" data-chunk="${state.filters.text?.hits.get(d.id)?.chunk ?? ""}">
            <span class="tl-dot" style="--c:${colorOf("aspect", (d.aspects || [])[0])}"></span>
            <div><div class="tl-title">${esc(d.title)}</div>
              <div class="muted small">${esc(formatBadge(d))} · ${esc(d.doc_type || "")}${(d.regions || []).length ? " · " + esc(d.regions.join(", ")) : ""}</div>
              <div class="tile-tags">${(d.aspects || []).map((a) => `<span class="tag" style="--c:${colorOf("aspect", a)}">${esc(a)}</span>`).join("")}</div>
            </div></div>`).join("")}</div>
      </section>`).join("")}</div>`;
}
const highlight = (s) => esc(s).replace(/\[\[/g, "<mark>").replace(/\]\]/g, "</mark>");

// ===================================================================================== 6. Custom filter
/*
 * A rule = { field, op, value }. FIELDS describes every filterable field: its type decides which
 * operators and which input appear. To add a field, add one line here: nothing else to change.
 */
const FIELDS = {
  title:       { label: "Title",            type: "text" },
  aspects:     { label: "Aspect",           type: "list",   options: () => state.taxonomy.aspect.map((t) => t.label) },
  regions:     { label: "Region",           type: "list",   options: () => state.taxonomy.region.map((t) => t.label) },
  doc_type:    { label: "Document type",    type: "enum",   options: () => distinct("doc_type") },
  subject:     { label: "Subject",          type: "enum",   options: () => distinct("subject") },
  source_kind: { label: "Source kind",      type: "enum",   options: () => distinct("source_kind") },
  ext:         { label: "File format",      type: "enum",   options: () => distinct("ext") },
  year:        { label: "Year",             type: "number" },
  pages:       { label: "Pages",            type: "number" },
  first_seen_at: { label: "Added to library", type: "date" },
  author:      { label: "Author / publisher", type: "text" },
  tags:        { label: "Tags & notes",     type: "text", get: (d) => `${d.tags || ""} ${d.notes || ""}` },
  storage_path:{ label: "Original file",    type: "bool", get: (d) => !!d.storage_path, yes: "online", no: "not uploaded yet" },
};
const OPS = {
  text:   [["contains", "contains"], ["not_contains", "does not contain"], ["is", "is exactly"], ["empty", "is empty"]],
  list:   [["any", "includes any of"], ["all", "includes all of"], ["none", "includes none of"], ["empty", "is not tagged"]],
  enum:   [["in", "is any of"], ["not_in", "is none of"]],
  number: [["gte", "is at least"], ["lte", "is at most"], ["eq", "equals"], ["between", "is between"], ["empty", "is unknown"]],
  date:   [["last_days", "in the last … days"], ["after", "is after"], ["before", "is before"]],
  bool:   [["yes", "is"], ["no", "is not"]],
};
const distinct = (k) => [...new Set(state.docs.map((d) => d[k]).filter(Boolean))].sort();
const norm = (s) => String(s ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

/** Does one source pass one rule? */
function ruleMatch(d, r) {
  const f = FIELDS[r.field]; if (!f) return true;
  const v = f.get ? f.get(d) : d[r.field];
  const val = r.value;
  switch (f.type) {
    case "text":
      if (r.op === "empty") return !String(v ?? "").trim();
      if (!String(val ?? "").trim()) return true;               // rule not filled in yet: ignore
      return r.op === "contains" ? norm(v).includes(norm(val)) : r.op === "not_contains" ? !norm(v).includes(norm(val)) : norm(v) === norm(val);
    case "list": {
      const have = v || [];
      if (r.op === "empty") return !have.length;
      if (!val?.length) return true;
      return r.op === "any" ? val.some((x) => have.includes(x)) : r.op === "all" ? val.every((x) => have.includes(x)) : !val.some((x) => have.includes(x));
    }
    case "enum":
      if (!val?.length) return true;
      return r.op === "in" ? val.includes(v) : !val.includes(v);
    case "number": {
      if (r.op === "empty") return v == null;
      const [a, b] = [parseFloat(val?.[0]), parseFloat(val?.[1])];
      if (v == null) return false;
      if (r.op === "gte") return isNaN(a) || v >= a;
      if (r.op === "lte") return isNaN(a) || v <= a;
      if (r.op === "eq") return isNaN(a) || v === a;
      return (isNaN(a) || v >= a) && (isNaN(b) || v <= b);
    }
    case "date": {
      const t = new Date(v).getTime();
      if (r.op === "last_days") return !val || t >= Date.now() - (+val) * 864e5;
      if (!val) return true;
      return r.op === "after" ? t >= new Date(val).getTime() : t <= new Date(val).getTime();
    }
    case "bool": return r.op === "yes" ? !!v : !v;
  }
  return true;
}
const customMatch = (d) => {
  const { match, rules } = state.filters.custom;
  return match === "all" ? rules.every((r) => ruleMatch(d, r)) : rules.some((r) => ruleMatch(d, r));
};

/** Draw the rule rows. Each change updates the rule and re-filters immediately. */
function renderRules() {
  const rules = state.filters.custom.rules;
  $("#matchMode").value = state.filters.custom.match;
  $("#rules").innerHTML = rules.map((r, i) => {
    const f = FIELDS[r.field];
    const fieldSel = `<select data-i="${i}" data-k="field">${Object.entries(FIELDS).map(([k, x]) =>
      `<option value="${k}"${k === r.field ? " selected" : ""}>${x.label}</option>`).join("")}</select>`;
    const opSel = `<select data-i="${i}" data-k="op">${OPS[f.type].map(([k, l]) =>
      `<option value="${k}"${k === r.op ? " selected" : ""}>${l}</option>`).join("")}</select>`;
    return `<div class="rule">${fieldSel}${opSel}${valueInput(r, i)}<button class="icon" data-del="${i}" title="Remove rule">✕</button></div>`;
  }).join("") || `<p class="muted small">No rules yet. Click “+ Add rule”. Example: Year is at least 2024 · Region includes any of East Africa.</p>`;

  $$("#rules select[data-k], #rules input[data-k]").forEach((el) => {
    el.oninput = el.onchange = () => {
      const r = rules[+el.dataset.i], k = el.dataset.k;
      if (k === "field") { Object.assign(r, newRule(el.value)); renderRules(); }
      else if (k === "op") { r.op = el.value; renderRules(); }
      else if (k === "multi") r.value = [...el.selectedOptions].map((o) => o.value);
      else if (k === "v0" || k === "v1") { r.value = Array.isArray(r.value) ? r.value : ["", ""]; r.value[k === "v0" ? 0 : 1] = el.value; }
      else r.value = el.value;
      renderLibrary();
    };
  });
  $$("#rules [data-opt]").forEach((b) => (b.onclick = () => {
    const r = rules[+b.dataset.i], o = b.dataset.opt;
    r.value = r.value?.includes(o) ? r.value.filter((x) => x !== o) : [...(r.value || []), o];
    b.classList.toggle("on");
    renderLibrary();
  }));
  $$("#rules [data-del]").forEach((b) => (b.onclick = () => { rules.splice(+b.dataset.del, 1); renderRules(); renderLibrary(); }));
}

/** The input that fits the field type and operator. */
function valueInput(r, i) {
  const f = FIELDS[r.field];
  if (r.op === "empty" || f.type === "bool") return f.type === "bool" ? `<span class="muted small">${f.yes}</span>` : "";
  if (f.type === "list" || f.type === "enum") {
    // options as small toggle chips: click to pick / unpick (several allowed)
    const vals = r.value || [];
    return `<div class="opts">${f.options().map((o) =>
      `<button type="button" class="opt${vals.includes(o) ? " on" : ""}" data-i="${i}" data-opt="${esc(o)}">${esc(o)}</button>`).join("")}</div>`;
  }
  if (f.type === "number") {
    const [a, b] = r.value || ["", ""];
    return `<input type="number" data-i="${i}" data-k="v0" value="${esc(a)}" placeholder="${r.field === "year" ? "2024" : "10"}">` +
      (r.op === "between" ? `<span class="muted small">and</span><input type="number" data-i="${i}" data-k="v1" value="${esc(b)}">` : "");
  }
  if (f.type === "date") {
    return r.op === "last_days"
      ? `<input type="number" data-i="${i}" data-k="v" value="${esc(r.value || 30)}" min="1">`
      : `<input type="date" data-i="${i}" data-k="v" value="${esc(r.value || "")}">`;
  }
  return `<input type="text" data-i="${i}" data-k="v" value="${esc(r.value || "")}" placeholder="type…">`;
}
const newRule = (field = "year") => {
  const t = FIELDS[field].type;
  return { field, op: OPS[t][0][0], value: t === "list" || t === "enum" ? [] : t === "number" ? ["", ""] : t === "date" ? 30 : "" };
};

$("#openCustom").onclick = () => { $("#customPanel").hidden = !$("#customPanel").hidden; renderRules(); renderPresets(); };
$("#closeCustom").onclick = () => ($("#customPanel").hidden = true);
$("#addRule").onclick = () => { state.filters.custom.rules.push(newRule()); renderRules(); renderLibrary(); };
$("#matchMode").onchange = () => { state.filters.custom.match = $("#matchMode").value; renderLibrary(); };

/* Saved filters ("presets") are kept in this browser (localStorage), named by the user. */
function renderPresets() {
  const presets = store.get("rl.presets", {});
  $("#presetSelect").innerHTML = `<option value="">Saved filters…</option>` +
    Object.keys(presets).sort().map((n) => `<option>${esc(n)}</option>`).join("");
  $("#deletePreset").disabled = true;
}
$("#presetSelect").onchange = () => {
  const p = store.get("rl.presets", {})[$("#presetSelect").value];
  $("#deletePreset").disabled = !p;
  if (!p) return;
  state.filters.custom = structuredClone(p.custom);
  state.filters.aspects = new Set(p.aspects || []);
  state.filters.regions = new Set(p.regions || []);
  renderRules(); renderLibrary();
};
$("#savePreset").onclick = () => {
  const name = prompt("Name this filter (it includes the selected chips):");
  if (!name) return;
  const presets = store.get("rl.presets", {});
  presets[name] = { custom: state.filters.custom, aspects: [...state.filters.aspects], regions: [...state.filters.regions] };
  store.set("rl.presets", presets);
  renderPresets(); $("#presetSelect").value = name;
};
$("#deletePreset").onclick = () => {
  const presets = store.get("rl.presets", {}); delete presets[$("#presetSelect").value];
  store.set("rl.presets", presets); renderPresets();
};

// ===================================================================================== 7. Table view
$$("#browseTable th").forEach((th) => (th.onclick = () => {
  const k = th.dataset.sort;
  state.tableSort = { key: k, dir: state.tableSort.key === k ? -state.tableSort.dir : 1 };
  renderTable();
}));
$("#browseText").oninput = () => renderTable();
/** The table shows the sources that pass the Library filters, plus its own quick text filter. */
function renderTable() {
  const t = norm($("#browseText").value);
  const { key, dir } = state.tableSort;
  const val = (d) => Array.isArray(d[key]) ? d[key].join(", ") : d[key] ?? "";
  const rows = visibleDocs().filter((d) => !t || norm([d.title, d.author, d.tags, d.notes, d.rel_path].join(" ")).includes(t))
    .sort((a, b) => (val(a) > val(b) ? dir : val(a) < val(b) ? -dir : 0));
  $("#browseInfo").textContent = `${rows.length} of ${state.docs.length} sources (Library filters apply)`;
  $("#browseTable tbody").innerHTML = rows.map((d) => `
    <tr data-doc="${d.id}">
      <td class="t">${esc(d.title)}</td><td class="num">${d.year ?? ""}</td><td>${esc(d.doc_type)}</td>
      <td>${esc((d.aspects || []).join(", "))}</td><td>${esc((d.regions || []).join(", "))}</td>
      <td class="num">${d.pages ?? ""}</td>
    </tr>`).join("");
  $$("#browseTable tbody tr").forEach((tr) => (tr.onclick = () => openDoc(+tr.dataset.doc)));
}

// ===================================================================================== 8. Document drawer
/** Show one source: details, tags, its extracted text, and buttons to open the original. */
async function openDoc(id, chunkId = null) {
  const d = state.byId.get(id);
  if (!d) return;
  $("#dType").textContent = `${formatBadge(d)} · ${d.doc_type || ""}${d.year ? " · " + d.year : ""}`;
  $("#dTitle").textContent = d.title;
  $("#dTags").innerHTML = `<div class="tile-tags">${(d.aspects || []).map((a) => `<span class="tag" style="--c:${colorOf("aspect", a)}">${esc(a)}</span>`).join("")}
    ${(d.regions || []).map((r) => `<span class="tag region">${esc(r)}</span>`).join("")}</div>`;
  const fname = (d.rel_path || "").split("/").pop();
  $("#dActions").innerHTML =
    (d.storage_path ? `<button class="primary" id="dOpen">Open original</button><button id="dDl">Download</button>`
                    : `<span class="muted small">Original file not uploaded yet (text below is searchable).</span>`) +
    (d.url ? `<a href="${esc(d.url)}" target="_blank" rel="noopener"><button>Open web link ↗</button></a>` : "") +
    `<button id="dAsk">Ask the analyst about this</button>`;
  const meta = [["File", d.rel_path], ["Subject", d.subject], ["Pages", d.pages], ["Published", d.published], ["File date", d.modified],
    ["Author / publisher", d.author], ["Tags", d.tags], ["Notes", d.notes], ["Index status", d.status]];
  $("#dMeta").innerHTML = meta.filter(([, v]) => v).map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join("");
  $("#dText").innerHTML = `<div class="muted small">Loading text…</div>`;
  $("#drawer").hidden = $("#scrim").hidden = false;

  // Originals live in a PRIVATE bucket: we ask Supabase for a link valid 10 minutes.
  const signed = async (download) => {
    const { data, error } = await sb.storage.from(CFG.BUCKET).createSignedUrl(d.storage_path, 600, download ? { download: fname } : undefined);
    if (error) return alert(error.message);
    window.open(data.signedUrl, "_blank", "noopener");
  };
  if (d.storage_path) { $("#dOpen").onclick = () => signed(false); $("#dDl").onclick = () => signed(true); }
  $("#dAsk").onclick = () => {
    closeDrawer(); showTab("analyst");
    $("#question").value = `Summarise "${d.title}" and explain what it means for our investment pipeline.`;
    state.focusDoc = d.id;
    $("#question").focus();
  };

  const { data } = await sb.from("chunks").select("id,page,text").eq("doc_id", id).order("seq").limit(2000);
  let lastPage = null;
  $("#dText").innerHTML = (data || []).map((c) => {
    const pg = c.page && c.page !== lastPage ? `<div class="pg">Page ${c.page}</div>` : "";
    lastPage = c.page;
    return `${pg}<div class="passage${c.id === chunkId ? " target" : ""}" id="c${c.id}">${esc(c.text)}</div>`;
  }).join("") || `<p class="muted">No extracted text for this source.</p>`;
  if (chunkId) $(`#c${chunkId}`)?.scrollIntoView({ block: "center" });
}
function closeDrawer() { $("#drawer").hidden = $("#scrim").hidden = true; }
$("#dClose").onclick = closeDrawer; $("#scrim").onclick = closeDrawer;
document.addEventListener("keydown", (e) => e.key === "Escape" && closeDrawer());

// ===================================================================================== 9. AI analyst
function buildAnalystFilters() {
  const opt = (id, label, list) => `<select id="${id}"><option value="">${label}: all</option>${list.map((v) => `<option>${esc(v)}</option>`).join("")}</select>`;
  $("#analystFilters").innerHTML = opt("afType", "Type", distinct("doc_type")) + opt("afSubject", "Subject", distinct("subject"));
}
$$("#kindSeg button").forEach((b) => (b.onclick = () => setKind(b.dataset.kind)));
function setKind(k) {
  state.kind = k;
  $$("#kindSeg button").forEach((b) => b.classList.toggle("active", b.dataset.kind === k));
  $("#kindHelp").textContent = KIND_HELP[k][0];
  $("#question").placeholder = KIND_HELP[k][1];
}
setKind("ask");
$("#question").addEventListener("input", () => { if (!$("#question").value) state.focusDoc = null; });

/** Sends the question to the "analyst" Edge Function (Supabase), which calls Claude and saves the result. */
$("#runAnalyst").onclick = async () => {
  const question = $("#question").value.trim();
  if (question.length < 3) return $("#question").focus();
  const btn = $("#runAnalyst");
  btn.disabled = true;
  const t0 = Date.now();
  $("#analystOut").innerHTML = `<div class="report"><div class="thinking"><div class="spinner"></div><span id="elapsed">Reading the library…</span></div></div>`;
  const timer = setInterval(() => { const el = $("#elapsed"); if (el) el.textContent = `Reading the library and writing the analysis… ${Math.round((Date.now() - t0) / 1000)} s`; }, 1000);
  const sel = (id) => ($(id)?.value ? [$(id).value] : null);
  const filters = { doc_type: sel("#afType"), subject: sel("#afSubject"), doc_ids: state.focusDoc ? [state.focusDoc] : null };
  const { data, error } = await sb.functions.invoke("analyst", { body: { kind: state.kind, question, depth: $("#deep").checked ? "deep" : "standard", filters } });
  clearInterval(timer);
  btn.disabled = false;
  if (error || data?.error) {
    let msg = data?.error || error.message;
    try { msg = (await error.context.json()).error || msg; } catch { /* keep msg */ }
    if (/ANTHROPIC_API_KEY/.test(msg)) msg = "The website analyst is not switched on (no Claude API key on the server). Ask the same question in Claude with the research-library-analyst skill: the answer appears in the Insights tab.";
    $("#analystOut").innerHTML = `<div class="report"><p class="msg err">${esc(msg)}</p></div>`;
    return;
  }
  renderReport($("#analystOut"), { kind: state.kind, question, answer_md: data.answer, sources: data.sources, model: data.model, created_at: new Date().toISOString() });
};

/** Render an analysis (Markdown) with clickable [S1] citations and the list of sources. */
function renderReport(target, r) {
  const html = DOMPurify.sanitize(marked.parse(r.answer_md || ""))
    .replace(/\[(S\d+)\]/g, (_, sid) => `<a href="#" class="cite" data-sid="${sid}">${sid}</a>`);
  const sources = r.sources || [];
  target.innerHTML = `
    <article class="report">
      <div class="report-head">
        <div>
          <div class="eyebrow">${esc(KIND_LABEL[r.kind] || r.kind)} · ${new Date(r.created_at).toLocaleString()}</div>
          <h2>${esc(r.question)}</h2>
          <div class="muted small">${esc(r.model || "")}${r.created_by ? " · " + esc(r.created_by) : ""}</div>
        </div>
        <div class="actions"><button data-act="copy">Copy</button><button data-act="print">Print / PDF</button></div>
      </div>
      <div class="md">${html}</div>
      ${sources.length ? `<div class="sources"><h3>Sources</h3><ol>${sources.map((s) => `
        <li data-doc="${s.doc_id}" data-chunk="${s.chunk_id}" id="src-${esc(s.sid)}"><span class="sid">${esc(s.sid)}</span>${esc(s.title)}
        <span class="muted">· ${esc(s.doc_type || "")}${s.page ? " · p. " + s.page : ""}</span></li>`).join("")}</ol></div>` : ""}
    </article>`;
  $$("a.cite", target).forEach((a) => (a.onclick = (e) => {
    e.preventDefault();
    const li = $(`#src-${a.dataset.sid}`, target);
    if (li) { li.scrollIntoView({ block: "center", behavior: "smooth" }); li.classList.add("flash"); setTimeout(() => li.classList.remove("flash"), 1500); }
  }));
  $$(".sources li", target).forEach((li) => (li.onclick = () => openDoc(+li.dataset.doc, +li.dataset.chunk)));
  $('[data-act="copy"]', target).onclick = () => navigator.clipboard.writeText(r.answer_md);
  $('[data-act="print"]', target).onclick = () => window.print();
}

// ===================================================================================== 10. Insights
$("#insightKind").onchange = loadInsights;
/** List saved analyses (from the website, the Claude skill or the monthly task). */
async function loadInsights() {
  let q = sb.from("insights").select("id,created_at,kind,question,created_by").order("created_at", { ascending: false }).limit(300);
  if ($("#insightKind").value) q = q.eq("kind", $("#insightKind").value);
  const { data, error } = await q;
  if (error) return ($("#insightList").textContent = error.message);
  $("#insightList").innerHTML = data.map((i) => `
    <div class="item" data-id="${i.id}">
      <div class="q">${esc(i.question)}</div>
      <div class="muted small">${esc(KIND_LABEL[i.kind] || i.kind)} · ${new Date(i.created_at).toLocaleDateString()} · ${esc(i.created_by || "")}</div>
    </div>`).join("") || `<div class="empty">No analyses yet. Ask Claude with the research-library-analyst skill.</div>`;
  $$("#insightList .item").forEach((el) => (el.onclick = () => showInsight(+el.dataset.id, el)));
  if (data[0] && !$("#insightView").innerHTML) showInsight(data[0].id, $("#insightList .item"));
}
async function showInsight(id, el) {
  $$("#insightList .item").forEach((x) => x.classList.toggle("active", x === el));
  const { data } = await sb.from("insights").select("*").eq("id", id).single();
  if (data) renderReport($("#insightView"), data);
}

// ===================================================================================== 11. Admin
/** Access list + organisation context. The database refuses these changes for non-admins. */
async function loadAdmin() {
  const { data: users } = await sb.from("allowed_users").select("*").order("email");
  $("#userTable tbody").innerHTML = (users || []).map((u) => `
    <tr><td>${esc(u.email)}</td><td>${esc(u.role)}</td>
    <td class="num">${u.email === state.user.email ? '<span class="muted small">you</span>' : `<button data-del="${esc(u.email)}">Remove</button>`}</td></tr>`).join("");
  $$("[data-del]").forEach((b) => (b.onclick = async () => {
    if (!confirm(`Remove ${b.dataset.del} from the access list?`)) return;
    const { error } = await sb.from("allowed_users").delete().eq("email", b.dataset.del);
    if (error) alert(error.message); else loadAdmin();
  }));
  const { data: ctx } = await sb.from("app_settings").select("value").eq("key", "org_context").maybeSingle();
  $("#orgContext").value = ctx?.value || "";
}
$("#addUser").onsubmit = async (e) => {
  e.preventDefault();
  const { error } = await sb.from("allowed_users").insert({ email: $("#newEmail").value.trim().toLowerCase(), role: $("#newRole").value });
  if (error) alert(error.message); else { $("#newEmail").value = ""; loadAdmin(); }
};
$("#saveCtx").onclick = async () => {
  const { error } = await sb.from("app_settings").update({ value: $("#orgContext").value }).eq("key", "org_context");
  $("#ctxMsg").className = error ? "msg err" : "msg ok";
  $("#ctxMsg").textContent = error ? error.message : "Saved.";
};
$("#runMonthly").onclick = async () => {
  $("#runMonthly").disabled = true;
  $("#monthlyMsg").className = "msg"; $("#monthlyMsg").textContent = "Writing the note (1-2 minutes)…";
  const { data, error } = await sb.functions.invoke("analyst", { body: { kind: "monthly" } });
  $("#runMonthly").disabled = false;
  const bad = error || data?.error;
  $("#monthlyMsg").className = bad ? "msg err" : "msg ok";
  $("#monthlyMsg").textContent = bad ? "Needs a Claude API key on the server. The monthly note is written by the Claude scheduled task instead." : "Done. See the Insights tab.";
};

boot();
