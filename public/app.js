(() => {
  'use strict';

  const IDB = window.BoosterIDB;
  const state = {
    notes: [],
    todos: [],
    focus_sessions: [],
    peers: [],
    online: false,
    filter: 'all',
    search: '',
    deviceId: '',
    deviceName: '',
    deviceToken: '',
    serverBaseUrl: '',
    isMaster: false,
    soundEnabled: true,
    appVersion: '1.1.0',
    devices: [],
    tempShares: [],
    pendingDeletions: [],
    chat: {
      session: null,
      messages: [],
    },
    lanInfo: null,
    timer: {
      plannedSec: 25 * 60,
      remainingSec: 25 * 60,
      running: false,
      startedAt: null,
      endAt: null,
      intervalId: null,
    },
  };

  let eventSource = null;
  let syncInFlight = false;
  let deferredInstallPrompt = null;
  let pendingMasterRequestId = null;

  function authHeaders(extra = {}) {
    const h = { ...extra };
    if (state.deviceToken) h['X-Device-Token'] = state.deviceToken;
    return h;
  }

  function normalizeServerUrl(raw = '') {
    let s = String(raw || '').trim().replace(/\/+$/, '');
    if (!s) return '';
    if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
    try {
      const u = new URL(s);
      if (!u.port && u.protocol === 'http:') u.port = '3456';
      return u.origin;
    } catch {
      return s;
    }
  }

  function apiUrl(url) {
    if (!url || /^https?:\/\//i.test(url)) return url;
    const base = (state.serverBaseUrl || '').replace(/\/+$/, '');
    return base ? `${base}${url.startsWith('/') ? url : `/${url}`}` : url;
  }

  function withToken(url) {
    const full = apiUrl(url);
    if (!state.deviceToken) return full;
    const sep = full.includes('?') ? '&' : '?';
    return `${full}${sep}token=${encodeURIComponent(state.deviceToken)}`;
  }

  function apiFetch(url, opts = {}) {
    return fetch(apiUrl(url), { ...opts, headers: authHeaders(opts.headers || {}) });
  }

  // ---------- Helpers ----------
  const $ = (id) => document.getElementById(id);
  const todayKey = (ts = Date.now()) => {
    const d = new Date(ts);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  };

  function uuid() {
    if (crypto.randomUUID) return crypto.randomUUID();
    return 'id-' + Date.now() + '-' + Math.random().toString(16).slice(2);
  }

  function escapeHtml(str = '') {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function linkify(text = '') {
    const escaped = escapeHtml(text);
    return escaped.replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');
  }

  function formatBytes(bytes = 0) {
    if (!bytes) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function formatTime(ts) {
    if (!ts) return '';
    return new Date(ts).toLocaleString([], {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  function toast(msg) {
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = msg;
    $('toast-container').appendChild(el);
    setTimeout(() => el.remove(), 3200);
  }

  function playChime() {
    if (!state.soundEnabled) return;
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const now = ctx.currentTime;
      [523.25, 659.25, 783.99].forEach((freq, i) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.001, now + i * 0.12);
        gain.gain.exponentialRampToValueAtTime(0.18, now + i * 0.12 + 0.03);
        gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.12 + 0.35);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + i * 0.12);
        osc.stop(now + i * 0.12 + 0.36);
      });
    } catch {
      // Ignore if audio context blocked
    }
  }

  // ---------- Offline-First Storage & Sync ----------
  async function loadFromIDB() {
    state.notes = (await IDB.getAll('notes')).filter((n) => !n.deleted_at);
    state.todos = (await IDB.getAll('todos')).filter((t) => !t.deleted_at);
    state.focus_sessions = (await IDB.getAll('focus_sessions')).filter((f) => !f.deleted_at);
    sortState();
    renderAll();
    updateOfflineQueueCount();
  }

  function sortState() {
    state.notes.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.created_at - a.created_at);
    state.todos.sort((a, b) => (b.is_daily ? 1 : 0) - (a.is_daily ? 1 : 0) || (a.completed ? 1 : 0) - (b.completed ? 1 : 0) || b.created_at - a.created_at);
    state.focus_sessions.sort((a, b) => b.started_at - a.started_at);
  }

  async function applyServerItems({ notes = [], todos = [], focus_sessions = [] }) {
    if (notes.length) await IDB.putMany('notes', notes);
    if (todos.length) await IDB.putMany('todos', todos);
    if (focus_sessions.length) await IDB.putMany('focus_sessions', focus_sessions);
    await loadFromIDB();
  }

  async function queueMutation(kind, item) {
    await IDB.put(kind, item);
    await IDB.put('sync_queue', { id: `${kind}:${item.id}`, kind, item });
    await loadFromIDB();
    if (state.online) {
      syncWithServer();
    }
  }

  async function updateOfflineQueueCount() {
    const q = await IDB.getAll('sync_queue');
    const fq = await IDB.getAll('file_queue');
    const total = q.length + fq.length;
    $('offline-queue-count').textContent = `${total} item${total === 1 ? '' : 's'}`;
    return total;
  }

  async function syncWithServer() {
    if (syncInFlight) return;
    syncInFlight = true;
    try {
      // 1. Flush any offline file uploads first
      const fileQueue = await IDB.getAll('file_queue');
      for (const fq of fileQueue) {
        const fd = new FormData();
        fd.append('id', fq.id);
        fd.append('title', fq.title || fq.filename);
        fd.append('content', fq.content || '');
        fd.append('tags', JSON.stringify(fq.tags || ['document']));
        fd.append('pinned', String(Boolean(fq.pinned)));
        fd.append('device_name', fq.device_name || state.deviceName);
        fd.append('file', fq.blob, fq.filename);
        const upRes = await apiFetch('/api/upload', { method: 'POST', body: fd });
        if (upRes.status === 401) {
          await handleUnauthorized();
          return;
        }
        if (upRes.ok) {
          const savedNote = await upRes.json();
          await IDB.put('notes', savedNote);
          await IDB.remove('file_queue', fq.id);
          if (fq.chatSessionId) {
            await apiFetch('/api/chat/message', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                sessionId: fq.chatSessionId,
                senderName: fq.device_name || state.deviceName,
                text: '',
                fileNoteId: savedNote.id,
                fileName: savedNote.file_name,
              }),
            }).catch(() => {});
          }
        }
      }

      // 2. Push queued JSON mutations & pull full state
      const queue = await IDB.getAll('sync_queue');
      const payload = { notes: [], todos: [], focus_sessions: [], since: 0 };
      for (const entry of queue) {
        if (entry.kind === 'notes') payload.notes.push(entry.item);
        if (entry.kind === 'todos') payload.todos.push(entry.item);
        if (entry.kind === 'focus_sessions') payload.focus_sessions.push(entry.item);
      }

      const res = await apiFetch('/api/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (res.status === 401) {
        await handleUnauthorized();
        return;
      }
      if (!res.ok) throw new Error('Sync failed');

      const serverState = await res.json();
      await IDB.clear('sync_queue');
      await applyServerItems(serverState);
      await IDB.setMeta('lastSyncAt', serverState.serverTime || Date.now());
      setOnlineStatus(true);
      await updateOfflineQueueCount();
    } catch {
      setOnlineStatus(false);
    } finally {
      syncInFlight = false;
    }
  }

  function setOnlineStatus(isOnline) {
    state.online = isOnline;
    const pill = $('sync-status-pill');
    const txt = $('sync-status-text');
    const detail = $('sync-detail-status');
    pill.classList.toggle('online', isOnline);
    pill.classList.toggle('offline', !isOnline);
    txt.textContent = isOnline ? 'Live on Wi-Fi' : 'Offline Mode';
    detail.textContent = isOnline ? 'Connected to Local Wi-Fi Channel' : 'Offline (changes queued locally)';
    const warn = $('server-offline-warning');
    if (warn) warn.classList.toggle('hidden', isOnline);
  }

  async function handleUnauthorized() {
    state.deviceToken = '';
    await IDB.setMeta('deviceToken', '');
    if (eventSource) eventSource.close();
    $('pair-lock-overlay').classList.remove('hidden');
  }

  function connectLocalChannel() {
    if (eventSource) {
      eventSource.close();
    }
    const url = withToken(`/api/events?deviceId=${encodeURIComponent(state.deviceId)}&deviceName=${encodeURIComponent(state.deviceName)}`);
    eventSource = new EventSource(url);

    eventSource.addEventListener('connected', (e) => {
      try {
        const info = JSON.parse(e.data || '{}');
        state.isMaster = Boolean(info.isMaster);
        $('master-devices-section').classList.toggle('hidden', !state.isMaster);
        $('lock-master-btn').classList.toggle('hidden', !state.isMaster);
        if ($('settings-lock-btn')) $('settings-lock-btn').classList.toggle('hidden', !state.isMaster);
        if ($('settings-role-badge')) $('settings-role-badge').textContent = state.isMaster ? 'Master Laptop' : 'Child Device';
        if (info.appVersion) checkForAppUpdate(info.appVersion);
      } catch {}
      setOnlineStatus(true);
      syncWithServer();
      fetchLanInfo();
      if (state.isMaster) {
        fetchTempShares();
        fetchPendingDeletions();
      }
    });

    eventSource.addEventListener('deletion_request', (e) => {
      if (!state.isMaster) return;
      try {
        const reqRow = JSON.parse(e.data);
        fetchPendingDeletions();
        toast(`Approval needed: ${reqRow.requested_by_name} wants to delete "${reqRow.label}"`);
      } catch {}
    });

    eventSource.addEventListener('chat_message_deleted', (e) => {
      try {
        const data = JSON.parse(e.data);
        if (state.chat.session && data.sessionId === state.chat.session.id) {
          state.chat.messages = state.chat.messages.filter((m) => m.id !== data.messageId);
          renderChatMessages();
        }
      } catch {}
    });

    eventSource.addEventListener('chat_message', (e) => {
      try {
        const data = JSON.parse(e.data);
        if (state.chat.session && data.sessionId === state.chat.session.id) {
          state.chat.messages.push(data.message);
          renderChatMessages();
        }
      } catch {}
    });

    eventSource.addEventListener('chat_closed', (e) => {
      try {
        const data = JSON.parse(e.data);
        if (state.chat.session && data.sessionId === state.chat.session.id) {
          state.chat.session = null;
          state.chat.messages = [];
          renderChatRoom();
          toast('Chat session was ended. Start a new chat for a fresh code.');
        }
      } catch {}
    });

    eventSource.addEventListener('sync_update', (e) => {
      try {
        const data = JSON.parse(e.data);
        applyServerItems(data);
      } catch {}
    });

    eventSource.addEventListener('peers', (e) => {
      try {
        const data = JSON.parse(e.data);
        state.peers = data.peers || [];
        renderPeers();
      } catch {}
    });

    eventSource.addEventListener('devices_updated', (e) => {
      try {
        const data = JSON.parse(e.data);
        state.devices = data.devices || [];
        renderAuthorizedDevices();
      } catch {}
    });

    eventSource.addEventListener('pair_request', (e) => {
      try {
        const data = JSON.parse(e.data);
        pendingMasterRequestId = data.requestId;
        $('incoming-dev-name').textContent = data.deviceName;
        $('incoming-dev-ip').textContent = data.ip || 'Local';
        $('incoming-confirm-code').textContent = data.confirmCode;
        $('master-incoming-box').classList.remove('hidden');
        $('master-pair-modal').classList.remove('hidden');
        playChime();
      } catch {}
    });

    eventSource.addEventListener('revoked', () => {
      toast('This device was revoked by Master');
      handleUnauthorized();
    });

    eventSource.onerror = () => {
      setOnlineStatus(false);
    };
  }

  async function fetchLanInfo() {
    try {
      const res = await apiFetch('/api/info');
      if (res.status === 401) return handleUnauthorized();
      if (!res.ok) return;
      state.lanInfo = await res.json();
      state.peers = state.lanInfo.peers || [];
      state.devices = state.lanInfo.devices || [];
      $('primary-lan-url').textContent = state.lanInfo.primaryLanUrl;
      $('wifi-qr-img').src = withToken(`/api/qr?text=${encodeURIComponent(state.lanInfo.primaryLanUrl)}&t=${Date.now()}`);
      $('export-backup-link').href = withToken('/api/export');
      if ($('settings-export-link')) $('settings-export-link').href = withToken('/api/export');
      const others = (state.lanInfo.lanAddresses || [])
        .map((a) => `${a.kind}: ${a.url} (${a.iface})`)
        .join(' • ');
      $('all-lan-urls').textContent = others ? `All interfaces: ${others}` : '';
      // Remember all laptop LAN/Bluetooth URLs for automatic discovery across networks
      const urls = (state.lanInfo.lanAddresses || []).map((a) => a.url).filter(Boolean);
      if (state.lanInfo.localUrl) urls.push(state.lanInfo.localUrl);
      if (urls.length) {
        const existing = await IDB.getMeta('knownServerUrls', []);
        const merged = Array.from(new Set([...urls, ...existing])).slice(0, 12);
        await IDB.setMeta('knownServerUrls', merged);
      }
      renderPeers();
      renderAuthorizedDevices();
    } catch {}
  }

  async function probeServerUrl(baseUrl, timeoutMs = 1500) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const url = baseUrl ? `${baseUrl.replace(/\/+$/, '')}/api/version` : '/api/version';
      const res = await fetch(url, { cache: 'no-store', signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) return false;
      const data = await res.json();
      return Boolean(data && data.version);
    } catch {
      clearTimeout(timer);
      return false;
    }
  }

  async function autoDiscoverServer(showToast = false) {
    const known = await IDB.getMeta('knownServerUrls', []);
    const candidates = Array.from(
      new Set([
        state.serverBaseUrl,
        '',
        ...known,
        'http://localhost:3456',
        'http://192.168.137.1:3456',
        'http://192.168.43.1:3456',
        'http://192.168.44.1:3456',
        'http://172.20.10.1:3456',
      ].filter((u) => u !== null && u !== undefined))
    );
    for (const candidate of candidates) {
      if (await probeServerUrl(candidate)) {
        state.serverBaseUrl = candidate;
        await IDB.setMeta('serverBaseUrl', candidate);
        if ($('server-url-input')) $('server-url-input').value = candidate;
        if ($('pair-server-url-input')) $('pair-server-url-input').value = candidate;
        connectLocalChannel();
        syncWithServer();
        if (showToast) toast(candidate ? `Connected to ${candidate}` : 'Connected to laptop');
        return true;
      }
    }
    // Fallback: fast parallel scan of common Wi-Fi / hotspot subnets when user triggers Auto-Find
    if (showToast) toast('Scanning Wi-Fi for Master Laptop...');
    const subnets = ['192.168.1', '192.168.0', '192.168.43', '192.168.137', '192.168.29'];
    for (const sub of subnets) {
      for (let start = 1; start <= 254; start += 32) {
        const batch = [];
        for (let i = start; i < start + 32 && i <= 254; i++) {
          const url = `http://${sub}.${i}:3456`;
          batch.push(probeServerUrl(url, 650).then((ok) => (ok ? url : null)));
        }
        const results = await Promise.all(batch);
        const found = results.find(Boolean);
        if (found) {
          state.serverBaseUrl = found;
          await IDB.setMeta('serverBaseUrl', found);
          if ($('server-url-input')) $('server-url-input').value = found;
          if ($('pair-server-url-input')) $('pair-server-url-input').value = found;
          connectLocalChannel();
          syncWithServer();
          if (showToast) toast(`Found Laptop at ${found}`);
          return true;
        }
      }
    }
    if (showToast) toast('Laptop not found on current Wi-Fi / Bluetooth');
    return false;
  }

  // ---------- Vault (Notes & Files) ----------
  async function saveTextNote() {
    const title = $('note-title-input').value.trim();
    const content = $('note-content-input').value.trim();
    const tagsRaw = $('note-tags-input').value.trim();
    const pinned = $('note-pin-input').checked;

    if (!title && !content) {
      toast('Write a note or attach a file first');
      return;
    }

    const now = Date.now();
    const tags = tagsRaw
      ? tagsRaw.split(',').map((t) => t.trim()).filter(Boolean)
      : [];

    const note = {
      id: uuid(),
      type: /^https?:\/\/\S+$/i.test(content) ? 'link' : 'text',
      title,
      content,
      tags,
      pinned,
      file_name: '',
      file_path: '',
      file_mime: '',
      file_size: 0,
      device_name: state.deviceName,
      created_at: now,
      updated_at: now,
      deleted_at: null,
    };

    $('note-title-input').value = '';
    $('note-content-input').value = '';
    $('note-tags-input').value = '';
    $('note-pin-input').checked = false;

    await queueMutation('notes', note);
    toast('Saved to Vault');
  }

  async function uploadFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;

    const tagsRaw = $('note-tags-input').value.trim();
    const tags = tagsRaw ? tagsRaw.split(',').map((t) => t.trim()).filter(Boolean) : ['document'];
    const pinned = $('note-pin-input').checked;

    for (const file of files) {
      const id = uuid();
      const now = Date.now();
      if (state.online) {
        const fd = new FormData();
        fd.append('id', id);
        fd.append('title', file.name);
        fd.append('tags', JSON.stringify(tags));
        fd.append('pinned', String(pinned));
        fd.append('device_name', state.deviceName);
        fd.append('file', file);
        try {
          const res = await apiFetch('/api/upload', { method: 'POST', body: fd });
          if (res.status === 401) {
            await handleUnauthorized();
            return;
          }
          if (res.ok) {
            const saved = await res.json();
            await IDB.put('notes', saved);
            await loadFromIDB();
            toast(`Uploaded ${file.name}`);
            continue;
          }
        } catch {}
      }
      // Offline fallback: store Blob in file_queue & placeholder note in IDB
      await IDB.put('file_queue', {
        id,
        filename: file.name,
        title: file.name,
        tags,
        pinned,
        device_name: state.deviceName,
        blob: file,
      });
      await IDB.put('notes', {
        id,
        type: 'file',
        title: file.name,
        content: 'Queued offline — will upload when back on Wi-Fi',
        tags,
        pinned,
        file_name: file.name,
        file_path: '',
        file_mime: file.type || 'application/octet-stream',
        file_size: file.size,
        device_name: state.deviceName,
        created_at: now,
        updated_at: now,
        deleted_at: null,
      });
      await loadFromIDB();
      await updateOfflineQueueCount();
      toast(`Queued ${file.name} for Wi-Fi sync`);
    }
  }

  function renderVault() {
    const list = $('vault-list');
    const q = state.search.toLowerCase();
    const filtered = state.notes.filter((n) => {
      if (state.filter === 'pinned' && !n.pinned) return false;
      if (state.filter === 'text' && n.type === 'file') return false;
      if (state.filter === 'file' && n.type !== 'file') return false;
      if (!q) return true;
      const hay = `${n.title} ${n.content} ${n.file_name} ${(n.tags || []).join(' ')}`.toLowerCase();
      return hay.includes(q);
    });

    if (!filtered.length) {
      list.innerHTML = '<div class="empty-state">No notes or documents yet. Drop a message, link, or file above!</div>';
      return;
    }

    list.innerHTML = filtered
      .map((n) => {
        const isImg = n.file_mime && n.file_mime.startsWith('image/') && n.file_path;
        const fileUrl = withToken(`/api/files/${encodeURIComponent(n.id)}`);
        const dlUrl = withToken(`/api/files/${encodeURIComponent(n.id)}?download=1`);
        const tagsHtml = (n.tags || []).map((t) => `<span class="tag">#${escapeHtml(t)}</span>`).join('');

        return `
          <article class="note-card ${n.pinned ? 'pinned' : ''}" data-id="${escapeHtml(n.id)}">
            <div class="note-header">
              <div>
                ${n.title ? `<h3 class="note-title">${escapeHtml(n.title)}</h3>` : ''}
                <div class="note-meta">
                  ${n.pinned ? 'Pinned • ' : ''}${escapeHtml(n.device_name || 'Device')} • ${formatTime(n.created_at)}
                </div>
              </div>
            </div>
            ${n.content ? `<div class="note-body">${linkify(n.content)}</div>` : ''}
            ${
              n.type === 'file'
                ? `<div class="file-preview">
                    <div>
                      <strong>${escapeHtml(n.file_name || 'File')}</strong>
                      <div class="note-meta">${formatBytes(n.file_size)}</div>
                    </div>
                    ${
                      n.file_path
                        ? `<div class="note-actions">
                            <a class="btn btn-sm btn-secondary" href="${fileUrl}" target="_blank">Open</a>
                            <a class="btn btn-sm btn-primary" href="${dlUrl}" download="${escapeHtml(n.file_name)}">Download</a>
                          </div>`
                        : '<span class="muted-text small">Pending Wi-Fi upload</span>'
                    }
                  </div>
                  ${isImg ? `<img src="${fileUrl}" alt="${escapeHtml(n.file_name)}" class="file-thumb" loading="lazy" />` : ''}`
                : ''
            }
            <div class="note-footer">
              <div class="tag-list">${tagsHtml}</div>
              <div class="note-actions">
                <button class="btn btn-sm btn-secondary" data-action="copy">Copy</button>
                <button class="btn btn-sm btn-secondary" data-action="pin">${n.pinned ? 'Unpin' : 'Pin'}</button>
                ${state.isMaster ? '<button class="btn btn-sm btn-secondary" data-action="temp-share">Temp Share</button>' : ''}
                <button class="btn btn-sm btn-secondary" data-action="share">Share</button>
                <button class="btn btn-sm btn-danger" data-action="delete">Delete</button>
              </div>
            </div>
          </article>
        `;
      })
      .join('');
  }

  // ---------- Todos, Daily Tasks & Reminders ----------
  async function addTodo() {
    const title = $('todo-title-input').value.trim();
    if (!title) {
      toast('Enter a task title');
      return;
    }
    const priority = $('todo-priority-input').value;
    const dueStr = $('todo-due-input').value;
    const isDaily = $('todo-daily-input').checked;
    const now = Date.now();

    const todo = {
      id: uuid(),
      title,
      notes: '',
      completed: false,
      priority,
      due_at: dueStr ? new Date(dueStr).getTime() : null,
      reminded: false,
      is_daily: isDaily,
      daily_completions: [],
      created_at: now,
      updated_at: now,
      deleted_at: null,
    };

    $('todo-title-input').value = '';
    $('todo-due-input').value = '';
    $('todo-daily-input').checked = false;

    await queueMutation('todos', todo);
    toast(isDaily ? 'Added Common Daily Task' : 'Task added');
  }

  function renderTodos() {
    const today = todayKey();
    const dailyTasks = state.todos.filter((t) => t.is_daily);
    const normalTasks = state.todos.filter((t) => !t.is_daily);

    const dailyDoneCount = dailyTasks.filter((t) => (t.daily_completions || []).includes(today)).length;
    $('daily-progress-badge').textContent = `${dailyDoneCount} / ${dailyTasks.length} today`;
    $('stat-daily-done').textContent = `${dailyDoneCount}/${dailyTasks.length}`;

    $('daily-todo-list').innerHTML = dailyTasks.length
      ? dailyTasks
          .map((t) => {
            const doneToday = (t.daily_completions || []).includes(today);
            const totalDays = (t.daily_completions || []).length;
            return `
              <div class="todo-item ${doneToday ? 'done' : ''}" data-id="${escapeHtml(t.id)}">
                <div class="todo-left">
                  <input type="checkbox" ${doneToday ? 'checked' : ''} data-action="toggle-daily" />
                  <div>
                    <div class="todo-text">${escapeHtml(t.title)}</div>
                    <div class="todo-meta">Completed ${totalDays} day${totalDays === 1 ? '' : 's'} total</div>
                  </div>
                </div>
                <button class="btn btn-sm btn-danger" data-action="delete-todo">Del</button>
              </div>
            `;
          })
          .join('')
      : '<div class="empty-state">No common daily tasks yet. Check "Common Daily Task" when adding one!</div>';

    $('normal-todo-list').innerHTML = normalTasks.length
      ? normalTasks
          .map((t) => `
            <div class="todo-item ${t.completed ? 'done' : ''}" data-id="${escapeHtml(t.id)}">
              <div class="todo-left">
                <input type="checkbox" ${t.completed ? 'checked' : ''} data-action="toggle-todo" />
                <div>
                  <div class="todo-text">${escapeHtml(t.title)}</div>
                  <div class="todo-meta">
                    <span class="priority-${escapeHtml(t.priority)}">${escapeHtml(t.priority.toUpperCase())}</span>
                    ${t.due_at ? ` • Reminder: ${formatTime(t.due_at)}` : ''}
                  </div>
                </div>
              </div>
              <button class="btn btn-sm btn-danger" data-action="delete-todo">Del</button>
            </div>
          `)
          .join('')
      : '<div class="empty-state">No one-time tasks. Add one above!</div>';

    // Populate Focus task dropdown
    const sel = $('focus-todo-select');
    const prev = sel.value;
    const activeTodos = state.todos.filter((t) => t.is_daily || !t.completed);
    sel.innerHTML =
      '<option value="">-- Link a task (optional) --</option>' +
      activeTodos.map((t) => `<option value="${escapeHtml(t.id)}">${escapeHtml(t.title)}</option>`).join('');
    sel.value = prev;
  }

  async function checkReminders() {
    const now = Date.now();
    for (const t of state.todos) {
      if (!t.completed && t.due_at && !t.reminded && t.due_at <= now) {
        t.reminded = true;
        t.updated_at = now;
        await queueMutation('todos', t);

        $('reminder-banner-title').textContent = `Reminder: ${t.title}`;
        $('reminder-banner-body').textContent = `Due at ${formatTime(t.due_at)}`;
        $('reminder-banner').classList.remove('hidden');
        playChime();

        if ('Notification' in window && Notification.permission === 'granted') {
          new Notification('Booster Reminder', { body: t.title, icon: '/icon.svg' });
        }
      }
    }
  }

  // ---------- Focus Timer & Daily Data ----------
  function renderTimerDisplay() {
    const sec = Math.max(0, Math.floor(state.timer.remainingSec));
    const m = String(Math.floor(sec / 60)).padStart(2, '0');
    const s = String(sec % 60).padStart(2, '0');
    $('timer-display').textContent = `${m}:${s}`;
    document.title = state.timer.running ? `${m}:${s} — Booster Focus` : 'Booster — Personal Local Hub';
  }

  function startTimer() {
    if (state.timer.running) return;
    const now = Date.now();
    if (!state.timer.startedAt) state.timer.startedAt = now;
    state.timer.endAt = now + state.timer.remainingSec * 1000;
    state.timer.running = true;

    $('timer-start-btn').disabled = true;
    $('timer-pause-btn').disabled = false;
    $('timer-complete-btn').disabled = false;
    $('timer-state-label').textContent = 'Focusing...';

    state.timer.intervalId = setInterval(() => {
      const left = Math.ceil((state.timer.endAt - Date.now()) / 1000);
      if (left <= 0) {
        state.timer.remainingSec = 0;
        renderTimerDisplay();
        completeFocusSession(true);
      } else {
        state.timer.remainingSec = left;
        renderTimerDisplay();
      }
    }, 500);
  }

  function pauseTimer() {
    if (!state.timer.running) return;
    clearInterval(state.timer.intervalId);
    state.timer.running = false;
    $('timer-start-btn').disabled = false;
    $('timer-pause-btn').disabled = true;
    $('timer-state-label').textContent = 'Paused';
  }

  function resetTimer() {
    clearInterval(state.timer.intervalId);
    const mins = Math.max(1, Number($('custom-mins-input').value || 25));
    state.timer.plannedSec = mins * 60;
    state.timer.remainingSec = mins * 60;
    state.timer.running = false;
    state.timer.startedAt = null;
    state.timer.endAt = null;
    $('timer-start-btn').disabled = false;
    $('timer-pause-btn').disabled = true;
    $('timer-complete-btn').disabled = true;
    $('timer-state-label').textContent = 'Ready to focus';
    renderTimerDisplay();
  }

  async function completeFocusSession(autoFinished = false) {
    clearInterval(state.timer.intervalId);
    const elapsedSec = Math.max(
      1,
      state.timer.plannedSec - state.timer.remainingSec
    );
    const todoId = $('focus-todo-select').value || null;
    const linkedTodo = state.todos.find((t) => t.id === todoId);
    const label = $('focus-label-input').value.trim() || (linkedTodo ? linkedTodo.title : 'Focus Session');
    const now = Date.now();

    const session = {
      id: uuid(),
      label,
      todo_id: todoId,
      duration_sec: elapsedSec,
      completed: true,
      date_key: todayKey(now),
      started_at: state.timer.startedAt || now - elapsedSec * 1000,
      ended_at: now,
      updated_at: now,
      deleted_at: null,
    };

    if (autoFinished) {
      playChime();
      if ('Notification' in window && Notification.permission === 'granted') {
        new Notification('Focus Complete!', { body: `${label} (${Math.round(elapsedSec / 60)}m)`, icon: '/icon.svg' });
      }
    }

    resetTimer();
    await queueMutation('focus_sessions', session);
    toast(`Recorded ${Math.max(1, Math.round(elapsedSec / 60))}m focus session`);
  }

  function renderFocusStats() {
    const today = todayKey();
    const todaySessions = state.focus_sessions.filter((f) => f.date_key === today);
    const totalMinsToday = Math.round(todaySessions.reduce((acc, s) => acc + (s.duration_sec || 0), 0) / 60);

    $('stat-today-mins').textContent = `${totalMinsToday}m`;
    $('stat-today-sessions').textContent = String(todaySessions.length);

    // 7-day bar chart
    const days = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(Date.now() - i * 86400000);
      const key = todayKey(d.getTime());
      const mins = Math.round(
        state.focus_sessions
          .filter((f) => f.date_key === key)
          .reduce((acc, s) => acc + (s.duration_sec || 0), 0) / 60
      );
      days.push({
        label: d.toLocaleDateString([], { weekday: 'short' }),
        mins,
      });
    }
    const maxMins = Math.max(30, ...days.map((d) => d.mins));
    $('focus-chart').innerHTML = days
      .map((d) => {
        const h = Math.max(4, Math.round((d.mins / maxMins) * 76));
        return `
          <div class="chart-bar-wrap" title="${d.label}: ${d.mins}m">
            <div class="chart-bar" style="height:${h}px"></div>
            <span class="chart-day">${d.label}</span>
          </div>
        `;
      })
      .join('');

    $('focus-history-list').innerHTML = state.focus_sessions.length
      ? state.focus_sessions
          .slice(0, 15)
          .map(
            (s) => `
              <div class="history-row">
                <span>${escapeHtml(s.label)} <span class="muted-text small">(${s.date_key})</span></span>
                <strong>${Math.max(1, Math.round(s.duration_sec / 60))}m</strong>
              </div>
            `
          )
          .join('')
      : '<div class="empty-state">No focus sessions recorded yet.</div>';
  }

  function renderPeers() {
    const el = $('peers-list');
    if (!state.peers.length) {
      el.innerHTML = '<div class="muted-text small">No other devices connected right now.</div>';
      return;
    }
    el.innerHTML = state.peers
      .map(
        (p) => `
          <div class="peer-row">
            <strong>${escapeHtml(p.deviceName)}</strong>
            <span class="muted-text">${escapeHtml(p.ip || 'Local')}</span>
          </div>
        `
      )
      .join('');
  }

  function renderAuthorizedDevices() {
    const el = $('authorized-devices-list');
    if (!el) return;
    const active = (state.devices || []).filter((d) => !d.revoked_at);
    if (!active.length) {
      el.innerHTML = '<div class="muted-text small">No paired remote devices yet. Click "+ Pair New Device" to add your phone.</div>';
      return;
    }
    el.innerHTML = active
      .map(
        (d) => `
          <div class="peer-row">
            <div>
              <strong>${escapeHtml(d.name)}</strong>
              <div class="muted-text small">${escapeHtml(d.ip || 'Local')} • Paired ${formatTime(d.created_at)}</div>
            </div>
            ${
              d.is_master
                ? '<span class="badge">Master</span>'
                : `<button class="btn btn-sm btn-danger" data-revoke-id="${escapeHtml(d.id)}">Revoke</button>`
            }
          </div>
        `
      )
      .join('');
  }

  // ---------- Temporary Shares & Code-Gated Chat ----------
  async function fetchTempShares() {
    if (!state.isMaster) return;
    try {
      const res = await apiFetch('/api/shares');
      if (!res.ok) return;
      const data = await res.json();
      state.tempShares = data.shares || [];
      renderTempShares();
    } catch {}
  }

  function renderTempShares() {
    const el = $('temp-shares-list');
    if (!el) return;
    if (!state.tempShares.length) {
      el.innerHTML = '<div class="muted-text small">No active temporary links.</div>';
      return;
    }
    el.innerHTML = state.tempShares
      .map(
        (s) => `
          <div class="peer-row">
            <div>
              <strong>${escapeHtml(s.label)}</strong>
              <div class="muted-text small">Scope: ${escapeHtml(s.scope)} • Expires ${formatTime(s.expires_at)}</div>
            </div>
            <button class="btn btn-sm btn-danger" data-revoke-share="${escapeHtml(s.id)}">Revoke</button>
          </div>
        `
      )
      .join('');
  }

  async function fetchPendingDeletions() {
    if (!state.isMaster) return;
    try {
      const res = await apiFetch('/api/deletions');
      if (!res.ok) return;
      const data = await res.json();
      state.pendingDeletions = data.deletions || [];
      renderPendingDeletions();
    } catch {}
  }

  function renderPendingDeletions() {
    const el = $('pending-deletions-list');
    const badge = $('pending-deletions-count');
    if (badge) {
      badge.textContent = String(state.pendingDeletions.length);
      badge.classList.toggle('hidden', state.pendingDeletions.length === 0);
    }
    if (!el) return;
    if (!state.pendingDeletions.length) {
      el.innerHTML = '<div class="muted-text small">No pending deletion requests.</div>';
      return;
    }
    el.innerHTML = state.pendingDeletions
      .map(
        (d) => `
          <div class="peer-row">
            <div>
              <strong>${escapeHtml(d.label || d.target_id)}</strong>
              <div class="muted-text small">From ${escapeHtml(d.requested_by_name)} • ${escapeHtml(d.kind)} • ${formatTime(d.created_at)}</div>
            </div>
            <div style="display:flex; gap:6px;">
              <button class="btn btn-sm btn-primary" data-del-approve="${escapeHtml(d.id)}">Approve</button>
              <button class="btn btn-sm btn-danger" data-del-reject="${escapeHtml(d.id)}">Reject</button>
            </div>
          </div>
        `
      )
      .join('');
  }

  function renderChatRoom() {
    const inRoom = Boolean(state.chat.session);
    $('chat-lobby-card').classList.toggle('hidden', inRoom);
    $('chat-room-card').classList.toggle('hidden', !inRoom);
    if (inRoom) {
      $('chat-room-title').textContent = state.chat.session.title || 'Private Chat';
      $('chat-room-code').textContent = state.chat.session.code;
      renderChatMessages();
    }
  }

  function renderChatMessages() {
    const box = $('chat-messages-box');
    if (!box) return;
    if (!state.chat.messages.length) {
      box.innerHTML = '<div class="empty-state">Share the code above with your friend / paired device to start chatting.</div>';
      return;
    }
    box.innerHTML = state.chat.messages
      .map((m) => {
        const mine = m.sender_id === state.deviceId || (state.isMaster && m.sender_id === 'master-localhost');
        const dl = m.file_note_id ? withToken(`/api/files/${encodeURIComponent(m.file_note_id)}?download=1`) : '';
        return `
          <div class="chat-msg ${mine ? 'mine' : ''}">
            <div class="chat-msg-meta">
              <span>${escapeHtml(m.sender_name)} • ${formatTime(m.created_at)}</span>
              <button class="chat-del-btn" data-del-msg="${escapeHtml(m.id)}" title="Delete message">&times;</button>
            </div>
            ${m.text ? `<div>${linkify(m.text)}</div>` : ''}
            ${
              m.file_note_id
                ? `<div style="margin-top:6px;">
                    <a href="${dl}" download="${escapeHtml(m.file_name || 'file')}" class="btn btn-sm btn-secondary">
                      Download ${escapeHtml(m.file_name || 'File')}
                    </a>
                  </div>`
                : ''
            }
          </div>
        `;
      })
      .join('');
    box.scrollTop = box.scrollHeight;
  }

  async function openGuestShareView(shareToken) {
    $('guest-share-overlay').classList.remove('hidden');
    try {
      const res = await fetch(`/api/guest/${encodeURIComponent(shareToken)}`);
      const data = await res.json();
      if (!res.ok) {
        $('guest-title').textContent = 'Access Expired or Revoked';
        $('guest-meta').textContent = data.error || 'This temporary share link is no longer valid.';
        return;
      }
      $('guest-title').textContent = data.share.label || 'Temporary Shared Access';
      $('guest-meta').textContent = `Scope: ${data.share.scope} • Expires: ${formatTime(data.share.expires_at)}`;

      $('guest-files-list').innerHTML = (data.notes || []).length
        ? data.notes
            .map((n) => {
              const dl = `/api/files/${encodeURIComponent(n.id)}?share=${encodeURIComponent(shareToken)}&download=1`;
              return `
                <article class="note-card">
                  ${n.title ? `<h3 class="note-title">${escapeHtml(n.title)}</h3>` : ''}
                  ${n.content ? `<div class="note-body">${linkify(n.content)}</div>` : ''}
                  ${
                    n.type === 'file' && n.file_path
                      ? `<div class="file-preview">
                          <strong>${escapeHtml(n.file_name)}</strong>
                          <a href="${dl}" download="${escapeHtml(n.file_name)}" class="btn btn-sm btn-primary">Download</a>
                        </div>`
                      : ''
                  }
                </article>
              `;
            })
            .join('')
        : '<div class="empty-state">No files in this share.</div>';

      if (data.share.scope === 'all') {
        $('guest-chats-section').classList.remove('hidden');
        $('guest-chats-list').innerHTML = (data.chats || []).length
          ? data.chats
              .map(
                (m) => `
                  <div class="chat-msg">
                    <div class="chat-msg-meta">${escapeHtml(m.sender_name)} (${escapeHtml(m.session_title)}) • ${formatTime(m.created_at)}</div>
                    <div>${linkify(m.text || '')}</div>
                  </div>
                `
              )
              .join('')
          : '<div class="empty-state">No active chat messages.</div>';
      }
    } catch {
      $('guest-title').textContent = 'Cannot reach Booster Host';
    }
  }

  function renderAll() {
    renderVault();
    renderTodos();
    renderFocusStats();
  }

  // ---------- Event Bindings ----------
  function bindEvents() {
    // Tabs
    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.nav-item').forEach((b) => b.classList.remove('active'));
        document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
        btn.classList.add('active');
        $(`tab-${btn.dataset.tab}`).classList.add('active');
      });
    });

    // Vault
    $('save-note-btn').addEventListener('click', saveTextNote);
    $('note-content-input').addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') saveTextNote();
    });
    $('file-upload-input').addEventListener('change', (e) => {
      uploadFiles(e.target.files);
      e.target.value = '';
    });

    const composer = document.querySelector('.composer-card');
    composer.addEventListener('dragover', (e) => {
      e.preventDefault();
      composer.classList.add('dragover');
    });
    composer.addEventListener('dragleave', () => composer.classList.remove('dragover'));
    composer.addEventListener('drop', (e) => {
      e.preventDefault();
      composer.classList.remove('dragover');
      uploadFiles(e.dataTransfer.files);
    });

    $('vault-search').addEventListener('input', (e) => {
      state.search = e.target.value;
      renderVault();
    });

    $('vault-filters').addEventListener('click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip) return;
      document.querySelectorAll('#vault-filters .chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      state.filter = chip.dataset.filter;
      renderVault();
    });

    $('vault-list').addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-action]');
      if (!btn) return;
      const card = btn.closest('.note-card');
      const note = state.notes.find((n) => n.id === card.dataset.id);
      if (!note) return;

      const action = btn.dataset.action;
      if (action === 'copy') {
        const text = [note.title, note.content].filter(Boolean).join('\n');
        await navigator.clipboard.writeText(text || note.file_name);
        toast('Copied to clipboard');
      } else if (action === 'pin') {
        note.pinned = !note.pinned;
        note.updated_at = Date.now();
        await queueMutation('notes', note);
      } else if (action === 'temp-share') {
        $('temp-share-scope').value = 'file';
        $('temp-share-note-id').value = note.id;
        $('temp-share-label').value = note.title || note.file_name || 'Shared Item';
        $('temp-share-result').classList.add('hidden');
        $('temp-share-modal').classList.remove('hidden');
      } else if (action === 'share') {
        if (navigator.share) {
          await navigator.share({
            title: note.title || 'Booster Note',
            text: note.content || note.file_name,
          }).catch(() => {});
        } else {
          await navigator.clipboard.writeText(note.content || note.title || '');
          toast('Copied for sharing');
        }
      } else if (action === 'delete') {
        const deletedNote = { ...note, deleted_at: Date.now(), updated_at: Date.now() };
        if (!state.isMaster) {
          if (state.online) {
            try {
              const res = await apiFetch('/api/notes', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(deletedNote),
              });
              if (res.status === 202) {
                toast('Deletion request sent to Master for approval');
                return;
              }
            } catch {}
          }
          await IDB.put('sync_queue', { id: `notes:${note.id}`, kind: 'notes', item: deletedNote });
          await updateOfflineQueueCount();
          toast('Deletion queued — will request Master approval when online');
          return;
        }
        await queueMutation('notes', deletedNote);
        toast('Deleted');
      }
    });

    // Todos
    $('add-todo-btn').addEventListener('click', addTodo);
    $('todo-title-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') addTodo();
    });

    const handleTodoClick = async (e) => {
      const itemEl = e.target.closest('.todo-item');
      if (!itemEl) return;
      const todo = state.todos.find((t) => t.id === itemEl.dataset.id);
      if (!todo) return;

      const action = e.target.dataset.action;
      if (action === 'toggle-todo') {
        todo.completed = e.target.checked;
        todo.updated_at = Date.now();
        await queueMutation('todos', todo);
      } else if (action === 'toggle-daily') {
        const today = todayKey();
        const set = new Set(todo.daily_completions || []);
        if (e.target.checked) set.add(today);
        else set.delete(today);
        todo.daily_completions = Array.from(set).sort();
        todo.updated_at = Date.now();
        await queueMutation('todos', todo);
      } else if (action === 'delete-todo') {
        todo.deleted_at = Date.now();
        todo.updated_at = Date.now();
        await queueMutation('todos', todo);
      }
    };
    $('daily-todo-list').addEventListener('click', handleTodoClick);
    $('normal-todo-list').addEventListener('click', handleTodoClick);

    $('enable-notif-btn').addEventListener('click', async () => {
      if (!('Notification' in window)) {
        toast('Notifications not supported in this browser');
        return;
      }
      const perm = await Notification.requestPermission();
      toast(perm === 'granted' ? 'Reminder alerts enabled!' : 'Notification permission denied');
    });

    $('reminder-dismiss-btn').addEventListener('click', () => {
      $('reminder-banner').classList.add('hidden');
    });

    // Focus Timer
    document.querySelectorAll('.timer-presets .chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        document.querySelectorAll('.timer-presets .chip').forEach((c) => c.classList.remove('active'));
        chip.classList.add('active');
        $('custom-mins-input').value = chip.dataset.mins;
        resetTimer();
      });
    });
    $('custom-mins-input').addEventListener('change', resetTimer);
    $('timer-start-btn').addEventListener('click', startTimer);
    $('timer-pause-btn').addEventListener('click', pauseTimer);
    $('timer-complete-btn').addEventListener('click', () => completeFocusSession(false));
    $('timer-reset-btn').addEventListener('click', resetTimer);

    // Sync & Device
    $('sync-now-btn').addEventListener('click', syncWithServer);
    $('manual-sync-btn').addEventListener('click', syncWithServer);
    $('copy-lan-url-btn').addEventListener('click', async () => {
      const url = $('primary-lan-url').textContent;
      await navigator.clipboard.writeText(url);
      toast('Wi-Fi URL copied');
    });
    $('save-device-name-btn').addEventListener('click', async () => {
      const name = $('device-name-input').value.trim();
      if (!name) return;
      state.deviceName = name;
      await IDB.setMeta('deviceName', name);
      $('device-label-display').textContent = name;
      connectLocalChannel();
      toast('Device name updated');
    });
    if ($('save-server-url-btn')) {
      $('save-server-url-btn').addEventListener('click', async () => {
        const raw = $('server-url-input').value.trim().replace(/\/+$/, '');
        if (raw && !/^https?:\/\//i.test(raw)) {
          toast('Enter full URL starting with http://');
          return;
        }
        state.serverBaseUrl = raw;
        await IDB.setMeta('serverBaseUrl', raw);
        connectLocalChannel();
        syncWithServer();
        toast(raw ? `Syncing via ${raw}` : 'Using default origin');
      });
    }
    if ($('auto-find-server-btn')) {
      $('auto-find-server-btn').addEventListener('click', () => autoDiscoverServer(true));
    }

    window.addEventListener('online', async () => {
      const ok = await probeServerUrl(state.serverBaseUrl);
      if (!ok) {
        await autoDiscoverServer(false);
      } else {
        connectLocalChannel();
        syncWithServer();
      }
      fetchVersionAndCheckUpdate();
    });

    // Update Modal Buttons
    $('apply-update-btn').addEventListener('click', async () => {
      const targetVer = $('update-new-version').textContent.replace(/^v/, '');
      if (targetVer) localStorage.setItem('booster_app_version', targetVer);
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k)));
      }
      if (navigator.serviceWorker && navigator.serviceWorker.controller) {
        navigator.serviceWorker.controller.postMessage({ type: 'SKIP_WAITING' });
      }
      location.reload();
    });
    $('dismiss-update-btn').addEventListener('click', () => {
      $('app-update-modal').classList.add('hidden');
    });

    // Login Role Switcher (Master vs Child)
    $('role-tab-master').addEventListener('click', () => {
      $('role-tab-master').classList.add('active');
      $('role-tab-child').classList.remove('active');
      $('pair-lock-overlay').classList.add('hidden');
      $('master-auth-overlay').classList.remove('hidden');
    });
    $('role-tab-child').addEventListener('click', () => {
      $('role-tab-child').classList.add('active');
      $('role-tab-master').classList.remove('active');
      $('master-auth-overlay').classList.add('hidden');
      $('pair-lock-overlay').classList.remove('hidden');
    });
    if ($('pair-role-tab-master')) {
      $('pair-role-tab-master').addEventListener('click', () => {
        $('role-tab-master').classList.add('active');
        $('role-tab-child').classList.remove('active');
        $('pair-lock-overlay').classList.add('hidden');
        $('master-auth-overlay').classList.remove('hidden');
        if ($('master-setup-form').classList.contains('hidden')) {
          $('master-login-form').classList.remove('hidden');
          $('master-auth-title').textContent = 'Unlock Master Account';
          $('master-auth-desc').textContent = 'Enter your Master Passkey or Recovery Key to continue.';
        }
      });
    }

    // Settings Tab Controls
    $('theme-swatches').addEventListener('click', async (e) => {
      const btn = e.target.closest('.color-swatch');
      if (!btn) return;
      const color = btn.dataset.color;
      applyThemeColor(color);
      await IDB.setMeta('accentColor', color);
      toast('Theme color updated');
    });
    $('custom-theme-color').addEventListener('input', async (e) => {
      const color = e.target.value;
      applyThemeColor(color);
      await IDB.setMeta('accentColor', color);
    });
    if ($('text-color-swatches')) {
      $('text-color-swatches').addEventListener('click', async (e) => {
        const btn = e.target.closest('.color-swatch');
        if (!btn) return;
        const color = btn.dataset.color;
        applyTextColor(color);
        await IDB.setMeta('textColor', color);
        toast('Text color updated');
      });
    }
    if ($('custom-text-color')) {
      $('custom-text-color').addEventListener('input', async (e) => {
        const color = e.target.value;
        applyTextColor(color);
        await IDB.setMeta('textColor', color);
      });
    }
    $('settings-save-name-btn').addEventListener('click', async () => {
      const name = $('settings-device-name').value.trim();
      if (!name) return;
      state.deviceName = name;
      await IDB.setMeta('deviceName', name);
      $('device-name-input').value = name;
      $('device-label-display').textContent = name;
      connectLocalChannel();
      toast('Device name saved');
    });
    $('setting-sound-toggle').addEventListener('change', async (e) => {
      state.soundEnabled = e.target.checked;
      await IDB.setMeta('soundEnabled', state.soundEnabled);
    });
    $('settings-notif-btn').addEventListener('click', async () => {
      if (!('Notification' in window)) return toast('Notifications not supported');
      const perm = await Notification.requestPermission();
      toast(perm === 'granted' ? 'Alerts enabled!' : 'Permission denied');
    });
    $('setting-default-focus').addEventListener('change', async (e) => {
      const mins = Math.max(1, Math.min(180, Number(e.target.value || 25)));
      await IDB.setMeta('defaultFocusMins', mins);
      $('custom-mins-input').value = mins;
      if (!state.timer.running) resetTimer();
      toast(`Default focus set to ${mins}m`);
    });
    $('check-update-btn').addEventListener('click', async () => {
      const updated = await fetchVersionAndCheckUpdate(true);
      if (!updated) toast(`You are on the latest version (v${state.appVersion})`);
    });
    $('settings-lock-btn').addEventListener('click', () => $('lock-master-btn').click());

    // PWA Install Prompt
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredInstallPrompt = e;
      $('install-app-btn').textContent = 'Install App';
    });

    window.addEventListener('appinstalled', () => {
      deferredInstallPrompt = null;
      $('install-app-btn').style.display = 'none';
      toast('Booster installed!');
    });

    const handleInstallClick = async () => {
      if (deferredInstallPrompt) {
        deferredInstallPrompt.prompt();
        const { outcome } = await deferredInstallPrompt.userChoice;
        if (outcome === 'accepted') {
          deferredInstallPrompt = null;
        }
      } else {
        // Switch to Wi-Fi Sync & Install tab to show device-specific instructions
        document.querySelectorAll('.nav-item').forEach((b) => b.classList.remove('active'));
        document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
        document.querySelector('.nav-item[data-tab="sync"]').classList.add('active');
        $('tab-sync').classList.add('active');
        toast('See install instructions below for Phone & Laptop');
      }
    };
    $('install-app-btn').addEventListener('click', handleInstallClick);
    $('install-app-btn-2').addEventListener('click', handleInstallClick);
    if ($('copy-origin-btn')) {
      $('copy-origin-btn').addEventListener('click', async () => {
        await navigator.clipboard.writeText(location.origin);
        toast(`Copied ${location.origin}`);
      });
    }
    if ($('pwa-diag-text')) {
      const swSupported = 'serviceWorker' in navigator;
      $('pwa-diag-text').innerHTML = `Origin: <code>${escapeHtml(location.origin)}</code> &bull; Secure Context: <strong>${window.isSecureContext ? 'Yes' : 'No (HTTP)'}</strong> &bull; Offline SW: <strong>${swSupported ? 'Available' : 'Blocked on HTTP'}</strong>`;
    }

    // Two-Way Device Pairing (Master)
    $('open-pair-modal-btn').addEventListener('click', async () => {
      try {
        const res = await apiFetch('/api/pair/create', { method: 'POST' });
        if (!res.ok) return toast('Only Master Laptop can generate pairing codes');
        const data = await res.json();
        $('master-generated-code').textContent = data.code;
        $('master-incoming-box').classList.add('hidden');
        $('master-pair-modal').classList.remove('hidden');
      } catch {
        toast('Could not generate pairing code');
      }
    });

    $('close-pair-modal-btn').addEventListener('click', () => {
      $('master-pair-modal').classList.add('hidden');
    });

    const handleMasterDecision = async (approve) => {
      if (!pendingMasterRequestId) return;
      const res = await apiFetch('/api/pair/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: pendingMasterRequestId, approve }),
      });
      pendingMasterRequestId = null;
      $('master-pair-modal').classList.add('hidden');
      if (res.ok) {
        const data = await res.json();
        if (data.devices) {
          state.devices = data.devices;
          renderAuthorizedDevices();
        }
        toast(approve ? 'Device approved and paired!' : 'Device rejected');
      }
    };
    $('master-approve-btn').addEventListener('click', () => handleMasterDecision(true));
    $('master-reject-btn').addEventListener('click', () => handleMasterDecision(false));

    $('authorized-devices-list').addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-revoke-id]');
      if (!btn) return;
      const id = btn.dataset.revokeId;
      const res = await apiFetch('/api/devices/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      });
      if (res.ok) {
        const data = await res.json();
        state.devices = data.devices || [];
        renderAuthorizedDevices();
        toast('Device access revoked');
      }
    });

    // Two-Way Device Pairing (Remote Phone)
    if ($('pair-auto-find-btn')) {
      $('pair-auto-find-btn').addEventListener('click', async () => {
        $('pair-error-msg').textContent = 'Scanning Wi-Fi for Master Laptop...';
        const ok = await autoDiscoverServer(true);
        $('pair-error-msg').textContent = ok ? '' : 'Could not auto-find Laptop. Enter its IP from Wi-Fi Sync tab (e.g. 192.168.1.5).';
      });
    }

    $('pair-request-btn').addEventListener('click', async () => {
      const urlRaw = $('pair-server-url-input') ? $('pair-server-url-input').value.trim() : '';
      if (urlRaw) {
        state.serverBaseUrl = normalizeServerUrl(urlRaw);
        await IDB.setMeta('serverBaseUrl', state.serverBaseUrl);
        if ($('server-url-input')) $('server-url-input').value = state.serverBaseUrl;
      }
      const masterCode = $('pair-master-code-input').value.trim();
      const devName = $('pair-device-name-input').value.trim() || state.deviceName;
      $('pair-error-msg').textContent = '';
      if (!/^\d{6}$/.test(masterCode)) {
        $('pair-error-msg').textContent = 'Enter the 6-digit code shown on your Master Laptop.';
        return;
      }
      if (!state.serverBaseUrl && location.hostname === 'localhost') {
        $('pair-error-msg').textContent = 'Finding Master Laptop on Wi-Fi...';
        await autoDiscoverServer(false);
        $('pair-error-msg').textContent = '';
      }
      const confirmCode = String(Math.floor(1000 + Math.random() * 9000));
      try {
        const res = await fetch(apiUrl('/api/pair/request'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            masterCode,
            deviceId: state.deviceId,
            deviceName: devName,
            confirmCode,
          }),
        });
        const data = await res.json();
        if (!res.ok) {
          $('pair-error-msg').textContent = data.error || 'Pairing failed';
          return;
        }
        state.deviceName = devName;
        await IDB.setMeta('deviceName', devName);
        $('device-name-input').value = devName;
        $('device-label-display').textContent = devName;

        $('pair-step-1').classList.add('hidden');
        $('pair-step-2').classList.remove('hidden');
        $('pair-confirm-code-display').textContent = confirmCode;

        const poll = setInterval(async () => {
          try {
            const stRes = await fetch(apiUrl(`/api/pair/status?requestId=${encodeURIComponent(data.requestId)}`));
            const st = await stRes.json();
            if (st.status === 'approved' && st.token) {
              clearInterval(poll);
              state.deviceToken = st.token;
              await IDB.setMeta('deviceToken', st.token);
              $('pair-lock-overlay').classList.add('hidden');
              connectLocalChannel();
              fetchLanInfo();
              syncWithServer();
              toast('Device paired!');
            } else if (st.status === 'rejected') {
              clearInterval(poll);
              $('pair-step-2').classList.add('hidden');
              $('pair-step-1').classList.remove('hidden');
              $('pair-error-msg').textContent = 'Pairing was rejected by the Master Laptop.';
            }
          } catch {}
        }, 1500);
      } catch {
        $('pair-error-msg').textContent = 'Cannot reach Master Laptop.';
      }
    });

    // Master Lock / Setup / Login
    $('lock-master-btn').addEventListener('click', async () => {
      await apiFetch('/api/master/lock', { method: 'POST' }).catch(() => {});
      sessionStorage.removeItem('booster_master_token');
      await IDB.setMeta('masterOfflineUnlocked', false);
      state.deviceToken = '';
      location.reload();
    });

    $('master-setup-btn').addEventListener('click', async () => {
      const p1 = $('master-setup-pass').value;
      const p2 = $('master-setup-pass2').value;
      $('master-auth-error').textContent = '';
      if (p1.length < 4) return ($('master-auth-error').textContent = 'Passkey must be at least 4 characters');
      if (p1 !== p2) return ($('master-auth-error').textContent = 'Passkeys do not match');
      const res = await fetch('/api/master/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: p1 }),
      });
      const data = await res.json();
      if (!res.ok) return ($('master-auth-error').textContent = data.error || 'Setup failed');
      sessionStorage.setItem('booster_master_token', data.token);
      await IDB.setMeta('masterOfflineUnlocked', true);
      state.deviceToken = data.token;
      $('master-setup-form').classList.add('hidden');
      $('master-recovery-key-display').textContent = data.recoveryKey;
      $('master-recovery-box').classList.remove('hidden');
    });

    $('master-recovery-continue-btn').addEventListener('click', () => {
      $('master-auth-overlay').classList.add('hidden');
      startAuthenticatedApp();
    });

    const doMasterLogin = async () => {
      const secret = $('master-login-secret').value;
      $('master-auth-error').textContent = '';
      if (!state.serverBaseUrl && location.hostname === 'localhost') {
        const urlRaw = $('pair-server-url-input') ? $('pair-server-url-input').value.trim() : '';
        if (urlRaw) {
          state.serverBaseUrl = normalizeServerUrl(urlRaw);
          await IDB.setMeta('serverBaseUrl', state.serverBaseUrl);
        } else {
          await autoDiscoverServer(false);
        }
      }
      try {
        const res = await fetch(apiUrl('/api/master/login'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ secret }),
        });
        const data = await res.json();
        if (!res.ok) return ($('master-auth-error').textContent = data.error || 'Invalid Passkey or Recovery Key');
        sessionStorage.setItem('booster_master_token', data.token);
        await IDB.setMeta('masterOfflineUnlocked', true);
        state.deviceToken = data.token;
        $('master-auth-overlay').classList.add('hidden');
        startAuthenticatedApp();
      } catch {
        $('master-auth-error').textContent = 'Cannot reach Master Laptop. Set Laptop IP in Child tab first.';
      }
    };
    $('master-login-btn').addEventListener('click', doMasterLogin);
    $('master-login-secret').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') doMasterLogin();
    });

    // Temporary Shares
    $('open-temp-share-btn').addEventListener('click', () => {
      $('temp-share-scope').value = 'all_files';
      $('temp-share-note-id').value = '';
      $('temp-share-label').value = '';
      $('temp-share-result').classList.add('hidden');
      $('temp-share-modal').classList.remove('hidden');
    });
    $('close-temp-share-modal').addEventListener('click', () => $('temp-share-modal').classList.add('hidden'));
    $('create-temp-share-confirm').addEventListener('click', async () => {
      const res = await apiFetch('/api/shares', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: $('temp-share-scope').value,
          noteId: $('temp-share-note-id').value || null,
          label: $('temp-share-label').value.trim(),
          durationMins: Number($('temp-share-duration').value),
        }),
      });
      const data = await res.json();
      if (res.ok) {
        $('temp-share-url-out').textContent = data.url;
        $('temp-share-result').classList.remove('hidden');
        fetchTempShares();
      }
    });
    $('copy-temp-share-btn').addEventListener('click', async () => {
      await navigator.clipboard.writeText($('temp-share-url-out').textContent);
      toast('Temp link copied!');
    });
    $('temp-shares-list').addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-revoke-share]');
      if (!btn) return;
      const res = await apiFetch('/api/shares/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: btn.dataset.revokeShare }),
      });
      if (res.ok) {
        const data = await res.json();
        state.tempShares = data.shares || [];
        renderTempShares();
        toast('Temp link revoked');
      }
    });

    // Code-Gated Chat
    $('chat-create-btn').addEventListener('click', async () => {
      const res = await apiFetch('/api/chat/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: $('chat-new-title').value.trim() || 'Private Chat' }),
      });
      const data = await res.json();
      if (res.ok) {
        state.chat.session = data.session;
        state.chat.messages = data.messages || [];
        renderChatRoom();
      }
    });
    $('chat-join-btn').addEventListener('click', async () => {
      const code = $('chat-join-code').value.trim();
      const res = await apiFetch('/api/chat/join', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      });
      const data = await res.json();
      if (!res.ok) return toast(data.error || 'Invalid chat code');
      state.chat.session = data.session;
      state.chat.messages = data.messages || [];
      renderChatRoom();
    });
    $('chat-copy-code-btn').addEventListener('click', async () => {
      if (!state.chat.session) return;
      await navigator.clipboard.writeText(state.chat.session.code);
      toast('Chat code copied!');
    });
    if ($('pending-deletions-list')) {
      $('pending-deletions-list').addEventListener('click', async (e) => {
        const approveBtn = e.target.closest('button[data-del-approve]');
        const rejectBtn = e.target.closest('button[data-del-reject]');
        const btn = approveBtn || rejectBtn;
        if (!btn) return;
        const id = approveBtn ? approveBtn.dataset.delApprove : rejectBtn.dataset.delReject;
        const approve = Boolean(approveBtn);
        const res = await apiFetch('/api/deletions/approve', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id, approve }),
        });
        if (res.ok) {
          const data = await res.json();
          state.pendingDeletions = data.deletions || [];
          renderPendingDeletions();
          toast(approve ? 'Deletion approved' : 'Deletion rejected');
        }
      });
    }
    if ($('chat-messages-box')) {
      $('chat-messages-box').addEventListener('click', async (e) => {
        const btn = e.target.closest('button[data-del-msg]');
        if (!btn || !state.chat.session) return;
        const messageId = btn.dataset.delMsg;
        try {
          const res = await apiFetch('/api/chat/delete-message', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ messageId }),
          });
          if (res.status === 202) {
            toast('Message deletion sent to Master for approval');
          } else if (res.ok) {
            state.chat.messages = state.chat.messages.filter((m) => m.id !== messageId);
            renderChatMessages();
            toast('Message deleted');
          }
        } catch {
          toast('Offline — cannot delete chat message right now');
        }
      });
    }
    $('chat-close-btn').addEventListener('click', async () => {
      if (!state.chat.session) return;
      const res = await apiFetch('/api/chat/close', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: state.chat.session.id }),
      });
      if (res.status === 202) {
        toast('End chat request sent to Master for approval');
        return;
      }
      if (res.ok) {
        state.chat.session = null;
        state.chat.messages = [];
        renderChatRoom();
        toast('Chat ended');
      }
    });
    const sendChat = async () => {
      const text = $('chat-msg-input').value.trim();
      if (!text || !state.chat.session) return;
      $('chat-msg-input').value = '';
      await apiFetch('/api/chat/message', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: state.chat.session.id,
          senderName: state.deviceName,
          text,
        }),
      });
    };
    $('chat-send-btn').addEventListener('click', sendChat);
    $('chat-msg-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') sendChat();
    });
    $('chat-file-input').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      e.target.value = '';
      if (!file || !state.chat.session) return;
      const id = uuid();
      const now = Date.now();
      if (state.online) {
        const fd = new FormData();
        fd.append('id', id);
        fd.append('title', file.name);
        fd.append('tags', JSON.stringify(['chat-file']));
        fd.append('device_name', state.deviceName);
        fd.append('file', file);
        try {
          const up = await apiFetch('/api/upload', { method: 'POST', body: fd });
          if (up.ok) {
            const saved = await up.json();
            await apiFetch('/api/chat/message', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                sessionId: state.chat.session.id,
                senderName: state.deviceName,
                text: '',
                fileNoteId: saved.id,
                fileName: saved.file_name,
              }),
            });
            return;
          }
        } catch {}
      }
      await IDB.put('file_queue', {
        id,
        filename: file.name,
        title: file.name,
        tags: ['chat-file'],
        pinned: false,
        device_name: state.deviceName,
        chatSessionId: state.chat.session.id,
        blob: file,
      });
      await IDB.put('notes', {
        id,
        type: 'file',
        title: file.name,
        content: 'Queued offline — will upload when back on Wi-Fi',
        tags: ['chat-file'],
        pinned: false,
        file_name: file.name,
        file_path: '',
        file_mime: file.type || 'application/octet-stream',
        file_size: file.size,
        device_name: state.deviceName,
        created_at: now,
        updated_at: now,
        deleted_at: null,
      });
      await loadFromIDB();
      await updateOfflineQueueCount();
      toast(`Queued ${file.name} for Wi-Fi sync`);
    });
  }

  function applyThemeColor(hex) {
    if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return;
    document.documentElement.style.setProperty('--primary', hex);
    document.documentElement.style.setProperty('--primary-hover', hex);
    document.documentElement.style.setProperty('--accent', hex);
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) metaTheme.setAttribute('content', hex);
    if ($('custom-theme-color')) $('custom-theme-color').value = hex;
    document.querySelectorAll('#theme-swatches .color-swatch').forEach((s) => {
      s.classList.toggle('active', s.dataset.color.toLowerCase() === hex.toLowerCase());
    });
  }

  function applyTextColor(hex) {
    if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return;
    document.documentElement.style.setProperty('--text', hex);
    if ($('custom-text-color')) $('custom-text-color').value = hex;
    document.querySelectorAll('#text-color-swatches .color-swatch').forEach((s) => {
      s.classList.toggle('active', s.dataset.color.toLowerCase() === hex.toLowerCase());
    });
  }

  function checkForAppUpdate(serverVersion) {
    if (!serverVersion) return false;
    state.appVersion = serverVersion;
    if ($('settings-app-version')) $('settings-app-version').textContent = `v${serverVersion}`;
    const known = localStorage.getItem('booster_app_version');
    if (!known) {
      localStorage.setItem('booster_app_version', serverVersion);
      return false;
    }
    if (known !== serverVersion) {
      $('update-new-version').textContent = `v${serverVersion}`;
      $('app-update-modal').classList.remove('hidden');
      return true;
    }
    return false;
  }

  async function fetchVersionAndCheckUpdate(forceShowIfDifferent = false) {
    try {
      const res = await fetch('/api/version', { cache: 'no-store' });
      if (!res.ok) return false;
      const data = await res.json();
      if (forceShowIfDifferent && data.version) {
        const known = localStorage.getItem('booster_app_version');
        if (known && known !== data.version) {
          return checkForAppUpdate(data.version);
        }
      }
      return checkForAppUpdate(data.version);
    } catch {
      return false;
    }
  }

  async function startAuthenticatedApp() {
    await loadFromIDB();
    connectLocalChannel();
    fetchLanInfo();
    syncWithServer();
    setInterval(checkReminders, 10000);
  }

  // ---------- Init ----------
  async function init() {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }

    const savedColor = await IDB.getMeta('accentColor', '#10b981');
    applyThemeColor(savedColor);

    const savedTextColor = await IDB.getMeta('textColor', '#ecfdf5');
    applyTextColor(savedTextColor);

    state.soundEnabled = await IDB.getMeta('soundEnabled', true);
    if ($('setting-sound-toggle')) $('setting-sound-toggle').checked = state.soundEnabled;

    const defMins = await IDB.getMeta('defaultFocusMins', 25);
    if ($('setting-default-focus')) $('setting-default-focus').value = defMins;
    if ($('custom-mins-input')) $('custom-mins-input').value = defMins;

    const params = new URLSearchParams(location.search);
    const shareToken = params.get('share');
    if (shareToken) {
      openGuestShareView(shareToken);
      return;
    }

    let deviceId = await IDB.getMeta('deviceId');
    if (!deviceId) {
      deviceId = uuid();
      await IDB.setMeta('deviceId', deviceId);
    }
    state.deviceId = deviceId;

    let deviceName = await IDB.getMeta('deviceName');
    if (!deviceName) {
      const isMobile = /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
      deviceName = isMobile ? 'My Phone' : 'My Laptop';
      await IDB.setMeta('deviceName', deviceName);
    }
    state.deviceName = deviceName;
    $('device-name-input').value = deviceName;
    if ($('settings-device-name')) $('settings-device-name').value = deviceName;
    $('device-label-display').textContent = deviceName;
    if ($('pair-device-name-input')) $('pair-device-name-input').value = deviceName;

    state.serverBaseUrl = await IDB.getMeta('serverBaseUrl', '');
    if ($('server-url-input')) $('server-url-input').value = state.serverBaseUrl;
    if ($('pair-server-url-input')) $('pair-server-url-input').value = state.serverBaseUrl;

    state.deviceToken = sessionStorage.getItem('booster_master_token') || (await IDB.getMeta('deviceToken', ''));
    const masterOfflineUnlocked = await IDB.getMeta('masterOfflineUnlocked', false);

    bindEvents();
    resetTimer();
    fetchVersionAndCheckUpdate();

    // Verify authorization with server if reachable
    let authorized = Boolean(state.deviceToken || masterOfflineUnlocked);
    try {
      const authRes = await apiFetch('/api/auth/status');
      if (authRes.ok) {
        const auth = await authRes.json();
        authorized = auth.authorized;
        state.isMaster = auth.isMaster;
        $('master-devices-section').classList.toggle('hidden', !state.isMaster);
        $('lock-master-btn').classList.toggle('hidden', !state.isMaster);
        if ($('settings-lock-btn')) $('settings-lock-btn').classList.toggle('hidden', !state.isMaster);
        if ($('settings-role-badge')) $('settings-role-badge').textContent = state.isMaster ? 'Master Laptop' : 'Child Device';

        if (!authorized) {
          if (auth.isLocalhost) {
            $('master-auth-overlay').classList.remove('hidden');
            if (!auth.masterConfigured) {
              $('master-auth-title').textContent = 'Create Master Passkey';
              $('master-auth-desc').textContent = 'Set a strong passkey to protect your Master Laptop. A unique Recovery Key will also be generated.';
              $('master-setup-form').classList.remove('hidden');
            } else {
              $('master-auth-title').textContent = 'Unlock Master Laptop';
              $('master-auth-desc').textContent = 'Enter your Master Passkey or Recovery Key to continue.';
              $('master-login-form').classList.remove('hidden');
            }
          } else {
            $('pair-lock-overlay').classList.remove('hidden');
          }
          return;
        }
      }
    } catch {
      // Offline: allow local cached access only if device was already paired
    }

    if (!authorized) {
      $('pair-lock-overlay').classList.remove('hidden');
      return;
    }

    await startAuthenticatedApp();
  }

  init();
})();
