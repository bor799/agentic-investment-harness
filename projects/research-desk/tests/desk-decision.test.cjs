'use strict';
/* desk-decision.test.cjs — 决定卡纯逻辑：校验（含 O 侧必填与失效价推算）、状态迁移、
 * Asia/Shanghai 第几天与超时口径、预算三项、逐条二元规则、24 小时冻结、
 * daily_check 静默与提醒两种输出（含预算行）。 */
const assert = require('node:assert/strict');
const Core = require('../desk-core.js');

/* ---------- 失效价提取：只认明确价格，含糊表述一律 null ---------- */
assert.equal(Core.parseInvalidationPrice('跌破 28'), 28);
assert.equal(Core.parseInvalidationPrice('跌破28.5'), 28.5);
assert.equal(Core.parseInvalidationPrice('低于 27.4'), 27.4);
assert.equal(Core.parseInvalidationPrice('失守 26'), 26);
assert.equal(Core.parseInvalidationPrice('28'), 28);
assert.equal(Core.parseInvalidationPrice('≤28.5'), 28.5);
assert.equal(Core.parseInvalidationPrice('28.5元'), 28.5);
assert.equal(Core.parseInvalidationPrice('28.5 以下'), 28.5);
assert.equal(Core.parseInvalidationPrice('28 以下清仓'), 28);
assert.equal(Core.parseInvalidationPrice('跌破 20 日均线'), null, '「20 日」是均线参数不是价格');
assert.equal(Core.parseInvalidationPrice('跌破 MA20'), null, 'MA20 不是价格');
assert.equal(Core.parseInvalidationPrice('跌破前低'), null, '无价格不猜');
assert.equal(Core.parseInvalidationPrice('跌破 28 元'), 28, '「元」是合法后缀');
assert.equal(Core.parseInvalidationPrice(''), null);
assert.equal(Core.parseInvalidationPrice(null), null);

/* ---------- 字段校验 ---------- */
let v = Core.validateDecision({ action: '不投入' });
assert.equal(v.ok, false);
assert.ok(v.errors.some(e => e.includes('target')), '缺 target 要报');
v = Core.validateDecision({ target: 'X', action: '梭哈' });
assert.equal(v.ok, false);
assert.ok(v.errors.some(e => e.includes('六档')), '非法动作要报');

/* 降级或退出：deadline_at 与 bad_branch 必填；纯日期按上海日终归一 */
v = Core.validateDecision({ target: 'VST', action: '降级或退出' });
assert.equal(v.ok, false);
assert.ok(v.errors.some(e => e.includes('deadline_at')));
assert.ok(v.errors.some(e => e.includes('bad_branch')));
v = Core.validateDecision({ target: 'VST', action: '降级或退出', deadline_at: '2026-11-27', bad_branch: '尾盘市价出' });
assert.equal(v.ok, true);
assert.equal(v.normalized.deadline_at, '2026-11-27T23:59:59+08:00', '纯日期 = 上海当日 23:59:59');
assert.equal(v.normalized.bucket, 'O', '缺省桶为 O');

/* 加风险：reason 与 invalidation 必填 */
v = Core.validateDecision({ target: 'VST', action: '建立验证仓', thesis_id: 't1', risk_amount: 400 });
assert.equal(v.ok, false);
assert.ok(v.errors.some(e => e.includes('reason')));
assert.ok(v.errors.some(e => e.includes('invalidation')));

/* O 侧加风险：thesis_id 与 risk_amount 必填（任一未知视同不增加风险） */
v = Core.validateDecision({ target: 'VST', action: '建立验证仓', reason: 'r', invalidation: '跌破 28' });
assert.equal(v.ok, false);
assert.ok(v.errors.some(e => e.includes('thesis_id')), 'O 侧缺 thesis_id 要报');
assert.ok(v.errors.some(e => e.includes('risk_amount')), 'O 侧缺 risk_amount 要报');
v = Core.validateDecision({ target: 'VST', action: '建立验证仓', reason: 'r', invalidation: '跌破 28', thesis_id: 't1' });
assert.equal(v.ok, false);
assert.ok(v.errors.some(e => e.includes('risk_amount') && e.includes('推算')), '无推算要素时提示两条路');

/* 推算：|30 − 28| × 100 = 200 */
v = Core.validateDecision({ target: 'VST', action: '建立验证仓', reason: 'r', invalidation: '跌破 28', thesis_id: 't1', entry_price: 30, quantity: 100 });
assert.equal(v.ok, true, '可推算时不必显式给 risk_amount：' + v.errors.join(';'));
assert.equal(v.normalized.risk_amount, 200);
assert.equal(v.normalized.risk_amount_derived.invalidation_price, 28);
assert.equal(v.normalized.risk_amount_derived.quantity, 100);
/* 方向反转（失效价高于入场价）同样取绝对值 */
v = Core.validateDecision({ target: 'X', action: '升级确认仓', reason: 'r', invalidation: '28 以上', thesis_id: 't1', entry_price: 26, quantity: 50, risk_amount: 150 });
assert.equal(v.ok, true);
assert.equal(v.normalized.risk_amount, 150, '显式 risk_amount 优先于推算');
assert.equal(v.normalized.risk_amount_derived, null);
/* 含糊失效价 + 无显式 risk_amount → 拒绝，不猜 */
v = Core.validateDecision({ target: 'X', action: '建立验证仓', reason: 'r', invalidation: '跌破 20 日均线', thesis_id: 't1', entry_price: 30, quantity: 100 });
assert.equal(v.ok, false, '均线数字不得当失效价');
assert.ok(v.errors.some(e => e.includes('risk_amount')));

/* H 侧加风险：护栏未实现，risk_amount/thesis_id 可缺（预算检查如实 unknown） */
v = Core.validateDecision({ target: 'LIN', action: '建立验证仓', bucket: 'H', reason: 'r', invalidation: '跌破 60' });
assert.equal(v.ok, true, 'H 侧保持 unknown 口径');
assert.equal(v.normalized.risk_amount, null);

/* 其它格式边界 */
v = Core.validateDecision({ target: 'X', action: '不投入', deadline_at: '2026-13-99' });
assert.equal(v.ok, false, '不存在的日期要拒绝');
assert.ok(v.errors.some(e => e.includes('deadline_at')));
v = Core.validateDecision({ target: 'X', action: '不投入', quantity: 0 });
assert.equal(v.ok, false);
assert.ok(v.errors.some(e => e.includes('quantity')));
v = Core.validateDecision({ target: 'X', action: '不投入', order_type: '限价' });
assert.equal(v.ok, false);
assert.ok(v.errors.some(e => e.includes('order_type')));
v = Core.validateDecision({ target: 'X', action: '不加仓', created_after_the_fact: true });
assert.equal(v.ok, true);
assert.equal(v.normalized.created_after_the_fact, 1);
v = Core.validateDecision({ target: 'X', action: '不加仓', bucket: 'Z' });
assert.equal(v.ok, false);
assert.ok(v.errors.some(e => e.includes('bucket')));

/* ---------- 状态迁移 ---------- */
assert.equal(Core.decisionTransitionAllowed('decided', 'placed'), true);
assert.equal(Core.decisionTransitionAllowed('placed', 'filled'), true);
assert.equal(Core.decisionTransitionAllowed('decided', 'revoked'), true);
assert.equal(Core.decisionTransitionAllowed('placed', 'revoked'), true);
assert.equal(Core.decisionTransitionAllowed('decided', 'expired'), true);
assert.equal(Core.decisionTransitionAllowed('placed', 'expired'), true);
assert.equal(Core.decisionTransitionAllowed('decided', 'filled'), false, '不得跳过 placed 直接成交');
assert.equal(Core.decisionTransitionAllowed('filled', 'revoked'), false, '已成交不可撤销');
assert.equal(Core.decisionTransitionAllowed('filled', 'placed'), false);
assert.equal(Core.decisionTransitionAllowed('revoked', 'expired'), false);
assert.equal(Core.decisionTransitionAllowed('expired', 'revoked'), false);
assert.equal(Core.decisionTransitionAllowed('filled', 'filled'), false);

/* ---------- Asia/Shanghai：第几天、超时、日期 ---------- */
assert.equal(Core.shanghaiDateOf('2026-11-27T15:30:00Z'), '2026-11-27', '15:30Z = 上海 23:30');
assert.equal(Core.shanghaiDateOf('2026-11-27T16:30:00Z'), '2026-11-28', '16:30Z = 上海次日 00:30');
assert.equal(Core.decisionDayNumber('2026-11-23T15:59:00Z', '2026-11-23T16:01:00Z'), 2, '跨上海零点即第 2 天');
assert.equal(Core.decisionDayNumber('2026-11-23T16:00:00Z', '2026-11-23T16:00:00Z'), 1, '上海零点整创建当天是第 1 天');
assert.equal(Core.decisionDayNumber('2026-11-23T10:00:00Z', '2026-11-30T02:00:00Z'), 8, '18:00 沪创建 → 第 8 天');
assert.equal(Core.normalizeDeadline('2026-11-27'), '2026-11-27T23:59:59+08:00');
assert.equal(Core.isOverdue('2026-11-27T23:59:59+08:00', '2026-11-27T15:59:59Z'), false, '截止时刻本身不算超时');
assert.equal(Core.isOverdue('2026-11-27T23:59:59+08:00', '2026-11-27T16:00:00Z'), true, '沪零点后一分钟即超时');

/* ---------- 决定卡行构造（模拟 decisions 表行） ---------- */
let seq = 0;
function dec(fields) {
  return Object.assign({ id: 'd' + (++seq), created_at: '2026-11-01T02:00:00Z', updated_at: '2026-11-01T02:00:00Z', status: 'decided', bucket: 'O', action: '建立验证仓', resolved_at: null, realized_loss: null, loss_recorded_at: null, deadline_at: null, thesis_id: null, risk_amount: null, order_type: null, fill_time: null, has_new_fact: null, revoke_reason: null, created_after_the_fact: 0, invalidation: null, quantity: null, entry_price: null }, fields);
}
const NOW = '2026-11-27T04:00:00Z'; /* 上海 12:00 */
const R = 1000000;                 /* 0.5%R=5000，1%R=10000，3%R=30000 */
const ruleOf = (checks, name) => checks.find(c => c.rule === name);

/* ---------- 预算三项 ---------- */
assert.equal(ruleOf(Core.decisionChecks(dec({ created_at: NOW, risk_amount: 6000 }), [], R), 'single_loss').result, 'fail', '0.6%R 超单笔上限');
assert.equal(ruleOf(Core.decisionChecks(dec({ created_at: NOW, risk_amount: 5000 }), [], R), 'single_loss').result, 'pass', '恰好 0.5%R 算过（≤）');
/* 同思路在途累计 */
{
  const peer = dec({ id: 'peer1', created_at: '2026-11-20T02:00:00Z', thesis_id: 't1', risk_amount: 6000, status: 'filled', fill_time: '2026-11-20T14:00:00Z' }); /* 已成交未平 → 在途 */
  const own = dec({ created_at: NOW, thesis_id: 't1', risk_amount: 5000 });
  assert.equal(ruleOf(Core.decisionChecks(own, [peer], R), 'thesis_loss').result, 'fail', '同思路 6000+5000 > 1%R');
  assert.equal(ruleOf(Core.decisionChecks(dec({ created_at: NOW, thesis_id: 't2', risk_amount: 5000 }), [peer], R), 'thesis_loss').result, 'pass', '不同思路不累计');
  assert.equal(ruleOf(Core.decisionChecks(dec({ created_at: NOW, thesis_id: 't1', risk_amount: 4000 }), [peer], R), 'thesis_loss').result, 'pass', '6000+4000 = 1%R 边界过');
}
/* 滚动预算：已实现 + 在途 + 本次 ≤ 3%R；盈利（realized_loss=0）不抵扣也不计入 */
{
  const loss = dec({ id: 'loss1', created_at: '2026-06-01T02:00:00Z', thesis_id: 't9', risk_amount: 4000, status: 'filled', fill_time: '2026-06-01T14:00:00Z', realized_loss: 4000, loss_recorded_at: '2026-11-20T02:00:00Z' });
  const win = dec({ id: 'win1', created_at: '2026-05-01T02:00:00Z', thesis_id: 't8', risk_amount: 4000, status: 'filled', fill_time: '2026-05-01T14:00:00Z', realized_loss: 0, loss_recorded_at: '2026-11-21T02:00:00Z' });
  const inFlights = Array.from({ length: 5 }, (_, i) => dec({ id: 'if' + i, created_at: '2026-11-15T02:00:00Z', thesis_id: 'ti' + i, risk_amount: 4800, status: 'filled', fill_time: '2026-11-15T14:00:00Z' }));
  const own = dec({ created_at: NOW, thesis_id: 't-new', risk_amount: 3000 });
  const all = [loss, win, ...inFlights];
  assert.equal(ruleOf(Core.decisionChecks(own, all, R), 'rolling_budget').result, 'fail', '4000 + 24000 + 3000 = 31000 > 3%R');
  assert.equal(ruleOf(Core.decisionChecks(dec({ created_at: NOW, thesis_id: 't-new', risk_amount: 2000 }), all, R), 'rolling_budget').result, 'pass', '4000 + 24000 + 2000 = 30000 边界过；盈利 0 不计也不抵扣');
  assert.ok(ruleOf(Core.decisionChecks(own, all, R), 'rolling_budget').detail.includes('3%R'));
}
/* R 未设置 → 三项 unknown，不默认通过 */
{
  const checks = Core.decisionChecks(dec({ created_at: NOW, thesis_id: 't1', risk_amount: 500 }), [], null);
  for (const rule of ['single_loss', 'thesis_loss', 'rolling_budget']) assert.equal(ruleOf(checks, rule).result, 'unknown', rule + ' 在 R 未设置时如实 unknown');
}
/* H 侧 → 三项 unknown（护栏未实现不默认通过） */
{
  const checks = Core.decisionChecks(dec({ created_at: NOW, bucket: 'H', thesis_id: 't1', risk_amount: 500 }), [], R);
  for (const rule of ['single_loss', 'thesis_loss', 'rolling_budget']) assert.equal(ruleOf(checks, rule).result, 'unknown', rule + ' H 侧不默认通过');
  assert.equal(ruleOf(checks, 'freeze_24h').result, 'pass', 'H 侧冻结规则照常评估');
}
/* 降风险委托可成交 */
assert.equal(ruleOf(Core.decisionChecks(dec({ action: '降级或退出', created_at: NOW, order_type: '等待反弹单', deadline_at: NOW }), [], R), 'executable_order').result, 'fail', '等待反弹单是违规标记');
assert.equal(ruleOf(Core.decisionChecks(dec({ action: '降级或退出', created_at: NOW, order_type: '市价', deadline_at: NOW }), [], R), 'executable_order').result, 'pass');
assert.equal(ruleOf(Core.decisionChecks(dec({ action: '降级或退出', created_at: NOW, deadline_at: NOW }), [], R), 'executable_order').result, 'unknown', '未填委托方式无法判定');

/* ---------- 24 小时冻结 ---------- */
{
  const loss = dec({ id: 'lossA', created_at: '2026-11-01T02:00:00Z', thesis_id: 't9', risk_amount: 4000, status: 'filled', fill_time: '2026-11-01T14:00:00Z', realized_loss: 1200, loss_recorded_at: '2026-11-26T20:00:00Z' });
  const soon = dec({ created_at: '2026-11-27T04:00:00Z', thesis_id: 't1', risk_amount: 300 });
  const fz = ruleOf(Core.decisionChecks(soon, [loss], R), 'freeze_24h');
  assert.equal(fz.result, 'fail', '亏损后 8 小时内新建加风险');
  assert.equal(fz.needs_murphy_confirmation, true, '需要 Murphy 明确确认标记');
  const later = dec({ created_at: '2026-11-27T20:30:00Z', thesis_id: 't2', risk_amount: 300 });
  assert.equal(ruleOf(Core.decisionChecks(later, [loss], R), 'freeze_24h').result, 'pass', '超过 24 小时解除');
  const noLoss = dec({ created_at: NOW, thesis_id: 't3', risk_amount: 300 });
  assert.equal(ruleOf(Core.decisionChecks(noLoss, [dec({ id: 'z', created_at: NOW, action: '降级或退出' })], R), 'freeze_24h').result, 'pass', '无亏损记录不冻结');
  assert.equal(Core.decisionChecks(dec({ action: '降级或退出', created_at: soon.created_at, order_type: '市价', deadline_at: NOW }), [loss], R).length, 1, '降风险只做可成交检查，不做冻结检查、永不被阻断');
}

/* ---------- 在途/已实现口径 ---------- */
{
  const asOf = NOW;
  const filledOpen = dec({ id: 'fo', created_at: '2026-11-20T02:00:00Z', thesis_id: 'a', risk_amount: 1000, status: 'filled', fill_time: '2026-11-20T14:00:00Z' });
  const filledClosed = dec({ id: 'fc', created_at: '2026-11-20T02:00:00Z', thesis_id: 'b', risk_amount: 1000, status: 'filled', fill_time: '2026-11-20T14:00:00Z', realized_loss: 500, loss_recorded_at: '2026-11-25T02:00:00Z' });
  const filledWin = dec({ id: 'fw', created_at: '2026-11-20T02:00:00Z', thesis_id: 'c', risk_amount: 1000, status: 'filled', fill_time: '2026-11-20T14:00:00Z', realized_loss: 0, loss_recorded_at: '2026-11-25T02:00:00Z' });
  const revokedCard = dec({ id: 'rv', created_at: '2026-11-20T02:00:00Z', thesis_id: 'd', risk_amount: 1000, status: 'revoked', resolved_at: '2026-11-21T02:00:00Z', has_new_fact: 1 });
  const expiredCard = dec({ id: 'ex', created_at: '2026-11-20T02:00:00Z', thesis_id: 'e', risk_amount: 1000, status: 'expired', resolved_at: '2026-11-21T02:00:00Z' });
  const future = dec({ id: 'fu', created_at: '2026-11-28T02:00:00Z', thesis_id: 'f', risk_amount: 1000 });
  const hCard = dec({ id: 'hc', created_at: '2026-11-20T02:00:00Z', bucket: 'H', thesis_id: 'g', risk_amount: 1000, status: 'filled', fill_time: '2026-11-20T14:00:00Z' });
  const all = [filledOpen, filledClosed, filledWin, revokedCard, expiredCard, future, hCard];
  const exposure = Core.riskExposureAt(all, asOf, null).map(d => d.id);
  assert.deepEqual(exposure, ['fo'], '在途 = 未了结或已成交未记平仓结果的加风险 O 卡');
  assert.equal(Core.realizedOLossesAt(all, asOf), 500, '已实现只计 >0 的亏损；盈利 0 不计');
  assert.equal(Core.realizedOLossesAt([dec({ realized_loss: 400, loss_recorded_at: '2025-06-01T02:00:00Z' })], asOf), 0, '12 个月窗口外的亏损不滚动');
}

/* ---------- 事后逐条评分 ---------- */
const eventsOf = list => (list || []).map(e => ({ event: e[0], payload: e[1] || null }));
{
  /* 降风险按时限了结 */
  const base = { action: '降级或退出', deadline_at: '2026-11-25T23:59:59+08:00' };
  assert.equal(ruleOf(Core.decisionRuleScores(dec({ ...base, status: 'filled', fill_time: '2026-11-25T14:00:00Z' }), [], [], R, NOW), 'deadline').result, 'pass', '截止前成交');
  assert.equal(ruleOf(Core.decisionRuleScores(dec({ ...base, status: 'filled', fill_time: '2026-11-25T16:10:00Z' }), [], [], R, NOW), 'deadline').result, 'fail', '截止后 10 分钟才成交');
  const revokedNewFact = ruleOf(Core.decisionRuleScores(dec({ ...base, status: 'revoked', resolved_at: NOW, has_new_fact: 1, revoke_reason: '财报暴雷' }), [], [['revoked', { reason: '财报暴雷' }]], R, NOW), 'deadline');
  assert.equal(revokedNewFact.result, 'unknown');
  assert.equal(revokedNewFact.excluded, true, '带新事实撤销单独计数');
  assert.equal(ruleOf(Core.decisionRuleScores(dec({ ...base, status: 'revoked', resolved_at: NOW, has_new_fact: 0, revoke_reason: '不想卖' }), [], [], R, NOW), 'deadline').result, 'fail', '无新事实撤销算违规');
  assert.equal(ruleOf(Core.decisionRuleScores(dec({ ...base, status: 'expired', resolved_at: NOW }), [], [], R, NOW), 'deadline').result, 'fail', '过期未处理');
  assert.equal(ruleOf(Core.decisionRuleScores(dec({ ...base }), [], [], R, '2026-11-24T04:00:00Z'), 'deadline').result, 'unknown', '未到截止未了结暂不判');
  assert.equal(ruleOf(Core.decisionRuleScores(dec({ ...base }), [], [], R, '2026-11-26T04:00:00Z'), 'deadline').result, 'fail', '过了截止仍挂着');
  /* 失效线 */
  const addCard = dec({ created_at: NOW, thesis_id: 't1', risk_amount: 500, invalidation: '跌破 28' });
  assert.equal(ruleOf(Core.decisionRuleScores(addCard, [], [], R, NOW), 'invalidation_fixed').result, 'pass', '未改动');
  assert.equal(ruleOf(Core.decisionRuleScores(addCard, [], [['invalidation_changed', { direction: '收紧' }]], R, NOW), 'invalidation_fixed').result, 'pass', '收紧只记录');
  assert.equal(ruleOf(Core.decisionRuleScores(addCard, [], [['invalidation_changed', { direction: '收紧' }], ['invalidation_changed', { direction: '放宽' }]], R, NOW), 'invalidation_fixed').result, 'fail', '放宽记未通过');
  /* main.js disciplineGet 的真实事件形状是 {event, payload} 对象：同口径先收紧后放宽也必须判未通过 */
  assert.equal(ruleOf(Core.decisionRuleScores(addCard, [], [{ event: 'invalidation_changed', payload: { direction: '收紧' } }, { event: 'invalidation_changed', payload: { direction: '放宽' } }], R, NOW), 'invalidation_fixed').result, 'fail', '对象事件形状同口径判未通过');
  /* 计划外 */
  assert.equal(ruleOf(Core.decisionRuleScores(dec({ created_at: NOW, thesis_id: 't1', risk_amount: 500, created_after_the_fact: 1 }), [], [], R, NOW), 'unplanned').result, 'fail');
  assert.equal(ruleOf(Core.decisionRuleScores(dec({ created_at: NOW, thesis_id: 't1', risk_amount: 500 }), [], [], R, NOW), 'unplanned').result, 'pass');
}

/* ---------- 预算使用视图 ---------- */
{
  const own = dec({ created_at: NOW, thesis_id: 't1', risk_amount: 500 });
  const peer = dec({ id: 'p1', created_at: '2026-11-26T02:00:00Z', thesis_id: 't1', risk_amount: 300, status: 'filled', fill_time: '2026-11-26T14:00:00Z' });
  const loss = dec({ id: 'l1', created_at: '2026-11-01T02:00:00Z', thesis_id: 't0', risk_amount: 2000, status: 'filled', fill_time: '2026-11-01T14:00:00Z', realized_loss: 2000, loss_recorded_at: '2026-11-26T18:00:00Z' });
  const u = Core.decisionBudgetUsage(own, [peer, loss], R, NOW);
  assert.equal(u.single_pct, 0.05, '500/1e6 = 0.05%R');
  assert.equal(u.thesis_pct, 0.08, '同思路 500+300');
  assert.equal(u.rolling_pct, 0.28, '2000 + 300 + 500');
  assert.deepEqual(u.limits_pct, { single: 0.5, thesis: 1, rolling: 3 });
  assert.equal(Core.decisionBudgetUsage(dec({ action: '降级或退出', created_at: NOW }), [], R, NOW), null, '降风险无预算视图');
  assert.equal(Core.decisionBudgetUsage(own, [], null, NOW).r_missing, true, 'R 未设置如实提示');
  assert.ok(Core.decisionBudgetUsage(dec({ created_at: NOW, bucket: 'H', thesis_id: 't1', risk_amount: 500 }), [], R, NOW).note.includes('H 侧'), 'H 侧护栏未实现如实说明');
}

/* ---------- daily_check：静默与提醒 ---------- */
{
  const empty = Core.dailyCheckSummary([], [], NOW, R);
  assert.equal(empty.silent, true);
  assert.equal(empty.text, undefined, '静默时不产出提醒文本');
  assert.equal(empty.budget.used_pct, 0, '预算使用照常返回');
  const noR = Core.dailyCheckSummary([], [], NOW, null);
  assert.equal(noR.silent, true);
  assert.equal(noR.budget.r_missing, true, 'R 未设置如实提示');

  const overdueCard = dec({ id: 'ov1', action: '降级或退出', created_at: '2026-11-23T15:30:00Z', deadline_at: '2026-11-26T23:59:59+08:00', status: 'decided' });
  const todayCard = dec({ id: 'td1', action: '降级或退出', created_at: '2026-11-26T02:00:00Z', deadline_at: '2026-11-27T23:59:59+08:00', status: 'decided' });
  const loss = dec({ id: 'l2', created_at: '2026-11-01T02:00:00Z', thesis_id: 't0', risk_amount: 2000, status: 'filled', fill_time: '2026-11-01T14:00:00Z', realized_loss: 2000, loss_recorded_at: '2026-11-27T02:10:00Z' });
  const freezeCard = dec({ id: 'fz1', created_at: '2026-11-27T04:00:00Z', thesis_id: 't1', risk_amount: 400, status: 'decided' });
  const noDeadline = dec({ id: 'nd1', created_at: NOW, thesis_id: 't2', risk_amount: 100, status: 'decided' }); /* 无截止：不算超时/今日截止，但冻结确认照样适用 */
  const pending = [overdueCard, todayCard, freezeCard, noDeadline];
  const all = [...pending, loss];
  const s = Core.dailyCheckSummary(pending, all, NOW, R);
  assert.equal(s.silent, false);
  assert.equal(s.items.length, 4, '超时 + 今日截止 + 2×待确认（亏损后 24h 内建卡的加风险卡，无截止的同样要确认）');
  assert.equal(s.items.filter(i => i.kind === 'overdue')[0].day_number, 5, '11-23 沪深夜创建 → 11-27 为第 5 天');
  assert.ok(s.items.some(i => i.kind === 'needs_confirmation' && i.decision_id === 'nd1'), '无截止的加风险卡同样进冻结确认');
  assert.ok(s.text.includes('已超时未执行'));
  assert.ok(s.text.includes('今日截止'));
  assert.ok(s.text.includes('待确认'));
  assert.ok(s.text.includes('没有第三种中间状态'));
  assert.ok(s.text.includes('预算使用'), '提醒文本末尾带预算行');
  assert.ok(s.text.includes('0.25%R'), '已实现 2000 + 在途 400 + 100 = 0.25%R');
  assert.equal(s.budget.used_pct, 0.25);
  assert.equal(s.budget.limit_pct, 3);
  const sNoR = Core.dailyCheckSummary(pending, all, NOW, null);
  assert.ok(sNoR.text.includes('R 未设置'), 'R 未设置时预算行如实提示');
  assert.equal(sNoR.budget.r_missing, true);
}

console.log('PASS: 决定卡校验（O 侧必填与失效价推算、含糊失效不猜）、状态迁移矩阵、沪时第几天与超时口径、预算三项（0.5%/1%/3%R、盈利不抵扣）、24 小时冻结、逐条二元评分（时限/失效线/计划外）、daily_check 静默与提醒（含预算行）');
