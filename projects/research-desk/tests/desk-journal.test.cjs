'use strict';
/* desk-journal.test.cjs — A 组独立测试：desk-journal.js
 * 覆盖：模块形状（schema 为 SQL 字符串数组 + handle）、五步分析冻结（note_id+revision）、
 * 任务派发持久幂等（requestKey 稳定、done 重放、失败重试门控）、模型不静默错配
 * （目录缺 glm-5.3-flash 即 MODEL_UNAVAILABLE、acceptedConfig 不符即 model_mismatch）、
 * run 终态同步（completed/failed/reconciling/缺输出）、周复盘统计口径与缺盈亏如实、空窗口不派发。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const Core = require('../desk-core.js');
const DeskJournal = require('../desk-journal.js');

const NOW = '2026-11-29T09:00:00.000Z'; // 上海 2026-11-29 周日；上一个完整周 = 2026-11-16 ~ 2026-11-22

/* ---- 模块形状 ---- */
assert.equal(Array.isArray(DeskJournal.schema), true, 'schema 是数组');
for (const s of DeskJournal.schema) assert.equal(typeof s, 'string', 'schema 元素是 SQL 字符串');
assert.equal(typeof DeskJournal.handle, 'function');

/* ---- 建库：desk-core 迁移 + A 组表，双跑一次验幂等 ---- */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-journal-test-'));
const db = new DatabaseSync(path.join(tmp, 'journal.sqlite'));
for (const step of Core.MIGRATIONS) for (const sql of step.sql) db.exec(sql);
for (const round of [1, 2]) for (const sql of DeskJournal.schema) db.exec(sql);

async function dbSelect(sql, params) { return db.prepare(sql).all(...(params || [])); }
async function dbBatch(statements) {
  db.exec('BEGIN');
  try { for (const s of statements) db.prepare(s.sql).run(...(s.params || [])); db.exec('COMMIT'); return { ok: true }; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}
const ctx = { dbSelect, dbBatch, nowISO: () => NOW };

/* ---- 种子数据：日记 + 决定卡 + 风险设置 ---- */
function addNote(id, created, text, opts = {}) {
  db.prepare(`INSERT INTO notes (id, created_at, updated_at, revision, text_original, topics_json, symbols_json, context_json, verify_date, verify_question, status, outcome)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, created, opts.updated_at || created, opts.revision || 1, text,
      JSON.stringify(opts.topics || []), JSON.stringify(opts.symbols || []), null, opts.verify_date || null, opts.verify_question || null, opts.status || 'active', opts.outcome || null);
  db.prepare(`INSERT INTO note_versions (note_id, version, origin, text, context_json, created_at) VALUES (?,?,'user',?,?,?)`)
    .run(id, opts.revision || 1, text, null, created);
}
function addVersion(id, version, text, created) {
  db.prepare(`INSERT INTO note_versions (note_id, version, origin, text, context_json, created_at) VALUES (?,?,'user',?,?,?)`).run(id, version, text, null, created);
  db.prepare(`UPDATE notes SET revision = ?, updated_at = ?, text_original = ? WHERE id = ?`).run(version, created, text, id);
}
function addDecision(id, created, fields = {}) {
  db.prepare(`INSERT INTO decisions (id, created_at, updated_at, target, bucket, action, quantity, order_type, deadline_at, reason, bad_branch, invalidation, re_entry_condition, entry_price, risk_amount, thesis_id, status, fill_price, fill_quantity, fill_time, fill_source, realized_loss, loss_recorded_at, revoke_reason, has_new_fact, created_after_the_fact, resolved_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, created, fields.updated_at || created, fields.target || 'SLV', fields.bucket || 'O', fields.action || '继续观察',
      fields.quantity ?? null, fields.order_type || null, fields.deadline_at || null, fields.reason || null, fields.bad_branch || null,
      fields.invalidation || null, null, fields.entry_price ?? null, fields.risk_amount ?? null, fields.thesis_id || null,
      fields.status || 'decided', fields.fill_price ?? null, fields.fill_quantity ?? null, fields.fill_time || null,
      fields.fill_source || null, fields.realized_loss ?? null, null, fields.revoke_reason || null,
      fields.has_new_fact ?? 0, fields.created_after_the_fact ?? 0, fields.resolved_at || null);
}
addNote('n1', '2026-11-20T02:00:00.000Z', '观察：金银比走高，怀疑压制白银，下一验证看比值是否回落。', { topics: ['金银'], symbols: ['SLV'], verify_date: '2026-11-30', verify_question: '金银比是否回落' });
addNote('n2', '2026-11-18T03:00:00.000Z', 'VIX 走低，仓位不变。', { verify_date: '2026-11-20' });
addNote('n3', '2026-11-19T03:00:00.000Z', '只记录不判断。');
addNote('n4', '2026-11-21T03:00:00.000Z', '疑似国家队买入 588170。', { symbols: ['588170'] });
addDecision('d1', '2026-11-17T08:00:00.000Z', { target: 'SLV', action: '建立验证仓', status: 'filled', entry_price: 30, fill_price: 30.2, fill_quantity: 100, fill_time: '2026-11-18T14:00:00.000Z', fill_source: 'user_reported', realized_loss: -120, risk_amount: 500, reason: '金银比观察' });
addDecision('d2', '2026-11-18T09:00:00.000Z', { target: 'VST', action: '升级确认仓', status: 'filled', fill_price: 110, fill_time: '2026-11-19T15:00:00.000Z', fill_source: 'broker_confirmed' });
addDecision('d3', '2026-11-19T10:00:00.000Z', { target: 'SLV', action: '降级或退出', deadline_at: '2026-11-20T18:00:00+08:00', invalidation: '跌破 28（收紧）' });
addDecision('d4', '2026-11-20T10:00:00.000Z', { target: 'CRWV', action: '不投入' });
addDecision('d5', '2026-11-10T10:00:00.000Z', { target: 'AVGO', action: '继续观察' });
addDecision('d6', '2026-11-25T10:00:00.000Z', { target: 'TER', action: '继续观察' });
db.prepare('INSERT INTO risk_settings (id, r_amount, params_version, confirmed_at, updated_at) VALUES (1, 100000, ?, ?, ?)').run('v1', NOW, NOW);

/* ---- fake tasks（脚本化 SDK 行为 + 调用日志） ---- */
function mkErr(code, message) { const e = new Error(message || 'fake: ' + code); e.code = code; return e; }
function fakeTasks(opts = {}) {
  const calls = { create: [], send: [], getRun: [], readMessages: [], models: 0 };
  const t = {
    calls,
    capabilities: async () => ({ operations: ['models', 'create', 'send', 'getRun', 'readMessages'] }),
    models: async () => { calls.models++; return opts.catalog !== undefined ? opts.catalog : { models: [
      { label: 'GLM 5.3 Flash', route: { agentKind: 'codex', providerId: 'p1', model: 'glm-5.3-flash', effort: 'medium', fastMode: false } },
      { label: 'Other', route: { agentKind: 'codex', providerId: 'p1', model: 'other-model', effort: 'low' } }
    ] }; },
    create: async req => {
      calls.create.push(req);
      if (opts.createError) throw mkErr(opts.createError);
      return { taskId: 'task-' + calls.create.length, revision: 1 };
    },
    send: async req => {
      calls.send.push(req);
      if (opts.sendError) throw mkErr(opts.sendError);
      return { runId: 'run-' + calls.send.length };
    },
    getRun: async req => { calls.getRun.push(req); return typeof opts.runState === 'function' ? opts.runState(req) : { status: 'running' }; },
    readMessages: async req => { calls.readMessages.push(req); return typeof opts.messages === 'function' ? opts.messages(req) : { messages: [{ id: 'u1', role: 'user' }, { id: 'm-final', role: 'assistant', content: '## 一句话结论\n日线未知，判断待证伪。' }] }; }
  };
  return t;
}

(async () => {
  /* ---- 未知动作 ---- */
  await assert.rejects(() => DeskJournal.handle('journal.nope', {}, ctx), /未知动作/);

  /* ---- analyze 入参校验（先参数校验，后任务通道） ---- */
  await assert.rejects(() => DeskJournal.handle('journal.analyze', {}, ctx), /note_id/);
  await assert.rejects(() => DeskJournal.handle('journal.analyze', { note_id: 'n1', revision: 'x' }, ctx), /revision/);
  const ctxT = { ...ctx, tasks: fakeTasks() };
  await assert.rejects(() => DeskJournal.handle('journal.analyze', { note_id: 'missing' }, ctxT), /NOTE_NOT_FOUND|不存在/);
  await assert.rejects(() => DeskJournal.handle('journal.analyze', { note_id: 'n1', revision: 9 }, ctxT), /REVISION_NOT_FOUND|版本/);

  /* ---- analyze 派发：显式指定模型 + 冻结材料 + 幂等 ---- */
  const tasksA = fakeTasks();
  const r1 = await DeskJournal.handle('journal.analyze', { note_id: 'n1' }, { ...ctx, tasks: tasksA });
  assert.equal(r1.ok, true);
  assert.equal(r1.analysis.status, 'queued');
  assert.equal(r1.analysis.model.requested, 'glm-5.3-flash');
  assert.equal(r1.analysis.note_revision, 1);
  assert.equal(tasksA.calls.create.length, 1);
  assert.equal(tasksA.calls.create[0].route.model, 'glm-5.3-flash', 'create 显式携带 glm-5.3-flash 路由');
  assert.ok(tasksA.calls.create[0].requestKey.startsWith('jrn-ana-'));
  assert.equal(tasksA.calls.send.length, 1);
  const sendA = tasksA.calls.send[0];
  assert.ok(sendA.expectedRevision === 1, 'send 带 expectedRevision');
  assert.notEqual(sendA.requestKey, tasksA.calls.create[0].requestKey, 'create/send 用不同请求键');
  assert.ok(sendA.context.includes('金银比走高'), '上下文含冻结原文');
  assert.ok(sendA.context.includes('revision=1'), '上下文标明冻结版本');
  assert.ok(sendA.context.includes('五步'), '上下文含五步框架');
  assert.ok(sendA.context.includes('不把 ETF 申赎直接归因'), '上下文含红线');
  assert.ok(sendA.context.includes('## 三情景与证伪'), '上下文含固定输出节');
  assert.ok(sendA.context.includes('行情材料：未接入'), '无钩子时注明行情材料未接入');
  assert.ok(sendA.context.length <= 32768, 'context 不超宿主上限');
  assert.ok(r1.analysis.request_keys.create && r1.analysis.request_keys.send, '请求键已持久化');
  /* 幂等：同输入重放不再派发 */
  const r2 = await DeskJournal.handle('journal.analyze', { note_id: 'n1' }, { ...ctx, tasks: tasksA });
  assert.equal(tasksA.calls.create.length, 1, '进行中重放不重复派发');
  assert.equal(r2.resumed, true);

  /* ---- run 完成：终态同步 + 模型核对 + runs 记录 ---- */
  const doneState = { status: 'completed', outputMessageId: 'm-final', acceptedConfig: { model: 'glm-5.3-flash' } };
  const tasksB = fakeTasks({ runState: () => doneState });
  const r3 = await DeskJournal.handle('journal.analyze', { note_id: 'n1' }, { ...ctx, tasks: tasksB });
  assert.equal(r3.analysis.status, 'done');
  assert.equal(r3.analysis.model.verified, true, 'acceptedConfig 模型已核对');
  assert.ok(r3.analysis.result.text.includes('一句话结论'));
  assert.ok(r3.analysis.result.sections['一句话结论'].includes('待证伪'));
  const runRow = db.prepare("SELECT status, task_key FROM runs WHERE id = ?").get(r3.analysis.id);
  assert.equal(runRow.status, 'success');
  assert.equal(runRow.task_key, 'journal-analyze');
  /* done 后再调用：重放，不再派发 */
  const r4 = await DeskJournal.handle('journal.analyze', { note_id: 'n1' }, { ...ctx, tasks: tasksB });
  assert.equal(r4.replayed, true);
  assert.equal(r4.analysis.id, r3.analysis.id);

  /* ---- 冻结语义：日记更新到 v2 后，旧分析不变形、新分析用新版本 ---- */
  addVersion('n1', 2, '修订：金银比回落中，观察是否到前低。', '2026-11-27T01:00:00.000Z');
  const tasksC = fakeTasks({ runState: () => doneState });
  const r5 = await DeskJournal.handle('journal.analyze', { note_id: 'n1' }, { ...ctx, tasks: tasksC });
  assert.equal(r5.analysis.note_revision, 2, '不传 revision 时冻结当前版');
  assert.equal(tasksC.calls.create.length, 1, 'v2 是新输入，产生新分析');
  assert.ok(tasksC.calls.send[0].context.includes('金银比回落中'), 'v2 材料用新文本');
  assert.ok(!tasksC.calls.send[0].context.includes('怀疑压制白银'), 'v2 材料不含 v1 文本');
  const r6 = await DeskJournal.handle('journal.analyze', { note_id: 'n1', revision: 1 }, { ...ctx, tasks: tasksC });
  assert.equal(r6.replayed, true, '显式 revision=1 重放旧分析');
  assert.equal(tasksC.calls.create.length, 1);

  /* ---- 目录缺 glm-5.3-flash（被隐藏/未列出）：按显式兜底路由派发，由宿主裁决 ---- */
  {
    addNote('n-d1', '2026-11-26T03:00:00.000Z', '目录未列出 glm-5.3-flash 的兜底派发样例。', { symbols: ['SPY'] });
    const tasksD = fakeTasks({ catalog: { models: [{ label: 'Other', route: { agentKind: 'codex', providerId: 'p1', model: 'other-model' } }] } });
    const d1 = await DeskJournal.handle('journal.analyze', { note_id: 'n-d1' }, { ...ctx, tasks: tasksD });
    assert.equal(d1.ok, true);
    assert.equal(d1.analysis.status, 'queued', '目录未列出 → 兜底路由照常派发');
    assert.deepEqual(tasksD.calls.create[0].route, { agentKind: 'cc', providerId: 'glm', model: 'glm-5.3-flash' }, '兜底路由恰为 {cc, glm, glm-5.3-flash}');
    assert.equal(d1.analysis.model.resolved, 'glm-5.3-flash@glm');
    assert.equal(d1.analysis.model.source, 'fallback', '来源标记 fallback');
    assert.ok(d1.message && d1.message.includes('未列出') && d1.message.includes('显式路由'), '回执说明按显式路由派发、目录里没列');
    assert.equal(JSON.parse(db.prepare('SELECT result_meta_json m FROM journal_analyses WHERE id = ?').get(d1.analysis.id).m).model_source, 'fallback');
  }
  {
    const tasksD2 = fakeTasks({ catalog: [] });
    addNote('n-d2', '2026-11-26T03:01:00.000Z', '空目录同样走兜底。', { symbols: ['SPY'] });
    const d2 = await DeskJournal.handle('journal.analyze', { note_id: 'n-d2' }, { ...ctx, tasks: tasksD2 });
    assert.equal(d2.analysis.status, 'queued', '空目录也按兜底派发');
    assert.deepEqual(tasksD2.calls.create[0].route, { agentKind: 'cc', providerId: 'glm', model: 'glm-5.3-flash' });
  }
  {
    const t = fakeTasks({ catalog: [] });
    delete t.models;   /* models 不可用 → 退兜底而不是报错 */
    addNote('n-d3', '2026-11-26T03:02:00.000Z', 'models 不可用样例。', { symbols: ['SPY'] });
    const d3 = await DeskJournal.handle('journal.analyze', { note_id: 'n-d3' }, { ...ctx, tasks: t });
    assert.equal(d3.analysis.status, 'queued', 'models 不可用退兜底派发');
    assert.deepEqual(t.calls.create[0].route, { agentKind: 'cc', providerId: 'glm', model: 'glm-5.3-flash' });
  }
  {
    const t = fakeTasks({ catalog: [] });
    t.models = async () => { throw new Error('目录服务抖动（模拟）'); };
    addNote('n-d4', '2026-11-26T03:03:00.000Z', 'models 抛错样例。', { symbols: ['SPY'] });
    const d4 = await DeskJournal.handle('journal.analyze', { note_id: 'n-d4' }, { ...ctx, tasks: t });
    assert.equal(d4.analysis.status, 'queued', 'models 抛错退兜底派发');
    assert.deepEqual(t.calls.create[0].route, { agentKind: 'cc', providerId: 'glm', model: 'glm-5.3-flash' });
  }

  /* ---- 派发失败：permission 门控重试 ---- */
  const tasksE = fakeTasks({ createError: 'PERMISSION_DENIED' });
  const e1 = await DeskJournal.handle('journal.analyze', { note_id: 'n2' }, { ...ctx, tasks: tasksE });
  assert.equal(e1.analysis.status, 'failed');
  assert.equal(e1.analysis.error.kind, 'permission');
  assert.equal(tasksE.calls.create.length, 1);
  const e2 = await DeskJournal.handle('journal.analyze', { note_id: 'n2' }, { ...ctx, tasks: tasksE });
  assert.equal(tasksE.calls.create.length, 1, 'permission 失败不自动重派');
  assert.ok(e2.message.includes('retry'));
  const tasksE2 = fakeTasks({ createError: 'PERMISSION_DENIED' });
  const e3 = await DeskJournal.handle('journal.analyze', { note_id: 'n2', retry: true }, { ...ctx, tasks: tasksE2 });
  assert.equal(tasksE2.calls.create.length, 1, '显式 retry 才重派');
  assert.equal(e3.analysis.attempt, 2, 'attempt 递增');

  /* ---- run 失败：终态 execution，自动重试一次 ---- */
  const tasksF = fakeTasks({ runState: () => ({ status: 'failed', message: '额度不足（模拟）' }) });
  const f1 = await DeskJournal.handle('journal.analyze', { note_id: 'n3' }, { ...ctx, tasks: tasksF });
  assert.equal(f1.analysis.status, 'queued');
  const f2 = await DeskJournal.handle('journal.analysis', { analysis_id: f1.analysis.id }, { ...ctx, tasks: tasksF });
  assert.equal(f2.analysis.status, 'failed');
  assert.equal(f2.analysis.error.kind, 'execution');
  const runFail = db.prepare("SELECT status FROM runs WHERE id = ?").get(f1.analysis.id);
  assert.equal(runFail.status, 'failed', '失败进 runs 记录');
  const tasksF2 = fakeTasks({ runState: () => ({ status: 'running' }) });
  const f3 = await DeskJournal.handle('journal.analyze', { note_id: 'n3' }, { ...ctx, tasks: tasksF2 });
  assert.equal(f3.analysis.status, 'queued');
  assert.equal(f3.analysis.attempt, 2, 'execution 失败自动重试');

  /* ---- 模型错配：结果不采信 ---- */
  const tasksG = fakeTasks({ runState: () => ({ status: 'completed', outputMessageId: 'm-final', acceptedConfig: { model: 'other-model' } }) });
  const g1 = await DeskJournal.handle('journal.analyze', { note_id: 'n4' }, { ...ctx, tasks: tasksG });
  const g2 = await DeskJournal.handle('journal.analysis', { analysis_id: g1.analysis.id }, { ...ctx, tasks: tasksG });
  assert.equal(g2.analysis.status, 'failed');
  assert.equal(g2.analysis.error.kind, 'model_mismatch', '模型不符按错配终态拒绝');
  assert.equal(g2.analysis.result, null, '错配结果不返回');
  /* 无法核对模型：如实标注 verified=false，不冒充已核对 */
  const tasksG2 = fakeTasks({ runState: () => ({ status: 'completed', outputMessageId: 'm-final' }) });
  addVersion('n4', 2, '补充：仅为假设，待查公开持有人数据。', '2026-11-22T01:00:00.000Z');
  const g3 = await DeskJournal.handle('journal.analyze', { note_id: 'n4', revision: 2 }, { ...ctx, tasks: tasksG2 });
  assert.equal(g3.analysis.status, 'queued');
  const g4 = await DeskJournal.handle('journal.analysis', { analysis_id: g3.analysis.id }, { ...ctx, tasks: tasksG2 });
  assert.equal(g4.analysis.status, 'done');
  assert.equal(g4.analysis.model.verified, null, '宿主未回传模型字段 → verified=null（未核对，不冒充已核对）');

  /* ---- 模型目录形状兼容（真实宿主 tasks.models() 形状未知：文档只给 route 契约，其余按兜底摊平） ---- */
  addNote('n-c1', '2026-11-26T02:00:00.000Z', '目录形状 A：/agent-models 风格（id/agent/providerId）。', { symbols: ['SPY'] });
  addNote('n-c2', '2026-11-26T02:01:00.000Z', '目录形状 B：引擎名分组（下划线键）。', { symbols: ['SPY'] });
  addNote('n-c3', '2026-11-26T02:02:00.000Z', '目录形状 C：同名两条选来源 glm。', { symbols: ['SPY'] });
  addNote('n-c4', '2026-11-26T02:03:00.000Z', '目录形状 D：routes 数组自带完整 route。', { symbols: ['SPY'] });
  addNote('n-c5', '2026-11-26T02:04:00.000Z', '目录形状 E：带来源前缀与 [1m] 后缀。', { symbols: ['SPY'] });
  addNote('n-c6', '2026-11-26T02:05:00.000Z', '目录形状 F：items 键 + modelId 字段。', { symbols: ['SPY'] });
  const routeOf = async (noteId, catalog) => {
    const t = fakeTasks({ catalog });
    await DeskJournal.handle('journal.analyze', { note_id: noteId }, { ...ctx, tasks: t });
    return t.calls.create[0] ? t.calls.create[0].route : null;
  };
  {
    const r = await routeOf('n-c1', { models: [{ id: 'glm-5.3-flash', agent: 'claude-code', providerId: 'glm', defaultEffort: 'high', supportsFastMode: false }] });
    assert.equal(r.model, 'glm-5.3-flash'); assert.equal(r.providerId, 'glm'); assert.equal(r.agentKind, 'cc'); assert.equal(r.effort, 'high');
  }
  {
    const r = await routeOf('n-c2', { claude_code: [{ model: 'glm-5.3-flash', providerId: 'glm' }], codex: [{ model: 'gpt-x', providerId: 'p' }] });
    assert.equal(r.agentKind, 'cc', '分组键 claude_code 归一为 cc'); assert.equal(r.model, 'glm-5.3-flash'); assert.equal(r.providerId, 'glm');
  }
  {
    const r = await routeOf('n-c3', { 'claude-code': [{ id: 'z-ai/glm-5.3-flash', providerId: 'xd' }, { id: 'glm-5.3-flash', providerId: 'glm' }] });
    assert.equal(r.providerId, 'glm', '同名两条优先来源 glm'); assert.equal(r.model, 'glm-5.3-flash');
  }
  {
    const r = await routeOf('n-c4', { routes: [{ agentKind: 'cc', providerId: 'glm', model: 'glm-5.3-flash', effort: 'high', fastMode: false }] });
    assert.deepEqual(r, { agentKind: 'cc', providerId: 'glm', model: 'glm-5.3-flash', effort: 'high', fastMode: false }, '自带完整 route 原样保留');
  }
  {
    const r = await routeOf('n-c5', [{ agentKind: 'cc', model: 'z-ai/glm-5.3-flash', providerId: 'xd' }, { agentKind: 'cc', model: 'glm-5.3-flash[1m]', providerId: 'glm' }]);
    assert.equal(r.providerId, 'glm', '前缀/[1m] 归一后命中，且优先 glm');
    assert.equal(r.model, 'glm-5.3-flash[1m]', 'route.model 保留目录原始名（Host 按真实 id 校验）');
  }
  {
    const r = await routeOf('n-c6', { items: [{ modelId: 'glm-5.3-flash', providerId: 'glm', agent: 'pi' }] });
    assert.equal(r.agentKind, 'pi', 'agent 字段也认'); assert.equal(r.model, 'glm-5.3-flash'); assert.equal(r.providerId, 'glm');
  }
  {
    /* 宿主拒绝兜底路由 → failed(kind=model) + 可操作提示 + 目录摘要进 details；不自动重派 */
    addNote('n-c7', '2026-11-26T02:06:00.000Z', '宿主拒绝路由的样例。', { symbols: ['SPY'] });
    const bad = { claude_code: [{ id: 'gpt-5', providerId: 'p' }], codex: [{ id: 'o3', providerId: 'q' }] };
    const t = fakeTasks({ catalog: bad, createError: 'ROUTE_UNAVAILABLE' });
    const h = await DeskJournal.handle('journal.analyze', { note_id: 'n-c7' }, { ...ctx, tasks: t });
    assert.equal(h.analysis.status, 'failed');
    assert.equal(h.analysis.error.kind, 'model');
    assert.ok(h.analysis.error.message.includes('宿主拒绝了 glm-5.3-flash@glm'), '错误含被拒路由');
    assert.ok(h.analysis.error.message.includes('取消隐藏该模型'), '错误含可操作提示');
    assert.ok(h.analysis.error.details && h.analysis.error.details.catalog.includes('claude_code'), '目录摘要进 error.details');
    assert.equal(t.calls.create.length, 1);
    const h2 = await DeskJournal.handle('journal.analyze', { note_id: 'n-c7' }, { ...ctx, tasks: t });
    assert.equal(t.calls.create.length, 1, 'model 类失败不自动重派');
    assert.ok(h2.message.includes('retry'));
    const t2 = fakeTasks({ catalog: bad, createError: 'ROUTE_UNAVAILABLE' });
    const h3 = await DeskJournal.handle('journal.analyze', { note_id: 'n-c7', retry: true }, { ...ctx, tasks: t2 });
    assert.equal(h3.analysis.attempt, 2, '显式 retry 才重派');
  }
  {
    /* 宿主回传 acceptedConfig.model 带前缀/后缀 → 归一后一致，不误判 model_mismatch */
    const t = fakeTasks({ runState: () => ({ status: 'completed', outputMessageId: 'm-final', acceptedConfig: { model: 'z-ai/glm-5.3-flash[1m]' } }) });
    const h = await DeskJournal.handle('journal.analyze', { note_id: 'n-c7', retry: true }, { ...ctx, tasks: t });
    const s = await DeskJournal.handle('journal.analysis', { analysis_id: h.analysis.id }, { ...ctx, tasks: t });
    assert.equal(s.analysis.status, 'done', '带前缀的实际模型不误判错配');
    assert.equal(s.analysis.model.verified, true);
  }
  {
    /* 目录命中时来源标记 catalog，model.resolved 写实际选中 */
    const t = fakeTasks();   /* 默认目录含 glm-5.3-flash@p1 */
    addNote('n-d6', '2026-11-26T03:04:00.000Z', '目录命中样例。', { symbols: ['SPY'] });
    const d6 = await DeskJournal.handle('journal.analyze', { note_id: 'n-d6' }, { ...ctx, tasks: t });
    assert.equal(d6.analysis.model.source, 'catalog');
    assert.equal(d6.analysis.model.resolved, 'glm-5.3-flash@p1');
  }

  /* ---- reconciling / 缺输出：不冒充终态 ---- */
  const tasksH = fakeTasks({ runState: () => ({ status: 'reconciling' }) });
  const h1 = await DeskJournal.handle('journal.analyze', { note_id: 'n3', revision: 1 }, { ...ctx, tasks: tasksH });
  const h2 = await DeskJournal.handle('journal.analysis', { analysis_id: h1.analysis.id }, { ...ctx, tasks: tasksH });
  assert.ok(h2.analysis.status === 'running' || h2.analysis.status === 'queued', 'reconciling 不判终态');
  const tasksH2 = fakeTasks({ runState: () => ({ status: 'completed' }) });
  addVersion('n3', 2, '记录二。', '2026-11-23T01:00:00.000Z');
  const h3 = await DeskJournal.handle('journal.analyze', { note_id: 'n3' }, { ...ctx, tasks: tasksH2 });
  assert.equal(h3.analysis.status, 'queued');
  const h5 = await DeskJournal.handle('journal.analysis', { analysis_id: h3.analysis.id }, { ...ctx, tasks: tasksH2 });
  assert.equal(h5.analysis.status, 'failed', '完成但缺最终消息 ID → 如实失败');

  /* ---- 超长日记：context 不超限 ---- */
  addNote('n6', '2026-11-25T05:00:00.000Z', '长'.repeat(40000));
  const tasksI = fakeTasks();
  await DeskJournal.handle('journal.analyze', { note_id: 'n6' }, { ...ctx, tasks: tasksI });
  assert.ok(tasksI.calls.send[0].context.length <= 32768, '超长材料被截断到上限内');

  /* ---- journal.analysis 列表查询 ---- */
  const list1 = await DeskJournal.handle('journal.analysis', { note_id: 'n1' }, { ...ctx, tasks: fakeTasks() });
  assert.ok(list1.analyses.length >= 2);
  assert.ok(list1.analyses.every(a => a.note_id === 'n1'));
  const none = await DeskJournal.handle('journal.analysis', { analysis_id: 'nope' }, { ...ctx, tasks: fakeTasks() });
  assert.equal(none.analysis, null);

  /* ---- review 入参校验 ---- */
  const ctxT3 = { ...ctx, tasks: fakeTasks() };
  await assert.rejects(() => DeskJournal.handle('journal.review', { from: '2026-11-20' }, ctxT3), /from 与 to/);
  await assert.rejects(() => DeskJournal.handle('journal.review', { from: '2026-11-20', to: '2026-11-10' }, ctxT3), /from 不得晚于/);
  await assert.rejects(() => DeskJournal.handle('journal.review', { from: '2026-11-01', to: '2026-12-15' }, ctxT3), /31/);
  await assert.rejects(() => DeskJournal.handle('journal.review', { week_end: '2026/11/22' }, ctxT3), /YYYY-MM-DD|格式/);

  /* ---- review.latest：空库 ---- */
  const latest0 = await DeskJournal.handle('journal.review.latest', {}, { ...ctx, tasks: fakeTasks() });
  assert.equal(latest0.review, null);

  /* ---- review：默认上一个完整周（2026-11-16 ~ 2026-11-22） ---- */
  const tasksJ = fakeTasks();
  const w1 = await DeskJournal.handle('journal.review', {}, { ...ctx, tasks: tasksJ });
  assert.equal(w1.review.week_start, '2026-11-16');
  assert.equal(w1.review.week_end, '2026-11-22');
  assert.equal(tasksJ.calls.create.length, 1);
  assert.equal(tasksJ.calls.create[0].route.model, 'glm-5.3-flash');
  const wStats = w1.review.stats;
  assert.equal(wStats.decisions.total, 4, '窗口 11-16~11-22 只含 d1-d4');
  assert.equal(wStats.decisions.by_action['建立验证仓'], 1);
  assert.equal(wStats.decisions.risk_adding, 2);
  assert.equal(wStats.decisions.risk_reducing, 1);
  assert.equal(wStats.decisions.untraded_samples, 1, '不投入/继续观察算未交易样本（窗口内仅 d4）');
  assert.equal(wStats.fills.total, 2);
  assert.equal(wStats.fills.with_realized_loss, 1);
  assert.equal(wStats.fills.missing_realized_loss, 1, '缺盈亏笔数如实');
  assert.equal(wStats.fills.realized_loss_known_sum, -120);
  assert.equal(wStats.notes.total, 4, '窗口内日记 n1(11-20) n2(11-18) n3(11-19) n4(11-21)');
  assert.equal(wStats.notes.verify_due_in_window, 1, 'n2 验证日 11-20 在窗口');
  assert.equal(wStats.notes.verify_overdue_carried, 0, '11-10 无过期验证');
  assert.ok(wStats.risk.r_ready === true && wStats.risk.r_amount === 100000);
  const wSend = tasksJ.calls.send[0];
  assert.ok(wSend.context.includes('四象限'), '复盘提示词含四象限');
  assert.ok(wSend.context.includes('禁止以最终盈亏直接反推'), '含不以盈亏反推原则');
  assert.ok(wSend.context.includes('金银比回落中'), '含日记摘录（n1 当前版文本）');
  assert.ok(wSend.context.includes('"total":4'), '含确定性统计');
  assert.ok(wSend.context.includes('## 四、验证改进草稿'), '含验证改进草稿节');
  assert.ok(wSend.context.length <= 32768);
  /* 重放幂等：进行中的同输入重放不重复派发 */
  const w2 = await DeskJournal.handle('journal.review', {}, { ...ctx, tasks: tasksJ });
  assert.equal(w2.resumed, true, '进行中重放续读同一轮');
  assert.equal(tasksJ.calls.create.length, 1);
  /* week_end 指定：窗口内日记有修订 → 指纹变化 → 新一轮，随后同步到完成 */
  const tasksJ2 = fakeTasks({ runState: () => doneState });
  const w3 = await DeskJournal.handle('journal.review', { week_end: '2026-11-22' }, { ...ctx, tasks: tasksJ2 });
  assert.equal(w3.review.week_start, '2026-11-16');
  assert.equal(tasksJ2.calls.create.length, 0, '窗口与数据都未变 → 续读同一轮');
  assert.equal(w3.resumed, true);
  addVersion('n2', 2, 'VIX 走低补充：观察是否跌破 14。', '2026-11-26T01:00:00.000Z');
  const w3c = await DeskJournal.handle('journal.review', { week_end: '2026-11-22' }, { ...ctx, tasks: tasksJ2 });
  assert.equal(tasksJ2.calls.create.length, 1, '窗口内数据变化 → 新一轮复盘');
  const w3b = await DeskJournal.handle('journal.review.latest', {}, { ...ctx, tasks: tasksJ2 });
  assert.equal(w3b.review.id, w3c.review.id);
  assert.equal(w3b.review.status, 'done');

  /* ---- review 空窗口：不派发模型任务 ---- */
  const tasksK = fakeTasks();
  const w4 = await DeskJournal.handle('journal.review', { from: '2027-01-04', to: '2027-01-10' }, { ...ctx, tasks: tasksK });
  assert.equal(w4.review.status, 'done');
  assert.equal(tasksK.calls.create.length, 0, '空窗口不派发');
  assert.ok(w4.review.result.text.includes('没有决定卡'));
  const latest1 = await DeskJournal.handle('journal.review.latest', {}, { ...ctx, tasks: fakeTasks() });
  assert.equal(latest1.review.id, w4.review.id, 'latest 返回最近一次');

  /* ---- review 派发失败门控 ---- */
  const tasksL = fakeTasks({ createError: 'PERMISSION_DENIED' });
  const w5 = await DeskJournal.handle('journal.review', { week_end: '2026-11-15' }, { ...ctx, tasks: tasksL });
  assert.equal(w5.review.status, 'failed');
  assert.equal(w5.review.error.kind, 'permission');
  const w6 = await DeskJournal.handle('journal.review', { week_end: '2026-11-15' }, { ...ctx, tasks: tasksL });
  assert.equal(tasksL.calls.create.length, 1, '失败不自动重派');
  assert.ok(w6.message.includes('retry'));

  /* ================= 行情材料钩子（ctx.marketBrief，可选） ================= */
  const briefCalls = [];
  const mkBrief = (fp, text, universe) => async want => {
    briefCalls.push(want);
    return { ok: true, fingerprint: fp, generated_at: NOW, text,
      universe: universe || ['SPY', 'QQQ', 'SLV', 'GLD', 'JNK'], mentioned: want.symbols, skipped: [] };
  };
  addNote('n7', '2026-11-24T02:00:00.000Z', '观察：SPY 高位缩量，想验证回踩 SMA50 是否守住。', { symbols: ['SPY'], topics: ['大盘'] });
  const BRIEF_TEXT = 'SPY 收盘 570.0（2026-11-27，Alpaca SIP）；SMA50=561.2（2026-11-27）；60 日高 572.1（2026-11-26）；近 30 天官方事实：无个股公告。';

  /* 接入材料：出现在派发上下文，fingerprint 进 hash */
  const tasksM = fakeTasks();
  const m1 = await DeskJournal.handle('journal.analyze', { note_id: 'n7' }, { ...ctx, tasks: tasksM, marketBrief: mkBrief('2026-11-27', BRIEF_TEXT) });
  assert.equal(m1.analysis.status, 'queued');
  assert.deepEqual(briefCalls[0], { symbols: ['SPY'], topics: ['大盘'] }, '钩子收到日记标的与主题');
  const mSend = tasksM.calls.send[0];
  assert.ok(mSend.context.includes('=== 行情与事实材料'), '派发上下文含行情材料节');
  assert.ok(mSend.context.includes('SMA50=561.2'), 'brief.text 进入上下文');
  assert.ok(!mSend.context.includes('行情材料：未接入'), '接入时不再写未接入');
  assert.ok(mSend.text.includes('只使用【材料】与【行情与事实材料】中的信息'), '材料口径文案更新（任务正文）');
  assert.ok(mSend.text.includes('期权、期货、持仓成本、个股基本面数字'), '缺失即未知的口径写进任务正文');
  assert.ok(mSend.context.includes('60 日高低、SMA50'), '结构与位置要求引用行情数字');
  assert.ok(mSend.context.includes('## 可操作标的（JSON）'), '提示词含第七节标题');
  assert.ok(mSend.context.includes('"scenario"'), '提示词含候选字段示例');
  assert.ok(mSend.context.includes('最多 5 条'), '提示词含候选上限');

  /* fingerprint 变化 → 同一版日记生成新分析，不再续读旧轮 */
  const tasksM2 = fakeTasks();
  const m2 = await DeskJournal.handle('journal.analyze', { note_id: 'n7' }, { ...ctx, tasks: tasksM2, marketBrief: mkBrief('2026-11-28', BRIEF_TEXT) });
  assert.equal(tasksM2.calls.create.length, 1, '行情日变化 → 新一轮分析');
  assert.notEqual(m2.analysis.id, m1.analysis.id);

  /* 钩子抛错与缺失：同口径 hash（同输入续读同一条，不新建）；抛错按未接入标注 */
  addNote('n8', '2026-11-24T03:00:00.000Z', '观察：JNK 走弱。', { symbols: ['JNK'] });
  const tasksN = fakeTasks();
  const n1r = await DeskJournal.handle('journal.analyze', { note_id: 'n8' }, { ...ctx, tasks: tasksN, marketBrief: async () => { throw new Error('brief boom'); } });
  assert.equal(n1r.analysis.status, 'queued', '钩子抛错照常派发');
  assert.ok(tasksN.calls.send[0].context.includes('行情材料：未接入'), '抛错按未接入标注');
  const n2r = await DeskJournal.handle('journal.analyze', { note_id: 'n8' }, { ...ctx, tasks: tasksN });
  assert.equal(n2r.resumed, true, '无钩子与钩子抛错同 hash → 续读同一条');
  assert.equal(n2r.analysis.id, n1r.analysis.id);
  assert.equal(tasksN.calls.create.length, 1, 'hash 同口径：不新建分析');

  /* 钩子返回 null → 未接入 */
  const tasksN2 = fakeTasks();
  addNote('n9', '2026-11-24T04:00:00.000Z', '观察：利率上行。');
  const n3r = await DeskJournal.handle('journal.analyze', { note_id: 'n9' }, { ...ctx, tasks: tasksN2, marketBrief: async () => null });
  assert.ok(tasksN2.calls.send[0].context.includes('行情材料：未接入'), '返回 null 按未接入');

  /* 预算：超长日记（截到 16000）+ 9000 字行情 ≤ 30000 */
  const tasksN3 = fakeTasks();
  const BIG_BRIEF = 'M'.repeat(9000);
  const n4r = await DeskJournal.handle('journal.analyze', { note_id: 'n6' }, { ...ctx, tasks: tasksN3, marketBrief: mkBrief('2026-11-27', BIG_BRIEF) });
  const n4send = tasksN3.calls.send[0];
  assert.ok(n4send.context.length <= 30000, '日记+9000 字行情不超过 30000 预算');
  assert.ok(n4send.context.includes('[原文超长'), '超长日记截断并注明');

  /* ================= 第七节：可操作标的（JSON）解析与校验 ================= */
  const CAND_OK = [
    '## 一句话结论',
    '日线结构偏多（行情日 2026-11-27）。',
    '## 可操作标的（JSON）',
    '```json',
    '[',
    '{"symbol":"SPY","stance":"偏多","zone":"561–572","logic":"回踩 SMA50 未破","steps":{"trend":"日线 HH/HL","level":"SMA50 561.2（2026-11-27）","reaction":"缩量回踩后收复","driver":"流动性宽松","scenario":"上破 572 看 585；跌破 561 转观察"}},',
    '{"symbol":"FAKECOIN","stance":"偏多","zone":"1–2","logic":"越界标的","steps":{"trend":"a","level":"b","reaction":"c","driver":"d","scenario":"e"}},',
    '{"symbol":"SPY","stance":"重仓","zone":"1","logic":"stance 非法","steps":{"trend":"a","level":"b","reaction":"c","driver":"d","scenario":"e"}},',
    '{"symbol":"SPY","stance":"观察","zone":"1","logic":"缺 steps"}',
    ']',
    '```',
    '下一次更新触发器：跌破 SMA50。',
    '待验证清单：回踩是否缩量。'
  ].join('\n');
  const doneWith = content => fakeTasks({ runState: () => ({ status: 'completed', outputMessageId: 'm-final', acceptedConfig: { model: 'glm-5.3-flash' } }),
    messages: () => ({ messages: [{ id: 'm-final', role: 'assistant', content }] }) });

  /* m2 的 queued 行带 fp=2026-11-28 与派发时 universe，续读同轮补终态 → 候选逐条校验 */
  const tasksCand = doneWith(CAND_OK);
  const c1 = await DeskJournal.handle('journal.analyze', { note_id: 'n7' }, { ...ctx, tasks: tasksCand, marketBrief: mkBrief('2026-11-28', BRIEF_TEXT, ['SPY', 'QQQ']) });
  assert.equal(c1.analysis.status, 'done');
  assert.equal(c1.analysis.result.candidates.length, 1, '只有合格候选保留');
  const cand0 = c1.analysis.result.candidates[0];
  assert.equal(cand0.symbol, 'SPY');
  assert.equal(cand0.stance, '偏多');
  assert.equal(cand0.zone, '561–572');
  assert.equal(cand0.logic, '回踩 SMA50 未破');
  assert.deepEqual(Object.keys(cand0.steps), ['trend', 'level', 'reaction', 'driver', 'scenario']);
  assert.equal(cand0.steps.level, 'SMA50 561.2（2026-11-27）');
  const cNote = c1.analysis.result.candidates_note || '';
  assert.ok(cNote.includes('丢弃第 2 条') && cNote.includes('symbol 不在行情材料清单'), '越界 symbol 丢弃并写原因');
  assert.ok(cNote.includes('stance 非法'), '越界 stance 丢弃并写原因');
  assert.ok(cNote.includes('steps 缺'), '缺 steps 丢弃并写原因');
  assert.ok(c1.analysis.result.sections['可操作标的（JSON）'].includes('"scenario"'), 'JSON 代码块完整保留在 sections，不误判为标题');

  /* JSON 损坏 → [] + 解析失败 note */
  addNote('n10', '2026-11-24T05:00:00.000Z', '观察：候选损坏样本。');
  const tasksCB = doneWith('## 一句话结论\nx。\n## 可操作标的（JSON）\n```json\n[{"symbol":"SPY" \n```\n');
  const c2a = await DeskJournal.handle('journal.analyze', { note_id: 'n10' }, { ...ctx, tasks: tasksCB, marketBrief: mkBrief('2026-11-27', BRIEF_TEXT) });
  const c2 = await DeskJournal.handle('journal.analysis', { analysis_id: c2a.analysis.id }, { ...ctx, tasks: tasksCB });
  assert.equal(c2.analysis.status, 'done');
  assert.deepEqual(c2.analysis.result.candidates, []);
  assert.ok(c2.analysis.result.candidates_note.includes('JSON 解析失败'), '损坏 JSON 写明原因');

  /* 空数组 → [] + 未给出候选 note */
  addNote('n11', '2026-11-24T06:00:00.000Z', '观察：空数组样本。');
  const tasksCE = doneWith('## 一句话结论\nx。\n## 可操作标的（JSON）\n```json\n[]\n```\n');
  const c3a = await DeskJournal.handle('journal.analyze', { note_id: 'n11' }, { ...ctx, tasks: tasksCE, marketBrief: mkBrief('2026-11-27', BRIEF_TEXT) });
  const c3 = await DeskJournal.handle('journal.analysis', { analysis_id: c3a.analysis.id }, { ...ctx, tasks: tasksCE });
  assert.deepEqual(c3.analysis.result.candidates, []);
  assert.ok(c3.analysis.result.candidates_note.includes('未给出候选'), '空数组写明原因');

  /* 无行情材料派发（universe 未知）→ 有候选也全部丢弃 */
  addNote('n12', '2026-11-24T07:00:00.000Z', '观察：无行情材料样本。', { symbols: ['SPY'] });
  const tasksCF = doneWith(CAND_OK);
  const c4a = await DeskJournal.handle('journal.analyze', { note_id: 'n12' }, { ...ctx, tasks: tasksCF });
  const c4 = await DeskJournal.handle('journal.analysis', { analysis_id: c4a.analysis.id }, { ...ctx, tasks: tasksCF });
  assert.deepEqual(c4.analysis.result.candidates, [], 'universe 未知时全部丢弃');
  assert.ok(c4.analysis.result.candidates_note.includes('标的清单未知'), '无行情材料写明丢弃原因');

  /* 结果无第七节（含历史行为）→ [] + 「该分析未包含结构化候选」 */
  assert.deepEqual(r4.analysis.result.candidates, [], '无第七节候选为空');
  assert.equal(r4.analysis.result.candidates_note, '该分析未包含结构化候选');
  assert.equal(c2.analysis.result.text.includes('一句话结论'), true);

  /* ================= 生产接线契约（main.js 侧） ================= */
  /* main.js 以 <script> 加载 desk-journal.js 后取全局 DeskJournal；featureContext 传
   * dbSelect/dbBatch/noteSave/listUpdates/tasks/library/nowISO/node/nodeRequest。
   * 这里校验接线契约：文件在加载列表、页面动作已登记、工具路由到 journal.review、
   * 以及模块在「完整 featureContext 形状」下可运行（多余 ctx 字段被忽略）。 */
  const vm = require('node:vm');
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.ok(mainSrc.includes("'desk-journal.js'"), 'main.js 模块加载列表包含 desk-journal.js');
  const pageSeg = mainSrc.slice(mainSrc.indexOf('PAGE_ACTIONS'), mainSrc.indexOf('];', mainSrc.indexOf('PAGE_ACTIONS')));
  for (const a of ['journal.analyze', 'journal.analysis', 'journal.review', 'journal.review.latest']) {
    assert.ok(pageSeg.includes("'" + a + "'"), 'PAGE_ACTIONS 登记动作 ' + a);
  }
  assert.ok(mainSrc.includes("DeskJournal.handle('journal.review', args, featureContext())"), 'journal_weekly_review 工具路由到 journal.review');
  assert.ok(mainSrc.includes('DeskJournal.handle(m.action, m.input || {}, featureContext())'), '页面 journal.* 动作路由到 DeskJournal.handle(action, input, ctx)');
  assert.ok(mainSrc.includes('Array.isArray(DeskJournal.schema) ? DeskJournal.schema : []'), 'boot 迁移接线 DeskJournal.schema');

  /* featureContext 全形状冒烟：node/nodeRequest/noteSave/listUpdates/library 存在但本模块不依赖 */
  const fullCtx = { ...ctx, tasks: fakeTasks({ runState: () => doneState }),
    noteSave: async () => { throw new Error('本模块不得调用 noteSave'); },
    listUpdates: async () => { throw new Error('本模块不得调用 listUpdates'); },
    library: async () => { throw new Error('本模块不得写 Library'); },
    node: undefined, nodeRequest: async () => { throw new Error('本模块不得用 node 通道'); } };
  const sm1 = await DeskJournal.handle('journal.analyze', { note_id: 'n2', revision: 1, retry: true }, fullCtx);
  const sm2 = await DeskJournal.handle('journal.analysis', { analysis_id: sm1.analysis.id }, fullCtx);
  assert.equal(sm2.analysis.status, 'done');
  const sm3 = await DeskJournal.handle('journal.review.latest', {}, fullCtx);
  assert.ok(sm3.ok && sm3.review, 'review.latest 在完整 ctx 下可用');
  /* vm 里以全局 const 形状加载（模拟 <script> 注入），确认 typeof 探测可用 */
  const src = fs.readFileSync(path.join(__dirname, '..', 'desk-journal.js'), 'utf8');
  const sandbox = { module: { exports: {} }, console, JSON };
  vm.runInContext(src, vm.createContext(sandbox));
  const loaded = sandbox.module.exports;
  assert.equal(typeof loaded.handle, 'function', 'CommonJS 导出可用（tests require 路径）');
  assert.ok(Array.isArray(loaded.schema));
  assert.ok(/const DeskJournal = \(\(\) => \{/.test(src) && src.includes('return { schema, handle }'), '模块形状 const DeskJournal=(()=>{…return {schema,handle}})()');

  console.log('PASS: schema 形状、五步冻结分析、requestKey 持久幂等、模型不静默错配、run 终态同步、失败重试门控、周复盘统计与缺盈亏如实、空窗口不派发、超长材料截断、行情钩子（材料进上下文/fingerprint 换轮/抛错缺失同口径/预算 30000）、第七节候选（逐条校验/损坏 JSON/空数组/universe 未知丢弃/无第七节）、main.js 接线契约');
})().catch(e => { console.error('FAIL:', e && e.message); if (process.env.JDBG) console.error(e && e.stack); process.exit(1); });
