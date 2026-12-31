const app = document.getElementById("app");
const NAMES = { user: "You", claude: "Claude", thinking: "Claude's thinking", command: "Claude ran", output: "Result", system: "Hidden system text" };

// Builds elements with text nodes only, so saved text can never run as HTML.
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key in node && key !== "list") node[key] = value;
    else node.setAttribute(key, value);
  }
  node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}
const show = (...nodes) => app.replaceChildren(...nodes);

async function call(path, body) {
  const response = await fetch(`/api/${path}`, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
  const data = await response.json().catch(() => ({ error: "The server sent something unreadable." }));
  if (response.status === 401 && path !== "login") {
    loginView();
    throw new Error("signed out");
  }
  if (!response.ok) throw new Error(data.error ?? "That didn't work.");
  return data;
}

const when = (iso) => new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });

function marked(text) {
  return text.split(/(\u0002[^\u0003]*\u0003)/).map((part) => (part.startsWith("\u0002") ? el("mark", {}, part.slice(1, -1)) : part));
}
function words(query) {
  return [...query.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => (m[1] ?? m[2]).trim()).filter((w) => /[\p{L}\p{N}]/u.test(w));
}
function highlighted(text, query) {
  const terms = words(query).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (!terms.length) return [text];
  return text.split(new RegExp(`(${terms.join("|")})`, "giu")).map((part, i) => (i % 2 ? el("mark", {}, part) : part));
}

function passwordForm({ title, intro, button, autocomplete, submit }) {
  const problem = el("p", { className: "error", role: "alert", hidden: true });
  const input = el("input", { type: "password", name: "password", required: true, autocomplete, minLength: autocomplete === "new-password" ? 10 : 1 });
  const go = el("button", { className: "main" }, button);
  const form = el(
    "form",
    {
      className: "stack",
      onsubmit: async (event) => {
        event.preventDefault();
        go.disabled = true;
        problem.hidden = true;
        try {
          await submit(input.value);
        } catch (error) {
          problem.textContent = error.message;
          problem.hidden = false;
        }
        go.disabled = false;
      },
    },
    el("h1", {}, title),
    intro && el("p", { className: "quiet" }, intro),
    el("input", { type: "text", name: "username", value: "code-sessions", autocomplete: "username", hidden: true, readOnly: true }),
    el("label", {}, "Password", input),
    problem,
    go,
  );
  show(form);
  input.focus();
}

function loginView() {
  passwordForm({
    title: "Code sessions",
    button: "Sign in",
    autocomplete: "current-password",
    submit: async (password) => {
      await call("login", { password });
      route();
    },
  });
}

function keyPanel(key, done) {
  const line = `CODE_SESSIONS_KEY=${key}`;
  const copy = el("button", { className: "main", onclick: async () => { await navigator.clipboard.writeText(line); copy.textContent = "Copied"; } }, "Copy this line");
  show(
    el(
      "div",
      { className: "gap" },
      el("h1", {}, "Your saving key"),
      el("p", {}, "Add this line to your cloud environment's environment variables. It can only add sessions, never read them. It's shown once."),
      el("div", { className: "key" }, line),
      el("div", { className: "row" }, copy, el("button", { onclick: done }, "Done, open my sessions")),
    ),
  );
}

function setupView() {
  const code = location.hash.slice(1);
  passwordForm({
    title: "Set up Code sessions",
    intro: "Choose a password for this page, at least 10 characters.",
    button: "Save password",
    autocomplete: "new-password",
    submit: async (password) => {
      const { key } = await call("setup", { code, password });
      history.replaceState(null, "", "/");
      keyPanel(key, route);
    },
  });
}

const state = { q: "", scope: "work", repo: "", scheduled: false };
let searchRun = 0;

function searchView() {
  const list = el("ul", { className: "list" });
  const status = el("p", { className: "quiet small", role: "status" });
  const scheduled = el("button", { className: "plain small", hidden: true, onclick: () => { state.scheduled = !state.scheduled; load(); } });
  const more = el("button", { hidden: true, onclick: () => load(list.children.length) }, "Show more");
  const input = el("input", { type: "search", name: "q", value: state.q, placeholder: "Search your sessions", "aria-label": "Search your sessions", autocapitalize: "off", autocomplete: "off", spellcheck: false, enterKeyHint: "search" });
  const scope = el("select", { "aria-label": "What to search" }, el("option", { value: "work" }, "Chat + commands"), el("option", { value: "talk" }, "Chat only"), el("option", { value: "all" }, "+ hidden text"));
  scope.value = state.scope;
  const repo = el("select", { "aria-label": "Repository" }, el("option", { value: "" }, "All repos"));

  async function load(offset = 0) {
    const run = ++searchRun;
    status.textContent = "Searching…";
    try {
      const data = await call(`search?${new URLSearchParams({ ...state, offset })}`);
      if (run !== searchRun) return;
      if (!offset) list.replaceChildren();
      list.append(...data.sessions.map(sessionItem));
      more.hidden = !data.more;
      scheduled.hidden = !data.scheduled;
      scheduled.textContent = `${state.scheduled ? "Hide" : "Show"} scheduled sessions (${data.scheduled})`;
      status.textContent = list.children.length ? (state.q ? "" : "Newest first") : state.q ? `Nothing found for “${state.q}”.${words(state.q).length > 1 ? " All the words have to be in the same message, so try fewer." : ""}` : data.scheduled ? "Only scheduled sessions here." : "No sessions saved yet. New ones appear after Claude's first reply.";
    } catch (error) {
      if (run === searchRun) status.textContent = error.message;
    }
  }
  let timer;
  const changed = () => {
    Object.assign(state, { q: input.value.trim(), scope: scope.value, repo: repo.value });
    sessionStorage.setItem("search", JSON.stringify({ ...state, scheduled: false })); // hidden again after a reload
    load();
  };
  input.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(changed, 300); });
  scope.addEventListener("change", changed);
  repo.addEventListener("change", changed);

  show(
    el("div", { className: "row spread" }, el("h1", {}, "Code sessions"),
      el("div", { className: "row" },
        el("button", { className: "plain small", onclick: async () => { if (confirm("Make a new saving key? The old one stops working right away.")) keyPanel((await call("new-key", {})).key, route); } }, "New key"),
        el("button", { className: "plain small", onclick: async () => { await call("logout", {}); loginView(); } }, "Sign out"))),
    el("form", { className: "bar", role: "search", onsubmit: (event) => { event.preventDefault(); clearTimeout(timer); changed(); input.blur(); } }, input, el("div", { className: "row" }, scope, repo)),
    el("div", { className: "row spread" }, status, scheduled), list, more,
  );
  call("repos").then(({ repos }) => {
    repo.append(...repos.map((r) => el("option", { value: r }, r)));
    repo.value = repos.includes(state.repo) ? state.repo : "";
  }, () => {});
  load();
}

const sessionUrl = (id, n) => `#/session/${encodeURIComponent(id)}${n ? `/${n}` : ""}`;
const openLink = (s) => s.link && el("a", { href: s.link, target: "_blank", rel: "noopener" }, "Open in Claude");
const nameOf = (s) => s.task || s.title || "Untitled session";
const about = (s) => [s.task && "Scheduled", s.repo, s.branch, s.source === "vm" ? "VM" : "", when(s.last_at)].filter(Boolean).join(" · ");

function sessionItem(s) {
  return el("li", { className: "item" },
    el("h2", {}, el("a", { href: sessionUrl(s.id, s.hits[0]?.n) }, nameOf(s))),
    el("div", { className: "row spread small quiet" }, el("span", {}, about(s)), openLink(s)),
    s.hits.map((h) => el("a", { className: "hit", href: sessionUrl(s.id, h.n) }, el("b", {}, NAMES[h.kind] + (h.tool ? ` (${h.tool})` : "")), el("div", { className: h.kind === "command" || h.kind === "output" ? "code" : "" }, marked(h.text)))),
    s.total > 3 && el("span", { className: "small quiet" }, `${s.total} matches in this session`));
}

const heading = (p) => `${p.agent ? "Subagent: " : ""}${NAMES[p.kind]}${p.tool ? ` (${p.tool})` : ""} · ${when(p.at)}`;

function pieceNode(p, target, open) {
  const text = el("div", { className: "text" }, highlighted(p.text, state.q));
  const node = el("article", { className: `piece ${p.kind}${p.n === target ? " found" : ""}`, id: `p${p.n}` }, el("div", { className: "who" }, heading(p)), text);
  if (p.kind !== "user" && p.kind !== "claude" && (p.text.length > 700 || p.text.split("\n").length > 9)) {
    const toggle = el("button", { className: "plain small fold", onclick: () => node.fold(!text.classList.contains("folded")) });
    node.fold = (folded) => {
      text.classList.toggle("folded", folded);
      toggle.textContent = folded ? "Show all" : "Show less";
    };
    node.fold(!open && p.n !== target);
    node.append(toggle);
  }
  return node;
}

// The whole session as plain text, including the parts that aren't loaded on the page yet.
async function sessionText(s, view) {
  const parts = [[nameOf(s), about(s), s.link].filter(Boolean).join("\n")];
  let after = 0, last = "", data;
  do {
    data = await call(`session?${new URLSearchParams({ id: s.id, scope: view, after, size: 500 })}`);
    for (const p of data.pieces) {
      const message = p.id.replace(/:\d+$/, ""); // very long text is saved in chunks: join them again
      if (message === last) parts[parts.length - 1] += p.text;
      else parts.push(`${heading(p)}\n${p.text}`);
      last = message;
      after = p.n;
    }
  } while (data.pieces.length && after < data.last);
  return `${parts.join("\n\n")}\n`;
}

// Safari only allows copying during the tap itself, so it gets a promise for text that is still loading.
function copyLater(text) {
  if (!window.ClipboardItem) return text.then((t) => navigator.clipboard.writeText(t));
  return navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then((t) => new Blob([t], { type: "text/plain" })) })]);
}

async function sessionView(id, target) {
  show(el("p", { className: "quiet" }, "Loading…"));
  const view = state.scope === "all" ? "all" : "work"; // hidden system text only when it was searched for
  let data;
  try {
    data = await call(`session?${new URLSearchParams({ id, scope: view, around: target || 0 })}`);
  } catch (error) {
    if (error.message !== "signed out") show(el("p", { className: "error" }, error.message), el("a", { href: "#/" }, "Back to search"));
    return;
  }
  const { session: s } = data;
  const box = el("div");
  let low, high;
  const earlier = el("button", { onclick: () => page("before") }, "Show earlier");
  const later = el("button", { onclick: () => page("after") }, "Show later");
  let open = false;
  const expand = el("button", { className: "plain", onclick: () => {
    // Keep what is being read in place while everything above it changes height.
    const reading = [...box.children].find((node) => node.getBoundingClientRect().bottom > bar.offsetHeight);
    const top = reading?.getBoundingClientRect().top;
    open = !open;
    for (const node of box.children) node.fold?.(!open);
    expand.textContent = open ? "Collapse all" : "Expand all";
    if (reading && window.scrollY) window.scrollBy({ top: reading.getBoundingClientRect().top - top, behavior: "instant" });
  } }, "Expand all");
  const copy = el("button", { className: "plain", onclick: async () => {
    copy.disabled = true;
    copy.textContent = "Copying…";
    try {
      await copyLater(sessionText(s, view));
      copy.textContent = "Copied";
    } catch {
      copy.textContent = "Couldn't copy";
    }
    copy.disabled = false;
    setTimeout(() => { copy.textContent = "Copy all"; }, 2500);
  } }, "Copy all");
  const ends = () => {
    earlier.hidden = low <= data.first;
    later.hidden = high >= data.last;
    expand.hidden = !box.querySelector(".fold");
  };
  async function page(way) {
    const got = (await call(`session?${new URLSearchParams({ id, scope: view, [way]: way === "before" ? low : high })}`)).pieces;
    if (!got.length) return;
    const nodes = got.map((p) => pieceNode(p, 0, open));
    if (way === "before") {
      const height = document.documentElement.scrollHeight;
      box.prepend(...nodes);
      low = got[0].n;
      window.scrollBy({ top: document.documentElement.scrollHeight - height, behavior: "instant" });
    } else {
      box.append(...nodes);
      high = got.at(-1).n;
    }
    ends();
  }
  function fill(got) {
    data = got;
    box.replaceChildren(...got.pieces.map((p) => pieceNode(p, target, open)));
    [low, high] = [got.pieces[0]?.n ?? 0, got.pieces.at(-1)?.n ?? 0];
    ends();
  }
  // Loads one page from the other end in place of what's shown, so even a huge session stays light.
  const jump = el("button", { className: "plain", onclick: async () => {
    const latest = jump.textContent === "Latest";
    jump.disabled = true;
    try {
      fill(await call(`session?${new URLSearchParams({ id, scope: view, ...(latest && { before: Number.MAX_SAFE_INTEGER }) })}`));
      if (latest) box.lastElementChild?.scrollIntoView({ block: "start", behavior: "instant" });
      else window.scrollTo({ top: 0, behavior: "instant" });
      jump.textContent = latest ? "First" : "Latest";
    } finally {
      jump.disabled = false;
    }
  } }, "Latest");
  fill(data);
  const bar = el("div", { className: "bar" },
    el("div", { className: "row spread tools" }, el("a", { href: "#/", "aria-label": "Back to search" }, "Back"), expand, copy, jump),
    el("h2", {}, nameOf(s)),
    el("div", { className: "small quiet" }, about(s), s.link && " · ", openLink(s)));
  show(
    bar, earlier, box, later,
    el("p", {}, el("button", { className: "danger", onclick: async () => {
      if (!confirm("Delete this saved copy for good? The session in Claude isn't affected.")) return;
      await call("remove", { id });
      location.hash = "#/";
    } }, "Delete this saved copy")),
  );
  box.style.setProperty("--bar", `${bar.offsetHeight}px`);
  if (target) document.getElementById(`p${target}`)?.scrollIntoView({ block: "start", behavior: "instant" });
  else window.scrollTo(0, 0);
}

function route() {
  if (location.pathname === "/setup") return setupView();
  const [, view, id, n] = location.hash.split("/");
  if (view === "session" && id) return sessionView(decodeURIComponent(id), Number(n) || 0);
  return searchView();
}
try { Object.assign(state, JSON.parse(sessionStorage.getItem("search") ?? "{}")); } catch { /* first visit */ }
addEventListener("hashchange", route);
route();
