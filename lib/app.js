'use strict';

const crypto = require('crypto');
const os = require('os');
const { getDb, dbConfig } = require('./db');
const game = require('./game');

const MAX_BODY = 1024 * 1024;
const MAX_TEXT = 50000;
const MAX_STUDENTS = 120;
const SAVE_GRACE_MS = 5000;
const COOKIE = 'sr_teacher';
const LOGIN_TTL_S = 12 * 3600;
const RETENTION_DAYS = Number(process.env.RETENTION_DAYS) || 30;
const IS_PROD = !!process.env.VERCEL || process.env.NODE_ENV === 'production';

class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

// ---------- Små hjelpere ----------

const uid = () => crypto.randomBytes(6).toString('hex');
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const normName = (s) => String(s || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase();
const countWords = (s) => {
  const t = String(s || '').trim();
  return t ? t.split(/\s+/).length : 0;
};

function sendJson(res, status, data) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(data));
}

async function readJson(req) {
  if (req.body !== undefined && req.body !== null) {
    const b = req.body;
    if (Buffer.isBuffer(b)) return b.length ? JSON.parse(b.toString('utf8')) : {};
    if (typeof b === 'string') return b ? JSON.parse(b) : {};
    if (typeof b === 'object') return b;
  }
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'tooLarge'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (e) {
        reject(new HttpError(400, 'badJson'));
      }
    });
    req.on('error', reject);
  });
}

function clientIp(req) {
  const xf = req.headers['x-forwarded-for'];
  if (xf) return String(xf).split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

// ---------- Rate limiting (bare mislykkede forsøk telles) ----------

async function isLimited(db, key, limit, windowMs) {
  const ws = Math.floor(Date.now() / windowMs) * windowMs;
  const rows = await db.query('select count from rate_limits where key=$1 and window_start=$2', [key, ws]);
  return rows.length > 0 && rows[0].count >= limit;
}

async function registerFailure(db, key, windowMs) {
  const ws = Math.floor(Date.now() / windowMs) * windowMs;
  await db.query(
    `insert into rate_limits (key, window_start, count) values ($1, $2, 1)
     on conflict (key) do update set
       count = case when rate_limits.window_start = $2 then rate_limits.count + 1 else 1 end,
       window_start = $2`,
    [key, ws]
  );
}

// ---------- Lærerinnlogging (delt passord, signert informasjonskapsel) ----------

function teacherPassword() {
  if (process.env.TEACHER_PASSWORD) return process.env.TEACHER_PASSWORD;
  return IS_PROD ? null : 'laerer';
}

function secret() {
  return (
    process.env.SESSION_SECRET ||
    crypto.createHash('sha256').update('sr:' + (teacherPassword() || '')).digest('hex')
  );
}

function sign(exp) {
  return crypto.createHmac('sha256', secret()).update(String(exp)).digest('hex');
}

function makeToken() {
  const exp = Math.floor(Date.now() / 1000) + LOGIN_TTL_S;
  return exp + '.' + sign(exp);
}

function validToken(tok) {
  if (!tok) return false;
  const [exp, sig] = String(tok).split('.');
  if (!exp || !sig) return false;
  const a = Buffer.from(sig);
  const b = Buffer.from(sign(exp));
  return a.length === b.length && crypto.timingSafeEqual(a, b) && Number(exp) * 1000 > Date.now();
}

function readCookie(req, name) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return '';
}

function cookieHeader(req, value, maxAge) {
  const secure = IS_PROD || req.headers['x-forwarded-proto'] === 'https';
  return `${COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

function requireTeacher(req) {
  if (!validToken(readCookie(req, COOKIE))) throw new HttpError(401, 'unauthorized');
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

async function teacherLogin(req, res) {
  const db = await getDb();
  const ip = clientIp(req);
  const pw = teacherPassword();
  if (!pw) throw new HttpError(503, 'notConfigured');
  if (await isLimited(db, 'login:' + ip, 10, 60000)) throw new HttpError(429, 'rateLimited');
  const body = await readJson(req);
  if (!safeEqual(body.password || '', pw)) {
    await registerFailure(db, 'login:' + ip, 60000);
    throw new HttpError(401, 'badPassword');
  }
  res.setHeader('Set-Cookie', cookieHeader(req, makeToken(), LOGIN_TTL_S));
  sendJson(res, 200, { ok: true });
}

// ---------- Økt: felles spørringer ----------

const SESSION_COLS = `
  s.code, s.topic, s.rounds, s.round_seconds, s.show_authors, s.status, s.round, s.version,
  floor(extract(epoch from s.ends_at) * 1000)::float8 as ends_ms,
  floor(extract(epoch from s.locked_at) * 1000)::float8 as locked_ms,
  floor(extract(epoch from now()) * 1000)::float8 as now_ms`;

async function lockIfExpired(db, code) {
  await db.query(
    `update sessions set status='locked', ends_at=null, locked_at=now(), version=version+1
     where code=$1 and status='writing' and ends_at is not null and ends_at <= now()`,
    [code]
  );
}

async function getSession(db, code) {
  const rows = await db.query(`select ${SESSION_COLS} from sessions s where s.code=$1`, [code]);
  return rows[0] || null;
}

async function bump(db, code) {
  await db.query('update sessions set version=version+1 where code=$1', [code]);
}

function newCode() {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ';
  let c = '';
  for (let i = 0; i < 4; i++) c += chars[crypto.randomInt(chars.length)];
  return c;
}

// ---------- Elever ----------

async function authStudent(db, body) {
  const code = String(body.code || '').toUpperCase();
  if (!code || !body.sid || !body.token) return null;
  const rows = await db.query(
    `select ${SESSION_COLS},
       (select count(*) from students x where x.session_code = s.code)::int as student_count,
       st.id as sid, st.name as sname
     from sessions s join students st on st.session_code = s.code
     where s.code=$1 and st.id=$2 and st.token=$3`,
    [code, String(body.sid), String(body.token)]
  );
  return rows[0] || null;
}

async function join(req, res) {
  const db = await getDb();
  const ip = clientIp(req);
  if (await isLimited(db, 'joinfail:' + ip, 30, 60000)) throw new HttpError(429, 'rateLimited');
  const body = await readJson(req);
  const code = String(body.code || '').trim().toUpperCase();
  const session = await getSession(db, code);
  if (!session) {
    await registerFailure(db, 'joinfail:' + ip, 60000);
    throw new HttpError(404, 'noSession');
  }
  const name = String(body.name || '').trim().replace(/\s+/g, ' ').slice(0, 30);
  if (!name) throw new HttpError(400, 'emptyFields');
  const nameKey = normName(name);

  const existing = (
    await db.query('select id, name, token from students where session_code=$1 and name_key=$2', [code, nameKey])
  )[0];
  if (existing) {
    // Samme enhet (den har tokenet fra før): fortsett der eleven var.
    if (body.token && body.token === existing.token) {
      return sendJson(res, 200, { code, sid: existing.id, token: existing.token, name: existing.name });
    }
    // Ny enhet: bare hvis læreren har sluppet eleven inn på nytt. Da får eleven et nytt token,
    // og den gamle enheten mister tilgangen. Ellers kunne hvem som helst ta over en klassekamerats tekst.
    const token = crypto.randomBytes(12).toString('hex');
    const taken = await db.query(
      `update students set token=$3, allow_rejoin=false
       where session_code=$1 and id=$2 and allow_rejoin and not is_bot returning id`,
      [code, existing.id, token]
    );
    if (taken.length) {
      await bump(db, code);
      return sendJson(res, 200, { code, sid: existing.id, token, name: existing.name });
    }
    throw new HttpError(409, session.status === 'lobby' ? 'nameTaken' : 'nameInUse');
  }
  if (session.status !== 'lobby') throw new HttpError(403, 'started');
  const count = (await db.query('select count(*)::int as n from students where session_code=$1', [code]))[0].n;
  if (count >= MAX_STUDENTS) throw new HttpError(403, 'full');

  const id = uid();
  const token = crypto.randomBytes(12).toString('hex');
  const inserted = await db.query(
    `insert into students (id, session_code, name, name_key, token)
     select $1, $2, $3, $4, $5 where exists (select 1 from sessions where code=$2 and status='lobby')
     on conflict (session_code, name_key) do nothing returning id`,
    [id, code, name, nameKey, token]
  );
  if (!inserted.length) {
    const fresh = await getSession(db, code);
    throw new HttpError(fresh && fresh.status !== 'lobby' ? 403 : 409, fresh && fresh.status !== 'lobby' ? 'started' : 'nameTaken');
  }
  await bump(db, code);
  sendJson(res, 200, { code, sid: id, token, name });
}

async function buildStudentView(db, s) {
  const view = {
    code: s.code,
    status: s.status,
    topic: s.topic,
    rounds: s.rounds,
    round: s.round,
    name: s.sname,
    studentCount: s.student_count,
    endsAt: s.ends_ms,
  };
  if (s.status === 'writing' || s.status === 'locked') {
    const own = (
      await db.query(
        'select text_id, content, submitted from parts where session_code=$1 and round=$2 and author_id=$3',
        [s.code, s.round, s.sid]
      )
    )[0];
    if (own) {
      const prev = await db.query(
        `select hidden, content from parts
         where text_id=$1 and round < $2 and (hidden or length(trim(content)) > 0) order by round`,
        [own.text_id, s.round]
      );
      view.work = {
        previous: prev.map((p) => ({ hidden: p.hidden, content: p.hidden ? '' : p.content })),
        content: own.content,
        submitted: own.submitted,
      };
    }
  } else if (s.status === 'finished') {
    const rows = await db.query(
      `select t.n, p.round, p.content, p.hidden, p.author_id, st.name
       from texts t join parts p on p.text_id = t.id join students st on st.id = p.author_id
       where t.session_code=$1 and (p.hidden or length(trim(p.content)) > 0)
       order by t.n, p.round`,
      [s.code]
    );
    const byText = new Map();
    for (const r of rows) {
      if (!byText.has(r.n)) byText.set(r.n, { n: r.n, parts: [] });
      byText.get(r.n).parts.push({
        hidden: r.hidden,
        content: r.hidden ? '' : r.content,
        mine: r.author_id === s.sid,
        author: s.show_authors ? r.name : null,
      });
    }
    const all = await db.query('select n from texts where session_code=$1 order by n', [s.code]);
    view.texts = all.map((t) => byText.get(t.n) || { n: t.n, parts: [] });
  }
  return view;
}

async function studentState(req, res) {
  const db = await getDb();
  const body = await readJson(req);
  const code = String(body.code || '').toUpperCase();
  if (code) await lockIfExpired(db, code);
  const s = await authStudent(db, body);
  if (!s) throw new HttpError(404, 'gone');
  if (body.v != null && String(body.v) === String(s.version)) {
    return sendJson(res, 200, { unchanged: true, serverNow: s.now_ms });
  }
  const state = await buildStudentView(db, s);
  sendJson(res, 200, { version: s.version, serverNow: s.now_ms, state });
}

async function studentSave(req, res) {
  const db = await getDb();
  const body = await readJson(req);
  const code = String(body.code || '').toUpperCase();
  if (code) await lockIfExpired(db, code);
  const s = await authStudent(db, body);
  if (!s) throw new HttpError(401, 'unauthorized');
  const open =
    s.status === 'writing' ||
    (s.status === 'locked' && s.locked_ms && s.now_ms - s.locked_ms < SAVE_GRACE_MS);
  if (!open) throw new HttpError(409, 'notWriting');
  const content = typeof body.content === 'string' ? body.content.slice(0, MAX_TEXT) : null;
  const submitted = typeof body.submitted === 'boolean' && s.status === 'writing' ? body.submitted : null;
  const rows = await db.query(
    `update parts set content = coalesce($4::text, content),
       submitted = coalesce($5::boolean, submitted), updated_at = now()
     where session_code=$1 and round=$2 and author_id=$3 returning submitted`,
    [s.code, s.round, s.sid, content, submitted]
  );
  if (!rows.length) throw new HttpError(409, 'notWriting');
  sendJson(res, 200, { ok: true, submitted: rows[0].submitted });
}

// ---------- Lærer: oversikt og visning ----------

async function listSessions(req, res) {
  const db = await getDb();
  const rows = await db.query(
    `select s.code, s.topic, s.status, s.rounds, s.round,
       floor(extract(epoch from s.created_at) * 1000)::float8 as created_at,
       (select count(*) from students x where x.session_code = s.code)::int as students
     from sessions s order by s.created_at desc limit 200`
  );
  sendJson(res, 200, { sessions: rows });
}

async function createSession(req, res) {
  const db = await getDb();
  const body = await readJson(req);
  const rounds = clamp(Math.round(Number(body.rounds)) || 4, 3, 5);
  const minutes = Number(body.roundMinutes);
  const roundSeconds = minutes > 0 ? clamp(Math.round(minutes * 60), 30, 3 * 3600) : 0;
  const topic = String(body.topic || '').trim().slice(0, 1000);
  await cleanupOld(db).catch((e) => console.error('Opprydding feilet:', e.message));
  for (let i = 0; i < 20; i++) {
    const code = newCode();
    const rows = await db.query(
      `insert into sessions (code, topic, rounds, round_seconds) values ($1,$2,$3,$4)
       on conflict (code) do nothing returning code`,
      [code, topic, rounds, roundSeconds]
    );
    if (rows.length) return sendJson(res, 200, { code });
  }
  throw new HttpError(500, 'noCode');
}

async function buildTeacherView(db, s) {
  const students = await db.query(
    'select id, name, is_bot, allow_rejoin from students where session_code=$1 order by joined_at, id',
    [s.code]
  );
  const rows = await db.query(
    `select t.id as text_id, t.n, t.owner_id, p.round, p.author_id, p.content, p.hidden, p.submitted
     from texts t left join parts p on p.text_id = t.id
     where t.session_code=$1 order by t.n, p.round`,
    [s.code]
  );
  const nameOf = new Map(students.map((x) => [x.id, x.name]));
  const texts = new Map();
  const current = new Map();
  for (const r of rows) {
    if (!texts.has(r.text_id)) {
      texts.set(r.text_id, { id: r.text_id, n: r.n, owner: nameOf.get(r.owner_id) || '?', parts: [] });
    }
    if (r.round == null) continue;
    texts.get(r.text_id).parts.push({
      round: r.round,
      author: nameOf.get(r.author_id) || '?',
      content: r.content,
      hidden: r.hidden,
      submitted: r.submitted,
    });
    if (r.round === s.round) current.set(r.author_id, r);
  }
  const live = s.status === 'writing' || s.status === 'locked';
  return {
    code: s.code,
    status: s.status,
    topic: s.topic,
    rounds: s.rounds,
    roundSeconds: s.round_seconds,
    round: s.round,
    endsAt: s.ends_ms,
    showAuthors: s.show_authors,
    students: students.map((st) => {
      const p = live ? current.get(st.id) : null;
      return {
        id: st.id,
        name: st.name,
        bot: st.is_bot,
        rejoin: st.allow_rejoin,
        submitted: p ? p.submitted : false,
        words: p ? countWords(p.content) : 0,
      };
    }),
    texts: [...texts.values()],
  };
}

async function teacherState(req, res, url, code) {
  const db = await getDb();
  await lockIfExpired(db, code);
  const s = await getSession(db, code);
  if (!s) throw new HttpError(404, 'noSession');
  const meta = (
    await db.query(
      `select extract(epoch from max(updated_at))::text as m, coalesce(sum(length(content)), 0)::text as l
       from parts where session_code=$1`,
      [code]
    )
  )[0];
  const etag = `${s.version}:${meta.m}:${meta.l}`;
  if (url.searchParams.get('v') === etag) return sendJson(res, 200, { unchanged: true, serverNow: s.now_ms });
  const state = await buildTeacherView(db, s);
  sendJson(res, 200, { etag, serverNow: s.now_ms, state });
}

// ---------- Lærer: handlinger ----------

async function startRound(q, code, r, rounds) {
  const students = await q('select id, is_bot from students where session_code=$1 order by joined_at, id', [code]);
  const isBot = new Map(students.map((x) => [x.id, x.is_bot]));
  let pairs;
  if (r === 0) {
    const texts = await q('select id, owner_id from texts where session_code=$1', [code]);
    pairs = texts.map((t) => ({ textId: t.id, authorId: t.owner_id }));
  } else {
    const texts = await q('select id from texts where session_code=$1', [code]);
    const authoredRows = await q('select text_id, author_id from parts where session_code=$1', [code]);
    const authored = new Map();
    for (const a of authoredRows) {
      if (!authored.has(a.author_id)) authored.set(a.author_id, new Set());
      authored.get(a.author_id).add(a.text_id);
    }
    const match = game.matchRound(
      students.map((x) => x.id),
      texts.map((t) => t.id),
      authored
    );
    if (!match) throw new HttpError(500, 'noMatch');
    pairs = [...match].map(([authorId, textId]) => ({ textId, authorId }));
  }
  await q(
    `insert into parts (text_id, session_code, round, author_id, content, submitted)
     select x.t, $1, $2, x.a, x.c, x.s
     from unnest($3::text[], $4::text[], $5::text[], $6::boolean[]) as x(t, a, c, s)`,
    [
      code,
      r,
      pairs.map((p) => p.textId),
      pairs.map((p) => p.authorId),
      pairs.map((p) => (isBot.get(p.authorId) ? game.botText(r, rounds) : '')),
      pairs.map((p) => !!isBot.get(p.authorId)),
    ]
  );
  await q(
    `update sessions set round=$2, status='writing', locked_at=null,
       ends_at = case when round_seconds > 0 then now() + make_interval(secs => round_seconds) else null end,
       version = version + 1
     where code=$1`,
    [code, r]
  );
}

async function addBots(db, code, count) {
  const existing = await db.query('select name_key, is_bot from students where session_code=$1', [code]);
  if (existing.length + count > MAX_STUDENTS) throw new HttpError(409, 'full');
  const taken = new Set(existing.map((x) => x.name_key));
  const botCount = existing.filter((x) => x.is_bot).length;
  const names = [];
  for (const n of game.shuffle([...new Set(game.BOT_NAMES)])) {
    if (names.length >= count) break;
    if (!taken.has(normName(n))) names.push(n);
  }
  for (let i = botCount + 1; names.length < count; i++) {
    const n = 'Testelev ' + i;
    if (!taken.has(normName(n)) && !names.includes(n)) names.push(n);
  }
  await db.query(
    `insert into students (id, session_code, name, name_key, token, is_bot)
     select x.id, $1, x.n, x.k, x.t, true from unnest($2::text[], $3::text[], $4::text[], $5::text[]) as x(id, n, k, t)
     on conflict (session_code, name_key) do nothing`,
    [
      code,
      names.map(() => uid()),
      names,
      names.map(normName),
      names.map(() => crypto.randomBytes(12).toString('hex')),
    ]
  );
}

async function teacherAction(req, res, code) {
  const db = await getDb();
  const body = await readJson(req);
  await lockIfExpired(db, code);
  const s = await getSession(db, code);
  if (!s) throw new HttpError(404, 'noSession');

  switch (body.type) {
    case 'start':
      await db.tx(async (q) => {
        const [cur] = await q('select status, rounds from sessions where code=$1 for update', [code]);
        if (cur.status !== 'lobby') throw new HttpError(409, 'badState');
        const students = await q('select id from students where session_code=$1 order by joined_at, id', [code]);
        if (students.length < cur.rounds) throw new HttpError(409, 'tooFewStudents');
        await q(
          `insert into texts (id, session_code, owner_id, n)
           select x.id, $1, x.o, x.n from unnest($2::text[], $3::text[], $4::int[]) as x(id, o, n)`,
          [code, students.map(() => uid()), students.map((x) => x.id), students.map((_, i) => i + 1)]
        );
        await startRound(q, code, 0, cur.rounds);
      });
      break;

    case 'endRound': {
      const r = await db.query(
        `update sessions set status='locked', ends_at=null, locked_at=now(), version=version+1
         where code=$1 and status='writing'`,
        [code]
      );
      if (!r.rowCount) {
        const now = await getSession(db, code);
        if (!now || now.status !== 'locked') throw new HttpError(409, 'badState');
      }
      break;
    }

    case 'addTime': {
      const secs = clamp(Math.round(Number(body.seconds)) || 60, 10, 3600);
      const r = await db.query(
        `update sessions set ends_at = greatest(coalesce(ends_at, now()), now()) + make_interval(secs => $2::int),
           version = version + 1 where code=$1 and status='writing'`,
        [code, secs]
      );
      if (!r.rowCount) throw new HttpError(409, 'badState');
      break;
    }

    case 'next':
      await db.tx(async (q) => {
        const [cur] = await q('select status, round, rounds from sessions where code=$1 for update', [code]);
        if (cur.status !== 'locked') throw new HttpError(409, 'badState');
        if (cur.round + 1 < cur.rounds) await startRound(q, code, cur.round + 1, cur.rounds);
        else await q(`update sessions set status='finished', version=version+1 where code=$1`, [code]);
      });
      break;

    case 'settings': {
      const topic = typeof body.topic === 'string' ? body.topic.trim().slice(0, 1000) : null;
      let secs = null;
      if (body.roundMinutes !== undefined) {
        const m = Number(body.roundMinutes);
        secs = m > 0 ? clamp(Math.round(m * 60), 30, 3 * 3600) : 0;
      }
      const showAuthors = typeof body.showAuthors === 'boolean' ? body.showAuthors : null;
      const rounds = body.rounds !== undefined ? clamp(Math.round(Number(body.rounds)) || 4, 3, 5) : null;
      await db.query(
        `update sessions set topic = coalesce($2::text, topic),
           round_seconds = coalesce($3::int, round_seconds),
           show_authors = coalesce($4::boolean, show_authors),
           rounds = case when status='lobby' then coalesce($5::int, rounds) else rounds end,
           version = version + 1
         where code=$1`,
        [code, topic, secs, showAuthors, rounds]
      );
      break;
    }

    case 'removeStudent': {
      if (s.status !== 'lobby') throw new HttpError(409, 'badState');
      await db.query('delete from students where session_code=$1 and id=$2', [code, String(body.studentId)]);
      await bump(db, code);
      break;
    }

    case 'allowRejoin': {
      // Lar en elev logge inn igjen fra en ny enhet (f.eks. etter tom batteri eller annen nettleser).
      const r = await db.query(
        'update students set allow_rejoin=$3 where session_code=$1 and id=$2 and not is_bot',
        [code, String(body.studentId), body.allow !== false]
      );
      if (!r.rowCount) throw new HttpError(404, 'notFound');
      await bump(db, code);
      break;
    }

    case 'addBots': {
      if (s.status !== 'lobby') throw new HttpError(409, 'badState');
      const count = clamp(Math.round(Number(body.count)) || 0, 1, MAX_STUDENTS);
      await addBots(db, code, count);
      await bump(db, code);
      break;
    }

    case 'removeBots': {
      if (s.status !== 'lobby') throw new HttpError(409, 'badState');
      await db.query('delete from students where session_code=$1 and is_bot', [code]);
      await bump(db, code);
      break;
    }

    case 'hide': {
      const r = await db.query(
        'update parts set hidden=$3, updated_at=now() where session_code=$4 and text_id=$1 and round=$2',
        [String(body.textId), Number(body.round), !!body.hidden, code]
      );
      if (!r.rowCount) throw new HttpError(404, 'notFound');
      await bump(db, code);
      break;
    }

    case 'edit': {
      const r = await db.query(
        'update parts set content=$3, updated_at=now() where session_code=$4 and text_id=$1 and round=$2',
        [String(body.textId), Number(body.round), String(body.content || '').slice(0, MAX_TEXT), code]
      );
      if (!r.rowCount) throw new HttpError(404, 'notFound');
      await bump(db, code);
      break;
    }

    default:
      throw new HttpError(400, 'badAction');
  }
  sendJson(res, 200, { ok: true });
}

// Kjøres når en lærer oppretter en ny økt, i stedet for som planlagt jobb.
async function cleanupOld(db) {
  await db.query(`delete from sessions where created_at < now() - make_interval(days => $1::int)`, [
    RETENTION_DAYS,
  ]);
  await db.query('delete from rate_limits where window_start < $1', [Date.now() - 3600 * 1000]);
}

// ---------- Drift ----------

// Viser hva som er satt opp, uten å avsløre hemmeligheter. Åpne /api/health etter hver deploy.
async function health(res) {
  const cfg = dbConfig();
  const out = {
    ok: false,
    db: cfg.kind,
    dbEnvVar: cfg.envVar,
    teacherPassword: !!teacherPassword(),
    sessionSecret: !!process.env.SESSION_SECRET,
    production: IS_PROD,
    problems: [],
    warnings: [],
  };
  try {
    const db = await getDb();
    await db.query('select 1');
  } catch (e) {
    out.problems.push(e.code === 'dbNotConfigured' ? e.message : 'Får ikke kontakt med databasen: ' + e.message);
  }
  if (!out.teacherPassword) out.problems.push('TEACHER_PASSWORD er ikke satt. Ingen kan logge inn som lærer.');
  if (IS_PROD && !out.sessionSecret) out.warnings.push('SESSION_SECRET er ikke satt (anbefalt).');
  out.ok = out.problems.length === 0;
  sendJson(res, out.ok ? 200 : 503, out);
}

// Lokalt viser lærersiden "localhost", som elevene ikke kan bruke. Gi den maskinens adresser på nettverket.
function lanHosts() {
  if (IS_PROD) return [];
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) out.push(i.address);
  }
  return out;
}

// ---------- Ruting ----------

async function dispatch(req, res, url, seg) {
  const m = req.method;
  const [a, b, c, d] = seg;

  if (a === 'health' && m === 'GET') return health(res);
  if (a === 'join' && m === 'POST') return join(req, res);
  if (a === 'student' && b === 'state' && m === 'POST') return studentState(req, res);
  if (a === 'student' && b === 'save' && m === 'POST') return studentSave(req, res);

  if (a === 'teacher') {
    if (b === 'login' && m === 'POST') return teacherLogin(req, res);
    if (b === 'logout' && m === 'POST') {
      res.setHeader('Set-Cookie', cookieHeader(req, '', 0));
      return sendJson(res, 200, { ok: true });
    }
    requireTeacher(req);
    if (b === 'me' && m === 'GET') return sendJson(res, 200, { ok: true, lanHosts: lanHosts() });
    if (b === 'sessions' && !c) {
      if (m === 'GET') return listSessions(req, res);
      if (m === 'POST') return createSession(req, res);
    }
    if (b === 'sessions' && c) {
      const code = String(c).toUpperCase();
      if (!d && m === 'DELETE') {
        const db = await getDb();
        await db.query('delete from sessions where code=$1', [code]);
        return sendJson(res, 200, { ok: true });
      }
      if (d === 'state' && m === 'GET') return teacherState(req, res, url, code);
      if (d === 'action' && m === 'POST') return teacherAction(req, res, code);
    }
  }
  throw new HttpError(404, 'notFound');
}

async function handle(req, res) {
  try {
    const url = new URL(req.url, 'http://localhost');
    const routed = url.searchParams.get('path');
    const pathStr = routed != null ? routed : url.pathname.replace(/^\/api\/?/, '');
    await dispatch(req, res, url, pathStr.split('/').filter(Boolean));
  } catch (e) {
    if (!(e instanceof HttpError)) console.error(e);
    if (!res.headersSent) sendJson(res, e.status || 500, { error: e.code || 'server' });
    else res.end();
  }
}

module.exports = { handle, HttpError };
