'use strict';
/* desk-workspace.test.cjs — 在 vm 沙箱里加载真实 desk-workspace.js，用假后台检验页面逻辑。
 * 覆盖：近期大事件时间轴、完整日历（跨时区、跨日、地区筛选、状态）、
 * 标的分析（各状态、只认当前版本、迟到结果不串版本、候选表与五步）、
 * 外部观点解析与共性与分歧分组、周复盘、策略库（表单载荷、回执展示）、点击路由。
 * 日期全部相对「今天」生成，测试在任何日期运行结论都一样。 */
const assert = require('node:assert/strict');
/* 沙箱里创建的对象原型不同于本进程：结构比较用非严格版（只比内容，不比原型） */
const sameStructure = require('node:assert').deepEqual;
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

/* ---- 假后台：request(action, payload) 按动作路由，并记录调用 ---- */
const calls = [];
const routes = {};
const elements = new Map();
const element = sel => {
  if (!elements.has(sel)) elements.set(sel, { innerHTML: '', textContent: '', value: '', disabled: false, listeners: {}, addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); } });
  return elements.get(sel);
};
const context = {
  console, Date, Math, JSON, Map, Set, Promise, Object, Array, Number, String, Boolean, Error, Intl, FormData,
  setTimeout, clearTimeout, confirm: () => true,
  document: { querySelector: element, querySelectorAll: () => [] },
  $: element,
  esc: v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
  fmtDate: d => typeof d === 'string' ? d.slice(0, 10) : '—',
  shortDate: d => typeof d === 'string' ? d.slice(5, 10) : '',
  pct: v => typeof v === 'number' ? v.toFixed(2) + '%' : '—',
  slotCard: s => `<div class="slot">${String(s.title)}</div>`,
  DEC_STATUS_CN: { decided: '已决定', placed: '已下单', filled: '已成交', revoked: '已撤销', expired: '已过期' },
  state: { route: 'diary', notes: [], noteSel: null, context: { slots: [] }, series: {} },
  render: () => { calls.push(['render']); },
  navigate: async route => { calls.push(['navigate', route]); context.state.route = route; },
  loadNotes: async () => {},
  request: async (action, payload) => { calls.push([action, JSON.parse(JSON.stringify(payload || {}))]); const fn = routes[action]; if (!fn) throw new Error('没有假后台：' + action); return fn(payload || {}); }
};
vm.createContext(context);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'desk-workspace.js'), 'utf8'), context);
const run = (expr, ...args) => vm.runInContext(`(${expr})(${args.map(a => JSON.stringify(a)).join(',')})`, context);
const set = (expr, value) => vm.runInContext(`${expr} = ${JSON.stringify(value)}`, context);
const get = expr => vm.runInContext(expr, context);
const shift = n => run('dateShift', today, n);
const clock = iso => new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso));
const count = (html, re) => (html.match(re) || []).length;

const today = run('cnDate');
const ev = (id, start, end, title, extra = {}) => ({
  logical_id: id, title, importance: 1, kind: 'event', category: 'fact', body: '', event_time: start + 'T00:00:00+08:00',
  calendar: { start_date: start, end_date: end, region: '美国', status: 'scheduled', type: 'data-release', timezone: 'America/New_York' }, ...extra });

/* ================= 小工具 ================= */
assert.equal(run('shortEventTitle', '美国 非农就业报告（2026年11月，12/04 08:30 ET）'), '非农就业报告');
assert.equal(run('shortEventTitle', 'FOMC 议息会议 12/08–12/09（决议 12/09）'), 'FOMC 议息会议');
assert.equal(run('shortEventTitle', 'IEEE IEDM 2026（国际电子器件会议）'), 'IEEE IEDM 2026');
assert.equal(run('eventTag', { title: 'FOMC 议息会议', calendar: { type: 'policy-meeting' } }), '货币政策');
assert.equal(run('eventTag', { title: 'FOMC 书面表决（notation vote）', calendar: { type: 'policy-meeting' } }), '美联储');
assert.equal(run('eventTag', { title: '美国 CPI（x）', calendar: { type: 'data-release', region: '美国' } }), '经济数据');
assert.equal(run('eventTag', { title: '中国 PMI（x）', calendar: { type: 'data-release', region: '中国' } }), '中国经济');
assert.equal(run('eventTag', { title: '微短剧论坛', calendar: { type: 'industry-conference' } }), 'AI 短剧');
assert.equal(run('eventTag', { title: 'IEEE IEDM 2026', calendar: { type: 'industry-conference' } }), '半导体');
assert.equal(run('shanghaiDay', '2026-11-28T17:30:00.000Z'), '2026-11-29', 'UTC 傍晚按上海日期归属到次日');
assert.equal(run('beijingClock', '2026-12-04T08:30:00-05:00'), '21:30', '美东 08:30 换成北京时间');
assert.equal(run('beijingClock', '2026-12-08'), '', '纯日期没有钟点');
const rich = run('richText', '<b>x</b> **粗**\n- 一\n• 二\n### 小标题\n1. 三');
assert.ok(rich.includes('&lt;b&gt;x&lt;/b&gt; <b>粗</b>'), '先转义再加粗');
assert.equal(count(rich, /<li>/g), 2);
assert.ok(rich.includes('<h5>小标题</h5>') && rich.includes('<p>1. 三</p>'));

(async () => {
  /* ================= 近期大事件（相对今天） ================= */
  const NEAR = [
    ev('fomc', shift(20), shift(21), 'FOMC 议息会议', { calendar: { start_date: shift(20), end_date: shift(21), region: '美国', status: 'scheduled', type: 'policy-meeting', timezone: 'America/New_York' } }),
    ev('nfp', shift(5), shift(5), '美国 非农就业报告（x）', { event_time: shift(5) + 'T08:30:00-05:00' }),
    ev('nbs', shift(12), shift(12), '中国 国民经济运行情况（x）', { event_time: shift(12) + 'T10:00:00+08:00', calendar: { start_date: shift(12), end_date: shift(12), region: '中国', status: 'scheduled', type: 'data-release', timezone: 'Asia/Shanghai' } }),
    ev('cpi', shift(-3), shift(-3), '美国 CPI（x）', { event_time: shift(-3) + 'T08:30:00-05:00', calendar: { start_date: shift(-3), end_date: shift(-3), region: '美国', status: 'published', type: 'data-release', timezone: 'America/New_York' } }),
    ev('iedm', shift(40), shift(44), 'IEEE IEDM 2026（国际电子器件会议）', { importance: 2 }),
    ev('jolts', shift(1), shift(1), '美国 JOLTS 职位空缺（x）', { importance: 2, event_time: shift(1) + 'T10:00:00-05:00' })
  ];
  routes.messages = ({ query }) => ({ messages: query.topic === 'calendar' ? NEAR : [] });
  set('workspace.eventRange', '3m');
  await run('loadEvents', '1m');
  sameStructure(calls.filter(c => c[0] === 'messages').at(-1)[1].query, { topic: 'calendar', event_from: shift(-30), event_to: shift(30), limit: 200 });
  assert.equal(get('workspace.eventRange'), '1m');
  assert.equal(get('workspace.events.length'), NEAR.length);
  let html = run('timelinePanel');
  assert.equal(count(html, /class="tl-node/g), 4, '时间轴只列重点事件');
  assert.ok(!html.includes('JOLTS') && !html.includes('IEDM'), '非重点事件不上首页时间轴');
  assert.equal(count(html, /class="tl-node past"/g), 1, '已过去的重点事件置灰');
  assert.ok(html.includes('class="tl-node past"') && html.indexOf('class="tl-node past"') < html.indexOf('非农就业报告'));
  assert.equal(count(html, /class="tl-node next"/g), 1, '只高亮下一个重点事件');
  assert.match(html, /class="tl-node next"[^>]*data-calendar-day="[0-9-]+"[^>]*>[\s\S]{0,80}非农就业报告/, '下一个重点是 5 天后的非农');
  assert.equal(count(html, /data-event-range="/g), 3);
  assert.match(html, /data-event-range="1m" aria-pressed="true"/);
  await run('loadEvents', '3m');
  sameStructure(calls.filter(c => c[0] === 'messages').at(-1)[1].query, { topic: 'calendar', event_from: shift(-90), event_to: shift(90), limit: 200 });
  routes.messages = async () => { throw new Error('后台未连接'); };
  await run('loadEvents', 'year');
  sameStructure(calls.filter(c => c[0] === 'messages').at(-1)[1].query, { topic: 'calendar', event_from: today.slice(0, 4) + '-01-01', event_to: today.slice(0, 4) + '-12-31', limit: 200 });
  assert.equal(get('workspace.events.length'), NEAR.length, '读取失败保留上一次成功列表');
  assert.match(get('workspace.eventsError'), /后台未连接/);
  const failedTl = run('timelinePanel');
  assert.match(failedTl, /事件列表刷新失败：后台未连接/, '失败要明确报错，不静默装作没发生');
  assert.ok(failedTl.includes('class="tl-node'), '保留的列表继续展示');
  set('workspace.events', []);
  assert.match(run('timelinePanel'), /事件暂时读不到：后台未连接/, '没有可用列表时写明原因，不显示空的假时间轴');

  /* ================= 完整日历（落在固定的一天起算的月份） ================= */
  const first = shift(400).slice(0, 7) + '-01';          /* 永远在未来：状态稳定为已排期 */
  const at = day => run('dateShift', first, day - 1);
  const MONTH = first.slice(0, 7);
  const nfpTime = at(4) + 'T08:30:00-05:00';
  const MONTH_EVENTS = [
    ev('fomc', at(8), at(9), 'FOMC 议息会议 12/08–12/09（决议 12/09）', { calendar: { start_date: at(8), end_date: at(9), region: '美国', status: 'scheduled', type: 'policy-meeting', timezone: 'America/New_York' } }),
    { ...ev('nfp', at(4), at(4), '美国 非农就业报告（2026年11月，12/04 08:30 ET）', { event_time: nfpTime }),
      calendar: { start_date: at(4), end_date: at(4), region: '美国', status: 'scheduled', type: 'data-release', timezone: 'America/New_York', reference_period: '2026-11' } },
    { ...ev('nbs', at(15), at(15), '中国 国民经济运行情况（12/15 10:00）', { event_time: at(15) + 'T10:00:00+08:00' }),
      calendar: { start_date: at(15), end_date: at(15), region: '中国', status: 'scheduled', type: 'data-release', timezone: 'Asia/Shanghai' } },
    ev('iedm', at(12), at(16), 'IEEE IEDM 2026（国际电子器件会议）', { importance: 2, event_time: at(12) + 'T00:00:00-08:00', calendar: { start_date: at(12), end_date: at(16), region: '美国', status: 'scheduled', type: 'industry-conference', timezone: 'America/Los_Angeles' } }),
    ev('jolts', at(1), at(1), '美国 JOLTS 职位空缺（x）', { importance: 2, event_time: at(1) + 'T10:00:00-05:00' })
  ];
  routes.messages = ({ query }) => ({ messages: query.topic === 'calendar' ? MONTH_EVENTS : [] });
  set('workspace.eventsError', '');
  await run('loadCalendarMonth', MONTH);
  sameStructure(calls.filter(c => c[0] === 'messages').at(-1)[1].query, { topic: 'calendar', event_from: first, event_to: run('dateShift', run('dateShift', first, 32).slice(0, 7) + '-01', -1), limit: 200 });
  assert.equal(get('workspace.month'), MONTH);
  set('workspace.day', at(4)); set('workspace.region', ''); set('workspace.keyOnly', true);
  let cal = run('renderCalendar');
  const days = new Date(first.slice(0, 4), Number(first.slice(5, 7)), 0).getDate();
  assert.equal(count(cal, /class="cal-day/g), days, '月格数等于当月天数');
  assert.match(cal, new RegExp(`<h3>${first.slice(0, 4)} 年 ${Number(first.slice(5, 7))} 月</h3>`));
  assert.match(cal, new RegExp(`data-calendar-day="${at(4)}"[^>]*aria-label="${at(4)}，1 个事件"`));
  assert.match(cal, new RegExp(`data-calendar-day="${at(1)}"[^>]*aria-label="${at(1)}，0 个事件"`), '只标重点时，非重点事件不计入格子');
  for (const day of [8, 9]) assert.match(cal, new RegExp(`data-calendar-day="${at(day)}"[^>]*aria-label="${at(day)}，1 个事件"`), '跨日会议两天都出现');
  let dayList = cal.slice(cal.indexOf('的事件</h3>'));
  const wd = '日一二三四五六'[new Date(at(4) + 'T00:00:00Z').getUTCDay()];
  assert.match(dayList, new RegExp(`<span>${at(4)} 周${wd}</span>\\s*<span>北京时间 ${clock(nfpTime)}</span>`), '按事件所在时区的日期归档，钟点换成北京时间');
  assert.match(dayList, /数据所属期 2026-11/);
  assert.match(dayList, /<span class="schip ">已排期<\/span>/);
  set('workspace.keyOnly', false);
  cal = run('renderCalendar');
  assert.match(cal, new RegExp(`data-calendar-day="${at(1)}"[^>]*aria-label="${at(1)}，1 个事件"`));
  assert.match(cal, new RegExp(`data-calendar-day="${at(13)}"[^>]*aria-label="${at(13)}，1 个事件"`), '多日会议在起止日之间每天都出现');
  set('workspace.region', '中国');
  cal = run('renderCalendar');
  assert.match(cal, new RegExp(`data-calendar-day="${at(4)}"[^>]*aria-label="${at(4)}，0 个事件"`));
  assert.match(cal, new RegExp(`data-calendar-day="${at(15)}"[^>]*aria-label="${at(15)}，1 个事件"`));
  assert.match(cal, /<button data-calendar-region="美国" aria-pressed="false">美国<\/button>/);
  assert.match(cal, /<button data-calendar-region="" aria-pressed="false">全部地区<\/button>/);
  /* 过去的月份：已举行的事件置灰并标状态 */
  const pastFirst = shift(-400).slice(0, 7) + '-01';
  const pastDay = run('dateShift', pastFirst, 4);
  routes.messages = () => ({ messages: [{ ...ev('forum', pastDay, pastDay, '微短剧论坛', { importance: 3, event_time: pastDay + 'T00:00:00+08:00' }),
    calendar: { start_date: pastDay, end_date: pastDay, region: '中国', status: 'held', type: 'industry-conference', timezone: 'Asia/Shanghai' } }] });
  set('workspace.region', ''); set('workspace.day', pastDay);
  await run('loadCalendarMonth', pastFirst.slice(0, 7));
  cal = run('renderCalendar');
  assert.match(cal, /class="cal-event past"[\s\S]*微短剧论坛[\s\S]*<span class="schip muted">已举行<\/span>/);
  assert.equal(count(cal, /class="cal-event /g), 1);
  assert.match(run('statusChip', 'scheduled', true, false), /class="schip muted">已过去</);
  assert.match(run('statusChip', 'scheduled', false, true), /class="schip ok">进行中</);
  assert.match(run('statusChip', 'rescheduled', false, false), /class="schip warn">已改期</);
  assert.match(run('statusChip', 'cancelled', false, false), /class="schip danger">已取消</);
  assert.match(run('statusChip', 'published', true, false), /class="schip ok">已发布</);
  /* data-release 的排期与已核实分开说 */
  assert.match(run('statusChip', 'published', false, false, 'data-release'), /已公布·值已核实/);
  assert.match(run('statusChip', 'held', true, false, 'data-release'), /排期已过·值未核实/);
  assert.match(run('statusChip', 'held', true, false, 'industry-conference'), /已举行/, '会议类维持已举行口径');

  /* ================= 已公布实际值卡片与「刷新日历」 ================= */
  {
    const pubBase = { logical_id: 'es-pub', kind: 'event', category: 'fact', title: '美国 非农就业报告（已公布）',
      url: 'https://www.bls.gov/news.release/archives/empsit_12042026.htm', event_time: '2026-12-04T08:30:00-05:00',
      calendar: { type: 'data-release', status: 'published', start_date: '2026-12-04', end_date: '2026-12-04', timezone: 'America/New_York', region: '美国', reference_period: 'November 2026' } };
    const cardNum = run('eventCard', { ...pubBase, calendar: { ...pubBase.calendar, actual: -6000, unit: '人', key_note: '失业率 4.0%' } }, today);
    assert.match(cardNum, /cal-actual[^>]*><b>实际值<\/b> -6000 人/, '数字实际值（含负数）原样展示');
    assert.match(cardNum, /失业率 4\.0%/);
    const cardZero = run('eventCard', { ...pubBase, title: 'x（0）', calendar: { ...pubBase.calendar, actual: 0 } }, today);
    assert.match(cardZero, /<b>实际值<\/b> 0/, '实际值 0 是合法值，不能被真值判断吞掉');
    const cardSchedule = run('eventCard', { ...pubBase, calendar: { ...pubBase.calendar, status: 'held' } }, today);
    assert.ok(!cardSchedule.includes('cal-actual'), '排期未核实条目不显示实际值行');
    /* 刷新日历按钮：重读真实库、保留月份/日期/筛选；失败时明确报错并保留上次列表 */
    routes.messages = ({ query }) => ({ messages: query.topic === 'calendar' ? MONTH_EVENTS : [] });
    set('workspace.eventsError', ''); set('workspace.month', MONTH); set('workspace.day', at(4)); set('workspace.region', ''); set('workspace.keyOnly', true);
    await run('loadCalendarMonth', MONTH);
    calls.length = 0;
    await run('handleWorkspaceClick', { dataset: { calendarRefresh: '' } });
    sameStructure(calls.filter(c => c[0] === 'messages').at(-1)[1].query, { topic: 'calendar', event_from: first, event_to: run('dateShift', run('dateShift', first, 32).slice(0, 7) + '-01', -1), limit: 200 }, '刷新日历重读真实日历库');
    assert.equal(get('workspace.day'), at(4), '选中日期保留');
    assert.equal(get('workspace.region'), '', '地区筛选保留');
    assert.equal(get('workspace.keyOnly'), true, '重点筛选保留');
    routes.messages = async () => { throw new Error('日历库暂时打不开'); };
    await run('handleWorkspaceClick', { dataset: { calendarRefresh: '' } });
    assert.equal(get('workspace.events.length'), MONTH_EVENTS.length, '刷新失败保留上次列表');
    assert.match(get('workspace.eventsError'), /日历库暂时打不开/);
    const failedCal = run('renderCalendar');
    assert.match(failedCal, /日历加载失败：日历库暂时打不开/, '加载失败明确展示，不冒充暂无事件');
    set('workspace.day', at(31));
    const failedDay = run('renderCalendar');
    assert.ok(!failedDay.includes('这天暂无已核实事件'), '失败状态下不再写「暂无已核实事件」');
    routes.messages = ({ query }) => ({ messages: query.topic === 'calendar' ? MONTH_EVENTS : [] });
    await run('handleWorkspaceClick', { dataset: { calendarRefresh: '' } });
    const calBottom = run('renderCalendar');
    assert.match(calBottom, /data-calendar-refresh>刷新日历</, '日历页有刷新日历按钮');
    assert.ok(calBottom.includes('https://www.bls.gov/schedule/'), 'BLS 官方排期入口');
    assert.ok(calBottom.includes('https://fred.stlouisfed.org/releases/calendar'), 'FRED 备用交叉核对入口（官方无 www 链接）');
    assert.ok(calBottom.includes('https://tradingeconomics.com/calendar'), 'Trading Economics 第三方入口');
  }

  /* ================= 标的分析 ================= */
  const CANDS = [
    { symbol: 'AVGO', stance: '偏多', zone: '291.5–330', logic: '回踩 250 日低点后放量', steps: { trend: '中期下行，短期反弹', level: '支撑 291.5 阻力 330', reaction: '放量反弹', driver: '财报订单', scenario: '跌破 291.5 看转弱' } },
    { symbol: 'SLV', stance: '观察', zone: '36.9–48.1', logic: '避险升温', steps: { trend: 'b', level: 'c', reaction: 'd', driver: 'e', scenario: 'f' } }
  ];
  const analysis = (status, extra = {}) => ({ id: 'ja1', note_id: 'n1', note_revision: 3, status, model: { requested: 'glm-5.3-flash', resolved: 'glm-5.3-flash', verified: true },
    result: status === 'done' ? { text: '## 一句话结论\n偏震荡\n## 事实与口径\n- 未知', sections: { 一句话结论: '偏震荡', '事实与口径': '- 未知' }, candidates: CANDS, candidates_note: '' } : null,
    error: status === 'failed' ? { code: 'X', kind: 'execution', message: '模型目录中找不到 glm-5.3-flash' } : null, updated_at: '2026-11-29T10:00:00.000Z', ...extra });
  set('workspace.diarySave', null); set('workspace.analysis', null); set('workspace.analysisActive', false); set('workspace.analysisMessage', ''); set('workspace.analysisStale', false);
  assert.match(run('analysisHTML'), /先在左边写下点评/);
  set('workspace.diarySave', { note_id: 'n1', revision: 3 });
  assert.match(run('analysisHTML'), /这一版点评还没有分析/);
  set('workspace.analysisStale', true);
  assert.match(run('analysisHTML'), /当前是第 3 版点评，这一版还没有分析/);
  set('workspace.analysisStale', false); set('workspace.analysisActive', true);
  assert.match(run('analysisHTML'), /spinner[\s\S]*分析进行中|排队中/);
  set('workspace.analysisActive', false); set('workspace.analysis', analysis('failed'));
  let a = run('analysisHTML');
  assert.match(a, /这次分析没有完成：模型目录中找不到 glm-5.3-flash/);
  set('workspace.analysis', analysis('done'));
  a = run('analysisHTML');
  assert.match(a, /<h3>今日操作标的<\/h3>/);
  assert.equal(count(a, /class="cand-row(?: sel)?" role="row"/g), 2, '每个候选一行');
  assert.match(a, /data-analysis-symbol="AVGO"[^>]*aria-pressed="true"/, '默认选第一个候选');
  assert.match(a, /<i class="pill bull">偏多<\/i>/); assert.match(a, /<i class="pill watch">观察<\/i>/);
  assert.match(a, /<div class="step5"><div class="step5-head">① 定趋势<\/div><p>中期下行，短期反弹<\/p><\/div>/);
  assert.match(a, /<div class="step5"><div class="step5-head">⑤ 做推演<\/div><p>跌破 291.5 看转弱<\/p><\/div>/);
  assert.match(a, /模型 glm-5.3-flash（已核对）/);
  assert.match(a, /<h5>事实与口径<\/h5><ul><li>未知<\/li><\/ul>/, '六节原文按标题渲染');
  assert.match(a, /<details class="workspace-entry analysis-full">/, '有候选时六节原文默认收起');
  assert.ok(!a.includes('① 定趋势</div><p>b</p>'), '未选中的候选不渲染五步');
  assert.match(a, /AI 输出是研究候选，不是交易指令/);
  await run('handleWorkspaceClick', { dataset: { analysisSymbol: 'SLV' } });
  a = element('#daily-analysis').innerHTML;
  assert.match(a, /data-analysis-symbol="SLV"[^>]*aria-pressed="true"/);
  assert.match(a, /① 定趋势<\/div><p>b<\/p>/, '点行后只重画分析区并切换五步');
  set('workspace.analysis', analysis('done', { result: { text: '## 一句话结论\n证据不足', sections: { 一句话结论: '证据不足' }, candidates: [], candidates_note: 'symbol 不在行情材料清单：FOO' } }));
  a = run('analysisHTML');
  assert.match(a, /symbol 不在行情材料清单：FOO/);
  assert.match(a, /<details class="workspace-entry analysis-full" open>/, '没有候选时六节原文直接展开');
  assert.ok(!a.includes('cand-table'));
  set('workspace.analysis', analysis('done', { result: { text: '没有标题的整段原文', sections: null, candidates: [] } }));
  assert.match(run('analysisHTML'), /<p>没有标题的整段原文<\/p>/, '标题对不上时退回整段原文');
  set('workspace.analysis', analysis('done', { result: { text: 'x', sections: {}, candidates: [{ symbol: '<img>', stance: '偏多', zone: '1' }] } }));
  assert.match(run('analysisHTML'), /&lt;img&gt;/, '候选里的代码也转义');
  set('workspace.analysis', null); set('workspace.analysisMessage', '上次分析失败（permission）。确认问题解决后重试；未自动重新派发任务。');
  a = run('analysisHTML');
  assert.match(a, /class="notice"[\s\S]*<button data-analysis-retry>重试分析<\/button>/);
  /* 只认当前版本：后台同时有 v2 与 v3 的分析时取 v3；只有旧版本时标「还没有分析」 */
  set('workspace.analysisMessage', ''); set('workspace.diarySave', { note_id: 'n1', revision: 3 }); set('workspace.analysis', null); set('workspace.analysisStale', false);
  routes['journal.analysis'] = () => ({ ok: true, analyses: [analysis('running', { note_revision: 2 }), analysis('done', { id: 'ja3' })] });
  await run('readCurrentAnalysis');
  sameStructure(calls.filter(c => c[0] === 'journal.analysis').at(-1)[1].input, { note_id: 'n1', limit: 12 });
  assert.equal(get('workspace.analysis.id'), 'ja3', '取当前版本的分析，不取仍在跑的旧版本');
  assert.equal(get('workspace.analysis.note_revision'), 3);
  assert.equal(get('workspace.analysisActive'), false);
  routes['journal.analysis'] = () => ({ ok: true, analyses: [analysis('done', { note_revision: 2, id: 'old' })] });
  await run('readCurrentAnalysis');
  assert.equal(get('workspace.analysis'), null, '旧版本的分析不顶替当前版本');
  assert.equal(get('workspace.analysisStale'), true);
  routes['journal.analysis'] = () => ({ ok: true, analyses: [analysis('running', { note_revision: 3 })] });
  await run('readCurrentAnalysis');
  assert.equal(get('workspace.analysisActive'), true, '当前版本仍在跑则继续轮询');
  set('workspace.analysisActive', false);
  /* 迟到结果：请求发出后用户切到另一条点评，返回结果必须被丢弃 */
  let release;
  routes['journal.analysis'] = () => new Promise(resolve => { release = () => resolve({ ok: true, analyses: [analysis('done', { note_revision: 3 })] }); });
  set('workspace.diarySave', { note_id: 'n1', revision: 3 }); set('workspace.analysis', null); set('state.route', 'diary');
  const pending = run('readCurrentAnalysis');
  set('workspace.diarySave', { note_id: 'n2', revision: 1 });
  release();
  await pending;
  assert.equal(get('workspace.analysis'), null, '迟到结果没有写进另一条点评');
  set('state.route', 'opinions');
  const before = calls.length;
  await run('readCurrentAnalysis');
  assert.equal(calls.length, before, '离开日记页后不再读分析');

  /* ================= 外部观点 ================= */
  const vp = (stance, body, extra = {}) => ({ logical_id: 'x-daily-20261128-a', kind: 'opinion', category: 'ai_explainer', title: '降息路径｜日观点', stance, body, symbols: ['SPY', 'QQQ'], ...extra });
  const BODY = '摘要：市场对 12 月降息预期后移。\n参与：5 位作者（牛 1 / 熊 3 / 混合 1 / 未知 0，同作者只计一次）\n—— 代表论点 ——\n· @Alpha（bear，120 赞）：通胀黏性仍在，降息要等明年。 https://x.com/alpha/status/1\n· @Beta（bull，12 赞）：就业走弱足够触发 https://x.com/beta/status/2\n相关标的：SPY、QQQ';
  const parsed = run('parseViewpoint', vp('bear', BODY));
  assert.equal(parsed.parsed, true);
  assert.equal(parsed.label, '降息路径');
  assert.equal(parsed.summary, '市场对 12 月降息预期后移。');
  assert.equal(parsed.participants, 5);
  sameStructure(parsed.counts, { bull: 1, bear: 3, mixed: 1, unknown: 0 });
  sameStructure(parsed.claims[0], { author: '@Alpha', stance: 'bear', likes: 120, text: '通胀黏性仍在，降息要等明年。', url: 'https://x.com/alpha/status/1' });
  assert.equal(parsed.claims[1].likes, 12);
  assert.equal(run('parseViewpoint', vp('bear', '旧格式整段文字')).parsed, false, '格式对不上时标记为未解析');
  const ITEMS = [
    { logical_id: 'x-daily-20261128', kind: 'report', title: 'X 关注圈日观点 2026-11-28', body: '当日摘要全文', topics: ['x-daily'], coverage_note: '本组采集 21/26' },
    { logical_id: 'x-daily-20261128-health', kind: 'health', title: 'X 关注圈日采集：21/26 账号成功·组 g1（第 1 轮，26/57 账号）', body: '窗口 …', topics: ['x-daily'] },
    vp('bear', BODY, { logical_id: 'x-daily-20261128-a' }),
    vp('mixed', '摘要：AI 是否见顶分歧明显。\n参与：4 位作者（牛 2 / 熊 1 / 混合 1 / 未知 0，同作者只计一次）', { logical_id: 'x-daily-20261128-b', title: 'AI 资本开支｜日观点', symbols: [] }),
    { logical_id: 'x-daily-20261128-voice-1', kind: 'opinion', category: 'external_opinion', title: '@Macro·2800 赞：降息概率被高估了。', body: '降息概率被高估了。', author: '@Macro', topics: ['x-voice'], url: 'https://x.com/m/status/1' },
    { logical_id: 'x-daily-20261128-voice-2', kind: 'opinion', category: 'external_opinion', title: '@Tech·2100 赞：AI 仍是明年最明确的趋势。', body: 'AI 仍是明年最明确的趋势。', author: '@Tech', topics: ['x-voice'], url: 'https://x.com/t/status/2' }
  ];
  set('workspace.opinionDay', '20261128'); set('workspace.opinionItems', ITEMS);
  const parts = run('opinionParts', ITEMS);
  assert.equal(parts.viewpoints.length, 2); assert.equal(parts.voices.length, 2);
  assert.equal(parts.voices[0].author, '@Macro', '原帖按点赞从高到低');
  assert.equal(parts.digest.logical_id, 'x-daily-20261128');
  assert.match(parts.health.title, /21\/26/);
  set('workspace.tab', 'daily');
  let op = run('renderOpinions');
  assert.match(op, /<h3>共性观点<\/h3><small>1<\/small>/);
  assert.match(op, /<h3>分歧点<\/h3><small>1<\/small>/);
  assert.match(op, /21\/26 账号成功/);
  assert.match(op, /<b>@Alpha<\/b> <small>♡ 120<\/small>：通胀黏性仍在，降息要等明年。 <a href="https:\/\/x.com\/alpha\/status\/1" target="_blank" rel="noopener noreferrer">原帖 ↗<\/a><\/li>/);
  assert.match(op, /<div class="ws-symbols"><button data-sym="SPY">SPY<\/button><button data-sym="QQQ">QQQ<\/button><\/div>/);
  assert.ok(op.indexOf('<h3>共性观点') < op.indexOf('<h3>分歧点'), '先共性后分歧');
  set('workspace.tab', 'voices');
  op = run('renderOpinions');
  assert.ok(op.indexOf('@Macro') < op.indexOf('@Tech'), '热门原声按点赞排序');
  assert.match(op, /♡ 2800 赞/);
  set('workspace.tab', 'weekly'); set('workspace.weekly', []);
  assert.match(run('renderOpinions'), /还没有周报/);
  const side = run('opinionSideHTML');
  assert.match(side, /<h4>共性观点<\/h4>/); assert.match(side, /<h4>分歧点<\/h4>/); assert.match(side, /♡ 2800 赞/);
  set('workspace.opinionDay', ''); set('workspace.opinionItems', []);
  assert.match(run('opinionSideHTML'), /还没有外部观点日摘要/);
  set('workspace.tab', 'daily');
  /* 按日期切换：只拉那一天的条目 */
  calls.length = 0;
  routes.messages = ({ query }) => ({ messages: query.prefix === 'x-daily-20261127' ? [{ logical_id: 'x-daily-20261127', kind: 'report', title: 'X 关注圈日观点 2026-11-27', body: '前一天', topics: ['x-daily'] }] : [] });
  set('workspace.opinionDays', ['20261128', '20261127']);
  await run('loadOpinionDay', '20261127');
  sameStructure(calls.at(-1)[1].query, { prefix: 'x-daily-20261127', limit: 80 });
  assert.equal(get('workspace.opinionDay'), '20261127');
  assert.match(run('renderOpinions'), /前一天/);

  /* ================= 周复盘 ================= */
  set('workspace.reviewError', ''); set('workspace.reviewBusy', false);
  set('workspace.review', { ok: true, review: null, message: '还没有周复盘。调用 journal.review 生成。' });
  assert.match(run('renderReview'), /还没有周复盘/);
  assert.match(run('renderReview'), /生成上一周复盘/);
  const pw = run('previousWeek');
  assert.ok(pw.from < pw.to && pw.to < today, '默认复盘上一个完整自然周');
  set('workspace.review', { ok: true, review: { id: 'jr1', week_start: '2026-11-16', week_end: '2026-11-22', status: 'failed', error: { message: 'run 已结束但缺少最终消息 ID' }, updated_at: '2026-11-29T10:00:00.000Z' } });
  assert.match(run('renderReview'), /这次周复盘没有完成：run 已结束但缺少最终消息 ID/);
  set('workspace.review', { ok: true, review: { id: 'jr1', week_start: '2026-11-16', week_end: '2026-11-22', status: 'running', updated_at: '2026-11-29T10:00:00.000Z' } });
  assert.match(run('renderReview'), /spinner[\s\S]*进行中/);
  const STATS = { decisions: { total: 4, risk_adding: 1, risk_reducing: 1, untraded_samples: 2 }, fills: { total: 1, with_realized_loss: 0, missing_realized_loss: 1, realized_loss_known_sum: null },
    notes: { total: 6, verify_due_in_window: 2, verify_overdue_carried: 1, missing_verify_question: 3 }, risk: { r_ready: false } };
  set('workspace.review', { ok: true, review: { id: 'jr1', week_start: '2026-11-16', week_end: '2026-11-22', status: 'done', stats: STATS, model: { resolved: 'glm-5.3-flash', verified: true }, updated_at: '2026-11-29T10:00:00.000Z',
    result: { text: 'x', sections: { '一、本周事实与数字': '决定卡 4 张', '五、下周观察清单': '- 验证金银比' } } } });
  set('workspace.reviewNotes', [{ id: 'n9', created_at: '2026-11-18T02:00:00.000Z', revision: 2, text_original: '观察金银比' }]);
  set('workspace.reviewDecisions', [{ id: 'd1', created_at: '2026-11-18T02:00:00.000Z', target: 'SLV', action: '继续观察', status: 'decided' }]);
  const rv = run('renderReview');
  assert.match(rv, /<span>决定卡<\/span><b>4<\/b>/);
  assert.match(rv, /加风险 1 · 减风险 1 · 未交易样本 2/);
  assert.match(rv, /盈亏数据缺失，待核对/, '缺盈亏如实写待核对');
  assert.match(rv, /验证到期 2 · 逾期 1 · 缺验证问题 3/);
  assert.match(rv, /<h5>一、本周事实与数字<\/h5>/);
  assert.match(rv, /<h5>五、下周观察清单<\/h5><ul><li>验证金银比<\/li><\/ul>/);
  assert.match(rv, /data-review-note="n9"/);
  assert.match(rv, /<b>SLV<\/b><span>已决定<\/span>/);
  assert.match(rv, /模型 glm-5.3-flash（已核对）/);

  /* ================= 策略与回测 ================= */
  set('workspace.diarySave', { note_id: 'n2', revision: 1 });
  set('workspace.strategyId', 'spy-jnk-z-reversion');
  const RUN_FORM = { start: '2026-01-01', end: '2026-06-30', entry_when: 'below', exit_when: 'above', side: 'long_ratio' };
  assert.throws(() => run('strategyPayload', 'run', RUN_FORM), /entry_z 必填/);
  assert.throws(() => run('strategyPayload', 'run', { ...RUN_FORM, entry_z: 'x' }), /entry_z 必须是数字/);
  assert.throws(() => run('strategyPayload', 'run', { ...RUN_FORM, entry_z: '1' , start: '' }), /开始日期/);
  assert.throws(() => run('strategyPayload', 'import', { equity_curve: '[{oops' }), /资金曲线 不是合法 JSON/);
  assert.throws(() => run('strategyPayload', 'import', { metrics: '{oops' }), /指标 不是合法 JSON/);
  assert.throws(() => run('strategyPayload', 'import', { metrics: '12' }), /指标必须是 JSON 对象/);
  assert.throws(() => run('strategyPayload', 'import', { equity_curve: '{"a":1}' }), /资金曲线必须是数组/);
  assert.throws(() => run('strategyPayload', 'run', { ...RUN_FORM, entry_z: '1', start: '2026-02-30' }), /开始日期必须是真实日期/);
  assert.throws(() => run('strategyPayload', 'run', { ...RUN_FORM, entry_z: '1', start: '2026-07-01', end: '2026-06-30' }), /开始日期不能晚于结束日期/);
  sameStructure(run('strategyPayload', 'run', { ...RUN_FORM, entry_z: '-1.5', exit_z: '', hold_days: '5', side: 'short_ratio', cost_bps: '' }),
    { strategy_id: 'spy-jnk-z-reversion', engine: 'daily', start: '2026-01-01', end: '2026-06-30', note_id: 'n2',
      strategy_params: { entry_z: -1.5, entry_when: 'below', exit_z: 0, exit_when: 'above', hold_days: 5, side: 'short_ratio', cost_bps: 0 } });
  sameStructure(run('strategyPayload', 'import', { equity_curve: '', metrics: '{"win_rate":0.5}', source_url: 'https://example.com/bt', note: ' ' }),
    { strategy_id: 'spy-jnk-z-reversion', metrics: { win_rate: 0.5 }, source: { provider: 'manual', label: '手工导入', url: 'https://example.com/bt' } }, '没有曲线就不带 equity_curve：按「明确无曲线」导入');
  set('workspace.strategyId', '');
  assert.throws(() => run('strategyPayload', 'import', {}), /先选择这条回测结果属于哪条策略/);
  sameStructure(run('strategyPayload', 'import', { strategy_id: 'ndx-dip-options' }), { strategy_id: 'ndx-dip-options' });
  const sp = run('strategyPayload', 'save', { name: '趋势回踩', kind: '趋势', state: '待回测', tag: '波段', scene: 's', method: 'm', mind: 'x', desc: 'd', entry: '回踩后', observe: ' ', document_url: '' });
  assert.equal(sp.origin, 'user');
  sameStructure(sp.rules, { observe: ' ', confirm: undefined, entry: '回踩后', exit: undefined }, '任一规则有内容才带 rules');
  assert.equal(run('strategyPayload', 'save', { name: 'x', kind: '趋势', state: '待定义', tag: '', scene: '', method: '', mind: '', desc: '', observe: '', confirm: '', entry: '', exit: '' }).rules, undefined);
  const specOf = (name, kind, tag, state, extra = {}) => ({ name, kind, tag, state, scene: '适用场景' + name.slice(0, 2), method: '手段', mind: '心法', desc: '说明', ...extra });
  const strat = (id, name, kind, tag, state, runs_count, extra = {}) => {
    const spec = specOf(name, kind, tag, state, extra);
    return { id, name, kind, tag, runs_count, last_run_at: runs_count ? '2026-11-29T02:00:00.000Z' : null, latest_version: 1, versions_count: 1, spec,
      versions: [{ version: 1, origin: 'user', spec_hash: 'abcdef1234', created_at: '2026-11-29T01:00:00.000Z', spec }] };
  };
  const STRATS = [
    strat('spy-jnk-z-reversion', 'JNK/SPY 相对强弱 Z 值回归（日线回放）', '配对观察', 'SPY/JNK 日线回放', '待回测', 2, { scene: '信用相对股票的强弱', invalidation: '对齐点不足 120', rules: { observe: 'JNK/SPY 比值', confirm: 'Z 穿越阈值', entry: '次日计入', exit: '回到另一侧' } }),
    strat('ndx-dip-options', '纳指跌 2% 后的期权', '期权', '事件', '待定义', 0, { scene: '纳指单日跌 2%' })
  ];
  set('workspace.strategies', STRATS); set('workspace.strategyKind', '全部'); set('workspace.strategySearch', ''); set('workspace.strategyForm', ''); set('workspace.strategyId', '');
  let lib = run('renderStrategyLibrary');
  assert.equal(count(lib, /class="strat-row" role="row"/g), 2);
  assert.match(lib, /data-strategy-select="spy-jnk-z-reversion"/);
  assert.match(lib, /2 次<small>2026-11-29<\/small>/);
  assert.match(lib, /<i class="pill state 待定义">待定义<\/i>/);
  set('workspace.strategies', STRATS.map(({ spec, ...rest }) => rest));
  assert.match(run('renderStrategyLibrary'), /<span role="cell">纳指单日跌 2%<\/span>/, '后台没带 spec 时从最新版本里取定义');
  set('workspace.strategies', STRATS);
  assert.match(lib, /<i class="pill state 待回测">待回测<\/i>/);
  set('workspace.strategyKind', '期权');
  assert.equal(count(run('renderStrategyLibrary'), /class="strat-row" role="row"/g), 1, '按类型筛选');
  set('workspace.strategyKind', '全部'); set('workspace.strategySearch', '心法');
  assert.equal(count(run('renderStrategyLibrary'), /class="strat-row" role="row"/g), 2, '按心法搜索');
  set('workspace.strategySearch', 'zzz');
  assert.match(run('renderStrategyLibrary'), /没有匹配的策略/);
  set('workspace.strategySearch', ''); set('workspace.strategies', []);
  assert.match(run('renderStrategyLibrary'), /策略库还是空的/);
  set('workspace.strategies', STRATS);
  /* 新建策略与导入表单按开关出现、取消后消失 */
  set('workspace.strategyForm', 'save');
  assert.match(run('renderStrategies'), /<form class="panel workspace-block workspace-form" id="strategy-form" data-kind="save">[\s\S]*<input name="name"/);
  set('workspace.strategyForm', 'import');
  assert.match(run('renderStrategies'), /<select name="strategy_id" required>/, '从策略库导入时先选归属策略');
  set('workspace.strategyForm', '');
  assert.ok(!run('renderStrategies').includes('strategy-form'));
  set('workspace.strategyId', 'spy-jnk-z-reversion'); set('workspace.strategyTab', 'definition');
  let detail = run('renderStrategies');
  assert.match(detail, /<h2>JNK\/SPY 相对强弱 Z 值回归（日线回放）<\/h2>/);
  assert.match(detail, /<div class="square-label">02 \/ 适用场景<\/div><div class="square-text">信用相对股票的强弱<\/div>/);
  assert.match(detail, /<div class="step-label">入场<\/div><div class="step-desc">次日计入<\/div>/);
  assert.match(detail, /<b>失效条件<\/b>对齐点不足 120/);
  assert.ok(!detail.includes('规则还没冻结'), '待回测的策略不显示未冻结提示');
  assert.match(detail, /<span class="st">v1<\/span><span>user<\/span>/);
  set('workspace.strategyId', 'ndx-dip-options');
  assert.match(run('renderStrategies'), /规则还没冻结/, '待定义的策略提示规则未冻结');
  assert.match(run('renderStrategies'), /<div class="step-desc">待补充<\/div>/, '没写的规则如实显示待补充');
  set('workspace.strategyId', 'spy-jnk-z-reversion'); set('workspace.strategyTab', 'replay');
  set('workspace.strategyRuns', []); set('workspace.strategyCurve', []);
  detail = run('renderStrategies');
  assert.match(detail, /<span>总收益<\/span><b class="mono">—<\/b><small>待回测<\/small>/);
  assert.match(detail, /<details class="panel workspace-entry" open><summary>重跑策略/, '没有记录时重跑表单默认展开');
  assert.match(detail, /<select name="side"><option value="long_ratio">/);
  set('workspace.strategyId', 'ndx-dip-options');
  detail = run('renderStrategies');
  assert.ok(!detail.includes('data-kind="run"'), '引擎未接入的策略没有重跑表单');
  assert.match(detail, /id="strategy-form" data-kind="import"/);
  const RUNS = [
    { id: 'bt-2', strategy_id: 'spy-jnk-z-reversion', engine: 'daily', status: 'success', started_at: '2026-11-29T02:10:00.000Z', summary: '日线回放（400 天）', note_id: 'n5',
      metrics: { total_return: 0.0812, cagr: 0.04, max_drawdown: -0.0634, peak_date: '2026-07-01', valley_date: '2026-07-06', n_trades: 9, win_rate: 0.555, start: '2025-03-01', end: '2026-11-27' }, data: { aligned_days: 400 } },
    { id: 'bt-1', strategy_id: 'spy-jnk-z-reversion', engine: 'import', status: 'imported', started_at: '2026-11-28T02:00:00.000Z', summary: '导入历史结果：无收益曲线', metrics: { total_return: null, max_drawdown: null, metrics_source: 'provided_unverified' } },
    { id: 'bt-0', strategy_id: 'spy-jnk-z-reversion', engine: 'daily', status: 'failed', started_at: '2026-11-27T02:00:00.000Z', summary: '', errors: [{ error: 'SPY/JNK 日线不足' }] }
  ];
  set('workspace.strategyId', 'spy-jnk-z-reversion'); set('workspace.strategyRuns', RUNS); set('workspace.strategyRunId', 'bt-1'); set('workspace.strategyCurve', [{ date: '2026-07-01', equity: 1 }]);
  detail = run('renderStrategies');
  assert.match(detail, /<span>最大回撤<\/span><b class="mono">无回撤数据<\/b><small>无曲线，未重算<\/small>/, '无曲线的导入明确写无回撤数据');
  assert.match(detail, /这笔记录没有资金曲线：回撤和峰谷无法复算/);
  assert.match(detail, /<span>总收益<\/span><b class="mono">—<\/b><small>导入值<\/small>/);
  assert.equal(count(detail, /class="run-row run-pick/g), 3, '失败的回测也留在记录里');
  set('workspace.strategyRunId', 'bt-2');
  set('workspace.strategyCurve', Array.from({ length: 12 }, (_, i) => ({ date: '2026-07-' + String(i + 1).padStart(2, '0'), equity: 1 + i * 0.01 })));
  detail = run('renderStrategies');
  assert.match(detail, /<span>总收益<\/span><b class="mono">\+8.12%<\/b>/);
  assert.match(detail, /<span>胜率<\/span><b class="mono">55.5%<\/b>/);
  assert.match(detail, /<span>最大回撤<\/span><b class="mono">6.34%<\/b><small>峰 2026-07-01 → 谷 2026-07-06<\/small>/);
  assert.match(detail, /<span>交易笔数<\/span><b class="mono">9<\/b>/);
  assert.match(detail, /<span>胜率<\/span><b class="mono">55.5%<\/b>/);
  assert.match(detail, /400 个共同交易日/);
  assert.match(detail, /class="run-row run-pick sel" data-strategy-run="bt-2"/);
  assert.match(detail, /class="equity-chart"/);
  assert.equal(count(detail, /class="dd-mark"/g), 2, '曲线标出峰与谷');
  /* 点一条运行记录：取回曲线后重画 */
  routes['strategy.status'] = ({ input }) => input.run_id
    ? { ok: true, run: {}, equity_curve: [{ date: 'a', equity: 1 }, { date: 'b', equity: 2 }], equity_curve_meta: { downsampled: false } }
    : { ok: true, runs: [] };
  set('state.route', 'strategy');
  await run('handleWorkspaceClick', { dataset: { strategyRun: 'bt-1' } });
  sameStructure(calls.filter(c => c[0] === 'strategy.status').at(-1)[1].input, { run_id: 'bt-1' });
  assert.equal(get('workspace.strategyCurve.length'), 2);
  assert.equal(get('workspace.strategyRunId'), 'bt-1');
  /* 日记页列出与当前点评关联的回测 */
  set('workspace.diarySave', { note_id: 'n5', revision: 1 }); set('workspace.diaryText', '一条点评'); set('workspace.linkedRuns', RUNS);
  let linked = run('linkedRunsHTML');
  assert.match(linked, /关联的策略与回测/);
  assert.match(linked, /data-strategy-open="spy-jnk-z-reversion" data-run-open="bt-2"/);
  assert.equal(count(linked, /data-strategy-open/g), 1, '只列关联到这条日记的回执');
  set('workspace.diaryText', '【策略库回测】… run_id: bt-1');
  assert.equal(count(run('linkedRunsHTML'), /data-strategy-open/g), 2, '自动建的回测记录按 run_id 认回执');
  set('workspace.diarySave', null);
  assert.equal(run('linkedRunsHTML'), '');
  set('workspace.diarySave', { note_id: 'n2', revision: 1 }); set('workspace.diaryText', '');

  /* ================= 点击路由 ================= */
  calls.length = 0;
  routes.messages = () => ({ messages: [] });
  routes['strategy.list'] = () => ({ ok: true, strategies: STRATS });
  set('state.route', 'diary');
  await run('handleWorkspaceClick', { dataset: { eventRange: 'year' } });
  sameStructure(calls[0], ['messages', { query: { topic: 'calendar', event_from: today.slice(0, 4) + '-01-01', event_to: today.slice(0, 4) + '-12-31', limit: 200 } }]);
  await run('handleWorkspaceClick', { dataset: { calendarDay: at(8) } });
  assert.equal(get('workspace.day'), at(8)); assert.equal(get('workspace.month'), MONTH);
  sameStructure(calls.at(-1), ['navigate', 'calendar']);
  assert.equal(get('state.route'), 'calendar');
  set('state.route', 'strategy');
  await run('handleWorkspaceClick', { dataset: { strategySelect: 'ndx-dip-options' } });
  assert.equal(get('workspace.strategyId'), 'ndx-dip-options');
  sameStructure(calls.filter(c => c[0] === 'strategy.status').at(-1)[1].input, { strategy_id: 'ndx-dip-options', limit: 30 });
  await run('handleWorkspaceClick', { dataset: { strategyBack: '' } });
  assert.equal(get('workspace.strategyId'), '');
  await run('handleWorkspaceClick', { dataset: { strategyTab: 'replay' } });
  assert.equal(get('workspace.strategyTab'), 'replay');
  assert.equal(await run('handleWorkspaceClick', { dataset: { unknown: '1' } }), false, '没被接管的按钮交回通用处理');

  /* ================= 浏览器验收修复回归（第三~五棒） ================= */
  /* 修复 1：时间戳按上海时区显示（此前直接截取 UTC 字符串） */
  assert.equal(run('fmtStamp', '2026-11-29T05:19:00.000Z'), '2026-11-29 13:19', 'UTC 21:19? 不——05:19Z 应显示上海 13:19');
  assert.equal(run('fmtStamp', 'not-a-date'), 'not-a-date', '非 ISO 输入原样兜底');

  /* 修复 2：仅保存新版本后立即重绘，不把上一条的分析留在页面上 */
  {
    set('workspace.diarySave', { note_id: 'n-old', revision: 3 });
    set('workspace.analysis', { status: 'done', note_revision: 3, result: { text: '旧分析' } });
    routes['notes.save'] = ({ input }) => ({ ok: true, action: 'update', note_id: 'n-old', revision: 4, saved_at: '2026-11-29T08:00:00.000Z' });
    element('#daily-text').value = '仅保存重绘回归：换了文字并保存。';
    element('#daily-status').textContent = '';
    await run('saveDaily', false);
    assert.equal(element('#daily-status').textContent, '已保存 v4', '仅保存反馈正确');
    const after = get('JSON.stringify({ analysis: workspace.analysis, active: workspace.analysisActive, stale: workspace.analysisStale })');
    assert.ok(JSON.parse(after).analysis === null, '仅保存后旧分析被清空（页面不再展示上一条的候选）');
  }

  /* 修复 3：分析失败态自带「重试分析」按钮 */
  {
    set('workspace.diarySave', { note_id: 'n-f', revision: 1 });
    set('workspace.analysis', { status: 'failed', note_revision: 1, error: { message: '模型目录中找不到 glm-5.3-flash' } });
    set('workspace.analysisMessage', '');
    assert.match(run('analysisHTML'), /data-analysis-retry/, '失败态内嵌重试按钮');
    assert.match(run('analysisHTML'), /模型目录中找不到/);
  }

  /* 修复 4：模块返回 ok:false 时页面按业务失败处理，不冒充成功也不误判传输错误 */
  {
    routes['journal.review.latest'] = () => ({ ok: false, message: '周复盘读取失败（模拟）' });
    await run('loadReview');
    assert.equal(get('workspace.review'), null, 'ok:false 不冒充复盘内容');
    assert.match(get('workspace.reviewError'), /周复盘读取失败/, '业务失败原因进 reviewError');
    delete routes['journal.review.latest'];
  }

  /* 修复 5：验收基架冻结时钟支持（cnDate 尊重 __deskFrozenToday，生产不受影响） */
  {
    const real = run('cnDate');
    context.window = context;
    context.__deskFrozenToday = '2026-11-29';
    assert.equal(run('cnDate'), '2026-11-29', '冻结时钟生效');
    context.__deskFrozenToday = undefined;
    delete context.window;
    assert.equal(run('cnDate'), real, '清掉冻结后恢复真实上海日');
  }

  /* 修复 6：运行记录页五组标签与「已停用」状态（desk.js 源码契约） */
  {
    const deskSrc = fs.readFileSync(path.join(__dirname, '..', 'desk.js'), 'utf8');
    for (const pair of [["A: '市场与研究状态'", 'A'], ["B: 'X 轮巡与日摘要'", 'B'], ["C: '官方事件与日历'", 'C'], ["E: '外部观点周报'", 'E'], ["G: '日记与周复盘'", 'G']]) {
      assert.ok(deskSrc.includes(pair[0]), 'GROUPS 含 ' + pair[1] + ' 组：' + pair[0]);
    }
    assert.ok(deskSrc.includes("TASK_STATUS_CN = { paused: '已停用' }"), 'paused 任务显示已停用');
    assert.ok(deskSrc.includes('TASK_STATUS_CN[t.status] || t.status'), '状态经映射渲染');
  }

  /* ================= 外部研究来源（原 A 股观察区扩成三站板块） ================= */
  {
    routes['overview.openpage'] = ({ input }) => ({ ok: true, note: '已在右侧栏内置网页视图打开；宿主会显示来源提示。' });
    set('workspace.aShareTab', 'gold'); set('workspace.aShareStatus', {});
    set('state.route', 'overview');
    const html0 = run('renderMarketOverview');
    assert.ok(html0.includes('外部研究来源'), '市场概览含外部研究来源板块');
    assert.match(html0, /data-astab="gold" aria-pressed="true"/, '默认页签是行情早知道（央行黄金储备）');
    assert.match(html0, /data-astab="dog" aria-pressed="false"/);
    assert.match(html0, /data-astab="semis-fg" aria-pressed="false"/, '半导体 Fear & Greed 是第三个站');
    assert.ok(html0.includes('第三方整理的央行数据'), '黄金页只写第三方整理数据，不写国家队估算');
    assert.ok(!html0.includes('国家队'), '黄金页不与汪汪队的国家队口径混淆');
    assert.ok(!html0.includes('数值已接入'), '半导体数值当前 missing，不写已接入');
    assert.ok(!html0.includes('semi-ai'), '不暴露内部槽位 ID');
    assert.ok(!html0.includes('正在请宿主'), '初始不发起任何打开请求');
    assert.equal(calls.filter(c => c[0] === 'overview.openpage').length, 0, '渲染不自动加载外部页面');
    /* 成功路径：点按钮 → 一次 overview.openpage → 成功提示 */
    await run('handleWorkspaceClick', { dataset: { asopen: 'gold' } });
    sameStructure(calls.filter(c => c[0] === 'overview.openpage').at(-1)[1].input, { page: 'gold' });
    assert.ok(String(get('workspace.aShareStatus.gold.note')).includes('内置网页视图'), '成功后显示打开去向');
    const htmlOk = run('renderMarketOverview');
    assert.match(htmlOk, /role="status"[^>]*>已在右侧栏内置网页视图打开/, '成功状态展示在面板内');
    assert.ok(!htmlOk.includes('待接入'), '成功时不显示待接入');
    /* 切到汪汪队页签：用途与估算口径标注 */
    await run('handleWorkspaceClick', { dataset: { astab: 'dog' } });
    assert.equal(get('workspace.aShareTab'), 'dog');
    const htmlDog = run('renderMarketOverview');
    assert.match(htmlDog, /data-astab="dog" aria-pressed="true"/);
    assert.ok(htmlDog.includes('国家队动向'), '国家队口径只出现在汪汪队页签');
    assert.ok(htmlDog.includes('站点估算口径'), '明确标注为站点估算');
    /* 半导体页签：通用出链直达官网，不走内置网页视图 */
    await run('handleWorkspaceClick', { dataset: { astab: 'semis-fg' } });
    const htmlSemi = run('renderMarketOverview');
    assert.match(htmlSemi, /data-astab="semis-fg" aria-pressed="true"/);
    assert.ok(htmlSemi.includes('semiconductor.feargreedchart.com'), '半导体站官网地址');
    assert.ok(htmlSemi.includes('打开官网'), '半导体站用通用出链');
    assert.ok(!htmlSemi.includes('data-asopen="semis-fg"'), '半导体站不经内置网页视图');
    assert.ok(htmlSemi.includes('数值未自动接库'), '如实写数值未接库');
    /* 失败路径：宿主没有入口 → 待接入 + 原因，且按钮恢复可用 */
    routes['overview.openpage'] = ({ input }) => ({ ok: false, errorCode: 'PREVIEW_UNAVAILABLE', message: '当前宿主没有提供内置网页视图入口（cindy.preview）：待接入。' });
    await run('handleWorkspaceClick', { dataset: { astab: 'dog' } });
    await run('handleWorkspaceClick', { dataset: { asopen: 'dog' } });
    sameStructure(calls.filter(c => c[0] === 'overview.openpage').at(-1)[1].input, { page: 'dog' });
    const htmlFail = run('renderMarketOverview');
    assert.match(htmlFail, /待接入：当前宿主没有提供内置网页视图入口/, '失败如实显示待接入与原因');
    assert.match(htmlFail, /（PREVIEW_UNAVAILABLE）/, '错误码一并展示');
    assert.ok(!htmlFail.includes('disabled'), '失败后按钮恢复可用，可重试');
  }

  console.log('PASS: 时间轴筛选与高亮、日历跨时区与跨日、已公布实际值与刷新日历、标的分析各状态与版本归属、迟到结果不串版本、候选表与五步、外部观点解析与共性与分歧、周复盘、策略库表单载荷与回执展示、点击路由、上海时区时间戳、仅保存重绘、失败态重试按钮、ok:false 业务失败语义、冻结时钟、五组标签与已停用、外部研究来源三站按需打开与待接入');
})().catch(e => { console.error('FAIL:', e && e.message); console.error(e && e.stack); process.exit(1); });
