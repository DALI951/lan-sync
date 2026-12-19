import { LanSyncClient, TIMER_ID } from './sync-core.js';

const $ = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const mode = params.get('mode') || (['127.0.0.1', 'localhost'].includes(location.hostname) ? 'host' : 'client');
const client = new LanSyncClient();
let selectedTask = '';
let hostStatus = null;
let localError = '';

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}
function showError(msg) { localError = msg || ''; render(client.snapshotState()); }
function fmtDuration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map(n => String(n).padStart(2, '0')).join(':');
}
function elapsed(timer) {
  if (!timer) return 0;
  return (timer.data.accumulatedMs || 0) + (timer.data.running ? Date.now() - timer.data.startedAt : 0);
}

client.onChange(render);

function render(s) {
  const pill = $('status-pill');
  pill.textContent = (s.status || 'offline').toUpperCase().replace('_', ' ');
  pill.className = 'pill pill-' + s.status;
  $('device-name').textContent = s.deviceName ? '· ' + s.deviceName : '';
  $('host-panel').classList.toggle('hidden', mode !== 'host');
  $('pair-panel').classList.toggle('hidden', mode === 'host' || !!s.paired);
  $('btn-unpair').classList.toggle('hidden', !s.paired);
  $('host-input').value = $('host-input').value || s.host;
  $('name-input').value = $('name-input').value || s.deviceName;
  const err = localError || s.error;
  $('error-bar').textContent = err;
  $('error-bar').classList.toggle('hidden', !err);

  const open = s.tasks.filter(t => !t.data.completed).length;
  $('task-count').textContent = open + ' open';
  const list = $('task-list'); list.replaceChildren();
  if (!s.tasks.length) list.append(el('div', 'empty', 'No tasks yet. Add one above — it syncs to the paired device automatically.'));
  for (const t of s.tasks) {
    const row = el('div', 'task' + (t.data.completed ? ' done' : ''));
    const check = el('input', 'task-check'); check.type = 'checkbox'; check.checked = !!t.data.completed;
    check.addEventListener('change', async () => { try { showError(''); await client.setTaskDone(t.id, check.checked); } catch (e) { showError(e.message); } });
    const body = el('div', 'task-body');
    body.append(el('div', 'task-title', t.data.title || 'Untitled'));
    if (t.data.notes) body.append(el('div', 'task-note', t.data.notes));
    const actions = el('div', 'task-actions');
    const edit = el('button', 'icon-btn', 'Edit');
    edit.addEventListener('click', async () => {
      const title = prompt('Task title', t.data.title || '');
      if (title === null) return;
      const notes = prompt('Note', t.data.notes || '') ?? '';
      try { await client.editTask(t.id, title, notes); } catch (e) { showError(e.message); }
    });
    const del = el('button', 'icon-btn', 'Delete');
    del.addEventListener('click', async () => {
      if (!confirm('Delete this task on both devices?')) return;
      try { await client.deleteTask(t.id); } catch (e) { showError(e.message); }
    });
    actions.append(edit, del); row.append(check, body, actions); list.append(row);
  }

  const select = $('timer-select'); select.replaceChildren();
  const none = el('option', '', 'No task selected'); none.value = ''; select.append(none);
  for (const t of s.tasks.filter(t => !t.data.completed)) {
    const o = el('option', '', t.data.title); o.value = t.id; select.append(o);
  }
  const timerTaskId = s.timer?.data?.taskId || '';
  selectedTask = selectedTask || timerTaskId;
  select.value = selectedTask;
  const chosen = s.tasks.find(t => t.id === selectedTask);
  $('timer-task').textContent = chosen ? 'Tracking: ' + chosen.data.title : 'Pick a task, then start.';
  updateClock();

  const grid = $('stats-grid'); grid.replaceChildren();
  const stats = s.stats;
  const cells = [
    [stats.totalTasks, 'tasks'], [stats.completed, 'completed'], [stats.open, 'open'],
    [stats.sessions, 'sessions'], [Math.round(stats.focusMs / 60000) + 'm', 'focused'], [stats.streakDays, 'day streak']
  ];
  for (const [v, label] of cells) {
    const c = el('div', 'stat'); c.append(el('b', '', String(v)), el('span', '', label)); grid.append(c);
  }

  const hist = $('history-list'); hist.replaceChildren();
  $('history-count').textContent = s.history.length + ' sessions';
  if (!s.history.length) hist.append(el('div', 'empty', 'Completed tasks will appear here with their focus time.'));
  for (const h of s.history.slice(0, 50)) {
    const row = el('div', 'history-row');
    row.append(el('span', '', h.data.title || 'Task'), el('span', '', fmtDuration(h.data.durationMs || 0) + ' · ' + new Date(h.data.completedAt).toLocaleString()));
    hist.append(row);
  }

  const cp = $('conflict-panel'); const cl = $('conflict-list'); cl.replaceChildren();
  cp.classList.toggle('hidden', !s.conflicts.length);
  for (const c of s.conflicts) {
    const box = el('div', 'conflict');
    box.append(el('div', 'eyebrow', c.kind + ' · ' + c.deviceId.slice(0, 8)));
    box.append(el('div', 'diff', 'Host (rev ' + c.serverRev + '): ' + JSON.stringify(c.server).slice(0, 160)));
    box.append(el('div', 'diff', 'Incoming: ' + JSON.stringify(c.incoming).slice(0, 160)));
    const row = el('div', 'button-row');
    const mine = el('button', 'btn btn-primary', 'Keep mine');
    mine.addEventListener('click', async () => { try { await client.overwrite(c); } catch (e) { showError(e.message); } });
    const server = el('button', 'btn btn-ghost', 'Use host version');
    server.addEventListener('click', async () => { try { await client.dismissConflict(c.id); } catch (e) { showError(e.message); } });
    row.append(mine, server); box.append(row); cl.append(box);
  }
}

function updateClock() { $('timer-clock').textContent = fmtDuration(elapsed(client.store.get(TIMER_ID))); }
setInterval(updateClock, 250);

async function pollHost() {
  if (mode !== 'host') return;
  try {
    const res = await fetch('/api/admin/status'); hostStatus = await res.json();
    $('btn-enable').disabled = hostStatus.enabled;
    $('btn-disable').disabled = !hostStatus.enabled;
    $('host-address').textContent = hostStatus.enabled
      ? 'Sync address: http://' + hostStatus.ip + ':' + hostStatus.port + '  ·  UDP discovery: ' + hostStatus.ip
      : 'SYNC OFF — your data stays on this PC only.';
    $('pin-value').textContent = hostStatus.pin ? hostStatus.pin.split('').join(' ') : '—— —— ——';
    const left = hostStatus.pinExpiresAt ? Math.max(0, Math.ceil((hostStatus.pinExpiresAt - Date.now()) / 1000)) : 0;
    $('pin-expiry').textContent = hostStatus.pin ? 'expires in ' + Math.floor(left / 60) + 'm ' + String(left % 60).padStart(2, '0') + 's' : 'PIN only while enabled';
    const devices = $('paired-devices'); devices.replaceChildren();
    for (const d of hostStatus.pairedDevices) devices.append(el('span', 'chip', d.name + ' · seen ' + new Date(d.lastSeen).toLocaleTimeString()));
    if (!hostStatus.pairedDevices.length) devices.append(el('span', 'chip', 'no paired devices'));
  } catch (e) { localError = 'Host console unreachable: ' + e.message; render(client.snapshotState()); }
}
setInterval(pollHost, 2000); pollHost();

$('btn-enable').addEventListener('click', async () => {
  try { showError(''); await fetch('/api/admin/enable', { method: 'POST' }); await pollHost(); } catch (e) { showError(e.message); }
});
$('btn-disable').addEventListener('click', async () => {
  if (!confirm('Disable LAN Sync? Paired devices will need to pair again.')) return;
  try { await fetch('/api/admin/disable', { method: 'POST' }); await pollHost(); } catch (e) { showError(e.message); }
});
$('btn-pair').addEventListener('click', async () => {
  try {
    showError('');
    await client.pair($('host-input').value, $('pin-input').value, $('name-input').value);
    showError('');
  } catch (e) { showError(e.message); }
});
$('btn-unpair').addEventListener('click', () => {
  if (confirm('Forget this host and erase the local copy?')) client.unpair();
});
$('btn-discover').addEventListener('click', async () => {
  const box = $('discovered'); box.replaceChildren();
  const hosts = await client.discover();
  if (!hosts.length) { box.append(el('div', 'empty', 'No host answered. Enter the IP shown on the PC.')); return; }
  for (const h of hosts) {
    const b = el('button', '', h.name + ' · ' + h.ip + ':' + h.port);
    b.addEventListener('click', () => { $('host-input').value = 'http://' + h.ip + ':' + h.port; });
    box.append(b);
  }
});
$('task-form').addEventListener('submit', async ev => {
  ev.preventDefault();
  const title = $('task-title').value.trim(); if (!title) return;
  try {
    showError(''); await client.addTask(title, $('task-notes').value);
    $('task-title').value = ''; $('task-notes').value = '';
  } catch (e) { showError(e.message); }
});
$('timer-select').addEventListener('change', ev => { selectedTask = ev.target.value; render(client.snapshotState()); });
$('btn-start').addEventListener('click', async () => {
  try { await client.startTimer(selectedTask || ''); showError(''); } catch (e) { showError(e.message); }
});
$('btn-pause').addEventListener('click', async () => {
  try { await client.pauseTimer(); } catch (e) { showError(e.message); }
});
$('btn-reset').addEventListener('click', async () => {
  try { await client.resetTimer(); } catch (e) { showError(e.message); }
});

// Resume a paired session after reload.
if (client.session && client.host) client.connect().catch(e => showError(e.message));
