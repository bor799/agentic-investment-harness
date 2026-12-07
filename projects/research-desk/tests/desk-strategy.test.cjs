'use strict';
/* desk-strategy.test.cjs — 策略库模块（desk-strategy.js）单元 + 仿真宿主集成。
 * 仿真宿主：node:sqlite 支撑的 fake library（与 main-harness.test.cjs 同法）+
 * fake nodeRequest 直接代理真实 node/backtest.cjs 处理器 + fake ctx.noteSave 落 notes 表。
 * 覆盖：版本化保存与去重、导入（有/无曲线）、回撤重算与 mismatch、运行记录、
 * 自动日记绑定（成功回填 / 失败只写运行错误）、status 单笔限长曲线、诚实拒绝面。 */
process.env.DESK_NODE_TEST = '1';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const Strategy = require('../desk-strategy.js');
const Core = require('../desk-core.js');
const BT = require('../node/backtest.cjs');

/* ---------- 仿真宿主 ---------- */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-strategy-'));
const db = new DatabaseSync(path.join(tmp, 'desk.sqlite'));
function execOne(sql, params) {
  const first = sql.trimStart().split(/\s+/)[0].toUpperCase();
  if (first === 'SELECT' || first === 'WITH') return { rows: db.prepare(sql).all(...(params || [])) };
  const info = db.prepare(sql).run(...(params || []));
  return { changes: info.changes };
}
const fakeLibrary = async req => {
  switch (req.op) {
    case 'open': case 'status': case 'db.open': return { ok: true };
    case 'db.exec': return { ok: true, ...execOne(req.sql, req.params) };
    case 'db.batch': {
      db.exec('BEGIN');
      try { for (const s of req.statements) db.prepare(s.sql).run(...(s.params || [])); db.exec('COMMIT'); return { ok: true }; }
      catch (e) { db.exec('ROLLBACK'); return { ok: false, message: e.message }; }
    }
    default: return { ok: false, errorCode: 'UNSUPPORTED', message: 'fake: ' + req.op };
  }
};
/* desk-core 迁移照跑（notes / runs 等既有表存在，与生产一致） */
for (const step of Core.MIGRATIONS) {
  for (const sql of step.sql) db.exec(sql);
  db.exec(`PRAGMA user_version = ${Number(step.toVersion)}`);
}

let noteSeq = 0;
const noteSaveCalls = [];
const ctx = {
  dbSelect: async (sql, params) => (await fakeLibrary({ op: 'db.exec', sql, params })).rows,
  dbBatch: async statements => {
    const r = await fakeLibrary({ op: 'db.batch', statements });
    if (!r.ok) throw new Error(r.message);
    return r;
  },
  nodeRequest: async req => {
    try {
      if (req.method === 'backtest.ping') return { ok: true, result: await BT.ping() };
      if (req.method === 'backtest.daily') return { ok: true, result: await BT.runDaily(req.params) };
      if (req.method === 'backtest.wf') return { ok: true, result: await BT.runWf(req.params) };
      return { ok: false, message: 'fake node: unknown ' + req.method };
    } catch (e) {
      return { ok: false, message: String(e && e.message || e) };
    }
  },
  noteSave: async input => {
    noteSaveCalls.push(input);
    noteSeq += 1;
    const id = 'note-auto-' + noteSeq;
    const now = '2026-11-29T10:00:00.000Z';
    db.prepare('INSERT INTO notes (id, created_at, updated_at, revision, text_original, topics_json, symbols_json, context_json, status) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, now, now, 1, input.text_original, JSON.stringify(input.topics || []), JSON.stringify(input.symbols || []), JSON.stringify(input.context || {}), 'active');
    return { ok: true, id };
  },
  now: () => '2026-11-29T10:00:00.000Z'
};

/* 固定时钟分步推进：run_id 依赖 started_at，避免同 seed 冲突 */
function ctxAt(iso) { return { ...ctx, now: () => iso }; }

(async () => {
/* ---------- 单元：回撤重算 ---------- */
{
  const dd = Strategy.computeDrawdown([
    { date: '2026-01-01', equity: 100 }, { date: '2026-01-02', equity: 110 },
    { date: '2026-01-03', equity: 88 }, { date: '2026-01-04', equity: 105 }
  ]);
  assert.equal(dd.max_drawdown.toFixed(10), (1 - 88 / 110).toFixed(10), '回撤 = 1 − 谷/峰');
  assert.equal(dd.peak_date, '2026-01-02');
  assert.equal(dd.valley_date, '2026-01-03');
  assert.equal(dd.recovery_date, null, '未回到峰 → 无恢复日');
  const dd2 = Strategy.computeDrawdown([
    { date: '2026-01-01', equity: 100 }, { date: '2026-01-02', equity: 90 }, { date: '2026-01-03', equity: 100.0000001 }
  ]);
  assert.equal(dd2.recovery_date, '2026-01-03', '回到峰以上 → 有恢复日');
  assert.equal(Strategy.computeDrawdown([{ date: '2026-01-01', equity: 1 }]), null, '单点不可算');
  const flat = Strategy.computeDrawdown([{ date: '2026-01-01', equity: 5 }, { date: '2026-01-02', equity: 5 }]);
  assert.equal(flat.max_drawdown, 0);
  assert.equal(flat.peak_date, null, '零回撤峰谷为 null');
  /* 峰口径：谷前最近一次触及最高点（回落起点） */
  const dd3 = Strategy.computeDrawdown([
    { date: '2026-01-01', equity: 100 }, { date: '2026-01-02', equity: 100 },
    { date: '2026-01-03', equity: 99 }, { date: '2026-01-04', equity: 99.5 }, { date: '2026-01-05', equity: 98 }
  ]);
  assert.equal(dd3.peak_date, '2026-01-02');
  assert.equal(dd3.valley_date, '2026-01-05');
}

/* ---------- 单元：曲线校验 ---------- */
{
  for (const bad of [
    null, [], [{ date: '2026-01-01', equity: 1 }],
    [{ date: '2026-01-02', equity: 2 }, { date: '2026-01-01', equity: 3 }],
    [{ date: '2026-01-01', equity: 2 }, { date: '2026-01-01', equity: 3 }],
    [{ date: '2026-01-01', equity: 0 }, { date: '2026-01-02', equity: 3 }],
    [{ date: '2026-01-40', equity: 2 }, { date: '2026-02-01', equity: 3 }]
  ]) {
    assert.equal(Strategy.validateEquityCurve(bad).ok, false, JSON.stringify(bad) + ' 必须拒绝');
  }
  assert.equal(Strategy.validateEquityCurve([{ date: '2026-01-01', equity: 1 }, { date: '2026-01-02', equity: 2 }]).ok, true);
}

/* ---------- 单元：spec 哈希与校验 ---------- */
{
  const a = { name: 'A', mind: 'm', rules: { entry: 'e', observe: null, confirm: null, exit: null } };
  const b = { rules: { observe: null, confirm: null, exit: null, entry: 'e' }, mind: 'm', name: 'A' };
  assert.equal(Strategy.specHash(a), Strategy.specHash(b), '键序无关');
  assert.notEqual(Strategy.specHash(a), Strategy.specHash({ ...a, mind: 'changed' }));
  assert.equal(Strategy.validateSpec({ name: '' }).ok, false);
  assert.equal(Strategy.validateSpec({ name: 'x', kind: '不存在' }).ok, false);
  assert.equal(Strategy.validateSpec({ name: 'x', state: '乱写' }).ok, false);
  assert.equal(Strategy.normalizeSpec({ name: '  x  ', kind: 42 }).ok, false, '非文本 kind 拒绝');
  /* document_url：给了就必须 https；缺省/null 合法 */
  assert.equal(Strategy.validateSpec({ name: 'x', document_url: 'http://example.com/a' }).ok, false, 'http 拒绝');
  assert.equal(Strategy.validateSpec({ name: 'x', document_url: 'ftp://example.com/a' }).ok, false, 'ftp 拒绝');
  assert.equal(Strategy.validateSpec({ name: 'x', document_url: 'https://example.com/a' }).ok, true);
  assert.equal(Strategy.validateSpec({ name: 'x', document_url: null }).ok, true, '缺省 null 合法');
  /* 哈希兼容：不含新字段的输入与改动前逐字节同哈希（改动前实测钉值） */
  assert.equal(Strategy.specHash({ name: '测试策略', kind: '趋势', tag: '波段', scene: 's', method: 'm', mind: 'mi', desc: 'd', rules: { observe: 'o', confirm: 'c', entry: 'e', exit: 'x' }, state: '待回测' }), 'edfdff17', '旧式全字段输入哈希必须与改动前一致');
  assert.equal(Strategy.specHash({ name: '只名字' }), '64864732', '最小输入哈希必须与改动前一致');
  /* 新字段参与哈希：带 vs 不带 → 不同哈希；键序无关仍成立 */
  const base = { name: 'B', mind: 'm' };
  const withNew = { ...base, invalidation: '前提证伪条件', document_url: 'https://example.com/thesis' };
  assert.notEqual(Strategy.specHash(base), Strategy.specHash(withNew), '带新字段与不带必须不同哈希');
  assert.equal(Strategy.specHash(withNew), Strategy.specHash({ document_url: 'https://example.com/thesis', invalidation: '前提证伪条件', ...base }), '新字段键序无关');
  /* 空 invalidation 与不带等价（trim 后为空 → 不参与哈希） */
  assert.equal(Strategy.specHash(base), Strategy.specHash({ ...base, invalidation: '   ' }), '空白 invalidation 等价于不带');
  /* catalog 口径默认值冻结 */
  assert.equal(Strategy.DAILY_DEFAULTS.window, 252);
  assert.equal(Strategy.DAILY_DEFAULTS.min_points, 120);
  /* 旧版本文档读边界：缺新字段 → null */
  assert.deepEqual(Strategy.presentSpec({ name: 'old' }), { name: 'old', invalidation: null, document_url: null });
}

/* ---------- schema 契约 ---------- */
{
  assert.equal(Strategy.schema.name, 'strategy');
  assert.ok(Strategy.schema.document_url, '必须有版本文档链接（Lead 验收项）');
  assert.ok(Strategy.schema.version);
  assert.ok(Strategy.schema.ctx.noteSave, 'ctx 契约必须声明 noteSave');
  assert.ok(Strategy.schema.actions['strategy.import'].params.equity_curve.includes('可选'), '导入必须声明曲线可选（明确空）');
  assert.ok(Strategy.schema.actions['strategy.status'].single_run.includes('equity_curve'), 'status 必须声明单笔曲线读取');
}

/* ---------- ctx 校验 ---------- */
{
  const r = await Strategy.handle({}, 'strategy.list', {});
  assert.equal(r.ok, false);
  assert.equal(r.errorCode, 'CTX_INVALID');
  const r2 = await Strategy.handle(ctx, 'strategy.nonsense', {});
  assert.equal(r2.errorCode, 'ACTION_UNKNOWN');
}

/* ---------- 保存：创建、幂等去重、版本化 ---------- */
let sid;
{
  const r1 = await Strategy.handle(ctx, 'strategy.save', { name: 'JNK/SPY 比值 Z 回归观察', kind: '配对观察', scene: '信用与股票相对强弱', method: '日线比值 Z 阈值观察', mind: '先看比值再谈方向', state: '待回测', rules: { observe: '共同交易日收盘比值', confirm: '近一年 Z', entry: 'Z 阈值（显式方向）', exit: '对侧阈值或时间退出' } });
  assert.equal(r1.ok, true, r1.message);
  assert.equal(r1.version, 1);
  assert.equal(r1.created, true);
  sid = r1.strategy_id;

  /* 完全相同内容 → 幂等（不新建版本） */
  const again = await Strategy.handle(ctx, 'strategy.save', { name: 'JNK/SPY 比值 Z 回归观察', kind: '配对观察', scene: '信用与股票相对强弱', method: '日线比值 Z 阈值观察', mind: '先看比值再谈方向', state: '待回测', rules: { observe: '共同交易日收盘比值', confirm: '近一年 Z', entry: 'Z 阈值（显式方向）', exit: '对侧阈值或时间退出' } });
  assert.equal(again.ok, true);
  assert.equal(again.idempotent, true);
  assert.equal(again.version, 1);

  /* 内容变化 → 新版本；再回存旧内容 → 命中版本级去重（不新建行） */
  const v2 = await Strategy.handle(ctx, 'strategy.save', { id: sid, name: 'JNK/SPY 比值 Z 回归观察', mind: '先看比值再谈方向；阈值方向必须显式', origin: 'ai_draft', note: 'AI 建议明确方向声明' });
  assert.equal(v2.ok, true);
  assert.equal(v2.version, 2);
  assert.equal(v2.new_version, true);
  const v1Again = await Strategy.handle(ctx, 'strategy.save', { id: sid, name: 'JNK/SPY 比值 Z 回归观察', kind: '配对观察', scene: '信用与股票相对强弱', method: '日线比值 Z 阈值观察', mind: '先看比值再谈方向', state: '待回测', rules: { observe: '共同交易日收盘比值', confirm: '近一年 Z', entry: 'Z 阈值（显式方向）', exit: '对侧阈值或时间退出' } });
  assert.equal(v1Again.idempotent, true, '回存 v1 内容必须命中去重');
  assert.equal(v1Again.version, 1);

  /* 非法输入 */
  assert.equal((await Strategy.handle(ctx, 'strategy.save', { name: 'x', kind: '乱写' })).ok, false);
  assert.equal((await Strategy.handle(ctx, 'strategy.save', { name: 'x', origin: 'who' })).ok, false);
  assert.equal((await Strategy.handle(ctx, 'strategy.save', { name: 'x', id: 'BAD_ID!' })).ok, false);

  const list = await Strategy.handle(ctx, 'strategy.list', { include_versions: true });
  assert.equal(list.ok, true);
  const item = list.strategies.find(s => s.id === sid);
  assert.equal(item.versions_count, 2);
  assert.equal(item.latest_version, 2);
  assert.equal(item.versions[0].origin, 'user');
  assert.equal(item.versions[1].origin, 'ai_draft');
}

/* ---------- 运行（daily）：手算场景入库 → handle 全链路 ---------- */
const handDates = (() => {
  const out = [];
  for (let d = 1; d <= 31; d++) out.push('2026-01-' + String(d).padStart(2, '0'));
  for (let d = 1; d <= 9; d++) out.push('2026-02-0' + d);
  return out;
})();
const handJnk = [100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 95, 95, 95, 95, 95, 95, 95, 95, 99, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100];
{
  const ins = db.prepare('INSERT INTO observations (series_key, date, value) VALUES (?,?,?)');
  handDates.forEach((d, i) => { ins.run('SPY', d, 100); ins.run('JNK', d, handJnk[i]); });

  const r = await Strategy.handle(ctx, 'strategy.run', { strategy_id: sid, engine: 'daily', strategy_params: { window: 20, min_points: 10, entry_z: -1, exit_z: 0 } });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.engine, 'daily');
  assert.equal(r.data.aligned_days, 40);
  assert.equal(r.metrics.n_trades, 1);
  assert.ok(Math.abs(r.metrics.total_return - (0.99 / 0.95 - 1)) < 1e-12);
  assert.equal(r.verification.match, true, 'JS 重算必须与引擎一致');
  assert.equal(r.verification.recomputed.max_drawdown, 0);
  assert.ok(r.note.includes('不检验日内规则'));

  /* 运行记录 + runs 健康行 + 自动日记 */
  const runRow = db.prepare('SELECT * FROM backtest_runs WHERE id = ?').get(r.run_id);
  assert.equal(runRow.status, 'success');
  assert.equal(runRow.note_id, 'note-auto-1', '自动日记 id 必须回填到运行行');
  assert.equal(noteSaveCalls.length, 1);
  assert.ok(noteSaveCalls[0].text_original.includes('策略库回测'));
  assert.deepEqual(noteSaveCalls[0].symbols, ['SPY', 'JNK']);
  const health = db.prepare('SELECT * FROM runs WHERE id = ?').get(r.run_id);
  assert.equal(health.task_key, 'strategy-backtest');
  assert.equal(health.status, 'success');

  /* auto_note=false → 不建日记，绑定明确 skipped（force_new：内容与首跑相同，跳过幂等命中以真跑一次） */
  const r2 = await Strategy.handle(ctx, 'strategy.run', { strategy_id: sid, engine: 'daily', auto_note: false, force_new: true, strategy_params: { window: 20, min_points: 10, entry_z: -1, exit_z: 0 } });
  assert.equal(r2.ok, true);
  assert.equal(r2.note_binding.skipped, true);
  assert.equal(noteSaveCalls.length, 1, 'auto_note=false 不得调用 noteSave');
}

/* 自动日记失败：noteSave 抛错 → 运行仍 success，错误写入运行行，绝不伪装绑定成功 */
{
  const brokenCtx = { ...ctx, now: () => '2026-11-29T10:01:00.000Z', noteSave: async () => { throw new Error('Library 写入失败（模拟）'); } };
  const r = await Strategy.handle(brokenCtx, 'strategy.run', { strategy_id: sid, engine: 'daily', force_new: true, strategy_params: { window: 20, min_points: 10, entry_z: -1, exit_z: 0 } });
  assert.equal(r.ok, true, '回测本身成功不得因日记失败而失败');
  assert.equal(r.status, 'success');
  assert.equal(r.note_binding.ok, false, '绑定失败必须如实返回');
  assert.ok(r.note_binding.error.includes('模拟'));
  const runRow = db.prepare('SELECT * FROM backtest_runs WHERE id = ?').get(r.run_id);
  const errors = JSON.parse(runRow.errors_json);
  assert.ok(errors.some(e => e.source === 'note_binding' && e.error.includes('模拟')), '绑定错误必须写进运行记录');
  assert.equal(runRow.note_id, null);
}

/* 拒绝面：缺 entry_z / 数据缺失 / 日记不存在 */
{
  const r = await Strategy.handle(ctx, 'strategy.run', { strategy_id: sid, strategy_params: { window: 20 } });
  assert.equal(r.ok, false);
  assert.equal(r.errorCode, 'PARAM_INVALID');
  assert.ok(r.message.includes('方向冲突'), '拒绝信息必须点明不猜方向的口径依据');
  assert.equal(db.prepare('SELECT status FROM backtest_runs WHERE id = ?').get(r.run_id).status, 'failed');

  const r2 = await Strategy.handle(ctx, 'strategy.run', { strategy_id: sid, start: '2020-01-01', end: '2020-01-31', strategy_params: { entry_z: -1 } });
  assert.equal(r2.ok, false);
  assert.equal(r2.errorCode, 'DATA_MISSING');

  const r3 = await Strategy.handle(ctx, 'strategy.run', { strategy_id: sid, note_id: 'note-ghost', strategy_params: { entry_z: -1 } });
  assert.equal(r3.ok, false);
  assert.equal(r3.errorCode, 'NOTE_NOT_FOUND');

  assert.equal((await Strategy.handle(ctx, 'strategy.run', { strategy_id: 'ghost-id', strategy_params: { entry_z: -1 } })).errorCode, 'NOT_FOUND');
  assert.equal((await Strategy.handle(ctx, 'strategy.run', { strategy_id: sid, engine: 'quant', strategy_params: { entry_z: -1 } })).errorCode, 'ENGINE_INVALID');
}

/* ---------- wf_intraday 经 handle 全链路 ---------- */
{
  const FIX = path.join(__dirname, 'fixtures');
  const r = await Strategy.handle(ctxAt('2026-11-29T10:02:00.000Z'), 'strategy.run', {
    strategy_id: sid, engine: 'wf_intraday', auto_note: false,
    daily_csv: { path: path.join(FIX, 'synthetic_daily.csv') },
    intraday_csv: { path: path.join(FIX, 'synthetic_intraday.csv') },
    train_days: 10, max_combos: 24, seed: 42, start: '2026-06-10', end: '2026-07-15'
  });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.engine, 'wf_intraday');
  assert.equal(r.summary.range.start, '2026-06-10');
  assert.ok(r.metrics.warning.includes('walk-forward'));
  assert.equal(r.metrics.oos.day_n, r.summary.oos_day_n);
  const runRow = db.prepare('SELECT engine, status FROM backtest_runs WHERE id = ?').get(r.run_id);
  assert.equal(runRow.engine, 'wf_intraday');
  assert.equal(runRow.status, 'success');
}

/* ---------- 导入：有曲线（重算 + mismatch） ---------- */
{
  const curve = [
    { date: '2026-01-01', equity: 100 }, { date: '2026-01-02', equity: 110 },
    { date: '2026-01-03', equity: 88 }, { date: '2026-01-04', equity: 105 }
  ];
  const r = await Strategy.handle(ctxAt('2026-11-29T10:03:00.000Z'), 'strategy.import', {
    strategy_id: sid,
    equity_curve: curve,
    metrics: { max_drawdown: 0.15, win_rate: 0.6 },       // 声明值故意错误
    source: { provider: '外部研究', label: '260831 案例回测' },
    auto_note: false
  });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.curve_present, true);
  assert.equal(r.metrics.metrics_source, 'recomputed_from_curve');
  assert.equal(r.metrics.max_drawdown.toFixed(10), (1 - 88 / 110).toFixed(10), '以重算为准');
  assert.equal(r.metrics.peak_date, '2026-01-02');
  assert.equal(r.metrics.valley_date, '2026-01-03');
  assert.equal(r.verification.match, false, '声明 0.15 与重算 0.2 不一致必须显式标 mismatch');
  assert.equal(r.metrics_provided.max_drawdown, 0.15, '声明值保留在 metrics_provided');
  assert.equal(r.metrics.win_rate, 0.6, 'win_rate 按导入原样保存');

  /* 声明正确 → match true */
  const rOk = await Strategy.handle(ctxAt('2026-11-29T10:04:00.000Z'), 'strategy.import', { strategy_id: sid, equity_curve: curve, metrics: { max_drawdown: 1 - 88 / 110 }, auto_note: false });
  assert.equal(rOk.verification.match, true);
}

/* ---------- 导入：无曲线 / 显式空（明确空，不冒充重算） ---------- */
{
  const r = await Strategy.handle(ctxAt('2026-11-29T10:05:00.000Z'), 'strategy.import', {
    strategy_id: sid, equity_curve: undefined,
    metrics: { win_rate: 0.75, oos: { event_n: 86 } },
    data_range: { start: '2026-06-01', end: '2026-09-04' }, auto_note: false
  });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.curve_present, false);
  assert.equal(r.metrics.metrics_source, 'provided_unverified');
  assert.equal(r.metrics.n_points, 0);
  assert.equal(r.metrics.max_drawdown, null, '无曲线时不得给未经验证的回撤数值');
  assert.equal(r.metrics.win_rate, 0.75);
  assert.equal(r.verification.match, null);
  assert.ok(r.note.includes('无回撤数据'), '无曲线导入必须明确「无回撤数据」');
  assert.ok(r.note.includes('provided_unverified'));
  /* 显式空数组 = 同一内容 → 幂等返回原回执；force_new 才再导一份 */
  const rEmpty = await Strategy.handle(ctxAt('2026-11-29T10:07:00.000Z'), 'strategy.import', {
    strategy_id: sid, equity_curve: [],
    metrics: { win_rate: 0.75, oos: { event_n: 86 } },
    data_range: { start: '2026-06-01', end: '2026-09-04' }, auto_note: false
  });
  assert.equal(rEmpty.ok, true);
  assert.equal(rEmpty.idempotent, true, '显式 [] 与缺省同内容 → 幂等返回原回执');
  assert.equal(rEmpty.run_id, r.run_id);
  const rEmptyForced = await Strategy.handle(ctxAt('2026-11-29T10:08:00.000Z'), 'strategy.import', {
    strategy_id: sid, equity_curve: [],
    metrics: { win_rate: 0.75, oos: { event_n: 86 } },
    data_range: { start: '2026-06-01', end: '2026-09-04' }, auto_note: false, force_new: true
  });
  assert.equal(rEmptyForced.ok, true);
  assert.equal(rEmptyForced.idempotent, undefined);
  assert.notEqual(rEmptyForced.run_id, r.run_id);
  assert.ok(rEmptyForced.note.includes('无回撤数据'));
  /* status 单笔：无曲线 run 必须明确「无回撤数据」 */
  const singleEmpty = await Strategy.handle(ctx, 'strategy.status', { run_id: r.run_id });
  assert.equal(singleEmpty.ok, true);
  assert.deepEqual(singleEmpty.equity_curve, []);
  assert.equal(singleEmpty.equity_curve_meta.total_points, 0);
  assert.ok(singleEmpty.note.includes('无回撤数据'));
  /* 曲线给了 1 点（不完整）→ 拒绝而不是当成空 */
  const rBad = await Strategy.handle(ctx, 'strategy.import', { strategy_id: sid, equity_curve: [{ date: '2026-01-01', equity: 1 }] });
  assert.equal(rBad.ok, false);
  assert.equal(rBad.errorCode, 'CURVE_INVALID');
}

/* ---------- status：列表 + 单笔（限长曲线保峰谷） ---------- */
{
  const list = await Strategy.handle(ctx, 'strategy.status', { strategy_id: sid });
  assert.equal(list.ok, true);
  assert.ok(list.runs.length >= 6);
  assert.ok(list.runs.every(r => r.equity_curve === undefined), '列表模式不携带曲线本体');
  /* 带曲线的大导入 → 单笔读取时降采样 ≤ 上限 + 峰谷保底 */
  const bigCurve = [];
  for (let i = 0; i < 3000; i++) {
    const date = new Date(Date.UTC(2025, 0, 1) + i * 86400000).toISOString().slice(0, 10);
    bigCurve.push({ date, equity: 100 + Math.sin(i / 30) * 10 + (i === 1500 ? -40 : 0) });
  }
  const rBig = await Strategy.handle(ctxAt('2026-11-29T10:06:00.000Z'), 'strategy.import', { strategy_id: sid, equity_curve: bigCurve, auto_note: false });
  assert.equal(rBig.ok, true);
  const single = await Strategy.handle(ctx, 'strategy.status', { run_id: rBig.run_id });
  assert.equal(single.ok, true);
  assert.equal(single.equity_curve_meta.downsampled, true);
  assert.ok(single.equity_curve.length <= Strategy.LIMITS.uiCurvePoints + 3);
  assert.ok(single.equity_curve.some(p => p.date === single.run.metrics.valley_date), '谷点必须保底');
  assert.ok(single.run.metrics, '单笔带完整 metrics');
  assert.ok(single.note.includes('降采样'));
  const missing = await Strategy.handle(ctx, 'strategy.status', { run_id: 'bt-ghost' });
  assert.equal(missing.errorCode, 'RUN_NOT_FOUND');
}

/* ---------- 回归：run_id 唯一性与重试幂等（内容指纹） ---------- */
{
  const count = t => db.prepare('SELECT COUNT(*) AS c FROM ' + t).get().c;
  /* schema 契约升级可见 */
  assert.equal(Strategy.schema.version, '1.3.0');
  assert.ok(Strategy.schema.actions['strategy.import'].params.force_new);
  assert.ok(Strategy.schema.actions['strategy.run'].params.force_new);
  assert.ok(Strategy.schema.actions['strategy.import'].idempotent.includes('返回原回执'));

  /* 1. 同一时钟周期、不同内容：各得独立 run，绝不主键冲突 */
  const cnt0 = count('backtest_runs');
  const curveA = [{ date: '2026-03-01', equity: 100 }, { date: '2026-03-02', equity: 102 }, { date: '2026-03-03', equity: 99 }];
  const curveB = [{ date: '2026-03-01', equity: 100 }, { date: '2026-03-02', equity: 98 }, { date: '2026-03-03', equity: 103 }];
  const same1 = await Strategy.handle(ctxAt('2026-11-29T11:00:00.000Z'), 'strategy.import', { strategy_id: sid, equity_curve: curveA, auto_note: false });
  const same2 = await Strategy.handle(ctxAt('2026-11-29T11:00:00.000Z'), 'strategy.import', { strategy_id: sid, equity_curve: curveB, auto_note: false });
  assert.equal(same1.ok, true && same2.ok, true);
  assert.notEqual(same1.run_id, same2.run_id, '同毫秒不同内容必须各得独立 run');
  assert.equal(count('backtest_runs'), cnt0 + 2);

  /* 2. 同内容重复导入（不同时钟）→ 幂等返回原回执，行数不增 */
  const dup = await Strategy.handle(ctxAt('2026-11-29T11:01:00.000Z'), 'strategy.import', { strategy_id: sid, equity_curve: curveA, auto_note: false });
  assert.equal(dup.ok, true);
  assert.equal(dup.idempotent, true);
  assert.equal(dup.run_id, same1.run_id);
  assert.equal(count('backtest_runs'), cnt0 + 2, '幂等命中不得新建 run');
  assert.ok(dup.note.includes('force_new'));

  /* 3. daily 同请求重试（同数据同参数、不同时钟）→ 幂等原样返回，行数不增 */
  const params = { strategy_id: sid, engine: 'daily', strategy_params: { window: 20, min_points: 10, entry_z: -1, exit_z: 0 } };
  const cntBeforeRun = count('backtest_runs');
  const runRetry1 = await Strategy.handle(ctxAt('2026-11-29T11:02:00.000Z'), 'strategy.run', params);
  const runRetry2 = await Strategy.handle(ctxAt('2026-11-29T11:03:00.000Z'), 'strategy.run', params);
  assert.equal(runRetry1.ok, true && runRetry2.ok, true);
  assert.equal(runRetry1.idempotent, true);
  assert.equal(runRetry2.idempotent, true);
  assert.equal(runRetry2.run_id, runRetry1.run_id);
  assert.equal(count('backtest_runs'), cntBeforeRun, 'daily 幂等命中不得新建 run');
  assert.ok(runRetry1.metrics && runRetry1.verification, '幂等回执必须带原 metrics 与 verification');
  assert.ok(runRetry1.note.includes('数据哈希变化'), '幂等说明必须交代数据刷新后的行为');

  /* 4. 数据变化（追加新交易日）→ 同参数自然产生新 run */
  const cnt4 = count('backtest_runs');
  db.prepare('INSERT INTO observations (series_key, date, value) VALUES (?,?,?)').run('SPY', '2026-02-10', 100);
  db.prepare('INSERT INTO observations (series_key, date, value) VALUES (?,?,?)').run('JNK', '2026-02-10', 100);
  const dataChanged = await Strategy.handle(ctxAt('2026-11-29T11:04:00.000Z'), 'strategy.run', params);
  assert.equal(dataChanged.ok, true);
  assert.equal(dataChanged.idempotent, undefined, '数据哈希变化必须真跑新 run');
  assert.equal(dataChanged.data.aligned_days, 41);
  assert.notEqual(dataChanged.run_id, runRetry1.run_id);
  assert.equal(count('backtest_runs'), cnt4 + 1);

  /* 5. 失败 run 不参与幂等：节点坏了失败 → 修好后同请求重试 → 新的 success run */
  const brokenNode = { ...ctx, nodeRequest: async () => ({ ok: false, message: '节点不可用（模拟）' }) };
  const params30 = { strategy_id: sid, engine: 'daily', strategy_params: { window: 30, min_points: 10, entry_z: -1, exit_z: 0 } };
  const failedTry = await Strategy.handle(brokenNode, 'strategy.run', params30);
  assert.equal(failedTry.ok, false);
  assert.equal(db.prepare('SELECT status FROM backtest_runs WHERE id = ?').get(failedTry.run_id).status, 'failed');
  const retried = await Strategy.handle(ctxAt('2026-11-29T11:05:00.000Z'), 'strategy.run', params30);
  assert.equal(retried.ok, true, '失败 run 不得挡住重试');
  assert.equal(retried.idempotent, undefined);
  assert.equal(retried.status, 'success');
  assert.notEqual(retried.run_id, failedTry.run_id);

  /* 6. force_new=true：同内容同数据也强制新 run */
  const cnt6 = count('backtest_runs');
  const forced = await Strategy.handle(ctxAt('2026-11-29T11:06:00.000Z'), 'strategy.run', { ...params, force_new: true });
  assert.equal(forced.ok, true);
  assert.equal(forced.idempotent, undefined);
  assert.notEqual(forced.run_id, runRetry1.run_id);
  assert.equal(count('backtest_runs'), cnt6 + 1);
}

/* ---------- 回归：invalidation 与 document_url（追加字段全链路） ---------- */
{
  const count = t => db.prepare('SELECT COUNT(*) AS c FROM ' + t).get().c;
  /* 保存带新字段的策略 → 读回一致（save 回执 spec + list include_versions） */
  const docUrl = 'https://example.com/research/jnk-spy-premise';
  const inval = 'JNK/SPY 比值与信用利差同向背离超过一个季度 → 比值观察的前提不成立';
  const s1 = await Strategy.handle(ctxAt('2026-11-29T11:10:00.000Z'), 'strategy.save', {
    name: '带失效条件与文档链接的策略', kind: '配对观察', state: '待回测',
    invalidation: inval, document_url: docUrl
  });
  assert.equal(s1.ok, true, s1.message);
  assert.equal(s1.spec.invalidation, inval, 'save 回执 spec 必须带 invalidation');
  assert.equal(s1.spec.document_url, docUrl, 'save 回执 spec 必须带 document_url');
  const list1 = await Strategy.handle(ctx, 'strategy.list', { include_versions: true });
  const item1 = list1.strategies.find(s => s.id === s1.strategy_id);
  assert.equal(item1.invalidation, inval, 'list 顶层必须带 invalidation');
  assert.equal(item1.document_url, docUrl, 'list 顶层必须带 document_url');
  assert.equal(item1.versions[0].spec.invalidation, inval, 'include_versions 版本 spec 必须带 invalidation');
  assert.equal(item1.versions[0].spec.document_url, docUrl, 'include_versions 版本 spec 必须带 document_url');

  /* 非 https 的 document_url 拒绝保存（http / 相对路径 / 空串当作未提供除外） */
  const bad1 = await Strategy.handle(ctx, 'strategy.save', { name: 'http 链接', document_url: 'http://example.com/a' });
  assert.equal(bad1.ok, false);
  assert.equal(bad1.errorCode, 'SPEC_INVALID');
  assert.ok(bad1.message.includes('https'));
  const bad2 = await Strategy.handle(ctx, 'strategy.save', { name: '相对路径', document_url: '/docs/a.md' });
  assert.equal(bad2.ok, false);
  /* 仅 document_url 变化 → 不同哈希 → 出新版本；同内容重存 → 幂等不新建 */
  const v2same = await Strategy.handle(ctxAt('2026-11-29T11:11:00.000Z'), 'strategy.save', {
    name: '带失效条件与文档链接的策略', kind: '配对观察', state: '待回测',
    invalidation: inval, document_url: docUrl
  });
  assert.equal(v2same.idempotent, true);
  assert.equal(v2same.version, 1);

  /* 旧版本（spec_json 无新字段）：按 null 读、不报错；同内容重存命中旧哈希、不产生新版本 */
  const legacyId = 's-legacy-fields';
  db.prepare('INSERT INTO strategies (id, created_at, updated_at) VALUES (?,?,?)').run(legacyId, '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z');
  const legacySpec = { name: '历史旧版本', mind: '旧定义', rules: { observe: null, confirm: null, entry: null, exit: null }, state: null };
  const legacyHash = Strategy.specHash(legacySpec);
  db.prepare('INSERT INTO strategy_versions (strategy_id, version, origin, spec_json, spec_hash, note, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(legacyId, 1, 'user', JSON.stringify(legacySpec), legacyHash, null, '2026-10-01T00:00:00.000Z');
  const cntLegacy = count('strategy_versions');
  const legacyRead = await Strategy.handle(ctx, 'strategy.list', { include_versions: true });
  const legacyItem = legacyRead.strategies.find(s => s.id === legacyId);
  assert.equal(legacyItem.invalidation, null, '旧版本顶层 invalidation 按 null 读');
  assert.equal(legacyItem.document_url, null, '旧版本顶层 document_url 按 null 读');
  assert.equal(legacyItem.versions[0].spec.invalidation, null);
  assert.equal(legacyItem.versions[0].spec.document_url, null);
  /* 同内容重存：新实现算出的哈希与旧实现一致 → 命中既有版本，不新建 */
  const legacyReSave = await Strategy.handle(ctxAt('2026-11-29T11:12:00.000Z'), 'strategy.save', { id: legacyId, name: '历史旧版本', mind: '旧定义' });
  assert.equal(legacyReSave.ok, true);
  assert.equal(legacyReSave.idempotent, true, '旧定义重存必须命中旧版本哈希（字段扩充不得制造新版本）');
  assert.equal(legacyReSave.version, 1);
  assert.equal(count('strategy_versions'), cntLegacy, '旧版本不得因字段扩充产生新版本行');

  /* 导入 source={provider,label,url}：url 非 https 拒绝；https 正常入库且回执可见 */
  const srcCurve = [{ date: '2026-03-01', equity: 100 }, { date: '2026-03-02', equity: 101 }, { date: '2026-03-03', equity: 100.5 }];
  const badSrc = await Strategy.handle(ctx, 'strategy.import', { strategy_id: sid, equity_curve: srcCurve, source: { provider: 'p', label: 'l', url: 'http://example.com/r' }, auto_note: false });
  assert.equal(badSrc.ok, false);
  assert.equal(badSrc.errorCode, 'SOURCE_INVALID');
  const goodSrc = await Strategy.handle(ctxAt('2026-11-29T11:13:00.000Z'), 'strategy.import', { strategy_id: sid, equity_curve: srcCurve, source: { provider: '研究包', label: '260901 案例回测', url: 'https://example.com/backtest/report' }, auto_note: false });
  assert.equal(goodSrc.ok, true, goodSrc.message);
  const goodSrcRow = db.prepare('SELECT engine_meta_json FROM backtest_runs WHERE id = ?').get(goodSrc.run_id);
  assert.deepEqual(JSON.parse(goodSrcRow.engine_meta_json), { provider: '研究包', label: '260901 案例回测', url: 'https://example.com/backtest/report' });
  /* 非对象 source 拒绝 */
  const badSrc2 = await Strategy.handle(ctx, 'strategy.import', { strategy_id: sid, source: 'https://example.com/x', auto_note: false });
  assert.equal(badSrc2.ok, false);
  assert.equal(badSrc2.errorCode, 'SOURCE_INVALID');
}

console.log('desk-strategy.test.cjs PASS');
})().catch(e => { console.error(e && e.stack || e); process.exit(1); });
