/**
 * 이력서방 연말 모임 진행판 — Cloudflare Worker + Durable Object
 *
 * 방 하나(Party)가 SQLite에 점수·투표·진행 상태를 들고 있고,
 * 누가 뭘 누르면 접속한 모두에게 WebSocket으로 바로 새 화면 데이터를 보낸다.
 *
 * 프로토콜 (JSON 문자열)
 *  client → { t: 'hello', name }                      입장 (닉네임)
 *  client → { t: 'act', id, action, ...extra }         버튼
 *  server → { t: 'me', me } / { t: 'denied', error }
 *  server → { t: 'state', data }                       각자 시점의 화면 데이터 (진행자는 더 많이 봄)
 *  server → { t: 'ack', id, ok, error?, winners? }
 */
import { DurableObject } from 'cloudflare:workers';

const MEMBERS = ['리유', '펭귄', '숑숑', '바리', '코헤', '후르츠', '타르트'];
const HOST = '코헤';
const BALANCE_COUNT = 15;
const STEP_COUNT = 6;
const AWARD_IDS = ['a1', 'a2', 'a3', 'a4', 'a5'];
const QUIZ_ANSWERS = [2, 1, 1, 0, 0, 1, 1, 1, 0, 0, 0, 1]; // index.html의 QUIZ와 순서 같음
// 해설도 정답을 알려주므로 서버에만 둔다
const QUIZ_EX = [
  '2026년은 60갑자로 병오년(丙午年), 붉은 말의 해입니다.',
  '2026년 12월 25일은 금요일이라 주말까지 3일 연휴로 이어집니다.',
  '귀도 반 로섬이 좋아하던 코미디 프로그램 ‘몬티 파이썬의 플라잉 서커스’에서 따왔습니다. 뱀과는 무관!',
  '처음 이름은 Oak(오크)였지만 상표 문제로 Java로 바뀌었습니다.',
  '그레이스 호퍼와 팀이 마크 II에서 나방을 발견해 일지에 테이프로 붙였고, 이것이 ‘실제 버그’ 사례가 되었습니다.',
  '팀 버너스리가 1989년 CERN에서 WWW를 제안하고 만들었습니다.',
  '10세기 덴마크를 통일한 해럴드 ‘블루투스’ 왕의 이름에서 왔습니다.',
  '‘Wireless Fidelity’로 알려졌지만 사실은 약자가 아닌, 마케팅용으로 지어낸 상표 이름입니다.',
  '‘천 도(千度)’ — 1,000도니까요!',
  '무 + 너진다 = 무너진다. 오늘의 아재개그였습니다.',
  '래리 페이지와 세르게이 브린이 처음 만든 검색 엔진의 이름은 BackRub이었습니다.',
  '404 Not Found — 페이지를 찾을 수 없다는 뜻입니다.'
];

const emptyState = () => ({ quiz: -1, bal: 0, step: 0, quizRevealed: {}, awardRevealed: {} });
const isInt = (n, lo, hi) => Number.isInteger(n) && n >= lo && n <= hi;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/ws') {
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('websocket only', { status: 426 });
      const stub = env.PARTY.get(env.PARTY.idFromName('yearend-2026'));
      return stub.fetch(request);
    }
    return new Response('ok');
  }
};

export class Party extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS members (name TEXT PRIMARY KEY, ord INTEGER, host INTEGER, score INTEGER DEFAULT 0, intro INTEGER DEFAULT 0)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS votes (key TEXT, name TEXT, choice TEXT, at INTEGER, PRIMARY KEY (key, name))`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)`);
    if (this.sql.exec(`SELECT COUNT(*) AS n FROM members`).one().n === 0) {
      MEMBERS.forEach((n, i) => this.sql.exec(`INSERT INTO members (name, ord, host) VALUES (?, ?, ?)`, n, i, n === HOST ? 1 : 0));
    }
  }

  async fetch() {
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]); // 쉬는 동안 DO가 잠들어도 연결은 유지된다
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  // ---------- 상태 읽기 ----------

  state() {
    const row = this.sql.exec(`SELECT v FROM kv WHERE k = 'state'`).toArray()[0];
    return row ? { ...emptyState(), ...JSON.parse(row.v) } : emptyState();
  }

  saveState(st) {
    this.sql.exec(`INSERT INTO kv (k, v) VALUES ('state', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v`, JSON.stringify(st));
  }

  member(name) {
    return this.sql.exec(`SELECT name, host FROM members WHERE name = ?`, name).toArray()[0];
  }

  /** 한 사람 시점의 화면 데이터. 공개 전 어워즈 득표·퀴즈 답, 어워즈 투표자는 진행자에게만. */
  view(me) {
    const st = this.state();
    const members = this.sql.exec(`SELECT name, score, intro FROM members ORDER BY ord`).toArray()
      .map(m => ({ name: m.name, score: m.score, intro: !!m.intro }));
    const votes = this.sql.exec(`SELECT key, name, choice FROM votes ORDER BY at`).toArray();
    const mine = {}, tally = {}, voters = {};
    for (const v of votes) {
      if (v.name === me.name) mine[v.key] = v.choice;
      voters[v.key] = (voters[v.key] || 0) + 1;
      const open = v.key.startsWith('bal:') ||
        (v.key.startsWith('award:') && (st.awardRevealed[v.key.slice(6)] || me.host)) ||
        (v.key.startsWith('quiz:') && (st.quizRevealed[v.key.slice(5)] || me.host));
      if (!open) continue;
      const t = (tally[v.key] ||= {});
      const c = (t[v.choice] ||= { n: 0, who: [] });
      c.n++;
      if (!v.key.startsWith('award:') || me.host) c.who.push(v.name);
    }
    const quizAns = {};
    for (const i of Object.keys(st.quizRevealed)) quizAns[i] = { a: QUIZ_ANSWERS[i], ex: QUIZ_EX[i] };
    if (me.host && st.quiz >= 0) quizAns[st.quiz] = { a: QUIZ_ANSWERS[st.quiz], ex: QUIZ_EX[st.quiz] };
    return { members, state: st, mine, tally, voters, quizAns };
  }

  broadcast() {
    for (const ws of this.ctx.getWebSockets()) {
      const me = ws.deserializeAttachment();
      if (!me) continue;
      try { ws.send(JSON.stringify({ t: 'state', data: this.view(me) })); } catch {}
    }
  }

  // ---------- WebSocket ----------

  async webSocketMessage(ws, raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.t === 'hello') {
      const m = this.member(String(msg.name || '').trim());
      if (!m) return ws.send(JSON.stringify({ t: 'denied', error: '없는 닉네임이에요' }));
      const me = { name: m.name, host: !!m.host };
      ws.serializeAttachment(me);
      ws.send(JSON.stringify({ t: 'me', me }));
      ws.send(JSON.stringify({ t: 'state', data: this.view(me) }));
      return;
    }

    if (msg.t === 'ping') return ws.send('{"t":"pong"}');

    if (msg.t === 'act') {
      const me = ws.deserializeAttachment();
      if (!me) return ws.send(JSON.stringify({ t: 'ack', id: msg.id, ok: false, error: '먼저 입장해 주세요' }));
      let r;
      try { r = this.act(me, msg) || {}; } catch (e) { r = { ok: false, error: String(e) }; }
      if (r.ok !== false) this.broadcast();
      ws.send(JSON.stringify({ t: 'ack', id: msg.id, ok: r.ok !== false, error: r.error, winners: r.winners }));
    }
  }

  async webSocketClose(ws, code) { try { ws.close(code); } catch {} }

  // ---------- 버튼 ----------

  act(me, x) {
    const a = x.action;
    if (a === 'vote') return this.vote(me, String(x.key), String(x.choice));
    if (!me.host) return { ok: false, error: '진행자만 할 수 있어요' };
    const st = this.state();
    switch (a) {
      case 'score': {
        // 연달아 탭한 건 화면에서 묶어 한 번에 보낸다 (+1 ~ +20)
        if (!isInt(x.delta, 1, 20) || !this.member(x.name)) return { ok: false, error: '점수는 올리기만 돼요' };
        this.sql.exec(`UPDATE members SET score = score + ? WHERE name = ?`, x.delta, x.name);
        return {};
      }
      case 'intro':
        if (!this.member(x.name)) return { ok: false, error: '없는 사람' };
        this.sql.exec(`UPDATE members SET intro = 1 - intro WHERE name = ?`, x.name);
        return {};
      case 'stepGo':
        if (!isInt(x.index, 0, STEP_COUNT - 1)) return { ok: false, error: '없는 순서' };
        st.step = x.index; this.saveState(st); return {};
      case 'balGo':
        if (!isInt(x.index, 0, BALANCE_COUNT - 1)) return { ok: false, error: '없는 문제' };
        st.bal = x.index; this.saveState(st); return {};
      case 'quizGo':
        if (!isInt(x.index, -1, QUIZ_ANSWERS.length - 1)) return { ok: false, error: '없는 문제' };
        st.quiz = x.index; this.saveState(st); return {};
      case 'quizReveal': {
        const q = st.quiz;
        if (q < 0 || st.quizRevealed[q]) return { ok: false, error: '공개할 문제가 없어요' };
        const winners = this.sql.exec(`SELECT name FROM votes WHERE key = ? AND choice = ? ORDER BY at`, 'quiz:' + q, String(QUIZ_ANSWERS[q])).toArray().map(r => r.name);
        for (const n of winners) this.sql.exec(`UPDATE members SET score = score + 1 WHERE name = ?`, n);
        st.quizRevealed[q] = true; this.saveState(st);
        return { winners };
      }
      case 'awardReveal':
        if (!AWARD_IDS.includes(x.id)) return { ok: false, error: '없는 상' };
        st.awardRevealed[x.id] = true; this.saveState(st); return {};
      case 'reset':
        this.sql.exec(`UPDATE members SET score = 0, intro = 0`);
        this.sql.exec(`DELETE FROM votes`);
        this.saveState(emptyState());
        return {};
    }
    return { ok: false, error: '모르는 요청' };
  }

  /** 1인 1표: 같은 항목에 다시 누르면 덮어쓴다. */
  vote(me, key, choice) {
    const st = this.state();
    let m;
    if ((m = key.match(/^bal:(\d+)$/))) {
      if (!isInt(+m[1], 0, BALANCE_COUNT - 1) || (choice !== 'a' && choice !== 'b')) return { ok: false, error: '잘못된 선택' };
    } else if ((m = key.match(/^award:(a\d)$/))) {
      if (!AWARD_IDS.includes(m[1]) || !MEMBERS.includes(choice)) return { ok: false, error: '잘못된 선택' };
      if (st.awardRevealed[m[1]]) return { ok: false, error: '이미 발표된 상이에요' };
    } else if ((m = key.match(/^quiz:(\d+)$/))) {
      const q = +m[1];
      if (q !== st.quiz) return { ok: false, error: '지금 문제가 아니에요' };
      if (st.quizRevealed[q]) return { ok: false, error: '정답이 이미 공개됐어요' };
      if (!/^[0-3]$/.test(choice)) return { ok: false, error: '잘못된 선택' };
    } else {
      return { ok: false, error: '잘못된 투표' };
    }
    this.sql.exec(
      `INSERT INTO votes (key, name, choice, at) VALUES (?, ?, ?, ?) ON CONFLICT (key, name) DO UPDATE SET choice = excluded.choice, at = excluded.at`,
      key, me.name, choice, Date.now()
    );
    return {};
  }
}
