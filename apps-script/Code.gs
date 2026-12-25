/*************************************************************
 * 멀티 빙고 게임 — Google Apps Script 백엔드 (Code.gs)
 *
 *  · 방 상태 하나를 구글 시트 한 줄(JSON)로 보관하고,
 *    CacheService 에도 올려 두어 2초 주기 폴링이 시트를 읽지 않게 했습니다.
 *  · 상태를 바꾸는 요청은 LockService 로 한 번에 하나씩 처리합니다.
 *  · GET 은 JSONP(callback=)까지 받아 주어 GitHub Pages 에서 바로 부를 수 있습니다.
 *
 *  준비 순서는 같은 폴더의 SETUP.md 를 그대로 따라 하세요.
 *************************************************************/

/* ===== 설정 ===== */
/* 미리 만들어 둔 스프레드시트 ID (멀티_빙고게임_DB).
   비워 두면 setup() 이 새로 만들어 줍니다. */
var SHEET_ID = '14_GXJ5N5QlmjifcH4hzkfeUYVwz3CP3vrG07QaS7H8g';
var DB_NAME = '멀티_빙고게임_DB';

var T_ROOMS = 'Rooms';
var T_ROUNDS = 'Rounds';
var ROOM_HEAD = ['roomId', '방이름', '상태', 'rev', '인원', '판', '만든시각', '수정시각', '상태JSON'];
var ROUND_HEAD = ['roomId', '방이름', '라운드', '판', '목표', '인원', '우승', '종료시각', '순위'];

var CACHE_TTL = 21600;        /* 6시간 (CacheService 최대) */
var MAX_SERIALIZED = 45000;   /* 셀 한 칸에 들어갈 글자 수 여유분 */

/* ============================================================
 * 공용 엔진 — index.html 과 apps-script/Code.gs 에 똑같이 들어갑니다.
 *  · 방 상태(room) 객체를 읽고 바꾸는 규칙만 담습니다 (IO 없음).
 *  · 브라우저 로컬 모드와 Apps Script 서버가 같은 규칙을 쓰도록
 *    이 블록은 두 파일에서 글자 하나까지 같아야 합니다.
 *  · build.py 가 두 파일에 같은 내용을 넣습니다.
 * ============================================================ */

var E_SIZES = [3, 4, 5, 6, 7, 8];
var E_ID_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/* 숫자 모드 기본 최대 숫자: 판 칸 수의 2배.
   판에 들어가는 숫자보다 범위가 넓어야 사람마다 안 쓰는 숫자가 생겨
   판이 서로 달라지고 더 재밌다. */
function E_maxNum_(size) {
  var n = Math.floor(Number(size) || 5);
  if (n < 1) n = 5;
  return n * n * 2;
}

function E_now_() { return Date.now(); }

function E_str_(v) { return v === undefined || v === null ? '' : String(v); }

function E_token_() {
  var s = '', i;
  for (i = 0; i < 16; i++) s += E_ID_CHARS.charAt(Math.floor(Math.random() * E_ID_CHARS.length));
  return s;
}

function E_roomId_() {
  var s = '', i;
  for (i = 0; i < 5; i++) s += E_ID_CHARS.charAt(Math.floor(Math.random() * E_ID_CHARS.length));
  return s;
}

function E_merge_(a, b) {
  var out = {}, k;
  a = a || {}; b = b || {};
  for (k in a) if (Object.prototype.hasOwnProperty.call(a, k)) out[k] = a[k];
  for (k in b) if (Object.prototype.hasOwnProperty.call(b, k)) out[k] = b[k];
  return out;
}

/* 이름·단어 목록 정리: 쉼표/줄바꿈/세미콜론으로 나누고 공백 정리 후 중복 제거 */
function E_names_(input) {
  var arr = [], i, v, out = [], seen = {};
  if (typeof input === 'string') {
    var raw = input.trim();
    if (raw.charAt(0) === '[') {
      try { input = JSON.parse(raw); } catch (e) { input = raw; }
    }
  }
  if (typeof input === 'string') arr = input.split(/[\n\r,，、;]+/);
  else if (input && input.length) arr = input;
  for (i = 0; i < arr.length; i++) {
    v = E_str_(arr[i]).replace(/\s+/g, ' ').trim().slice(0, 24);
    if (!v || seen[v]) continue;
    seen[v] = true;
    out.push(v);
  }
  return out;
}

/* 이 방에서 부를 수 있는 전체 목록 (문자열) */
function E_pool_(room) {
  var out = [], i, n;
  if (!room) return out;
  if (room.mode === 'word') {
    var w = room.words || [];
    for (i = 0; i < w.length; i++) out.push(E_str_(w[i]));
    return out;
  }
  n = Math.floor(Number(room.maxNum) || E_maxNum_(room.size));
  for (i = 1; i <= n; i++) out.push(String(i));
  return out;
}

function E_calledMap_(room) {
  var m = {}, arr = (room && room.called) || [], i;
  for (i = 0; i < arr.length; i++) m[E_str_(arr[i])] = true;
  return m;
}

function E_board_(input) {
  var out = [], i;
  if (typeof input === 'string') {
    try { input = JSON.parse(input); } catch (e) { input = []; }
  }
  if (!input || !input.length) return out;
  for (i = 0; i < input.length; i++) out.push(E_str_(input[i]).trim());
  return out;
}

/* 빙고판의 칸별 체크 상태와 완성된 줄 계산 */
function E_lines_(board, size, calledMap) {
  var n = size * size, i, r, c, ok, count = 0;
  var called = calledMap || {};
  var marks = [], inLine = [];
  for (i = 0; i < n; i++) {
    marks.push(!!called[E_str_(board && board[i])]);
    inLine.push(false);
  }
  for (r = 0; r < size; r++) {
    ok = true;
    for (c = 0; c < size; c++) { if (!marks[r * size + c]) { ok = false; break; } }
    if (ok) { count++; for (c = 0; c < size; c++) inLine[r * size + c] = true; }
  }
  for (c = 0; c < size; c++) {
    ok = true;
    for (r = 0; r < size; r++) { if (!marks[r * size + c]) { ok = false; break; } }
    if (ok) { count++; for (r = 0; r < size; r++) inLine[r * size + c] = true; }
  }
  ok = true;
  for (i = 0; i < size; i++) { if (!marks[i * size + i]) { ok = false; break; } }
  if (ok) { count++; for (i = 0; i < size; i++) inLine[i * size + i] = true; }
  ok = true;
  for (i = 0; i < size; i++) { if (!marks[i * size + (size - 1 - i)]) { ok = false; break; } }
  if (ok) { count++; for (i = 0; i < size; i++) inLine[i * size + (size - 1 - i)] = true; }
  return { count: count, marks: marks, inLine: inLine };
}

function E_validBoard_(room, board) {
  if (!room) return false;
  var n = room.size * room.size, i, v;
  var list = E_pool_(room);
  if (!board || board.length !== n) return false;
  if (list.length < n) return false;
  var pool = {}, seen = {};
  for (i = 0; i < list.length; i++) pool[list[i]] = true;
  for (i = 0; i < n; i++) {
    v = E_str_(board[i]);
    if (!v || !pool[v] || seen[v]) return false;
    seen[v] = true;
  }
  return true;
}

/* 판을 새로 무작위로 채운다 (겹치지 않게) */
function E_autoBoard_(room) {
  var list = E_pool_(room).slice(), n = room.size * room.size, i, j, t;
  for (i = list.length - 1; i > 0; i--) {
    j = Math.floor(Math.random() * (i + 1));
    t = list[i]; list[i] = list[j]; list[j] = t;
  }
  return list.slice(0, n);
}

/* 빙고판을 가진(=경기에 참여하는) 참가자의 인덱스 */
function E_activeIdx_(room) {
  var out = [], i;
  for (i = 0; i < (room.players || []).length; i++) {
    if (E_validBoard_(room, room.players[i].board)) out.push(i);
  }
  return out;
}

function E_find_(room, name) {
  var n = E_str_(name), i;
  for (i = 0; i < (room.players || []).length; i++) {
    if (room.players[i].name === n) return room.players[i];
  }
  return null;
}

function E_findIdx_(room, name) {
  var n = E_str_(name), i;
  for (i = 0; i < (room.players || []).length; i++) {
    if (room.players[i].name === n) return i;
  }
  return -1;
}

/* from 다음에 차례가 돌아갈 '미완주(!rank)' 활성 참가자 인덱스.
   완주한 참가자(rank > 0)는 차례에서 무조건 건너뛴다. 없으면 -1. */
function E_nextUnranked_(room, from) {
  var act = E_activeIdx_(room), left = E_unranked_(room), pos, i, idx;
  if (!left.length) return -1;
  pos = act.indexOf(typeof from === 'number' ? from : room.turn);
  for (i = 1; i <= act.length; i++) {
    idx = act[(pos + i) % act.length];
    if (left.indexOf(idx) >= 0) return idx;
  }
  return left[0];
}

function E_nextTurn_(room, from) {
  room.turn = E_nextUnranked_(room, typeof from === 'number' ? from : room.turn);
}

/* 진행 중인데 room.turn 이 완주자/비활성 참가자를 가리키면 다음 미완주자로 바로잡는다.
   (구버전 엔진에서 플레이하던 방도 이 함수로 스스로 고쳐진다) 바뀌었으면 true. */
function E_fixTurn_(room) {
  var left;
  if (!room || room.phase !== 'playing') return false;
  left = E_unranked_(room);
  if (!left.length) {
    if (room.turn !== -1) { room.turn = -1; return true; }
    return false;
  }
  if (left.indexOf(room.turn) >= 0) return false;
  room.turn = E_nextUnranked_(room, room.turn);
  return true;
}

/* 화면에 보여 줄 차례 인덱스: 진행 중이고 미완주 활성 참가자에게만 차례가 있다.
   room.turn 이 완주자를 가리키면 다음 미완주자로 간주한다. */
function E_viewTurn_(room) {
  var left;
  if (!room || room.phase !== 'playing') return -1;
  left = E_unranked_(room);
  if (!left.length) return -1;
  if (left.indexOf(room.turn) >= 0) return room.turn;
  return E_nextUnranked_(room, room.turn);
}

function E_ranked_(room) {
  var c = 0, i;
  for (i = 0; i < (room.players || []).length; i++) if (Number(room.players[i].rank) > 0) c++;
  return c;
}

/* 아직 등수가 없는(=목표 빙고를 채우지 못한) 활성 참가자의 인덱스 */
function E_unranked_(room) {
  var act = E_activeIdx_(room), out = [], i;
  for (i = 0; i < act.length; i++) {
    if (!(Number(room.players[act[i]].rank) > 0)) out.push(act[i]);
  }
  return out;
}

function E_allDone_(room) {
  var act = E_activeIdx_(room);
  if (!act.length) return false;
  return E_unranked_(room).length === 0;
}

/* 모두 준비되어 시작해도 되는 상태인가.
   이름을 넣은 참가자 전원이 빙고판을 만들고 준비를 마쳐야 시작할 수 있다.
   아직 링크를 열지 않은 사람이 남아 있으면 기다린다.
   자동 시작도, 방장의 [게임 시작]도 이 조건을 통과해야만 시작된다.
   (늦는 사람을 빼고 하려면 방장이 그 이름을 참가자 명단에서 뺀다) */
function E_readyToStart_(room) {
  var act = E_activeIdx_(room), i, p;
  if (act.length < 2) return false;
  for (i = 0; i < (room.players || []).length; i++) {
    p = room.players[i];
    if (!E_validBoard_(room, p.board)) return false;  /* 아직 빙고판을 만들지 않은 사람이 남았다 */
    if (!p.ready) return false;                       /* 판은 만들었지만 아직 준비 완료 전 */
  }
  return true;
}

/* 아직 준비되지 않은 참가자 이름 목록 (빙고판 없음 / 빙고판만 있고 ready 아님) */
function E_notReady_(room) {
  var out = [], i, p;
  for (i = 0; i < (room.players || []).length; i++) {
    p = room.players[i];
    if (!E_validBoard_(room, p.board) || !p.ready) out.push(p.name);
  }
  return out;
}

/* 순위 목록: 등수 오른 순서 → 빙고 줄 많은 순 */
function E_rankList_(room) {
  var cm = E_calledMap_(room), out = [], i, p;
  for (i = 0; i < (room.players || []).length; i++) {
    p = room.players[i];
    if (!E_validBoard_(room, p.board)) continue;
    out.push({
      name: p.name,
      rank: Number(p.rank) || 0,
      lines: E_lines_(p.board, room.size, cm).count,
      finishLines: Number(p.finishLines) || 0,
      finishedAt: Number(p.finishedAt) || 0
    });
  }
  out.sort(function (a, b) {
    if (a.rank && b.rank) return a.rank - b.rank;
    if (a.rank) return -1;
    if (b.rank) return 1;
    if (b.lines !== a.lines) return b.lines - a.lines;
    return a.name < b.name ? -1 : 1;
  });
  return out;
}

function E_host_(room, p) {
  return !!room && !!p && String(p.hostToken || '') !== '' && String(p.hostToken) === String(room.hostToken);
}

function E_start_(room) {
  var act = E_activeIdx_(room), i;
  if (act.length < 2) throw new Error('빙고판을 만든 사람이 2명 이상이어야 시작할 수 있습니다.');
  /* 전원 board 완료 + ready === true 가 아니면 절대 시작하지 않는다 (자동 시작·방장 시작 모두) */
  if (!E_readyToStart_(room)) {
    var wait = E_notReady_(room);
    throw new Error('전원이 빙고판을 만들고 준비를 마쳐야 시작할 수 있습니다. 아직 준비 전: ' + wait.join(', '));
  }
  room.phase = 'playing';
  room.called = [];
  room.turn = act[0];
  room.startedAt = E_now_();
  room.endedAt = 0;
  room.endReason = '';
  for (i = 0; i < room.players.length; i++) {
    room.players[i].rank = 0;
    room.players[i].finishedAt = 0;
    room.players[i].finishLines = 0;
    room.players[i].finishedBy = '';
    room.players[i].lastPlace = false;
  }
  return room;
}

function E_end_(room, why) {
  if (room.phase === 'ended') return room;
  room.phase = 'ended';
  room.endedAt = E_now_();
  room.endReason = E_str_(why);
  return room;
}

/* 직전 판 순위대로 참가자 순서를 바꾼다.
   rank > 0 인 참가자를 1등 → 2등 → … → 꼴찌 순으로 앞에 두고,
   순위가 없는 참가자(미참여 💤 또는 rank 0)는 원래 순서 그대로 뒤에 둔다.
   다음 판은 이 room.players 순서대로 차례가 돌아간다. */
function E_orderByRank_(room) {
  var list = room.players || [], ranked = [], rest = [], i, p;
  for (i = 0; i < list.length; i++) {
    p = list[i];
    if (Number(p.rank) > 0) ranked.push({ p: p, i: i, rank: Number(p.rank) });
    else rest.push(p);
  }
  ranked.sort(function (a, b) {
    if (a.rank !== b.rank) return a.rank - b.rank;
    return a.i - b.i;
  });
  var out = [];
  for (i = 0; i < ranked.length; i++) out.push(ranked[i].p);
  for (i = 0; i < rest.length; i++) out.push(rest[i]);
  room.players = out;
}

function E_again_(room) {
  var act = E_activeIdx_(room), i, p, active = [];
  if (act.length < 2) throw new Error('다시 하려면 빙고판을 가진 참가자가 2명 이상이어야 합니다.');
  for (i = 0; i < act.length; i++) active.push(room.players[act[i]]);

  /* 한 판 더: 다음 판 차례가 직전 판 1등 → 2등 → … → 꼴찌 순으로 돌아가게 참가자 순서를 맞춘다. */
  E_orderByRank_(room);

  for (i = 0; i < room.players.length; i++) {
    p = room.players[i];
    if (active.indexOf(p) >= 0) {
      p.board = E_autoBoard_(room);
      p.ready = true;
      p.hasBoard = true;
    } else {
      p.board = [];
      p.ready = false;
      p.hasBoard = false;
    }
    p.rank = 0;
    p.finishedAt = 0;
    p.finishLines = 0;
    p.finishedBy = '';
    p.lastPlace = false;
  }
  room.round = (Number(room.round) || 1) + 1;
  room.called = [];
  room.phase = 'playing';
  act = E_activeIdx_(room);
  room.turn = act.length ? act[0] : -1;   /* 직전 판 1등(첫 번째 활성 참가자)부터 */
  room.startedAt = E_now_();
  room.endedAt = 0;
  room.endReason = '';
  return room;
}

function E_call_(room, item, byName, byHost) {
  var v = E_str_(item).trim(), pool, cm, act, i, p, info, caller;
  if (room.phase !== 'playing') throw new Error('지금은 부를 수 없습니다.');
  /* 이미 완주(rank > 0)한 참가자는 자기 차례로 부를 수 없다.
     방장이 전체 호출판에서 대신 부르는 경우(byHost)만 예외로 둔다. */
  caller = E_find_(room, E_str_(byName));
  if (!byHost && caller && Number(caller.rank) > 0) {
    throw new Error('이미 ' + Number(caller.rank) + '등으로 완주한 참가자는 부를 수 없습니다. 다른 분들의 차례를 기다려 주세요.');
  }
  pool = E_pool_(room);
  if (pool.indexOf(v) < 0) throw new Error('이 방에 없는 숫자/단어입니다.');
  if (E_calledMap_(room)[v]) throw new Error('이미 부른 숫자/단어입니다.');
  room.called = room.called || [];
  room.called.push(v);
  cm = E_calledMap_(room);
  act = E_activeIdx_(room);
  for (i = 0; i < act.length; i++) {
    p = room.players[act[i]];
    if (Number(p.rank) > 0) continue;
    info = E_lines_(p.board, room.size, cm);
    if (info.count >= Number(room.target || 1)) {
      p.rank = E_ranked_(room) + 1;
      p.finishedAt = E_now_();
      p.finishLines = info.count;
      p.finishedBy = E_str_(byName);
    }
  }
  E_nextTurn_(room, room.turn);
  var left = E_unranked_(room);
  if (!left.length) {
    /* 전원 목표 달성 (마지막 여러 명이 같은 호출로 동시에 달성한 경우 포함) */
    E_end_(room, 'all');
  } else if (left.length === 1) {
    /* 마지막 한 명만 남으면 그 사람을 마지막 순위(꼴찌)로 확정하고 바로 게임을 끝낸다.
       (2인전 1명 완주, 3·4인전에서 나머지 전원 완주 모두 여기서 종료) */
    p = room.players[left[0]];
    p.rank = E_ranked_(room) + 1;
    p.finishedAt = 0;
    p.finishLines = E_lines_(p.board, room.size, cm).count;
    p.finishedBy = '';
    p.lastPlace = true;
    E_end_(room, 'done');
  } else if (room.called.length >= pool.length) {
    E_end_(room, 'pool');
  }
  return { called: v };
}

function E_create_(opts) {
  var o = opts || {};
  var size = Math.floor(Number(o.size) || 5);
  if (E_SIZES.indexOf(size) < 0) throw new Error('판 크기는 3×3 ~ 8×8 중에서 고를 수 있습니다.');
  var cells = size * size;
  var target = Math.floor(Number(o.target) || 1);
  if (target < 1) target = 1;
  if (target > 5) target = 5;
  var mode = o.mode === 'word' ? 'word' : 'number';
  var maxNum = Math.floor(Number(o.maxNum) || E_maxNum_(size));
  if (maxNum > 999) maxNum = 999;
  if (maxNum < cells) throw new Error('최대 숫자는 판 칸 수(' + cells + ') 이상이어야 합니다.');
  var names = E_names_(o.players);
  if (names.length < 2) throw new Error('참가자 이름을 2명 이상 넣어 주세요.');
  if (names.length > 40) throw new Error('참가자는 40명까지 됩니다.');
  var words = [];
  if (mode === 'word') {
    words = E_names_(o.words);
    if (words.length < cells) throw new Error('단어는 ' + cells + '개 이상 필요합니다 (지금 ' + words.length + '개)');
  }
  var now = E_now_(), players = [], i;
  for (i = 0; i < names.length; i++) {
    players.push({ name: names[i], board: [], ready: false, rank: 0, finishedAt: 0, finishLines: 0 });
  }
  return {
    id: E_str_(o.id || E_roomId_()).toUpperCase(),
    name: E_str_(o.name).trim().slice(0, 40) || '빙고 방',
    size: size,
    target: target,
    mode: mode,
    maxNum: mode === 'number' ? maxNum : cells,
    words: mode === 'word' ? words : [],
    players: players,
    phase: 'lobby',
    called: [],
    round: 1,
    rev: 0,
    turn: -1,
    autoStart: o.autoStart === false ? false : true,
    hostToken: E_str_(o.hostToken || E_token_()),
    createdAt: now,
    updatedAt: now,
    loggedRound: 0
  };
}

/* 방 상태를 바꾸는 동작 (IO 없이 room 만 고친다) */
function E_act_(room, action, p, as) {
  var i, pl, act;
  p = p || {};

  if (action === 'saveBoard' || action === 'ready') {
    pl = E_find_(room, p.name);
    if (!pl) throw new Error('참가자 목록에 없는 이름입니다.');
    if (action === 'saveBoard') {
      if (room.phase !== 'lobby') throw new Error('빙고판은 게임 시작 전에만 만들 수 있습니다.');
      var board = E_board_(p.board);
      if (!board.length) throw new Error('빙고칸을 모두 채워 주세요.');
      if (!E_validBoard_(room, board)) throw new Error('빙고판을 확인해 주세요. 칸이 겹치거나 비었습니다.');
      pl.board = board;
    }
    if (p.ready === true || p.ready === false) pl.ready = p.ready;
    else if (action === 'ready') pl.ready = true;
    /* 참가자 전원이 준비를 마치면 자동 시작 (아직 안 만든 사람이 있으면 기다린다) */
    if (room.autoStart && E_readyToStart_(room)) E_start_(room);
    return room;
  }

  if (action === 'start') {
    if (!E_host_(room, p)) throw new Error('방장만 시작할 수 있습니다.');
    if (room.phase !== 'lobby') throw new Error('이미 시작한 방입니다.');
    /* 전원 준비 완료 전에는 방장도 시작할 수 없다 (자동 시작과 같은 조건) */
    if (!E_readyToStart_(room)) {
      var waitNames = E_notReady_(room);
      if (waitNames.length) throw new Error('전원이 준비되어야 시작할 수 있습니다. 아직 준비 전: ' + waitNames.join(', '));
    }
    return E_start_(room);
  }

  if (action === 'call') {
    var who = E_str_(p.name);
    var isHost = E_host_(room, p);
    var callerP = E_find_(room, who);
    if (room.phase !== 'playing') throw new Error('게임이 진행 중일 때만 부를 수 있습니다.');
    /* 참가자 본인이 부를 때는 완주(rank > 0)한 사람을 거부한다.
       방장(hostToken)이 전체 호출판에서 대신 부르는 것은 허용. */
    if (!isHost && callerP && Number(callerP.rank) > 0) {
      throw new Error('이미 ' + Number(callerP.rank) + '등으로 완주한 참가자는 부를 수 없습니다. 다른 분들의 차례를 기다려 주세요.');
    }
    /* 완주자에게 남아 있던 차례(구버전에서 넘어온 상태)를 다음 미완주자로 바로잡는다 */
    E_fixTurn_(room);
    if (!isHost) {
      if (!callerP) throw new Error('참가자를 찾을 수 없습니다.');
      act = E_activeIdx_(room);
      if (room.turn !== E_findIdx_(room, who)) throw new Error('지금은 내 차례가 아닙니다.');
      if (act.indexOf(room.turn) < 0) throw new Error('지금은 부를 차례가 없습니다.');
    }
    return E_call_(room, p.item, who || '방장', isHost) || room;
  }

  if (action === 'end') {
    if (!E_host_(room, p)) throw new Error('방장만 끝낼 수 있습니다.');
    if (room.phase !== 'playing') throw new Error('진행 중인 게임이 없습니다.');
    return E_end_(room, 'host');
  }

  if (action === 'again') {
    if (!E_host_(room, p)) throw new Error('방장만 새 판을 시작할 수 있습니다.');
    if (room.phase !== 'ended') throw new Error('게임이 끝난 뒤에 시작할 수 있습니다.');
    return E_again_(room);
  }

  if (action === 'addPlayer') {
    if (!E_host_(room, p)) throw new Error('방장만 참가자를 추가할 수 있습니다.');
    if (room.phase !== 'lobby') throw new Error('참가자는 시작 전에만 추가할 수 있습니다.');
    var add = E_names_(p.name);
    if (!add.length) throw new Error('추가할 이름을 넣어 주세요.');
    if (add.length > 1) throw new Error('한 번에 한 명씩 추가해 주세요.');
    if (E_find_(room, add[0])) throw new Error('이미 있는 이름입니다.');
    if (room.players.length >= 40) throw new Error('참가자는 40명까지 됩니다.');
    room.players.push({ name: add[0], board: [], ready: false, rank: 0, finishedAt: 0, finishLines: 0 });
    return room;
  }

  if (action === 'removePlayer') {
    if (!E_host_(room, p)) throw new Error('방장만 참가자를 뺄 수 있습니다.');
    if (room.phase !== 'lobby') throw new Error('참가자는 시작 전에만 뺄 수 있습니다.');
    i = E_findIdx_(room, p.name);
    if (i < 0) throw new Error('그런 참가자가 없습니다.');
    room.players.splice(i, 1);
    /* 뺀 뒤 남은 사람이 전원 준비 완료면 자동 시작 */
    if (room.autoStart && room.phase === 'lobby' && E_readyToStart_(room)) E_start_(room);
    return room;
  }

  if (action === 'autoStart') {
    if (!E_host_(room, p)) throw new Error('방장만 바꿀 수 있습니다.');
    room.autoStart = !(p.autoStart === false || p.autoStart === 'false');
    if (room.autoStart && room.phase === 'lobby' && E_readyToStart_(room)) E_start_(room);
    return room;
  }

  throw new Error('알 수 없는 요청입니다: ' + action);
}

/* io: {load(roomId), save(room), log(room), withRoom(roomId, as, fn)} */
function E_route_(io, p) {
  var src = p || {};
  var action = E_str_(src.action);
  var as = E_str_(src.as || src.name);
  var id, room, tries;

  if (!action) throw new Error('요청이 비어 있습니다.');

  if (action === 'create') {
    /* 클라이언트가 방 코드를 보내 오면 그대로 쓴다(전송이 한 번 더 일어나도 같은 방). */
    id = E_str_(src.id || '').toUpperCase();
    if (!id || io.load(id)) {
      id = '';
      for (tries = 0; tries < 40; tries++) {
        id = E_roomId_();
        if (!io.load(id)) break;
      }
    }
    room = E_create_(E_merge_(src, { id: id }));
    io.save(room);
    return { roomId: room.id, hostToken: room.hostToken, room: E_view_(room, as) };
  }

  if (action === 'get' || action === 'peek') {
    room = io.load(src.room);
    if (!room) throw new Error('NO_ROOM');
    if (action === 'get' && src.rev !== undefined && src.rev !== null && src.rev !== '' &&
      Number(src.rev) === Number(room.rev)) {
      return { rev: Number(room.rev) || 0, unchanged: true, me: E_meOnly_(room, src.as) };
    }
    return E_view_(room, as);
  }

  id = E_str_(src.room).toUpperCase();
  if (!id) throw new Error('방 코드가 없습니다.');
  return io.withRoom(id, as, function (r) { E_act_(r, action, src, as); });
}

/* rev 가 같아도 '내 이름' 응답은 보내 준다 (이름 선택 화면 갱신용) */
function E_meOnly_(room, asName) {
  var n = E_str_(asName), i;
  if (!n) return null;
  for (i = 0; i < (room.players || []).length; i++) {
    if (room.players[i].name === n) return { name: n };
  }
  return null;
}

/* 클라이언트로 보낼 화면용 상태 */
function E_view_(room, asName) {
  var cm = E_calledMap_(room);
  var players = [], me = null, i, p, info, has, ranked;
  var turn = E_viewTurn_(room);
  var size = room.size;

  for (i = 0; i < room.players.length; i++) {
    p = room.players[i];
    has = E_validBoard_(room, p.board);
    info = has ? E_lines_(p.board, size, cm) : { count: 0, marks: [], inLine: [] };
    ranked = Number(p.rank) > 0;
    players.push({
      name: p.name,
      ready: !!p.ready,
      hasBoard: has && p.hasBoard !== false,
      lines: info.count,
      rank: Number(p.rank) || 0,
      lastPlace: !!p.lastPlace,
      isTurn: turn === i && !ranked
    });
    if (p.name === E_str_(asName)) {
      me = {
        name: p.name,
        ready: !!p.ready,
        hasBoard: has,
        lines: info.count,
        rank: Number(p.rank) || 0,
        board: p.board || [],
        marks: info.marks,
        inLine: info.inLine,
        isTurn: turn === i && !ranked,
        canCall: room.phase === 'playing' && turn === i && !ranked
      };
    }
  }

  return {
    id: room.id,
    name: room.name,
    size: size,
    target: Number(room.target) || 1,
    mode: room.mode,
    maxNum: Number(room.maxNum) || E_maxNum_(size),
    words: room.words || [],
    poolSize: E_pool_(room).length,
    phase: room.phase,
    round: Number(room.round) || 1,
    rev: Number(room.rev) || 0,
    againOrder: true,   /* 이 엔진은 한 판 더 할 때 직전 판 순위대로 차례를 정렬한다 (구버전 서버에는 없음) */
    autoStart: room.autoStart !== false,
    turn: turn,
    turnName: turn >= 0 && room.players[turn] ? room.players[turn].name : '',
    called: room.called || [],
    players: players,
    me: me,
    startedAt: Number(room.startedAt) || 0,
    endedAt: Number(room.endedAt) || 0,
    endReason: E_str_(room.endReason),
    serverNow: E_now_()
  };
}


/* ===== 웹 앱 진입점 ===== */
function doGet(e) {
  var p = (e && e.parameter) || {};
  var cb = p.callback || '';
  try {
    var out = E_str_(p.action || 'ping') === 'ping' ? ping_() : E_route_(io_(), p);
    return respond_(out, cb);
  } catch (err) {
    return respond_({ __error: msg_(err) }, cb);
  }
}

function doPost(e) {
  var body = {};
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    body = {};
  }
  try {
    var out = E_str_(body.action || 'ping') === 'ping' ? ping_() : E_route_(io_(), body);
    return respond_(out, '');
  } catch (err) {
    return respond_({ __error: msg_(err) }, '');
  }
}

function msg_(err) {
  if (err && err.message) return String(err.message);
  return String(err || 'ERROR');
}

function respond_(data, callback) {
  var err = data && data.__error ? String(data.__error) : '';
  if (data && data.__error) delete data.__error;
  var payload = err ? { ok: false, error: err } : { ok: true, data: data || {} };
  var json = JSON.stringify(payload);
  if (callback) {
    return ContentService.createTextOutput(callback + '(' + json + ');')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(json).setMimeType(ContentService.MimeType.JSON);
}

function ping_() {
  var ss = ss_();
  var sh = roomsSheet_();
  return {
    app: '멀티 빙고 게임',
    spreadsheet: ss.getName(),
    url: ss.getUrl(),
    rooms: Math.max(0, sh.getLastRow() - 1),
    time: new Date().toISOString()
  };
}

/* ===== 저장소 연결 (엔진이 쓰는 IO) ===== */
function io_() {
  return {
    load: loadRoom_,
    save: saveRoom_,
    log: logRound_,
    withRoom: withRoom_
  };
}

function withRoom_(roomId, as, fn) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var room = loadRoom_(roomId);
    if (!room) throw new Error('NO_ROOM');
    fn(room);
    if (room.phase === 'ended' && Number(room.loggedRound || 0) !== Number(room.round || 1)) {
      try { logRound_(room); } catch (e) { /* 기록 실패가 게임을 막지 않게 */ }
    }
    room.rev = (Number(room.rev) || 0) + 1;
    room.updatedAt = new Date().getTime();
    saveRoom_(room);
    return E_view_(room, as);
  } finally {
    lock.releaseLock();
  }
}

/* ===== 시트 ===== */
function ss_() {
  var props = PropertiesService.getScriptProperties();
  var ids = [String(props.getProperty('SHEET_ID') || ''), String(SHEET_ID || '')];
  for (var i = 0; i < ids.length; i++) {
    if (!ids[i]) continue;
    try {
      var found = SpreadsheetApp.openById(ids[i]);
      if (props.getProperty('SHEET_ID') !== ids[i]) props.setProperty('SHEET_ID', ids[i]);
      return found;
    } catch (e) { /* 다음 후보 */ }
  }
  var ss = SpreadsheetApp.create(DB_NAME);
  props.setProperty('SHEET_ID', ss.getId());
  return ss;
}

function tab_(name, heads, widths) {
  var ss = ss_();
  var sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, heads.length).setValues([heads]).setFontWeight('bold');
    sh.setFrozenRows(1);
    for (var i = 0; i < heads.length; i++) {
      if (widths && widths[i]) sh.setColumnWidth(i + 1, widths[i]);
    }
  }
  return sh;
}

function roomsSheet_() {
  return tab_(T_ROOMS, ROOM_HEAD, [90, 180, 80, 60, 60, 60, 160, 160, 420]);
}

function roundsSheet_() {
  return tab_(T_ROUNDS, ROUND_HEAD, [90, 180, 60, 70, 60, 60, 120, 160, 420]);
}

function cacheKey_(roomId) {
  return 'bingo_room_' + String(roomId).toUpperCase();
}

function loadRoom_(roomId) {
  var id = String(roomId || '').trim().toUpperCase();
  if (!id) return null;
  var cache = null;
  try { cache = CacheService.getScriptCache(); } catch (e) { cache = null; }
  if (cache) {
    var hit = cache.get(cacheKey_(id));
    if (hit) {
      try { return JSON.parse(hit); } catch (e) { /* 캐시가 깨졌으면 시트에서 */ }
    }
  }
  var sh = roomsSheet_();
  var last = sh.getLastRow();
  if (last < 2) return null;
  var vals = sh.getRange(2, 1, last - 1, ROOM_HEAD.length).getValues();
  for (var i = 0; i < vals.length; i++) {
    if (String(vals[i][0] || '').toUpperCase() !== id) continue;
    var room = null;
    try { room = JSON.parse(String(vals[i][8] || '{}')); } catch (e) { room = null; }
    if (!room || !room.id) return null;
    if (cache) {
      try { cache.put(cacheKey_(id), JSON.stringify(room), CACHE_TTL); } catch (e) { }
    }
    return room;
  }
  return null;
}

function saveRoom_(room) {
  var sh = roomsSheet_();
  var json = JSON.stringify(room);
  if (json.length > MAX_SERIALIZED) {
    throw new Error('방 정보가 너무 큽니다. 참가자 수나 판 크기를 줄여 주세요.');
  }
  var row = findRoomRow_(sh, room.id);
  var values = [
    room.id,
    room.name,
    room.phase,
    Number(room.rev) || 0,
    (room.players || []).length,
    room.size + 'x' + room.size,
    new Date(Number(room.createdAt) || Date.now()),
    new Date(),
    json
  ];
  if (row > 0) sh.getRange(row, 1, 1, ROOM_HEAD.length).setValues([values]);
  else sh.appendRow(values);
  try { CacheService.getScriptCache().put(cacheKey_(room.id), json, CACHE_TTL); } catch (e) { }
  return room;
}

function findRoomRow_(sh, roomId) {
  var last = sh.getLastRow();
  if (last < 2) return 0;
  var ids = sh.getRange(2, 1, last - 1, 1).getValues();
  for (var i = 0; i < ids.length; i++) {
    if (String(ids[i][0] || '').toUpperCase() === String(roomId).toUpperCase()) return i + 2;
  }
  return 0;
}

/* 게임이 끝난 판을 Rounds 탭에 한 줄 남긴다 */
function logRound_(room) {
  var list = E_rankList_(room);
  var parts = [], i;
  for (i = 0; i < list.length; i++) {
    parts.push((i + 1) + ')' + list[i].name + ' ' + list[i].lines + '줄');
  }
  roundsSheet_().appendRow([
    room.id,
    room.name,
    Number(room.round) || 1,
    room.size + 'x' + room.size,
    Number(room.target) || 1,
    (room.players || []).length,
    list.length ? list[0].name : '',
    new Date(),
    parts.join(' / ')
  ]);
  room.loggedRound = Number(room.round) || 1;
}

/* ===== 최초 준비 (에디터에서 한 번 실행) ===== */
function setup() {
  var ss = ss_();
  try {
    ss.setSpreadsheetTimeZone(Session.getScriptTimeZone());
    ss.setSpreadsheetLocale('ko_KR');
  } catch (e) { }
  var rooms = roomsSheet_();
  var rounds = roundsSheet_();
  try {
    var sheets = ss.getSheets();
    if (sheets.length > 1) {
      for (var i = 0; i < sheets.length; i++) {
        var nm = sheets[i].getName();
        if (/^(시트|Sheet)\d*$/.test(nm) && sheets[i].getLastRow() === 0) ss.deleteSheet(sheets[i]);
      }
    }
  } catch (e) { }
  Logger.log('시트: ' + ss.getName() + ' / ' + ss.getUrl());
  Logger.log('탭: ' + rooms.getName() + ', ' + rounds.getName());
  Logger.log('이제 [배포] → [새 배포] → 웹 앱(액세스: 모든 사용자)으로 배포하고 주소를 앱 설정에 넣어 주세요.');
  return { spreadsheetUrl: ss.getUrl(), sheetId: ss.getId() };
}

/* 3일 넘게 안 쓴 방 정리 (필요할 때 직접 실행) */
function cleanupOldRooms() {
  var sh = roomsSheet_();
  var last = sh.getLastRow();
  if (last < 2) return 0;
  var vals = sh.getRange(2, 1, last - 1, ROOM_HEAD.length).getValues();
  var limit = Date.now() - 3 * 24 * 60 * 60 * 1000;
  var removed = 0;
  for (var i = vals.length - 1; i >= 0; i--) {
    var json = String(vals[i][8] || '{}');
    var room = null;
    try { room = JSON.parse(json); } catch (e) { room = null; }
    var at = room ? Number(room.updatedAt) || 0 : 0;
    if (!at || at < limit) {
      sh.deleteRow(i + 2);
      removed++;
      try { CacheService.getScriptCache().remove(cacheKey_(String(vals[i][0]))); } catch (e) { }
    }
  }
  return removed;
}
