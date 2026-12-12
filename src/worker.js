// トンツーレジの API。/api/* 以外は public/ の静的ファイルをそのまま返す。
// 認証は「名前＋合言葉」だけ。はじめての名前ならその場で登録し、あればログインする。

const DAY = 86400000;
const SESSION_DAYS = 180;
const MAX_FAILS = 10;          // 合言葉をこの回数まちがえると
const LOCK_MS = 10 * 60000;    // しばらくロックする
const SCORE_INTERVAL_MS = 30000; // 1ゲームは最短60秒なので、これより短い間隔の送信は受けない
const OFFLINE_MAX_AGE_MS = 30 * DAY; // オフラインの記録は、遊んでから30日以内のものだけ受ける
const OFFLINE_MAX = 100;            // 1回に受ける件数
// 電鍵-レベル-お題-シフト。レベルはホームの3段階だけ（カスタムは載せない）
const MODE_RE = /^(paddle|straight)-(easy|normal|hard)-(char|short|long|wabun)-(60|90|120)$/;

const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const randHex = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));
const sha256 = async (s) => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));

async function hashPass(pass, salt) {
  const key = await crypto.subtle.importKey('raw', enc.encode(pass), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: 100000 },
    key,
    256,
  );
  return hex(bits);
}

function sameHex(a, b) {
  const x = enc.encode(a), y = enc.encode(b);
  return x.length === y.length && crypto.subtle.timingSafeEqual(x, y);
}

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
// code は画面側で英語などに訳すため。error は日本語の説明
const fail = (status, code, error) => json({ code, error }, status);

async function body(req) {
  try {
    return await req.json();
  } catch {
    return {};
  }
}

function cleanName(raw) {
  const name = String(raw ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ');
  const len = [...name].length;
  if (len < 1 || len > 16 || /[\p{C}]/u.test(name)) return null;
  return name;
}

async function currentUser(req, env) {
  const m = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.get('authorization') || '');
  if (!m) return null;
  const row = await env.DB.prepare(
    'SELECT u.id, u.name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?',
  ).bind(await sha256(m[1]), Date.now()).first();
  return row || null;
}

async function login(req, env) {
  const b = await body(req);
  const name = cleanName(b.name);
  const pass = typeof b.pass === 'string' ? b.pass : '';
  if (!name) return fail(400, 'name', '名前は1〜16文字で入れてください');
  if (pass.length < 4 || pass.length > 64) return fail(400, 'pass', '合言葉は4〜64文字で入れてください');

  const now = Date.now();
  const nameKey = name.toLowerCase();
  let user = await env.DB.prepare('SELECT * FROM users WHERE name_key = ?').bind(nameKey).first();
  let created = false;

  if (!user) {
    const salt = randHex(16);
    const res = await env.DB.prepare(
      'INSERT INTO users (name, name_key, pass_hash, salt, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(name_key) DO NOTHING',
    ).bind(name, nameKey, await hashPass(pass, salt), salt, now).run();
    if (!res.meta.changes) return fail(409, 'race', 'その名前はいま登録されたところです。もう一度ためしてください');
    user = { id: res.meta.last_row_id, name };
    created = true;
  } else {
    if (user.locked_until > now) return fail(429, 'locked', '合言葉のまちがいが続いたので、10分ほど待ってからためしてください');
    if (!sameHex(await hashPass(pass, user.salt), user.pass_hash)) {
      const fails = user.fails + 1;
      const locked = fails >= MAX_FAILS;
      await env.DB.prepare('UPDATE users SET fails = ?, locked_until = ? WHERE id = ?')
        .bind(locked ? 0 : fails, locked ? now + LOCK_MS : 0, user.id).run();
      return fail(401, 'taken', 'この名前はもう使われています。合言葉がちがうか、別の名前にしてください');
    }
    if (user.fails) await env.DB.prepare('UPDATE users SET fails = 0 WHERE id = ?').bind(user.id).run();
  }

  const token = randHex(32);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now),
    env.DB.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
      .bind(await sha256(token), user.id, now + SESSION_DAYS * DAY),
  ]);
  return json({ token, name: user.name, created });
}

async function logout(req, env) {
  const m = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.get('authorization') || '');
  if (m) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256(m[1])).run();
  return json({ ok: true });
}

// 各プレイヤーの自己ベストで並べた上位 limit 人（既定10、最大100）と、自分の順位
async function ranking(env, mode, user, limit = 10) {
  const top = await env.DB.prepare(
    `SELECT u.name AS name, MAX(s.yen) AS yen, s.wpm AS wpm, s.created_at AS at
       FROM scores s JOIN users u ON u.id = s.user_id
      WHERE s.mode = ? GROUP BY s.user_id ORDER BY yen DESC, at ASC LIMIT ?`,
  ).bind(mode, limit).all();
  const players = await env.DB.prepare('SELECT COUNT(DISTINCT user_id) AS n FROM scores WHERE mode = ?').bind(mode).first('n');
  let me = null;
  if (user) {
    const best = await env.DB.prepare('SELECT MAX(yen) AS yen FROM scores WHERE mode = ? AND user_id = ?').bind(mode, user.id).first('yen');
    if (best !== null) {
      const above = await env.DB.prepare(
        'SELECT COUNT(*) AS n FROM (SELECT MAX(yen) AS b FROM scores WHERE mode = ? GROUP BY user_id) WHERE b > ?',
      ).bind(mode, best).first('n');
      me = { name: user.name, yen: best, rank: above + 1 };
    }
  }
  return { mode, players, top: top.results, me };
}

// 1件の記録の中身を確かめる。だめなら日本語の説明を返す
function badScore(b) {
  const yen = Number(b.yen), wpm = Number(b.wpm), items = Number(b.items);
  if (!MODE_RE.test(String(b.mode || ''))) return '条件が正しくありません';
  if (!Number.isInteger(yen) || yen < 0 || yen > 1000000) return '売上が正しくありません';
  if (!Number.isFinite(wpm) || wpm < 0 || wpm > 100) return '速さが正しくありません';
  if (!Number.isInteger(items) || items < 0 || items > 1000) return '個数が正しくありません';
  return null;
}

async function postScore(req, env) {
  const user = await currentUser(req, env);
  if (!user) return fail(401, 'expired', 'ログインが切れました。もう一度ログインしてください');
  const b = await body(req);
  const bad = badScore(b);
  if (bad) return fail(400, 'invalid', bad);
  const mode = String(b.mode), yen = Number(b.yen), wpm = Number(b.wpm), items = Number(b.items);

  const now = Date.now();
  const last = await env.DB.prepare('SELECT MAX(created_at) AS t FROM scores WHERE user_id = ?').bind(user.id).first('t');
  if (last && now - last < SCORE_INTERVAL_MS) return fail(429, 'too_fast', '記録の送信が早すぎます');
  await env.DB.prepare('INSERT INTO scores (user_id, mode, yen, wpm, items, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(user.id, mode, yen, Math.round(wpm * 10) / 10, items, now).run();
  return json(await ranking(env, mode, user));
}

// オフラインで遊んだ記録をまとめて受ける。{scores:[{mode, yen, wpm, items, at}]}。at は遊んだ時刻（ミリ秒）
// 遊んだ時刻のまま保存する。1ゲームは最短60秒なので、時刻どうしが30秒より近い記録は受けない
async function postOfflineScores(req, env) {
  const user = await currentUser(req, env);
  if (!user) return fail(401, 'expired', 'ログインが切れました。もう一度ログインしてください');
  const b = await body(req);
  const list = Array.isArray(b.scores) ? b.scores : null;
  if (!list || !list.length || list.length > OFFLINE_MAX) return fail(400, 'invalid', '記録が正しくありません');
  const now = Date.now();
  for (const s of list) {
    const bad = badScore(s);
    if (bad) return fail(400, 'invalid', bad);
    const at = Number(s.at);
    if (!Number.isInteger(at) || at > now + 60000 || at < now - OFFLINE_MAX_AGE_MS) return fail(400, 'invalid', '遊んだ時刻が正しくありません');
  }
  const ats = list.map((s) => Number(s.at)).sort((a, b) => a - b);
  for (let i = 1; i < ats.length; i++) {
    if (ats[i] - ats[i - 1] < SCORE_INTERVAL_MS) return fail(429, 'too_fast', '記録の送信が早すぎます');
  }
  // 同じ記録を2回送られても1件にする（送ったあと返事を受け取れなかったときの送り直し）
  const stmts = list.map((s) =>
    env.DB.prepare(
      `INSERT INTO scores (user_id, mode, yen, wpm, items, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE NOT EXISTS (SELECT 1 FROM scores WHERE user_id = ?1 AND created_at = ?6)`,
    ).bind(user.id, String(s.mode), Number(s.yen), Math.round(Number(s.wpm) * 10) / 10, Number(s.items), Math.min(Number(s.at), now)),
  );
  const res = await env.DB.batch(stmts);
  return json({ saved: res.reduce((n, r) => n + (r.meta.changes || 0), 0) });
}

async function api(req, env, path) {
  const method = req.method;
  if (path === '/api/login' && method === 'POST') return login(req, env);
  if (path === '/api/logout' && method === 'POST') return logout(req, env);
  if (path === '/api/me' && method === 'GET') {
    const user = await currentUser(req, env);
    return user ? json({ name: user.name }) : fail(401, 'not_logged_in', 'ログインしていません');
  }
  if (path === '/api/scores' && method === 'POST') return postScore(req, env);
  if (path === '/api/scores/offline' && method === 'POST') return postOfflineScores(req, env);
  if (path === '/api/ranking' && method === 'GET') {
    const params = new URL(req.url).searchParams;
    const mode = params.get('mode') || '';
    const limit = Math.min(100, Math.max(1, parseInt(params.get('limit'), 10) || 10));
    if (!MODE_RE.test(mode)) return fail(400, 'invalid', '条件が正しくありません');
    return json(await ranking(env, mode, await currentUser(req, env), limit));
  }
  return fail(404, 'not_found', 'ありません');
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/api/')) {
      try {
        return await api(req, env, url.pathname);
      } catch (e) {
        console.error(e);
        return fail(500, 'server', 'サーバーでエラーが起きました');
      }
    }
    return env.ASSETS.fetch(req);
  },
};
