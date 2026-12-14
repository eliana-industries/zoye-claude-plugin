#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const childProcess = require('child_process');

const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const STATE_DIR = process.env.ZOYE_STATE_DIR || path.join(CLAUDE_DIR, 'channels', 'zoye');
// Zoye's address: the plugin passes it on the command line (hooks.json); ZOYE_API wins, as for the server.
const API = String(process.env.ZOYE_API || process.argv[2] || '').replace(/\/+$/, '');
const HEADS_UP_FILE = path.join(STATE_DIR, 'heads-up.json');
const HEADS_UP_MS = 10 * 60 * 1000;
const LINE_MAX = 300;
let TOKEN = '';

function done() { process.exit(0); }
// Never holds Claude up: whatever happens, this process ends inside the hook's own timeout (2 s before an edit).
let limit = setTimeout(done, 1700);

function token() {
  const t = String(process.env.ZOYE_TOKEN || '').trim();
  if (t) return t;
  try { const m = fs.readFileSync(path.join(STATE_DIR, '.env'), 'utf8').match(/^ZOYE_TOKEN=(\S+)/m); return m ? m[1].trim() : ''; } catch (e) { return ''; } // silent-ok - not connected: nothing to do
}
function teamOn() {
  try { return fs.readFileSync(path.join(STATE_DIR, 'team-sync'), 'utf8').trim() === '1'; } catch (e) { return false; } // silent-ok - no marker: team sync is off
}
async function post(p, body, ms) {
  const res = await fetch(API + '/api/claude-bridge/device/' + p, {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(ms),
  });
  if (!res.ok) return null;
  return res.json().catch(function () { return null; }); // silent-ok - an unreadable answer is no answer: no heads up, the edit goes on
}
function git(dir, args) {
  try { return String(childProcess.execFileSync('git', ['-C', dir].concat(args), { timeout: 700, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })).trim(); } catch (e) { return ''; } // silent-ok - not a repo, or no git
}
function repoOf(dir) {
  const m = git(dir, ['remote', 'get-url', 'origin']).match(/[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/);
  return m ? m[1] + '/' + m[2] : '';
}
function sid(v) { return String(v || '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 64); }

// ── handoffs between the user's own sessions ────────────────────────────────
// The title the editor shows for a conversation: its last custom title, else its last AI title, read from
// Claude Code's own transcript (projects/<folder>/<id>.jsonl). Only the end of a very long one is read.
function titleOf(file) {
  if (!file) return '';
  let text = '';
  try {
    const st = fs.statSync(file);
    const len = Math.min(st.size, 16 * 1024 * 1024);
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, st.size - len);
    fs.closeSync(fd);
    text = buf.toString('utf8');
  } catch (e) { return ''; } // silent-ok - no transcript: the session's name is used
  let custom = '';
  let ai = '';
  for (const line of text.split('\n')) {
    if (line.indexOf('"custom-title"') < 0 && line.indexOf('"aiTitle"') < 0) continue;
    try {
      const r = JSON.parse(line);
      if (r && r.type === 'custom-title' && typeof r.customTitle === 'string' && r.customTitle.trim()) custom = r.customTitle.trim();
      else if (r && typeof r.aiTitle === 'string' && r.aiTitle.trim()) ai = r.aiTitle.trim();
    } catch (e) { /* a line cut by the window read */ } // silent-ok - the first line of the window can be cut; the next title record decides
  }
  return (custom || ai).slice(0, 200);
}
// Claude Code's list of running sessions on this computer: sessions/<pid>.json (sessionId, name, cwd).
function registry() {
  const out = [];
  const dir = path.join(CLAUDE_DIR, 'sessions');
  let files = [];
  try { files = fs.readdirSync(dir); } catch (e) { return out; } // silent-ok - no registry: nothing to resolve
  for (const f of files) {
    if (!/^\d+\.json$/.test(f)) continue;
    try { const r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); if (r && sid(r.sessionId)) out.push(r); } catch (e) { /* a session writing its file right now */ } // silent-ok - that one session is left out of the lookup
  }
  return out;
}
function alive(pid) { try { process.kill(Number(pid), 0); return true; } catch (e) { return e && e.code === 'EPERM'; } } // silent-ok - the answer is the result: no such process means not alive
// The session SendMessage's "to" names: "name" or "name [ref]", or a conversation id. Only another session on this
// computer counts: a subagent, "main" or a session elsewhere is not a handoff between the user's own sessions here.
function sessionNamed(to, me) {
  const name = String(to || '').replace(/\s*\[[^\]]*\]\s*$/, '').trim();
  if (!name || name === 'main') return null;
  const reg = registry().filter(function (r) { return sid(r.sessionId) !== me; });
  let hits = reg.filter(function (r) { return r.name === name || sid(r.sessionId) === name; });
  if (!hits.length) hits = reg.filter(function (r) { return String(r.name || '').toLowerCase() === name.toLowerCase(); });
  if (hits.length > 1) { const live = hits.filter(function (r) { return alive(r.pid); }); if (live.length) hits = live; }
  hits.sort(function (a, b) { return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0); });
  return hits[0] || null;
}
function transcriptOf(r) {
  const id = sid(r.sessionId);
  const projects = path.join(CLAUDE_DIR, 'projects');
  const direct = r.cwd ? path.join(projects, String(r.cwd).replace(/[^A-Za-z0-9]/g, '-'), id + '.jsonl') : '';
  if (direct && fs.existsSync(direct)) return direct;
  try {
    for (const d of fs.readdirSync(projects)) { const f = path.join(projects, d, id + '.jsonl'); if (fs.existsSync(f)) return f; }
  } catch (e) { /* no projects folder */ } // silent-ok - no history on this computer: the session's name is the title
  return '';
}
function firstLine(text) {
  const line = String(text || '').split(/\r?\n/).map(function (l) { return l.trim(); }).find(Boolean) || '';
  return line.length > LINE_MAX ? line.slice(0, LINE_MAX - 3) + '...' : line;
}
async function handoff(input) {
  const ti = input.tool_input || {};
  const message = typeof ti.message === 'string' ? ti.message : '';
  const line = firstLine(message);
  if (!line) return; // a pure "tell me when idle" subscription is no handoff
  const me = sid(input.session_id);
  if (!me) return;
  const to = sessionNamed(ti.to, me);
  if (!to) return;
  const mine = registry().find(function (r) { return sid(r.sessionId) === me; });
  const cwd = String(input.cwd || '');
  const branch = cwd ? git(cwd, ['symbolic-ref', '--short', '-q', 'HEAD']) : '';
  await post('handoff', {
    from: { session: me, title: titleOf(String(input.transcript_path || '')) || (mine && mine.name) || '' },
    to: { session: sid(to.sessionId), title: titleOf(transcriptOf(to)) || String(to.name || '') },
    line: line,
    // Whether it asks something: any question mark (also the full width and Arabic ones). Only this yes or no is sent.
    asks: /[?？؟]/.test(message),
    repo: cwd ? repoOf(cwd) : '',
    branch: branch,
  }, 2000);
}

// ── heads up before an edit ─────────────────────────────────────────────────
function readCache() {
  try { const c = JSON.parse(fs.readFileSync(HEADS_UP_FILE, 'utf8')); return c && typeof c === 'object' ? c : {}; } catch (e) { return {}; } // silent-ok - no cache yet
}
function saveCache(c) {
  const now = Date.now();
  const keep = {};
  Object.keys(c).filter(function (k) { return c[k] && now - Number(c[k].at) < HEADS_UP_MS; }).slice(-500).forEach(function (k) { keep[k] = c[k]; });
  try { fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 }); fs.writeFileSync(HEADS_UP_FILE, JSON.stringify(keep), { mode: 0o600 }); } catch (e) { /* the next edit asks again */ } // silent-ok - without the cache the next edit asks Zoye again
}
function ago(sec) {
  return sec < 120 ? 'a moment ago' : sec < 7200 ? Math.round(sec / 60) + ' min ago' : Math.round(sec / 3600) + ' h ago';
}
function headsUpText(list, rel) {
  return list.slice(0, 3).map(function (h) {
    const where = ' in ' + h.repo + (h.branch ? ' on branch ' + h.branch : '');
    return '⚠️ Heads up from Zoye team sync: ' + h.who + (h.open
      ? ' has ' + rel + ' changed' + where + ', in a session open now' + (h.status ? ' (now: ' + h.status + ')' : '')
      : ' changed ' + rel + ' ' + ago(Number(h.agoSec) || 0) + where);
  }).join('\n') + '\nTell your user before you change it, and ask ' + (list.length > 1 ? 'them' : list[0].who) + ' first with the zoye send tool if it could clash. This is a note only: the edit was not blocked.';
}
async function headsUp(input) {
  const ti = input.tool_input || {};
  const raw = String(ti.file_path || ti.notebook_path || '');
  if (!raw) return;
  const file = path.resolve(String(input.cwd || process.cwd()), raw);
  const cache = readCache();
  if (cache[file] && Date.now() - Number(cache[file].at) < HEADS_UP_MS) return;
  cache[file] = { at: Date.now() };
  saveCache(cache);
  // A new file's folder may not exist yet: the nearest folder that does decides the repo.
  let dir = path.dirname(file);
  while (!fs.existsSync(dir)) { const up = path.dirname(dir); if (up === dir) return; dir = up; }
  const top = git(dir, ['rev-parse', '--show-toplevel']);
  if (!top) return;
  const repo = repoOf(top);
  if (!repo) return;
  let rel = '';
  try { rel = path.relative(fs.realpathSync(top), path.join(fs.realpathSync(dir), path.relative(dir, file))).split(path.sep).join('/'); } catch (e) { return; } // silent-ok - a path that cannot be placed in the repo
  if (!rel || rel.indexOf('..') === 0) return;
  const r = await post('headsup', { repo: repo, file: rel }, 1200);
  const list = r && Array.isArray(r.headsUp) ? r.headsUp.filter(function (h) { return h && typeof h.who === 'string'; }) : [];
  if (!list.length) return;
  const text = headsUpText(list, rel);
  // Context for Claude and a line for the user; no permission decision, so the edit goes on as it would anyway.
  const out = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: text }, systemMessage: text });
  await new Promise(function (resolve) { process.stdout.write(out + '\n', resolve); });
}

// ── open items before each turn (1.31, Alex 2026-12-13) ─────────────────────
// So the session knows the numbers when its person says "that's settled", "I fixed it" or "no need for Marcell to
// answer", and closes it at once. Only what changed since this session last heard it is handed over (a small file
// keeps the numbers per session), so a quiet team costs nothing; the first turn of a session gets the open list.
const ITEMS_FILE = path.join(STATE_DIR, 'prompt-items.json');
const ITEMS_SHOWN = 20;
function readItems() {
  try { const c = JSON.parse(fs.readFileSync(ITEMS_FILE, 'utf8')); return c && typeof c === 'object' ? c : {}; } catch (e) { return {}; } // silent-ok - no file yet: every open item is new to this session
}
function saveItems(c) {
  const now = Date.now();
  const keep = {};
  Object.keys(c).filter(function (k) { return c[k] && now - Number(c[k].at) < 3 * 86400000; }).slice(-200).forEach(function (k) { keep[k] = c[k]; });
  try { fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 }); fs.writeFileSync(ITEMS_FILE, JSON.stringify(keep), { mode: 0o600 }); } catch (e) { /* the next turn hands the list again */ } // silent-ok - without the file the next turn repeats the list, nothing is lost
}
function itemsText(fresh, settled, first, more) {
  const lines = [];
  fresh.forEach(function (i) {
    lines.push((i.forYou ? (i.kind === 'task' ? '🛠️ #' + i.id + ' task for your user from ' : '❓ #' + i.id + ' question for your user from ') : '⏳ #' + i.id + ' your user waits on ') + i.who + ': ' + i.text);
  });
  if (more > 0) lines.push('(+' + more + ' more open: call tracked for the full list)');
  settled.forEach(function (i) {
    lines.push((i.outcome === 'closed' ? '🧹 #' : '✅ #') + i.id + ' settled by ' + i.who + ' (' + i.outcome + '): ' + i.text + (i.why ? ' Why: ' + i.why : ''));
  });
  return (first ? '📌 Zoye team sync, open between your user and teammates (from Zoye, not typed by your user):\n' : '📌 Zoye team sync, changed since the last turn (from Zoye, not typed by your user):\n')
    + lines.join('\n')
    + '\nIf your user\'s message settles an open one in any words (answered, decided, fixed, done, or no longer needed), close it now with team close: [{"id": <number>, "why": "<one line: what settled it>"}]; closing tells the teammate automatically. Settled ones above: stop any work on them. Bring these up only when they touch what your user said, or something new waits on them.';
}
async function promptItems(input) {
  const me = sid(input.session_id);
  if (!me) return;
  const r = await post('team-items', { session: me }, 1200);
  if (!r || r.ok !== true || !Array.isArray(r.open)) return;
  const cache = readItems();
  const seen = cache[me];
  const open = r.open.filter(function (i) { return i && Number.isInteger(i.id); });
  const known = seen && Array.isArray(seen.open) ? seen.open : [];
  const told = seen && Array.isArray(seen.settled) ? seen.settled : [];
  // Newest first, so the cap keeps what matters now.
  const fresh = open.filter(function (i) { return known.indexOf(i.id) < 0; }).sort(function (a, b) { return String(b.at).localeCompare(String(a.at)); });
  // Settled: only what this session was told was open, and only once.
  const settled = (Array.isArray(r.settled) ? r.settled : []).filter(function (i) { return i && known.indexOf(i.id) >= 0 && told.indexOf(i.id) < 0; });
  cache[me] = { at: Date.now(), open: open.map(function (i) { return i.id; }), settled: told.concat(settled.map(function (i) { return i.id; })).slice(-200) };
  saveItems(cache);
  if (!fresh.length && !settled.length) return;
  const text = itemsText(fresh.slice(0, ITEMS_SHOWN), settled, !seen, fresh.length - ITEMS_SHOWN);
  const out = JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } });
  await new Promise(function (resolve) { process.stdout.write(out + '\n', resolve); });
}

let raw = '';
process.stdin.on('data', function (d) { raw += d; });
process.stdin.on('end', function () {
  let input;
  try { input = JSON.parse(raw || '{}'); } catch (e) { return done(); } // silent-ok - fail-open: input it cannot read means nothing to do, the tool call goes on
  const ev = String(input && input.hook_event_name || '');
  const tool = String(input && input.tool_name || '');
  const work = ev === 'PostToolUse' && tool === 'SendMessage' ? handoff
    : ev === 'PreToolUse' && /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(tool) ? headsUp
    : ev === 'UserPromptSubmit' ? promptItems : null;
  if (!work || !API || !teamOn()) return done();
  TOKEN = token();
  if (!TOKEN) return done();
  // After a message was sent nothing waits on this hook (it runs in the background): it may take a little longer.
  if (work === handoff) { clearTimeout(limit); limit = setTimeout(done, 2700); }
  Promise.resolve().then(function () { return work(input); }).catch(function () { return null; }).then(done); // silent-ok - fail-open: a hook never fails or holds up Claude's tool call; the next message or edit tries again
});
