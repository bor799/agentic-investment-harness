'use strict';
/* desk-strategy-flow.test.cjs — 策略库接线验证（D 组第二棒任务 1）。
 * vm 跑真实 main.js（页面通道 + featureContext + 种子写入全走真实代码），
 * 假宿主 node:sqlite 支撑 Library，cindy.node.request 代理真实 node/backtest.cjs 处理器。
 * 覆盖：种子入库与二次 boot 不重播种、页面通道五个动作的返回形状与 desk-workspace.js
 * 读取方式对齐、noteSave 适配（自动建日记/原文不变/幽灵 note_id 拒绝）、幂等与失败重试。 */
process.env.DESK_NODE_TEST = '1';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createFlowHarness, createBacktestNodeProxy, seedObservations, realisticSeries, PLUGIN_ROOT } = require('./lib/desk-flow-harness.cjs');
const Seeds = require('../desk-seeds.js');   /* Lead 已补 module.exports */

/* 手算场景（与 tests/backtest.test.cjs 同源）：window 20/min_points 10 下必出 1 笔交易 */
function handScenarioPairs() {
  const dates = [];
  for (let d = 1; d <= 31; d++) dates.push('2026-01-' + String(d).padStart(2, '0'));
  for (let d = 1; d <= 9; d++) dates.push('2026-02-0' + d);
  const jnk = [100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 95, 95, 95, 95, 95, 95, 95, 95, 99, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100];
  return { spyPairs: dates.map(d => [d, 100]), jnkPairs: dates.map((d, i) => [d, jnk[i]]) };
}

const RUN_PARAMS = { engine: 'daily', strategy_params: { window: 20, min_points: 10, entry_z: -1, entry_when: 'below', exit_z: 0, exit_when: 'above', side: 'long_ratio', cost_bps: 0 } };

(async () => {
  /* ---------- 宿主一：首次 boot ---------- */
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-flow-'));
  const db = new DatabaseSync(path.join(tmp, 'desk.sqlite'));
  let nodeFail = false;
  const harness = createFlowHarness({
    db,
    nodeRequest: createBacktestNodeProxy({ shouldFail: () => nodeFail })
  });
  /* ---- a) boot：8 条种子入库、状态与原型一致、JNK/SPY 带 rules+invalidation ---- */
  const seededCount = await harness.waitBoot(Seeds.strategies.length);
  /* 迁移与种子就绪后再种行情数据与用户日记（observations/notes 表由 boot 迁移创建） */
  seedObservations(db, handScenarioPairs().spyPairs, handScenarioPairs().jnkPairs);
  db.prepare('INSERT INTO notes (id, created_at, updated_at, revision, text_original, topics_json, symbols_json, context_json, status) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('n-user-original', '2026-11-28T09:00:00.000Z', '2026-11-28T09:00:00.000Z', 1, '用户自己的日记原文，不许动', '[]', '[]', null, 'active');
  assert.equal(seededCount, Seeds.strategies.length, '种子策略条数');
  assert.equal(seededCount, 8);
  const dbIds = db.prepare('SELECT id FROM strategies ORDER BY id').all().map(r => r.id);
  assert.deepEqual(dbIds.slice().sort(), Seeds.strategies.map(s => s.id).sort(), '入库 id 与 desk-seeds.js 一致');
  const metaRow = db.prepare("SELECT value FROM meta WHERE key = 'strategy_seeds_version'").get();
  assert.ok(metaRow && metaRow.value === String(Seeds.version), 'meta.strategy_seeds_version 已写');
  const stateRows = db.prepare('SELECT v.spec_json FROM strategies s JOIN strategy_versions v ON v.strategy_id = s.id').all();
  const specs = stateRows.map(r => JSON.parse(r.spec_json));
  assert.equal(specs.filter(sp => sp.state === '待定义' || sp.state === '待回测').length, 8, '8 条全部处于待定义/待回测');
  const spySeed = Seeds.strategies.find(s => s.id === 'spy-jnk-z-reversion');
  const spySpec = specs.find(sp => sp.name === spySeed.name);
  assert.ok(spySpec, 'JNK/SPY 策略已入库');
  assert.equal(spySpec.state, '待回测');
  assert.ok(spySpec.rules && spySpec.rules.observe && spySpec.rules.confirm && spySpec.rules.entry && spySpec.rules.exit, 'JNK/SPY 带 rules 四段');
  assert.ok(spySpec.invalidation && spySpec.invalidation.length > 0, 'JNK/SPY 带 invalidation');

  /* ---- b) 页面通道：list 形状对齐 desk-workspace.js ---- */
  const list = await harness.pageRequest('strategy.list', { input: { include_versions: true } });
  assert.equal(list.ok, true);
  assert.equal(list.strategies.length, 8);
  const wsItem = list.strategies.find(s => s.id === 'spy-jnk-z-reversion');
  assert.ok(wsItem && Array.isArray(wsItem.versions) && wsItem.versions.length === 1);
  const wsSpec = wsItem.versions.at(-1).spec;
  for (const key of ['state', 'scene', 'method', 'mind', 'desc', 'rules', 'invalidation', 'document_url']) {
    assert.ok(Object.prototype.hasOwnProperty.call(wsSpec, key), 'versions[].spec 必须含 ' + key);
  }
  assert.equal(wsSpec.invalidation, spySeed.invalidation);
  const protoItem = list.strategies.find(s => s.id === 'tsla-tsll-swing');
  assert.equal(protoItem.versions[0].spec.invalidation, null, '原型策略无 invalidation 按 null 读');
  assert.equal(protoItem.versions[0].spec.document_url, null);

  /* ---- b) run（真实引擎经假节点）→ 成功回执 + 自动日记 ---- */
  const run1 = await harness.pageRequest('strategy.run', { input: { strategy_id: 'spy-jnk-z-reversion', ...RUN_PARAMS } });
  assert.equal(run1.ok, true, run1.message);
  assert.ok(run1.run_id, 'run 回执带 run_id');
  assert.equal(run1.status, 'success');
  assert.equal(run1.data.aligned_days, 40);
  assert.equal(run1.metrics.n_trades, 1, '手算场景 1 笔交易');
  assert.equal(run1.verification.match, true, '回撤双实现互验一致');
  assert.equal(run1.note_binding.ok, true, '自动建日记绑定成功');
  assert.equal(run1.note_binding.auto_created, true);
  const autoNote = db.prepare('SELECT * FROM notes WHERE id = ?').get(run1.note_binding.note_id);
  assert.ok(autoNote, 'notes 表多了自动回测记录');
  assert.ok(autoNote.text_original.startsWith('【策略库回测】'), '日记正文以【策略库回测】开头');
  assert.ok(autoNote.text_original.includes(run1.run_id), '日记正文含 run_id');
  const userNote = db.prepare('SELECT * FROM notes WHERE id = ?').get('n-user-original');
  assert.equal(userNote.text_original, '用户自己的日记原文，不许动', '原有日记原文不变');
  /* context_json 保留功能模块键（noteSave context 并入修复）：可按 source/run_id 反查 */
  const autoCtx = JSON.parse(autoNote.context_json);
  assert.equal(autoCtx.source, 'strategy-backtest', '自动日记 context 含 source=strategy-backtest');
  assert.equal(autoCtx.run_id, run1.run_id, '自动日记 context 含 run_id');
  assert.equal(autoCtx.theme, null);
  assert.deepEqual(autoCtx.sources, [], '四键骨架仍在');

  /* ---- b) status {run_id}：曲线形状对齐 workspace 读取 ---- */
  const single = await harness.pageRequest('strategy.status', { input: { run_id: run1.run_id } });
  assert.equal(single.ok, true);
  assert.ok(Array.isArray(single.equity_curve) && single.equity_curve.length === 40);
  assert.ok(single.equity_curve.every(p => typeof p.date === 'string' && typeof p.equity === 'number'), 'equity_curve 是 [{date, equity}]');
  assert.ok(single.equity_curve_meta && single.equity_curve_meta.total_points === 40, 'equity_curve_meta 在');
  assert.equal(single.run.status, 'success');
  assert.ok(single.run.metrics && single.run.verification, '单笔带 metrics/verification');

  /* ---- d) 幂等：同参数同数据重复 run → 原回执 ---- */
  const rerun = await harness.pageRequest('strategy.run', { input: { strategy_id: 'spy-jnk-z-reversion', ...RUN_PARAMS } });
  assert.equal(rerun.ok, true);
  assert.equal(rerun.idempotent, true);
  assert.equal(rerun.run_id, run1.run_id, '同请求同数据返回同一 run_id');

  /* ---- b) import（无曲线）→ 明确空 ---- */
  const imp = await harness.pageRequest('strategy.import', { input: { strategy_id: 'spy-jnk-z-reversion', metrics: { win_rate: 0.62, oos: { event_n: 86 } }, source: { provider: '研究包', label: '260901 案例回测', url: 'https://example.com/report' }, note: '接线验证导入' } });
  assert.equal(imp.ok, true, imp.message);
  assert.equal(imp.curve_present, false);
  assert.equal(imp.metrics.metrics_source, 'provided_unverified');
  assert.equal(imp.metrics.max_drawdown, null);

  /* ---- c) 显式 note_id 指向不存在的日记 → 拒绝（页面通道把 result.ok=false 原样带回，不抛传输错误） ---- */
  const ghostNote = await harness.pageRequest('strategy.run', { input: { strategy_id: 'spy-jnk-z-reversion', ...RUN_PARAMS, note_id: 'n-ghost' } });
  assert.equal(ghostNote.ok, false, '幽灵 note_id 必须被拒');
  assert.equal(ghostNote.errorCode, 'NOTE_NOT_FOUND');
  assert.ok(ghostNote.message.includes('n-ghost'));

  /* noteSave context 上限：超长退回四键形式；无 context 仍为 null */
  const bigNote = await harness.pageRequest('notes.save', { input: { text: '长上下文退回测试', context: { theme: 't', big: 'x'.repeat(3000) } } });
  assert.equal(bigNote.ok, true);
  const bigRow = db.prepare('SELECT context_json FROM notes WHERE id = ?').get(bigNote.note_id);
  const bigCtx = JSON.parse(bigRow.context_json);
  assert.equal(bigCtx.big, undefined, '超长键随退回被丢弃');
  assert.deepEqual(Object.keys(bigCtx).sort(), ['event', 'slot', 'sources', 'theme'], '退回后只剩四键');
  const noCtx = await harness.pageRequest('notes.save', { input: { text: '无上下文测试' } });
  assert.equal(noCtx.ok, true);
  const noCtxRow = db.prepare('SELECT context_json FROM notes WHERE id = ?').get(noCtx.note_id);
  assert.equal(noCtxRow.context_json, null, '无 context 时 context_json 仍为 null');

  /* ---- d) 假节点故障 → failed 记录；修复后重试成功 ---- */
  nodeFail = true;
  const FAIL_PARAMS = { ...RUN_PARAMS, strategy_params: { ...RUN_PARAMS.strategy_params, window: 30 } };
  const failed = await harness.pageRequest('strategy.run', { input: { strategy_id: 'spy-jnk-z-reversion', ...FAIL_PARAMS } });
  assert.equal(failed.ok, false, '故障时 run 返回 ok:false');
  const failedRow = db.prepare('SELECT * FROM backtest_runs WHERE id = ?').get(failed.run_id);
  assert.equal(failedRow.status, 'failed', '留下 status=failed 记录');
  assert.ok(JSON.parse(failedRow.errors_json).some(e => /注入故障|不可用/.test(e.error)));
  nodeFail = false;
  const repaired = await harness.pageRequest('strategy.run', { input: { strategy_id: 'spy-jnk-z-reversion', ...FAIL_PARAMS } });
  assert.equal(repaired.ok, true, '修复后重试成功（失败 run 不挡重试）');
  assert.equal(repaired.idempotent, undefined);
  assert.notEqual(repaired.run_id, failed.run_id);
  const rerun2 = await harness.pageRequest('strategy.run', { input: { strategy_id: 'spy-jnk-z-reversion', ...FAIL_PARAMS } });
  assert.equal(rerun2.idempotent, true);
  assert.equal(rerun2.run_id, repaired.run_id);

  /* ---- b) status {strategy_id, limit:30}：runs 列表形状对齐 workspace ---- */
  const status = await harness.pageRequest('strategy.status', { input: { strategy_id: 'spy-jnk-z-reversion', limit: 30 } });
  assert.equal(status.ok, true);
  assert.ok(status.runs.length >= 4, '成功/幂等/导入/修复各留运行记录：实际 ' + status.runs.length);
  for (const key of ['metrics', 'data', 'summary', 'status', 'started_at']) {
    assert.ok(status.runs.every(r => Object.prototype.hasOwnProperty.call(r, key)), 'runs[] 必须含 ' + key);
  }
  assert.ok(status.runs.some(r => r.status === 'failed'), '失败记录在列表可见');
  assert.ok(status.runs.some(r => r.engine === 'import' && r.status === 'imported'), '导入记录在列表可见');

  /* ---- 工具面：strategy_backtest / list_strategies 路由 ---- */
  const toolList = await harness.toolCall('list_strategies', {});
  assert.equal(toolList.ok, true);
  assert.equal(toolList.strategies.length, 8);
  const toolRun = await harness.toolCall('strategy_backtest', { strategy_id: 'spy-jnk-z-reversion', ...RUN_PARAMS });
  assert.equal(toolRun.ok, true);
  assert.equal(toolRun.idempotent, true, '工具面同请求也命中幂等');
  const ghostTool = harness.toolCall('strategy_backtest', { strategy_id: 'ghost-id', engine: 'daily', strategy_params: { entry_z: -1 } });
  await assert.rejects(() => ghostTool, /NOT_FOUND|策略不存在/, '工具面对未知策略抛错');

  /* ---------- 宿主二：同一库再次 boot → 不新增版本 ---------- */
  const versionsBefore = db.prepare('SELECT COUNT(*) AS c FROM strategy_versions').get().c;
  const strategiesBefore = db.prepare('SELECT COUNT(*) AS c FROM strategies').get().c;
  const harness2 = createFlowHarness({ db, nodeRequest: createBacktestNodeProxy() });
  await harness2.waitBoot(strategiesBefore);
  await harness2.pageRequest('strategy.list', { input: {} });
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM strategies').get().c, strategiesBefore, '二次 boot 不新增策略');
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM strategy_versions').get().c, versionsBefore, '二次 boot 不新增版本');
  assert.equal(db.prepare("SELECT value FROM meta WHERE key = 'strategy_seeds_version'").get().value, String(Seeds.version));

  /* ---------- ingest_batch 参数形状：错误一目了然（第六棒） ---------- */
{
  const count = t => db.prepare('SELECT COUNT(*) AS c FROM ' + t).get().c;
  const msgs0 = count('messages'), batches0 = count('batches');
  const validBatch = { batch_id: 'rb-shape-ok-1', kind: 'manual', items: [{ logical_id: 'rb-shape-ok-1', kind: 'event', category: 'fact', title: '形状回归正常批次' }] };

  /* 多包一层：batch 里又含 batch 对象 → 点明多包 */
  await assert.rejects(
    () => harness.toolCall('ingest_batch', { batch: { batch: JSON.parse(JSON.stringify(validBatch)) } }),
    /多包了一层/);
  /* 批次被放在 input 字段下（页面通道形状）→ 点明放错位置 */
  await assert.rejects(
    () => harness.toolCall('ingest_batch', { input: JSON.parse(JSON.stringify(validBatch)) }),
    /input 字段下/);
  /* args 为空对象 → 无 batch_id 的定位错误 */
  await assert.rejects(
    () => harness.toolCall('ingest_batch', {}),
    /没有收到批次对象/);
  /* args.batch 是字符串 → 点明字符串化 */
  await assert.rejects(
    () => harness.toolCall('ingest_batch', { batch: JSON.stringify(validBatch) }),
    /batch 字段是字符串/);
  /* 四种形状全部零写入（不产生消息、不产生批次回执行） */
  assert.equal(count('messages'), msgs0, '形状错误零写入：messages');
  assert.equal(count('batches'), batches0, '形状错误零写入：batches');

  /* batch_id 存在但不合法 → 保留通用校验的现有文案（不吞成形状错误） */
  await assert.rejects(
    () => harness.toolCall('ingest_batch', { batch: { ...validBatch, batch_id: 'x' } }),
    /batch_id 必须是 4–128 位稳定标识/);
  assert.equal(count('messages'), msgs0, '非法 batch_id 零写入：messages');

  /* 正常形状不受影响：顶层与 batch 下两种都能入库 */
  const r1 = await harness.toolCall('ingest_batch', { batch: JSON.parse(JSON.stringify(validBatch)) });
  assert.equal(r1.ok, true);
  assert.equal(r1.written, 1);
  const r2 = await harness.toolCall('ingest_batch', { ...validBatch, batch_id: 'rb-shape-ok-2', items: [{ logical_id: 'rb-shape-ok-2', kind: 'event', category: 'fact', title: '形状回归顶层批次' }] });
  assert.equal(r2.ok, true);
  assert.equal(r2.written, 1);
  assert.equal(count('messages'), msgs0 + 2, '正常形状两条入库');
}

console.log('desk-strategy-flow.test.cjs PASS');
})().catch(e => { console.error(e && e.stack || e); process.exit(1); });
