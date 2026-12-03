// The whole chat page. main.py sends a nearly empty HTML page that loads this file.

const SUGGESTIONS = [
  "What does my report say in simple words?",
  "What is normal in my report?",
  "Which medical words should I know?",
  "What should I ask my doctor?",
];
const NOTE = "This AI assistant explains your report and can make mistakes. It is not medical advice: ask your doctor " +
             "before you act on it. Please do not type your name or phone number.";
const NO_CONNECTION = "The connection was lost. Please try again.";

// ---------- colours and layout ----------
const css = new CSSStyleSheet();
css.replaceSync(`
  :root { color-scheme:dark; --bg:#0e0f12; --card:#1d2026; --ink:#e9ecf2; --soft:#a9b1c0; --line:#343a46; --main:#a8c0ff; --err:#ffa198; }
  * { box-sizing:border-box; }
  [hidden] { display:none !important; }
  html { background:var(--bg); }
  body { margin:0; height:100vh; height:100dvh; overflow-y:auto; display:flex; flex-direction:column; color:var(--ink);
         font:17px/1.5 system-ui, sans-serif; }

  /* the AI glow: two soft lights behind everything, drifting slowly, brighter while an answer is being written */
  .glow { position:fixed; inset:0; z-index:-1; overflow:hidden; pointer-events:none; opacity:.75; transition:opacity 1s; }
  .glow::before, .glow::after { content:""; position:absolute; left:50%; top:56%; width:max(90vw, 620px); height:max(75vh, 560px);
         margin-left:calc(max(90vw, 620px) / -2); margin-top:calc(max(75vh, 560px) / -2); }
  .glow::before { background:radial-gradient(closest-side, rgba(38,74,200,.62), rgba(30,56,150,.28) 50%, transparent); animation:drift 16s ease-in-out infinite alternate; }
  .glow::after  { background:radial-gradient(closest-side, rgba(96,62,190,.34), transparent 75%); animation:drift 22s ease-in-out infinite alternate-reverse; }
  .thinking .glow { opacity:1; }
  .thinking .glow::before { animation-duration:5s; }
  @keyframes drift { from { transform:translate(-9%, 6%) scale(.9); } to { transform:translate(9%, -6%) scale(1.08); } }
  @media (prefers-reduced-motion: reduce) { .glow::before, .glow::after { animation:none; } }

  .wide { max-width:760px; margin:0 auto; width:100%; padding-left:16px; padding-right:16px; }
  .top { display:flex; justify-content:space-between; align-items:center; gap:12px; }
  header { padding:12px 0; }
  h1 { font-size:18px; font-weight:500; margin:0; }
  .brand img { display:block; height:30px; }
  .hello img { display:block; height:64px; margin:0 auto 20px; filter:drop-shadow(0 0 22px rgba(110,165,255,.75)); }
  .hello { font-size:clamp(27px, 5vw, 38px); line-height:1.25; font-weight:400; text-align:center; margin-top:auto; margin-bottom:28px; }
  button { font:inherit; cursor:pointer; border-radius:22px; min-height:44px; padding:8px 16px; border:1px solid var(--line);
           background:rgba(29,32,38,.7); color:var(--ink); }
  button:hover:enabled { border-color:var(--main); }
  button:disabled { opacity:.5; cursor:default; }
  :focus-visible { outline:2px solid var(--main); outline-offset:2px; }
  main { flex:1; min-height:0; overflow-y:auto; }
  .msg { white-space:pre-wrap; overflow-wrap:anywhere; padding:10px 16px; border-radius:18px; margin:0 0 14px; max-width:88%; width:fit-content; }
  .me { background:#2b417f; margin-left:auto; }
  .bot { background:rgba(29,32,38,.88); border:1px solid var(--line); }
  .error { color:var(--err); }
  .suggest { display:flex; flex-direction:column; align-items:flex-start; gap:4px; margin-top:16px; margin-bottom:auto; }
  .suggest button { text-align:left; background:transparent; border-color:transparent; }
  .suggest button:hover { background:rgba(255,255,255,.08); }
  .box { display:flex; gap:8px; padding:8px; border-radius:32px; background:var(--card); border:1px solid var(--line);
         box-shadow:0 0 44px rgba(64,104,255,.22); }
  .box:focus-within { border-color:var(--main); }
  input { flex:1; min-width:0; font:inherit; min-height:44px; padding:8px 14px; border:0; outline:0; background:transparent; color:var(--ink); }
  input:focus-visible { outline:0; }                      /* the rounded box shows the focus instead */
  .box:focus-within { box-shadow:0 0 54px rgba(84,124,255,.38); }
  input::placeholder { color:var(--soft); opacity:1; }
  .send { background:var(--main); color:#10182c; border-color:var(--main); }
  .note { font-size:14px; color:var(--soft); margin-top:12px; margin-bottom:12px; text-align:center; }
  dialog { width:min(720px, 94vw); max-height:88vh; border:1px solid var(--line); border-radius:18px; padding:18px;
           background:var(--card); color:var(--ink); }
  dialog::backdrop { background:rgba(0,0,0,.6); }
  pre { white-space:pre-wrap; overflow-wrap:anywhere; font:inherit; margin:12px 0 0; }
`);
document.adoptedStyleSheets = [css];

// ---------- building the page ----------
// el("button", {type: "button"}, "Send") makes one element. Text is always added as text, never as code.
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

const log = el("div", { className: "wide", role: "log" });
const scroller = el("main", { hidden: true }, log);                                // appears with the first question
const hello = el("h2", { className: "hello wide" }, el("img", { src: "/icon.png", alt: "" }), "What would you like to know about your report?");
const suggest = el("div", { className: "suggest wide" },
  ...SUGGESTIONS.map(text => el("button", { type: "button", onclick: () => ask(text) }, text)));

const input = el("input", { maxLength: 500, autocomplete: "off", placeholder: "Type your question", ariaLabel: "Your question" });
const send = el("button", { className: "send" }, "Send");
const form = el("form", { className: "wide", onsubmit: submit }, el("div", { className: "box" }, input, send));

const reportText = el("pre");
const dialog = el("dialog", { ariaLabel: "Your report" },
  el("div", { className: "top" }, el("h1", {}, "Your report"),
    el("button", { type: "button", onclick: () => dialog.close() }, "Close")),
  reportText);

document.body.append(
  el("div", { className: "glow" }),
  el("header", {}, el("div", { className: "wide top" }, el("h1", { className: "brand" }, el("img", { src: "/logo1.png", alt: "Onix AI" })),
    el("button", { type: "button", onclick: viewReport }, "View report"))),
  scroller, hello, form, suggest,
  el("p", { className: "note wide" }, NOTE),
  dialog);

// ---------- talking to our server ----------
const base = location.pathname.replace(/\/$/, "");     // /r/<code>
let busy = false;

function toBottom() { scroller.scrollTop = scroller.scrollHeight; }

function addMessage(kind, text) {
  const message = el("div", { className: "msg " + kind }, text);
  log.append(message);
  toBottom();
  return message;
}

// Calls onEvent for each {"type": "text" | "done" | "error", "value": ...} line as it arrives.
async function readLines(body, onEvent) {
  const reader = body.getReader(), decoder = new TextDecoder();
  let rest = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    rest += decoder.decode(value, { stream: true });
    const lines = rest.split("\n");
    rest = lines.pop();
    lines.filter(Boolean).forEach(line => onEvent(JSON.parse(line)));
  }
}

async function ask(question) {
  if (busy) return;
  busy = send.disabled = hello.hidden = suggest.hidden = true;
  scroller.hidden = false;
  document.body.classList.add("thinking");
  log.ariaBusy = "true";
  addMessage("me", question);
  const out = addMessage("bot", "Reading your report…");
  const fail = text => { out.textContent = text; out.classList.add("error"); };   // replaces a half answer
  let answer = "", finished = false;

  try {
    const response = await fetch(base + "/ask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question }),
    });
    if (!response.ok) {
      const problem = await response.json().catch(() => ({}));
      fail(typeof problem.detail === "string" ? problem.detail : "Please try a different question.");
    } else {
      await readLines(response.body, event => {
        if (event.type === "text") {
          const atBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
          answer += event.value;
          out.textContent = answer;
          if (atBottom) toBottom();                    // do not pull the reader down if they scrolled up
        } else {
          finished = true;
          if (event.type === "error") fail(event.value);
        }
      });
      if (!finished) fail(NO_CONNECTION);
    }
  } catch {
    fail(NO_CONNECTION);
  }
  document.body.classList.remove("thinking");
  log.ariaBusy = "false";
  busy = send.disabled = false;
}

function submit(event) {
  event.preventDefault();
  const question = input.value.trim();
  if (!question || busy) return;
  input.value = "";
  ask(question);
}

async function viewReport() {
  reportText.textContent = "Loading…";
  dialog.showModal();
  try {
    const response = await fetch(base + "/report");
    reportText.textContent = response.ok ? await response.text() : "This link is not valid or has expired.";
  } catch {
    reportText.textContent = NO_CONNECTION;
  }
}
