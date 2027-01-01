// Extra controls of docs/try.html on top of the guardian console: creating the
// wallet, keyless mode, replacing a leaked key, and paying for an API. Inlined
// by build-live.mjs at the end of the console's own script.

// ---------- the guided tour: steps tick themselves from chain events ----------
const GUIDE_STORE = "vw-try-guide";
const guideDone = new Set(JSON.parse(localStorage.getItem(GUIDE_STORE) || "[]"));
const GUIDE = {
  propose: { role: "agent", preset: "inject", target: '[data-act="propose"]', seen: (n) => n.has("proposed") },
  veto: { role: "guardian", target: "#pending", seen: (n) => n.has("cancelled") },
  drill: { role: "agent", target: '[data-try="drill"]', seen: (n) => n.has("emergency_stop") },
  recover: { role: "owner", target: '[data-try="rotate"]', seen: (n) => n.has("veto_window_params_updated") && n.has("unfrozen") },
  keyless: { role: "agent", mode: "keyless", target: '[data-try="signed"]' },
};
let guideKey = "";
function updateGuide() {
  if (S && S.mode === "normal") {
    const names = new Set(S.feed.map((f) => f.name));
    for (const [k, g] of Object.entries(GUIDE)) if (g.seen?.(names)) guideDone.add(k);
  }
  const first = isKeyless() && !guideDone.has("keyless") ? "keyless" : null;
  const key = [...guideDone].sort().join() + "|" + first;
  if (key === guideKey && guideKey) return;
  guideKey = key;
  localStorage.setItem(GUIDE_STORE, JSON.stringify([...guideDone]));
  const now = first ?? Object.keys(GUIDE).find((k) => !guideDone.has(k));
  for (const li of $("guide").children) {
    const k = li.dataset.step;
    li.className = guideDone.has(k) ? "done" : k === now ? "now" : "";
    li.querySelector("button")?.remove();
    if (k === now) li.insertAdjacentHTML("beforeend", `<button class="btn quiet" type="button" data-go="${k}">Take me there</button>`);
  }
}
async function goTo(k) {
  const g = GUIDE[k], m = g.mode ?? "normal";
  if (tryMode() !== m) await showMode(m);
  setRole(g.role);
  if (g.preset) { [$("amt").value, $("memo").value] = PRESETS[g.preset]; syncForm(); }
  const el = !hasAccount(m) ? $(m === "keyless" ? "createkeyless" : "createnormal") : document.querySelector(g.target);
  el.scrollIntoView({ block: "center", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  el.focus?.({ preventScroll: true });
}

// ---------- normal / keyless ----------
const MODE_TEXT = {
  normal: "The agent's key can pay small amounts by itself. Larger payments wait for a veto.",
  keyless: "A separate account of yours. Its payment rule has no signers, so the agent's key cannot pay: it can only announce payments. Your owner key still controls the account, so keep that one offline in real use.",
};
const KEYLESS_NOTE = {
  guardian: "You are a guardian. Veto an announced payment, or freeze the rule. You can never make one.",
  agent: "You are the AI agent. Your key can announce payments and nothing else. Try to pay with it.",
  owner: "You own the account. Yours is the only key with power over it, and it is not part of paying.",
};
const isKeyless = () => tryMode() === "keyless";
const hasAccount = (m) => (m === "keyless" ? hasKeyless() : hasNormal());

/** Runs at the end of every refresh(): what reads differently in keyless mode. */
function afterRefresh() {
  updateGuide();
  if (!S || S.mode !== "keyless") return;
  const budget = xlm(S.limits.max_per_window);
  $("how1").parentElement.innerHTML = `<b>The agent announces every payment</b> <span id="how1">with a reason. Its key cannot pay.</span>`;
  $("how2").parentElement.innerHTML = `<b>Every payment waits in public,</b> small ones too, <span id="how2"></span>`;
  $("how2").textContent = `for about ${span(S.config.delay_ledgers)}.`;
  if (!S.frozen && !S.pending.some((p) => S.ledger <= p.expiry_ledger)) {
    $("headline").textContent = "The agent's key can't pay from here.";
    $("subline").textContent = "Only a payment that was announced, waited in public and was not vetoed can go out.";
  }
  setHtml("rules", `
    <li><b>${S.signers} signers</b> on the payment rule, read from the chain just now.</li>
    <li>Every payment waits about ${span(S.config.delay_ledgers)} (${S.config.delay_ledgers} ledgers), small ones too.</li>
    <li>At most ${budget} XLM a day can leave, even if nobody is watching.</li>
    <li>Only ${S.limits.recipients.map(who).join(", ")} can be paid.</li>
    <li>These limits live in the Veto Window contract. Only you, the owner, can change them.</li>`);
}
const normalHow = ["how1", "how2"].map((id) => $(id).parentElement.innerHTML);
function showMode(m) {
  setTryMode(m);
  document.body.classList.toggle("keyless", m === "keyless");
  document.querySelectorAll("[data-mode]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.mode === m)));
  $("modenote").textContent = MODE_TEXT[m];
  $("needkeyless").hidden = m !== "keyless" || hasKeyless();
  $("neednormal").hidden = m !== "normal" || hasNormal();
  $("modebody").hidden = !hasAccount(m);
  // Forget what the other account had on screen.
  S = null; pendingKey = ""; storyKey = ""; historyKey = ""; lastMood = "";
  vetoedNow.clear(); shownCards.clear(); storySeen.clear();
  ["how1", "how2"].forEach((id, i) => ($(id).parentElement.innerHTML = normalHow[i]));
  $("toast").classList.remove("show");
  $("headline").textContent = "Checking the account…";
  $("subline").textContent = "Reading the policy from the chain.";
  $("pending").innerHTML = `<div class="empty">Loading…</div>`;
  $("story").innerHTML = "";
  setRole(role);
  renderSigners();
  updateGuide();
  return hasAccount(m) ? refresh() : undefined;
}
/** Either guardian can veto or freeze alone: pick which one signs. */
function renderSigners() {
  const list = guardians();
  $("signas").hidden = role !== "guardian" || list.length < 2;
  $("signas").innerHTML = "Sign as " + list.map((g, i) =>
    `<button type="button" data-guardian="${g.name}" aria-pressed="${g.on}">Guardian ${i + 1} <small>${short(g.key)}</small></button>`).join("");
}

// ---------- long jobs with visible steps ----------
async function withSteps(btn, listId, failId, job) {
  const items = [...$(listId).children];
  const all = btn.closest("section").querySelectorAll("button");
  all.forEach((b) => (b.disabled = true));
  $(failId).textContent = "";
  $(listId).hidden = false;
  $(listId).scrollIntoView({ block: "nearest" });
  const step = (n) => items.forEach((li, i) => (li.className = i < n ? "done" : i === n ? "doing" : ""));
  try {
    await job(step);
    return true;
  } catch (e) {
    console.error(e);
    $(failId).textContent = `That did not work: ${e.message}. Testnet may be busy: try again. Meanwhile, you can `;
    $(failId).append(Object.assign(document.createElement("a"), { href: "live.html", textContent: "watch our demo account" }), ".");
    return false;
  } finally {
    all.forEach((b) => (b.disabled = false));
    $(listId).hidden = true;
    step(-1);
  }
}
async function enter() {
  document.body.classList.add("ready");
  await showMode(location.hash === "#keyless" || !hasNormal() ? "keyless" : "normal");
}
$("create").addEventListener("click", async () => {
  if (await withSteps($("create"), "steps", "createfail", createWallet)) { await enter(); scrollTo(0, 0); }
});
$("startkeyless").addEventListener("click", async () => {
  if (await withSteps($("startkeyless"), "sksteps", "createfail", createKeyless)) {
    role = "agent";
    document.body.classList.add("ready");
    await showMode("keyless");
    scrollTo(0, 0);
  }
});
$("createnormal").addEventListener("click", async () => {
  if (await withSteps($("createnormal"), "nsteps", "nfail", createWallet)) await showMode("normal");
});
if (location.hash === "#keyless") { $("startkeyless").classList.add("go"); $("create").classList.remove("go"); }
$("createkeyless").addEventListener("click", async () => {
  if (await withSteps($("createkeyless"), "ksteps", "kfail", createKeyless)) { role = "agent"; await showMode("keyless"); }
});
$("restart").addEventListener("click", () => {
  if (!confirm("Forget these test wallets and create new ones? Their test keys are deleted from this browser. The accounts stay on testnet, but nobody will be able to use them.")) return;
  forgetWallet();
  localStorage.removeItem(GUIDE_STORE);
  location.reload();
});

// ---------- paying for an API (HTTP 402) ----------
async function buy(path, btn) {
  const log = $("apilog");
  log.hidden = false;
  log.textContent = "";
  const line = (t) => { log.textContent += (log.textContent ? "\n" : "") + t; log.scrollTop = log.scrollHeight; };
  const all = document.querySelectorAll("[data-api]");
  all.forEach((b) => (b.disabled = true));
  try { await agentBuys(path, line, refresh); } catch (e) { line("failed: " + e.message); }
  all.forEach((b) => (b.disabled = false));
  refresh();
}

document.addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  if (b.dataset.go) return goTo(b.dataset.go);
  if (b.dataset.guardian) { setGuardian(b.dataset.guardian); return renderSigners(); }
  if (b.dataset.role) renderSigners();
  if (b.dataset.mode) return showMode(b.dataset.mode);
  if (b.dataset.api) return buy(b.dataset.api, b);
  const amount = Number($("amt").value);
  const go = (name, body, done) => act("/api/" + name, body, b, done);
  switch (b.dataset.try) {
    case "drill": return go("drill", {}, "15 XLM left before the freeze, then the next payment was refused (#4113). Now replace the key as the Owner, then unfreeze");
    case "rotate": return go("rotate", {}, "Agent key replaced: the new key is on the rule, the leaked one is off");
    case "oldkey": return go("oldkey", {}, "Paid");
    // The step counts only once the contract has refused the agent's key.
    case "signed": return go("signed", {}, "Paid").then((r) => { if (r?.code === 3016) { guideDone.add("keyless"); updateGuide(); } });
    case "unsigned": return go("unsigned", {}, "Paid");
    case "stranger": return go("proposeStranger", { amount, memo: $("memo").value }, "Proposed");
  }
});

["amt", "memo"].forEach((id) => $(id).addEventListener("input", syncForm));
syncForm();
setRole(role);
if (loadWallet()) enter();
setInterval(refresh, 4000);
