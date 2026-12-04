import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";
import { marked } from "https://cdn.jsdelivr.net/npm/marked@15/+esm";
import DOMPurify from "https://cdn.jsdelivr.net/npm/dompurify@3/+esm";

const CFG = window.LIBRARY_CONFIG;
const sb = createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY);
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const state = { user: null, isAdmin: false, docs: [], byId: new Map(), sort: { key: "title", dir: 1 }, kind: "ask", lastReport: null };

const KIND_HELP = {
  ask: ["Ask any question; the answer cites the library.", "e.g. What occupancy and ADR (Average Daily Rate) do the sources report for Abidjan hotels?"],
  insights: ["Business insights, opportunities and risks on a topic.", "e.g. Opportunities in serviced apartments and branded residences in West Africa"],
  connections: ["Links, recurring themes and contradictions across sources.", "e.g. How do the Egypt reports connect with the Africa hotel pipeline studies?"],
  timeline: ["A hypothetical investment timeline with phases, gates and scenarios.", "e.g. Developing a 120-key upscale hotel in Abidjan with an international operator"],
};
const KIND_LABEL = { ask: "Question", insights: "Business insights", connections: "Connections", timeline: "Investment timeline", monthly: "Monthly note" };

// ---------------------------------------------------------------- auth flow
async function boot() {
  if (CFG.SUPABASE_URL.startsWith("__")) {
    document.body.innerHTML = "<p style='padding:40px'>Site not configured yet: fill in assets/config.js.</p>";
    return;
  }
  sb.auth.onAuthStateChange((_e, session) => { if ((session?.user?.id ?? null) !== (state.user?.id ?? null)) route(session); });
  const { data } = await sb.auth.getSession();
  route(data.session);
}

async function route(session) {
  state.user = session?.user ?? null;
  $$(".view").forEach((v) => (v.hidden = true));
  $("#tabs").hidden = true;
  if (!state.user) { $("#user").innerHTML = ""; $("#view-login").hidden = false; return; }

  $("#user").innerHTML = `<span>${esc(state.user.email)}</span><button id="signOut">Sign out</button>`;
  $("#signOut").onclick = () => sb.auth.signOut();
  const { data: member } = await sb.rpc("is_member");
  if (!member) { $("#deniedEmail").textContent = state.user.email; $("#view-denied").hidden = false; return; }
  const { data: isAdmin } = await sb.rpc("is_admin");
  state.isAdmin = !!isAdmin;
  $("#adminTab").hidden = !state.isAdmin;
  $("#tabs").hidden = false;
  await loadDocs();
  showTab(location.hash.replace("#", "") || "search");
}

$("#loginForm").onsubmit = async (e) => {
  e.preventDefault();
  const email = $("#loginEmail").value.trim().toLowerCase();
  const msg = $("#loginMsg");
  msg.className = "msg"; msg.textContent = "Sending…";
  const { error } = await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: location.origin + location.pathname } });
  if (error) { msg.className = "msg err"; msg.textContent = error.message; }
  else { msg.className = "msg ok"; msg.textContent = "Check your inbox and click the sign-in link (it can take a minute)."; }
};
$("#deniedSignOut").onclick = () => sb.auth.signOut();

// ---------------------------------------------------------------- tabs
$$("#tabs button").forEach((b) => (b.onclick = () => showTab(b.dataset.tab)));
function showTab(tab) {
  if (tab === "admin" && !state.isAdmin) tab = "search";
  if (!$(`#view-${tab}`)) tab = "search";
  $$(".view").forEach((v) => (v.hidden = v.id !== `view-${tab}`));
  $$("#tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  history.replaceState(null, "", `#${tab}`);
  if (tab === "browse") renderBrowse();
  if (tab === "insights") loadInsights();
  if (tab === "admin") loadAdmin();
  if (tab === "search") $("#q").focus();
}

// ---------------------------------------------------------------- documents
async function loadDocs() {
  const cols = "id,title,doc_type,subject,subjects,source_kind,ext,pages,modified,published,url,author,folder,rel_path,storage_path,first_seen_at,status,tags,notes,size";
  let all = [], from = 0;
  for (;;) {
    const { data, error } = await sb.from("docs").select(cols).order("title").range(from, from + 999);
    if (error) { alert(error.message); break; }
    all = all.concat(data);
    if (data.length < 1000) break;
    from += 1000;
  }
  state.docs = all;
  state.byId = new Map(all.map((d) => [d.id, d]));
  const { data: s } = await sb.from("app_settings").select("value").eq("key", "last_sync").maybeSingle();
  $("#stats").textContent = `${all.length} sources${s?.value ? " · synced " + s.value : ""}`;
  buildFilters();
}

function facet(key) {
  const counts = {};
  state.docs.forEach((d) => { const v = d[key] || "—"; counts[v] = (counts[v] || 0) + 1; });
  return Object.entries(counts).sort((a, b) => a[0].localeCompare(b[0]));
}
function selectHtml(id, label, key) {
  return `<select id="${id}" data-key="${key}"><option value="">${label}: all</option>` +
    facet(key).map(([v, n]) => `<option value="${esc(v)}">${esc(v)} (${n})</option>`).join("") + "</select>";
}
function buildFilters() {
  $("#searchFilters").innerHTML = selectHtml("sfType", "Type", "doc_type") + selectHtml("sfSubject", "Subject", "subject") + selectHtml("sfSource", "Source", "source_kind");
  $("#analystFilters").innerHTML = selectHtml("afType", "Type", "doc_type") + selectHtml("afSubject", "Subject", "subject");
  const keep = $("#browseText");
  $("#browseFilters").innerHTML = "";
  $("#browseFilters").append(keep);
  $("#browseFilters").insertAdjacentHTML("beforeend", selectHtml("bfType", "Type", "doc_type") + selectHtml("bfSubject", "Subject", "subject") + selectHtml("bfSource", "Source", "source_kind"));
  $$("#browseFilters select").forEach((s) => (s.onchange = renderBrowse));
  keep.oninput = renderBrowse;
  $$("#searchFilters select").forEach((s) => (s.onchange = () => $("#q").value && runSearch()));
}
const val = (id) => $(id)?.value || null;
const arr = (v) => (v ? [v] : null);

// ---------------------------------------------------------------- search
$("#searchForm").onsubmit = (e) => { e.preventDefault(); runSearch(); };
async function runSearch() {
  const q = $("#q").value.trim();
  if (!q) return;
  $("#searchInfo").textContent = "Searching…";
  const { data, error } = await sb.rpc("search_chunks", {
    q, mode: $("#qmode").value, max_results: 120, per_doc: 3,
    f_doc_type: arr(val("#sfType")), f_subject: arr(val("#sfSubject")), f_source_kind: arr(val("#sfSource")),
  });
  if (error) { $("#searchInfo").textContent = error.message; return; }
  const docs = new Set(data.map((r) => r.doc_id));
  $("#searchInfo").textContent = `${data.length} passages in ${docs.size} sources` + (data.length === 0 && $("#qmode").value === "and" ? " (try “Any word”)" : "");
  $("#searchResults").innerHTML = data.map((r) => `
    <div class="hit" data-doc="${r.doc_id}" data-chunk="${r.chunk_id}">
      <div class="hit-title">${esc(r.title)}</div>
      <div class="hit-meta"><span class="pill">${esc(r.doc_type)}</span><span class="pill">${esc(r.subject)}</span>${r.page ? `page ${r.page}` : ""}</div>
      <div class="hit-snip">${highlight(r.snippet)}</div>
    </div>`).join("") || `<div class="empty">No matching passages.</div>`;
  $$("#searchResults .hit").forEach((h) => (h.onclick = () => openDoc(+h.dataset.doc, +h.dataset.chunk)));
}
const highlight = (s) => esc(s).replace(/\[\[/g, "<mark>").replace(/\]\]/g, "</mark>");

// ---------------------------------------------------------------- browse
$$("#browseTable th").forEach((th) => (th.onclick = () => {
  const k = th.dataset.sort;
  state.sort = { key: k, dir: state.sort.key === k ? -state.sort.dir : 1 };
  renderBrowse();
}));
function renderBrowse() {
  const t = ($("#browseText").value || "").toLowerCase();
  const [ty, su, so] = [val("#bfType"), val("#bfSubject"), val("#bfSource")];
  const { key, dir } = state.sort;
  const rows = state.docs.filter((d) =>
    (!ty || d.doc_type === ty) && (!su || d.subject === su || (d.subjects || []).includes(su)) && (!so || d.source_kind === so) &&
    (!t || [d.title, d.author, d.tags, d.notes, d.rel_path].join(" ").toLowerCase().includes(t)))
    .sort((a, b) => (a[key] ?? "") > (b[key] ?? "") ? dir : (a[key] ?? "") < (b[key] ?? "") ? -dir : 0);
  const monthAgo = Date.now() - 30 * 864e5;
  $("#browseInfo").textContent = `${rows.length} of ${state.docs.length} sources`;
  $("#browseTable tbody").innerHTML = rows.map((d) => `
    <tr data-doc="${d.id}">
      <td class="t">${esc(d.title)} ${new Date(d.first_seen_at) > monthAgo ? '<span class="pill new">new</span>' : ""}</td>
      <td>${esc(d.doc_type)}</td><td>${esc(d.subject)}</td><td>${esc(d.source_kind)}</td>
      <td class="num">${d.pages ?? ""}</td><td>${esc(d.published || d.modified || "")}</td>
    </tr>`).join("");
  $$("#browseTable tbody tr").forEach((tr) => (tr.onclick = () => openDoc(+tr.dataset.doc)));
}

// ---------------------------------------------------------------- document drawer
async function openDoc(id, chunkId = null) {
  const d = state.byId.get(id);
  if (!d) return;
  $("#dType").textContent = `${d.doc_type || ""} · ${d.subject || ""}`;
  $("#dTitle").textContent = d.title;
  const fname = (d.rel_path || "").split("/").pop();
  $("#dActions").innerHTML =
    (d.storage_path ? `<button class="primary" id="dOpen">Open original</button><button id="dDl">Download</button>` : "") +
    (d.url ? `<a href="${esc(d.url)}" target="_blank" rel="noopener"><button>Open web link ↗</button></a>` : "") +
    `<button id="dAsk">Ask the analyst about this</button>`;
  const meta = [["File", d.rel_path], ["Format", d.ext], ["Pages", d.pages], ["Date", d.published || d.modified], ["Author / publisher", d.author],
    ["Other subjects", (d.subjects || []).slice(1).join(", ")], ["Tags", d.tags], ["Notes", d.notes], ["Index status", d.status]];
  $("#dMeta").innerHTML = meta.filter(([, v]) => v).map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join("");
  $("#dText").innerHTML = `<div class="muted small">Loading text…</div>`;
  $("#drawer").hidden = $("#scrim").hidden = false;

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

// ---------------------------------------------------------------- analyst
$$("#kindSeg button").forEach((b) => (b.onclick = () => setKind(b.dataset.kind)));
function setKind(k) {
  state.kind = k;
  $$("#kindSeg button").forEach((b) => b.classList.toggle("active", b.dataset.kind === k));
  $("#kindHelp").textContent = KIND_HELP[k][0];
  $("#question").placeholder = KIND_HELP[k][1];
}
setKind("ask");
$("#question").addEventListener("input", () => { if (!$("#question").value) state.focusDoc = null; });

$("#runAnalyst").onclick = async () => {
  const question = $("#question").value.trim();
  if (question.length < 3) return $("#question").focus();
  const btn = $("#runAnalyst");
  btn.disabled = true;
  const t0 = Date.now();
  $("#analystOut").innerHTML = `<div class="report"><div class="thinking"><div class="spinner"></div><span id="elapsed">Reading the library…</span></div></div>`;
  const timer = setInterval(() => { const el = $("#elapsed"); if (el) el.textContent = `Reading the library and writing the analysis… ${Math.round((Date.now() - t0) / 1000)} s`; }, 1000);
  const filters = { doc_type: arr(val("#afType")), subject: arr(val("#afSubject")), doc_ids: state.focusDoc ? [state.focusDoc] : null };
  const { data, error } = await sb.functions.invoke("analyst", { body: { kind: state.kind, question, depth: $("#deep").checked ? "deep" : "standard", filters } });
  clearInterval(timer);
  btn.disabled = false;
  if (error || data?.error) {
    let msg = data?.error || error.message;
    try { msg = (await error.context.json()).error || msg; } catch { /* keep msg */ }
    $("#analystOut").innerHTML = `<div class="report"><p class="msg err">${esc(msg)}</p></div>`;
    return;
  }
  renderReport($("#analystOut"), { kind: state.kind, question, answer_md: data.answer, sources: data.sources, model: data.model, created_at: new Date().toISOString() });
};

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
        <li data-doc="${s.doc_id}" data-chunk="${s.chunk_id}" id="src-${s.sid}"><span class="sid">${esc(s.sid)}</span>${esc(s.title)}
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

// ---------------------------------------------------------------- insights archive
$("#insightKind").onchange = loadInsights;
async function loadInsights() {
  let q = sb.from("insights").select("id,created_at,kind,question,created_by").order("created_at", { ascending: false }).limit(300);
  if ($("#insightKind").value) q = q.eq("kind", $("#insightKind").value);
  const { data, error } = await q;
  if (error) return ($("#insightList").textContent = error.message);
  $("#insightList").innerHTML = data.map((i) => `
    <div class="item" data-id="${i.id}">
      <div class="q">${esc(i.question)}</div>
      <div class="muted small">${esc(KIND_LABEL[i.kind] || i.kind)} · ${new Date(i.created_at).toLocaleDateString()} · ${esc(i.created_by || "")}</div>
    </div>`).join("") || `<div class="empty">No analyses yet. Run one from the AI Analyst tab.</div>`;
  $$("#insightList .item").forEach((el) => (el.onclick = () => showInsight(+el.dataset.id, el)));
  if (data[0] && !$("#insightView").innerHTML) showInsight(data[0].id, $("#insightList .item"));
}
async function showInsight(id, el) {
  $$("#insightList .item").forEach((x) => x.classList.toggle("active", x === el));
  const { data } = await sb.from("insights").select("*").eq("id", id).single();
  if (data) renderReport($("#insightView"), data);
}

// ---------------------------------------------------------------- admin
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
  $("#monthlyMsg").className = error || data?.error ? "msg err" : "msg ok";
  $("#monthlyMsg").textContent = error || data?.error ? (data?.error || error.message) : "Done. See the Insights tab.";
};

boot();
