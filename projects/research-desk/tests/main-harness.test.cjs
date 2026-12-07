'use strict';
/* main-harness.test.cjs — 在 vm 沙箱里跑真实 main.js，fake cindy.host 由 node:sqlite 支撑。
 * 覆盖：库迁移、批次幂等/版本化、日记保存与冲突、消息查询与状态、上下文计数、
 * 行情管线（Alpaca fixture + CBOE 成功 + FRED 失败保留缺口）。 */
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-harness-'));
const db = new DatabaseSync(path.join(tmp, 'desk.sqlite'));

/* ---- fake library（与宿主 db.* 同语义：exec 支持参数、batch 原子） ---- */
function execOne(sql, params) {
  const first = sql.trimStart().split(/\s+/)[0].toUpperCase();
  if (first === 'SELECT' || first === 'WITH') return { rows: db.prepare(sql).all(...(params || [])) };
  const info = db.prepare(sql).run(...(params || []));
  return { changes: info.changes };
}
const dbOpenGate = { remainingFails: 0 };
const dbOpenLog = [];
const kvState = {};
const fakeLibrary = async req => {
  switch (req.op) {
    case 'open': case 'status': return { ok: true, state: 'ready' };
    case 'db.open':
      /* boot 自愈回归用：置 remainingFails > 0 时模拟宿主桥瞬断（返回宿主同形错误） */
      dbOpenLog.push(req.dbPath);
      if (dbOpenGate.remainingFails > 0) { dbOpenGate.remainingFails--; return { ok: false, message: '数据库未打开(先 db.open)' }; }
      return { ok: true };
    case 'db.migrate': {
      const current = db.prepare('PRAGMA user_version').get().user_version;
      for (const step of req.steps) {
        if (step.toVersion <= current) continue;
        for (const sql of step.sql) db.exec(sql);
        db.exec(`PRAGMA user_version = ${Number(step.toVersion)}`);
      }
      return { ok: true };
    }
    case 'db.exec': return { ok: true, ...execOne(req.sql, req.params) };
    case 'db.batch': {
      db.exec('BEGIN');
      try { for (const s of req.statements) db.prepare(s.sql).run(...(s.params || [])); db.exec('COMMIT'); return { ok: true }; }
      catch (e) { db.exec('ROLLBACK'); return { ok: false, message: e.message }; }
    }
    default: return { ok: false, errorCode: 'UNSUPPORTED', message: 'fake: ' + req.op };
  }
};

/* ---- fixtures ---- */
const CBOE_FIXTURES = {
  'https://cdn-api.cboe.com/api/global/us_indices/daily_prices/VIX_History.csv': 'DATE,OPEN,HIGH,LOW,CLOSE\n2026-11-14,16.8,17.2,16.5,17.0\n2026-11-17,17.1,17.4,16.9,17.3\n',
  'https://cdn-api.cboe.com/api/global/us_indices/daily_prices/VIX3M_History.csv': 'DATE,OPEN,HIGH,LOW,CLOSE\n2026-11-14,18.0,18.3,17.8,18.1\n2026-11-17,18.1,18.4,17.9,18.2\n',
  'https://cdn-api.cboe.com/api/global/us_indices/daily_prices/VVIX_History.csv': 'DATE,VVIX\n2026-11-14,85.1\n2026-11-17,84.2\n'
};
const cindyFetchLog = [];
const fakeCindyFetch = async req => {
  cindyFetchLog.push(req.url);
  if (CBOE_FIXTURES[req.url]) return { ok: true, status: 200, truncated: false, body: CBOE_FIXTURES[req.url] };
  if (req.url.includes('fred.stlouisfed.org')) return { ok: false, status: 0, message: 'FRED 请求超时（模拟）' };
  return { ok: false, status: 404, message: 'no fixture ' + req.url };
};
/* ---- 行情 fixture：>110 日、≈三年交易日的 bars 形状（与 node/market.cjs 返回契约一致） ---- */
function sessions(n, endDate = '2026-11-17') {
  const out = []; let d = new Date(endDate + 'T00:00:00Z');
  while (out.length < n) { const day = d.getUTCDay(); if (day !== 0 && day !== 6) out.unshift(d.toISOString().slice(0, 10)); d = new Date(d.getTime() - 86400000); }
  return out;
}
function barsQuote(symbol, label, kind, n, baseClose) {
  const dates = sessions(n);
  return {
    symbol, label, kind, currency: 'USD', provider: 'Alpaca SIP',
    sourceUrl: 'https://docs.alpaca.markets/reference/stockbars', freshnessNote: 'Alpaca SIP 日线',
    raw: dates.map((date, i) => ({ date, close: baseClose + i * 0.05, t: Date.parse(date + 'T21:00:00Z') / 1000 })),
    adjusted: dates.map((date, i) => ({ date, value: baseClose + i * 0.05 - 1, t: Date.parse(date + 'T21:00:00Z') / 1000 }))
  };
}
const SPY_SESSIONS = sessions(760);
const spyBars = barsQuote('SPY', '标普 500 · ETF代理', 'market', 760, 100);
const avgoBars = barsQuote('AVGO', 'Broadcom', 'pool', 740, 50);

/* ---- captured channel & tool calls ---- */
const posted = [];
const bcInstances = [];
class FakeBC { constructor() { this.onmessage = null; bcInstances.push(this); } postMessage(m) { posted.push(m); } }
const sentResults = [];
let hostHandler = null;
const nodeCalls = [];
let nodeFail = false;
const previewCalls = [];
let previewBehavior = 'ok';   /* ok | refused | garbage | missing */
const fakeCindy = {
  library: fakeLibrary,
  fetch: fakeCindyFetch,
  node: { request: async req => {
    nodeCalls.push(req);
    const { method } = req;
    if (method === 'market.refresh') {
      if (nodeFail) throw new Error('模拟断网：Alpaca 全批次不可用');
      return { ok: true, result: { quotes: [spyBars, avgoBars], feed: 'sip', provider: 'Alpaca SIP' } };
    }
    if (method === 'market.indices') return { ok: true, result: {
      indices: [
        { key: 'VIX', label: 'VIX · 隐含波动率', unit: '点', rows: [{ date: '2026-11-14', close: 17 }, { date: '2026-11-17', close: 17.3 }], bad: 0 },
        { key: 'VIX3M', label: 'VIX3M · 三月隐含波动率', unit: '点', rows: [{ date: '2026-11-14', close: 18.1 }, { date: '2026-11-17', close: 18.2 }], bad: 0 },
        { key: 'VVIX', label: 'VVIX · 波动率的波动率', unit: '点', rows: [{ date: '2026-11-14', close: 85.1 }, { date: '2026-11-17', close: 84.2 }], bad: 0 }
      ],
      macro: [],
      errors: [{ source: 'FRED DGS10', error: '请求超时（模拟）' }]
    } };
    return { ok: false, message: 'unknown method ' + method };
  } },
  send: async m => { sentResults.push(m); },
  preview: async req => {
    previewCalls.push(req);
    if (previewBehavior === 'refused') return { ok: false, errorCode: 'URL_NOT_ALLOWED', message: 'url 未命中身份卡 preview.hosts 白名单(https,或 http 仅限 localhost;不收内嵌凭证)' };
    if (previewBehavior === 'garbage') return { done: true };
    return { ok: true, reused: false };
  },
  onHostMessage: fn => { hostHandler = fn; }
};
const fakeDocument = {
  head: { append(el) { queueMicrotask(() => el.onload && el.onload()); } },
  createElement: () => ({ src: '', onload: null, onerror: null })
};
/* 固定 vm 时钟：fixture 行情世界截至 2026-11-17 收盘，冻结在次日凌晨。
 * 否则行情 5 天陈旧判定（Date.now() − observedAt）随真实日期漂移，
 * 2026-11-23 之后任何真实日期运行都会把"恢复后行情可用"误判为 stale。 */
const FROZEN_NOW = Date.UTC(2026, 10, 18, 0, 30, 0);
class FrozenDate extends Date {
  constructor(...args) { super(...(args.length ? args : [FROZEN_NOW])); }
  static now() { return FROZEN_NOW; }
}
const context = {
  console, Date: FrozenDate, Math, JSON, Map, Set, Promise, Object, Array, Number, String, Boolean, Error,
  TextEncoder, crypto, queueMicrotask, setTimeout, clearTimeout,
  document: fakeDocument, BroadcastChannel: FakeBC,
  DeskMarket: require('../market.js'),
  DeskCore: require('../desk-core.js'),
  fetch: async (url, init) => {
    if (url !== '/kv') return { ok: false };
    if (init && (init.method === 'PUT' || init.method === 'POST')) {
      const merged = JSON.parse(init.body);
      for (const k of Object.keys(kvState)) delete kvState[k];
      Object.assign(kvState, merged);
      return { ok: true, status: 204 };
    }
    return { ok: true, json: async () => ({ ...kvState }) };
  },
  cindy: fakeCindy
};
context.globalThis = context;
vm.createContext(context);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8'), context);

function toolCall(tool, args) {
  return new Promise(async (resolve, reject) => {
    const callId = 'c' + (sentResults.length + 1);
    await hostHandler({ type: 'tool-call', tool, args, callId });
    const r = sentResults.find(m => m.callId === callId);
    if (!r) { reject(new Error(tool + ' 未交卷')); return; }
    r.ok ? resolve(r.result) : reject(new Error(r.message));
  });
}
async function pageRequest(action, payload) {
  const id = 'p' + (posted.length + 1) + '-' + Math.random().toString(36).slice(2, 6);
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
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  await sleep(50); // 等 boot() 完成（脚本 onload + 库迁移）
  /* 迁移生效 */
  assert.equal(db.prepare('PRAGMA user_version').get().user_version >= 1, true);
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='messages'").get(), 'messages 表已建');
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='notes'").get());

  /* ---- 1. 批次入库与幂等 ---- */
  const batch1 = {
    batch_id: 'twitter-weekly-20261116', kind: 'twitter',
    data_cutoff: '2026-11-15T16:14:48Z',
    coverage: { denominator: 26, succeeded: 21, missing: ['returnoncap', 'ValueStockGeek', 'MicroCapClub', 'lfg_cap', 'riyadosofian'], errors: [] },
    items: [
      { logical_id: 'tw-bull-oguzerkan-20261116', kind: 'opinion', category: 'external_opinion', title: 'oguzerkan：AI capex 仍看多', body: '代表论点…', author: 'oguzerkan', stance: 'bull', topics: ['AI capex'], symbols: ['AVGO'], importance: 2, published_at: '2026-11-16T09:00:00+08:00' },
      { logical_id: 'tw-bear-realroseceline-20261116', kind: 'opinion', category: 'external_opinion', title: 'realroseceline：质疑回报周期', body: '代表论点…', author: 'realroseceline', stance: 'bear', topics: ['AI capex'], importance: 3, published_at: '2026-11-16T10:00:00+08:00' }
    ]
  };
  let receipt = await toolCall('ingest_batch', { batch: batch1 });
  assert.equal(receipt.ok, true); assert.equal(receipt.replayed, false);
  assert.equal(receipt.written, 2); assert.equal(receipt.duplicates, 0);
  /* 重放同一批次 → 幂等 */
  receipt = await toolCall('ingest_batch', { batch: batch1 });
  assert.equal(receipt.replayed, true, '同 batch_id 重放应返回原回执');
  assert.equal(db.prepare('SELECT COUNT(*) c FROM messages').get().c, 2, '不产生重复卡');
  /* 撞号合并：同 batch_id 不同内容 → 不丢条目（并发哨兵轮次场景） */
  receipt = await toolCall('ingest_batch', { batch: { batch_id: 'sentinel-collision-1', kind: 'sentinel', items: [{ logical_id: 'col-a', kind: 'event', category: 'fact', title: '第一轮' }] } });
  assert.equal(receipt.written, 1);
  receipt = await toolCall('ingest_batch', { batch: { batch_id: 'sentinel-collision-1', kind: 'sentinel', items: [{ logical_id: 'col-a', kind: 'event', category: 'fact', title: '第一轮' }, { logical_id: 'col-b', kind: 'event', category: 'fact', title: '第二轮新增' }] } });
  assert.equal(receipt.replayed, false, '撞号不再被幂等短路');
  assert.equal(receipt.written, 1, '新条目必须写入');
  assert.equal(receipt.duplicates, 1, '旧条目按内容去重');
  assert.equal(db.prepare("SELECT COUNT(*) c FROM messages WHERE logical_id='col-b'").get().c, 1, '撞号轮次条目未丢失');
  receipt = await toolCall('ingest_batch', { batch: { batch_id: 'sentinel-collision-1', kind: 'sentinel', items: [{ logical_id: 'col-a', kind: 'event', category: 'fact', title: '第一轮' }, { logical_id: 'col-b', kind: 'event', category: 'fact', title: '第二轮新增' }] } });
  assert.equal(receipt.replayed, true, '内容一致的真重试仍幂等返回原回执');
  /* 同 logical_id 内容变化 → 新版本；查询只见最新版 */
  receipt = await toolCall('ingest_batch', { batch: { batch_id: 'twitter-weekly-20261116-fix', kind: 'twitter', items: [{ ...batch1.items[1], body: '补充论据后的修订' }] } });
  assert.equal(receipt.versioned, 1);
  let updates = await toolCall('list_updates', { view: 'opinions' });
  assert.equal(updates.messages.length, 2);
  const bear = updates.messages.find(m => m.logical_id === 'tw-bear-realroseceline-20261116');
  assert.equal(bear.version, 2); assert.equal(bear.body, '补充论据后的修订');
  /* 非法条目被拒绝并给原因 */
  receipt = await toolCall('ingest_batch', { batch: { batch_id: 'bad-batch-001', kind: 'manual', items: [{ logical_id: 'x', kind: 'event', category: 'fact', title: '', symbols: ['spy'] }] } });
  assert.equal(receipt.rejected.length, 1);
  await assert.rejects(() => toolCall('ingest_batch', { batch: { batch_id: 'bad', kind: 'nope' } }), /批次校验失败/);

  const meeting = { logical_id: 'calendar-iedm-2026', kind: 'event', category: 'fact', title: 'IEEE IEDM',
    event_time: '2026-12-12', topics: ['calendar'], url: 'https://ieee-iedm.org/',
    calendar: { start_date: '2026-12-12', end_date: '2026-12-16', status: 'scheduled', timezone: 'America/Los_Angeles' } };
  const release = { logical_id: 'calendar-fomc-2026', kind: 'event', category: 'fact', title: 'FOMC 决议',
    event_time: '2026-12-09T14:00:00-05:00', topics: ['calendar'] };
  await toolCall('ingest_batch', { batch: { batch_id: 'calendar-sample-1', kind: 'calendar', items: [meeting, release] } });
  let selectedEvents = await pageRequest('messages', { query: { topic: 'calendar', event_from: '2026-12-10', event_to: '2026-12-10' } });
  assert.equal(selectedEvents.messages.length, 1);
  assert.equal(selectedEvents.messages[0].logical_id, release.logical_id);
  selectedEvents = await pageRequest('messages', { query: { topic: 'calendar', event_from: '2026-12-15', event_to: '2026-12-15' } });
  assert.equal(selectedEvents.messages[0].calendar.end_date, '2026-12-16');
  await toolCall('ingest_batch', { batch: { batch_id: 'calendar-sample-2', kind: 'calendar',
    items: [{ ...meeting, calendar: { ...meeting.calendar, end_date: '2026-12-14' } }] } });
  selectedEvents = await pageRequest('messages', { query: { topic: 'calendar', event_from: '2026-12-15', event_to: '2026-12-15' } });
  assert.equal(selectedEvents.messages.length, 0, '改期后查询只见最新事件版本');

  /* ---- 1b. 防降级护栏：排期重采不得覆盖已核实的实际值（data-release 专用窄口径） ---- */
  const esItem = extra => ({ logical_id: 'cal-bls-2026-m12-employment-situation', kind: 'event', category: 'fact',
    title: '美国 非农就业报告（2026年11月）', topics: ['calendar'], url: 'https://www.bls.gov/schedule/2026/12_sched_list.htm',
    event_time: '2026-12-04T08:30:00-05:00', calendar: { type: 'data-release', start_date: '2026-12-04', end_date: '2026-12-04',
      timezone: 'America/New_York', reference_period: 'November 2026', ...extra } });
  /* 第一步：排期入库（scheduled） */
  receipt = await toolCall('ingest_batch', { batch: { batch_id: 'guard-seed-1', kind: 'calendar', items: [esItem({ status: 'scheduled' })] } });
  assert.equal(receipt.written, 1, '排期首录正常写入');
  assert.equal(receipt.published_preserved, 0, '首录不涉及保留');
  /* 第二步：官方公布后的已核实版本（published + actual）—— 真实语义变化，放行为新版本 */
  receipt = await toolCall('ingest_batch', { batch: { batch_id: 'guard-published-1', kind: 'calendar',
    items: [esItem({ status: 'published', actual: '-6,000', title: '美国 非农就业报告（2026年11月）：-6,000（已公布）' })] } });
  assert.equal(receipt.written, 1, '排期→已公布放行');
  assert.equal(receipt.published_preserved, 0);
  /* 第三步：下一轮周更的排期重采（held、无 actual）→ 拦下，最新版本保持已公布 */
  receipt = await toolCall('ingest_batch', { batch: { batch_id: 'guard-held-replay-1', kind: 'calendar', items: [esItem({ status: 'held' })] } });
  assert.equal(receipt.written, 0, 'held 排期重采不写新版本');
  assert.equal(receipt.published_preserved, 1, '回执如实计入保留数');
  receipt = await toolCall('ingest_batch', { batch: { batch_id: 'guard-scheduled-replay-1', kind: 'calendar', items: [esItem({ status: 'scheduled' })] } });
  assert.equal(receipt.published_preserved, 1, 'scheduled 同样拦下');
  let guardMsg = await toolCall('list_updates', { prefix: 'cal-bls-2026-m12-employment-situation' });
  assert.equal(guardMsg.messages[0].calendar.status, 'published', '最新版本保持已公布');
  assert.equal(guardMsg.messages[0].calendar.actual, '-6,000', '实际值未被冲掉');
  /* 放行面：cancelled/rescheduled 正式修正、带 actual 的修订、published→published、不同日期/所属期、非 data-release */
  for (const [name, item, batchId] of [
    ['cancelled 修正', esItem({ status: 'cancelled' }), 'guard-cancel-1'],
    ['rescheduled 修正', esItem({ status: 'rescheduled' }), 'guard-resched-1'],
    ['带 actual 的修订', esItem({ status: 'held', actual: '-6,000（修订）' }), 'guard-held-actual-1'],
    ['不同所属期的排期', esItem({ status: 'held', reference_period: 'December 2026', start_date: '2027-01-08', end_date: '2027-01-08', event_time: '2027-01-08T08:30:00-05:00' }), 'guard-other-period-1'],
  ]) {
    receipt = await toolCall('ingest_batch', { batch: { batch_id: batchId, kind: 'calendar', items: [item] } });
    assert.equal(receipt.written, 1, name + '放行');
    assert.equal(receipt.published_preserved, 0, name + '不计保留');
    /* 清场：恢复为已公布最新版本，保证下一轮用例基线一致 */
    receipt = await toolCall('ingest_batch', { batch: { batch_id: batchId + '-restore', kind: 'calendar',
      items: [esItem({ status: 'published', actual: '-6,000' })] } });
    assert.equal(receipt.written, 1, name + '后恢复已公布基线');
  }
  /* 最新版本是 published 但没带 actual：不受保护，排期来件照常流动 */
  receipt = await toolCall('ingest_batch', { batch: { batch_id: 'guard-published-noactual-1', kind: 'calendar',
    items: [{ ...esItem({ status: 'published' }), title: '美国 非农就业报告（仅标记已公布）' }] } });
  assert.equal(receipt.written, 1, 'published 无 actual 的标记版放行');
  receipt = await toolCall('ingest_batch', { batch: { batch_id: 'guard-held-after-noactual-1', kind: 'calendar', items: [esItem({ status: 'held' })] } });
  assert.equal(receipt.written, 1, '无 actual 的 published 不拦排期来件');
  assert.equal(receipt.published_preserved, 0);
  /* 数字 0 是合法 actual：照样受保护 */
  receipt = await toolCall('ingest_batch', { batch: { batch_id: 'guard-published-zero-1', kind: 'calendar',
    items: [{ ...esItem({ status: 'published', actual: 0 }), logical_id: 'cal-bls-2026-m11-job-openings-and-labor-turnover-survey', event_time: '2026-11-03T10:00:00-05:00',
      calendar: { type: 'data-release', start_date: '2026-11-03', end_date: '2026-11-03', timezone: 'America/New_York', reference_period: 'September 2026', status: 'published', actual: 0 } }] } });
  assert.equal(receipt.written, 1, 'actual=0 的已核实版本写入');
  receipt = await toolCall('ingest_batch', { batch: { batch_id: 'guard-held-zero-1', kind: 'calendar',
    items: [{ ...esItem({ status: 'held' }), logical_id: 'cal-bls-2026-m11-job-openings-and-labor-turnover-survey', event_time: '2026-11-03T10:00:00-05:00',
      calendar: { type: 'data-release', start_date: '2026-11-03', end_date: '2026-11-03', timezone: 'America/New_York', reference_period: 'September 2026', status: 'held' } }] } });
  assert.equal(receipt.published_preserved, 1, 'actual=0（数字）也算真有实际值，拦排期重采');
  /* 非日历类型字段缺失（policy-meeting）不受影响 */
  receipt = await toolCall('ingest_batch', { batch: { batch_id: 'guard-fomc-held-1', kind: 'calendar',
    items: [{ logical_id: 'cal-fomc-2026-o08', kind: 'event', category: 'fact', title: 'FOMC 决议', topics: ['calendar'],
      event_time: '2026-12-09T14:00:00-05:00', calendar: { type: 'policy-meeting', status: 'published', start_date: '2026-12-09', end_date: '2026-12-09', timezone: 'America/New_York' } }] } });
  assert.equal(receipt.written, 1, 'policy-meeting published 写入');
  receipt = await toolCall('ingest_batch', { batch: { batch_id: 'guard-fomc-held-2', kind: 'calendar',
    items: [{ logical_id: 'cal-fomc-2026-o08', kind: 'event', category: 'fact', title: 'FOMC 决议', topics: ['calendar'],
      event_time: '2026-12-09T14:00:00-05:00', calendar: { type: 'policy-meeting', status: 'held', start_date: '2026-12-09', end_date: '2026-12-09', timezone: 'America/New_York' } }] } });
  assert.equal(receipt.written, 1, 'policy-meeting 不受护栏约束');
  assert.equal(receipt.published_preserved, 0);
  await toolCall('ingest_batch', { batch: { batch_id: 'opinion-sort-fixture', kind: 'twitter', items: [
    { ...batch1.items[0], logical_id: 'older-event', event_time: '2026-10-01T08:00:00+08:00' },
    { ...batch1.items[0], logical_id: 'newer-event', published_at: '2026-12-01T08:00:00-05:00' }
  ] } });
  const firstOpinion = await toolCall('list_updates', { view: 'opinions', limit: 1 });
  assert.equal(firstOpinion.messages[0].logical_id, 'newer-event', '观点按事件时间排序再分页，缺失回退到发布时间');

  /* ---- 2. 序列入库与查询 ---- */
  receipt = await toolCall('ingest_batch', { batch: { batch_id: 'semis-manual-20261117', kind: 'semis', series: [{ key: 'SEMIS_AI', label: '半导体 AI 主导情绪', provider: 'semiconductor.feargreedchart.com', observations: [{ date: '2026-11-14', value: 71 }] }, { key: 'BAD', observations: [{ date: '2026-13-99', value: 1 }] }] } });
  assert.equal(receipt.rejected.length, 1, '坏观测拒绝');
  assert.equal(db.prepare("SELECT COUNT(*) c FROM observations WHERE series_key='SEMIS_AI'").get().c, 1);
  const semisContext = await toolCall('get_desk_context', {});
  const aiSlot = semisContext.slots.find(s => s.id === 'semi-ai');
  assert.equal(aiSlot.status, 'ok', '已入库情绪指标必须在观察槽位可见');
  assert.equal(aiSlot.parts[0].value, 71);
  assert.equal(aiSlot.parts[0].date, '2026-11-14');
  assert.equal(aiSlot.parts[0].provider, 'semiconductor.feargreedchart.com');

  /* ---- 3. 日记：通道保存 → 更新 → 冲突 ---- */
  const bc = bcInstances.at(-1);
  assert.ok(bc, '应有通道实例');
  let note = await pageRequest('notes.save', { input: { text: '观察：金银比走高，我想验证是否压制白银。', topics: ['金银'], verify_date: '2026-11-10', verify_question: '比值是否回落' } });
  assert.equal(note.action, 'insert'); assert.equal(note.revision, 1);
  const noteId = note.note_id;
  note = await pageRequest('notes.save', { input: { note_id: noteId, base_revision: 1, text: '补充：如果 SLV 相对 GLD 走弱则减仓观察。' } });
  assert.equal(note.action, 'update'); assert.equal(note.revision, 2);
  note = await pageRequest('notes.save', { input: { note_id: noteId, base_revision: 1, text: '过期的编辑' } });
  assert.equal(note.action, 'conflict', '旧 base 修订必须冲突，不静默覆盖');
  assert.ok(note.server.text.includes('补充'));
  const notes = await pageRequest('notes.list', { query: {} });
  assert.equal(notes.notes.length, 1); assert.equal(notes.notes[0].revision, 2);
  /* 到期验证进入 needs 视图与上下文计数 */
  const ctx = await toolCall('get_desk_context');
  assert.equal(ctx.counts.verify_due, 1, 'verify_date 已过期应计入到期');
  assert.equal(ctx.counts.verify_open, 1);
  assert.ok(ctx.slots.length === 13);
  assert.ok(Array.isArray(ctx.pool_symbols) && ctx.pool_symbols.length === 20);

  /* ---- 4. 消息状态 ---- */
  await pageRequest('message.mark', { input: { logical_id: 'tw-bull-oguzerkan-20261116', action: 'read' } });
  updates = await toolCall('list_updates', { view: 'opinions' });
  assert.equal(updates.messages.find(m => m.logical_id === 'tw-bull-oguzerkan-20261116').read, true);

  /* ---- 投资看板：到期扫描只作问题，风险处理后移出当前列表 ---- */
  const boardItem = (id, kind, topics) => ({ logical_id: id, kind, topics, category: 'fact', title: id, actionable: true });
  await toolCall('ingest_batch', { batch: { batch_id: 'board-regression', kind: 'manual', items: [
    boardItem('scan-issue', 'health', ['state-hygiene', 'active-risk']),
    boardItem('qualified-opportunity', 'event', ['investment-opportunity']),
    boardItem('open-risk', 'verify', ['active-risk']),
    boardItem('untagged-review', 'verify', ['state-hygiene'])
  ] } });
  const boardIds = async view => (await toolCall('list_updates', { view })).messages.map(m => m.logical_id);
  assert.deepEqual([...(await boardIds('opportunities'))], ['qualified-opportunity']);
  assert.deepEqual([...(await boardIds('risks'))], ['open-risk']);
  assert.ok((await boardIds('problems')).includes('scan-issue'));
  assert.ok((await boardIds('problems')).includes('untagged-review'));
  assert.ok(!(await boardIds('needs')).includes('scan-issue'));
  await pageRequest('message.mark', { input: { logical_id: 'open-risk', action: 'handle' } });
  assert.equal((await boardIds('risks')).length, 0);

  /* ---- 5. AI 草稿：独立保存，不覆盖原文 ---- */
  const draft = await toolCall('submit_note_draft', { text: 'AI 整理：观察=金银比走高；待验证=11-30 比值', topics: ['金银'], symbols: ['SLV'] });
  assert.equal(draft.ok, true);
  const activeNotes = await pageRequest('notes.list', { query: {} });
  assert.equal(activeNotes.notes.length, 1, '草稿不进入 active 日记列表');

  /* ---- 6. 行情管线：三年 fixture + 增量门槛 + 复权整段重取 + 降级路径 ----
   * 预置 AVGO 为旧 provider（Yahoo）且带窗口外旧行 → 首轮必须走整段重取（同批原子替换）。 */
  receipt = await toolCall('ingest_batch', { batch: { batch_id: 'seed-avgo-yahoo', kind: 'market', series: [{ key: 'AVGO', label: 'Broadcom', provider: 'Yahoo', unit: 'USD', observations: [
    { date: '2020-01-02', value: 70.5 }, { date: '2026-11-13', value: 84.0 }, { date: '2026-11-16', value: 84.4 }, { date: '2026-11-17', value: 84.7 }
  ] }] } });
  assert.equal(receipt.ok, true, 'AVGO 旧口径种子入库');
  nodeCalls.length = 0;
  const snap = await toolCall('refresh_market', {});
  assert.equal(snap.degraded || null, null, '正常刷新不标 degraded');
  assert.equal(snap.quotes.length, 41, '41 个非波动率标的全部在目录中');
  assert.equal(snap.quotes.filter(q => q.status !== 'missing').length, 2, 'SPY（首取全窗口）+ AVGO（口径重取）可用，其余如实 missing');
  assert.equal(snap.indices.length, 3, 'CBOE 三指数');
  assert.equal(snap.macro.length, 0, 'FRED 失败 → 宏观缺口，不冒充');
  assert.ok(snap.errors.some(e => (e.source || '').includes('FRED')), 'FRED 失败要留下缺口记录');
  assert.ok(snap.errors.some(e => e.source === '增量口径' && /AVGO/.test(e.error)), 'AVGO 口径重取要留痕');
  /* 首次入库：三年长度与起点不缩水（>110 日 fixture） */
  const spyCount = db.prepare("SELECT COUNT(*) c FROM observations WHERE series_key='SPY'").get().c;
  assert.equal(spyCount, 760, 'SPY 首次入库即完整三年深度');
  assert.equal(db.prepare("SELECT MIN(date) d FROM observations WHERE series_key='SPY'").get().d, SPY_SESSIONS[0], '三年起点不变');
  const spySnap = snap.quotes.find(q => q.symbol === 'SPY');
  assert.equal(spySnap.observations, 760, 'quote 序列已回填完整长度（不是 110 日指标窗口）');
  assert.equal(spySnap.close, spyBars.raw.at(-1).close);
  /* 复权整段重取：AVGO 旧口径行被同一批原子替换，窗口外旧行清除 */
  const avgoCount = db.prepare("SELECT COUNT(*) c FROM observations WHERE series_key='AVGO'").get().c;
  assert.equal(avgoCount, 740, 'AVGO 重取后为完整三年深度');
  assert.equal(db.prepare("SELECT COUNT(*) c FROM observations WHERE series_key='AVGO' AND date='2020-01-02'").get().c, 0, '旧 provider 的窗口外旧行已被替换清除');
  assert.equal(db.prepare("SELECT provider FROM series WHERE key='AVGO'").get().provider, 'Alpaca SIP', 'series 口径更新为新 provider');
  const avgoSnap = snap.quotes.find(q => q.symbol === 'AVGO');
  assert.equal(avgoSnap.observations, 740);
  assert.ok(avgoSnap.revisionNote && /整段重取替换/.test(avgoSnap.revisionNote), '重取标的卡片带口径说明');
  /* 批次上限：全窗口/重取 ≤8，增量 ≤12 */
  for (const c of nodeCalls) {
    if (c.method !== 'market.refresh') continue;
    assert.ok(c.params.symbols.length <= 12, '单批 ≤12');
    if (JSON.stringify(c.params.starts || {}) === '{}' && c.params.symbols.length) assert.ok(c.params.symbols.length <= 8, '全窗口/重取批次 ≤8');
  }
  const vix = db.prepare("SELECT value FROM observations WHERE series_key='VIX' AND date='2026-11-17'").get();
  assert.equal(vix.value, 17.3);
  let runs = await pageRequest('runs.list', {});
  assert.ok(runs.runs[0].summary.includes('宏观 0/4'));
  /* 第二轮：SPY/AVGO 均为增量（≥300 点、同口径、重叠有效），三年长度与起点保持 */
  nodeCalls.length = 0;
  const snap2 = await toolCall('refresh_market', {});
  const spySnap2 = snap2.quotes.find(q => q.symbol === 'SPY');
  assert.equal(spySnap2.incremental, true, '同口径新鲜序列走增量');
  assert.equal(spySnap2.observations, 760, '增量回填后序列长度不缩水');
  assert.equal(spySnap2.series?.length, undefined, 'refresh_market 不携带 series 明细（走 Library）');
  assert.equal(db.prepare("SELECT COUNT(*) c FROM observations WHERE series_key='SPY'").get().c, 760, '增量 REPLACE 不翻倍');
  assert.equal(db.prepare("SELECT MIN(date) d FROM observations WHERE series_key='SPY'").get().d, SPY_SESSIONS[0], '增量不改变三年起点');
  const incrementalBatch = nodeCalls.find(c => c.method === 'market.refresh' && Object.keys(c.params.starts || {}).length);
  assert.ok(incrementalBatch, '第二轮存在增量批次');
  assert.equal(db.prepare("SELECT COUNT(*) c FROM observations WHERE series_key='AVGO'").get().c, 740, 'AVGO 增量后长度不变');
  /* 第三轮：整轮 Alpaca 失败 → degraded 标记、保留旧时点、CBOE 仍刷新、runs 记 failed */
  nodeFail = true;
  const snap3 = await toolCall('refresh_market', {});
  assert.equal(snap3.degraded, true, '整轮失败必须标 degraded，不冒充本轮成功');
  assert.equal(snap3.fetchedAt, snap2.fetchedAt, '行情时点保留上次真实时间');
  const spyStale = snap3.quotes.find(q => q.symbol === 'SPY');
  assert.equal(spyStale.status, 'stale', '保留旧行情并标陈旧');
  assert.equal(snap3.indices.length, 3, '失败轮次 CBOE 仍独立刷新');
  assert.equal(db.prepare("SELECT COUNT(*) c FROM observations WHERE series_key='SPY'").get().c, 760, '失败轮次不动行情观测');
  runs = await pageRequest('runs.list', {});
  assert.ok(runs.runs[0].summary.includes('Alpaca 拉取失败'), '失败运行如实记录');
  /* 第四轮：恢复 → 回到增量路径，degraded 清除 */
  nodeFail = false;
  const snap4 = await toolCall('refresh_market', {});
  assert.equal(snap4.degraded || null, null);
  assert.equal(snap4.quotes.find(q => q.symbol === 'SPY').status, 'available', '恢复后行情可用');
  assert.equal(db.prepare("SELECT COUNT(*) c FROM observations WHERE series_key='SPY'").get().c, 760);
  /* 安全：公开 ingest_batch 输入带 replace:true 不得触发删历史（始终 upsert） */
  const beforeHostile = db.prepare("SELECT COUNT(*) c FROM observations WHERE series_key='SPY'").get().c;
  const hostile = await toolCall('ingest_batch', { batch: { batch_id: 'hostile-replace-1', kind: 'market', series: [
    { key: 'SPY', provider: 'Yahoo', observations: [{ date: '2019-01-02', value: 1 }, { date: '2026-11-17', value: spyBars.adjusted.at(-1).value }], replace: true }
  ] } });
  assert.equal(hostile.ok, true);
  const afterHostile = db.prepare("SELECT COUNT(*) c FROM observations WHERE series_key='SPY'").get().c;
  assert.equal(afterHostile, beforeHostile + 1, 'replace 字段被忽略：旧行未删，仅 upsert 追加 1 行');
  assert.ok(db.prepare("SELECT date FROM observations WHERE series_key='SPY' ORDER BY date ASC LIMIT 1").get().date === '2019-01-02', 'upsert 语义保持（新日期照常写入）');

  /* ---- 7. get_snapshot 兼容 ---- */
  const cached = await toolCall('get_snapshot', {});
  assert.equal(cached.db_ready, true);
  assert.ok(Array.isArray(cached.quotes));

  /* ---- 8. A 股观察区：内置网页视图入口（页面通道 → main.js → cindy.preview） ---- */
  {
    previewCalls.length = 0; previewBehavior = 'ok';
    const ok = await pageRequest('overview.openpage', { input: { page: 'gold' } });
    assert.equal(ok.ok, true);
    assert.equal(previewCalls.at(-1).url, 'https://market.etftrack.cc.cd/#gold-reserves-section', '黄金页保留锚点直达');
    assert.equal(previewCalls.at(-1).reuseExisting, true);
    const okDog = await pageRequest('overview.openpage', { input: { page: 'dog' } });
    assert.equal(okDog.ok, true);
    assert.equal(previewCalls.at(-1).url, 'https://dog.etftrack.cc.cd');
    assert.equal(previewCalls.length, 2, '按需各开一次，不预加载');
    /* 宿主拒绝（白名单外/权限问题）：按 SDK 真实回执如实报败，不假装成功 */
    previewBehavior = 'refused';
    const refused = await pageRequest('overview.openpage', { input: { page: 'gold' } });
    assert.equal(refused.ok, false);
    assert.equal(refused.errorCode, 'URL_NOT_ALLOWED');
    assert.match(refused.message, /URL_NOT_ALLOWED/);
    previewBehavior = 'ok';
    /* 回执没有 ok 确认：不得当作打开成功 */
    previewBehavior = 'garbage';
    const garbage = await pageRequest('overview.openpage', { input: { page: 'gold' } });
    assert.equal(garbage.ok, false); assert.equal(garbage.errorCode, 'PREVIEW_UNVERIFIED');
    previewBehavior = 'ok';
    /* 未知页面拒绝；显式 ID 白名单同时挡掉原型属性 */
    const reachedBefore = previewCalls.length;
    const unknown = await pageRequest('overview.openpage', { input: { page: 'else' } });
    assert.equal(unknown.ok, false); assert.equal(unknown.errorCode, 'PAGE_UNKNOWN');
    const proto = await pageRequest('overview.openpage', { input: { page: 'toString' } });
    assert.equal(proto.ok, false); assert.equal(proto.errorCode, 'PAGE_UNKNOWN', '原型属性不得当作页面 ID');
    assert.equal(previewCalls.length, reachedBefore, '被拒绝的页面不会触达预览入口');
    /* 宿主没有 preview 入口：待接入，不退系统浏览器 */
    const hadPreview = fakeCindy.preview; delete fakeCindy.preview;
    const missing = await pageRequest('overview.openpage', { input: { page: 'dog' } });
    assert.equal(missing.ok, false); assert.equal(missing.errorCode, 'PREVIEW_UNAVAILABLE');
    assert.match(missing.message, /待接入/);
    fakeCindy.preview = hadPreview;
  }

  /* ---- boot 自愈：打开序列瞬断不再永久缓存（2026-12-05 热更新故障回归） ---- */
  {
    /* 模拟热更新后的新实例：清掉已缓存的 boot promise，让下一次调用从头走打开序列 */
    vm.runInContext('booted = null; dbReady = false; dbDisabledReason = null;', context);
    /* 6 次 = 工具壳 boot 一轮 3 次 + ingest 内 boot 一轮 3 次，连续两轮全失败才如实报错 */
    dbOpenGate.remainingFails = 6;
    await assert.rejects(() => toolCall('ingest_batch', { batch: { batch_id: 'boot-fail-probe', kind: 'manual', items: [{ logical_id: 'boot-fail-probe-1', kind: 'event', category: 'fact', title: '瞬断期探测' }] } }),
      /持久库不可用：.*db\.open/, '瞬断期如实报错，不冒充可用');
    dbOpenGate.remainingFails = 0;   // 宿主桥恢复
    const ctx = await toolCall('get_desk_context', {});
    assert.equal(ctx.db_ready, true, 'boot 不永久缓存失败：下一次调用重试打开序列并恢复');
    assert.equal(ctx.db_note ?? null, null, '自愈成功后清掉旧故障原因');
    const rb = await toolCall('ingest_batch', { batch: { batch_id: 'boot-recovery-check', kind: 'manual', items: [{ logical_id: 'boot-recovery-1', kind: 'event', category: 'fact', title: '自愈后可写' }] } });
    assert.equal(rb.written, 1, '恢复后写路径正常');
  }

  /* ---- 恢复标记（仅本机 kv.deskDbPath）：独立库路径切换、非法名拒绝、清除回退 ---- */
  {
    const st = await toolCall('restore_marker', {});
    assert.equal(st.ok, true, 'restore_marker status 可用（不依赖持久库）');
    assert.equal(st.marker ?? null, null, '初始无标记');
    kvState.deskDbPath = 'desk-restored-20261205.sqlite';
    vm.runInContext('booted = null; dbReady = false; dbDisabledReason = null;', context);
    const ctx1 = await toolCall('get_desk_context', {});
    assert.equal(ctx1.db_ready, true, '标记生效后独立库可打开');
    assert.equal(dbOpenLog.at(-1), 'desk-restored-20261205.sqlite', 'db.open 使用标记指向的独立库路径');
    const bad = await toolCall('restore_marker', { use: '../evil.sqlite' });
    assert.equal(bad.ok, false, '非法路径拒绝');
    assert.equal(bad.errorCode, 'BAD_PATH', '路径分隔符被拒');
    const set2 = await toolCall('restore_marker', { use: 'desk-b.sqlite' });
    assert.equal(set2.ok, true, '写入标记');
    assert.equal(set2.marker, 'desk-b.sqlite');
    vm.runInContext('booted = null; dbReady = false; dbDisabledReason = null;', context);
    await toolCall('get_desk_context', {});
    assert.equal(dbOpenLog.at(-1), 'desk-b.sqlite', '下一次 boot 打开新标记路径');
    const cleared = await toolCall('restore_marker', { use: null });
    assert.equal(cleared.ok, true, '清除标记');
    assert.equal(cleared.marker, null);
    assert.equal(Object.prototype.hasOwnProperty.call(kvState, 'deskDbPath'), false, 'kv 键已移除');
    vm.runInContext('booted = null; dbReady = false; dbDisabledReason = null;', context);
    await toolCall('get_desk_context', {});
    assert.equal(dbOpenLog.at(-1), 'desk.sqlite', '清除后回退默认路径');
  }

  console.log('PASS: 迁移、幂等与版本化、序列校验、日记保存/更新/冲突、needs 计数、消息状态、AI 草稿隔离、三年行情增量（首取全窗口/增量不缩水/口径重取原子替换/批次上限/降级保留时点/CBOE 独立刷新）、A股观察区按需预览（锚点/拒绝回执/未知页/无入口待接入）、boot 打开序列瞬断自愈、恢复标记切换与回退');
})().catch(e => { console.error('FAIL:', e.message, e.stack); process.exit(1); });
