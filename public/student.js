(function () {
  const t = (k, v) => I18N.t(k, v);
  const $ = (s) => document.querySelector(s);
  const app = $('#app');
  const esc = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const tokens = JSON.parse(localStorage.getItem('sr.tokens') || '{}');
  let sess = JSON.parse(localStorage.getItem('sr.session') || 'null');
  let state = null;
  let version = null;
  let pollGen = 0;
  let pollTimer = null;
  let offset = 0;
  let viewKey = '';
  let joinValues = { code: new URLSearchParams(location.search).get('kode') || '', name: '' };
  let joinError = '';

  let draft = '';
  let draftRound = null;
  let dirty = false;
  let submitted = false;
  let saveTimer = null;
  let flushedAtEnd = false;

  // ---------- Oppsett ----------

  const langSel = $('#lang');
  for (const [code, name] of Object.entries(I18N.LANGS)) {
    langSel.insertAdjacentHTML('beforeend', `<option value="${code}">${name}</option>`);
  }
  langSel.value = I18N.lang;
  langSel.addEventListener('change', () => {
    I18N.set(langSel.value);
    viewKey = '';
    render();
  });

  $('#logout').addEventListener('click', logout);

  document.addEventListener('visibilitychange', () => {
    if (document.hidden && dirty) save();
    if (!document.hidden) pollSoon(0);
  });

  function showBanner(msg) {
    const b = $('#banner');
    b.textContent = msg;
    b.hidden = !msg;
  }

  // ---------- Tilkobling ----------

  function connect() {
    pollGen++;
    version = null;
    poll(pollGen);
  }

  async function poll(gen) {
    if (gen !== pollGen || !sess) return;
    let delay = 3000;
    try {
      const res = await fetch('/api/student/state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: sess.code, sid: sess.sid, token: sess.token, v: version }),
      });
      if (gen !== pollGen) return;
      if (res.status === 404 || res.status === 401) return logout();
      if (!res.ok) throw new Error('poll');
      const data = await res.json();
      showBanner('');
      offset = data.serverNow - Date.now();
      if (!data.unchanged) {
        version = data.version;
        state = data.state;
        render();
      }
    } catch (e) {
      if (gen !== pollGen) return;
      showBanner(t('disconnected'));
      delay = 2000;
    }
    clearTimeout(pollTimer);
    pollTimer = setTimeout(() => poll(gen), delay * (0.85 + Math.random() * 0.3));
  }

  function pollSoon(ms) {
    if (!sess) return;
    clearTimeout(pollTimer);
    const gen = pollGen;
    pollTimer = setTimeout(() => poll(gen), ms);
  }

  function logout() {
    pollGen++;
    clearTimeout(pollTimer);
    sess = null;
    state = null;
    viewKey = '';
    draftRound = null;
    localStorage.removeItem('sr.session');
    showBanner('');
    render();
  }

  async function join(code, name) {
    const res = await fetch('/api/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, name, token: tokens[code.toUpperCase()] }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'generic');
    tokens[data.code] = data.token;
    localStorage.setItem('sr.tokens', JSON.stringify(tokens));
    sess = { code: data.code, sid: data.sid, token: data.token, name: data.name };
    localStorage.setItem('sr.session', JSON.stringify(sess));
    joinError = '';
    connect();
    render();
  }

  // ---------- Visning ----------

  function render() {
    $('#title').textContent = t('appTitle');
    document.title = t('appTitle');
    $('#logout').textContent = t('logout');
    $('#logout').hidden = !sess;
    $('#whoami').textContent = sess ? t('hello', { name: sess.name }) : '';

    if (!sess) return renderJoin();
    if (!state) {
      app.innerHTML = `<div class="card muted">${t('loading')}</div>`;
      return;
    }

    // Antall tidligere bidrag er med i nøkkelen, så skrivevisningen tegnes på nytt hvis læreren fjerner et bidrag helt.
    const key = [state.status, state.round, I18N.lang, state.work ? state.work.previous.length : ''].join(':');
    if (state.status === 'writing' && state.work) {
      if (viewKey === key && $('#ta')) {
        applyWritingUi();
      } else {
        renderWriting();
      }
    } else if (state.status === 'locked') {
      renderLocked();
    } else if (state.status === 'finished') {
      renderFinished();
    } else {
      renderLobby();
    }
    viewKey = key;
  }

  function renderJoin() {
    viewKey = '';
    app.innerHTML = `
      <div class="card">
        <h2>${t('joinTitle')}</h2>
        <form id="jf" autocomplete="off">
          <label for="code">${t('classCode')}</label>
          <input id="code" type="text" maxlength="4" autocapitalize="characters" spellcheck="false" value="${esc(joinValues.code)}">
          <label for="name">${t('yourName')}</label>
          <input id="name" type="text" maxlength="30" value="${esc(joinValues.name)}">
          ${joinError ? `<div class="error">${esc(joinError)}</div>` : ''}
          <div class="actions"><button type="submit" class="big">${t('join')}</button></div>
        </form>
      </div>`;
    const code = $('#code');
    const name = $('#name');
    code.addEventListener('input', () => {
      code.value = code.value.toUpperCase();
      joinValues.code = code.value;
    });
    name.addEventListener('input', () => (joinValues.name = name.value));
    $('#jf').addEventListener('submit', async (e) => {
      e.preventDefault();
      joinValues = { code: code.value.trim().toUpperCase(), name: name.value.trim() };
      if (!joinValues.code || !joinValues.name) {
        joinError = t('err_emptyFields');
        return renderJoin();
      }
      try {
        await join(joinValues.code, joinValues.name);
      } catch (err) {
        const key = 'err_' + err.message;
        joinError = t(key) === key ? t('err_generic') : t(key);
        renderJoin();
      }
    });
    (joinValues.code ? name : code).focus();
  }

  function topicBox() {
    return state.topic
      ? `<div class="topic" id="topicBox"><b>${t('topic')}</b><span id="topicText">${esc(state.topic)}</span></div>`
      : '';
  }

  function renderLobby() {
    app.innerHTML = `
      <div class="card center">
        <h2>${t('lobbyWaiting')}</h2>
        <p class="muted">${t('lobbyCount', { n: state.studentCount })}</p>
      </div>
      ${state.topic ? `<div class="card">${topicBox()}</div>` : ''}`;
  }

  function storyHtml(parts) {
    return parts
      .map((p) =>
        p.hidden
          ? `<p class="removed">${t('removedByTeacher')}</p>`
          : `<p>${esc(p.content)}</p>`
      )
      .join('');
  }

  function renderWriting() {
    const w = state.work;
    if (draftRound !== state.round) {
      draft = w.content;
      submitted = w.submitted;
      dirty = false;
      draftRound = state.round;
      flushedAtEnd = false;
    }
    const first = w.previous.length === 0 && state.round === 0;
    app.innerHTML = `
      <div class="card">
        <div class="meta">
          <span class="pill">${t('roundOf', { r: state.round + 1, n: state.rounds })}</span>
          <div><span class="muted">${t('timeLeft')}</span> <span id="timer" class="timer"></span></div>
        </div>
        ${topicBox()}
        <p><b>${first ? t('firstPrompt') : t('continuePrompt')}</b></p>
        ${
          w.previous.length
            ? `<div class="muted">${t('textSoFar')}</div><div class="story" id="story">${storyHtml(w.previous)}</div>`
            : ''
        }
        <label for="ta">${t('yourParagraph')}</label>
        <textarea id="ta" placeholder="${esc(t('placeholder'))}"></textarea>
        <div class="status-line"><span id="wc"></span><span id="saveState"></span></div>
        <div id="submittedMsg" class="topic" hidden>${t('submittedMsg')}</div>
        <div class="actions"><button id="submit" class="big"></button></div>
      </div>`;
    const ta = $('#ta');
    ta.value = draft;
    ta.addEventListener('input', () => {
      draft = ta.value;
      dirty = true;
      setSaveState('dirty');
      updateWordCount();
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => save(), 1500);
    });
    ta.addEventListener('blur', () => {
      if (dirty) save();
    });
    $('#submit').addEventListener('click', async () => {
      if (!submitted) {
        const ok = await save(true);
        if (ok) submitted = true;
      } else {
        const ok = await save(false);
        if (ok) submitted = false;
      }
      applyWritingUi();
      if (!submitted) ta.focus();
    });
    applyWritingUi();
    if (!submitted) ta.focus();
  }

  function applyWritingUi() {
    const ta = $('#ta');
    if (!ta) return;
    ta.readOnly = submitted;
    $('#submit').textContent = submitted ? t('editAgain') : t('submit');
    $('#submit').classList.toggle('secondary', submitted);
    $('#submittedMsg').hidden = !submitted;
    const topic = $('#topicText');
    if (topic) topic.textContent = state.topic;
    // Læreren kan skjule eller rette tidligere bidrag mens runden pågår. Vis endringen med en gang.
    const story = $('#story');
    if (story && state.work) {
      const html = storyHtml(state.work.previous);
      if (story.innerHTML !== html) story.innerHTML = html;
    }
    updateWordCount();
    updateTimer();
  }

  function updateWordCount() {
    const el = $('#wc');
    if (!el) return;
    const n = draft.trim() ? draft.trim().split(/\s+/).length : 0;
    el.textContent = t('words', { n });
  }

  function setSaveState(kind) {
    const el = $('#saveState');
    if (!el) return;
    el.textContent = { saving: t('saving'), saved: t('saved'), failed: t('saveFailed'), dirty: '' }[kind] || '';
  }

  function renderLocked() {
    const mine = draftRound === state.round ? draft : state.work ? state.work.content : '';
    app.innerHTML = `
      <div class="card center">
        <h2>${t('lockedTitle')}</h2>
        <p class="muted">${t('lockedMsg')}</p>
      </div>
      ${
        mine.trim()
          ? `<div class="card"><div class="muted">${t('yourLast')}</div><div class="story"><p>${esc(mine)}</p></div></div>`
          : ''
      }`;
    if (dirty) save();
  }

  function renderFinished() {
    app.innerHTML =
      `<div class="card"><h2>${t('finishedTitle')}</h2><p class="muted">${t('finishedHint')}</p></div>` +
      state.texts
        .map(
          (tx) => `
        <div class="card">
          <h2>${t('textN', { n: tx.n })}</h2>
          <div class="story">
            ${tx.parts
              .map((p) => {
                const who = [p.author, p.mine ? t('you') : null].filter(Boolean).join(' · ');
                return p.hidden
                  ? `<p class="removed">${t('removedByTeacher')}</p>`
                  : `<p class="${p.mine ? 'mine' : ''}">${who ? `<span class="who">${esc(who)}</span>` : ''}${esc(p.content)}</p>`;
              })
              .join('')}
          </div>
        </div>`
        )
        .join('');
  }

  // ---------- Lagring og tid ----------

  async function save(flag) {
    clearTimeout(saveTimer);
    if (!sess) return false;
    const content = draft;
    setSaveState('saving');
    try {
      const res = await fetch('/api/student/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: sess.code, sid: sess.sid, token: sess.token, content, submitted: flag }),
      });
      if (res.ok) {
        if (draft === content) dirty = false;
        setSaveState('saved');
        return true;
      }
      if (res.status === 409 || res.status === 401) {
        dirty = false;
        setSaveState('saved');
        return false;
      }
      throw new Error('save');
    } catch (e) {
      setSaveState('failed');
      saveTimer = setTimeout(() => save(), 3000);
      return false;
    }
  }

  function updateTimer() {
    const el = $('#timer');
    if (!el || !state) return;
    if (!state.endsAt) {
      el.textContent = t('noTimeLimit');
      el.classList.remove('low');
      return;
    }
    const ms = state.endsAt - (Date.now() + offset);
    const secs = Math.max(0, Math.ceil(ms / 1000));
    el.textContent = Math.floor(secs / 60) + ':' + String(secs % 60).padStart(2, '0');
    el.classList.toggle('low', secs <= 30);
    if (secs === 0 && !flushedAtEnd) {
      flushedAtEnd = true;
      if (dirty) save();
      pollSoon(1200);
    } else if (secs > 0) {
      flushedAtEnd = false;
    }
  }

  setInterval(updateTimer, 250);

  // ---------- Start ----------

  render();
  if (sess) connect();
})();
