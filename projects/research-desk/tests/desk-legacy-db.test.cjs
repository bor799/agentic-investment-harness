'use strict';
/* desk-legacy-db.test.cjs — 旧库副本回归：真实 main.js 在旧库副本上 boot 迁移。
 * 副本来源：环境变量 DESK_LEGACY_DB 指向只读快照；未设时尝试用
 * `sqlite3 -readonly <live 源> ".backup '<临时>/desk.sqlite'"` 生成副本；都拿不到就 SKIP。
 * 红线：live 源库永远不以可写方式打开；测试只碰「副本的再一份临时拷贝」。
 * 断言全部与基线数字无关（live 库每天被定时任务写入，写死数字必然漂移）：
 *   - 先读「迁移前的副本」各表计数作为本次基线，boot 后断言 messages/sources/series/
 *     observations/runs/tasks/batches 迁移前后完全不变；notes 与 note_versions 只多出
 *     测试自己写入的草稿行；各视图查询数量迁移前后一致；二次 boot 行数不变。
 *   - user_version 迁移后 ≥5（v3 副本走 v3→v5；已是 v5 的副本迁移为 no-op）。
 * 可选严格校验：DESK_LEGACY_DB 指向 2026-11-29 那份已知快照时，另设 DESK_LEGACY_STRICT=1
 * 会额外断言快照的固定基线数字（v3、153/141/5/12/51/35910/51/7/94）；默认不启用。
 * 回报只写计数，不输出日记正文。 */
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const LIVE_SRC = '/Users/murphy/Library/Application Support/Cindy/owners/887f64d1abd1c89cc781/libraries/_ns__local__murphy-research-desk/desk.sqlite';

function resolveSnapshot() {
  if (process.env.DESK_LEGACY_DB) {
    return fs.existsSync(process.env.DESK_LEGACY_DB) ? process.env.DESK_LEGACY_DB : null;
  }
  const fallback = path.join(os.tmpdir(), `desk-legacy-backup-${process.pid}-desk.sqlite`);
  const r = spawnSync('sqlite3', ['-readonly', LIVE_SRC, `.backup '${fallback}'`], { encoding: 'utf8', timeout: 30000 });
  return r.status === 0 && fs.existsSync(fallback) ? fallback : null;
}

const snapshot = resolveSnapshot();
if (!snapshot) {
  console.log('SKIP: 没有可用旧库副本（设 DESK_LEGACY_DB 指向只读快照，或确认 sqlite3 能只读备份 live 源）');
  process.exit(0);
}

/* 副本的再一份临时拷贝：迁移只发生在拷贝上，快照保持原样 */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-legacy-'));
const workDb = path.join(tmp, 'desk.sqlite');
fs.copyFileSync(snapshot, workDb);
const db = new DatabaseSync(workDb);

/* ---- 本次基线（boot 之前，同一拷贝）——只作为本轮迁移前后比对的参照 ---- */
const c = sql => db.prepare(sql).get().c;
const uv0 = db.prepare('PRAGMA user_version').get().user_version;
const base = {
  messages: c('SELECT COUNT(*) c FROM messages'),
  logical: c('SELECT COUNT(DISTINCT logical_id) c FROM messages'),
  notes: c('SELECT COUNT(*) c FROM notes'),
  notes_active: c("SELECT COUNT(*) c FROM notes WHERE status='active'"),
  note_versions: c('SELECT COUNT(*) c FROM note_versions'),
  series: c('SELECT COUNT(*) c FROM series'),
  observations: c('SELECT COUNT(*) c FROM observations'),
  runs: c('SELECT COUNT(*) c FROM runs'),
  tasks: c('SELECT COUNT(*) c FROM tasks'),
  batches: c('SELECT COUNT(*) c FROM batches'),
  sources: c('SELECT COUNT(*) c FROM sources'),
  opinions: c("SELECT COUNT(*) c FROM messages m JOIN (SELECT logical_id, MAX(version) v FROM messages GROUP BY logical_id) l ON m.logical_id=l.logical_id AND m.version=l.v WHERE m.kind='opinion'"),
  updates: c("SELECT COUNT(*) c FROM messages m JOIN (SELECT logical_id, MAX(version) v FROM messages GROUP BY logical_id) l ON m.logical_id=l.logical_id AND m.version=l.v WHERE m.kind IN ('event','fact')"),
  health: c("SELECT COUNT(*) c FROM messages m JOIN (SELECT logical_id, MAX(version) v FROM messages GROUP BY logical_id) l ON m.logical_id=l.logical_id AND m.version=l.v WHERE m.kind='health'"),
  weekly: c("SELECT COUNT(*) c FROM messages m JOIN (SELECT logical_id, MAX(version) v FROM messages GROUP BY logical_id) l ON m.logical_id=l.logical_id AND m.version=l.v WHERE EXISTS (SELECT 1 FROM json_each(m.topics_json) WHERE value='周报')"),
  ai_drafts: c("SELECT COUNT(*) c FROM note_versions WHERE origin='ai_draft'"),
  note_texts: db.prepare('SELECT id, text_original FROM notes ORDER BY id').all()
};
/* 可选严格校验：仅当明确指向 2026-11-29 已知快照（DESK_LEGACY_STRICT=1）时才比对固定数字。
 * live 库每天被定时任务写入，这些数字会漂移；默认路径一律用本次基线相对断言。 */
const STRICT = Boolean(process.env.DESK_LEGACY_DB) && process.env.DESK_LEGACY_STRICT === '1';
if (STRICT) {
  assert.equal(uv0, 3, '已知快照基线：user_version=3');
  assert.deepEqual([base.messages, base.logical, base.notes, base.note_versions, base.series, base.observations, base.runs, base.tasks, base.batches],
    [153, 141, 5, 12, 51, 35910, 51, 7, 94], '已知快照基线计数与 2026-11-29 交接一致');
}

/* ---- vm 假宿主构建：真实 main.js，指向给定 node:sqlite 连接 ---- */
function buildHarness(dbConn) {
  function execOne(sql, params) {
    const first = sql.trimStart().split(/\s+/)[0].toUpperCase();
    if (first === 'SELECT' || first === 'WITH') return { rows: dbConn.prepare(sql).all(...(params || [])) };
    const info = dbConn.prepare(sql).run(...(params || []));
    return { changes: info.changes };
  }
  const fakeLibrary = async req => {
    switch (req.op) {
      case 'open': case 'status': return { ok: true, state: 'ready' };
      case 'db.open': return { ok: true };
      case 'db.migrate': {
        const current = dbConn.prepare('PRAGMA user_version').get().user_version;
        for (const step of req.steps) {
          if (step.toVersion <= current) continue;
          for (const sql of step.sql) dbConn.exec(sql);
          dbConn.exec(`PRAGMA user_version = ${Number(step.toVersion)}`);
        }
        return { ok: true };
      }
      case 'db.exec': return { ok: true, ...execOne(req.sql, req.params) };
      case 'db.batch': {
        dbConn.exec('BEGIN');
        try { for (const s of req.statements) dbConn.prepare(s.sql).run(...(s.params || [])); dbConn.exec('COMMIT'); return { ok: true }; }
        catch (e) { dbConn.exec('ROLLBACK'); return { ok: false, message: e.message }; }
      }
      default: return { ok: false, errorCode: 'UNSUPPORTED', message: 'fake: ' + req.op };
    }
  };
  const posted = [];
  const bcInstances = [];
  class FakeBC { constructor() { this.onmessage = null; bcInstances.push(this); } postMessage(m) { posted.push(m); } }
  const sentResults = [];
  let hostHandler = null;
  const fakeCindy = {
    library: fakeLibrary,
    fetch: async () => ({ ok: false, status: 404, message: 'no fixture' }),
    node: { request: async () => ({ ok: false, message: 'legacy 回归不取行情' }) },
    tasks: undefined,
    send: async m => { sentResults.push(m); },
    onHostMessage: fn => { hostHandler = fn; }
  };
  const context = {
    console, Date, Math, JSON, Map, Set, Promise, Object, Array, Number, String, Boolean, Error, Intl,
    TextEncoder, crypto, queueMicrotask, setTimeout, clearTimeout,
    document: {
      head: { append(el) { queueMicrotask(() => el.onload && el.onload()); } },
      createElement: () => ({ src: '', onload: null, onerror: null }),
      querySelector: () => null,
      querySelectorAll: () => []
    },
    BroadcastChannel: FakeBC,
    DeskMarket: require('../market.js'),
    DeskCore: require('../desk-core.js'),
    DeskJournal: require('../desk-journal.js'),
    DeskStrategy: require('../desk-strategy.js'),
    /* desk-seeds.js 不走 module.exports，靠 globalThis.DeskSeeds 供宿主 script 标签取用；
     * require 的副作用就是把它挂到 Node 的 globalThis 上，这里取同一份。 */
    DeskSeeds: (require('../desk-seeds.js'), globalThis.DeskSeeds),
    fetch: async url => { if (url === '/kv') return { ok: true, json: async () => ({}) }; return { ok: false }; },
    cindy: fakeCindy
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8'), context);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const toolCall = (tool, args) => new Promise(async (resolve, reject) => {
    const callId = 'c' + (sentResults.length + 1);
    await hostHandler({ type: 'tool-call', tool, args, callId });
    const r = sentResults.find(m => m.callId === callId);
    if (!r) { reject(new Error(tool + ' 未交卷')); return; }
    r.ok ? resolve(r.result) : reject(new Error(r.message));
  });
  const pageRequest = (action, payload) => {
    const id = 'p' + (posted.length + 1);
    const bc = bcInstances.at(-1);
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const timer = setInterval(() => {
        const hit = posted.find(m => m.type === 'desk-response' && m.id === id);
        if (hit) { clearInterval(timer); hit.ok ? resolve(hit.result) : reject(new Error(hit.error)); }
        else if (Date.now() - started > 5000) { clearInterval(timer); reject(new Error(action + ' 页面请求超时')); }
      }, 5);
      bc.onmessage({ data: { type: 'desk-request', id, action, ...(payload || {}) } });
    });
  };
  return { context, sleep, toolCall, pageRequest };
}

/* 迁移不变形计数：这些表迁移前后必须完全一致（notes/note_versions 会被测试自己的草稿 +1，单列） */
const counts = conn => ({
  messages: conn.prepare('SELECT COUNT(*) c FROM messages').get().c,
  sources: conn.prepare('SELECT COUNT(*) c FROM sources').get().c,
  series: conn.prepare('SELECT COUNT(*) c FROM series').get().c,
  observations: conn.prepare('SELECT COUNT(*) c FROM observations').get().c,
  runs: conn.prepare('SELECT COUNT(*) c FROM runs').get().c,
  tasks: conn.prepare('SELECT COUNT(*) c FROM tasks').get().c,
  batches: conn.prepare('SELECT COUNT(*) c FROM batches').get().c,
  notes: conn.prepare('SELECT COUNT(*) c FROM notes').get().c,
  note_versions: conn.prepare('SELECT COUNT(*) c FROM note_versions').get().c,
  strategies: conn.prepare('SELECT COUNT(*) c FROM strategies').get().c
});
const INVARIANT = ['messages', 'sources', 'series', 'observations', 'runs', 'tasks', 'batches'];

(async () => {
  /* ============ 第一次 boot：迁移 + 种子 + 旧数据完整性 ============ */
  let h = buildHarness(db);
  await h.sleep(80);
  const ctx = await h.toolCall('get_desk_context', {});   // 先等 boot 完整结束（迁移 + journal schema + 策略种子）
  assert.equal(ctx.db_ready, true, 'getDeskContext 正常返回');
  const uv1 = db.prepare('PRAGMA user_version').get().user_version;
  assert.ok(uv1 >= 5, `迁移后 user_version=${uv1}（≥5）`);
  for (const table of ['journal_analyses', 'journal_reviews']) {
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table), '表已建：' + table);
  }
  const afterBoot1 = counts(db);
  /* 迁移不变形：数据表行数逐表完全一致 */
  for (const key of INVARIANT) {
    assert.equal(afterBoot1[key], base[key], `迁移不动 ${key}：${base[key]} → ${afterBoot1[key]}`);
  }
  assert.equal(afterBoot1.notes, base.notes, '迁移不动日记行数');
  assert.equal(afterBoot1.note_versions, base.note_versions, '迁移不动日记版本数');
  assert.deepEqual(db.prepare('SELECT id, text_original FROM notes ORDER BY id').all(), base.note_texts, '旧日记正文逐字未变');

  /* ---- 策略种子：种子 8 条起（旧库已被人补过策略时只多不少），版本标记与 desk-seeds 一致 ---- */
  const seeds = (require('../desk-seeds.js'), globalThis.DeskSeeds);  // desk-seeds.js 只挂 globalThis，不回 module.exports
  assert.ok(afterBoot1.strategies >= seeds.strategies.length,
    `策略 ≥ ${seeds.strategies.length}（实际 ${afterBoot1.strategies}）`);
  assert.equal(db.prepare("SELECT value FROM meta WHERE key='strategy_seeds_version'").get()?.value,
    String(seeds.version), 'meta.strategy_seeds_version=' + seeds.version);
  for (const spec of seeds.strategies) {
    assert.ok(db.prepare('SELECT id FROM strategies WHERE id = ?').get(spec.id), '策略在库：' + spec.id);
  }

  /* ---- 页面 notes.list + 消息视图计数（迁移前后一致）----
   * list_updates 默认 limit=50 会把涨过 50 条的视图截断（health 已到 54），
   * 计数类断言一律显式带 limit（messages 上限 200）；notes.list 默认 60，同理带满。 */
  const pageNotes = await h.pageRequest('notes.list', { query: { limit: 300 } });
  assert.equal(pageNotes.notes.length, base.notes_active, 'notes.list（active）数量与基线一致：' + base.notes_active);
  const viewCount = async query => (await h.toolCall('list_updates', { ...query, limit: 200 })).messages.length;
  assert.equal(await viewCount({ view: 'opinions' }), base.opinions, 'opinions 视图 ' + base.opinions);
  assert.equal(await viewCount({ view: 'updates' }), base.updates, 'updates 视图 ' + base.updates);
  assert.equal(await viewCount({ view: 'health' }), base.health, 'health 视图 ' + base.health);
  assert.equal(await viewCount({ topic: '周报' }), base.weekly, 'topic=周报 ' + base.weekly);

  /* ---- submit_note_draft：只追加 ai_draft 草稿，不覆盖原文 ---- */
  const draft = await h.toolCall('submit_note_draft', { text: 'AI 回归测试草稿（legacy 副本）：仅验证追加行为。', topics: ['回归'] });
  assert.equal(draft.ok, true, 'submit_note_draft 成功');
  const afterDraft = counts(db);
  assert.equal(afterDraft.notes, base.notes + 1, '新增 1 条 note（status=draft，不进 active）');
  assert.equal(db.prepare("SELECT COUNT(*) c FROM notes WHERE status='active'").get().c, base.notes_active, 'active 日记数不变');
  assert.equal(afterDraft.note_versions, base.note_versions + 1, '新增 1 条 note_version');
  assert.equal(db.prepare("SELECT COUNT(*) c FROM note_versions WHERE origin='ai_draft'").get().c,
    base.ai_drafts + 1, `新版本 origin=ai_draft（基线已有 ${base.ai_drafts} 条）`);
  assert.deepEqual(db.prepare('SELECT id, text_original FROM notes ORDER BY id').all().filter(n => n.id !== draft.note_id),
    base.note_texts, '原有日记正文仍逐字未变');

  /* ============ 第二次 boot：关闭重开同一库，新 vm 会话再跑一次 ============ */
  db.close();
  const db2 = new DatabaseSync(workDb);
  h = buildHarness(db2);
  await h.sleep(80);
  await h.toolCall('get_desk_context', {});
  const afterBoot2 = counts(db2);
  assert.deepEqual(afterBoot2, afterDraft, '第二次 boot 行数不变（种子不重复、迁移不重放）');
  assert.equal(db2.prepare("SELECT COUNT(*) c FROM meta WHERE key='strategy_seeds_version'").get().c, 1, '种子版本标记只有一行');
  assert.ok(db2.prepare('PRAGMA user_version').get().user_version >= 5, '二次 boot 仍 ≥v5');

  console.log(`PASS: 旧库副本回归（基线相对）— user_version ${uv0}→${uv1}；迁移不变形 messages ${afterBoot2.messages}/sources ${afterBoot2.sources}/series ${afterBoot2.series}/observations ${afterBoot2.observations}/runs ${afterBoot2.runs}/tasks ${afterBoot2.tasks}/batches ${afterBoot2.batches}（logical ${base.logical}）；notes ${base.notes}→${afterBoot2.notes}（active ${base.notes_active}）、note_versions ${base.note_versions}→${afterBoot2.note_versions}（仅测试草稿 +1/+1）；views opinions ${base.opinions}/updates ${base.updates}/health ${base.health}/周报 ${base.weekly}；strategies ${afterBoot2.strategies}≥${seeds.strategies.length}（seed 版本 ${seeds.version}）；二次 boot 行数不变${STRICT ? '；STRICT 已知快照数字校验通过' : ''}`);
  console.log('SNAPSHOT: ' + snapshot);
})().catch(e => {
  console.error('FAIL:', e.message, e.stack);
  process.exit(1);
});
