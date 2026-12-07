'use strict';
/* desk-rollback-compat.test.cjs — 回滚兼容性实测（D 组第四棒任务 1）。
 * 问题：新版装上后 live 库已从 v3 迁到 v5（含策略库/决定卡/复盘表），若要退回 2.0.7，
 * 旧版代码能否在这份库上照常启动与工作。
 * 做法（参考 tests/desk-legacy-db.test.cjs）：
 *   快照拷贝 → 先用「新版 main.js」boot（迁移 v3→5 + 策略种子）→ 再用「rollback/2.0.7 的
 *   main.js + market.js + desk-core.js」对同一份库 boot 并走旧版页面通道/工具面。
 * 断言三问：① 旧版启动不报错、不降级（user_version 保持 5，迁移只前进）；
 *           ② 旧版 refresh / ingest_batch / list_updates / notes.list 正常；
 *           ③ 新增表与列（strategies/strategy_versions/backtest_runs/decisions/journal_*）
 *              不影响旧版读写（旧版数据计数前后一致，新表内容不被触碰）。
 * 隐私：副本含私人日记，断言与输出只写计数，不输出正文。
 * 快照来源：DESK_LEGACY_DB 环境变量，或 Lead 的 /tmp/desk-legacy-copy.SePBTM/desk.sqlite；
 * 都没有则 SKIP。 */
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const NEW_DIR = ROOT;
const OLD_DIR = path.join(ROOT, '..', 'rollback', '2.0.7');
const SNAPSHOT_CANDIDATES = [process.env.DESK_LEGACY_DB, '/tmp/desk-legacy-copy.SePBTM/desk.sqlite'].filter(Boolean);
const snapshot = SNAPSHOT_CANDIDATES.find(p => fs.existsSync(p));

if (!fs.existsSync(path.join(OLD_DIR, 'main.js'))) {
  console.log('SKIP: rollback/2.0.7 目录不存在（未解包旧版）');
  process.exit(0);
}
if (!snapshot) {
  console.log('SKIP: 没有可用旧库快照（设 DESK_LEGACY_DB 或放置 /tmp/desk-legacy-copy.SePBTM/desk.sqlite）');
  process.exit(0);
}

/* ---- vm 假宿主：参考 desk-legacy-db.test.cjs，但 main.js 与全局模块来自指定源目录。
 * nodeHandler 可注入：默认失败（回归不取行情）；旧版 refresh 用例换成 fixture 实现。 ---- */
function buildHarness(srcDir, dbConn, { newModules, nodeHandler } = {}) {
  let nodeImpl = nodeHandler || (async () => ({ ok: false, message: '兼容回归不取行情' }));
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
          if (step.toVersion <= current) continue;      // 只前进，永不降级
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
    node: { request: req => nodeImpl(req) },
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
    DeskMarket: require(path.join(srcDir, 'market.js')),
    DeskCore: require(path.join(srcDir, 'desk-core.js')),
    fetch: async url => { if (url === '/kv') return { ok: true, json: async () => ({}) }; return { ok: false }; },
    cindy: fakeCindy
  };
  if (newModules) {
    /* 新版 main.js 引用的功能模块（旧版没有这些引用，不注入） */
    context.DeskJournal = require(path.join(NEW_DIR, 'desk-journal.js'));
    context.DeskStrategy = require(path.join(NEW_DIR, 'desk-strategy.js'));
    context.DeskSeeds = require(path.join(NEW_DIR, 'desk-seeds.js'));
  }
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(srcDir, 'main.js'), 'utf8'), context);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  async function pageRequest(action, payload) {
    const id = 'p' + posted.length + 1 + '-' + Math.random().toString(36).slice(2, 8);
    const bc = bcInstances.at(-1);
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const timer = setInterval(() => {
        const hit = posted.find(m => m.type === 'desk-response' && m.id === id);
        if (hit) { clearInterval(timer); hit.ok ? resolve(hit.result) : reject(new Error(hit.error)); }
        else if (Date.now() - started > 30000) { clearInterval(timer); reject(new Error(action + ' 页面请求超时')); }
      }, 5);
      bc.onmessage({ data: { type: 'desk-request', id, action, ...(payload || {}) } });
    });
  }
  async function toolCall(tool, args) {
    const callId = 'c' + (sentResults.length + 1);
    await hostHandler({ type: 'tool-call', tool, args, callId });
    const r = sentResults.find(m => m.callId === callId);
    if (!r) throw new Error(tool + ' 未交卷');
    if (!r.ok) throw new Error(r.message);
    if (r.result && r.result.ok === false) throw Object.assign(new Error(r.result.message), { errorCode: r.result.errorCode });
    return r.result;
  }
  return { pageRequest, toolCall, db: dbConn, sleep, setNode: fn => { nodeImpl = fn; } };
}

(async () => {
  /* 副本的再一份拷贝：快照保持原样 */
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-rollback-'));
  const workDb = path.join(tmp, 'desk.sqlite');
  fs.copyFileSync(snapshot, workDb);
  const db = new DatabaseSync(workDb);
  const c = sql => db.prepare(sql).get().c;
  const baseline = {
    user_version: db.prepare('PRAGMA user_version').get().user_version,
    messages: c('SELECT COUNT(*) c FROM messages'),
    notes: c('SELECT COUNT(*) c FROM notes'),
    notes_active: c("SELECT COUNT(*) c FROM notes WHERE status='active'"),
    note_versions: c('SELECT COUNT(*) c FROM note_versions')
  };

  /* ---- 阶段 A：新版 boot（迁移 v3→5 + 策略种子） ---- */
  const newH = buildHarness(NEW_DIR, db, { newModules: true });
  const bootStarted = Date.now();
  for (;;) {
    try { if (db.prepare('SELECT COUNT(*) c FROM strategies').get().c >= 8) break; } catch (_) {}
    if (Date.now() - bootStarted > 20000) throw new Error('新版 boot 超时');
    await newH.sleep(20);
  }
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 5, '新版迁移后 user_version=5');
  assert.equal(c('SELECT COUNT(*) c FROM strategies'), 8, '策略种子 8 条');

  /* ---- 阶段 B：旧版 2.0.7 对同一份（已 v5）库 boot ---- */
  const oldH = buildHarness(OLD_DIR, db);
  await oldH.sleep(150);

  /* ① 旧版启动：不报错、不降级 */
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 5, '① 旧版 boot 后 user_version 仍是 5（迁移只前进，不降级）');

  /* ③ 旧版读面不受新表影响：notes.list（旧版默认只回 active）条数与 active 基线一致 */
  const oldNotes = await oldH.pageRequest('notes.list', {});
  assert.equal(oldNotes.notes.length, baseline.notes_active, '② notes.list 正常且 active 条数与基线一致');

  /* ② 旧版 ingest_batch：写一条 → list_updates 可见 */
  const receipt = await oldH.toolCall('ingest_batch', { batch: { batch_id: 'rollback-compat-1', kind: 'manual', items: [{ logical_id: 'rb-compat-1', kind: 'event', category: 'fact', title: '回滚兼容验证事件' }] } });
  assert.equal(receipt.ok, true, '② 旧版 ingest_batch 正常');
  assert.equal(receipt.written, 1);
  const updates = await oldH.pageRequest('messages', { query: {} });
  assert.ok(updates.messages.some(m => m.logical_id === 'rb-compat-1'), '② 旧版 list_updates 正常可见新入库');

  /* ② 旧版 refresh：换成可用行情 fixture（与 main-harness 同形），走通取数→入库→运行记录 */
  const sessions = [];
  { const d = new Date('2026-11-27T00:00:00Z'); while (sessions.length < 760) { const day = d.getUTCDay(); if (day !== 0 && day !== 6) sessions.unshift(d.toISOString().slice(0, 10)); d.setUTCDate(d.getUTCDate() - 1); } }
  const barsQuote = (symbol, label, baseClose) => ({
    symbol, label, kind: 'market', currency: 'USD', provider: 'Alpaca SIP',
    sourceUrl: 'https://docs.alpaca.markets/reference/stockbars', freshnessNote: 'fixture',
    raw: sessions.map((date, i) => ({ date, close: baseClose + i * 0.05, t: Date.parse(date + 'T21:00:00Z') / 1000 })),
    adjusted: sessions.map((date, i) => ({ date, value: baseClose + i * 0.05 - 1, t: Date.parse(date + 'T21:00:00Z') / 1000 }))
  });
  oldH.setNode(async req => {
    if (req.method === 'market.refresh') return { ok: true, result: { quotes: [barsQuote('SPY', '标普 500 · ETF代理', 100), barsQuote('JNK', '高收益债 ETF', 95)], feed: 'sip', provider: 'Alpaca SIP' } };
    if (req.method === 'market.indices') return { ok: true, result: { indices: [], macro: [], errors: [] } };
    return { ok: false, message: '未知方法 ' + req.method };
  });
  const refreshed = await oldH.pageRequest('refresh', {});
  assert.ok(refreshed && refreshed.fetchedAt, '② 旧版 refresh 正常（返回 fetchedAt）');
  const refreshRun = db.prepare("SELECT status, summary FROM runs WHERE task_key = 'market-refresh' ORDER BY started_at DESC LIMIT 1").get();
  assert.ok(refreshRun, '② 旧版 refresh 留运行记录');
  assert.equal(refreshRun.status, 'success', '② 旧版 refresh 运行记录为 success：' + (refreshRun.summary || '').slice(0, 60));

  /* ③ 新表与新列不被旧版触碰：内容与阶段 A 一致；旧版数据计数只因验证事件 +1 条消息 */
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 5, '③ 全程 user_version 保持 5');
  assert.equal(c('SELECT COUNT(*) c FROM strategies'), 8, '③ strategies 表 8 条未被触碰');
  assert.equal(c('SELECT COUNT(*) c FROM backtest_runs'), 0, '③ backtest_runs 未被触碰');
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name='journal_analyses'").get(), '③ journal_analyses 表仍在');
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name='decisions'").get(), '③ decisions 表仍在');
  assert.equal(c('SELECT COUNT(*) c FROM notes'), baseline.notes, '③ notes 条数不变');
  assert.equal(c('SELECT COUNT(*) c FROM note_versions'), baseline.note_versions, '③ note_versions 条数不变');
  assert.equal(c('SELECT COUNT(*) c FROM messages'), baseline.messages + 1, '③ messages 仅因验证事件 +1');

  console.log(`desk-rollback-compat.test.cjs PASS（快照 ${path.basename(snapshot)}；基线 v${baseline.user_version} messages=${baseline.messages} notes=${baseline.notes} → 新版迁 v5 → 旧版 2.0.7 正常工作）`);
  fs.rmSync(tmp, { recursive: true, force: true });
})().catch(e => { console.error(e && e.stack || e); process.exit(1); });
