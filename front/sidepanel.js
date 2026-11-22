// Gmail Operator side panel. Vanilla JS, no build step.
// SECURITY: email text is untrusted. It is only ever put in the page with textContent, never innerHTML.
// MEMORY: the chat id and the finished turns live in chrome.storage.session, so the conversation
// survives closing the panel and is forgotten only when Chrome is closed completely (or on "New chat").

const DEFAULTS = { baseUrl: "http://localhost:8000", token: "" };
const POLL_MS = 700;

const $ = (id) => document.getElementById(id);
const el = {
  chat: $("chat"), welcome: $("welcome"), turns: $("turns"), compose: $("compose"), request: $("request"),
  run: $("run"), status: $("status"), count: $("count"), pill: $("status-pill"), account: $("account"),
  settings: $("settings"), toggle: $("settings-toggle"), baseUrl: $("base-url"), token: $("token"),
  save: $("save-settings"), newChat: $("new-chat"),
  historyBtn: $("history-btn"), drawer: $("history"), drawerList: $("history-list"), drawerClose: $("history-close"),
};

const TOOLS = {
  list_emails: { icon: "📥", text: "Looking through the inbox" },
  read_email: { icon: "👀", text: "Reading an email" },
  archive_email: { icon: "🗂️", text: "Archiving an email" },
  trash_email: { icon: "🗑️", text: "Moving an email to Trash" },
  label_email: { icon: "🏷️", text: "Adding a label" },
  draft_reply: { icon: "✍️", text: "Writing a draft reply" },
  send_reply: { icon: "📤", text: "Sending a reply" },
  send_email: { icon: "✉️", text: "Sending a new email" },
};

// How risky each write is, shown on the approval card.
const RISK = {
  archive_email: { level: "safe", badge: "Easy to undo", title: "Archive this email" },
  label_email: { level: "safe", badge: "Easy to undo", title: "Add a label to this email" },
  trash_email: { level: "warn", badge: "Recoverable for 30 days", title: "Move this email to Trash" },
  draft_reply: { level: "info", badge: "Nothing is sent", title: "Save a draft reply" },
  send_reply: { level: "danger", badge: "Cannot be undone", title: "Send this reply" },
  send_email: { level: "danger", badge: "Cannot be undone", title: "Send a new email" },
};

let cfg = { ...DEFAULTS };
let sessionId = null; // one per open chat
let history = []; // finished turns of the open chat: { request, final, error, meta }
let chats = []; // saved chats: { id, title, updated, turns }
let live = null; // the run in progress: { turn, request, runId, lastWrites }
let timer = null;

// ---------- tiny helpers ----------

function h(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function setStatus(text, tone = "") {
  $("status").textContent = text;
  $("status").dataset.tone = tone;
}

function scrollDown(force) {
  const c = el.chat;
  if (force || c.scrollHeight - c.scrollTop - c.clientHeight < 160) c.scrollTop = c.scrollHeight;
}

function setBusy(busy) {
  // while a run is active the send button becomes a Stop button
  el.run.classList.toggle("stop", busy);
  el.run.textContent = busy ? "■" : "➤";
  el.run.title = busy ? "Stop (Esc)" : "Send";
  el.run.setAttribute("aria-label", busy ? "Stop the agent" : "Send");
  el.request.disabled = busy;
  el.newChat.disabled = el.historyBtn.disabled = busy; // do not switch chats mid-run
  if (!busy) el.request.focus();
}

// ---------- storage (chat memory in the browser) ----------

function saveCurrent() {
  if (!history.length) return; // empty chats are not listed
  const rec = { id: sessionId, title: history[0].request.slice(0, 60), updated: Date.now(), turns: history };
  const at = chats.findIndex((c) => c.id === sessionId);
  if (at >= 0) chats[at] = rec; else chats.unshift(rec);
  chats.sort((x, y) => y.updated - x.updated);
  chats = chats.slice(0, 30); // keep the 30 most recent chats
}

async function persist() {
  saveCurrent();
  try { await chrome.storage.local.set({ chats }); } catch (_) { /* no storage: ok */ }
  try { await chrome.storage.session.set({ sid: sessionId }); } catch (_) { /* no storage: ok */ }
}

async function loadStore() {
  let saved = [], sid = null;
  try { saved = (await chrome.storage.local.get("chats")).chats || []; } catch (_) { /* none */ }
  try { sid = (await chrome.storage.session.get("sid")).sid || null; } catch (_) { /* none */ }
  return { saved, sid };
}

// ---------- API ----------

async function api(path, options = {}) {
  let res;
  try {
    res = await fetch(cfg.baseUrl.replace(/\/$/, "") + path, {
      ...options,
      headers: { "Content-Type": "application/json", "X-Operator-Token": cfg.token },
    });
  } catch (_) {
    throw new Error("Cannot reach the backend. Start it (make run) and check the address in Settings.");
  }
  let body = null;
  try { body = await res.json(); } catch (_) { /* empty body */ }
  if (!res.ok) {
    const d = body && body.detail;
    throw new Error(typeof d === "string" ? d : "The backend did not accept that request.");
  }
  return body;
}

// ---------- turns ----------

function newTurn(request) {
  const root = h("article", "turn");
  const user = h("div", "msg user");
  const up = h("p", "", request);
  up.dir = "auto";
  user.append(up);

  const agent = h("div", "agent");
  const steps = h("ol", "steps");
  const approval = h("div");
  const bot = h("div", "msg bot");
  bot.hidden = true;
  const answer = h("div", "answer md");
  const meta = h("p", "meta");
  bot.append(answer, meta);
  const typing = h("div", "typing");
  typing.append(h("span"), h("span"), h("span"));
  typing.setAttribute("aria-label", "The agent is working");
  agent.append(steps, approval, bot, typing);
  root.append(user, agent);
  return { root, steps, approval, bot, answer, meta, typing, open: new Set(), pendingKey: "", shown: 0 };
}

function stepDetail(call) {
  const a = call.args || {};
  if (call.tool === "label_email") return a.label || "";
  if (call.tool === "send_email") return `to ${a.to || ""}`;
  if (call.tool === "list_emails") return a.scope || "";
  return "";
}

function describeSteps(trace) {
  // "list_emails, read_email x3, draft_reply" for the agent's memory of a stopped run
  const counts = {};
  for (const t of trace || []) if (t.kind === "call") counts[t.tool] = (counts[t.tool] || 0) + 1;
  return Object.entries(counts).map(([k, n]) => (n > 1 ? `${k} x${n}` : k)).join(", ") || "none";
}

function writesDone(trace) {
  // what the agent changed (or was denied / did not get to) in this task, for its memory
  const writes = [];
  for (const t of trace || []) {
    if (t.kind === "call" && t.write) writes.push({ call: t, res: null });
    else if (t.kind === "result") {
      const w = writes.find((x) => !x.res && x.call.tool === t.tool);
      if (w) w.res = t;
    }
  }
  return writes.map(({ call, res }) => {
    const a = call.args || {};
    const target = a.email_id ? ` on email ${a.email_id}` : a.to ? ` to ${a.to}` : "";
    const what = !res ? "NOT done (was waiting for approval)"
      : res.status === "denied" ? "DENIED by the user, not done"
      : res.status === "error" ? "FAILED, not done"
      : `DONE: ${res.text.slice(0, 120)}`;
    return `${call.tool}${target} ${what}`;
  }).join("; ").slice(0, 1500);
}

// ---------- friendly step results (what the user sees under each step) ----------
// The tools return text meant for the model (wrapped in <untrusted_email> tags, key=value fields,
// message ids). People get a clean one-line summary; clicking the row shows the readable detail.

function stripWrapper(text) {
  return String(text)
    .replace(/<\/?untrusted_email>/g, "")
    .replace(/^\(External data\..*\)\s*$/m, "")
    .trim();
}

function senderName(from) {
  const f = String(from || "").trim();
  const name = f.replace(/<[^>]*>/, "").replace(/^["']|["']$/g, "").trim();
  return name || f.replace(/[<>]/g, "");
}

function friendlyResult(tool, raw) {
  const text = stripWrapper(raw);
  if (tool === "list_emails") {
    const rows = [];
    for (const line of text.split("\n")) {
      const m = line.match(/^id=\S+ \| from=(.*?) \| subject=(.*?) \| date=/);
      if (m) rows.push(`${senderName(m[1])}: ${m[2]}`);
    }
    if (rows.length) return { summary: `${plural(rows.length, "email")} found`, detail: rows.join("\n") };
    if (/^No emails/.test(text)) return { summary: "No emails found", detail: "" };
  }
  if (tool === "read_email") {
    const m = text.match(/^from=(.*)\nto=(.*)\nsubject=(.*)\ndate=(.*)\n\n([\s\S]*)$/);
    if (m) {
      const body = m[5].trim().replace(/\n{3,}/g, "\n\n");
      return {
        summary: `${senderName(m[1])}: ${m[3]}`,
        detail: `From ${m[1]}\n${m[4]}\n\n${body.length > 600 ? body.slice(0, 600) + "…" : body}`,
      };
    }
  }
  // writes and errors: a plain sentence, without Gmail ids
  const clean = text
    .replace(/\b([Ee]mail) [0-9a-f]{8,32}\b/g, "$1")
    .replace(/\s*\(id [0-9a-f]{8,32}\)/g, "");
  return { summary: clean, detail: "" };
}

function renderSteps(turn, trace, pending) {
  const steps = [];
  for (const t of trace) {
    if (t.kind === "call") steps.push({ call: t, result: null });
    else if (t.kind === "result") {
      const open = [...steps].reverse().find((s) => !s.result && s.call.tool === t.tool);
      if (open) open.result = t;
    }
  }
  turn.steps.replaceChildren();
  steps.forEach((s, i) => {
    const info = TOOLS[s.call.tool] || { icon: "⚙️", text: s.call.tool };
    let state = "run";
    if (s.result) state = s.result.status; // ok | denied | error
    else if (pending && pending.tool === s.call.tool) state = "wait";

    const li = h("li", `step ${state}` + (s.call.write ? " write" : "") + (i >= turn.shown ? " new" : ""));
    const body = h("div");
    const line = h("div", "s-line");
    line.append(h("span", "s-title", info.text), h("span", "s-detail", stepDetail(s.call)));
    body.append(line);
    if (s.result) {
      const fr = friendlyResult(s.call.tool, s.result.text);
      const isOpen = turn.open.has(i) && !!fr.detail;
      const res = h("div", "s-result" + (isOpen ? " open" : ""), isOpen ? `${fr.summary}\n${fr.detail}` : fr.summary);
      res.dir = "auto";
      if (isOpen) res.style.whiteSpace = "pre-line";
      if (fr.detail) {
        res.classList.add("expandable");
        res.title = "Click to expand";
        res.addEventListener("click", () => {
          const nowOpen = !turn.open.has(i);
          if (nowOpen) turn.open.add(i); else turn.open.delete(i);
          res.classList.toggle("open", nowOpen);
          res.style.whiteSpace = nowOpen ? "pre-line" : "";
          res.textContent = nowOpen ? `${fr.summary}\n${fr.detail}` : fr.summary;
        });
      }
      body.append(res);
    }
    const mark = { ok: "✓", error: "!", denied: "✕", wait: "…", run: "" }[state];
    li.append(h("span", "s-ico", info.icon), body, h("span", "s-state", mark));
    turn.steps.append(li);
  });
  turn.shown = steps.length; // only rows that are new play the entrance animation
}

function buildCard(pending) {
  const risk = RISK[pending.tool] || { level: "info", badge: "Needs approval", title: `Run ${pending.tool}` };
  const ctx = pending.context || {};
  const args = pending.args || {};
  const card = h("section", `card ${risk.level}`);
  card.setAttribute("aria-label", "Approval needed");

  const head = h("div", "card-head");
  head.append(h("span", "badge", risk.badge), h("h3", "", risk.title));
  card.append(head);

  if (ctx.email_subject || ctx.note) {
    const target = h("div", "target");
    const subj = h("div", "t-subject", ctx.email_subject || ctx.note);
    subj.dir = "auto";
    target.append(subj);
    if (ctx.email_from) target.append(h("div", "t-from", `From ${ctx.email_from}`));
    card.append(target);
  }

  if (typeof args.body === "string") {
    const mail = h("div", "mail");
    const to = h("div", "mail-to", "To: ");
    to.append(h("b", "", args.to || ctx.draft_to || "the original sender"));
    mail.append(to);
    if (args.subject) {
      const sub = h("div", "mail-to", "Subject: ");
      sub.append(h("b", "", args.subject));
      mail.append(sub);
    }
    const body = h("pre", "mail-body", args.body);
    body.dir = "auto";
    mail.append(body);
    card.append(mail);
  }

  const raw = h("details", "raw");
  const shown = { ...args };
  delete shown.body;
  raw.append(h("summary", "", "Technical details"), h("pre", "", `${pending.tool}(${JSON.stringify(shown)})`));
  card.append(raw);

  const actions = h("div", "actions");
  const deny = h("button", "deny", "Deny");
  const approve = h("button", "approve", "Approve");
  deny.type = approve.type = "button";
  deny.addEventListener("click", () => decide(false, deny, approve));
  approve.addEventListener("click", () => decide(true, deny, approve));
  actions.append(deny, approve);
  card.append(actions);
  return card;
}

function renderApproval(turn, pending) {
  const key = pending ? JSON.stringify([pending.tool, pending.args]) : "";
  if (key === turn.pendingKey) return; // same card: keep it (keeps focus and scroll)
  turn.pendingKey = key;
  turn.approval.replaceChildren();
  if (pending) turn.approval.append(buildCard(pending));
}

function plural(k, word) {
  return `${k} ${word}${k === 1 ? "" : "s"}`;
}

function metaText(state) {
  const s = state.stats || {};
  const parts = [plural(s.steps ?? 0, "step"), plural(s.writes ?? 0, "change"), `${state.elapsed_s ?? 0}s`];
  if (state.stop_reason) parts.push("stopped early (limit reached)");
  return parts.join(" · ");
}

function showAnswer(turn, text, meta, isError) {
  turn.bot.hidden = false;
  turn.bot.classList.toggle("error", !!isError);
  renderMarkdown(turn.answer, text);
  turn.meta.textContent = meta || "";
  turn.meta.hidden = !meta;
}

function updateTurn(turn, state) {
  const near = el.chat.scrollHeight - el.chat.scrollTop - el.chat.clientHeight < 160;
  renderSteps(turn, state.trace || [], state.pending);
  renderApproval(turn, state.pending);
  turn.typing.hidden = state.status !== "running";
  if (state.status === "done") showAnswer(turn, state.final || "", metaText(state), false);
  if (state.status === "error") showAnswer(turn, state.error || "The run failed.", "", true);
  if (near || state.pending) scrollDown(true);
}

// ---------- run lifecycle ----------

function writesIn(state) {
  return (state.trace || []).filter((t) => t.kind === "result" && t.wrote).length;
}

function refreshGmailTab() {
  try {
    chrome.tabs.query({ url: "https://mail.google.com/*" }, (tabs) => {
      for (const tab of tabs || []) chrome.tabs.sendMessage(tab.id, { type: "refresh-inbox" }).catch?.(() => {});
    });
  } catch (_) { /* not inside Chrome: ignore */ }
}

function render(state) {
  if (!live) return;
  updateTurn(live.turn, state);
  const w = writesIn(state);
  if (w > live.lastWrites) refreshGmailTab();
  live.lastWrites = w;
  live.steps = describeSteps(state.trace);
  live.writes = writesDone(state.trace);

  if (state.status === "running") setStatus("Thinking… press ■ or Esc to stop");
  if (state.status === "awaiting_approval") setStatus("Waiting for you · ■ stops the run", "wait");
  if (state.status === "done" || state.status === "error") {
    const failed = state.status === "error";
    history.push({
      request: live.request,
      final: failed ? state.error || "The run failed." : state.final || "",
      error: failed,
      meta: failed ? "" : metaText(state),
      summary: !failed && live.writes ? `[Writes in this task: ${live.writes}]\n${state.final || ""}` : "",
    });
    persist();
    live = null;
    setBusy(false);
    setStatus(failed ? "Something went wrong" : "Ready", failed ? "bad" : "");
  }
}

function stopPolling() {
  if (timer) { clearInterval(timer); timer = null; }
}

function startPolling() {
  stopPolling();
  timer = setInterval(async () => {
    if (!live) return stopPolling();
    try {
      const state = await api(`/runs/${live.runId}`);
      render(state);
      if (state.status !== "running") stopPolling(); // approval pending, done or error
    } catch (e) {
      stopPolling();
      if (live) showAnswer(live.turn, e.message, "", true);
      live = null;
      setBusy(false);
      setStatus("Disconnected", "bad");
    }
  }, POLL_MS);
}

async function send(text) {
  text = text.trim();
  if (!text || live) return;
  el.welcome.hidden = true;
  const turn = newTurn(text);
  el.turns.append(turn.root);
  scrollDown(true);
  el.request.value = "";
  autosize();
  setBusy(true);
  setStatus("Thinking…");
  const run = (live = { turn, request: text, runId: null, lastWrites: 0 });
  try {
    const state = await api("/runs", { method: "POST", body: JSON.stringify({ request: text, session_id: sessionId, history: memoryForServer() }) });
    if (live !== run) { // the user pressed Stop while the run was starting
      try { await api(`/runs/${state.run_id}/stop`, { method: "POST" }); } catch (_) { /* ok */ }
      return;
    }
    run.runId = state.run_id;
    startPolling();
  } catch (e) {
    if (live !== run) return;
    turn.typing.hidden = true;
    showAnswer(turn, e.message, "", true);
    live = null;
    setBusy(false);
    setStatus("Could not start", "bad");
  }
}

async function stopRun() {
  if (!live) return;
  const run = live;
  live = null; // free the panel at once
  stopPolling();
  const t = run.turn;
  t.typing.hidden = true;
  t.approval.replaceChildren();
  t.pendingKey = "";
  const note = run.lastWrites
    ? `Stopped by you. ${plural(run.lastWrites, "change")} already made.`
    : "Stopped by you. Nothing was changed.";
  showAnswer(t, note, "", false);
  history.push({ request: run.request, final: note, error: false, stopped: true, meta: "",
    summary: `Stopped by the user before it finished. Steps so far: ${run.steps || "none"}. Writes: ${run.writes || "none"}. ${note}` });
  persist();
  setBusy(false);
  setStatus("Stopped");
  try {
    if (run.runId) await api(`/runs/${run.runId}/stop`, { method: "POST" });
  } catch (_) { /* server gone: the run cannot write without an approval anyway */ }
}

async function decide(approved, deny, approve) {
  if (!live) return;
  deny.disabled = approve.disabled = true;
  try {
    const state = await api(`/runs/${live.runId}/decision`, { method: "POST", body: JSON.stringify({ approved }) });
    render(state);
    startPolling();
  } catch (e) {
    deny.disabled = approve.disabled = false;
    setStatus(e.message, "bad");
  }
}

// ---------- composer ----------

function autosize() {
  el.request.style.height = "auto";
  el.request.style.height = Math.min(el.request.scrollHeight, 140) + "px";
  const left = 1000 - el.request.value.length;
  el.count.textContent = left < 200 ? `${left} left` : "";
}

el.request.addEventListener("input", autosize);
el.request.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send(el.request.value);
  }
});
el.compose.addEventListener("submit", (e) => {
  e.preventDefault();
  if (live) stopRun(); else send(el.request.value);
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && live) stopRun(); });
document.querySelectorAll(".chip").forEach((b) => b.addEventListener("click", () => send(b.dataset.text)));

// ---------- new chat, settings, connection ----------

function renderHistory() {
  el.turns.replaceChildren();
  for (const rec of history) {
    const turn = newTurn(rec.request);
    turn.typing.hidden = true;
    showAnswer(turn, rec.final, rec.meta, rec.error);
    el.turns.append(turn.root);
  }
  el.welcome.hidden = history.length > 0;
}

function startNewChat() {
  if (live) return;
  const hadChat = history.length > 0;
  persist(); // the chat we leave stays in the history list
  history = [];
  sessionId = crypto.randomUUID();
  persist();
  renderHistory();
  setStatus(hadChat ? "Chat saved in the history" : "Ready");
}
el.newChat.addEventListener("click", startNewChat);

function toggleSettings(open) {
  el.settings.hidden = !open;
  el.toggle.setAttribute("aria-expanded", String(open));
}
el.toggle.addEventListener("click", () => toggleSettings(el.settings.hidden));
el.pill.addEventListener("click", () => toggleSettings(el.settings.hidden));

el.save.addEventListener("click", async () => {
  cfg = { baseUrl: el.baseUrl.value.trim() || DEFAULTS.baseUrl, token: el.token.value.trim() };
  await chrome.storage.local.set({ cfg });
  toggleSettings(false);
  checkConnection();
});

async function checkConnection() {
  el.pill.dataset.state = "unknown";
  el.account.textContent = "Connecting…";
  if (!cfg.token) {
    el.pill.dataset.state = "bad";
    el.account.textContent = "Add your API token in Settings";
    toggleSettings(true);
    return;
  }
  try {
    const health = await api("/health");
    el.pill.dataset.state = "ok";
    el.account.textContent = `Connected to ${health.account}`;
  } catch (e) {
    el.pill.dataset.state = "bad";
    el.account.textContent = e.message;
  }
}

// ---------- chat history list ----------

function memoryForServer() {
  // the last exchanges, so the server can rebuild its memory of this chat after a restart
  return history.filter((t) => !t.error && (t.summary || t.final)).slice(-10)
    .map((t) => ({ request: t.request.slice(0, 1000), final: (t.summary || t.final).slice(0, 6000) }));
}

function timeLabel(ts) {
  try { return new Date(ts).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }); }
  catch (_) { return ""; }
}

function renderChatList() {
  el.drawerList.replaceChildren();
  if (!chats.length) {
    el.drawerList.append(h("p", "empty", "No saved chats yet. Your conversations will appear here."));
    return;
  }
  for (const c of chats) {
    const row = h("div", "chat-row" + (c.id === sessionId ? " current" : ""));
    const open = h("button", "chat-open");
    open.type = "button";
    const title = h("span", "chat-title", c.title || "Chat");
    title.dir = "auto";
    const n = c.turns.length;
    open.append(title, h("span", "chat-sub", `${timeLabel(c.updated)} · ${n} ${n === 1 ? "message" : "messages"}` + (c.id === sessionId ? " · open now" : "")));
    open.addEventListener("click", () => openChat(c.id));
    const del = h("button", "chat-del", "🗑");
    del.type = "button";
    del.title = "Delete this chat";
    del.setAttribute("aria-label", "Delete this chat");
    let armed = null;
    del.addEventListener("click", () => {
      if (!armed) { // first click only arms it, so a misclick cannot delete a chat
        del.textContent = "Delete?";
        del.classList.add("armed");
        armed = setTimeout(() => { del.textContent = "🗑"; del.classList.remove("armed"); armed = null; }, 3000);
        return;
      }
      clearTimeout(armed);
      deleteChat(c.id);
    });
    row.append(open, del);
    el.drawerList.append(row);
  }
}

function toggleDrawer(open) {
  if (open) renderChatList();
  el.drawer.hidden = !open;
  el.chat.hidden = open;
  el.compose.hidden = open;
}

function openChat(id) {
  const c = chats.find((x) => x.id === id);
  if (!c || live) return;
  sessionId = c.id;
  history = c.turns.slice();
  persist();
  renderHistory();
  toggleDrawer(false);
  setStatus("Ready");
}

async function deleteChat(id) {
  chats = chats.filter((c) => c.id !== id);
  if (id === sessionId) { history = []; sessionId = crypto.randomUUID(); renderHistory(); }
  try { await chrome.storage.local.set({ chats }); } catch (_) { /* ok */ }
  renderChatList();
}

el.historyBtn.addEventListener("click", () => toggleDrawer(el.drawer.hidden));
el.drawerClose.addEventListener("click", () => toggleDrawer(false));

// ---------- markdown (safe: builds DOM nodes, never innerHTML) ----------
// Handles: headings, paragraphs, **bold**, *italic*, `code`, bullet and numbered lists (nested),
// tables, fenced code, quotes and rules. Links are deliberately NOT made clickable: this text is
// written by the model, which may have been steered by an attacker's email.

function inlineMd(parent, text) {
  const re = /(\*\*[^*\n]+\*\*|`[^`\n]+`|\*[^*\s][^*\n]*\*)/g;
  let last = 0, m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) parent.append(text.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith("**")) parent.append(h("strong", "", tok.slice(2, -2)));
    else if (tok.startsWith("`")) parent.append(h("code", "", tok.slice(1, -1)));
    else parent.append(h("em", "", tok.slice(1, -1)));
    last = m.index + tok.length;
  }
  if (last < text.length) parent.append(text.slice(last));
}

const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

function splitRow(line) {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
}

function buildTable(box, head, rows) {
  // 4+ columns do not fit a side panel: the CSS turns each row into a labelled card ("stack").
  const wrap = h("div", "md-table-wrap");
  const table = h("table", "md-table" + (head.length >= 4 ? " stack" : ""));
  const thead = h("thead");
  const trh = h("tr");
  head.forEach((c) => {
    const th = h("th");
    th.dir = "auto";
    inlineMd(th, c);
    trh.append(th);
  });
  thead.append(trh);
  const tbody = h("tbody");
  rows.forEach((cells) => {
    const tr = h("tr");
    head.forEach((label, k) => {
      const td = h("td");
      td.dir = "auto";
      td.dataset.label = label.replace(/\*\*|`/g, "");
      inlineMd(td, cells[k] || "");
      tr.append(td);
    });
    tbody.append(tr);
  });
  table.append(thead, tbody);
  wrap.append(table);
  box.append(wrap);
}

function renderMarkdown(box, text) {
  box.replaceChildren();
  const lines = String(text).replace(/\r\n?/g, "\n").split("\n");
  let para = null;
  let stack = []; // open lists: { el, indent, tag }
  const closeBlocks = () => { para = null; stack = []; };
  const openList = (tag, indent, start) => {
    const l = h(tag);
    l.dir = "auto";
    if (tag === "ol" && start > 1) l.start = start;
    const parent = stack.length ? stack[stack.length - 1].el.lastElementChild : null;
    (parent || box).append(l);
    stack.push({ el: l, indent, tag });
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i].trimEnd();
    let m;
    if (!line.trim()) { closeBlocks(); i++; continue; }

    // fenced code block
    if (/^\s*```/.test(line)) {
      closeBlocks();
      const code = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i++]);
      i++; // closing fence
      const pre = h("pre", "md-code");
      pre.append(h("code", "", code.join("\n")));
      box.append(pre);
      continue;
    }

    // table: a header row, then a |---|---| row with the same number of cells
    if (line.includes("|") && i + 1 < lines.length && lines[i + 1].includes("|") && TABLE_SEP.test(lines[i + 1])) {
      const head = splitRow(line);
      if (splitRow(lines[i + 1]).length === head.length) {
        closeBlocks();
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes("|")) rows.push(splitRow(lines[i++]));
        buildTable(box, head, rows);
        continue;
      }
    }

    // horizontal rule
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      closeBlocks();
      box.append(h("hr", "md-hr"));
      i++;
      continue;
    }

    // heading
    if ((m = line.match(/^\s{0,3}#{1,6}\s+(.*)$/))) {
      closeBlocks();
      const hd = h("h4", "md-h");
      hd.dir = "auto";
      inlineMd(hd, m[1]);
      box.append(hd);
      i++;
      continue;
    }

    // quote
    if (/^\s*>/.test(line)) {
      closeBlocks();
      const bq = h("blockquote", "md-quote");
      bq.dir = "auto";
      let first = true;
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        if (!first) bq.append(document.createElement("br"));
        inlineMd(bq, lines[i].replace(/^\s*>\s?/, "").trim());
        first = false;
        i++;
      }
      box.append(bq);
      continue;
    }

    // bullet / numbered list item (indentation nests)
    if ((m = line.match(/^(\s*)([-*•]|\d+[.)])\s+(.*)$/))) {
      para = null;
      const indent = m[1].replace(/\t/g, "    ").length;
      const tag = /\d/.test(m[2]) ? "ol" : "ul";
      while (stack.length && indent < stack[stack.length - 1].indent) stack.pop();
      let top = stack[stack.length - 1];
      if (top && indent === top.indent && top.tag !== tag) { stack.pop(); top = null; }
      if (!top || indent > top.indent) openList(tag, indent, parseInt(m[2], 10));
      const item = h("li");
      inlineMd(item, m[3]);
      stack[stack.length - 1].el.append(item);
      i++;
      continue;
    }

    // paragraph (single line breaks inside it are kept)
    stack = [];
    if (!para) {
      para = h("p");
      para.dir = "auto";
      box.append(para);
    } else {
      para.append(document.createElement("br"));
    }
    inlineMd(para, line.trim());
    i++;
  }
}

(async function init() {
  const saved = await chrome.storage.local.get("cfg");
  cfg = { ...DEFAULTS, ...(saved.cfg || {}) };
  el.baseUrl.value = cfg.baseUrl;
  el.token.value = cfg.token;
  const store = await loadStore();
  chats = store.saved;
  sessionId = store.sid || crypto.randomUUID();
  const open = chats.find((c) => c.id === sessionId);
  history = open ? open.turns.slice() : [];
  renderHistory();
  autosize();
  checkConnection();
})();
