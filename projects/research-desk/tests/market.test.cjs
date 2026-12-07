const assert = require('node:assert/strict');
const { parseChart, parseCboeCsv, parseFredCsv, toObservations, instruments } = require('../market.js');

/* ---- parseChart（沿用 v1 全部边界用例） ---- */
const base = Date.UTC(2025, 0, 1) / 1000;
function payload(n = 70) { return { chart: { result: [{ timestamp: Array.from({ length: n }, (_, i) => base + i * 86400), meta: { currency: 'USD' }, indicators: { quote: [{ close: Array.from({ length: n }, (_, i) => 100 + i) }], adjclose: [{ adjclose: Array.from({ length: n }, (_, i) => 50 + i / 2) }] } }] } }; }
const now = (base + 72 * 86400) * 1000;
let p = payload(), q = parseChart(p, instruments[0], now);
assert.equal(q.close, 169); assert.ok(Math.abs(q.return5d - (169 / 164 - 1) * 100) < 1e-10); assert.equal(q.drawdown63, 0); assert.equal(q.series.length, 70);
p = payload(); p.chart.result[0].indicators.quote[0].close[69] = null; q = parseChart(p, instruments[0], now); assert.equal(q.close, 168); assert.equal(q.series.length, 69);
p = payload(); p.chart.result[0].indicators.adjclose[0].adjclose[0] = null; q = parseChart(p, instruments[0], now); assert.ok(q.basis.includes('不含分配')); assert.equal(q.series[0].value, 100);
p = payload(); p.chart.result[0].meta.currentTradingPeriod = { regular: { start: base + 69 * 86400, end: base + 69 * 86400 + 23400 } }; q = parseChart(p, instruments[0], (base + 69 * 86400 + 1000) * 1000); assert.equal(q.close, 168);
q = parseChart(payload(2), instruments[0], now); assert.equal(q.return21d, null); assert.equal(q.ma50Distance, null); assert.equal(q.drawdown63, null); assert.equal(q.volatility20, null); assert.equal(q.status, 'stale');
assert.throws(() => parseChart({ chart: { error: { description: 'rate limited' } } }, instruments[0], now), /rate limited/);
/* v2 边界：缺口不压缩、验证过的收盘纳入 */
const start = Date.UTC(2026, 9, 1) / 1000;
const chart = closes => ({ chart: { result: [{ timestamp: closes.map((_, i) => start + 86400 * i), meta: { currency: 'USD' }, indicators: { quote: [{ close: closes }], adjclose: [{ adjclose: closes }] } }] } });
q = parseChart(chart([100, null, 110]), instruments[0], (start + 86400 * 4) * 1000); assert.equal(q.change1d, null); assert.equal(q.missingBars, 1);
q = parseChart(chart([100, 105, 110]), instruments[0], (start + 86400 * 2 + 1000) * 1000); assert.equal(q.close, 105);
const p2 = chart([100, 105, 110]); p2.chart.result[0].meta.currentTradingPeriod = { regular: { start: start + 86400 * 2, end: start + 86400 * 2 + 500 } };
q = parseChart(p2, instruments[0], (start + 86400 * 2 + 1000) * 1000); assert.equal(q.close, 110);
/* 研究池与研究池辅助均已入 instruments */
for (const sym of ['TER', 'AVGO', 'CRWV', 'TSLA', 'SOXX', 'TSLL', 'IEF']) assert.ok(instruments.some(i => i.symbol === sym), sym + ' 应在 instruments');
assert.equal(instruments.filter(i => i.kind === 'volatility').length, 3, 'VIX/VIX3M/VVIX 三个波动率指数');

/* ---- CBOE CSV 解析：OHLC 与单列两种格式分别处理，不套统一模板 ---- */
const vixCsv = ['DATE,OPEN,HIGH,LOW,CLOSE', '2026-01-02,16.8,17.2,16.5,17.0', '2026-01-05,17.1,17.4,16.9,17.3', 'badline', '2026-01-06,17.3,,17.5,'].join('\n');
let parsed = parseCboeCsv(vixCsv, 'VIX');
assert.equal(parsed.rows.length, 2);   // 坏行与缺收流行跳过
assert.equal(parsed.bad, 2);
assert.deepEqual(parsed.rows[0], { date: '2026-01-02', close: 17 });
const vvixCsv = ['DATE,VVIX', '2026-01-02,85.1', '2026-01-05,84.2'].join('\n');
parsed = parseCboeCsv(vvixCsv, 'VVIX');
assert.deepEqual(parsed.rows, [{ date: '2026-01-02', close: 85.1 }, { date: '2026-01-05', close: 84.2 }]);
assert.throws(() => parseCboeCsv('DATE,CLOSE\nonly-header', 'VIX'), /缺少可用日线/);
/* 线上实际格式：MM/DD/YYYY（2026-12-07 起 cdn-api.cboe.com 返回美式日期，此前只认 ISO 导致全坏行） */
parsed = parseCboeCsv(['DATE,OPEN,HIGH,LOW,CLOSE', '01/02/2026,17.2,17.3,17.1,17.2', '01/05/2026,17.4,17.5,17.3,17.5'].join('\n'), 'VIX');
assert.deepEqual(parsed.rows, [{ date: '2026-01-02', close: 17.2 }, { date: '2026-01-05', close: 17.5 }]);
parsed = parseCboeCsv(['DATE,VVIX', '01/02/2026,85.1', '01/05/2026,84.2'].join('\n'), 'VVIX');
assert.deepEqual(parsed.rows, [{ date: '2026-01-02', close: 85.1 }, { date: '2026-01-05', close: 84.2 }]);

/* ---- FRED CSV：缺失值 '.' 跳过，不补零不插值 ---- */
const fredCsv = ['observation_date,DGS10', '2026-01-02,4.25', '2026-01-05,.', '2026-01-06,4.31'].join('\n');
parsed = parseFredCsv(fredCsv, 'DGS10');
assert.equal(parsed.rows.length, 2);
assert.deepEqual(parsed.rows[1], { date: '2026-01-06', value: 4.31 });

/* ---- toObservations：按日历窗口裁剪 ---- */
const rows = [{ date: '2020-01-01', close: 1 }, { date: '2026-11-10', close: 2 }, { date: '2026-11-16', close: 3 }];
const obs = toObservations(rows, 'close', 30);
assert.equal(obs.length, 2);
assert.equal(obs[0].date, '2026-11-10');

/* ---- v2.0.4 增量纯函数：planWindows / mergeQuoteSeries / incrementalAdmissible / computeQuoteFromSeries ---- */
const { INCREMENTAL, planWindows, mergeQuoteSeries, incrementalAdmissible, computeQuoteFromSeries } = require('../market.js');
const NOW = Date.UTC(2026, 10, 20) / 1; // 2026-11-20
/* planWindows：新鲜 → last−9d 增量起点；缺/过期 → 全窗口 */
let plan = planWindows({ SPY: '2026-11-17', OLD: '2026-09-01' }, NOW);
assert.ok(plan.starts.SPY, '新鲜序列有增量起点');
assert.equal(new Date(Date.parse(plan.starts.SPY) + 10 * 86400000).toISOString().slice(0, 10), '2026-11-18', '起点约等于 last−9d');
assert.equal(plan.starts.OLD, undefined, '超 30 天 → 全窗口');
assert.equal(planWindows({}, NOW).starts.SPY, undefined, '无库 → 全窗口');
assert.equal(plan.rawWindowDays, INCREMENTAL.RAW_METRIC_DAYS);

/* mergeQuoteSeries：追加/修订/缺口补齐；复权重叠值不一致 → inconsistent，禁止拼接 */
const stored = [{ date: '2026-11-09', value: 100 }, { date: '2026-11-10', value: 101 }, { date: '2026-11-13', value: 102 }];
let m = mergeQuoteSeries(stored, [{ date: '2026-11-13', value: 102 }, { date: '2026-11-16', value: 103 }, { date: '2026-11-17', value: 104 }]);
assert.equal(m.inconsistent, false); assert.equal(m.series.length, 5); assert.equal(m.appended, 2); assert.equal(m.revised, 0);
assert.equal(m.fromDate, '2026-11-16', '只记实际新增/修订起点');
m = mergeQuoteSeries(stored, [{ date: '2026-11-13', value: 102.0000001 }, { date: '2026-11-17', value: 104 }]);
assert.equal(m.inconsistent, false);
assert.equal(m.revised, 1, '容差内浮点抖动按新值修订'); assert.equal(m.series.find(p => p.date === '2026-11-13').value, 102.0000001);
m = mergeQuoteSeries(stored, [{ date: '2026-11-13', value: 102.5 }, { date: '2026-11-17', value: 104 }]);
assert.equal(m.inconsistent, true, '重叠值偏离超容差 → 整段重取');
m = mergeQuoteSeries(stored, [{ date: '2026-11-10', value: 101 }, { date: '2026-11-13', value: 99.5 }]);
assert.equal(m.inconsistent, true, '复权重叠不一致必须整段重取');
assert.equal(mergeQuoteSeries([], [{ date: '2026-11-17', value: 104 }]).series.length, 1, '空库直接采用');
assert.equal(mergeQuoteSeries(stored, [{ date: 'bad', value: 1 }]).inconsistent, false);

/* incrementalAdmissible：provider 同口径、历史深度、有效重叠、复权不落后 */
const okStored = { provider: 'Alpaca SIP', observations: Array.from({ length: 320 }, (_, i) => ({ date: 'd' + i, value: 1 })) };
const okFetch = { provider: 'Alpaca SIP', raw: [{ date: 'a', close: 5 }, { date: 'z', close: 6 }], adjusted: [{ date: 'a', value: 4.9 }, { date: 'z', value: 5.9 }] };
/* 用真实日期构造重叠 */
const dates = ['2026-11-02', '2026-11-03', '2026-11-04'];
const s2 = { provider: 'Alpaca SIP', basis: '回报与曲线：供应商复权收盘（含分配调整）', observations: dates.map((d, i) => ({ date: d, value: 100 + i })).concat(Array.from({ length: 320 }, (_, i) => ({ date: '2026-0' + (1 + i % 9) + '-' + String(1 + i % 27).padStart(2, '0'), value: 50 + i }))) };
const f2 = { provider: 'Alpaca SIP', raw: [{ date: '2026-11-04', close: 102 }, { date: '2026-11-05', close: 103 }], adjusted: [{ date: '2026-11-04', value: 102 }, { date: '2026-11-05', value: 103 }] };
assert.equal(incrementalAdmissible(s2, f2).ok, true, '同口径+重叠+复权不落后 → 可增量');
assert.equal(incrementalAdmissible({ ...s2, basis: '未复权' }, f2).ok, false, '未复权缓存不得拼接');
assert.equal(incrementalAdmissible({ ...s2, provider: 'Yahoo' }, f2).ok, false, '换 provider 必须整段重取');
assert.ok(incrementalAdmissible({ provider: 'Alpaca SIP', observations: dates.map((d, i) => ({ date: d, value: 100 + i })) }, f2).reasons.join('').includes('历史不足'), '短历史（75 日类）不得走增量');
assert.equal(incrementalAdmissible(s2, { ...f2, adjusted: [] }).ok, false, '缺复权序列不得增量');
assert.equal(incrementalAdmissible(s2, { ...f2, raw: [{ date: '2026-11-06', close: 103 }, { date: '2026-11-05', close: 103 }] }).ok, false, '复权落后于未复权 → 门槛不过');
const noOverlap = { provider: 'Alpaca SIP', observations: [{ date: '2026-01-05', value: 1 }, { date: '2026-01-06', value: 2 }].concat(Array.from({ length: 300 }, (_, i) => ({ date: '2026-0' + (1 + i % 9) + '-' + String(1 + i % 27).padStart(2, '0'), value: 50 + i }))) };
assert.equal(incrementalAdmissible(noOverlap, f2).ok, false, '无有效重叠 → 门槛不过');

/* computeQuoteFromSeries：指标取 raw 窗口口径，与 parseChart 同源 */
const longDates = Array.from({ length: 400 }, (_, i) => {
  const d = new Date(Date.UTC(2025, 8, 1) + i * 86400000); return d.toISOString().slice(0, 10);
});
/* adjusted 覆盖全部 400 日（值 198+i）；raw 指标窗口只取最后 100 日（值 = adjusted+1，即 499..598） */
const adjFull = longDates.map((d, i) => ({ date: d, value: 198 + i }));
const rawW = longDates.slice(-100).map((d, i) => ({ date: d, close: 499 + i }));
const cq = computeQuoteFromSeries({ symbol: 'TEST', label: '测试', kind: 'market' }, rawW, adjFull, Date.parse(longDates.at(-1) + 'T21:00:00Z') + 86400000);
assert.equal(cq.close, 598);
assert.equal(cq.change1d, (597 / 596 - 1) * 100, 'returns 用复权序列');
assert.ok(/^回报与曲线：供应商复权收盘/.test(cq.basis), '复权口径标签');
assert.equal(cq.ma50Distance, (598 / 573.5 - 1) * 100, 'MA50 用未复权收盘');
assert.ok(cq.volatility20 != null && cq.volatility20 > 0 && cq.volatility20 < 5, '等差价格序列的 RV20 为正的小值（算术级数≠对数恒定）');
/* 短窗缺复权：hasAdjusted 退化 → basis 是未复权口径，调用方必须以此拒绝增量 */
const cq2 = computeQuoteFromSeries({ symbol: 'TEST', label: '测试', kind: 'market' }, rawW, [{ date: longDates[350], value: 250 }], Date.parse(longDates.at(-1) + 'T21:00:00Z') + 86400000);
assert.ok(/^回报与曲线：收盘价格/.test(cq2.basis), '缺复权时口径如实为未复权（调用方据此整段重取）');
assert.throws(() => computeQuoteFromSeries({ symbol: 'T', label: 'x', kind: 'market' }, [], []), /日线不足/);

console.log('PASS: parseChart 边界、池覆盖、CBOE 双格式、FRED 缺失值、观测裁剪、增量门槛与合并');
