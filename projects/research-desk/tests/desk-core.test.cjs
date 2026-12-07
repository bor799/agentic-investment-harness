const assert = require('node:assert/strict');
const Core = require('../desk-core.js');

/* ---- 批次契约 ---- */
assert.equal(Core.validateBatch({ batch_id: 'market-2026-11-17', kind: 'market' }).ok, true);
assert.equal(Core.validateBatch({ batch_id: 'x', kind: 'market' }).ok, false, 'batch_id 过短要拒绝');
assert.equal(Core.validateBatch({ batch_id: 'market-2026-11-17', kind: 'nonsense' }).ok, false);
assert.equal(Core.validateBatch({ batch_id: 'a;b', kind: 'market' }).ok, false, '非法字符要拒绝');
assert.equal(Core.validateBatch({ batch_id: 'ok-batch', kind: 'manual', window: { start: 'not-a-date' } }).ok, false);

let r = Core.validateItem({ logical_id: 'evt-1', kind: 'event', category: 'fact', title: '测试' }, 0);
assert.equal(r.ok, true);
r = Core.validateItem({ logical_id: 'evt-1', kind: 'event', category: 'rumor', title: 'x' }, 0);
assert.equal(r.ok, false);
r = Core.validateItem({ logical_id: 'evt-1', kind: 'event', category: 'fact', title: 'x', url: 'http://insecure' }, 0);
assert.equal(r.ok, false, 'http url 拒绝');
r = Core.validateItem({ logical_id: 'evt-1', kind: 'event', category: 'fact', title: 'x', symbols: ['SPY', ' lowercase'] }, 0);
assert.equal(r.ok, false, '小写 symbols 拒绝');

/* 内容哈希稳定性：字段顺序无关，批次无关 */
const a = Core.normalizeItem({ logical_id: 'x1', kind: 'opinion', category: 'external_opinion', title: 'A', body: 'b', topics: ['t1', 't2'], symbols: ['SPY'] }, { batch_id: 'B1' });
const b = Core.normalizeItem({ logical_id: 'x1', kind: 'opinion', category: 'external_opinion', title: 'A', body: 'b', topics: ['t2', 't1'], symbols: ['SPY'] }, { batch_id: 'B2' });
assert.equal(a.content_hash, b.content_hash, 'topics 排序后哈希应一致');
const c = Core.normalizeItem({ ...a, body: 'changed' }, { batch_id: 'B1' });
assert.notEqual(a.content_hash, c.content_hash);

/* ---- 序列校验 ---- */
assert.equal(Core.validateSeries({ key: 'SPY', observations: [{ date: '2026-11-14', value: 570 }] }, 0).ok, true);
assert.equal(Core.validateSeries({ key: 'SPY', observations: [{ date: '2026/11/14', value: 1 }] }, 0).ok, false);
assert.equal(Core.validateSeries({ key: 'SPY', observations: [{ date: '2026-11-14', value: NaN }] }, 0).ok, false);

/* ---- 槽位状态：缺失保留槽位、诚实缺口；金银比显式口径 ---- */
const slots = Core.SLOTS;
assert.equal(slots.length, 13, '固定 13 个槽位');
assert.deepEqual(slots.map(s => s.id), ['market', 'nasdaq', 'vix', 'vvix', 'vix3m', 'credit', 'rates', 'dollar', 'metals', 'gsr', 'semi-ai', 'semi-broad', 'semi-cycle'], '槽位顺序固定');
let st = Core.slotStatus(slots.find(s => s.id === 'vix'), {});
assert.equal(st.status, 'missing');
st = Core.slotStatus(slots.find(s => s.id === 'gsr'), { GLD: { observations: [{ date: '2026-11-14', value: 300 }, { date: '2026-11-17', value: 305 }], provider: 'Alpaca' }, SLV: { observations: [{ date: '2026-11-14', value: 30 }, { date: '2026-11-17', value: 31 }], provider: 'Alpaca' } });
assert.equal(st.status, 'ok');
assert.equal(st.derived.value, 9.839);
assert.ok(st.derived.note.includes('ETF'), '金银比必须注明 ETF 口径');
/* 日期不齐 → 不显示派生值 */
st = Core.slotStatus(slots.find(s => s.id === 'gsr'), { GLD: { observations: [{ date: '2026-11-17', value: 305 }] }, SLV: { observations: [{ date: '2026-11-14', value: 31 }] } });
assert.equal(st.derived, null);
/* VIX/VIX3M 比值同理 */
st = Core.slotStatus(slots.find(s => s.id === 'vix3m'), { VIX: { observations: [{ date: '2026-11-14', value: 16 }] }, VIX3M: { observations: [{ date: '2026-11-14', value: 18 }] } });
assert.equal(st.derived.value, 0.889);

/* ---- 纳斯达克 100 槽位：QQQ 代理口径 ---- */
{
  const nas = slots.find(s => s.id === 'nasdaq');
  assert.equal(Core.slotStatus(nas, {}).status, 'missing', 'QQQ 未接入时保留槽位与口径说明');
  assert.ok(Core.slotStatus(nas, {}).note.includes('不是综合指数 ^IXIC'), '槽位注明 ETF 代理口径，不冒充综合指数');
  const st = Core.slotStatus(nas, { QQQ: { observations: [{ date: '2026-11-20', value: 500 }, { date: '2026-11-23', value: 505 }], provider: 'Alpaca SIP' } });
  assert.equal(st.status, 'ok');
  assert.equal(st.parts[0].key, 'QQQ');
  assert.equal(st.parts[0].value, 505);
  assert.equal(st.parts[0].date, '2026-11-23');
  assert.ok(Math.abs(st.parts[0].change1d - 1) < 1e-9, '1 日变化按收盘比值计算');
}

/* 半导体三槽位读取已登记序列；缺失时保留原来源卡。 */
for (const [id, key, value] of [['semi-ai', 'SEMIS_AI', 38], ['semi-broad', 'SEMIS_BROAD', 41], ['semi-cycle', 'SEMIS_CYCLE', 81]]) {
  const slot = slots.find(s => s.id === id);
  assert.equal(Core.slotStatus(slot, {}).status, 'missing');
  const visible = Core.slotStatus(slot, { [key]: { observations: [{ date: '2026-11-17', value }], provider: 'semiconductor.feargreedchart.com', basis: '外部模型观点，非官方统计' } });
  assert.equal(visible.status, 'ok');
  assert.equal(visible.parts[0].value, value);
  assert.equal(visible.parts[0].date, '2026-11-17');
  assert.equal(visible.parts[0].basis, '外部模型观点，非官方统计');
  assert.equal(visible.sourceCard.provider, 'semiconductor.feargreedchart.com');
}

/* ---- JNK/SPY 日线观察：口径、缺口与诚实降级 ---- */
/* 构造 150 个共同交易日：JNK 从 100 线性降到 98.5，SPY 固定 500 → 比值线性下降，
 * 最新比值应显著低于窗口均值 → Z 为负；数值口径逐一核对。 */
function mkJnkSpySeries(n, jnkStart, jnkStep, spyVal) {
  const base = new Date(Date.UTC(2026, 0, 1));
  const jnkObs = [], spyObs = [];
  for (let i = 0; i < n; i++) {
    const d = new Date(base); d.setUTCDate(d.getUTCDate() + i);
    const iso = d.toISOString().slice(0, 10);
    jnkObs.push({ date: iso, value: jnkStart + jnkStep * i });
    spyObs.push({ date: iso, value: spyVal });
  }
  return { JNK: { observations: jnkObs, provider: 'Alpaca SIP' }, SPY: { observations: spyObs, provider: 'Alpaca SIP' } };
}
{
  const n = 150, seriesMap = mkJnkSpySeries(n, 100, -0.01, 500);
  const d = Core.jnkSpyDerived(seriesMap.JNK, seriesMap.SPY, {});
  assert.equal(d.ok, true);
  assert.equal(d.aligned, n, '只统计共同交易日');
  assert.equal(d.window, n, '窗口取 min(252, 对齐点数)');
  const lastRatio = (100 - 0.01 * (n - 1)) / 500;
  assert.equal(d.ratio, Math.round(lastRatio * 10000) / 10000, '最新比值 = JNK收盘/SPY收盘');
  /* Z 口径：总体标准差（÷N，含当日） */
  const ratios = [];
  for (let i = 0; i < n; i++) ratios.push((100 - 0.01 * i) / 500);
  const mean = ratios.reduce((s, v) => s + v, 0) / n;
  const std = Math.sqrt(ratios.reduce((s, v) => s + (v - mean) * (v - mean), 0) / n);
  const z = (lastRatio - mean) / std;
  assert.equal(d.z, Math.round(z * 100) / 100, 'Z = (最新−均值)/总体标准差');
  assert.ok(d.z < 0, '比值线性下降 → Z 为负（信用相对走弱）');
  assert.equal(d.jnkPoints, n);
  assert.equal(d.spyPoints, n);
}
/* 对齐缺一侧 → 不显示派生值 */
assert.equal(Core.jnkSpyDerived({}, { observations: [{ date: '2026-11-21', value: 570 }] }, {}).ok, false);
assert.equal(Core.jnkSpyDerived({ observations: [] }, { observations: [{ date: '2026-11-21', value: 570 }] }, {}).ok, false, '空观测等同缺失');
/* 历史不足 minPoints：仍给比值，Z 显示缺口原因 */
{
  const short = mkJnkSpySeries(60, 100, -0.01, 500);
  const d = Core.jnkSpyDerived(short.JNK, short.SPY, {});
  assert.equal(d.ok, true);
  assert.notEqual(d.ratio, null);
  assert.equal(d.z, null, '对齐 60 < 120：Z 暂不计算');
  assert.ok(d.zReason.includes('60'), 'zReason 披露真实点数');
}
/* 日期不齐：只用共同交易日 */
{
  const jnkObs = [{ date: '2026-11-19', value: 108 }, { date: '2026-11-20', value: 108.2 }, { date: '2026-11-21', value: 108.4 }];
  const spyObs = [{ date: '2026-11-20', value: 570 }, { date: '2026-11-21', value: 572 }];
  const d = Core.jnkSpyDerived({ observations: jnkObs }, { observations: spyObs }, { minPoints: 2 });
  assert.equal(d.aligned, 2, 'JNK 独有的 11-19 不参与对齐');
  assert.equal(d.ratio, Math.round(108.4 / 572 * 10000) / 10000);
}
/* includeSeries：浏览器端走势图取同一对齐序列 */
{
  const s = mkJnkSpySeries(5, 100, -0.01, 500);
  const d = Core.jnkSpyDerived(s.JNK, s.SPY, { includeSeries: true });
  assert.equal(d.series.length, 5);
  assert.equal(d.series[4].date, d.date);
}
/* 大盘趋势槽位：SPY+JNK 双部件 + 派生观察值随 get_desk_context 返回 */
{
  const marketSlot = slots.find(s => s.id === 'market');
  assert.deepEqual(marketSlot.series, ['SPY', 'JNK'], '大盘趋势槽位携带 JNK 部件');
  const seriesMap = mkJnkSpySeries(150, 100, -0.01, 500);
  const st = Core.slotStatus(marketSlot, seriesMap);
  assert.equal(st.status, 'ok');
  assert.equal(st.parts.length, 2);
  assert.equal(st.parts[1].key, 'JNK');
  assert.equal(st.derived.label, 'JNK/SPY');
  assert.equal(st.derived.value, Math.round((100 - 0.01 * 149) / 500 * 10000) / 10000);
  assert.ok(st.derived.note.includes('观察口径'), '槽位卡注明观察口径，非触发');
  /* 缺 JNK：部件保留缺口，派生不显示 */
  const miss = Core.slotStatus(marketSlot, { SPY: seriesMap.SPY });
  assert.equal(miss.parts[1].status, 'missing');
  assert.equal(miss.derived, null);
}

/* ---- 日记冲突：不静默最后写入覆盖 ---- */
assert.equal(Core.noteSavePlan(null, { text: 'a' }).action, 'insert');
const existing = { revision: 3, text_original: 'server text' };
assert.equal(Core.noteSavePlan(existing, { text: 'server text', base_revision: 3 }).action, 'noop');
assert.equal(Core.noteSavePlan(existing, { text: 'new', base_revision: 3 }).action, 'update');
assert.equal(Core.noteSavePlan(existing, { text: 'new', base_revision: 1 }).action, 'conflict');
assert.equal(Core.noteSavePlan(existing, { text: 'server text', base_revision: 1 }).action, 'noop', '内容一致时旧 base 也无害');

/* ---- 覆盖率：21/26 不能叫全量 ---- */
const cov = Core.coverageSummary({ denominator: 26, succeeded: 21, missing: ['returnoncap'], errors: [] });
assert.equal(cov.pct, 80.8);
assert.deepEqual(cov.missing, ['returnoncap']);

/* ---- 导出 markdown 结构 ---- */
const md = Core.notesToMarkdown([{ id: 'n1', created_at: '2026-11-17T09:00:00Z', text_original: '观察：金银比走高', topics: ['金银'], symbols: ['SLV'], verify_date: '2026-11-30', verify_question: '比值是否回落', outcome: null, context: { sources: [{ title: 'CBOE VIX', url: 'https://x' }] } }], '2026-11-17T12:00:00Z');
assert.ok(md.includes('# 投资日记导出'));
assert.ok(md.includes('下一验证：2026-11-30 — 比值是否回落'));
assert.ok(md.includes('观察：金银比走高'));
assert.ok(md.includes('https://x'));

console.log('PASS: 批次契约、哈希稳定性、槽位固定顺序与诚实缺口、金银比口径、JNK/SPY 日线观察口径、日记冲突、覆盖率口径、导出结构');

/* ---- 防降级护栏（data-release 专用窄口径） ---- */
const item = cal => ({ logical_id: 'cal-bls-2026-m12-employment-situation', kind: 'event', category: 'fact', title: '非农', calendar: cal });
const pubActual = { type: 'data-release', status: 'published', start_date: '2026-12-04', end_date: '2026-12-04', reference_period: 'November 2026', actual: '-6,000' };
assert.equal(Core.downgradesPublishedEntry(pubActual, item({ type: 'data-release', status: 'held', start_date: '2026-12-04', end_date: '2026-12-04', reference_period: 'November 2026' })), true, '同日同所属期 held 排期重采要拦');
assert.equal(Core.downgradesPublishedEntry(pubActual, item({ type: 'data-release', status: 'scheduled', start_date: '2026-12-04', end_date: '2026-12-04', reference_period: 'November 2026' })), true, 'scheduled 同样拦');
assert.equal(Core.downgradesPublishedEntry(pubActual, item({ type: 'data-release', status: 'cancelled', start_date: '2026-12-04', end_date: '2026-12-04', reference_period: 'November 2026' })), false, 'cancelled 正式修正放行');
assert.equal(Core.downgradesPublishedEntry(pubActual, item({ type: 'data-release', status: 'rescheduled', start_date: '2026-12-04', end_date: '2026-12-04', reference_period: 'November 2026' })), false, 'rescheduled 修正放行');
assert.equal(Core.downgradesPublishedEntry(pubActual, item({ type: 'data-release', status: 'published', start_date: '2026-12-04', end_date: '2026-12-04', reference_period: 'November 2026', actual: '-7,000' })), false, 'published 修订放行');
assert.equal(Core.downgradesPublishedEntry(pubActual, item({ type: 'data-release', status: 'held', start_date: '2026-12-04', end_date: '2026-12-04', reference_period: 'November 2026', actual: 0 })), false, '带 actual=0 的来件不是纯排期');
assert.equal(Core.downgradesPublishedEntry(pubActual, item({ type: 'data-release', status: 'held', start_date: '2026-12-04', end_date: '2026-12-04', reference_period: 'December 2026' })), false, '所属期不同不拦');
assert.equal(Core.downgradesPublishedEntry(pubActual, item({ type: 'data-release', status: 'held', start_date: '2027-01-08', end_date: '2027-01-08', reference_period: 'November 2026' })), false, '日期不同不拦');
assert.equal(Core.downgradesPublishedEntry(pubActual, item({ type: 'data-release', status: 'held', start_date: '2026-12-04', end_date: '2026-12-04' })), false, '来件缺所属期不拦');
assert.equal(Core.downgradesPublishedEntry({ ...pubActual, actual: '' }, item({ type: 'data-release', status: 'held', start_date: '2026-12-04', end_date: '2026-12-04', reference_period: 'November 2026' })), false, '最新版 published 无实际值不受保护');
assert.equal(Core.downgradesPublishedEntry({ type: 'policy-meeting', status: 'published', start_date: '2026-12-09', end_date: '2026-12-09' }, item({ type: 'policy-meeting', status: 'held', start_date: '2026-12-09', end_date: '2026-12-09' })), false, '会议类不受护栏约束');
assert.equal(Core.downgradesPublishedEntry(null, item({ type: 'data-release', status: 'held', start_date: '2026-12-04', end_date: '2026-12-04', reference_period: 'November 2026' })), false, '无既有版本不拦');
assert.equal(Core.downgradesPublishedEntry(pubActual, { logical_id: 'x', kind: 'event', category: 'fact', title: '非消息' }), false, '无 calendar 的普通条目不拦');
