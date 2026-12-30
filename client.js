// dsh-needs-input browser half. Same wrapper format as every working client bundle in
// this profile (dsh-metafolder-plugin, dsh-anthropic-membership): a window.__ModuleLoader__
// factory. A bare function body (the dynamic-Cordis `cordis_define` form) is NOT what the
// profile's client-module scan executes - that was why the first rollout never rendered.
window.__ModuleLoader__.load({
  id: "dsh-needs-input",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    const React = require("react");

    const STORAGE_KEY = "dsh.needs-input.read-v1";
    // Marks seed only for activity older than this page's own start.
    const PAGE_LOADED_AT = Date.now();
    const YELLOW = "var(--dsw-alias-state-warning-primary, #f2c94c)";
    const GREEN = "var(--dsw-alias-state-success-primary, #45b36b)";
    const RED = "var(--dsw-alias-state-error-primary, #e5484d)";

    function readMarks() {
      try {
        const v = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
        return v && typeof v === "object" && !Array.isArray(v) ? v : {};
      } catch { return {}; }
    }
    function writeMarks(v) {
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(v)); } catch { /* storage disabled */ }
    }

    // Host-side read marks (owner request 2026-10-28: "independent from the device that viewed chats").
    // The host plugin declares a settings namespace holding `acks` = {sessionId: {y,g,t}}; the settings
    // API is same-origin for every browser, so a chat read on the desktop is read on the phone too.
    // localStorage stays as a cache/fallback for when that API is unavailable.
    const ACK_NS_HINTS = ["needs-input-client", "dsh-needs-input", "needs-input"];
    const server = { ns: null, acks: {}, rows: [], revision: 0, loaded: false, remote: null };
    let pushTimer = null;

    /** Marks = the higher of the host store and the local cache, per chat and per colour. */
    function combineMarks(local, hostAcks) {
      const out = { ...local };
      for (const [id, ack] of Object.entries(hostAcks || {})) {
        for (const kind of ["y", "g"]) {
          const srv = Number(ack?.[kind] ?? 0);
          if (srv > Number(out[id + ":" + kind] ?? 0)) out[id + ":" + kind] = srv;
        }
      }
      return out;
    }

    /**
     * The mark to store for one chat once it has been viewed. An ERROR (red dot) is deliberately not
     * acknowledgeable: y stays where it is, so opening or reading the chat cannot clear it — only the
     * next message in that chat does (the host projection then sets needsInput back to "none").
     */
    function ackFor(state, existing) {
      const y = state?.needsInput === "error"
        ? Number(existing?.y ?? 0)
        : Math.max(Number(existing?.y ?? 0), Number(state?.needsInputSeq ?? 0));
      const g = Math.max(Number(existing?.g ?? 0), Number(state?.completedSeq ?? 0));
      return { y, g, t: Date.now() };
    }

    function pickNamespace(list) {
      const namespaces = list || [];
      for (const hint of ACK_NS_HINTS) {
        const hit = namespaces.find((n) => n.ns === hint);
        if (hit) return hit;
      }
      // fall back to the only namespace whose value carries `acks`
      return namespaces.find((n) => n?.value && typeof n.value === "object" && "acks" in n.value) || null;
    }

    async function loadServerAcks() {
      const remote = server.remote;
      if (!remote?.settings?.describe) return false;
      try {
        const described = await remote.settings.describe();
        // The typed remote wrapper returns the RPC envelope {ok, value:{namespaces,...}} (2026-10-28).
        const payload = described && described.value !== undefined ? described.value : described;
        if (described && described.ok === false) throw new Error(described.error?.message || "settings/describe refused");
        const ns = pickNamespace(payload?.namespaces);
        if (!ns) return false;
        server.ns = ns.ns;
        const rows = [ns.value?.acks, ns.user?.acks].find((v) => Array.isArray(v) && v.length) || [];
        server.rows = rows;
        server.acks = rowsToMap(server.rows);
        server.revision = Number(ns.revision ?? 0);
        server.loaded = true;
        return true;
      } catch { return false; }
    }

    function queuePush() {
      const remote = server.remote;
      if (!remote?.settings?.update || !server.ns) return;
      if (pushTimer) clearTimeout(pushTimer);
      pushTimer = setTimeout(async () => {
        pushTimer = null;
        try {
          const res = await remote.settings.update(server.ns, { acks: mapToRows(server.acks, server.rows) }, server.revision);
          if (res && res.ok === false) throw new Error(res.error?.message || "settings/update refused");
          server.revision = Number(res?.value?.revision ?? server.revision + 1);
        } catch {
          // another device wrote first: re-read, merge ours back in, retry once
          const mine = server.acks;
          if (await loadServerAcks()) {
            server.acks = combineAckObjects(server.acks, mine);
            try { const r2 = await remote.settings.update(server.ns, { acks: mapToRows(server.acks, server.rows) }, server.revision); if (r2 && r2.ok === false) throw new Error(r2.error?.message); server.revision = Number(r2?.value?.revision ?? server.revision + 1); } catch { /* keep local only */ }
          }
        }
        window.dispatchEvent(new Event("dsh-needs-input-refresh"));
      }, 600);
    }

    /** Per-chat merge of two ack maps, newest wins per colour. */
    /** Host rows [{id,y,g,t}] -> {id: {y,g,t}}. */
    function rowsToMap(rows) {
      const out = {};
      for (const row of Array.isArray(rows) ? rows : []) {
        if (!row || typeof row.id !== "string") continue;
        const cur = out[row.id] || { y: 0, g: 0, t: 0 };
        out[row.id] = {
          y: Math.max(cur.y, Number(row.y ?? 0)),
          g: Math.max(cur.g, Number(row.g ?? 0)),
          t: Math.max(cur.t, Number(row.t ?? 0)),
        };
      }
      return out;
    }

    /** {id: {y,g,t}} -> host rows, merging any rows this device did not touch. */
    function mapToRows(map, keep) {
      const merged = { ...rowsToMap(keep) };
      for (const [id, ack] of Object.entries(map || {})) merged[id] = { ...(merged[id] || {}), ...ack };
      return Object.entries(merged)
        .filter(([id]) => typeof id === "string" && id.length > 0)
        .map(([id, ack]) => ({ id, y: Number(ack.y ?? 0), g: Number(ack.g ?? 0), t: Number(ack.t ?? 0) }))
        .sort((a, b) => a.id.localeCompare(b.id));
    }

    function combineAckObjects(a, b) {
      const out = { ...a };
      for (const [id, ack] of Object.entries(b || {})) {
        const cur = out[id] || {};
        out[id] = {
          y: Math.max(Number(cur.y ?? 0), Number(ack?.y ?? 0)),
          g: Math.max(Number(cur.g ?? 0), Number(ack?.g ?? 0)),
          t: Math.max(Number(cur.t ?? 0), Number(ack?.t ?? 0)),
        };
      }
      return out;
    }
    // Scheduled tasks (owner request 2026-11-02): a chat with an ACTIVE scheduled task is not
    // finished yet — each run ends a turn, but the task is still pending. Such chats get no yellow or
    // green dot (the shipped schedule plugin's clock mark shows instead); the dots come back once the
    // task is no longer active, so the run that fulfils it still lights the chat up.
    const scheduled = { ids: new Set() };
    // Expecting chats (owner request 2026-12-12): a chat whose turn ended while one of its OWN
    // background jobs is still live is not finished — it is expecting that job's result. Such chats
    // get no green finished dot (like scheduled ones) and a clock mark of their own, because the
    // shipped schedule clock only covers scheduled tasks. Rosters come from the client `jobs`
    // service: one reference-counted job/list watch per session, reaped with the session.
    const jobs = { service: null, watched: new Map() };
    const uiSessionRef = { current: null }; // DSH's uiSession service (owner of the native "Completed" dot)

    /** Session ids that own at least one active scheduled task, from the host task catalog. */
    function activeScheduleSessions(records) {
      const ids = new Set();
      for (const r of Array.isArray(records) ? records : []) {
        if (r && r.status === "active" && typeof r.sessionId === "string") ids.add(r.sessionId);
      }
      return ids;
    }

    async function loadSchedules(remote) {
      if (!remote?.schedule?.catalog) return false;
      try {
        const res = await remote.schedule.catalog();
        if (res && res.ok === false) return false;
        const records = res && res.value !== undefined ? res.value : res;
        if (!Array.isArray(records)) return false;
        const next = activeScheduleSessions(records);
        const same = next.size === scheduled.ids.size && [...next].every((id) => scheduled.ids.has(id));
        scheduled.ids = next;
        return !same;
      } catch { return false; }
    }

    /** Per-session live-job counts from a jobs-roster snapshot: jobs the session OWNS that are
     *  still running or stopping. Terminal jobs (completed/killed/failed), other sessions' jobs,
     *  and the unowned ones every roster carries never make a chat expect. Pure for verify.mjs. */
    function liveJobSessions(rows) {
      const counts = new Map();
      for (const [sessionId, list] of Object.entries(rows || {})) {
        let live = 0;
        for (const job of Array.isArray(list) ? list : []) {
          if (job && (job.status === "running" || job.status === "stopping") && job.owner === sessionId) live++;
        }
        if (live > 0) counts.set(sessionId, live);
      }
      return counts;
    }

    // ERROR (red) has NO read watermark on purpose: an error keeps its dot until the chat is proceeded
    // with a new message (owner rule 2026-11-03 — "don't remove red dot for chats with errors").
    // 'failed' is the legacy state an older host wrote for BOTH error and max-tokens; today's host says
    // 'error'. Treat both as red so the dot works without waiting for a dsh restart (2026-11-03).
    // Owner 2026-12-30: 'blocked' is RED like an error, sticky until the chat is continued (the host
    // projection resets it on the next user/message). Reading the chat must not clear it.
    function redUnread(state) { return Boolean(state && (state.needsInput === "error" || state.needsInput === "failed" || state.needsInput === "blocked")); }
    function yellowUnread(state, read) {
      return Boolean(state && state.needsInput === "max-tokens" && state.needsInputSeq > read);
    }
    function greenUnread(state, read) { return Boolean(state && state.completedSeq > 0 && state.completedSeq > read); }

    /** Chats whose last turn failed or is blocked on the owner: they must never look finished
     * (see clearNativeCompletions), so DSH's native green "Completed" dot and our red stay exclusive. */
    function errorIds(sessions) {
      const ids = new Set();
      for (const id of Object.keys(sessions.byId || {})) {
        const st = sessions.projectionsBySession?.[id]?.values?.needsInput;
        if (st && (st.needsInput === "error" || st.needsInput === "failed" || st.needsInput === "blocked")) ids.add(id);
      }
      return ids;
    }

    /**
     * Drop DSH's own page-local "Completed" reminder, which owns the row's leading cell and would
     * otherwise show a finished-looking dot (green) instead of ours:
     *  - a chat with an ACTIVE scheduled task keeps the schedule clock mark;
     *  - a chat whose last turn FAILED must never show green — it shows red until the chat is continued.
     * Pure enough to unit-test: it only touches the two sets it is given.
     */
    function clearNativeCompletions(ui, scheduledIds, errors) {
      if (!ui || typeof ui.completionUnread?.delete !== "function") return false;
      let cleared = false;
      for (const id of scheduledIds || []) if (ui.completionUnread.delete(id)) cleared = true;
      for (const id of errors || []) if (ui.completionUnread.delete(id)) cleared = true;
      if (cleared && typeof ui.publishStatus === "function") {
        try { ui.publishStatus(); } catch { /* status republishes on its next change */ }
      }
      return cleared;
    }

    // Read marks are per-browser (localStorage) and DSH's own `completionUnread` lives only in the
    // page's memory — so on a NEW browser, a cleared storage, another device, or the other origin
    // (127.0.0.1:3081 vs the public hostname) every chat that ever finished looked unread and the
    // whole workspace lit up (owner report 2026-10-27). Fix: when a session has no mark yet AND its
    // last activity predates this page load, record its current sequences as already read. A chat
    // that finishes while the page is open still has updatedAt >= pageLoadedAt, so it still lights up.
    // Pure so verify.mjs can exercise it against the shipped code.
    function seedMarks({ sessions, workspaces }, read, pageLoadedAt) {
      const next = { ...read };
      let changed = false;
      const ids = new Set();
      for (const id of Object.keys(sessions.byId || {})) ids.add(id);
      for (const w of workspaces.items || []) for (const id of w.sessionIds || []) ids.add(id);
      for (const id of ids) {
        if (next[id + ":y"] !== undefined || next[id + ":g"] !== undefined) continue;
        const st = sessions.projectionsBySession?.[id]?.values?.needsInput;
        if (!st) continue; // nothing folded yet: decide when it arrives
        if (st.needsInput === "error") continue; // red is sticky: a first visit must not swallow it
        const updated = sessions.byId?.[id]?.updatedAt;
        if (!(typeof updated === "number" && updated >= pageLoadedAt)) {
          next[id + ":y"] = Number(st.needsInputSeq ?? 0);
          next[id + ":g"] = Number(st.completedSeq ?? 0);
          changed = true;
        }
      }
      return changed ? next : null;
    }

    // Workspace rows: one aggregate per colour over the members the sidebar would list, including
    // rows that are collapsed or paged out of the tree (owner request 2026-12-14: a workspace with
    // a working chat is yellow, green when chats finished successfully, red when an error stalled a
    // chat or the owner's input is needed). Each listed chat lights exactly one colour, highest
    // first: red (error or needs-you) > yellow (working: agent running or a live background job) >
    // green (finished, unread). A chat that cannot be opened from that workspace never lights it:
    // archived chats (owner rule 2026-10-27 — "if all chats are archived there's nothing to view"),
    // subagent children, and blank drafts other than the current one (the same rule as the shipped
    // sidebar's sessionVisible, default filter). A chat that is only scheduled — no live job, not
    // running — lights nothing (owner rule 2026-11-02): its row's clock carries it.
    function workspaceCounts({ sessions, workspaces, status }, read, main, scheduledIds, expectingIds) {
      const archived = new Set(workspaces.archivedSessionIds || []);
      const listed = (id) => {
        if (archived.has(id)) return false;
        const s = sessions.byId?.[id];
        if (s?.origin === "subagent") return false;
        if (s?.blank && id !== main) return false;
        return true;
      };
      const stateOf = (id) => sessions.projectionsBySession?.[id]?.values?.needsInput;
      const counts = new Map();
      for (const w of workspaces.items || []) {
        let red = 0, yellow = 0, green = 0, spin = 0;
        for (const id of w.sessionIds || []) {
          if (!listed(id)) continue;
          const st = stateOf(id);
          const native = status?.get?.(id);
          // Red leads: an error that stalled the chat (sticky), or the owner's input is needed —
          // a turn that ended blocked / on the token limit (until read) or a live pending question,
          // approval or plan review (the chat the owner is in already shows it on screen).
          if (redUnread(st) || yellowUnread(st, Number(read[id + ":y"] ?? 0))
            || Boolean(native?.pendingInteraction && id !== main)) { red++; continue; }
          // Yellow: the chat is working — the agent is running, or one of its background jobs is
          // still live (owner request 2026-12-14). A running chat additionally raises `spin`: the
          // workspace then paints the yellow as a spinning ring, not a static dot.
          if (native?.running || expectingIds?.has?.(id)) {
            yellow++;
            if (native?.running) spin++;
            continue;
          }
          // Scheduled-only chats are neither working nor finished: the row's clock carries them.
          if (scheduledIds?.has?.(id)) continue;
          // Green: finished successfully, unread; the chat the owner is in is already read.
          if (id !== main && (greenUnread(st, Number(read[id + ":g"] ?? 0)) || native?.completionUnread)) green++;
        }
        counts.set(w.workspaceId, { red, yellow, green, spin });
      }
      return counts;
    }

    function dot(cls, label, color) {
      const node = document.createElement("span");
      node.className = "dsh-needs-input-dot " + cls;
      node.textContent = "\u25CF";
      node.title = label;
      node.setAttribute("role", "img");
      node.setAttribute("aria-label", label);
      node.style.cssText = "display:inline-flex;align-items:center;justify-content:center;flex:none;width:14px;height:20px;font-size:9px;line-height:1;color:" + color;
      return node;
    }
    /** The expecting-chat clock: the schedule mark's own glyph and sizing, for chats a background
     *  job still owes something (the shipped schedule clock only covers scheduled tasks). */
    function clockMark(label) {
      const node = document.createElement("span");
      node.className = "dsh-needs-input-session-clock";
      node.title = label;
      node.setAttribute("role", "img");
      node.setAttribute("aria-label", label);
      node.style.cssText = "display:inline-flex;align-items:center;justify-content:center;flex:none;width:16px;height:20px;color:var(--dsw-alias-label-tertiary)";
      node.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none" stroke-width="1.5" width="14" height="14" aria-hidden="true"><path d="M8 14C11.3137 14 14 11.3137 14 8C14 4.68629 11.3137 2 8 2C4.68629 2 2 4.68629 2 8C2 11.3137 4.68629 14 8 14Z" stroke="currentColor"></path><path d="M8 4.31V8.46L11 10.08" stroke="currentColor"></path></svg>';
      return node;
    }
    /** The yellow workspace mark: a static dot, or — while a chat is actually running — the same
     *  spinning ring the native row uses, in the warning colour (owner request 2026-12-14). The
     *  keyframes live in the one <style> this plugin injects at apply(); reduced motion drops the
     *  animation and leaves a static partial ring, which still reads differently from the dot. */
    function yellowWsMark(type) {
      const node = document.createElement("span");
      node.className = type === "spin" ? "dsh-needs-input-dot dsh-needs-input-ws-y dsh-needs-input-spin" : "dsh-needs-input-dot dsh-needs-input-ws-y";
      node.setAttribute("data-ni-type", type);
      node.setAttribute("role", "img");
      if (type === "spin") {
        node.style.cssText = "display:inline-flex;align-items:center;justify-content:center;flex:none;width:11px;height:20px;color:" + YELLOW;
        node.innerHTML = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="9.5" stroke="currentColor" stroke-width="3" opacity="0.25"></circle><circle cx="12" cy="12" r="9.5" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-dasharray="16 150"></circle></svg>';
      } else {
        node.textContent = "\u25CF";
        node.style.cssText = "display:inline-flex;align-items:center;justify-content:center;flex:none;width:9px;height:20px;font-size:9px;line-height:1;color:" + YELLOW;
      }
      return node;
    }
    function Indicators({ useSessions, useWorkspaces, useSessionStatus }) {
      const sessions = useSessions((s) => s);
      const workspaces = useWorkspaces((s) => s);
      const status = useSessionStatus((s) => s);
      const latest = React.useRef(null);
      latest.current = { sessions, workspaces, status };

      React.useEffect(() => {
        const paint = () => {
          const snap = latest.current;
          if (!snap) return;
          const { sessions, workspaces, status } = snap;
          let read = readMarks();
          const seeded = seedMarks(snap, read, PAGE_LOADED_AT);
          if (seeded) { read = seeded; writeMarks(seeded); }
          read = combineMarks(read, server.acks);
          const stateOf = (id) => sessions.projectionsBySession?.[id]?.values?.needsInput;
          const main = Object.values(sessions.byId || {}).find((s) => (s.retainedBy?.mainView ?? 0) > 0)?.id;
          // Chats expecting a live background job of their own (owner request 2026-12-12), and the
          // union with scheduled chats: both are "not finished yet" for dots and workspace counts.
          const expecting = jobs.service?.state ? liveJobSessions(jobs.service.state.getSnapshot().rows) : new Map();
          const waitingIds = new Set(scheduled.ids);
          for (const id of expecting.keys()) waitingIds.add(id);

          // Reading a chat in the main view is reading it: acknowledge continuously, not only on a
          // sidebar click (owner report 2026-10-28 — chats that were read still came back unread).
          if (main) {
            const st = stateOf(main);
            // An error is not acknowledgeable (red dot), so do not queue a write that would change nothing.
            if (st && st.needsInput !== "error" && (Number(st.needsInputSeq ?? 0) > Number(read[main + ":y"] ?? 0) || Number(st.completedSeq ?? 0) > Number(read[main + ":g"] ?? 0))) {
              const ack = ackFor(st, { y: read[main + ":y"], g: read[main + ":g"] });
              read[main + ":y"] = ack.y;
              read[main + ":g"] = ack.g;
              writeMarks({ ...readMarks(), [main + ":y"]: ack.y, [main + ":g"]: ack.g });
              server.acks = { ...server.acks, [main]: ack };
              queuePush();
            }
          }

          // A scheduled run, or a turn that failed, while the chat is not open makes DSH's own row show
          // the "Completed" dot — green — which also displaces the schedule clock mark. Drop that
          // page-local reminder for chats whose task is still active, and for chats that ended in error
          // (their red dot is the truth; they must never look finished).
          clearNativeCompletions(uiSessionRef.current, waitingIds, errorIds(sessions));

          // Session rows: additive dots in the leading cell. The native dot (pending / running /
          // completionUnread) owns that cell while it is shown; we only add ours when it is idle.
          for (const row of document.querySelectorAll('[data-row-key^="session:"]')) {
            const id = row.getAttribute("data-row-key").slice("session:".length);
            const st = stateOf(id);
            const native = status.get(id);
            const scheduledChat = scheduled.ids.has(id);
            const liveJobs = expecting.get(id) || 0;
            // A chat that is not finished because it expects something: a scheduled task still to
            // come (the shipped schedule clock marks it) or a background job still running (the
            // clock below marks it). Both suppress the finished-looking dots.
            const waiting = scheduledChat || liveJobs > 0;
            // The red error dot outranks the other two, is not clearable by viewing, and is not blocked
            // by DSH's own completion reminder (which is cleared for it above but may race a re-render).
            const active = Boolean(native?.pendingInteraction || native?.running);
            const showRed = !active && redUnread(st);
            const nativeBusy = Boolean(active || native?.completionUnread);
            const showYellow = !nativeBusy && !waiting && !showRed && yellowUnread(st, Number(read[id + ":y"] ?? 0));
            const showGreen = !nativeBusy && !waiting && !showRed && !showYellow && id !== main && greenUnread(st, Number(read[id + ":g"] ?? 0));
            // Our clock for job-expecting chats. Scheduled chats keep the shipped schedule clock, and
            // a live row (running / pending interaction) keeps its native indicator in the same cell.
            const showClock = !active && !showRed && !showYellow && liveJobs > 0 && !scheduledChat;
            const cell = row.querySelector(':scope > span[class*="slot"]') || row;
            const r = cell.querySelector(".dsh-needs-input-session-r");
            const y = cell.querySelector(".dsh-needs-input-session-y");
            const g = cell.querySelector(".dsh-needs-input-session-g");
            const c = cell.querySelector(".dsh-needs-input-session-clock");
            if (showRed && !r) cell.appendChild(dot("dsh-needs-input-session-r", st.needsInput === "blocked" ? "The chat is blocked and needs you; it stays marked until you continue the chat or archive it" : "The last turn failed with an error; it stays marked until you continue the chat", RED));
            if (!showRed && r) r.remove();
            if (showYellow && !y) cell.appendChild(dot("dsh-needs-input-session-y", "Unread: the output token limit stopped the turn", YELLOW));
            if (!showYellow && y) y.remove();
            if (showGreen && !g) cell.appendChild(dot("dsh-needs-input-session-g", "Finished, unread: no background job is running and nothing is scheduled for this chat", GREEN));
            if (!showGreen && g) g.remove();
            if (showClock && !c) cell.appendChild(clockMark("Not finished: " + liveJobs + " background job" + (liveJobs === 1 ? " is" : "s are") + " still running; the chat resumes when " + (liveJobs === 1 ? "it ends" : "they end")));
            if (!showClock && c) c.remove();
          }

          const counts = workspaceCounts(snap, read, main, scheduled.ids, expecting);
          for (const row of document.querySelectorAll('[data-row-key^="workspace:"]')) {
            const id = row.getAttribute("data-row-key").slice("workspace:".length);
            const c = counts.get(id) || { red: 0, yellow: 0, green: 0, spin: 0 };
            // projectRow is a flex ROW but projectText is a flex COLUMN, so a dot appended inside
            // projectText wraps under the name. Insert one fixed cell as a row sibling right
            // before the title block: same line, before the workspace name, visible on hover too.
            const text = row.querySelector(':scope > span[class*="projectText"]');
            let anchor = row.querySelector(":scope > .dsh-needs-input-ws");
            if (!c.red && !c.yellow && !c.green) { if (anchor) anchor.remove(); continue; }
            if (!anchor) {
              anchor = document.createElement("span");
              anchor.className = "dsh-needs-input-dot dsh-needs-input-ws";
              // Row gap 6px + title margin 4px, trimmed by 2px = 8px after the dot (half of the
              // first one-line version's ~16px).
              anchor.style.cssText = "display:inline-flex;align-items:center;flex:none;height:20px;gap:3px;margin-right:-2px";
              if (text) row.insertBefore(anchor, text); else row.appendChild(anchor);
            }
            const r = anchor.querySelector(".dsh-needs-input-ws-r");
            const y = anchor.querySelector(".dsh-needs-input-ws-y");
            const g = anchor.querySelector(".dsh-needs-input-ws-g");
            const tight = (node) => { node.style.width = "9px"; return node; };
            // Red (an error stalled a chat, or a chat needs the owner's input) leads the row.
            if (c.red && !r) anchor.insertBefore(tight(dot("dsh-needs-input-ws-r", "", RED)), anchor.firstChild);
            if (!c.red && r) r.remove();
            // Yellow: a static dot, or a spinning ring while a chat is actually running
            // (owner request 2026-12-14); the node swaps type when the workspace moves between
            // the two states so the ring never lingers after the last chat stops.
            const wantYellow = c.spin > 0 ? "spin" : "dot";
            if (c.yellow && !y) anchor.appendChild(yellowWsMark(wantYellow));
            else if (c.yellow && y && y.getAttribute("data-ni-type") !== wantYellow) { y.remove(); anchor.appendChild(yellowWsMark(wantYellow)); }
            if (!c.yellow && y) y.remove();
            if (c.green && !g) anchor.appendChild(tight(dot("dsh-needs-input-ws-g", "", GREEN)));
            if (!c.green && g) g.remove();
            const rr = anchor.querySelector(".dsh-needs-input-ws-r");
            const yy = anchor.querySelector(".dsh-needs-input-ws-y");
            const gg = anchor.querySelector(".dsh-needs-input-ws-g");
            if (rr) { rr.title = c.red + " chat" + (c.red === 1 ? "" : "s") + " stalled on an error or need your input"; rr.setAttribute("aria-label", rr.title); }
            if (yy) {
              const parts = [];
              if (c.spin) parts.push(c.spin + " running now");
              const waitingJobs = c.yellow - (c.spin || 0);   // yellow but not running = a live background job
              if (waitingJobs > 0) parts.push(waitingJobs + " waiting for background jobs");
              yy.title = c.yellow + " chat" + (c.yellow === 1 ? "" : "s") + " still working" + (parts.length ? " (" + parts.join(", ") + ")" : "");
              yy.setAttribute("aria-label", yy.title);
            }
            if (gg) { gg.title = c.green + " finished chat" + (c.green === 1 ? "" : "s") + " unread (nothing running or scheduled in " + (c.green === 1 ? "it" : "them") + ")"; gg.setAttribute("aria-label", gg.title); }
          }
        };

        // Opening a chat acknowledges it: both colours advance to the sequences known right now.
        const onClick = (event) => {
          const row = event.target?.closest?.('[data-row-key^="session:"]');
          if (!row) return;
          const id = row.getAttribute("data-row-key").slice("session:".length);
          const st = latest.current?.sessions.projectionsBySession?.[id]?.values?.needsInput;
          const read = combineMarks(readMarks(), server.acks);
          const ack = ackFor(st, { y: read[id + ":y"], g: read[id + ":g"] });
          writeMarks({ ...readMarks(), [id + ":y"]: ack.y, [id + ":g"]: ack.g });
          server.acks = { ...server.acks, [id]: ack };
          queuePush();
          paint();
        };

        paint();
        // Coalesce: a streaming reply mutates the DOM hundreds of times a second and every paint
        // walks all sidebar rows and re-parses the read marks. One paint per frame is enough
        // (2026-12-18); a hidden tab gets a 250 ms timer because rAF does not fire there.
        let queued = 0, timer = 0;
        const run = () => { if (queued) cancelAnimationFrame(queued); if (timer) clearTimeout(timer); queued = 0; timer = 0; paint(); };
        const schedulePaint = () => {
          if (queued || timer) return;
          if (typeof requestAnimationFrame === "function" && !document.hidden) queued = requestAnimationFrame(run);
          else timer = setTimeout(run, 250);
        };
        const observer = new MutationObserver(schedulePaint);
        observer.observe(document.body, { childList: true, subtree: true });
        document.addEventListener("click", onClick, true);
        window.addEventListener("storage", schedulePaint);
        window.addEventListener("dsh-needs-input-refresh", schedulePaint);
        return () => {
          observer.disconnect();
          if (queued) cancelAnimationFrame(queued);
          if (timer) clearTimeout(timer);
          document.removeEventListener("click", onClick, true);
          window.removeEventListener("storage", schedulePaint);
          window.removeEventListener("dsh-needs-input-refresh", schedulePaint);
          for (const el of document.querySelectorAll(".dsh-needs-input-dot")) el.remove();
        };
      }, []);

      // Repaint whenever any snapshot changes (the observer only sees DOM mutations).
      React.useEffect(() => { window.dispatchEvent(new Event("dsh-needs-input-refresh")); }, [sessions, workspaces, status]);
      return null;
    }

    function apply(ctx) {
      // Host-side read marks: load once, then re-read periodically and whenever the tab regains
      // focus, so an acknowledgement made on another device clears the dots here too.
      server.remote = ctx?.remote || null;
      uiSessionRef.current = ctx?.uiSession || null;
      // The yellow workspace spinner needs one keyframe rule; the plugin ships no stylesheet of
      // its own, so inject it once per page (guarded: the verify harness has no document).
      if (typeof document !== "undefined" && document.head && !document.getElementById("dsh-needs-input-style")) {
        const style = document.createElement("style");
        style.id = "dsh-needs-input-style";
        style.textContent = "@keyframes dsh-ni-spin{to{transform:rotate(360deg)}}"
          + ".dsh-needs-input-spin{animation:dsh-ni-spin 1.2s linear infinite}"
          + "@media (prefers-reduced-motion:reduce){.dsh-needs-input-spin{animation:none}}";
        document.head.appendChild(style);
      }
      // Active scheduled tasks: initial read, every host change, and the same periodic/focus refresh.
      const refreshSchedules = () => { loadSchedules(server.remote).then((changed) => { if (changed) window.dispatchEvent(new Event("dsh-needs-input-refresh")); }); };
      if (server.remote?.schedule?.catalog) {
        refreshSchedules();
        if (typeof server.remote.$on === "function" && ctx.effect) {
          ctx.effect(() => server.remote.$on("schedule/changed", refreshSchedules), "dsh-needs-input: schedule catalog");
        }
      }
      if (server.remote?.settings?.describe) {
        const refresh = () => { refreshSchedules(); loadServerAcks().then((ok) => { if (ok) window.dispatchEvent(new Event("dsh-needs-input-refresh")); }); };
        refresh();
        setInterval(refresh, 15000);
        if (typeof window !== "undefined" && window.addEventListener) {
          window.addEventListener("focus", refresh);
          document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
        }
      }
      // Background-job rosters (owner request 2026-12-12): one reference-counted job/list watch per
      // listed session — the same pattern the session header's job list uses — so the sidebar knows
      // which chats expect a live job. Roster changes repaint through the shared refresh event.
      const jobsService = ctx.get ? ctx.get("jobs") : undefined;
      jobs.service = jobsService || null;
      const reconcileJobs = () => {
        if (!jobs.service) return;
        const list = sessions ? sessions.list.getSnapshot() : undefined;
        const ids = Object.keys(list?.byId || {});
        const keep = new Set(ids);
        for (const [sid, stop] of [...jobs.watched]) {
          if (!keep.has(sid)) { try { stop(); } catch { /* stream already closed */ } jobs.watched.delete(sid); }
        }
        for (const sid of ids) {
          if (jobs.watched.has(sid)) continue;
          try { jobs.watched.set(sid, jobs.service.watchRows(sid)); } catch { /* no roster for this session */ }
        }
      };
      if (jobsService?.state?.subscribe) {
        ctx.effect(() => jobsService.state.subscribe(() => { window.dispatchEvent(new Event("dsh-needs-input-refresh")); }), "dsh-needs-input: jobs rosters");
      }
      ctx.effect(() => () => {
        for (const [, stop] of jobs.watched) { try { stop(); } catch { /* already closed */ } }
        jobs.watched.clear();
      }, "dsh-needs-input: jobs roster watches");
      // The main chat auto-acknowledges: when a chat is open in the main view, mark it read as it
      // finishes so a later refresh does not resurrect a dot for the chat the user was watching.
      const sessions = ctx.get ? ctx.get("sessions") : undefined;
      if (sessions?.list?.subscribe) {
        ctx.effect(() => sessions.list.subscribe(() => {
          const list = sessions.list.getSnapshot();
          reconcileJobs();
          const main = Object.values(list.byId || {}).find((s) => (s.retainedBy?.mainView ?? 0) > 0)?.id;
          if (!main) return;
          const st = list.projectionsBySession?.[main]?.values?.needsInput;
          if (!st) return;
          const read = readMarks();
          // Same rule as ackFor: a red error chat keeps its mark, only a new message clears it.
          const y = st.needsInput === "error" ? Number(read[main + ":y"] ?? 0) : Math.max(Number(read[main + ":y"] ?? 0), Number(st.needsInputSeq ?? 0));
          const g = Math.max(Number(read[main + ":g"] ?? 0), Number(st.completedSeq ?? 0));
          if (read[main + ":y"] !== y || read[main + ":g"] !== g) writeMarks({ ...read, [main + ":y"]: y, [main + ":g"]: g });
        }), "dsh-needs-input: main-view acknowledgement");
      }
      reconcileJobs();
      // shell.overlay is a `list` seat (additive, always mounted at root, click-through) and
      // carries useSessions/useWorkspaces/useSessionStatus. NOT sidebar.workspaces: that is a
      // `single` seat and a second registration would shadow the shipped WorkspaceBrowser.
      ctx.slots.inject("shell.overlay", () => ctx.slots.register({
        name: "shell.overlay",
        id: "dsh-needs-input-indicators",
        order: 900,
      }, Indicators));
    }

    exports.name = "dsh-needs-input";
    // cordis throws "cannot get property \"remote\" without inject" on ANY undeclared ctx.* read (optional
    // chaining does not help), and the browser swallows it into fiber state "failed" (2026-10-28).
    exports.inject = ["slots", "sessions", "remote", "remote.settings", "remote.schedule", "uiSession", "jobs"];   // cordis checks EVERY level of a ctx.* read: the parent service AND the nested path
    exports.apply = apply;
    exports.workspaceCounts = workspaceCounts; // exposed for verify.mjs
    exports.seedMarks = seedMarks;             // exposed for verify.mjs
    exports.activeScheduleSessions = activeScheduleSessions;
    exports.liveJobSessions = liveJobSessions;     // exposed for verify.mjs
    exports.errorIds = errorIds;
    exports.clearNativeCompletions = clearNativeCompletions;
    exports.combineMarks = combineMarks;       // exposed for verify.mjs
    exports.combineAckObjects = combineAckObjects;
    exports.ackFor = ackFor;
    exports.pickNamespace = pickNamespace;
    exports.rowsToMap = rowsToMap;
    exports.mapToRows = mapToRows;
    return module.exports;
  },
});
