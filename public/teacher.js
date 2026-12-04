(function () {
  const t = (k, v) => I18N.t(k, v);
  const $ = (s) => document.querySelector(s);
  const app = $('#app');
  const esc = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  let pollGen = 0;
  let pollTimer = null;
  let etag = null;
  let ts = null; // siste tilstand fra serveren
  let offset = 0;
  let editing = null; // { textId, round }
  let settingsOpen = false;
  let currentView = 'list';
  let lanHosts = []; // lokalt: maskinens adresser på nettverket, siden elevene ikke kan bruke "localhost"

  // ---------- Hjelpere ----------

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      ...opts,
      headers: { 'Content-Type': 'application/json' },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const e = new Error(data.error || 'generic');
      e.status = res.status;
      throw e;
    }
    return data;
  }

  function errText(e) {
    const k = 'err_' + e.message;
    return t(k) === k ? t('err_generic') : t(k);
  }

  function showBanner(msg) {
    const b = $('#banner');
    b.textContent = msg;
    b.hidden = !msg;
  }

  function stopPolling() {
    pollGen++;
    clearTimeout(pollTimer);
  }

  // ---------- Språk og navigasjon ----------

  const langSel = $('#lang');
  for (const [code, name] of Object.entries(I18N.LANGS)) {
    langSel.insertAdjacentHTML('beforeend', `<option value="${code}">${name}</option>`);
  }
  langSel.value = I18N.lang;
  langSel.addEventListener('change', () => {
    I18N.set(langSel.value);
    refresh();
  });

  function refresh() {
    $('#title').textContent = t('teacherTitle');
    document.title = t('teacherTitle');
    $('#back').textContent = t('allSessions');
    $('#logout').textContent = t('teacherLogout');
    $('#back').hidden = currentView !== 'session';
    if (currentView === 'session' && ts) renderSession();
    else if (currentView === 'list') showList();
    else if (currentView === 'login') renderLogin();
  }

  window.addEventListener('hashchange', route);

  function loadLanHosts() {
    if (!/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname)) return;
    api('/api/teacher/me')
      .then((d) => {
        lanHosts = d.lanHosts || [];
        if (currentView === 'session' && ts) renderSession();
      })
      .catch(() => {});
  }

  // Adressen elevene skal åpne, med koden ferdig utfylt.
  function joinLink(code) {
    let base = location.origin;
    if (lanHosts.length && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname)) {
      base = location.protocol + '//' + lanHosts[0] + (location.port ? ':' + location.port : '');
    }
    return base + '/?kode=' + encodeURIComponent(code);
  }

  function qrSvg(text) {
    if (typeof qrcode !== 'function') return '';
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    return qr.createSvgTag({ cellSize: 6, margin: 2, scalable: true, alt: text });
  }

  function route() {
    stopPolling();
    ts = null;
    etag = null;
    editing = null;
    const code = location.hash.replace(/^#\/?/, '').toUpperCase();
    if (code) openSession(code);
    else showList();
  }

  // ---------- Innlogging ----------

  function renderLogin(err) {
    stopPolling();
    currentView = 'login';
    $('#back').hidden = true;
    $('#logout').hidden = true;
    $('#title').textContent = t('teacherTitle');
    app.innerHTML = `
      <div class="card">
        <p>${t('keyPrompt')}</p>
        <form id="kf">
          <label for="k">${t('teacherKey')}</label>
          <input id="k" type="password" autocomplete="current-password">
          ${err ? `<div class="error">${esc(err)}</div>` : ''}
          <div class="actions"><button type="submit">${t('unlock')}</button></div>
        </form>
      </div>`;
    $('#k').focus();
    $('#kf').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/teacher/login', { method: 'POST', body: JSON.stringify({ password: $('#k').value }) });
        loadLanHosts();
        route();
      } catch (er) {
        renderLogin(errText(er));
      }
    });
  }

  $('#logout').addEventListener('click', async () => {
    await api('/api/teacher/logout', { method: 'POST' }).catch(() => {});
    renderLogin();
  });

  // ---------- Oversikt ----------

  async function showList() {
    currentView = 'list';
    $('#back').hidden = true;
    $('#logout').hidden = false;
    $('#title').textContent = t('teacherTitle');
    let sessions;
    try {
      sessions = (await api('/api/teacher/sessions')).sessions;
    } catch (e) {
      if (e.status === 401) return renderLogin();
      app.innerHTML = `<div class="error">${esc(errText(e))}</div>`;
      return;
    }
    if (currentView !== 'list') return;
    app.innerHTML = `
      <div class="card">
        <h2>${t('newSession')}</h2>
        <form id="nf">
          <label for="topic">${t('topicLabel')}</label>
          <textarea id="topic" style="min-height:90px" placeholder="${esc(t('topicPlaceholder'))}"></textarea>
          <div class="row">
            <div>
              <label for="rounds">${t('contributionsLabel')}</label>
              <select id="rounds">${[3, 4, 5].map((n) => `<option ${n === 4 ? 'selected' : ''}>${n}</option>`).join('')}</select>
            </div>
            <div>
              <label for="minutes">${t('roundMinutes')} <span class="hint">${t('zeroNoLimit')}</span></label>
              <input id="minutes" type="number" min="0" max="180" step="0.5" value="5">
            </div>
          </div>
          <div class="actions"><button type="submit" class="big">${t('create')}</button></div>
        </form>
      </div>
      <div class="card">
        <h2>${t('sessions')}</h2>
        ${
          sessions.length
            ? `<ul class="sessions">${sessions
                .map(
                  (s) => `
              <li>
                <span><b>${esc(s.code)}</b> · ${esc(t('status_' + s.status))} · ${t('students')}: ${s.students}
                  <br><span class="muted">${esc(s.topic || '')}</span></span>
                <span>
                  <button class="small" data-open="${s.code}">${t('open')}</button>
                  <button class="small danger" data-del="${s.code}">${t('delete')}</button>
                </span>
              </li>`
                )
                .join('')}</ul>`
            : `<p class="muted">${t('noSessions')}</p>`
        }
      </div>`;
    $('#nf').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const s = await api('/api/teacher/sessions', {
          method: 'POST',
          body: JSON.stringify({
            topic: $('#topic').value,
            rounds: $('#rounds').value,
            roundMinutes: $('#minutes').value,
          }),
        });
        location.hash = '#/' + s.code;
      } catch (err) {
        alert(errText(err));
      }
    });
    app.querySelectorAll('[data-open]').forEach((b) =>
      b.addEventListener('click', () => (location.hash = '#/' + b.dataset.open))
    );
    app.querySelectorAll('[data-del]').forEach((b) =>
      b.addEventListener('click', async () => {
        if (!confirm(t('confirmDelete'))) return;
        await api('/api/teacher/sessions/' + b.dataset.del, { method: 'DELETE' }).catch(() => {});
        showList();
      })
    );
  }

  // ---------- Økt ----------

  function openSession(code) {
    currentView = 'session';
    $('#back').hidden = false;
    $('#logout').hidden = false;
    $('#back').textContent = t('allSessions');
    app.innerHTML = `<div class="card muted">${t('loading')}</div>`;
    pollGen++;
    poll(pollGen, code);
  }

  async function poll(gen, code) {
    if (gen !== pollGen) return;
    try {
      const q = etag ? '?v=' + encodeURIComponent(etag) : '';
      const data = await api(`/api/teacher/sessions/${encodeURIComponent(code)}/state${q}`);
      if (gen !== pollGen) return;
      showBanner('');
      offset = data.serverNow - Date.now();
      if (!data.unchanged) {
        etag = data.etag;
        ts = data.state;
        renderSession();
      }
    } catch (e) {
      if (gen !== pollGen) return;
      if (e.status === 401) return renderLogin();
      if (e.status === 404) {
        showBanner('');
        location.hash = '';
        return;
      }
      showBanner(t('disconnected'));
    }
    clearTimeout(pollTimer);
    pollTimer = setTimeout(() => poll(gen, code), 2500);
  }

  function pollNow() {
    if (currentView !== 'session' || !ts) return;
    clearTimeout(pollTimer);
    const gen = pollGen;
    const code = ts.code;
    pollTimer = setTimeout(() => poll(gen, code), 0);
  }

  async function act(body) {
    try {
      await api('/api/teacher/sessions/' + ts.code + '/action', { method: 'POST', body: JSON.stringify(body) });
    } catch (e) {
      if (e.status === 401) return renderLogin();
      alert(errText(e));
    }
    pollNow();
  }

  function snapshot() {
    const out = {};
    app.querySelectorAll('[data-keep]').forEach((el) => {
      out[el.id] = {
        value: el.type === 'checkbox' ? el.checked : el.value,
        focus: el === document.activeElement,
        s: el.selectionStart,
        e: el.selectionEnd,
      };
    });
    return out;
  }

  function restore(snap) {
    for (const id of Object.keys(snap)) {
      const el = document.getElementById(id);
      if (!el) continue;
      const v = snap[id];
      if (el.type === 'checkbox') continue;
      el.value = v.value;
      if (v.focus) {
        el.focus();
        try {
          el.setSelectionRange(v.s, v.e);
        } catch (e) {}
      }
    }
  }

  function fmtTime() {
    if (!ts.endsAt) return ts.roundSeconds ? '' : t('noTimeLimit');
    const secs = Math.max(0, Math.ceil((ts.endsAt - (Date.now() + offset)) / 1000));
    return Math.floor(secs / 60) + ':' + String(secs % 60).padStart(2, '0');
  }

  function controlsHtml() {
    const s = ts;
    const parts = [];
    const roundLabel = `<span class="pill">${t('roundOf', { r: s.round + 1, n: s.rounds })}</span>`;
    if (s.status === 'lobby') {
      const enough = s.students.length >= s.rounds;
      const bots = s.students.filter((x) => x.bot).length;
      parts.push(`
        <div class="actions">
          <button id="start" class="big" ${enough ? '' : 'disabled'}>${t('startSession')}</button>
          ${enough ? '' : `<span class="muted">${t('needStudents', { n: s.rounds })}</span>`}
        </div>
        <div class="topic" style="margin-top:16px">
          <b>${t('testStudents')}</b>
          <span class="hint">${t('botsHint')}</span>
          <div class="actions" style="margin-top:8px">
            <input id="bots-n" data-keep type="number" min="1" max="120" value="20" style="width:90px">
            <button id="addBots" class="small secondary">${t('addBots')}</button>
            ${bots ? `<button id="removeBots" class="small danger">${t('removeBots')} (${bots})</button>` : ''}
          </div>
        </div>`);
    } else if (s.status === 'writing') {
      const done = s.students.filter((x) => x.submitted).length;
      parts.push(`
        <div class="meta">
          <span>${roundLabel} <span class="pill gray">${t('submittedCount', { a: done, b: s.students.length })}</span></span>
          <span id="timer" class="timer">${fmtTime()}</span>
        </div>
        <div class="actions">
          <button id="endRound">${t('endRound')}</button>
          <button id="addTime" class="secondary">${t('addMinute')}</button>
        </div>`);
    } else if (s.status === 'locked') {
      const last = s.round + 1 >= s.rounds;
      parts.push(`
        <div class="meta"><span>${roundLabel}</span></div>
        <p class="muted">${t('reviewHint')}</p>
        <div class="actions"><button id="next" class="big">${last ? t('finish') : t('nextRound')}</button></div>`);
    } else {
      parts.push(`<div class="actions"><button id="download" class="secondary">${t('download')}</button></div>`);
    }
    return parts.join('');
  }

  function studentsHtml() {
    const live = ts.status === 'writing' || ts.status === 'locked';
    const chips = ts.students
      .map((s) => {
        let cls = '';
        let mark = '';
        let title = '';
        if (live) {
          if (s.submitted) {
            cls = 'done';
            mark = ' ✓';
            title = t('statusSubmitted');
          } else if (s.words > 0) {
            cls = 'work';
            mark = ' ✎';
            title = t('statusWriting');
          } else {
            title = t('statusEmpty');
          }
          if (s.words > 0) title += ` · ${t('words', { n: s.words })}`;
        }
        const rm = ts.status === 'lobby' ? `<button data-rm="${s.id}" title="${esc(t('remove'))}">×</button>` : '';
        let rejoin = '';
        if (!s.bot) {
          rejoin = s.rejoin
            ? `<button class="rejoin on" data-rejoin="${s.id}:0" title="${esc(t('rejoinPending'))}">🔓</button>`
            : `<button class="rejoin" data-rejoin="${s.id}:1" title="${esc(t('allowRejoin'))}">↻</button>`;
        }
        if (s.rejoin) title = t('rejoinPending') + (title ? ' · ' + title : '');
        return `<span class="chip ${cls}" title="${esc(title)}">${s.bot ? '🤖 ' : ''}${esc(s.name)}${mark}${rejoin}${rm}</span>`;
      })
      .join('');
    return chips
      ? chips + `<p class="hint" style="flex-basis:100%;margin:6px 0 0">${t('rejoinHint')}</p>`
      : `<span class="muted">${t('noStudentsYet')}</span>`;
  }

  function partHtml(tx, p) {
    const isEditing = editing && editing.textId === tx.id && editing.round === p.round;
    const liveRound = ts.status === 'writing' && p.round === ts.round;
    let body;
    if (isEditing) {
      body = `
        <textarea id="edit-ta" data-keep></textarea>
        <div class="actions">
          <button class="small" data-save-edit>${t('save')}</button>
          <button class="small secondary" data-cancel-edit>${t('cancel')}</button>
        </div>`;
    } else {
      body = `<div class="body">${p.content.trim() ? esc(p.content) : `<span class="muted">${t('empty')}</span>`}</div>`;
    }
    return `
      <div class="part ${p.hidden ? 'is-hidden' : ''}">
        <div class="head">
          <span><b>${esc(p.author)}</b> · ${t('contribution', { n: p.round + 1 })}
            ${p.hidden ? `<span class="pill warn">${t('hiddenBadge')}</span>` : ''}
            ${liveRound && p.submitted ? `<span class="pill">${t('statusSubmitted')}</span>` : ''}</span>
          <span>
            <button class="small secondary" data-hide="${tx.id}:${p.round}:${p.hidden ? 0 : 1}">${p.hidden ? t('unhide') : t('hide')}</button>
            ${liveRound || isEditing ? '' : `<button class="small secondary" data-edit="${tx.id}:${p.round}">${t('edit')}</button>`}
          </span>
        </div>
        ${body}
      </div>`;
  }

  function renderSession() {
    if (currentView !== 'session' || !ts) return;
    const snap = snapshot();
    const s = ts;
    const link = joinLink(s.code);
    app.innerHTML = `
      <div class="card join-card">
        <div class="qr">${qrSvg(link)}</div>
        <div>
          <div class="muted">${t('joinAt')}</div>
          <div class="join-link"><b>${esc(link.replace(/^https?:\/\//, ''))}</b></div>
          <div class="muted" style="margin-top:8px">${t('code')}</div>
          <div class="big-code">${esc(s.code)}</div>
          <div class="actions"><button id="copyLink" class="small secondary">${t('copyLink')}</button></div>
        </div>
      </div>

      ${s.topic ? `<div class="topic"><b>${t('topic')}</b>${esc(s.topic)}</div>` : ''}

      <div class="card">
        <h2>${esc(t('status_' + s.status))}</h2>
        ${controlsHtml()}
      </div>

      <div class="card">
        <h2>${t('students')} (${s.students.length})</h2>
        <div class="chips">${studentsHtml()}</div>
      </div>

      <details class="card" id="settings" ${settingsOpen ? 'open' : ''}>
        <summary>${t('settings')}</summary>
        <label for="set-topic">${t('topicLabel')}</label>
        <textarea id="set-topic" data-keep style="min-height:80px"></textarea>
        <div class="row">
          <div>
            <label for="set-rounds">${t('contributionsLabel')}</label>
            <select id="set-rounds" data-keep ${s.status === 'lobby' ? '' : 'disabled'}>
              ${[3, 4, 5].map((n) => `<option ${n === s.rounds ? 'selected' : ''}>${n}</option>`).join('')}
            </select>
          </div>
          <div>
            <label for="set-minutes">${t('roundMinutes')} <span class="hint">${t('zeroNoLimit')}</span></label>
            <input id="set-minutes" data-keep type="number" min="0" max="180" step="0.5">
          </div>
        </div>
        <label class="checkbox"><input type="checkbox" id="set-authors" ${s.showAuthors ? 'checked' : ''}> ${t('showAuthors')}</label>
        <div class="actions"><button id="saveSettings" class="small">${t('save')}</button></div>
      </details>

      ${
        s.texts.length
          ? `<h2>${t('texts')}</h2>` +
            s.texts
              .map(
                (tx) => `
          <div class="card">
            <h2>${t('textN', { n: tx.n })} <span class="hint">· ${t('startedBy', { name: esc(tx.owner) })}</span></h2>
            ${tx.parts.map((p) => partHtml(tx, p)).join('')}
          </div>`
              )
              .join('')
          : ''
      }`;

    // Skjemafelt fylles med verdier etter at HTML er satt inn
    $('#set-topic').value = s.topic;
    $('#set-minutes').value = s.roundSeconds / 60;
    if (editing) {
      const ta = $('#edit-ta');
      if (ta) {
        const tx = s.texts.find((x) => x.id === editing.textId);
        const p = tx && tx.parts.find((x) => x.round === editing.round);
        ta.value = p ? p.content : '';
        if (!snap['edit-ta']) ta.focus();
      }
    }
    restore(snap);

    bind();
  }

  function bind() {
    const on = (sel, fn) => {
      const el = $(sel);
      if (el) el.addEventListener('click', fn);
    };
    on('#start', () => act({ type: 'start' }));
    on('#endRound', () => act({ type: 'endRound' }));
    on('#addTime', () => act({ type: 'addTime', seconds: 60 }));
    on('#next', () => act({ type: 'next' }));
    on('#addBots', () => act({ type: 'addBots', count: Number($('#bots-n').value) || 1 }));
    on('#removeBots', () => act({ type: 'removeBots' }));
    on('#download', download);
    on('#copyLink', async (e) => {
      try {
        await navigator.clipboard.writeText(joinLink(ts.code));
        e.target.textContent = t('copied');
      } catch (er) {
        prompt(t('copyLink'), joinLink(ts.code));
      }
    });
    app.querySelectorAll('[data-rejoin]').forEach((b) =>
      b.addEventListener('click', () => {
        const [studentId, allow] = b.dataset.rejoin.split(':');
        act({ type: 'allowRejoin', studentId, allow: allow === '1' });
      })
    );
    on('#saveSettings', () =>
      act({
        type: 'settings',
        topic: $('#set-topic').value,
        roundMinutes: $('#set-minutes').value,
        rounds: $('#set-rounds').value,
      })
    );
    $('#set-authors').addEventListener('change', (e) => act({ type: 'settings', showAuthors: e.target.checked }));
    $('#settings').addEventListener('toggle', (e) => (settingsOpen = e.target.open));

    app.querySelectorAll('[data-rm]').forEach((b) =>
      b.addEventListener('click', () => act({ type: 'removeStudent', studentId: b.dataset.rm }))
    );
    app.querySelectorAll('[data-hide]').forEach((b) =>
      b.addEventListener('click', () => {
        const [textId, round, hidden] = b.dataset.hide.split(':');
        act({ type: 'hide', textId, round: Number(round), hidden: hidden === '1' });
      })
    );
    app.querySelectorAll('[data-edit]').forEach((b) =>
      b.addEventListener('click', () => {
        const [textId, round] = b.dataset.edit.split(':');
        editing = { textId, round: Number(round) };
        renderSession();
      })
    );
    on('[data-save-edit]', async () => {
      const body = { type: 'edit', textId: editing.textId, round: editing.round, content: $('#edit-ta').value };
      editing = null;
      await act(body);
      renderSession();
    });
    on('[data-cancel-edit]', () => {
      editing = null;
      renderSession();
    });
  }

  function download() {
    const lines = [];
    if (ts.topic) lines.push(ts.topic, '');
    for (const tx of ts.texts) {
      lines.push('=== ' + t('textN', { n: tx.n }) + ' ===', '');
      for (const p of tx.parts) {
        if (!p.hidden && p.content.trim()) lines.push(p.content.trim(), '');
      }
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'skrivestafett-' + ts.code + '.txt';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  setInterval(() => {
    const el = $('#timer');
    if (el && ts) el.textContent = fmtTime();
  }, 250);

  $('#title').textContent = t('teacherTitle');
  $('#logout').textContent = t('teacherLogout');
  loadLanHosts();
  route();
})();
