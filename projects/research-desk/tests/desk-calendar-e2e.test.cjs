'use strict';
/* desk-calendar-e2e.test.cjs — 采集产物 → ingest_batch → 页面查询 → 页面渲染 整条链。
 * a) 子进程跑真实 desk_calendar_collect.py（--today 2026-11-29 + 内联 fixture）；
 * b) vm 假宿主（node:sqlite）加载真实 main.js，经页面通道入库并跑页面实际使用的三种查询
 *    （首页 ±30 天、月历整月、按日命中）；
 * c) 断言验收事件字段齐全、跨日事件逐日命中、同批次重入库幂等（duplicates、不产生新版本）、
 *    状态 scheduled→held 产生新版本且查询只见最新版；
 * d) 查询结果喂给真实 desk-workspace.js 的 loadEvents/loadCalendarMonth → timelinePanel/renderCalendar，
 *    12 月月历含 FOMC（8、9）、非农（4）、IEDM（12–16）、国民经济（15）；时间轴 next 高亮正确。
 * 全程无网络：collect 走 fixture，行情 fetch 无 fixture 即失败但不影响本链路。 */
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
/* 采集脚本默认按 canonical 布局相对定位（插件在 90_AUTOMATION/RESEARCH_DESK_SRC 下）；
 * 独立源码副本跑测试时用 DESK_CALENDAR_COLLECT 指到真实管线，找不到就如实跳过。 */
const COLLECT = process.env.DESK_CALENDAR_COLLECT || path.join(ROOT, '..', '..', 'PIPELINES', 'desk_calendar_collect.py');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-cal-e2e-'));
if (!fs.existsSync(COLLECT)) {
  console.log(`SKIP: 找不到采集脚本 ${COLLECT}（设 DESK_CALENDAR_COLLECT 指向 desk_calendar_collect.py）`);
  process.exit(0);
}

/* ---- 内联 fixture：结构对齐官方页（2026-11-29 实测），日期全部落在验收窗口 ---- */
const FOMC_FIXTURE = `
<div class="panel panel-default">
  <div class="panel-heading"><h4><a id="111">2026 FOMC Meetings</a></h4></div>
  <div class="row fomc-meeting" ">
    <div class="fomc-meeting__month col-xs-5"><strong>November</strong></div>
    <div class="fomc-meeting__date col-xs-4">4-5</div>
    <div><strong>Statement:</strong> <a href="/monetarypolicy/files/monetary20261105a1.pdf">PDF</a>
      <strong>Minutes:</strong> <a href="/monetarypolicy/fomcminutes20261105.htm">HTML</a> (Released November 25, 2026)</div>
  </div>
  <div class="fomc-meeting--shaded row fomc-meeting">
    <div class="fomc-meeting--shaded fomc-meeting__month col-xs-5"><strong>December</strong></div>
    <div class="fomc-meeting__date col-xs-4">8-9*</div>
    <div><a href="/monetarypolicy/fomcpressconf20261209.htm">Press Conference</a></div>
  </div>
  <div class="panel-footer">* Meeting associated with a Summary of Economic Projections.</div>
</div>`;
const BLS_FIXTURE = `Last Modified Date: November 24, 2026
December 2026 Release Schedule

Friday, December 04, 2026
08:30 AM
Employment Situation for November 2026

Thursday, December 10, 2026
08:30 AM
Consumer Price Index for November 2026
`;
const NBS_FIXTURE = `<title>2026年国家统计局主要统计信息发布日程表 - 国家统计局</title>
<table>
<tr><td>序号</td><td>内容</td><td>1月</td><td>2月</td><td>3月</td><td>4月</td><td>5月</td><td>6月</td><td>7月</td><td>8月</td><td>9月</td><td>10月</td><td>11月</td><td>12月</td></tr>
<tr><td rowspan="2">1</td><td rowspan="2">国民经济运行情况</td><td rowspan="2">……</td><td rowspan="2">……</td><td rowspan="2">……</td><td rowspan="2">……</td><td rowspan="2">……</td><td rowspan="2">……</td><td rowspan="2">……</td><td rowspan="2">……</td><td rowspan="2">……</td><td rowspan="2">……</td><td rowspan="2">……</td><td>15/二</td></tr>
<tr><td>10:00</td></tr>
<tr><td rowspan="2">4</td><td rowspan="2">采购经理指数月度报告</td><td rowspan="2">……</td><td rowspan="2">……</td><td rowspan="2">……</td><td rowspan="2">……</td><td rowspan="2">……</td><td rowspan="2">……</td><td rowspan="2">……</td><td rowspan="2">……</td><td rowspan="2">……</td><td rowspan="2">……</td><td rowspan="2">……</td><td>31/四</td></tr>
<tr><td>9:30</td></tr>
</table>`;

const fixturesDir = path.join(tmp, 'fixtures');
fs.mkdirSync(fixturesDir);
fs.writeFileSync(path.join(fixturesDir, 'fed_fomc.html'), FOMC_FIXTURE);
fs.writeFileSync(path.join(fixturesDir, 'bls_schedule.txt'), BLS_FIXTURE);
fs.writeFileSync(path.join(fixturesDir, 'nbs_schedule.html'), NBS_FIXTURE);

/* ---- a) 子进程：真实采集器 ---- */
const batchPath = path.join(tmp, 'calendar-20261129.json');
const proc = spawnSync('python3', [COLLECT, 'collect', '--today', '2026-11-29', '--fixtures', fixturesDir,
  '--output', batchPath, '--days-back', '30', '--days-ahead', '45'], { encoding: 'utf8', timeout: 60000 });
if (proc.status !== 0) {
  console.error('FAIL: collect 子进程失败', proc.stderr, proc.stdout);
  process.exit(1);
}
const collectResult = JSON.parse(proc.stdout.trim().splitlines ? proc.stdout.trim().split('\n').at(-1) : proc.stdout.trim().split('\n').at(-1));
assert.equal(collectResult.ok, true, 'collect 协议帧 ok');
const batch = JSON.parse(fs.readFileSync(batchPath, 'utf8')).batch;
assert.equal(batch.kind, 'calendar');
const ids = () => batch.items.map(i => i.logical_id);
for (const key of ['cal-bls-2026-m12-employment-situation', 'cal-bls-2026-m12-consumer-price-index',
  'cal-fomc-2026-o02', 'cal-nbs-2026-r01-m12', 'cal-nbs-2026-r04-m12',
  'cal-seed-iedm-2026', 'cal-seed-weiduanju-forum-2026']) {
  assert.ok(ids().includes(key), '采集产物含 ' + key);
}

/* ---- b) vm 假宿主：真实 main.js + 页面通道 ---- */
const db = new DatabaseSync(path.join(tmp, 'desk.sqlite'));
function execOne(sql, params) {
  const first = sql.trimStart().split(/\s+/)[0].toUpperCase();
  if (first === 'SELECT' || first === 'WITH') return { rows: db.prepare(sql).all(...(params || [])) };
  const info = db.prepare(sql).run(...(params || []));
  return { changes: info.changes };
}
const fakeLibrary = async req => {
  switch (req.op) {
    case 'open': case 'status': return { ok: true, state: 'ready' };
    case 'db.open': return { ok: true };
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
const posted = [];
const bcInstances = [];
class FakeBC { constructor() { this.onmessage = null; bcInstances.push(this); } postMessage(m) { posted.push(m); } }
const sentResults = [];
let hostHandler = null;
const fakeCindy = {
  library: fakeLibrary,
  fetch: async () => ({ ok: false, status: 404, message: 'no fixture' }),
  node: { request: async () => ({ ok: false, message: 'e2e 不取行情' }) },
  tasks: undefined,
  send: async m => { sentResults.push(m); },
  onHostMessage: fn => { hostHandler = fn; }
};
const fakeDocument = {
  head: { append(el) { queueMicrotask(() => el.onload && el.onload()); } },
  createElement: () => ({ src: '', onload: null, onerror: null }),
  querySelector: () => null,
  querySelectorAll: () => []
};
/* 冻结「今天」= 2026-11-29（与 collect --today 同一天）：时间轴 next 高亮应落在 12/04 非农 */
const FROZEN_NOW = Date.UTC(2026, 10, 29, 0, 30, 0);
class FrozenDate extends Date {
  constructor(...args) { super(...(args.length ? args : [FROZEN_NOW])); }
  static now() { return FROZEN_NOW; }
}
const context = {
  console, Date: FrozenDate, Math, JSON, Map, Set, Promise, Object, Array, Number, String, Boolean, Error, Intl,
  TextEncoder, crypto, queueMicrotask, setTimeout, clearTimeout, FormData,
  document: fakeDocument, BroadcastChannel: FakeBC,
  DeskMarket: require('../market.js'),
  DeskCore: require('../desk-core.js'),
  fetch: async url => { if (url === '/kv') return { ok: true, json: async () => ({}) }; return { ok: false }; },
  cindy: fakeCindy
};
context.globalThis = context;
vm.createContext(context);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8'), context);

function toolCall(tool, args) {
  return new Promise(async (resolve, reject) => {
    const callId = 'c' + (sentResults.length + 1);
    await hostHandler({ type: 'tool-call', tool, args, callId });
    const r = sentResults.find(m => m.callId === callId);
    if (!r) { reject(new Error(tool + ' 未交卷')); return; }
    r.ok ? resolve(r.result) : reject(new Error(r.message));
  });
}
function pageRequest(action, payload) {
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
const count = (html, re) => (String(html).match(re) || []).length;

/* ---- d) 前置：把真实 desk-workspace.js 也装进同一沙箱，request 直连页面通道 ---- */
const wsElements = new Map();
const wsElement = sel => {
  if (!wsElements.has(sel)) wsElements.set(sel, { innerHTML: '', textContent: '', value: '', disabled: false, listeners: {}, addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); } });
  return wsElements.get(sel);
};
context.$ = wsElement;
context.document.querySelector = wsElement;
context.document.querySelectorAll = () => [];
context.esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
context.fmtDate = d => typeof d === 'string' ? d.slice(0, 10) : '—';
context.shortDate = d => typeof d === 'string' ? d.slice(5, 10) : '';
context.pct = v => typeof v === 'number' ? v.toFixed(2) + '%' : '—';
context.slotCard = s => `<div class="slot">${String(s.title)}</div>`;
context.DEC_STATUS_CN = { decided: '已决定', placed: '已下单', filled: '已成交', revoked: '已撤销', expired: '已过期' };
context.state = { route: 'diary', notes: [], noteSel: null, context: { slots: [] }, series: {} };
context.render = () => {};
context.navigate = async route => { context.state.route = route; };
context.loadNotes = async () => {};
/* 页面后台直连：desk-workspace 的 request('messages', {query}) / wsRequest(action,{input}) */
context.request = async (action, payload = {}) => pageRequest(action, { query: payload.query, input: payload.input });
context.confirm = () => true;
vm.runInContext(fs.readFileSync(path.join(ROOT, 'desk-workspace.js'), 'utf8'), context);
const run = (expr, ...args) => vm.runInContext(`(${expr})(${args.map(a => JSON.stringify(a)).join(',')})`, context);
const set = (expr, value) => vm.runInContext(`${expr} = ${JSON.stringify(value)}`, context);

(async () => {
  await sleep(60); // 等 boot()（迁移 + 槽位）
  assert.equal(db.prepare('PRAGMA user_version').get().user_version >= 5, true);

  /* ---- c0) 重点提升：IEDM 先按旧 importance=2 入库，再用新批次升到 1 ----
   * 模拟 2.2.0 已装库里的旧版本；同 logical_id 内容变化 → 新版本，查询只见最新版。 */
  const stale = JSON.parse(JSON.stringify(batch));
  stale.batch_id = 'calendar-20261129-seedimp';
  const staleIedm = stale.items.find(i => i.logical_id === 'cal-seed-iedm-2026');
  staleIedm.importance = 2;   // 模拟 2.2.0 已装库里的旧版本（只动 importance）
  const staleReceipt = await toolCall('ingest_batch', { batch: stale });
  assert.equal(staleReceipt.ok, true, '旧重要性批次入库');

  /* ---- 入库：真实采集批次（IEDM 相对旧重要性批次内容变化 → 只写它一条，其余 7 条计 duplicates） ---- */
  const receipt = await toolCall('ingest_batch', { batch });
  assert.equal(receipt.ok, true, '批次入库成功');
  assert.equal(receipt.replayed, false);
  assert.equal(receipt.written, 1, '只有 IEDM 写入新版本');
  assert.equal(receipt.versioned, 1, 'IEDM 升版本');
  assert.equal(receipt.duplicates, batch.items.length - 1, '其余条目按内容去重');
  assert.equal(receipt.rejected.length, 0, '无拒绝');
  const msgRows = () => db.prepare('SELECT COUNT(*) c FROM messages').get().c;
  const afterFirst = msgRows();

  /* ---- c0 断言：IEDM 同 ID 升版本，最新版 importance=1 ---- */
  const iedmLatest = db.prepare(
    "SELECT version, importance FROM messages WHERE logical_id='cal-seed-iedm-2026' ORDER BY version DESC").all();
    assert.deepEqual(iedmLatest.map(r => [r.version, r.importance]), [[2, 1], [1, 2]],
    'IEDM：v2 importance=1（最新在前），v1 importance=2（旧）');
  assert.equal(db.prepare("SELECT COUNT(DISTINCT logical_id) c FROM messages WHERE logical_id='cal-seed-iedm-2026'").get().c,
    1, 'logical_id 不变');

  /* ---- c1) 首页查询：topic=calendar ±30 天（eventWindow('1m')，今天冻结在 2026-11-29） ---- */
  const home = await pageRequest('messages', { query: { topic: 'calendar', event_from: '2026-10-30', event_to: '2026-12-29', limit: 200 } });
  const monthQuery = await pageRequest('messages', { query: { topic: 'calendar', event_from: '2026-12-01', event_to: '2026-12-31', limit: 200 } });
  const byId = new Map([...home.messages, ...monthQuery.messages].map(m => [m.logical_id, m]));
  const ACCEPTANCE = {
    'cal-bls-2026-m12-employment-situation': '12/04 非农',
    'cal-fomc-2026-o02': '12/08–09 FOMC',
    'cal-bls-2026-m12-consumer-price-index': '12/10 CPI',
    'cal-seed-iedm-2026': '12/12–16 IEDM',
    'cal-nbs-2026-r01-m12': '12/15 国民经济运行情况',
    'cal-nbs-2026-r04-m12': '12/31 PMI'
  };
  for (const [lid, label] of Object.entries(ACCEPTANCE)) {
    const m = byId.get(lid);
    assert.ok(m, '页面查询（首页 ±30 天 ∪ 12 月月历）查得到：' + label);
    const cal = m.calendar || {};
    assert.equal(typeof cal.start_date, 'string', label + ' calendar.start_date');
    assert.equal(typeof cal.end_date, 'string', label + ' calendar.end_date');
    assert.equal(typeof cal.timezone, 'string', label + ' calendar.timezone');
    assert.equal(typeof cal.region, 'string', label + ' calendar.region');
    assert.equal(typeof cal.status, 'string', label + ' calendar.status');
    assert.equal(m.topics[0], 'calendar', label + ' topics 首位');
    assert.ok(/[+-]\d{2}:\d{2}/.test(String(m.event_time)), label + ' event_time 带时区偏移');
    if (cal.type === 'data-release') assert.equal(typeof cal.reference_period, 'string', label + ' reference_period');
  }
  /* 首页 ±30 天与月历各自的命中面：12/31 PMI 在 +30 天之外，由月历查询命中 */
  for (const lid of ['cal-bls-2026-m12-employment-situation', 'cal-fomc-2026-o02', 'cal-bls-2026-m12-consumer-price-index',
    'cal-seed-iedm-2026', 'cal-nbs-2026-r01-m12', 'cal-seed-weiduanju-forum-2026']) {
    assert.ok(home.messages.some(m => m.logical_id === lid), '首页 ±30 天含 ' + lid);
  }
  assert.ok(monthQuery.messages.some(m => m.logical_id === 'cal-nbs-2026-r04-m12'), '12/31 PMI 由 12 月月历查询命中');
  /* c0 续：listUpdates 只返回最新版本，IEDM 最新版 importance=1（上首页重点） */
  const iedmInView = byId.get('cal-seed-iedm-2026');
  assert.equal(iedmInView.version, 2, 'listUpdates 只给最新版本');
  assert.equal(iedmInView.importance, 1, 'IEDM 最新版 importance=1');

  /* ---- c2) 月历查询：12 月整月（上面 monthQuery 已取） ---- */
  const decIds = new Set(monthQuery.messages.map(m => m.logical_id));
  for (const lid of Object.keys(ACCEPTANCE)) assert.ok(decIds.has(lid), '12 月月历查得到：' + lid);
  assert.ok(!decIds.has('cal-seed-weiduanju-forum-2026'), '11/05 论坛不进 12 月窗');

  /* ---- c3) 跨日事件在起止之间每天都命中 ---- */
  for (const day of ['2026-12-08', '2026-12-09']) {
    const hit = await pageRequest('messages', { query: { topic: 'calendar', event_from: day, event_to: day } });
    assert.ok(hit.messages.some(m => m.logical_id === 'cal-fomc-2026-o02'), 'FOMC 跨日：' + day + ' 命中');
  }
  for (const day of ['2026-12-12', '2026-12-13', '2026-12-14', '2026-12-15', '2026-12-16']) {
    const hit = await pageRequest('messages', { query: { topic: 'calendar', event_from: day, event_to: day } });
    assert.ok(hit.messages.some(m => m.logical_id === 'cal-seed-iedm-2026'), 'IEDM 跨日：' + day + ' 命中');
  }

  /* ---- c4) 同批次重复入库：撞内容 → duplicates 计数，不产生新版本 ---- */
  const reReceipt = await toolCall('ingest_batch', { batch });
  assert.equal(reReceipt.replayed, true, '同 batch_id 同内容 = 真重试，幂等返回原回执');
  assert.equal(msgRows(), afterFirst, '重试不产生新行');
  const touched = JSON.parse(JSON.stringify(batch));
  touched.window = { start: '2026-10-31T00:00:00+08:00', end: '2027-01-14T23:59:59+08:00' };  // 内容变 → 撞号合并
  const mergeReceipt = await toolCall('ingest_batch', { batch: touched });
  assert.equal(mergeReceipt.replayed, false, '同 batch_id 不同内容走撞号合并');
  assert.equal(mergeReceipt.duplicates, batch.items.length, '全部条目按内容去重计入 duplicates');
  assert.equal(mergeReceipt.versioned, 0, '无新版本');
  assert.equal(msgRows(), afterFirst, '合并后仍无新行');

  /* ---- c5) 状态 scheduled→held：新版本，查询只见最新版 ---- */
  const heldBatch = JSON.parse(JSON.stringify(batch));
  heldBatch.batch_id = 'calendar-20261129-held';
  const fomcItem = heldBatch.items.find(i => i.logical_id === 'cal-fomc-2026-o02');
  fomcItem.calendar.status = 'held';
  fomcItem.body = fomcItem.body.replace('状态：scheduled', '状态：held');
  const v2 = await toolCall('ingest_batch', { batch: heldBatch });
  assert.equal(v2.versioned, 1, 'calendar.status 变化产生新版本');
  const latest = await pageRequest('messages', { query: { topic: 'calendar', event_from: '2026-12-08', event_to: '2026-12-09' } });
  assert.equal(latest.messages.length, 1, '只返回最新版本');
  assert.equal(latest.messages[0].version, 2);
  assert.equal(latest.messages[0].calendar.status, 'held');

  /* ---- d) 页面渲染：真实 desk-workspace.js ---- */
  await run('loadEvents', '1m');                       // 首页时间轴：走真实页面通道查询
  const wsEvents = getWs('workspace.events.length');
  assert.ok(wsEvents >= 6, '页面时间轴拿到事件（≥6 条）');
  const timeline = run('timelinePanel');
  const nextNodes = timeline.match(/<button class="tl-node[^"]*next[^"]*"[^]*?<\/button>/g) || [];
  assert.equal(nextNodes.length, 1, '时间轴只有一个 next 高亮');
  assert.ok(nextNodes[0].includes('非农就业报告'), 'next = 12/04 非农（冻结今天 2026-11-30 后最近的重点事件）');
  assert.ok(nextNodes[0].includes('12-04'), 'next 节点日期 12-04');
  /* IEDM 提为 importance=1 后必须出现在首页时间轴节点里（此前 importance=2 会被 isKeyEvent 滤掉） */
  assert.ok(/<button class="tl-node[^]*?IEDM[^]*?<\/button>/.test(timeline), '时间轴节点含 IEDM');

  await run('loadCalendarMonth', '2026-12');
  set('workspace.keyOnly', false);                     // 月历默认只标重点（IEDM importance=2 会被隐藏），全量模式断言
  const calendar = run('renderCalendar');
  const cell = day => {
    const m = calendar.match(new RegExp(`<button class="cal-day[^"]*" data-calendar-day="2026-12-${String(day).padStart(2, '0')}"[^]*?</button>`));
    return m ? m[0] : '';
  };
  assert.ok(cell(4).includes('非农'), '月历 4 日 = 非农');
  assert.ok(cell(8).includes('FOMC') && cell(9).includes('FOMC'), '月历 8、9 两天 = FOMC');
  assert.ok(cell(15).includes('国民经济'), '月历 15 日 = 国民经济运行情况');
  for (const day of [12, 13, 14, 15, 16]) assert.ok(cell(day).includes('IEDM'), '月历 ' + day + ' 日 = IEDM 跨日');
  /* 重点模式：IEDM 已升为 importance=1，重点模式下照常上格；非重点（PPI，importance 2）不上格 */
  set('workspace.keyOnly', true);
  const calendarKey = run('renderCalendar');
  const keyGrid = calendarKey.match(/<div class="calendar-grid">[^]*?<\/div>/)[0];
  assert.ok(keyGrid.includes('IEDM'), '重点模式下月历格标 IEDM（已升重点）');
  assert.ok(!keyGrid.includes('PPI'), '重点模式下月历格不标非重点（PPI）');

  console.log('PASS: 日历端到端（采集→入库→三类查询→幂等/版本化→月历与时间轴渲染）');
})().catch(e => { console.error('FAIL:', e.message, e.stack); process.exit(1); });

function getWs(expr) { return vm.runInContext(expr, context); }
