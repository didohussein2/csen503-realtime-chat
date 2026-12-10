/**
 * UI controller: renders the screens and wires user actions to the
 * Store (state), ChatConnection (messaging protocols) and Api (REST).
 *
 * Screens: auth (login/register) -> main (conversation list + chat view).
 * Mobile: one pane at a time (list <-> chat). Wide screens: both side by side.
 */
import { PROTOCOLS } from '/shared/protocol/index.js';
import { Api, ApiError } from './api.js';
import { Store } from './store.js';
import { ChatConnection } from './connection.js';
import { runRttTest } from './diagnostics.js';
import { colorFor, escapeHtml as esc, fmtDay, fmtTime, initials } from './util.js';

const SESSION_KEY = 'chat:session';
const api = new Api();
const $ = (sel, root = document) => root.querySelector(sel);
const app = $('#app');
const wide = matchMedia('(min-width: 760px)');
const coarse = matchMedia('(pointer: coarse)');

let session = null; // { token, user: {username, displayName}, proto }
let store = null;
let conn = null;
let activeConv = null;
let diagResults = [];

// ===================================================================== boot

function loadSession() {
  try {
    return JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
  } catch {
    return null;
  }
}

function saveSession() {
  localStorage.setItem(SESSION_KEY, JSON.stringify(session));
}

function boot() {
  session = loadSession();
  if (session && session.token && PROTOCOLS[session.proto]) startMain();
  else renderAuth();
}

// ===================================================================== auth screen

function protocolOptions(selected) {
  return Object.values(PROTOCOLS)
    .map((p) => `<option value="${p.id}" ${p.id === selected ? 'selected' : ''}>${esc(p.label)}</option>`)
    .join('');
}

function renderAuth(message = '') {
  let mode = 'login';
  app.innerHTML = `
    <main class="auth">
      <div class="auth-card">
        <div class="logo">💬</div>
        <h1>LAN Chat</h1>
        <p class="muted">Real-time messaging over your local Wi-Fi</p>
        <div class="tabs" role="tablist">
          <button type="button" data-mode="login" class="active">Log in</button>
          <button type="button" data-mode="register">Register</button>
        </div>
        <form id="authForm" autocomplete="on">
          <label>Username
            <input name="username" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false"
                   required pattern="[A-Za-z0-9_]{3,20}" title="3-20 letters, digits or _">
          </label>
          <label class="reg-only">Display name
            <input name="displayName" maxlength="30" placeholder="optional">
          </label>
          <label>Password
            <input name="password" type="password" autocomplete="current-password" required minlength="4">
          </label>
          <label>Messaging protocol
            <select name="proto">${protocolOptions('ws-json')}</select>
          </label>
          <button class="primary" type="submit">Log in</button>
          <p class="error" id="authError">${esc(message)}</p>
        </form>
        <p class="muted small">Server: ${esc(location.host)}</p>
      </div>
    </main>`;

  const form = $('#authForm');
  const setMode = (m) => {
    mode = m;
    form.classList.toggle('register', m === 'register');
    app.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.mode === m));
    form.querySelector('button[type=submit]').textContent = m === 'login' ? 'Log in' : 'Create account';
    form.password.autocomplete = m === 'login' ? 'current-password' : 'new-password';
    $('#authError').textContent = '';
  };
  app.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = form.querySelector('button[type=submit]');
    btn.disabled = true;
    $('#authError').textContent = '';
    try {
      const f = new FormData(form);
      const username = String(f.get('username')).trim().toLowerCase();
      const res =
        mode === 'login'
          ? await api.login(username, f.get('password'))
          : await api.register(username, f.get('password'), String(f.get('displayName') || '').trim());
      session = { token: res.token, user: res.user, proto: f.get('proto') };
      saveSession();
      startMain();
    } catch (err) {
      $('#authError').textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  });
}

// ===================================================================== main screen

function startMain() {
  api.token = session.token;
  store = new Store(session.user);
  conn = new ChatConnection({
    store,
    token: session.token,
    protoId: session.proto,
    getActiveConv: () => (document.visibilityState === 'visible' ? activeConv : null),
  });

  renderMainShell();
  wireStore();
  wireConnection();
  renderAll();
  refreshDirectory();
  conn.start();
}

function renderMainShell() {
  app.innerHTML = `
    <div class="layout" data-view="list">
      <aside class="sidebar">
        <header class="topbar">
          <div class="avatar" style="background:${colorFor(session.user.username)}">${esc(initials(session.user.displayName))}</div>
          <div class="grow">
            <div class="title">${esc(session.user.displayName)}</div>
            <div id="connPill" class="pill"></div>
          </div>
          <button class="icon" id="menuBtn" title="Settings & diagnostics" aria-label="Settings">⚙︎</button>
        </header>
        <div class="list-actions">
          <button id="newGroupBtn" class="ghost">＋ New group</button>
        </div>
        <ul id="convList" class="conv-list"></ul>
      </aside>
      <section class="chat" id="chatPane">
        <div class="empty-chat" id="emptyChat">
          <div class="logo">💬</div>
          <p>Select a conversation</p>
        </div>
        <header class="topbar chat-header hidden" id="chatHeader">
          <button class="icon back" id="backBtn" aria-label="Back">‹</button>
          <div class="avatar" id="chatAvatar"></div>
          <div class="grow">
            <div class="title" id="chatTitle"></div>
            <div class="sub" id="chatSub"></div>
          </div>
          <button class="icon" id="infoBtn" title="Group info" aria-label="Info">ⓘ</button>
        </header>
        <div class="banner hidden" id="connBanner"></div>
        <div class="messages hidden" id="messages" aria-live="polite"></div>
        <form class="composer hidden" id="composer">
          <textarea id="input" rows="1" maxlength="4000" placeholder="Message" enterkeyhint="send" dir="auto"></textarea>
          <button class="send" type="submit" aria-label="Send">➤</button>
        </form>
      </section>
    </div>
    <div id="modalRoot"></div>`;

  $('#menuBtn').addEventListener('click', openSettings);
  $('#newGroupBtn').addEventListener('click', openNewGroup);
  $('#backBtn').addEventListener('click', () => openConv(null));
  $('#infoBtn').addEventListener('click', openConvInfo);
  $('#convList').addEventListener('click', (e) => {
    const li = e.target.closest('[data-conv]');
    if (li) openConv(li.dataset.conv);
  });
  $('#messages').addEventListener('click', (e) => {
    const failed = e.target.closest('[data-failed]');
    if (failed && confirm('Remove this unsent message?')) store.removeMessage(activeConv, failed.dataset.failed);
  });

  const input = $('#input');
  const autosize = () => {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 140) + 'px';
  };
  input.addEventListener('input', autosize);
  input.addEventListener('keydown', (e) => {
    // Desktop: Enter sends, Shift+Enter = new line. Phones: Enter = new line, use the button.
    if (e.key === 'Enter' && !e.shiftKey && !coarse.matches) {
      e.preventDefault();
      $('#composer').requestSubmit();
    }
  });
  $('#composer').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = input.value;
    if (!text.trim() || !activeConv) return;
    conn.sendMessage(activeConv, text);
    input.value = '';
    autosize();
    if (!coarse.matches) input.focus();
    scrollToBottom(true);
  });
  wide.addEventListener('change', () => renderAll());
}

function wireStore() {
  let queued = false;
  const schedule = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      renderConvList();
      renderChat();
      renderConnState(); // outbox size shown in the offline banner
    });
  };
  store.addEventListener('messages', (e) => {
    if (e.detail.conv === activeConv && document.visibilityState === 'visible') store.markRead(activeConv);
    schedule();
  });
  ['users', 'convs', 'unread'].forEach((t) => store.addEventListener(t, schedule));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && activeConv) store.markRead(activeConv);
  });
}

function wireConnection() {
  conn.addEventListener('state', renderConnState);
  conn.addEventListener('synced', () => refreshDirectory());
  conn.addEventListener('unknown-user', () => refreshDirectory());
  conn.addEventListener('auth-failed', () => logout('Your session expired - please log in again.'));
  conn.addEventListener('check-auth', async () => {
    try {
      await api.me();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) logout('Your session expired - please log in again.');
    }
  });
  conn.addEventListener('conv', async (e) => {
    const action = store.applyConvEvent(e.detail);
    if (action === 'removed' && activeConv === e.detail.id) openConv(null);
    if (action === 'added') await loadHistory(e.detail.id); // joined a group: fetch its past messages
    refreshDirectory();
  });
  conn.addEventListener('rtt', () => renderConnState());
}

/** Users + conversations (+ delivery cursors) via REST. Safe to call often. */
async function refreshDirectory() {
  try {
    const [users, convs] = await Promise.all([api.users(), api.conversations()]);
    const known = new Set(Object.keys(store.state.convs));
    store.setUsers(users);
    store.setConversations(convs);
    for (const c of convs) if (c.kind === 'group' && !known.has(c.id) && !store.list(c.id).length) loadHistory(c.id);
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) logout('Your session expired - please log in again.');
    // network errors: keep showing cached data
  }
}

async function loadHistory(convId) {
  try {
    const msgs = await api.history(convId);
    for (const m of msgs) store.addIncoming(m, { fromStream: false, activeConv: convId });
  } catch {
    /* offline - the message stream will catch up */
  }
}

// ===================================================================== rendering

function renderAll() {
  renderConvList();
  renderChat();
  renderConnState();
}

function renderConnState() {
  const pill = $('#connPill');
  const banner = $('#connBanner');
  if (!pill || !conn) return;
  const { state, detail } = conn;
  const proto = PROTOCOLS[conn.protoId].id.toUpperCase();
  const labels = {
    online: `Online · ${proto}${conn.lastRtt ? ` · ${Math.round(conn.lastRtt)} ms` : ''}`,
    syncing: 'Syncing…',
    connecting: `Connecting · ${proto}`,
    offline: conn.forcedOffline ? 'Offline (simulated)' : 'Offline · retrying',
  };
  pill.className = `pill ${state}`;
  pill.textContent = labels[state];
  pill.title = detail;

  const queued = store.state.outbox.length;
  if (state === 'online') {
    banner.classList.add('hidden');
  } else {
    banner.classList.remove('hidden');
    banner.className = `banner ${state}`;
    banner.textContent =
      state === 'offline'
        ? `You are offline${queued ? ` · ${queued} message(s) will be sent automatically` : ' · messages will be sent when you reconnect'}`
        : labels[state];
  }
}

function sortedConversations() {
  const convs = Object.values(store.state.convs);
  // Make sure there is a DM entry for every user so you can start a chat.
  for (const u of Object.keys(store.state.users)) {
    if (u !== session.user.username) {
      const id = store.dmId(u);
      if (!store.state.convs[id]) convs.push({ id, kind: 'dm', name: '', members: [session.user.username, u].sort(), cursors: {}, virtual: true });
    }
  }
  const activity = (c) => {
    const m = store.lastMessage(c.id);
    return m ? m.ts || m.cts : 0;
  };
  return convs.sort((a, b) => {
    if (a.id === 'g:general') return -1;
    if (b.id === 'g:general') return 1;
    const d = activity(b) - activity(a);
    return d !== 0 ? d : store.convTitle(a).localeCompare(store.convTitle(b));
  });
}

function avatarHtml(conv) {
  if (conv.kind === 'group') return `<div class="avatar group">${conv.id === 'g:general' ? '#' : '👥'}</div>`;
  const peer = store.dmPeer(conv.id);
  const u = store.state.users[peer];
  return `<div class="avatar" style="background:${colorFor(peer)}">${esc(initials(u?.displayName || peer))}${u?.online ? '<span class="dot"></span>' : ''}</div>`;
}

function renderConvList() {
  const ul = $('#convList');
  if (!ul) return;
  ul.innerHTML = sortedConversations()
    .map((c) => {
      const last = store.lastMessage(c.id);
      const unread = store.state.unread[c.id] || 0;
      let preview = c.kind === 'group' ? `${c.members.length} members` : store.state.users[store.dmPeer(c.id)]?.online ? 'online' : 'offline';
      if (last) {
        const who = last.from === session.user.username ? 'You: ' : c.kind === 'group' ? `${store.displayName(last.from)}: ` : '';
        preview = `${last.status === 'pending' ? '🕓 ' : ''}${who}${last.text.replace(/\s+/g, ' ')}`;
      }
      return `
        <li data-conv="${esc(c.id)}" class="${c.id === activeConv ? 'active' : ''}">
          ${avatarHtml(c)}
          <div class="grow">
            <div class="row"><span class="name">${esc(store.convTitle(c))}</span><span class="time">${last ? fmtTime(last.ts || last.cts) : ''}</span></div>
            <div class="row"><span class="preview" dir="auto">${esc(preview.slice(0, 80))}</span>${unread ? `<span class="badge">${unread}</span>` : ''}</div>
          </div>
        </li>`;
    })
    .join('');
}

function currentConv() {
  if (!activeConv) return null;
  return store.state.convs[activeConv] || (activeConv.startsWith('dm:') ? store.ensureDm(store.dmPeer(activeConv)) : null);
}

function renderChat() {
  const layout = $('.layout');
  if (!layout) return;
  layout.dataset.view = activeConv ? 'chat' : 'list';
  const conv = currentConv();
  const show = !!conv;
  for (const id of ['chatHeader', 'messages', 'composer']) $(`#${id}`).classList.toggle('hidden', !show);
  $('#emptyChat').classList.toggle('hidden', show);
  $('#backBtn').classList.toggle('hidden', wide.matches);
  if (!conv) return;

  $('#chatAvatar').outerHTML = avatarHtml(conv).replace('class="avatar', 'id="chatAvatar" class="avatar');
  $('#chatTitle').textContent = store.convTitle(conv);
  if (conv.kind === 'dm') {
    $('#chatSub').textContent = store.state.users[store.dmPeer(conv.id)]?.online ? 'online' : 'offline';
  } else {
    const online = conv.members.filter((u) => store.state.users[u]?.online).length;
    $('#chatSub').textContent = `${conv.members.length} members · ${online} online`;
  }
  $('#infoBtn').classList.toggle('hidden', conv.kind !== 'group');
  renderMessages(conv);
}

function statusIcon(conv, m) {
  if (m.status === 'pending') return '<span class="st" title="Waiting to be sent">🕓</span>';
  if (m.status === 'failed') return '<span class="st failed" title="Not sent">⚠</span>';
  if (store.isDelivered(conv, m)) return '<span class="st delivered" title="Delivered">✓✓</span>';
  return '<span class="st" title="Sent to server">✓</span>';
}

function renderMessages(conv) {
  const box = $('#messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  const list = store.list(conv.id);
  let lastDay = '';
  let lastFrom = '';
  const parts = [];
  for (const m of list) {
    const ts = m.ts || m.cts;
    const day = fmtDay(ts);
    if (day !== lastDay) {
      parts.push(`<div class="day"><span>${day}</span></div>`);
      lastDay = day;
      lastFrom = '';
    }
    const mine = m.from === session.user.username;
    const showName = conv.kind === 'group' && !mine && m.from !== lastFrom;
    lastFrom = m.from;
    parts.push(`
      <div class="msg ${mine ? 'mine' : 'theirs'} ${m.status}" ${m.status === 'failed' ? `data-failed="${esc(m.cid)}"` : ''}>
        ${showName ? `<div class="from" style="color:${colorFor(m.from)}">${esc(store.displayName(m.from))}</div>` : ''}
        <div class="text" dir="auto">${esc(m.text)}</div>
        <div class="meta">${fmtTime(ts)} ${mine ? statusIcon(conv, m) : ''}</div>
        ${m.status === 'failed' ? `<div class="err">Not sent: ${esc(m.error || 'error')} · tap to remove</div>` : ''}
      </div>`);
  }
  if (!list.length) parts.push('<div class="hint">No messages yet - say hi 👋</div>');
  box.innerHTML = parts.join('');
  if (nearBottom || box.dataset.conv !== conv.id) scrollToBottom();
  box.dataset.conv = conv.id;
}

function scrollToBottom(smooth = false) {
  const box = $('#messages');
  if (box) box.scrollTo({ top: box.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
}

function openConv(id) {
  activeConv = id;
  if (id) {
    if (id.startsWith('dm:')) store.ensureDm(store.dmPeer(id));
    store.markRead(id);
  }
  renderConvList();
  renderChat();
  if (id && !coarse.matches) $('#input').focus();
}

// ===================================================================== modals

function modal(html, onMount) {
  const root = $('#modalRoot');
  root.innerHTML = `<div class="backdrop"><div class="sheet" role="dialog">${html}</div></div>`;
  const close = () => (root.innerHTML = '');
  root.querySelector('.backdrop').addEventListener('click', (e) => {
    if (e.target.classList.contains('backdrop') || e.target.closest('[data-close]')) close();
  });
  onMount?.(root.querySelector('.sheet'), close);
}

function userCheckboxes(exclude) {
  const users = Object.values(store.state.users).filter((u) => !exclude.includes(u.username));
  if (!users.length) return '<p class="muted">Nobody else to add.</p>';
  return `<div class="checklist">${users
    .map(
      (u) => `<label><input type="checkbox" value="${esc(u.username)}">
        <span class="avatar sm" style="background:${colorFor(u.username)}">${esc(initials(u.displayName))}</span>
        ${esc(u.displayName)} <span class="muted">@${esc(u.username)}</span></label>`,
    )
    .join('')}</div>`;
}

function openNewGroup() {
  modal(
    `<h2>New group</h2>
     <label>Group name <input id="gName" maxlength="40" placeholder="e.g. Project team"></label>
     <p class="label">Members</p>
     ${userCheckboxes([session.user.username])}
     <p class="error" id="gErr"></p>
     <div class="actions"><button data-close class="ghost">Cancel</button><button id="gCreate" class="primary">Create</button></div>`,
    (sheet, close) => {
      $('#gCreate', sheet).addEventListener('click', async () => {
        const members = [...sheet.querySelectorAll('input[type=checkbox]:checked')].map((c) => c.value);
        try {
          const g = await api.createGroup($('#gName', sheet).value, members);
          store.applyConvEvent({ ...g, t: 'conv' });
          close();
          openConv(g.id);
        } catch (err) {
          $('#gErr', sheet).textContent = err.message;
        }
      });
    },
  );
}

function openConvInfo() {
  const conv = currentConv();
  if (!conv || conv.kind !== 'group') return;
  const isGeneral = conv.id === 'g:general';
  modal(
    `<h2>${esc(conv.name)}</h2>
     <p class="label">Members (${conv.members.length})</p>
     <ul class="members">${conv.members
       .map((u) => {
         const user = store.state.users[u];
         return `<li><span class="avatar sm" style="background:${colorFor(u)}">${esc(initials(user?.displayName || u))}</span>
           ${esc(store.displayName(u))} <span class="muted">${user?.online ? '● online' : 'offline'}</span></li>`;
       })
       .join('')}</ul>
     ${
       isGeneral
         ? '<p class="muted">Everyone is a member of General.</p>'
         : `<p class="label">Add members</p>${userCheckboxes(conv.members)}
            <p class="error" id="iErr"></p>
            <div class="actions"><button id="leaveBtn" class="danger">Leave group</button><button id="addBtn" class="primary">Add selected</button></div>`
     }
     <div class="actions"><button data-close class="ghost">Close</button></div>`,
    (sheet, close) => {
      $('#addBtn', sheet)?.addEventListener('click', async () => {
        const members = [...sheet.querySelectorAll('input[type=checkbox]:checked')].map((c) => c.value);
        if (!members.length) return;
        try {
          await api.addMembers(conv.id, members);
          close();
        } catch (err) {
          $('#iErr', sheet).textContent = err.message;
        }
      });
      $('#leaveBtn', sheet)?.addEventListener('click', async () => {
        if (!confirm(`Leave "${conv.name}"?`)) return;
        try {
          await api.leaveGroup(conv.id);
          store.applyConvEvent({ t: 'conv', id: conv.id, kind: 'group', name: conv.name, members: [], removed: true });
          close();
          openConv(null);
        } catch (err) {
          $('#iErr', sheet).textContent = err.message;
        }
      });
    },
  );
}

function openSettings() {
  modal(
    `<h2>Settings</h2>
     <label>Messaging protocol
       <select id="sProto">${protocolOptions(conn.protoId)}</select>
     </label>
     <label class="switch"><input type="checkbox" id="sOffline" ${conn.forcedOffline ? 'checked' : ''}>
       <span>Simulate offline (demo: messages queue, then sync on reconnect)</span></label>
     <p class="muted small">Status: <b id="sState"></b> · last sync cursor seq ${store.state.lastSeq} · outbox ${store.state.outbox.length}</p>

     <h3>Network diagnostics</h3>
     <p class="muted small">Measures round-trip time from this phone to the server. Run once near the router and once far away.</p>
     <div class="grid3">
       <label>Label <input id="dLabel" value="near" maxlength="30"></label>
       <label>Pings <input id="dCount" type="number" value="30" min="5" max="500"></label>
       <label>Payload <select id="dPad"><option value="0">0 B</option><option value="100">100 B</option><option value="1000">1 KB</option><option value="3500">3.5 KB</option></select></label>
     </div>
     <div class="actions">
       <button id="dRunOne" class="ghost">Test current protocol</button>
       <button id="dRunAll" class="primary">Compare all 3</button>
     </div>
     <p class="muted small" id="dProgress"></p>
     <div id="dResults"></div>

     <h3>Server</h3>
     <p class="small">Join from another phone: <b>${esc(location.origin)}</b><br>
       <a href="/dashboard" target="_blank">Open live server metrics dashboard ↗</a></p>
     <div class="actions"><button id="logoutBtn" class="danger">Log out</button><button data-close class="ghost">Close</button></div>`,
    (sheet) => {
      const st = () => ($('#sState', sheet).textContent = `${conn.state}${conn.detail ? ` (${conn.detail})` : ''}`);
      st();
      conn.addEventListener('state', st);
      $('#sProto', sheet).addEventListener('change', (e) => {
        session.proto = e.target.value;
        saveSession();
        conn.setProtocol(session.proto);
      });
      $('#sOffline', sheet).addEventListener('change', (e) => conn.setForcedOffline(e.target.checked));
      $('#logoutBtn', sheet).addEventListener('click', () => logout());
      renderDiagResults(sheet);

      const run = async (protos) => {
        const buttons = sheet.querySelectorAll('#dRunOne, #dRunAll');
        buttons.forEach((b) => (b.disabled = true));
        const label = $('#dLabel', sheet).value.trim() || 'test';
        const count = Math.max(5, Math.min(500, Number($('#dCount', sheet).value) || 30));
        const padBytes = Number($('#dPad', sheet).value);
        for (const protoId of protos) {
          try {
            const r = await runRttTest({
              protoId,
              token: session.token,
              since: store.state.lastSeq,
              count,
              padBytes,
              onProgress: (i, n, rtt) =>
                ($('#dProgress', sheet).textContent = `${protoId}: ping ${i}/${n} ${rtt === null ? 'lost' : `${rtt.toFixed(1)} ms`}`),
            });
            r.label = label;
            diagResults.push(r);
            const { samples, ...summary } = r;
            api.postDiagnostics(summary).catch(() => {});
          } catch (err) {
            $('#dProgress', sheet).textContent = `${protoId}: failed (${err.message})`;
          }
          renderDiagResults(sheet);
        }
        $('#dProgress', sheet).textContent = 'Done - results were also saved on the server (data/diagnostics.csv).';
        buttons.forEach((b) => (b.disabled = false));
      };
      $('#dRunOne', sheet).addEventListener('click', () => run([conn.protoId]));
      $('#dRunAll', sheet).addEventListener('click', () => run(Object.keys(PROTOCOLS)));
    },
  );
}

function renderDiagResults(sheet) {
  const box = $('#dResults', sheet);
  if (!box) return;
  if (!diagResults.length) {
    box.innerHTML = '';
    return;
  }
  box.innerHTML = `<table class="results">
    <tr><th>Label</th><th>Protocol</th><th>Payload</th><th>avg</th><th>p95</th><th>jitter</th><th>lost</th></tr>
    ${diagResults
      .map(
        (r) => `<tr><td>${esc(r.label)}</td><td>${esc(r.proto)}</td><td>${r.payloadBytes} B</td>
          <td>${r.avg ?? '-'} ms</td><td>${r.p95 ?? '-'} ms</td><td>${r.jitter ?? '-'} ms</td><td>${r.lost}/${r.count}</td></tr>`,
      )
      .join('')}
  </table>`;
}

// ===================================================================== logout

async function logout(message = '') {
  try {
    if (!message) await api.logout();
  } catch {
    /* ignore */
  }
  conn?.stop();
  store?.clear();
  localStorage.removeItem(SESSION_KEY);
  session = store = conn = null;
  activeConv = null;
  renderAuth(message);
}

boot();
