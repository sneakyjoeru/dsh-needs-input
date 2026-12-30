import assert from 'node:assert/strict';
import fs from 'node:fs';
import { needsInputProjection } from './index.mjs';

// 1. Browser half is a window.__ModuleLoader__ factory (the format the profile client-module
//    scan executes), exports {name, inject, apply}, and apply registers into shell.overlay.
const client = fs.readFileSync(new URL('./client.js', import.meta.url), 'utf8');
let loaded;
const fakeWindow = { __ModuleLoader__: { load: (reg) => { loaded = reg; } } };
new Function('window', client)(fakeWindow);
assert.equal(loaded?.id, 'dsh-needs-input');
const fakeReact = { useRef: () => ({ current: null }), useEffect: () => {}, createElement: () => null };
const mod = loaded.factory((name) => { assert.equal(name, 'react'); return fakeReact; });
assert.equal(mod.name, 'dsh-needs-input');
assert.deepEqual(mod.inject.slice(0, 2), ['slots', 'sessions']);
const registrations = [];
mod.apply({
  get: () => undefined,
  effect: () => () => {},
  slots: { inject: (seat, make) => { registrations.push({ seat, made: make() }); }, register: (opts, component) => ({ opts, component }) },
});
assert.equal(registrations.length, 1);
assert.equal(registrations[0].seat, 'shell.overlay', 'additive list seat, never the single sidebar.workspaces seat');
assert.equal(registrations[0].made.opts.name, 'shell.overlay');
assert.equal(typeof registrations[0].made.component, 'function');

// 2. Host projection: red on blocked/error, yellow on max-tokens, green on completed, independent
// sequences. 2026-12-30: a completed turn whose last assistant message says "blocked" is red too.
const isYellow = (s, read = 0) => Boolean(s && s.needsInput === 'max-tokens' && s.needsInputSeq > read);
const isRed = (s) => Boolean(s && (s.needsInput === 'error' || s.needsInput === 'failed' || s.needsInput === 'blocked'));
const isGreen = (s, read = 0) => Boolean(s?.completedSeq > 0 && s.completedSeq > read);
let state = needsInputProjection.init({}, 0);
assert.deepEqual(state, { needsInput: 'none', needsInputSeq: 0, completedSeq: 0, lastText: '' });
state = needsInputProjection.apply(state, { type: 'turn/end', seq: 4, time: 10, data: { reason: { kind: 'blocked' } } });
assert.deepEqual(state, { needsInput: 'blocked', needsInputSeq: 4, completedSeq: 0, lastText: '' });
assert.equal(isRed(state), true);
state = needsInputProjection.apply(state, { type: 'turn/end', seq: 5, time: 20, data: { reason: { kind: 'completed' } } });
assert.deepEqual(state, { needsInput: 'blocked', needsInputSeq: 4, completedSeq: 5, lastText: '' }, 'completion does not erase outstanding red');
state = needsInputProjection.apply(state, { type: 'user/message', seq: 6, time: 30, data: {} });
assert.deepEqual(state, { needsInput: 'none', needsInputSeq: 6, completedSeq: 5, lastText: '' }, 'reply clears red, keeps green');
assert.equal(isGreen(state, 4), true);
assert.equal(isGreen(state, 5), false, 'reading at/after the completion clears green');
const errState = needsInputProjection.apply(needsInputProjection.init({}, 0), { type: 'turn/end', seq: 9, data: { reason: { kind: 'error', error: { message: 'x', code: 'UNKNOWN' } } } });
assert.equal(errState.needsInput, 'error', 'a turn that ended on an error is its own state');
assert.equal(isYellow(errState), false, 'an error is RED, not yellow');
assert.equal(mod.ackFor(errState, { y: 3, g: 1 }).y, 3, 'opening/reading an error chat does not acknowledge it');
assert.equal(needsInputProjection.apply(errState, { type: 'user/message', seq: 10, data: { source: { kind: 'user' } } }).needsInput, 'none', 'the next message in the chat clears it - same model or another one');
assert.equal(isYellow(needsInputProjection.apply(needsInputProjection.init({}, 0), { type: 'turn/end', seq: 9, data: { reason: { kind: 'max-tokens' } } })), true);
// 2b. Owner 2026-12-30: a turn that COMPLETED while the agent's last message says the chat is
// blocked (Mac offline, physical action needed) must light red like an explicit blocked end.
{
  let s = needsInputProjection.init({}, 0);
  s = needsInputProjection.apply(s, { type: 'assistant/message', seq: 7, time: 5, data: { message: { content: [
    { type: 'reasoning', text: 'noise' },
    { type: 'text', text: 'Blocked on your physical access to the MacBook Air - I resume the moment it responds to ssh.' },
  ] } } });
  assert.equal(/blocked/i.test(s.lastText), true, 'lastText holds the assistant text');
  s = needsInputProjection.apply(s, { type: 'turn/end', seq: 8, time: 6, data: { reason: { kind: 'completed' } } });
  assert.equal(s.needsInput, 'blocked', 'completed-with-blocked-text folds to blocked');
  assert.equal(s.needsInputSeq, 8);
  s = needsInputProjection.apply(s, { type: 'user/message', seq: 9, time: 7, data: {} });
  assert.equal(s.needsInput, 'none', 'the next message in the chat clears it');
  // A chat merely DISCUSSING a blocked chat must not light red (owner 2026-12-30).
  let d = needsInputProjection.init({}, 0);
  d = needsInputProjection.apply(d, { type: 'assistant/message', seq: 3, time: 4, data: { message: { content: [{ type: 'text', text: 'The mac chat stays blocked — the MacBook Air is offline; the red dot deploy is armed.' }] } } });
  d = needsInputProjection.apply(d, { type: 'turn/end', seq: 4, time: 5, data: { reason: { kind: 'completed' } } });
  assert.equal(d.needsInput, 'none', 'talking about a blocked chat is not being blocked');
  // A clean completion stays green, not red.
  let c = needsInputProjection.init({}, 0);
  c = needsInputProjection.apply(c, { type: 'assistant/message', seq: 1, time: 1, data: { message: { content: [{ type: 'text', text: 'Job finished: all done.' }] } } });
  c = needsInputProjection.apply(c, { type: 'turn/end', seq: 2, time: 2, data: { reason: { kind: 'completed' } } });
  assert.equal(c.needsInput, 'none', 'a clean completed turn is not blocked');
  assert.equal(c.completedSeq, 2);
}

// 3. Workspace aggregation: both colours independent; a yellow chat is not double-counted as green.
const states = { a: { needsInput: 'blocked', needsInputSeq: 11, completedSeq: 12 }, b: { needsInput: 'none', needsInputSeq: 3, completedSeq: 12 }, c: { needsInput: 'none', needsInputSeq: 0, completedSeq: 0 } };
const count = (ids, reads = {}) => ids.reduce((acc, id) => {
  if (isRed(states[id])) acc.red++;
  else if (isYellow(states[id], reads[id + ':y'] ?? 0)) acc.yellow++;
  else if (isGreen(states[id], reads[id + ':g'] ?? 0)) acc.green++;
  return acc;
}, { red: 0, yellow: 0, green: 0 });
assert.deepEqual(count(['a', 'b', 'c']), { red: 1, yellow: 0, green: 1 }, 'blocked is red (2026-12-30), finished is green');
assert.deepEqual(count(['a', 'b', 'c'], { 'b:g': 12 }), { red: 1, yellow: 0, green: 0 }, 'opening b clears the workspace green; the blocked chat stays red');
// 4. The SHIPPED workspaceCounts: a workspace whose chats are all archived (or are subagent
//    children / stale blank drafts) has nothing to open, so it must show no dot (owner 2026-10-27).
const proj = (st) => ({ values: { needsInput: st } });
const snap = {
  sessions: {
    byId: { a: { id: 'a' }, b: { id: 'b' }, sub: { id: 'sub', origin: 'subagent' }, draft: { id: 'draft', blank: true }, live: { id: 'live' } },
    projectionsBySession: { a: proj(states.a), b: proj(states.b), sub: proj(states.a), draft: proj(states.a), live: proj(states.b) },
  },
  workspaces: {
    archivedSessionIds: ['a', 'b'],
    items: [
      { workspaceId: 'allArchived', sessionIds: ['a', 'b'] },
      { workspaceId: 'onlyHidden', sessionIds: ['sub', 'draft'] },
      { workspaceId: 'mixed', sessionIds: ['a', 'live'] },
      { workspaceId: 'empty', sessionIds: [] },
    ],
  },
  status: new Map(),
};
const wc = mod.workspaceCounts(snap, {}, undefined);
assert.deepEqual(wc.get('allArchived'), { red: 0, yellow: 0, green: 0, spin: 0 }, 'all chats archived -> no indicator');
assert.deepEqual(wc.get('onlyHidden'), { red: 0, yellow: 0, green: 0, spin: 0 }, 'subagent children and non-current blank drafts never count');
assert.deepEqual(wc.get('mixed'), { red: 0, yellow: 0, green: 1, spin: 0 }, 'the archived member is skipped, the live one still counts');
assert.deepEqual(wc.get('empty'), { red: 0, yellow: 0, green: 0, spin: 0 }, 'empty workspace -> no indicator');
assert.deepEqual(mod.workspaceCounts(snap, {}, 'draft').get('onlyHidden'), { red: 1, yellow: 0, green: 0, spin: 0 }, 'the CURRENT blank draft is listed; a blocked chat is red (needs you) under the 2026-12-14 spec');
const unarchived = { ...snap, workspaces: { ...snap.workspaces, archivedSessionIds: [] } };
assert.deepEqual(mod.workspaceCounts(unarchived, {}, undefined).get('allArchived'), { red: 1, yellow: 0, green: 1, spin: 0 }, 'unarchiving brings the dots back: blocked is red, finished is green');

// 5. Fresh browser / cleared storage must NOT light up every finished chat (owner report 2026-10-27:
//    "occasionally marks all chats in workspace as unread"). Marks seed only for old activity; a chat
//    that finishes while the page is open still shows.
const NOW = 1_000_000;
const row = (id, updatedAt, st) => ({ id, updatedAt });
const seedSnap = {
  sessions: {
    byId: { old1: row('old1', NOW - 86_400_000), old2: row('old2', NOW - 3_600_000), fresh: row('fresh', NOW + 500) },
    projectionsBySession: {
      old1: proj(states.b),   // finished long ago
      old2: proj(states.a),   // blocked long ago
      fresh: proj(states.b),  // finished while this page was open
    },
  },
  workspaces: { archivedSessionIds: [], items: [{ workspaceId: 'w', sessionIds: ['old1', 'old2', 'fresh'] }] },
  status: new Map(),
};
const seeded = mod.seedMarks(seedSnap, {}, NOW);
assert.ok(seeded, 'first paint seeds');
assert.equal(seeded['old1:g'], 12, 'old completion recorded as already read');
assert.equal(seeded['old2:y'], 11, 'old block recorded as already read');
assert.equal(seeded['fresh:y'], undefined, 'activity newer than the page load stays unseeded');
assert.equal(seeded['fresh:g'], undefined);
assert.deepEqual(mod.workspaceCounts(seedSnap, seeded, undefined).get('w'), { red: 1, yellow: 0, green: 1, spin: 0 }, 'only the chat that finished while watching counts as green; the old blocked chat stays red (sticky), the old finished one is seeded read');
assert.equal(mod.seedMarks(seedSnap, seeded, NOW), null, 'already-seeded marks are never rewritten (no loop, read state preserved)');
const partial = { 'old1:y': 11, 'old1:g': 12 };
const afterPartial = mod.seedMarks(seedSnap, partial, NOW);
assert.equal(afterPartial['old1:g'], 12, 'an existing mark is left alone');
assert.equal(afterPartial['old2:y'], 11, 'a missing mark is still filled in');
assert.equal(mod.seedMarks({ sessions: { byId: {}, projectionsBySession: {} }, workspaces: { items: [] } }, {}, NOW), null, 'nothing to seed -> no write');

// 6. Host-side marks (owner request 2026-10-28: independent from the device that viewed the chats).
//    The read state lives in the plugin's settings namespace, so a desktop acknowledgement clears the
//    phone's dot; local storage only caches/falls back.
assert.deepEqual(mod.combineMarks({ 'a:y': 5 }, { a: { y: 9, g: 3 } }), { 'a:y': 9, 'a:g': 3 }, 'host mark wins when higher');
assert.deepEqual(mod.combineMarks({ 'a:y': 12 }, { a: { y: 9 } }), { 'a:y': 12 }, 'local mark kept when higher (just clicked, not yet flushed)');
assert.deepEqual(mod.combineMarks({}, {}), {}, 'no marks, no dots');
assert.deepEqual(mod.combineMarks({ 'x:g': 4 }, { x: { y: 0, g: 0 } }), { 'x:g': 4 }, 'zero host marks never clear a local one');
const acked = mod.ackFor({ needsInputSeq: 7, completedSeq: 11 }, { y: 3, g: 2 });
assert.equal(acked.y, 7); assert.equal(acked.g, 11); assert.ok(acked.t > 0);
assert.deepEqual(mod.combineAckObjects({ a: { y: 1, g: 1, t: 10 } }, { a: { y: 5, g: 0, t: 4 }, b: { y: 2, g: 0, t: 2 } }),
  { a: { y: 5, g: 1, t: 10 }, b: { y: 2, g: 0, t: 2 } }, 'two devices merge per chat, newest per colour');
const nsList = { namespaces: [
  { ns: 'llm-pi-ai', value: { providers: {} }, revision: 3 },
  { ns: 'needs-input-client', value: { acks: [{ id: 's1', y: 4, g: 9, t: 1 }] }, revision: 7 },
] };
const picked = mod.pickNamespace(nsList.namespaces);
assert.equal(picked.ns, 'needs-input-client');
assert.equal(picked.revision, 7);
assert.equal(mod.pickNamespace([{ ns: 'other', value: { acks: [] } }]).ns, 'other', 'fallback: the only namespace carrying acks');
assert.deepEqual(mod.rowsToMap([{ id: 'a', y: 2, g: 5, t: 1 }, { id: 'a', y: 7, g: 0, t: 3 }, { id: 'b' }]),
  { a: { y: 7, g: 5, t: 3 }, b: { y: 0, g: 0, t: 0 } }, 'host rows fold to a map, highest per colour');
assert.deepEqual(mod.mapToRows({ a: { y: 7, g: 5, t: 3 } }, [{ id: 'b', y: 1, g: 1, t: 1 }]),
  [{ id: 'a', y: 7, g: 5, t: 3 }, { id: 'b', y: 1, g: 1, t: 1 }], 'writing keeps rows this device did not touch');
assert.equal(mod.pickNamespace([]), null, 'no namespace yet -> local only');

console.log('ALL PASS: wrapper, registration, projection, watermarks, workspace aggregation, hidden chats, first-visit seeding, host-side shared marks');

// 9. Scheduled tasks (2026-11-02) + workspace colours (2026-12-14): a chat that is only scheduled
//    (no live job, not running) lights no workspace colour — its row's clock carries it; an
//    attention state still shows, and a running/expecting chat lights yellow.
{
  const ids = mod.activeScheduleSessions([
    { sessionId: 'cron', status: 'active' }, { sessionId: 'done', status: 'inactive' }, null, { status: 'active' },
  ]);
  assert.deepEqual([...ids], ['cron'], 'only active tasks with a session id count');
  const idle = { needsInput: 'none', needsInputSeq: 1, completedSeq: 4 };
  const mk = (cronState) => ({
    sessions: { byId: { cron: {}, done: {} }, projectionsBySession: {
      cron: { values: { needsInput: cronState } },
      done: { values: { needsInput: { needsInput: 'none', needsInputSeq: 1, completedSeq: 5 } } },
    } },
    workspaces: { items: [{ workspaceId: 'w', sessionIds: ['cron', 'done'] }], archivedSessionIds: [] },
    status: new Map(),
  });
  assert.deepEqual(mod.workspaceCounts(mk(idle), {}, undefined, ids, new Map()).get('w'), { red: 0, yellow: 0, green: 1, spin: 0 }, 'a scheduled-only chat (finished its turn) is not counted; the finished one is');
  assert.deepEqual(mod.workspaceCounts(mk(idle), {}, undefined, new Set(), new Map()).get('w'), { red: 0, yellow: 0, green: 2, spin: 0 }, 'once the task ends the chat counts again');
  // An attention state on a scheduled chat still shows red: the owner's input is needed either way.
  assert.deepEqual(mod.workspaceCounts(mk({ needsInput: 'blocked', needsInputSeq: 9, completedSeq: 8 }), {}, undefined, ids, new Map()).get('w'), { red: 1, yellow: 0, green: 1, spin: 0 }, 'blocked beats the schedule exclusion');
  // A running chat lights yellow even while its task is still active — and spins.
  const runningSnap = mk(idle);
  runningSnap.status = new Map([['cron', { running: true }]]);
  assert.deepEqual(mod.workspaceCounts(runningSnap, {}, undefined, ids, new Map()).get('w'), { red: 0, yellow: 1, green: 1, spin: 1 }, 'a running scheduled chat is working: yellow, spinning');
}
console.log('schedule suppression: ok');

// 10. A RUNNING chat is "working" (owner request 2026-12-14): it lights the workspace yellow and
//     never counts as finished (owner report 2026-11-02 — the active chat must not paint a
//     finished-looking dot).
{
  const snap = {
    sessions: { byId: { live: {} }, projectionsBySession: { live: { values: { needsInput: { needsInput: 'none', needsInputSeq: 693, completedSeq: 688 } } } } },
    workspaces: { items: [{ workspaceId: 'w', sessionIds: ['live'] }], archivedSessionIds: [] },
    status: new Map([['live', { running: true }]]),
  };
  assert.deepEqual(mod.workspaceCounts(snap, { 'live:g': 578 }, undefined).get('w'), { red: 0, yellow: 1, green: 0, spin: 1 }, 'a running chat is working, not finished-unread — and spins');
  snap.status = new Map([['live', { running: false }]]);
  assert.deepEqual(mod.workspaceCounts(snap, { 'live:g': 578 }, undefined).get('w'), { red: 0, yellow: 0, green: 1, spin: 0 }, 'once it stops (not open), it counts as finished');
}
console.log('running chats are yellow: ok');

// 11. RED error dot (owner rule 2026-11-03): counted even when fully read, cleared only by continuing
//     the chat, and never swallowed by the first-visit seeding.
{
  const mk = (st) => ({ sessions: { byId: { e: {}, ok: {} }, projectionsBySession: {
    e: { values: { needsInput: st } },
    ok: { values: { needsInput: { needsInput: 'none', needsInputSeq: 1, completedSeq: 2 } } } } },
    workspaces: { items: [{ workspaceId: 'w', sessionIds: ['e', 'ok'] }], archivedSessionIds: [] }, status: new Map() });
  const err = { needsInput: 'error', needsInputSeq: 9, completedSeq: 0 };
  assert.deepEqual(mod.workspaceCounts(mk(err), { 'e:y': 9, 'e:g': 9 }, undefined).get('w'), { red: 1, yellow: 0, green: 1, spin: 0 }, 'a fully-read error chat still counts red');
  assert.deepEqual(mod.workspaceCounts(mk({ needsInput: 'blocked', needsInputSeq: 9, completedSeq: 0 }), { 'e:y': 9 }, undefined).get('w'), { red: 1, yellow: 0, green: 1, spin: 0 }, 'a blocked chat stays red even after being read (sticky until continued, owner 2026-12-30)');
  const snap = { sessions: { byId: { e: { updatedAt: 1 } }, projectionsBySession: { e: { values: { needsInput: err } } } }, workspaces: { items: [{ workspaceId: 'w', sessionIds: ['e'] }] } };
  assert.equal(mod.seedMarks(snap, {}, 1000), null, 'first-visit seeding must not mark an error chat read');
  console.log('red error dot: ok');
}

// 12. A failed chat must never look FINISHED. DSH's own reminder (uiSession.completionUnread) is what
//     paints the green "completed" dot before a chat is opened, so it is cleared for error chats.
{
  const snap = { byId: { e: {}, f: {}, ok: {}, b: {} }, projectionsBySession: {
    e: { values: { needsInput: { needsInput: 'error', needsInputSeq: 3, completedSeq: 0 } } },
    f: { values: { needsInput: { needsInput: 'failed', needsInputSeq: 3, completedSeq: 0 } } },
    b: { values: { needsInput: { needsInput: 'blocked', needsInputSeq: 3, completedSeq: 9 } } },
    ok: { values: { needsInput: { needsInput: 'none', needsInputSeq: 1, completedSeq: 9 } } },
  } };
  assert.deepEqual([...mod.errorIds(snap)].sort(), ['b', 'e', 'f'], 'error, legacy and blocked states all count');
  const ui = { completionUnread: new Set(['e', 'f', 'ok', 'sched', 'b']), published: 0, publishStatus() { this.published++; } };
  const cleared = mod.clearNativeCompletions(ui, ['sched'], mod.errorIds(snap));
  assert.equal(cleared, true);
  assert.deepEqual([...ui.completionUnread], ['ok'], 'error, blocked and scheduled chats lose the finished-looking dot; a normal completion keeps it (red and green are exclusive)');
  assert.equal(ui.published, 1, 'republished once so the row repaints');
  assert.equal(mod.clearNativeCompletions(ui, ['sched'], mod.errorIds(snap)), false, 'second pass is a no-op');
  console.log('no green for failed chats: ok');
}

// 13. Expecting chats (owner request 2026-12-12): a chat whose turn ended while one of its OWN
//     background jobs is still live is not finished — the green dot yields to a clock mark. Only
//     running/stopping jobs the session owns count; terminal jobs, other sessions' jobs, and the
//     unowned ones every roster carries never make a chat expect.
{
  const counts = mod.liveJobSessions({
    a: [
      { id: 'j1', owner: 'a', status: 'running' },
      { id: 'j2', owner: 'a', status: 'stopping' },
      { id: 'j3', owner: 'a', status: 'completed' },
    ],
    b: [
      { id: 'j4', status: 'running' },                 // unowned: visible to every session
      { id: 'j5', owner: 'c', status: 'running' },     // belongs to another chat
    ],
    c: [{ id: 'j5', owner: 'c', status: 'failed' }],
  });
  assert.deepEqual([...counts], [['a', 2]], 'only own running/stopping jobs count; unowned, foreign and terminal ones do not');
  assert.equal(mod.liveJobSessions({}).size, 0, 'no rosters -> nobody expects');
  assert.equal(mod.liveJobSessions(undefined).size, 0, 'a missing snapshot is safe');
  // The workspace aggregate skips an expecting chat exactly like a scheduled one.
  const snap = {
    sessions: { byId: { a: {}, b: {} }, projectionsBySession: {
      a: { values: { needsInput: { needsInput: 'none', needsInputSeq: 1, completedSeq: 5 } } },
      b: { values: { needsInput: { needsInput: 'none', needsInputSeq: 1, completedSeq: 6 } } },
    } },
    workspaces: { items: [{ workspaceId: 'w', sessionIds: ['a', 'b'] }], archivedSessionIds: [] },
    status: new Map(),
  };
  assert.deepEqual(mod.workspaceCounts(snap, {}, undefined, new Set(), new Map([['a', 1]])).get('w'), { red: 0, yellow: 1, green: 1, spin: 0 }, 'the expecting chat is working (yellow, not spinning — no agent running); the finished one is green');
  assert.deepEqual(mod.workspaceCounts(snap, {}, undefined, new Set(), new Map()).get('w'), { red: 0, yellow: 0, green: 2, spin: 0 }, 'with no live jobs both finished chats count');
  // The native completion reminder is cleared for waiting chats (scheduled union expecting), so the
  // row goes idle and the clock mark owns the leading cell instead of the green done dot.
  const ui = { completionUnread: new Set(['a', 'b']), published: 0, publishStatus() { this.published++; } };
  assert.equal(mod.clearNativeCompletions(ui, new Set(['a']), new Set()), true);
  assert.deepEqual([...ui.completionUnread], ['b'], 'only the expecting chat loses the finished-looking dot');
  console.log('expecting-chat clock: ok');
}

// 14. Workspace colour spec (owner request 2026-12-14): red = an error stalled the chat OR the
//     owner's input is needed (blocked / max-tokens until read, or a live pending question);
//     yellow = a working chat (agent running or a live background job); green = finished
//     successfully, unread. Each chat lights one colour; the chat the owner is in never lights green.
{
  const st = (needsInput, seq = 3, completed = 0) => ({ values: { needsInput: { needsInput, needsInputSeq: seq, completedSeq: completed } } });
  const snap = {
    sessions: { byId: { err: {}, ask: {}, work: {}, fin: {} }, projectionsBySession: {
      err: st('error'), ask: st('none'), work: st('none', 1, 4), fin: st('none', 1, 5),
    } },
    workspaces: { items: [{ workspaceId: 'w', sessionIds: ['err', 'ask', 'work', 'fin'] }], archivedSessionIds: [] },
    status: new Map([
      ['err', { running: false }],
      ['ask', { running: true, pendingInteraction: { key: 'q1', kind: 'question', sessionId: 'ask' } }],
      ['work', { running: true }],
      ['fin', { running: false, completionUnread: true }],
    ]),
  };
  assert.deepEqual(mod.workspaceCounts(snap, {}, undefined).get('w'), { red: 2, yellow: 1, green: 1, spin: 1 },
    'err=red (error), ask=red (pending question outranks running), work=yellow+spin (running), fin=green');
  assert.deepEqual(mod.workspaceCounts(snap, {}, 'fin').get('w'), { red: 2, yellow: 1, green: 0, spin: 1 }, 'the open chat never counts as finished-unread');
  assert.deepEqual(mod.workspaceCounts(snap, {}, 'ask').get('w'), { red: 1, yellow: 2, green: 1, spin: 2 }, 'a pending question in the open chat is already on screen: it counts as working, not red');
  // Attention (blocked/max-tokens) folds into red and stays read-gated like the old yellow dot.
  const blockedSnap = { ...snap, sessions: { ...snap.sessions, projectionsBySession: { ...snap.sessions.projectionsBySession, work: st('blocked', 9, 0) } } };
  assert.deepEqual(mod.workspaceCounts(blockedSnap, {}, undefined).get('w'), { red: 3, yellow: 0, green: 1, spin: 0 }, 'a blocked chat is red (needs you), not yellow');
  assert.deepEqual(mod.workspaceCounts(blockedSnap, { 'work:y': 9 }, undefined).get('w'), { red: 3, yellow: 0, green: 1, spin: 0 }, 'a blocked chat stays red until continued (owner 2026-12-30); red chats do not also spin');
  // A running chat and an expecting (live-job) chat side by side: one spinner, two yellows.
  const mixedSnap = {
    ...snap,
    sessions: { ...snap.sessions, projectionsBySession: { ...snap.sessions.projectionsBySession, ask: st('none', 1, 0) } },
    status: new Map([
      ['err', { running: false }],
      ['ask', { running: false }],
      ['work', { running: true }],
      ['fin', { running: false, completionUnread: true }],
    ]),
  };
  assert.deepEqual(mod.workspaceCounts(mixedSnap, {}, undefined, new Set(), new Map([['ask', 1]])).get('w'), { red: 1, yellow: 2, green: 1, spin: 1 }, 'the running chat spins; the expecting chat is the second yellow');
  console.log('workspace colour spec: ok');
}
