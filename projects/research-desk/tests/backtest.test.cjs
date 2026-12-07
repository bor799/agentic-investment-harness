'use strict';
/* backtest.test.cjs — 回测 worker（node/backtest.cjs）与两个 Python 引擎。
 * daily 引擎：纯标准库、确定性 → 用手算场景核对每个数字；同输入两次运行必须逐字节一致。
 * wf 引擎：计算逻辑来自 Murphy spy_jnk_backtest_lab.zip（fixtures 同包合成数据）→
 *   只断言结构、合法 JSON（NaN 已清）与确定性，不断言任何胜率水平。
 * python3/numpy/pandas 缺失时：协议层断言照跑，引擎用例打印 SKIP（不静默当 PASS）。 */
process.env.DESK_NODE_TEST = '1';   // 必须在 require 之前：抑制服务自起（require.main 也不成立）
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const BT = require('../node/backtest.cjs');
const Strategy = require('../desk-strategy.js');

const FIX = path.join(__dirname, 'fixtures');
const DAILY_CSV = path.join(FIX, 'synthetic_daily.csv');
const INTRA_CSV = path.join(FIX, 'synthetic_intraday.csv');

/* ---------- 协议层（不依赖 python） ---------- */
assert.ok(BT.PY.daily.endsWith('backtest_daily.py'));
assert.ok(BT.PY.wf.endsWith('backtest_wf.py'));
assert.equal(BT.LIMITS.maxPointsPerSeries, 50000);

/* 安全 require：被 require 时绝不能自起 readline（market.cjs require 复用场景）。
 * 服务自起仅在 require.main === module 或 DESK_BACKTEST_STANDALONE=1 时发生。 */
assert.equal(typeof BT.ping, 'function');
assert.equal(typeof BT.runDaily, 'function');
assert.equal(typeof BT.runWf, 'function');

/* 输入校验 */
assert.throws(() => BT.validateSeriesPair('nope', 'SPY'), /必须是/);
assert.throws(() => BT.validateSeriesPair([['2026/01/01', 1]], 'SPY'), /YYYY-MM-DD/);
assert.throws(() => BT.validateSeriesPair([['2026-01-01', -3]], 'SPY'), /正有限数/);
assert.throws(() => BT.validateSeriesPair([['2026-01-01', 'x']], 'SPY'), /正有限数/);
assert.throws(() => BT.resolveCsv({ path: '/tmp/definitely-missing-desk-test.csv' }, 'daily_csv'), /不可读/);
assert.throws(() => BT.resolveCsv({ inline: 'x'.repeat(BT.LIMITS.maxInlineBytes + 1) }, 'intraday_csv'), /内联超过/);
assert.throws(() => BT.resolveCsv(null, 'daily_csv'), /缺失/);

/* walk_forward CSV 解析：数值列转数字，文本列保留 */
{
  const parsed = BT.parseCsvRows('a,b,c\n1,x,2.5\n3,y,', 10);
  assert.equal(parsed.header.join(','), 'a,b,c');
  assert.equal(parsed.rows[0].a, 1);
  assert.equal(parsed.rows[0].b, 'x');
  assert.equal(parsed.rows[0].c, 2.5);
  assert.equal(parsed.rows[1].c, '');
  assert.equal(parsed.truncated, false);
  const truncated = BT.parseCsvRows('a\n1\n2\n3', 2);
  assert.equal(truncated.rows.length, 2);
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.total_rows, 3);
  /* walk_forward.csv 的 params 列是带逗号与 "" 转义的引号字段，不得错位 */
  const quoted = BT.parseCsvRows('test_day,params,train_n\n2026-07-03,"{""bar_min"": 3, ""half_life"": 5}",12\n', 10);
  assert.equal(quoted.rows[0].test_day, '2026-07-03');
  assert.equal(quoted.rows[0].params, '{"bar_min": 3, "half_life": 5}');
  assert.equal(quoted.rows[0].train_n, 12);
}

/* desk-strategy 纯函数：降采样必须保住峰/谷点 */
{
  const curve = Array.from({ length: 5000 }, (_, i) => ({ date: 'd' + i, equity: 100 + (i === 2500 ? -50 : 0) }));
  const capped = Strategy.capCurveForUi(curve, { peak_date: 'd2500', valley_date: 'd2500' });
  assert.equal(capped.downsampled, true);
  assert.ok(capped.points.length <= Strategy.LIMITS.uiCurvePoints + 3);
  assert.ok(capped.points.some(p => p.date === 'd2500'), '峰/谷点必须保底');
  assert.equal(capped.points[0].date, 'd0');
  assert.equal(capped.points[capped.points.length - 1].date, 'd4999');
  const small = Strategy.capCurveForUi([{ date: 'a', equity: 1 }, { date: 'b', equity: 2 }], {});
  assert.equal(small.downsampled, false);
  assert.equal(small.points.length, 2);
}

/* 手算场景：
 * 正向（无回撤）：SPY 恒 100；JNK 1..20 天 =100，21..28 天 =95，29 天 =99，30..40 天 =100。
 *   窗口 20、min_points 10、entry_z=-1（below）、exit_z=0（above）、零成本。
 *   手算：第 21 天 z=-4.3589 开仓；第 29 天 z=+0.4342 平仓；
 *   交易收益 = 0.99/0.95 − 1 = +4.2105%；全程净值单调不减 → 最大回撤 0。
 * 反向（有回撤）：比值先涨后跌。第 21 天 z=+4.3589 开仓（above 1），第 29 天 z=−0.4342 平仓；
 *   交易毛收益 = 1.01/1.05 − 1；净值峰 1.0、谷在第 29 天 → max_drawdown = 1 − 1.01/1.05。 */
function handScenario(invert) {
  /* 40 个真实日历日：2026-01-01..31 + 2026-02-01..09；索引 20 = 01-21（开仓），28 = 01-29（平仓）。 */
  const dates = [];
  for (let d = 1; d <= 31; d++) dates.push('2026-01-' + String(d).padStart(2, '0'));
  for (let d = 1; d <= 9; d++) dates.push('2026-02-0' + d);
  const jnkVals = invert
    ? [100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 105, 105, 105, 105, 105, 105, 105, 105, 101, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100]
    : [100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 95, 95, 95, 95, 95, 95, 95, 95, 99, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100];
  return {
    series: { SPY: dates.map(d => [d, 100]), JNK: dates.map((d, i) => [d, jnkVals[i]]) },
    strategy: { window: 20, min_points: 10, entry_z: invert ? 1 : -1, entry_when: invert ? 'above' : 'below', exit_z: 0, exit_when: invert ? 'below' : 'above', side: 'long_ratio', cost_bps: 0 }
  };
}

(async () => {
  const ping = await BT.ping();
  const pythonOk = !!(ping.engine && ping.engine.available === true);
  if (!pythonOk) {
    console.log('SKIP python-dependent cases: ' + ((ping.engine && ping.engine.error) || 'python 不可用'));
    console.log('backtest.test.cjs PASS（python 依赖用例已 SKIP，未静默当 PASS）');
    return;
  }
  console.log('python ' + ping.engine.python + ' | numpy ' + ping.engine.numpy + ' | pandas ' + ping.engine.pandas +
    ' | wf_available=' + ping.engine.wf_available);
  assert.equal(ping.ok, true);
  assert.ok(Array.isArray(ping.methods) && ping.methods.includes('backtest.daily'));
  assert.ok(ping.document_url, 'ping 必须带 document_url（Lead 验收项）');
  assert.ok(ping.provenance.includes('spy_jnk_backtest_lab'), 'wf 引擎必须声明来源');

  /* 场景一：手算逐项核对 */
  {
    const r = await BT.runDaily(handScenario(false));
    assert.equal(r.ok, true);
    assert.equal(r.trades.length, 1, '应恰 1 笔');
    const t = r.trades[0];
    assert.equal(t.entry_date, '2026-01-21');
    assert.equal(t.exit_date, '2026-01-29');
    assert.equal(t.days, 8);
    assert.ok(Math.abs(t.ret - (0.99 / 0.95 - 1)) < 1e-12, '交易收益须等于手算值 0.99/0.95−1');
    assert.ok(Math.abs(t.entry_z - -4.358898943540669) < 1e-9, '入场 z 须等于手算值');
    assert.equal(r.metrics.max_drawdown, 0);
    assert.equal(r.metrics.peak_date, null);
    assert.ok(Math.abs(r.metrics.total_return - (0.99 / 0.95 - 1)) < 1e-12);
    assert.equal(r.metrics.win_rate, 1);
    assert.deepEqual(r.baseline, { kind: 'spy_hold', total_return: 0, max_drawdown: 0, peak_date: null, valley_date: null });
    /* 引擎说明必须显式口径：零净敞口、非日内检验 */
    assert.ok(r.note.includes('零净敞口') && r.note.includes('不检验日内规则'));
  }

  /* 场景二（有回撤 + JS 侧回撤重算互验） */
  {
    const r = await BT.runDaily(handScenario(true));
    assert.equal(r.ok, true);
    const t = r.trades[0];
    assert.equal(t.entry_date, '2026-01-21');
    assert.equal(t.exit_date, '2026-01-29');
    assert.ok(Math.abs(t.ret - (1.01 / 1.05 - 1)) < 1e-12);
    const expDd = 1 - 1.01 / 1.05;
    assert.ok(Math.abs(r.metrics.max_drawdown - expDd) < 1e-12, 'max_drawdown=' + r.metrics.max_drawdown + ' 期望 ' + expDd);
    /* 峰值日期口径：谷前最近一次触及最高点（回落起点）。本场景净值在 1.0 上横盘到 01-28 才回落。 */
    assert.equal(r.metrics.peak_date, '2026-01-28', '峰取回落起点（最近触及）');
    assert.equal(r.metrics.valley_date, '2026-01-29');
    assert.equal(r.metrics.recovery_date, null);
    /* 双实现互验：desk-strategy.computeDrawdown 与 python 输出必须一致 */
    const recomputed = Strategy.computeDrawdown(r.equity_curve);
    assert.ok(Math.abs(recomputed.max_drawdown - r.metrics.max_drawdown) < 1e-12, 'JS/Python 回撤重算不一致');
    assert.equal(recomputed.peak_date, r.metrics.peak_date);
    assert.equal(recomputed.valley_date, r.metrics.valley_date);
    /* 含成本口径：cost_bps=10 → 开平各 ×(1−0.001) */
    const withCost = handScenario(true);
    withCost.strategy.cost_bps = 10;
    const rc = await BT.runDaily(withCost);
    const expTotal = (1.01 / 1.05) * 0.999 * 0.999 - 1;
    assert.ok(Math.abs(rc.metrics.total_return - expTotal) < 1e-12, '成本口径须为毛收益×(1−cost)² −1');
  }

  /* 确定性：同输入两次运行 → 输出逐字节一致 */
  {
    const a = await BT.runDaily(handScenario(false));
    const b = await BT.runDaily(handScenario(false));
    assert.equal(JSON.stringify(a), JSON.stringify(b), 'daily 引擎必须确定性（同输入同输出）');
  }

  /* 拒绝面：缺 entry_z（不猜方向）、数据不足、坏行 */
  await assert.rejects(() => BT.runDaily({ series: handScenario(false).series, strategy: {} }), /entry_z 必填/);
  await assert.rejects(() => BT.runDaily({ series: { SPY: [['2026-01-01', 1]], JNK: [['2026-01-01', 1]] }, strategy: { entry_z: -1 } }), /共同交易日不足/);
  const badRows = handScenario(false);
  badRows.series.SPY[3] = ['bad-date', 1];
  await assert.rejects(() => BT.runDaily(badRows), /YYYY-MM-DD/);
  /* 假日历日（格式对、日期不存在）与 desk-core.isDate 同口径拒绝 */
  const fakeDate = handScenario(false);
  fakeDate.series.SPY[3] = ['2026-01-40', 100];
  await assert.rejects(() => BT.runDaily(fakeDate), /真实日历日/);

  /* wf 引擎：合成 fixtures + 固定范围 + 固定 seed → 结构断言 + 确定性 */
  {
    const wfParams = { daily_csv: { path: DAILY_CSV }, intraday_csv: { path: INTRA_CSV }, train_days: 10, max_combos: 24, seed: 42, start: '2026-06-10', end: '2026-07-15' };
    const r1 = await BT.runWf(wfParams);
    assert.equal(r1.ok, true);
    assert.equal(r1.summary.ok, true);
    assert.deepEqual(r1.summary.range, { start: '2026-06-10', end: '2026-07-15' });
    assert.equal(r1.summary.intraday_days, 26, '固定范围过滤后日内天数（2026-06-10..07-15 的合成交易日）');
    assert.ok(typeof r1.summary.oos_weighted_win_rate === 'number' || r1.summary.oos_weighted_win_rate === null,
      'NaN 必须已清为合法 JSON（number 或 null）');
    assert.ok(String(r1.summary.warning).includes('walk-forward'), '必须保留原包警告：只有 walk_forward 是样本外证据');
    assert.ok(Array.isArray(r1.walk_forward.rows));
    if (r1.walk_forward.rows.length) {
      const row = r1.walk_forward.rows[0];
      assert.ok(typeof row.test_day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.test_day));
      assert.ok(typeof row.train_n === 'number');
    }
    const r2 = await BT.runWf(wfParams);
    assert.equal(JSON.stringify(r1.summary), JSON.stringify(r2.summary), 'wf 引擎必须确定性（固定范围+seed）');
    assert.equal(JSON.stringify(r1.walk_forward), JSON.stringify(r2.walk_forward));
    /* wf 缺数据路径：范围与数据完全不匹配 → 结构化错误，不冒充空结果 */
    await assert.rejects(() => BT.runWf({ ...wfParams, start: '2020-01-01', end: '2020-01-05' }), /为空|empty|不匹配/);
  }

  console.log('backtest.test.cjs PASS');
})().catch(e => { console.error(e && e.stack || e); process.exit(1); });
