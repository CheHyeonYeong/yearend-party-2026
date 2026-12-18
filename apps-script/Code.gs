/**
 * 이력서방 연말 모임 진행판 — 구글 시트 백엔드 (Apps Script 웹앱)
 *
 * 시트 탭
 *  - members : name | code | host(TRUE/FALSE) | score | intro(TRUE/FALSE)
 *  - votes   : key | name | choice | at        (key 예: bal:3, award:a2, quiz:5)
 *  - state   : A1에 JSON { quiz: 현재 퀴즈 번호(-1=시작 전), quizRevealed: {}, awardRevealed: {} }
 *
 * 처음 한 번 setup()을 실행하면 탭과 멤버별 개인코드가 만들어진다.
 * 모든 요청은 POST(text/plain, JSON 본문)로 받는다. 개인코드를 URL에 싣지 않기 위해서다.
 */

var MEMBERS = ['리유', '펭귄', '숑숑', '바리', '코헤', '후르츠', '타르트'];
var HOST = '코헤';
var QUIZ_ANSWERS = [2, 1, 1, 0, 0, 1, 1, 1, 0, 0, 0, 1]; // index.html의 QUIZ와 순서 같음
// 해설도 정답을 알려주므로 서버에만 둔다
var QUIZ_EX = [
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
var AWARD_IDS = ['a1', 'a2', 'a3', 'a4', 'a5'];
var BALANCE_COUNT = 15;

function setup() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var m = ss.getSheetByName('members') || ss.insertSheet('members');
  m.clear();
  m.appendRow(['name', 'code', 'host', 'score', 'intro']);
  // '23e456' 같은 코드가 숫자로 바뀌지 않도록 코드 열은 텍스트로
  m.getRange('B:B').setNumberFormat('@');
  MEMBERS.forEach(function (n) {
    m.appendRow([n, newCode_(), n === HOST, 0, false]);
  });
  var v = ss.getSheetByName('votes') || ss.insertSheet('votes');
  v.clear();
  v.appendRow(['key', 'name', 'choice', 'at']);
  var s = ss.getSheetByName('state') || ss.insertSheet('state');
  s.clear();
  s.getRange('A1').setValue(JSON.stringify(emptyState_()));
  var def = ss.getSheetByName('Sheet1') || ss.getSheetByName('시트1');
  if (def && ss.getSheets().length > 1) ss.deleteSheet(def);
  CacheService.getScriptCache().remove('snap');
}

function newCode_() {
  var chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  var out = '';
  for (var i = 0; i < 6; i++) out += chars.charAt(Math.floor(Math.random() * chars.length));
  return out;
}

function emptyState_() {
  return { quiz: -1, bal: 0, step: 0, quizRevealed: {}, awardRevealed: {} };
}

// ---------- HTTP ----------

function doGet() {
  return json_({ ok: true, hint: 'POST로 요청하세요' });
}

function doPost(e) {
  try {
    var req = JSON.parse(e.postData.contents);
    var me = auth_(req.code);
    if (!me) return json_({ ok: false, error: '모르는 코드예요' });
    var a = req.action;
    if (a === 'state') return json_({ ok: true, me: me, data: view_(me) });
    if (a === 'vote') return json_(withLock_(function () { return vote_(me, req.key, req.choice); }, me));
    if (!me.host) return json_({ ok: false, error: '진행자만 할 수 있어요' });
    if (a === 'score') return json_(withLock_(function () { return score_(req.name, req.delta); }, me));
    if (a === 'intro') return json_(withLock_(function () { return intro_(req.name); }, me));
    if (a === 'stepGo') return json_(withLock_(function () { return stepGo_(req.index); }, me));
    if (a === 'balGo') return json_(withLock_(function () { return balGo_(req.index); }, me));
    if (a === 'quizGo') return json_(withLock_(function () { return quizGo_(req.index); }, me));
    if (a === 'quizReveal') return json_(withLock_(function () { return quizReveal_(); }, me));
    if (a === 'awardReveal') return json_(withLock_(function () { return awardReveal_(req.id); }, me));
    if (a === 'reset') return json_(withLock_(function () { return reset_(); }, me));
    return json_({ ok: false, error: '모르는 요청' });
  } catch (err) {
    return json_({ ok: false, error: String(err) });
  }
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function withLock_(fn, me) {
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  var cache = CacheService.getScriptCache();
  try {
    // 쓰기 함수는 캐시가 아니라 시트의 최신 값을 읽는다
    cache.remove('snap');
    var r = fn() || {};
    // 쓴 직후 시트를 다시 읽어 캐시에 넣어 두면, 다른 사람들의 새로고침은 시트 대신 캐시를 읽는다
    cache.put('snap', JSON.stringify(readSheets_()), SNAP_TTL);
    if (r.ok === undefined) r.ok = true;
    r.me = me;
    r.data = view_(me);
    return r;
  } finally {
    lock.releaseLock();
  }
}

// ---------- 읽기 ----------

function sheet_(name) {
  return SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
}

function snapshot_() {
  var cache = CacheService.getScriptCache();
  var hit = cache.get('snap');
  if (hit) return JSON.parse(hit);
  var snap = readSheets_();
  cache.put('snap', JSON.stringify(snap), SNAP_TTL);
  return snap;
}

// 시트를 직접 고쳤다면 최대 SNAP_TTL초 뒤에 화면에 반영된다
var SNAP_TTL = 30;

function readSheets_() {
  var m = sheet_('members').getDataRange().getValues().slice(1);
  var v = sheet_('votes').getDataRange().getValues().slice(1);
  var st = sheet_('state').getRange('A1').getValue();
  var snap = {
    members: m.map(function (r) {
      return { name: String(r[0]), code: String(r[1]), host: r[2] === true || r[2] === 'TRUE', score: Number(r[3]) || 0, intro: r[4] === true || r[4] === 'TRUE' };
    }),
    votes: v.filter(function (r) { return r[0] !== ''; }).map(function (r) { return { key: String(r[0]), name: String(r[1]), choice: String(r[2]) }; }),
    state: st ? JSON.parse(st) : emptyState_()
  };
  return snap;
}

function auth_(code) {
  if (!code) return null;
  // 닉네임 또는 개인코드로 입장
  var raw = String(code).trim();
  var c = raw.toLowerCase();
  var m = snapshot_().members.filter(function (x) { return x.name === raw || x.code === c; })[0];
  return m ? { name: m.name, host: m.host } : null;
}

/** 화면에 보낼 데이터. 공개 전 어워즈 득표와 퀴즈 답은 진행자에게만 보인다. */
function view_(me) {
  var s = snapshot_();
  var st = s.state;
  var mine = {};
  var tally = {};
  var voters = {};
  s.votes.forEach(function (v) {
    if (v.name === me.name) mine[v.key] = v.choice;
    voters[v.key] = (voters[v.key] || 0) + 1;
    var open = v.key.indexOf('bal:') === 0 ||
      (v.key.indexOf('award:') === 0 && (st.awardRevealed[v.key.slice(6)] || me.host)) ||
      (v.key.indexOf('quiz:') === 0 && (st.quizRevealed[v.key.slice(5)] || me.host));
    if (!open) return;
    tally[v.key] = tally[v.key] || {};
    var t = tally[v.key][v.choice] = tally[v.key][v.choice] || { n: 0, who: [] };
    t.n++;
    // 밸런스·퀴즈는 누가 골랐는지 모두에게 보인다. 어워즈는 진행자에게만 (시트 votes 탭에는 전부 남음).
    if (v.key.indexOf('award:') !== 0 || me.host) t.who.push(v.name);
  });
  var quizAns = {};
  Object.keys(st.quizRevealed).forEach(function (i) { quizAns[i] = { a: QUIZ_ANSWERS[i], ex: QUIZ_EX[i] }; });
  if (me.host && st.quiz >= 0) quizAns[st.quiz] = { a: QUIZ_ANSWERS[st.quiz], ex: QUIZ_EX[st.quiz] };
  return {
    members: s.members.map(function (m) { return { name: m.name, score: m.score, intro: m.intro }; }),
    state: st,
    mine: mine,
    tally: tally,
    voters: voters,
    quizAns: quizAns
  };
}

// ---------- 쓰기 ----------

function vote_(me, key, choice) {
  key = String(key);
  choice = String(choice);
  var st = snapshot_().state;
  if (/^bal:\d+$/.test(key)) {
    var i = Number(key.slice(4));
    if (i < 0 || i >= BALANCE_COUNT || (choice !== 'a' && choice !== 'b')) return { ok: false, error: '잘못된 선택' };
  } else if (/^award:a\d$/.test(key)) {
    if (AWARD_IDS.indexOf(key.slice(6)) < 0 || MEMBERS.indexOf(choice) < 0) return { ok: false, error: '잘못된 선택' };
    if (st.awardRevealed[key.slice(6)]) return { ok: false, error: '이미 발표된 상이에요' };
  } else if (/^quiz:\d+$/.test(key)) {
    var q = Number(key.slice(5));
    if (q !== st.quiz) return { ok: false, error: '지금 문제가 아니에요' };
    if (st.quizRevealed[q]) return { ok: false, error: '정답이 이미 공개됐어요' };
    if (!/^[0-3]$/.test(choice)) return { ok: false, error: '잘못된 선택' };
  } else {
    return { ok: false, error: '잘못된 투표' };
  }
  var sh = sheet_('votes');
  var rows = sh.getDataRange().getValues();
  for (var r = 1; r < rows.length; r++) {
    if (String(rows[r][0]) === key && String(rows[r][1]) === me.name) {
      sh.getRange(r + 1, 3, 1, 2).setValues([[choice, new Date()]]);
      return {};
    }
  }
  sh.appendRow([key, me.name, choice, new Date()]);
  return {};
}

function memberRow_(name) {
  var rows = sheet_('members').getDataRange().getValues();
  for (var r = 1; r < rows.length; r++) if (String(rows[r][0]) === name) return r + 1;
  return -1;
}

function score_(name, delta) {
  var row = memberRow_(String(name));
  if (row < 0) return { ok: false, error: '없는 사람' };
  var cell = sheet_('members').getRange(row, 4);
  // 연달아 탭한 건 화면에서 묶어 한 번에 보낸다 (+1 ~ +20)
  var d = Number(delta);
  if (isNaN(d) || d !== Math.floor(d) || d < 1 || d > 20) return { ok: false, error: '점수는 올리기만 돼요' };
  cell.setValue((Number(cell.getValue()) || 0) + d);
  return {};
}

function intro_(name) {
  var row = memberRow_(String(name));
  if (row < 0) return { ok: false, error: '없는 사람' };
  var cell = sheet_('members').getRange(row, 5);
  cell.setValue(!(cell.getValue() === true || cell.getValue() === 'TRUE'));
  return {};
}

function saveState_(st) {
  sheet_('state').getRange('A1').setValue(JSON.stringify(st));
}

function quizGo_(index) {
  var st = snapshot_().state;
  var i = Number(index);
  if (isNaN(i) || i !== Math.floor(i) || i < -1 || i >= QUIZ_ANSWERS.length) return { ok: false, error: '없는 문제' };
  st.quiz = i;
  saveState_(st);
  return {};
}

var STEP_COUNT = 6; // index.html의 TIMELINE 칸 수

function stepGo_(index) {
  var st = snapshot_().state;
  var i = Number(index);
  if (isNaN(i) || i !== Math.floor(i) || i < 0 || i >= STEP_COUNT) return { ok: false, error: '없는 순서' };
  st.step = i;
  saveState_(st);
  return {};
}

function balGo_(index) {
  var st = snapshot_().state;
  var i = Number(index);
  if (isNaN(i) || i !== Math.floor(i) || i < 0 || i >= BALANCE_COUNT) return { ok: false, error: '없는 문제' };
  st.bal = i;
  saveState_(st);
  return {};
}

/** 현재 문제 정답 공개 + 맞힌 사람에게 1점씩 (한 문제에 한 번만). */
function quizReveal_() {
  var snap = snapshot_();
  var st = snap.state;
  var q = st.quiz;
  if (q < 0 || st.quizRevealed[q]) return { ok: false, error: '공개할 문제가 없어요' };
  var winners = snap.votes.filter(function (v) {
    return v.key === 'quiz:' + q && Number(v.choice) === QUIZ_ANSWERS[q];
  }).map(function (v) { return v.name; });
  var sh = sheet_('members');
  var rows = sh.getDataRange().getValues();
  for (var r = 1; r < rows.length; r++) {
    if (winners.indexOf(String(rows[r][0])) >= 0) sh.getRange(r + 1, 4).setValue((Number(rows[r][3]) || 0) + 1);
  }
  st.quizRevealed[q] = true;
  saveState_(st);
  return { winners: winners };
}

function awardReveal_(id) {
  if (AWARD_IDS.indexOf(String(id)) < 0) return { ok: false, error: '없는 상' };
  var st = snapshot_().state;
  st.awardRevealed[id] = true;
  saveState_(st);
  return {};
}

/** 점수·투표·진행 상태를 비운다. 개인코드는 그대로. */
function reset_() {
  var m = sheet_('members');
  var n = m.getLastRow() - 1;
  if (n > 0) {
    m.getRange(2, 4, n, 1).setValue(0);
    m.getRange(2, 5, n, 1).setValue(false);
  }
  var v = sheet_('votes');
  // deleteRows는 1행이 고정돼 있으면 '고정되지 않은 행을 모두 삭제할 수 없음' 오류가 나므로 내용만 지운다
  if (v.getLastRow() > 1) v.getRange(2, 1, v.getLastRow() - 1, Math.max(4, v.getLastColumn())).clearContent();
  saveState_(emptyState_());
  return {};
}
