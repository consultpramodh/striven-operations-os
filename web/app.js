"use strict";
{
  // ---------- basics ----------
  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const money = (n) => (typeof n === "number" ? "$" + n.toLocaleString("en-CA", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "·");
  const today = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const time = (iso) => (iso ? iso.slice(11, 16) : "No time");
  let toastTimer;
  const toast = (msg) => {
    const t = $("toast");
    t.textContent = msg;
    t.style.display = "block";
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.style.display = "none"), 4200);
  };

  async function api(path, body) {
    const res = await fetch(path, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? {} : { "Content-Type": "application/json", "X-Requested-With": "sos" },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "same-origin",
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && path !== "/api/login") {
      showLogin();
      throw new Error(data.error || "Please sign in.");
    }
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  /** Plain words for what the write gate did. */
  function said(outcome) {
    if (!outcome) return "Done";
    switch (outcome.kind) {
      case "CREATED_VERIFIED": return "Done in Striven and checked.";
      case "ALREADY_EXISTS": return "Already done in Striven; nothing sent twice.";
      case "DRY_RUN": return "Dry run: Striven writes are switched off, so nothing was sent.";
      case "BLOCKED": return "Blocked: " + outcome.reason;
      case "REJECTED": return "Striven refused it: " + (outcome.detail || "").slice(0, 160);
      case "AMBIGUOUS": return "Unclear whether Striven saved it. Check Striven before trying again.";
      default: return outcome.kind;
    }
  }

  // ---------- state ----------
  let me = null;
  const S = { lead: null, rec: null, run: null, job: null, fieldJob: null, date: today(), boardSel: null, fresh: false };

  const VIEWS = {
    today: { label: "Today", roles: ["owner", "office"], icon: '<path d="M4 11l8-7 8 7v9H4z" fill="none" stroke="currentColor" stroke-width="2"/>' },
    calls: { label: "Calls", roles: ["owner", "office"], icon: '<path d="M5 4h4l2 5-3 2a11 11 0 0 0 5 5l2-3 5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z" fill="none" stroke="currentColor" stroke-width="2"/>' },
    dispatch: { label: "Dispatch", roles: ["owner", "office"], icon: '<rect x="3" y="4" width="18" height="16" rx="2" fill="none" stroke="currentColor" stroke-width="2"/><path d="M3 9h18M9 4v16" stroke="currentColor" stroke-width="2"/>' },
    field: { label: "My day", roles: ["tech"], icon: '<rect x="7" y="2" width="10" height="20" rx="2" fill="none" stroke="currentColor" stroke-width="2"/><path d="M11 18h2" stroke="currentColor" stroke-width="2"/>' },
    prices: { label: "Price lists", roles: ["owner", "office"], icon: '<path d="M3 12l9-9h8v8l-9 9z" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="16" cy="8" r="1.6" fill="currentColor"/>' },
    receipts: { label: "Receipts", roles: ["owner", "office", "tech"], icon: '<path d="M6 2h12v20l-3-2-3 2-3-2-3 2z" fill="none" stroke="currentColor" stroke-width="2"/><path d="M9 7h6M9 11h6M9 15h4" stroke="currentColor" stroke-width="2"/>' },
    people: { label: "People", roles: ["owner"], icon: '<circle cx="9" cy="8" r="3.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.5a3.5 3.5 0 0 1 0 7M18.5 14.5a6.5 6.5 0 0 1 3 5.5" fill="none" stroke="currentColor" stroke-width="2"/>' },
    owner: { label: "Owner", roles: ["owner"], icon: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2" stroke="currentColor" stroke-width="2" fill="none"/>' },
  };
  const allowed = () => Object.keys(VIEWS).filter((k) => VIEWS[k].roles.includes(me.user.role));
  const current = () => {
    const h = location.hash.slice(1);
    return allowed().includes(h) ? h : allowed()[0];
  };

  function banner() {
    const w = me.writes;
    return w.enabled
      ? `<div class="banner live">Striven writes are ON for: ${esc(w.workflows.join(", ") || "nothing")}. Everything else is a dry run.</div>`
      : `<div class="banner">Dry run: Striven writes are switched off. Reads are live; actions show what would be sent.</div>`;
  }

  async function render() {
    const v = current();
    $("navlinks").innerHTML = allowed()
      .map((k) => `<a href="#${k}" ${k === v ? 'aria-current="page"' : ""}><svg viewBox="0 0 24 24" aria-hidden="true">${VIEWS[k].icon}</svg>${VIEWS[k].label}</a>`)
      .join("");
    $("main").innerHTML = '<p class="m">Loading…</p>';
    try {
      $("main").innerHTML = banner() + (await VIEW[v]());
    } catch (error) {
      $("main").innerHTML = banner() + `<div class="empty"><p class="err">${esc(error.message)}</p><button class="btn" data-act="reload">Try again</button></div>`;
    }
  }

  // ---------- views ----------
  const VIEW = {};

  VIEW.today = async () => {
    const [leads, receipts, problems] = await Promise.all([api("/api/leads"), api("/api/receipts"), api("/api/problems")]);
    let board = null;
    try {
      board = await api(`/api/board?date=${today()}`);
    } catch {}
    const openLeads = leads.filter((l) => l.state === "NEW" || l.state === "NEEDS_REVIEW" || l.state === "AMBIGUOUS");
    const waiting = receipts.filter((r) => ["READY", "NEEDS_REVIEW", "APPROVED", "AMBIGUOUS"].includes(r.state));
    const booked = board ? board.byTech.reduce((n, c) => n + c.jobs.length, 0) : null;
    const d = new Date();
    return `<header class="top"><div><h1>Good ${d.getHours() < 12 ? "morning" : d.getHours() < 17 ? "afternoon" : "evening"}, ${esc(me.user.name.split(" ")[0])}</h1>
      <p class="sub">${d.toLocaleDateString("en-CA", { weekday: "long", month: "long", day: "numeric" })}${board ? ` · ${booked} jobs booked, ${board.unassigned.length} waiting for a technician` : ""}</p></div>
      <div class="act"><button class="btn" data-act="logout">Sign out</button></div></header>
    <div class="kpis">
      <a class="kpi ${openLeads.length ? "hot" : ""}" href="#calls"><b>${openLeads.length}</b><span>calls to handle</span></a>
      <a class="kpi" href="#dispatch"><b>${booked ?? "·"}</b><span>jobs today</span></a>
      <a class="kpi" href="#dispatch"><b>${board ? board.unassigned.length : "·"}</b><span>jobs with no technician</span></a>
      <a class="kpi" href="#receipts"><b>${waiting.length}</b><span>receipts waiting</span></a>
      <a class="kpi ${problems.length ? "hot" : ""}" href="#today"><b>${problems.length}</b><span>Striven problems</span></a>
    </div>
    <div class="grid g2">
      <section class="card"><h2>Today's schedule</h2>${
        board
          ? `<ul class="list">${board.byTech.flatMap((c) => c.jobs.map((j) => ({ j, tech: c.tech.name }))).sort((a, b) => (a.j.start || "").localeCompare(b.j.start || "")).map(({ j, tech }) => `<li><span class="time">${time(j.start)}</span><div><b>${esc(j.customer || j.title)}</b> <span class="m">· ${esc(j.location || "")}</span><div class="m">${esc(j.type)} · ${esc(tech)}</div></div></li>`).join("") || '<li class="m">Nothing booked today.</li>'}</ul>`
          : '<p class="m">The dispatch board needs jobTaskTypeIds in the ops config.</p>'
      }</section>
      <section class="card soft"><h2>Needs you</h2><ul class="list">
        ${problems.map((p) => `<li><span class="tag bad">Striven</span><div><b>${esc(p.plain)}</b><div class="m">${esc(p.workflow)} · ${esc(p.action)} · ${esc(p.by)} · ${new Date(p.at).toLocaleString("en-CA", { dateStyle: "medium", timeStyle: "short" })}</div>${p.detail ? `<div class="m">${esc(p.detail.slice(0, 200))}</div>` : ""}<button class="btn sm" data-act="pack" data-key="${esc(p.key)}">Mark dealt with</button></div></li>`).join("")}
        ${openLeads.filter((l) => l.extraction?.safety_concern || l.extraction?.urgency === "urgent").map((l) => `<li><span class="tag bad">${l.extraction?.safety_concern ? "Safety" : "Urgent"}</span><div><b>${esc(name(l))}</b><div class="m">${esc(l.extraction?.summary || "")}</div><a href="#calls" data-lead="${l.id}">Open call</a></div></li>`).join("")}
        ${waiting.filter((r) => r.state === "NEEDS_REVIEW" || r.state === "AMBIGUOUS").map((r) => `<li><span class="tag warn">Receipt</span><div><b>${esc(r.store || r.id)}</b><div class="m">${esc(r.issues[0]?.message || r.state)}</div><a href="#receipts" data-rec="${r.id}">Review</a></div></li>`).join("") || ""}
      </ul></section>
    </div>`;
  };

  const name = (l) => {
    const e = l.extraction;
    if (!e) return "Unread message";
    return e.company || [e.first_name, e.last_name].filter(Boolean).join(" ") || e.phone || "Unknown caller";
  };

  VIEW.calls = async () => {
    const leads = await api("/api/leads");
    const lead = leads.find((l) => l.id === S.lead) || leads[0];
    const e = lead?.extraction;
    const m = lead?.match;
    const matched = m && (m.status === "MATCHED" || m.status === "CONFIRMED");
    const open = lead && lead.state !== "CLOSED";
    return `<header class="top"><div><h1>Calls and leads</h1><p class="sub">Paste a voicemail, call notes, web form or email. It is read, summarised and matched to a Striven customer.</p></div></header>
    <div class="split">
      <div>
        <form class="card stack" id="leadform">
          <label for="lsrc">Came in by</label>
          <select id="lsrc"><option value="phone">Phone call</option><option value="voicemail">Voicemail</option><option value="web-form">Web form</option><option value="email">Email</option></select>
          <label for="ltext">Message</label><textarea id="ltext" rows="4" required></textarea>
          <button class="btn p" type="submit">Read message</button>
        </form>
        <ul class="pick" style="margin-top:12px">${leads.map((l) => `<li><button data-lead="${l.id}" aria-pressed="${l.id === lead?.id}"><span class="row"><b>${esc(name(l))}</b><span class="m">${new Date(l.receivedAt).toLocaleTimeString("en-CA", { hour: "numeric", minute: "2-digit" })}</span></span><span class="row"><span class="m">${esc(l.source)} · ${esc(l.extraction?.intent || "?")}</span><span class="tag ${l.extraction?.safety_concern ? "bad" : l.state === "ACTIONED" || l.state === "CLOSED" ? "ok" : l.state === "NEEDS_REVIEW" ? "warn" : ""}">${esc(l.state.replace("_", " ").toLowerCase())}</span></span></button></li>`).join("") || '<li class="empty">No messages yet.</li>'}</ul>
      </div>
      ${
        lead
          ? `<section class="card">
        <div class="row2"><h2 style="font-size:24px;margin:0">${esc(name(lead))}</h2>${e ? `<span class="tag ${e.urgency === "urgent" ? "bad" : ""}">${esc(e.intent)} · ${esc(e.urgency)}</span>` : ""}</div>
        ${lead.safetyGuidance ? `<div class="safety">${esc(lead.safetyGuidance)}</div>` : ""}
        ${e ? `<dl class="kv" style="margin-top:10px"><dt>Phone</dt><dd>${esc(e.phone || "·")}</dd><dt>Email</dt><dd>${esc(e.email || "·")}</dd><dt>Address</dt><dd>${esc(e.address || "·")}</dd><dt>Appliance</dt><dd>${esc(e.product_mentioned || "·")}</dd><dt>Times</dt><dd>${esc(e.preferred_times || "·")}</dd></dl><h2 style="margin-top:16px">Summary</h2><p style="margin:0">${esc(e.summary)}</p>` : '<p class="err">This message could not be read. Handle it by hand.</p>'}
        <p class="quote">${esc(lead.text.slice(0, 600))}</p>
        <h2>Striven customer</h2>
        ${matched ? `<p><b>${esc(m.customer.name)}</b> <span class="m">· ${m.how === "phone" ? "matched by phone" : "confirmed"} · ID ${m.customer.id}</span></p>` : m.candidates.length ? `<p class="m">Possible matches. Pick the right one:</p><div class="row2">${m.candidates.map((c) => `<button class="btn" data-confirm="${c.id}">${esc(c.name)} (${c.id})</button>`).join("")}</div>` : '<p class="m">No customer with this phone number.</p>'}
        ${open ? `<div class="row2" style="margin-top:10px"><input type="number" id="custid" placeholder="Striven customer ID" style="width:200px"><button class="btn" data-act="confirmid">Use this customer</button>${!matched && e ? '<button class="btn" data-act="newcust">Create customer in Striven</button>' : ""}</div>` : ""}
        ${open ? `<div class="row2" style="margin-top:16px">
          <button class="btn p" data-act="task" ${!matched || e?.safety_concern ? "disabled" : ""}>Create service task</button>
          <button class="btn p" data-act="opp" ${!matched ? "disabled" : ""}>Create quote opportunity</button>
        </div>
        <div class="row2" style="margin-top:10px"><input type="text" id="closenote" placeholder="How it was handled" style="flex:1;min-width:180px"><button class="btn" data-act="close">Close</button></div>` : ""}
        <h2 style="margin-top:18px">History</h2><ul class="list">${lead.history.map((h) => `<li><span class="m" style="width:130px;flex:none">${new Date(h.at).toLocaleString("en-CA", { dateStyle: "short", timeStyle: "short" })}</span><span>${esc(h.by)}: ${esc(h.note)}</span></li>`).join("")}</ul>
      </section>`
          : '<div class="empty">Paste the first message on the left.</div>'
      }
    </div>`;
  };

  VIEW.dispatch = async () => {
    const b = await api(`/api/board?date=${S.date}${S.fresh ? "&fresh=1" : ""}`);
    S.fresh = false;
    const cols = [{ name: "Unassigned", id: "", jobs: b.unassigned }, ...b.byTech.map((c) => ({ name: c.tech.name, id: c.tech.employeeId, jobs: c.jobs }))];
    const sel = S.boardSel;
    const all = [...b.unassigned, ...b.unscheduled, ...b.byTech.flatMap((c) => c.jobs)];
    const selJob = all.find((j) => j.id === sel);
    const card = (j) => `<button class="job" data-job="${j.id}" aria-pressed="${sel === j.id}"><span class="ty">${esc(j.type)}</span><b>${time(j.start)} · ${esc(j.customer || j.title)}</b><span class="m">${esc(j.title)}</span></button>`;
    return `<header class="top"><div><h1>Dispatch</h1><p class="sub">${sel ? `Pick a technician for job ${sel}, or set its time below` : "Select a job, then the technician to give it to"}</p></div>
      <div class="act"><input type="date" id="bdate" value="${S.date}" aria-label="Day"><button class="btn" data-act="refresh">Refresh</button></div></header>
    ${b.truncated ? '<p class="err">The list of open jobs was cut short, so some jobs may be missing. Ask for openTaskStatusIds to be set in the ops config.</p>' : ""}
    <div class="board" style="grid-template-columns:repeat(${cols.length},minmax(170px,1fr))">${cols.map((c) => `<div class="col ${sel ? "drop" : ""}" data-col="${c.id}"><h3>${esc(c.name)}<span class="m">${c.jobs.length}${c.id ? "/" + me.jobsPerTechPerDay : ""}</span></h3>${c.jobs.map(card).join("") || '<span class="m">Nothing here</span>'}</div>`).join("")}</div>
    ${selJob ? `<section class="card" style="margin-top:16px"><h2>Job ${selJob.id}: ${esc(selJob.title)}</h2><div class="row2"><label for="jstart">Starts</label><input type="datetime-local" id="jstart" value="${esc((selJob.start || S.date + "T09:00").slice(0, 16))}"><button class="btn p" data-act="schedule">Set time</button><button class="btn" data-act="deselect">Cancel</button></div></section>` : ""}
    <section class="card soft" style="margin-top:16px"><h2>Assigned, no time set</h2><div class="grid kpis">${b.unscheduled.map(card).join("") || '<span class="m">None</span>'}</div></section>`;
  };

  // ----- field app with an offline queue -----
  const QKEY = "cfops.queue";
  const JKEY = "cfops.jobs";
  const store = {
    get: (k, d) => {
      try {
        return JSON.parse(localStorage.getItem(k)) ?? d;
      } catch {
        return d;
      }
    },
    set: (k, v) => {
      try {
        localStorage.setItem(k, JSON.stringify(v));
      } catch {}
    },
  };
  const queue = () => store.get(QKEY, []);
  let flushing = false;
  async function flush() {
    if (flushing || !navigator.onLine) return;
    flushing = true;
    try {
      let q = queue();
      while (q.length) {
        const a = q[0];
        try {
          const r = a.kind === "tick" ? await api(`/api/jobs/${a.taskId}/tick`, { itemId: a.itemId, notes: a.notes, clientActionId: a.id }) : await api(`/api/jobs/${a.taskId}/done`, {});
          if (r.outcome?.kind === "AMBIGUOUS" || r.outcome?.kind === "REJECTED" || r.outcome?.kind === "BLOCKED") toast(said(r.outcome));
        } catch (error) {
          if (!navigator.onLine) break;
          toast(`Could not send an update: ${error.message}`);
        }
        q = queue().slice(1);
        store.set(QKEY, q);
      }
    } finally {
      flushing = false;
    }
  }
  addEventListener("online", () => flush().then(() => current() === "field" && render()));
  addEventListener("offline", () => current() === "field" && render());

  VIEW.field = async () => {
    let cache = store.get(JKEY, { date: null, jobs: [], lists: {} });
    if (navigator.onLine) {
      try {
        const jobs = await api(`/api/my/jobs?date=${today()}`);
        const lists = {};
        for (const j of jobs) lists[j.id] = await api(`/api/jobs/${j.id}/checklist`).catch(() => cache.lists[j.id] || []);
        cache = { date: today(), jobs, lists, done: cache.date === today() ? cache.done || {} : {}, ticks: cache.date === today() ? cache.ticks || {} : {} };
        store.set(JKEY, cache);
      } catch (error) {
        if (!cache.jobs.length) throw error;
      }
    }
    const q = queue();
    const j = cache.jobs.find((x) => x.id === S.fieldJob);
    const status = `<span class="pill ${navigator.onLine ? "" : "off"}"><span class="dot"></span>${navigator.onLine ? "Online" : "Offline"}${q.length ? ` · ${q.length} to send` : ""}</span>`;
    if (!j) {
      return `<header class="top"><div><h1>My day</h1><p class="sub">${new Date().toLocaleDateString("en-CA", { weekday: "long", month: "long", day: "numeric" })} · ${status}</p></div><div class="act"><a class="btn" href="#receipts">Snap a receipt</a><button class="btn" data-act="logout">Sign out</button></div></header>
      <div class="pick" style="max-width:560px">${cache.jobs.map((x) => `<button class="pjob ${cache.done?.[x.id] ? "done" : ""}" data-fjob="${x.id}"><span class="m">${esc(x.type)}${cache.done?.[x.id] ? " · done" : ""}</span><b>${time(x.start)} · ${esc(x.customer || x.title)}</b><span class="m">${esc(x.location || x.title)}</span></button>`).join("") || '<div class="empty">No jobs for you today.</div>'}</div>`;
    }
    const items = cache.lists[j.id] || [];
    const ticks = cache.ticks?.[j.id] || {};
    const done = cache.done?.[j.id];
    return `<header class="top"><div><button class="btn" data-act="fback">‹ My day</button><h1 style="margin-top:12px">${esc(j.customer || j.title)}</h1><p class="sub">${esc(j.type)} · ${time(j.start)} · ${status}</p></div></header>
    <section class="card" style="max-width:640px"><h2>${esc(j.title)}</h2><p class="m">${esc(j.location || "")}</p>
      ${items.length ? items.map((it) => `<label class="chk"><input type="checkbox" data-tick="${it.id}" ${ticks[it.id] ? "checked disabled" : ""} ${done ? "disabled" : ""}><span>${esc(it.name)}</span></label>`).join("") : '<p class="m">This job has no checklist in Striven.</p>'}
      <label for="fnote" class="m" style="display:block;margin-top:12px">Note with the next tick</label>
      <textarea id="fnote" rows="2" ${done ? "disabled" : ""}></textarea>
      <button class="btn p" style="margin-top:12px;width:100%" data-act="fdone" ${done || items.some((it) => !ticks[it.id]) ? "disabled" : ""}>${done ? "Completed" : `Complete job (${Object.keys(ticks).length}/${items.length})`}</button>
    </section>`;
  };

  VIEW.prices = async () => {
    const runs = await api("/api/prices");
    const run = S.run ? await api(`/api/prices/${S.run}`) : null;
    const owner = me.user.role === "owner";
    const count = (k) => (run ? run.rows.filter((r) => r.kind === k).length : 0);
    return `<header class="top"><div><h1>Price lists</h1><p class="sub">Load a vendor's price list (CSV with an item number and a cost column), check every change, then update Striven.</p></div></header>
    <div class="grid g2">
      <div>
        <form class="card stack" id="priceform"><label for="pvendor">Vendor</label><input type="text" id="pvendor" required>
          <label class="drop-zone"><input type="file" id="pfile" accept=".csv,text/csv" required><span id="pfname">Choose the price list file (.csv)</span></label>
          <button class="btn p" type="submit">Compare with Striven</button></form>
        <ul class="pick" style="margin-top:12px">${runs.map((r) => `<li><button data-run="${r.id}" aria-pressed="${r.id === S.run}"><span class="row"><b>${esc(r.vendor)}</b><span class="m">${new Date(r.createdAt).toLocaleDateString("en-CA")}</span></span><span class="m">${esc(r.fileName)} · ${r.lines} lines</span></button></li>`).join("")}</ul>
      </div>
      ${
        run
          ? `<section class="card"><h2>${esc(run.vendor)} · ${esc(run.fileName)}</h2>
        ${[["Cost up", "UP"], ["Cost down", "DOWN"], ["Unchanged", "SAME"], ["Not in Striven", "NOT_IN_STRIVEN"], ["Item number used twice", "AMBIGUOUS"]].map(([l, k]) => `<div class="bar"><span>${l}</span><div class="t"><i style="width:${(count(k) / Math.max(1, run.rows.length)) * 100}%"></i></div><span class="v">${count(k)}</span></div>`).join("")}
        <p class="m">Lines marked for a second look go out only after the owner ticks them. Items missing from Striven are listed, never created; nothing is deactivated.</p>
        <div class="scroll"><table><thead><tr><th></th><th>SKU</th><th>Item</th><th class="n">Cost now</th><th class="n">New cost</th><th class="n">Sell now</th><th class="n">New sell</th><th>Note</th></tr></thead><tbody>
        ${run.rows.filter((r) => r.kind !== "SAME").map((r) => `<tr><td>${r.needsReview && r.kind !== "AMBIGUOUS" ? `<input type="checkbox" data-sku="${esc(r.sku)}" ${r.approved ? "checked disabled" : ""} ${owner ? "" : "disabled"} aria-label="Approve ${esc(r.sku)}">` : ""}</td><td>${esc(r.sku)}</td><td>${esc(r.itemName || r.name)}</td><td class="n">${money(r.oldCost)}</td><td class="n">${money(r.newCost)}</td><td class="n">${money(r.oldPrice)}</td><td class="n">${money(r.newPrice)}</td><td>${r.result ? esc(r.result) : r.kind === "UP" || r.kind === "DOWN" ? `<span class="${r.kind === "UP" ? "up" : "dn"}">${r.changePercent > 0 ? "+" : ""}${r.changePercent ?? ""}%</span> ${r.reviewReason ? esc(r.reviewReason) : ""}` : esc(r.reviewReason || r.kind.replaceAll("_", " ").toLowerCase())}</td></tr>`).join("")}
        </tbody></table></div>
        ${owner ? `<div class="row2" style="margin-top:12px"><button class="btn" data-act="papprove">Approve ticked lines</button><button class="btn p" data-act="papply">Update Striven</button></div>` : '<p class="m">The owner approves flagged lines and runs the update.</p>'}
      </section>`
          : '<div class="empty">Load a price list to compare it with Striven.</div>'
      }
    </div>`;
  };

  VIEW.receipts = async () => {
    const list = await api("/api/receipts");
    const r = list.find((x) => x.id === S.rec) || list[0];
    const office = me.user.role !== "tech";
    const line = (l) => `<tr><td>${esc(l.GLAccount?.Id)}</td><td>${esc(l.Description)}</td><td class="n">${money(l.Cost)}</td></tr>`;
    return `<header class="top"><div><h1>Receipts</h1><p class="sub">Snap a receipt; it is read, checked, approved by the office and posted to Striven as a bill.</p></div></header>
    <div class="split">
      <div>
        <form class="card stack" id="recform"><label class="drop-zone"><input type="file" id="rfile" accept="image/*" capture="environment" required><span id="rfname">Take or choose a photo</span></label>
          <input type="text" id="rnote" placeholder="Note (job, what it was for)"><button class="btn p" type="submit">Submit receipt</button></form>
        <ul class="pick" style="margin-top:12px">${list.map((x) => `<li><button data-rec="${x.id}" aria-pressed="${x.id === r?.id}"><span class="row"><b>${esc(x.store || x.id)}</b><span class="tag ${x.state === "POSTED" ? "ok" : x.state === "NEEDS_REVIEW" || x.state === "AMBIGUOUS" ? "warn" : ""}">${esc(x.state.replace("_", " ").toLowerCase())}</span></span><span class="m">${esc(x.submittedBy)} · ${esc(x.date || "")} · ${money(x.total)}</span></button></li>`).join("") || '<li class="empty">No receipts yet.</li>'}</ul>
      </div>
      ${
        r
          ? `<section class="card">
        <div class="grid" style="grid-template-columns:minmax(0,180px) minmax(0,1fr);align-items:start">
          <img class="photo" src="/api/receipts/${esc(r.id)}/photo" alt="Receipt photo">
          <div><div class="row2"><h2 style="font-size:22px;margin:0">${esc(r.store || "Unreadable store")}</h2><span class="tag">${esc(r.state)}</span></div>
          <dl class="kv" style="margin-top:10px"><dt>Submitted</dt><dd>${esc(r.submittedBy)}</dd><dt>Date</dt><dd>${esc(r.date || "·")}</dd><dt>Reference</dt><dd>${esc(r.reference || "·")}</dd><dt>Vendor</dt><dd>${r.vendor ? `${esc(r.vendor.name)} (${r.vendor.id})` : '<span class="err">Not matched</span>'}</dd><dt>Total</dt><dd>${money(r.total)}</dd></dl></div>
        </div>
        <h2 style="margin-top:16px">Checks</h2>
        <ul class="checks">${r.issues.length ? r.issues.map((i) => `<li><span class="i warn">!</span><span>${esc(i.message)}</span></li>`).join("") : '<li><span class="i ok">✓</span><span>No problems found.</span></li>'}</ul>
        <h2 style="margin-top:16px">Bill that will be created</h2>
        ${r.bill ? `<div class="scroll"><table><thead><tr><th>GL account</th><th>Line</th><th class="n">Amount</th></tr></thead><tbody>${r.bill.LineItems.map(line).join("")}</tbody></table></div>` : `<p class="m">${esc(r.billProblem || "")}</p>`}
        ${
          office
            ? `<div class="row2" style="margin-top:12px">
          ${!r.vendor || r.vendorStatus === "CANDIDATES" ? `<input type="number" id="vendid" placeholder="Striven vendor ID" style="width:180px"><button class="btn" data-act="rvendor">Set vendor</button>` : ""}
          <button class="btn p" data-act="rapprove" ${r.state !== "READY" ? "disabled" : ""}>Approve</button>
          <button class="btn p" data-act="rpost" ${r.state !== "APPROVED" ? "disabled" : ""}>Post to Striven</button>
          </div>
          ${["POSTED", "REJECTED"].includes(r.state) ? "" : `<div class="row2" style="margin-top:10px"><input type="text" id="rreason" placeholder="Why it is rejected" style="flex:1;min-width:180px"><button class="btn" data-act="rreject">Reject</button></div>`}
          ${r.state === "AMBIGUOUS" ? `<div class="row2" style="margin-top:10px"><input type="number" id="billid" placeholder="Striven bill ID if it exists" style="width:220px"><button class="btn" data-act="rfound">Bill exists</button><button class="btn" data-act="rnot">Not in Striven</button></div>` : ""}
          <p class="m">The person who submitted a receipt cannot approve it. A receipt posts once, however often Post is pressed.</p>`
            : ""
        }
      </section>`
          : '<div class="empty">Submit your first receipt on the left.</div>'
      }
    </div>`;
  };

  VIEW.owner = async () => {
    const o = await api("/api/owner");
    const rv = o.receivables;
    const max = Math.max(1, ...rv.buckets.map((b) => b.total));
    const w = o.workload;
    return `<header class="top"><div><h1>${money(rv.totalOpen)} owed by customers</h1><p class="sub">Live from Striven: open invoices, booked jobs and what is waiting in this app.</p></div></header>
    <div class="kpis">
      <div class="kpi hot"><b>${money(rv.buckets.slice(1).reduce((n, b) => n + b.total, 0))}</b><span>past due</span></div>
      <div class="kpi"><b>${w.unassigned}</b><span>open jobs with no technician</span></div>
      <div class="kpi"><b>${o.leads.open}</b><span>calls not yet handled</span></div>
      <div class="kpi"><b>${o.receipts.waiting}</b><span>receipts waiting</span></div>
    </div>
    <div class="grid g2">
      <section class="card"><h2>What customers owe, by age</h2>${rv.buckets.map((b, i) => `<div class="bar"><span>${b.label}</span><div class="t"><i ${i === 0 ? 'class="d"' : ""} style="width:${(b.total / max) * 100}%"></i></div><span class="v">${money(b.total)}</span></div>`).join("")}
        ${rv.truncated ? '<p class="err">Over 2000 open invoices: totals cover the first 2000.</p>' : ""}
        <h2 style="margin-top:16px">Largest overdue balances</h2><div class="scroll"><table><thead><tr><th>Customer</th><th class="n">Overdue</th><th class="n">Oldest</th></tr></thead><tbody>${rv.topOverdue.map((c) => `<tr><td>${esc(c.customer)}</td><td class="n">${money(c.overdue)}</td><td class="n">${c.oldestDays} days</td></tr>`).join("") || '<tr><td colspan="3" class="m">Nothing overdue.</td></tr>'}</tbody></table></div></section>
      <section class="card"><h2>Jobs booked per technician</h2><div class="scroll"><table><thead><tr><th>Technician</th>${w.days.map((d) => `<th class="n">${new Date(d + "T12:00").toLocaleDateString("en-CA", { weekday: "short", day: "numeric" })}</th>`).join("")}</tr></thead><tbody>${w.rows.map((r) => `<tr><td>${esc(r.name)}</td>${r.perDay.map((n) => `<td class="n ${n > r.capacity ? "up" : ""}">${n}/${r.capacity}</td>`).join("")}</tr>`).join("")}</tbody></table></div>
        <p class="m">${w.unscheduled} assigned jobs have no start time.</p></section>
    </div>`;
  };

  VIEW.people = async () => {
    const { users, technicians } = await api("/api/users");
    S.people = users;
    const roleName = { owner: "Owner", office: "Office", tech: "Technician" };
    const techName = (id) => technicians.find((t) => t.employeeId === id)?.name;
    return `<header class="top"><div><h1>People</h1><p class="sub">Who can sign in, and what they can do. Removing someone or changing their PIN signs them out straight away.</p></div>
      <div class="act"><button class="btn" data-act="testalert">Send test alert</button></div></header>
    <div class="grid g2">
      <section class="card"><h2>${users.length} people</h2><div class="scroll"><table><thead><tr><th>Name</th><th>Role</th><th>Striven employee</th><th></th></tr></thead><tbody>${users
        .map((u) => `<tr><td>${esc(u.name)}</td><td>${roleName[u.role]}</td><td>${u.employeeId ? `${u.employeeId}${techName(u.employeeId) ? "" : ' <span class="tag warn">not on the dispatch board</span>'}` : ""}</td><td>${u.name.toLowerCase() === me.user.name.toLowerCase() ? '<span class="m">You</span>' : `<button class="btn sm" data-act="uremove" data-name="${esc(u.name)}">Remove</button>`}</td></tr>`)
        .join("")}</tbody></table></div></section>
      <form class="card stack" id="userform"><h2>Add someone, or change a PIN or role</h2>
        <label for="uname">Name</label><input id="uname" required maxlength="60" list="unames" autocomplete="off"><datalist id="unames">${users.map((u) => `<option value="${esc(u.name)}">`).join("")}</datalist>
        <label for="urole">Role</label><select id="urole"><option value="office">Office: calls, dispatch, receipts, price lists</option><option value="tech">Technician: their own jobs and receipts</option><option value="owner">Owner: everything, including people and price changes</option></select>
        <label for="uemp">Striven employee ID (technicians)</label><input id="uemp" inputmode="numeric" pattern="[0-9]*" list="utechs"><datalist id="utechs">${technicians.map((t) => `<option value="${t.employeeId}">${esc(t.name)}</option>`).join("")}</datalist>
        <label for="upin">New PIN (6 to 12 digits; leave empty to keep the current one)</label><input id="upin" type="password" inputmode="numeric" pattern="[0-9]{6,12}" autocomplete="new-password">
        <button class="btn p" type="submit">Save</button></form>
    </div>`;
  };

  // ---------- actions ----------
  const run = async (fn) => {
    try {
      await fn();
    } catch (error) {
      toast(error.message);
    }
    await render();
  };

  $("main").addEventListener("click", (ev) => {
    const el = ev.target.closest("[data-act],[data-lead],[data-rec],[data-run],[data-job],[data-col],[data-fjob],[data-confirm]");
    if (!el) return;
    const d = el.dataset;
    if (d.lead !== undefined && el.tagName === "BUTTON") return ((S.lead = d.lead), render());
    if (d.lead !== undefined) S.lead = d.lead;
    if (d.rec !== undefined && el.tagName === "BUTTON") return ((S.rec = d.rec), render());
    if (d.rec !== undefined) S.rec = d.rec;
    if (d.run !== undefined) return ((S.run = d.run), render());
    if (d.fjob !== undefined) return ((S.fieldJob = Number(d.fjob)), render());
    if (d.job !== undefined) {
      ev.stopPropagation();
      S.boardSel = S.boardSel === Number(d.job) ? null : Number(d.job);
      return render();
    }
    if (d.col !== undefined && S.boardSel) {
      if (!d.col) return toast("To take a job off a technician, move it to another technician.");
      const job = S.boardSel;
      return run(async () => {
        const r = await api(`/api/jobs/${job}/move`, { employeeId: Number(d.col) });
        toast(r.outcomes.map(said).join(" "));
        S.boardSel = null;
      });
    }
    if (d.confirm !== undefined) return run(async () => api(`/api/leads/${S.lead}/confirm`, { customerId: Number(d.confirm) }));
    const leadId = () => S.lead || document.querySelector("[data-lead][aria-pressed=true]")?.dataset.lead;
    const recId = () => S.rec || document.querySelector("[data-rec][aria-pressed=true]")?.dataset.rec;
    switch (d.act) {
      case "reload": return render();
      case "refresh": S.fresh = true; return render();
      case "testalert": return run(async () => {
        const r = await api("/api/alerts/test", {});
        toast(!r.configured ? "Alerts are not set up: ALERT_WEBHOOK_URL is empty." : r.sent ? "Test alert sent. Check the Google Chat space." : "The alert could not be delivered. Check the webhook address.");
      });
      case "pack": {
        const note = window.prompt("What was done? For example: checked Striven, it saved.");
        if (!note || !note.trim()) return;
        return run(async () => { await api("/api/problems/ack", { key: d.key, note: note.trim() }); toast("Marked as dealt with."); });
      }
      case "uremove": {
        if (!window.confirm(`Remove ${d.name}? They will be signed out straight away.`)) return;
        return run(async () => { await api("/api/users/remove", { name: d.name }); toast(`${d.name} removed.`); });
      }
      case "logout": return logout();
      case "confirmid": return run(() => api(`/api/leads/${leadId()}/confirm`, { customerId: Number($("custid").value) }));
      case "newcust": return run(async () => toast(said((await api(`/api/leads/${leadId()}/customer`, {})).outcome)));
      case "task": return run(async () => toast(said((await api(`/api/leads/${leadId()}/task`, {})).outcome)));
      case "opp": return run(async () => toast(said((await api(`/api/leads/${leadId()}/opportunity`, {})).outcome)));
      case "close": return run(() => api(`/api/leads/${leadId()}/close`, { note: $("closenote").value }));
      case "deselect": S.boardSel = null; return render();
      case "schedule": return run(async () => toast(said((await api(`/api/jobs/${S.boardSel}/schedule`, { start: $("jstart").value })).outcome)));
      case "fback": S.fieldJob = null; return render();
      case "fdone": {
        const cache = store.get(JKEY, {});
        cache.done = { ...(cache.done || {}), [S.fieldJob]: true };
        store.set(JKEY, cache);
        store.set(QKEY, [...queue(), { id: crypto.randomUUID(), kind: "done", taskId: S.fieldJob }]);
        toast(navigator.onLine ? "Job complete. Sending to the office." : "Saved on this phone. It will send when you have signal.");
        return flush().then(render);
      }
      case "papprove": {
        const skus = [...document.querySelectorAll("[data-sku]:checked:not(:disabled)")].map((c) => c.dataset.sku);
        if (!skus.length) return toast("Tick the flagged lines to approve first.");
        return run(() => api(`/api/prices/${S.run}/approve`, { skus }));
      }
      case "papply": return run(async () => {
        const r = await api(`/api/prices/${S.run}/apply`, {});
        toast(`${r.result.applied} updated, ${r.result.skipped} skipped, ${r.result.problems} problems${me.writes.enabled ? "" : " (dry run)"}.`);
      });
      case "rvendor": return run(() => api(`/api/receipts/${recId()}/vendor`, { vendorId: Number($("vendid").value) }));
      case "rapprove": return run(() => api(`/api/receipts/${recId()}/approve`, {}));
      case "rpost": return run(async () => toast(said((await api(`/api/receipts/${recId()}/post`, {})).outcome)));
      case "rreject": return run(() => api(`/api/receipts/${recId()}/reject`, { reason: $("rreason").value }));
      case "rfound": return run(() => api(`/api/receipts/${recId()}/resolve`, { billId: Number($("billid").value) }));
      case "rnot": return run(() => api(`/api/receipts/${recId()}/resolve`, { notCreated: true }));
    }
  });

  $("main").addEventListener("input", (ev) => {
    if (ev.target.id !== "uname") return;
    const known = (S.people || []).find((u) => u.name.toLowerCase() === ev.target.value.trim().toLowerCase());
    if (!known) return;
    $("urole").value = known.role;
    $("uemp").value = known.employeeId || "";
  });
  $("main").addEventListener("change", (ev) => {
    const t = ev.target;
    if (t.id === "bdate") {
      S.date = t.value || today();
      S.boardSel = null;
      return render();
    }
    if (t.id === "pfile" && t.files[0]) $("pfname").textContent = t.files[0].name;
    if (t.id === "rfile" && t.files[0]) $("rfname").textContent = t.files[0].name;
    if (t.dataset.tick) {
      const itemId = Number(t.dataset.tick);
      const cache = store.get(JKEY, {});
      cache.ticks = cache.ticks || {};
      cache.ticks[S.fieldJob] = { ...(cache.ticks[S.fieldJob] || {}), [itemId]: true };
      store.set(JKEY, cache);
      const notes = $("fnote").value.trim();
      store.set(QKEY, [...queue(), { id: crypto.randomUUID(), kind: "tick", taskId: S.fieldJob, itemId, notes }]);
      flush().then(render);
    }
  });

  $("main").addEventListener("submit", (ev) => {
    ev.preventDefault();
    const f = ev.target;
    if (f.id === "userform") {
      const body = { name: $("uname").value.trim(), role: $("urole").value, pin: $("upin").value, employeeId: $("uemp").value.trim() || undefined };
      return run(async () => { await api("/api/users", body); toast(`${body.name} saved.`); });
    }
    if (f.id === "leadform") {
      return run(async () => {
        const lead = await api("/api/leads", { source: $("lsrc").value, text: $("ltext").value });
        S.lead = lead.id;
        toast("Message read.");
      });
    }
    if (f.id === "priceform") {
      const file = $("pfile").files[0];
      if (!file) return toast("Choose a file first.");
      return run(async () => {
        const csv = await file.text();
        const r = await api("/api/prices", { csv, fileName: file.name, vendor: $("pvendor").value });
        S.run = r.run.id;
        toast(`${r.run.rows.length} lines compared${r.skipped.length ? `, ${r.skipped.length} skipped` : ""}.`);
      });
    }
    if (f.id === "recform") {
      const file = $("rfile").files[0];
      if (!file) return toast("Take or choose a photo first.");
      if (file.size > 5 * 1024 * 1024) return toast("The photo is over 5 MB.");
      return run(async () => {
        const dataBase64 = await new Promise((ok, fail) => {
          const reader = new FileReader();
          reader.onload = () => ok(String(reader.result).split(",")[1]);
          reader.onerror = () => fail(new Error("Could not read the photo."));
          reader.readAsDataURL(file);
        });
        const ext = (file.name.match(/\.[a-z0-9]+$/i) || [".jpg"])[0];
        const r = await api("/api/receipts", { fileName: `receipt${ext}`, dataBase64, note: $("rnote").value });
        S.rec = r.id;
        toast("Receipt submitted.");
      });
    }
  });

  // ---------- sign in ----------
  function showLogin() {
    $("shell").hidden = true;
    $("login").hidden = false;
  }
  async function logout() {
    const unsent = queue().length;
    if (unsent) {
      flush();
      return toast(`${unsent} ${unsent === 1 ? "change has" : "changes have"} not been sent yet. Get signal and wait for "Online" before signing out.`);
    }
    await api("/api/logout", {}).catch(() => {});
    me = null;
    showLogin();
  }
  $("logout").addEventListener("click", logout);
  $("loginform").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    $("lerr").textContent = "";
    try {
      await api("/api/login", { name: $("lname").value, pin: $("lpin").value });
      $("lpin").value = "";
      await boot();
    } catch (error) {
      $("lerr").textContent = error.message;
    }
  });

  async function boot() {
    try {
      me = await api("/api/me");
    } catch {
      return showLogin();
    }
    $("login").hidden = true;
    $("shell").hidden = false;
    $("who").textContent = `${me.user.name} · ${me.user.role}`;
    flush();
    render();
  }
  addEventListener("hashchange", () => me && render());
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
  boot();
}
