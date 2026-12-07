'use strict';
/* desk-workspace.js — 投资日记本 · 大事件日历 · 外部观点 · 周复盘 · 策略与回测 · 市场概览
 * 依赖 desk.js 的 request / state / render / navigate / esc / fmtDate / shortDate / pct / slotCard。
 * 这里只负责页面与交互：数据一律来自后台（main.js），缺就如实写「暂无 / 未接入」，不造数。
 * AI 输出（标的分析、周复盘、外部观点）都是研究输入：页面不把它写成事实，也不产生买卖指令。 */

const workspace = {
  events: [], eventRange: '1m', eventsError: '',                   /* 近期大事件（日记首页时间轴） */
  month: '', day: '', region: '', keyOnly: true,                   /* 完整日历 */
  diaryText: '', savedText: '', diarySave: null, showHistory: false,
  analysis: null, analysisActive: false, analysisStale: false, analysisSymbol: '', analysisMessage: '',
  opinionDays: [], opinionDay: '', opinionItems: [], tab: 'daily', weekly: [],
  review: null, reviewBusy: false, reviewNotes: [], reviewDecisions: [],
  strategies: [], strategyId: '', strategyTab: 'definition', strategyRuns: [], strategyRun: null, strategyCurve: [],
  strategyForm: '', strategyKind: '全部', strategySearch: '',
  aShareTab: 'gold', aShareStatus: {},
  linkedRuns: [], curveMeta: null
};

/* ---------------- 小工具 ---------------- */
/* cnDate：默认真实上海日；验收基架可用 window.__deskFrozenToday 固定「今天」（desk.js 测试钩子写入） */
const cnDate = (date = new Date()) => (typeof window !== 'undefined' && window.__deskFrozenToday) ? window.__deskFrozenToday
  : new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(date);
const dateShift = (day, n) => {
  const date = new Date(day + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() + n);
  return date.toISOString().slice(0, 10);
};
/* ISO 时刻 → 上海日期（页面统一按上海自然日归属） */
const shanghaiDay = iso => Number.isFinite(Date.parse(iso)) ? new Date(Date.parse(iso) + 8 * 3600 * 1000).toISOString().slice(0, 10) : '';
const beijingClock = iso => typeof iso === 'string' && iso.includes('T') && Number.isFinite(Date.parse(iso))
  ? new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso)) : '';
const weekDay = day => '日一二三四五六'[new Date(day + 'T00:00:00Z').getUTCDay()];
const fmtMD = iso => typeof iso === 'string' && iso.length >= 10 ? iso.slice(5, 10).replace('-', '/') : '—';
const fmtStamp = iso => typeof iso === 'string' && Number.isFinite(Date.parse(iso))
  ? new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso)).replace(/\//g, '-')
  : (typeof iso === 'string' ? iso.slice(0, 16).replace('T', ' ') : '—');
const safeLink = (url, label = '查看原文') => typeof url === 'string' && /^https:\/\//i.test(url)
  ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(label)} ↗</a>` : '';
const wsRequest = (action, input = {}) => request(action, { input });
const grow = '<span class="grow"></span>';

/* 极简文本渲染：先整体转义，再认加粗、行内代码、无序列表与三级小标题；其余按段落原样显示 */
function richText(text) {
  const inline = s => esc(s).replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code>$1</code>');
  let html = '', list = null;
  const flush = () => { if (list) { html += `<ul>${list.map(li => `<li>${li}</li>`).join('')}</ul>`; list = null; } };
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line.trim()) { flush(); continue; }
    const bullet = /^\s*[-*•·]\s+(.*)$/.exec(line);
    if (bullet) { (list ||= []).push(inline(bullet[1])); continue; }
    flush();
    const head = /^#{3,4}\s+(.*)$/.exec(line);
    html += head ? `<h5>${inline(head[1])}</h5>` : `<p>${inline(line)}</p>`;
  }
  flush();
  return html;
}

/* ---------------- 大事件：时间轴与完整日历 ---------------- */
const eventDay = event => event.calendar?.start_date || (event.event_time?.includes('T') && Number.isFinite(Date.parse(event.event_time))
  ? cnDate(new Date(event.event_time)) : fmtDate(event.event_time));
const eventEndDay = event => event.calendar?.end_date || eventDay(event);
const isKeyEvent = event => (event.importance || 2) <= 1;
const RANGE_DAYS = { '1m': 30, '3m': 90 };
const EVENT_RANGES = { '1m': '近 1 月', '3m': '近 3 月', year: '全年' };
const EVENT_STATUS = { published: '已发布', held: '已举行', occurred: '已发生', cancelled: '已取消', rescheduled: '已改期' };

function eventWindow(range) {
  const today = cnDate();
  if (range === 'year') return [today.slice(0, 4) + '-01-01', today.slice(0, 4) + '-12-31'];
  return [dateShift(today, -RANGE_DAYS[range]), dateShift(today, RANGE_DAYS[range])];
}
/* 时间轴上的分类标签：来自事件类型与地区，不是模型判断 */
function eventTag(m) {
  const c = m.calendar || {};
  if (c.type === 'policy-meeting') return /书面表决/.test(m.title) ? '美联储' : '货币政策';
  if (c.type === 'industry-conference') return /短剧/.test(m.title) ? 'AI 短剧' : /IEDM|半导体|器件/.test(m.title) ? '半导体' : '产业会议';
  if (c.region === '中国') return '中国经济';
  if (c.region === '美国') return '经济数据';
  return c.region || '事件';
}
/* 时间轴与月格上的短标题：去掉括号说明、国家前缀和结尾的日期区间（日期另有位置显示） */
function shortEventTitle(title) {
  return String(title || '').replace(/（[^（）]*）\s*$/, '').replace(/\s+\d{2}\/\d{2}(?:[–\-~]\d{2}\/\d{2})?\s*$/, '')
    .replace(/^(美国|中国)\s+/, '').trim() || String(title || '');
}
async function loadEvents(range = workspace.eventRange) {
  workspace.eventRange = range;
  const [from, to] = eventWindow(range);
  try {
    const r = await request('messages', { query: { topic: 'calendar', event_from: from, event_to: to, limit: 200 } });
    workspace.events = r.messages || [];
    workspace.eventsError = '';
  } catch (e) { workspace.eventsError = e.message; }   /* 失败保留上一次成功列表，页面如实报错 */
}
/* 完整日历按月取数：多日事件只要和当月有重叠就进来。失败保留上一次列表，由页面明确报错。 */
async function loadCalendarMonth(month) {
  workspace.month = month;
  const [year, m] = month.split('-').map(Number);
  const end = new Date(Date.UTC(year, m, 0)).toISOString().slice(0, 10);
  try {
    workspace.events = (await request('messages', { query: { topic: 'calendar', event_from: month + '-01', event_to: end, limit: 200 } })).messages || [];
    workspace.eventsError = '';
  } catch (e) { workspace.eventsError = e.message; }
}
function timelinePanel() {
  const today = cnDate();
  const home = workspace.events.filter(isKeyEvent)
    .sort((a, b) => eventDay(a).localeCompare(eventDay(b)) || (a.importance || 2) - (b.importance || 2) || String(a.title).localeCompare(String(b.title)));
  const next = home.find(m => eventEndDay(m) >= today) || null;
  return `<section class="panel workspace-block"><div class="panel-head"><h3>近期大事件</h3><small>中美与全球关键时间轴 · 每周更新</small>${grow}
    <div class="range-chips" role="group" aria-label="时间范围">${Object.entries(EVENT_RANGES).map(([id, label]) =>
      `<button data-event-range="${id}" aria-pressed="${workspace.eventRange === id}">${label}</button>`).join('')}</div>
    <button data-route="calendar">查看完整日历 →</button></div>
    ${home.length ? `<div class="tl-strip" role="list">${home.map(m => {
      const d = eventDay(m);
      const past = eventEndDay(m) < today;
      return `<button class="tl-node${m === next ? ' next' : ''}${past ? ' past' : ''}" role="listitem" data-calendar-day="${esc(d)}" title="${esc(m.title)}">
        <time>${esc(shortDate(d))}</time><span class="tl-name">${esc(shortEventTitle(m.title))}</span><span class="tag">${esc(eventTag(m))}</span></button>`;
    }).join('')}</div>${workspace.eventsError ? `<p class="notice" role="alert">事件列表刷新失败：${esc(workspace.eventsError)}。下面是上一次成功读取的列表。</p>` : ''}`
      : `<p class="empty">${workspace.eventsError ? '事件暂时读不到：' + esc(workspace.eventsError) : '这个范围里还没有已核实的重点事件。'}</p>`}
    <p class="chart-note">只列会影响经营或市场预期的节点（重要性最高一级），已过去的置灰。点节点查看当天全部事件与出处。</p></section>`;
}
function statusChip(status, past, ongoing, kind) {
  /* 排期与已核实分开说：data-release 的「排期已过」只是日期过了、值还没核对；
   * 只有 published（带实际值入库）才说明发布值已核实。会议类维持原口径。 */
  const label = kind === 'data-release' && status === 'published' ? '已公布·值已核实'
    : kind === 'data-release' && status === 'held' ? '排期已过·值未核实'
    : EVENT_STATUS[status] || (status === 'scheduled' ? (past ? '已过去' : ongoing ? '进行中' : '已排期') : status || '未知');
  const cls = status === 'cancelled' ? 'danger' : status === 'rescheduled' ? 'warn' : status === 'published' || ongoing ? 'ok' : past ? 'muted' : '';
  return `<span class="schip ${cls}">${esc(label)}</span>`;
}
function eventCard(m, today) {
  const c = m.calendar || {};
  const start = eventDay(m), end = eventEndDay(m);
  const clock = beijingClock(m.event_time);
  const past = end < today, ongoing = !past && start < today;
  /* 已核实实际值单独一行：actual 是入库时核对过的官方数，key_note 补充口径（如失业率与修订）。
   * 0 是合法实际值：判 null/undefined/空串，不用真值判断；数字与字符串都按文本展示。 */
  const nonEmpty = v => v != null && v !== '';
  const actualMain = nonEmpty(c.actual) ? [String(c.actual), ...(nonEmpty(c.unit) ? [c.unit] : [])].join(' ') : '';
  const actuals = c.type === 'data-release' && c.status === 'published' && (nonEmpty(c.actual) || nonEmpty(c.key_note))
    ? `<div class="cal-actual"><b>实际值</b> ${esc(actualMain || '—')}${nonEmpty(c.key_note) ? `<span> · ${esc(c.key_note)}</span>` : ''}</div>` : '';
  return `<article class="cal-event${past ? ' past' : ''}${isKeyEvent(m) ? ' key' : ''}">
    <div class="cal-event-head"><b>${esc(m.title)}</b><span class="tag">${esc(eventTag(m))}</span>${statusChip(c.status, past, ongoing, c.type)}</div>
    <div class="cal-event-meta"><span>${start === end ? `${start} 周${weekDay(start)}` : `${start} 至 ${end}`}</span>
      ${clock ? `<span>北京时间 ${clock}</span>` : '<span>全天</span>'}
      ${c.reference_period && c.type === 'data-release' ? `<span>数据所属期 ${esc(c.reference_period)}</span>` : ''}</div>
    ${actuals}
    ${m.body ? `<div class="rich cal-event-body">${richText(m.body)}</div>` : ''}
    <div class="cal-event-meta">${[c.source_title, c.timezone, c.changes?.length ? '有改期记录' : ''].filter(Boolean).map(esc).join(' · ')} ${safeLink(m.url)}</div>
  </article>`;
}
function renderCalendar() {
  const month = workspace.month || cnDate().slice(0, 7);
  const [y, m] = month.split('-').map(Number);
  const count = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const leading = (new Date(Date.UTC(y, m - 1, 1)).getUTCDay() + 6) % 7;
  const today = cnDate();
  const day = workspace.day || today;
  const regions = [...new Set(workspace.events.map(event => event.calendar?.region).filter(Boolean))].sort();
  const inRegion = event => !workspace.region || event.calendar?.region === workspace.region;
  const eventsFor = (d, keyOnly) => workspace.events
    .filter(event => inRegion(event) && (!keyOnly || isKeyEvent(event)) && eventDay(event) <= d && eventEndDay(event) >= d)
    .sort((a, b) => (a.importance || 2) - (b.importance || 2) || String(a.event_time || '').localeCompare(String(b.event_time || '')));
  const shiftMonth = delta => new Date(Date.UTC(y, m - 1 + delta, 1)).toISOString().slice(0, 7);
  const cells = Array.from({ length: count }, (_, i) => {
    const d = month + '-' + String(i + 1).padStart(2, '0');
    const list = eventsFor(d, workspace.keyOnly);
    return `<button class="cal-day${d === today ? ' today' : ''}${day === d ? ' sel' : ''}" data-calendar-day="${d}" aria-pressed="${day === d}" aria-label="${d}，${list.length} 个事件">
      <span class="cal-no">${i + 1}</span>
      ${list.slice(0, 2).map(event => `<span class="cal-ev${eventEndDay(event) < today ? ' past' : ''}">${esc(shortEventTitle(event.title).slice(0, 9))}</span>`).join('')}
      ${list.length > 2 ? `<span class="cal-more">+${list.length - 2}</span>` : ''}</button>`;
  });
  const dayList = eventsFor(day, false);
  return `<div class="page-head"><h2>大事件日历</h2><span class="sub">点日期看当天全部事件、北京时间和出处</span>${grow}<button data-route="diary">返回日记</button></div>
    <section class="panel workspace-block"><div class="panel-head"><button data-calendar-month="${shiftMonth(-1)}" aria-label="上个月">‹</button><h3>${y} 年 ${m} 月</h3><button data-calendar-month="${shiftMonth(1)}" aria-label="下个月">›</button>
      ${month !== today.slice(0, 7) ? `<button data-calendar-month="${today.slice(0, 7)}">回到本月</button>` : ''}
      ${grow}<button data-calendar-refresh>刷新日历</button></div>
    <div class="workspace-actions calendar-filters">${regions.length > 1 ? ['', ...regions].map(region =>
      `<button data-calendar-region="${esc(region)}" aria-pressed="${workspace.region === region}">${esc(region || '全部地区')}</button>`).join('') : ''}
      <button data-calendar-key-only aria-pressed="${workspace.keyOnly}">月历只标重点</button>
      ${workspace.events.length >= 200 ? '<small>当月事件较多，已显示前 200 条</small>' : ''}</div>
    ${workspace.eventsError ? `<p class="notice" role="alert">日历加载失败：${esc(workspace.eventsError)}。可以点「刷新日历」重试；下面显示的是上一次成功读取的列表，不代表当前库内容。</p>` : ''}
    <div class="calendar-grid">${Array.from('一二三四五六日', label => `<small>${label}</small>`).join('')}${'<span></span>'.repeat(leading)}${cells.join('')}</div></section>
    <section class="panel workspace-block"><div class="panel-head"><h3>${esc(day)} 的事件</h3><small>${dayList.filter(isKeyEvent).length} 个重点 · 共 ${dayList.length} 个</small></div>
    ${dayList.map(event => eventCard(event, today)).join('') || (workspace.eventsError ? '' : '<p class="empty" style="border:0">这天暂无已核实事件。</p>')}</section>
    <p class="chart-note">「排期已过」= 日期已过、值还没核对；「已公布·值已核实」= 官方结果已核对入库。「刷新日历」重读本地日历库并保留当前选择；行情区的「刷新数据」只刷新行情。</p>
    <p class="chart-note">外部核对：BLS 官方排期 ${safeLink('https://www.bls.gov/schedule/', 'bls.gov/schedule')} · FRED 日历（备用交叉核对） ${safeLink('https://fred.stlouisfed.org/releases/calendar', 'fred.stlouisfed.org')} · Trading Economics（第三方，未接库） ${safeLink('https://tradingeconomics.com/calendar', 'tradingeconomics.com')}</p>`;
}

/* ---------------- 投资日记本：点评与标的分析 ---------------- */
const ANALYSIS_STANCE = { '偏多': 'bull', '偏空': 'bear', '观察': 'watch', '中性': 'flat' };
const STEP_LABELS = [['trend', '定趋势', '①'], ['level', '找位置', '②'], ['reaction', '看反应', '③'], ['driver', '找驱动', '④'], ['scenario', '做推演', '⑤']];
/* 分析任务被要求按固定标题输出；标题对不上时退回整段原文，不猜结构 */
const SECTION_ORDER = ['一句话结论', '事实与口径', '结构与位置', '反应与观察', '独立驱动（A/B/C）', '三情景与证伪'];
const SECTION_SHORT = { '事实与口径': '事实与口径', '结构与位置': '结构与位置（五步 1–2）', '反应与观察': '反应与观察（五步 3）',
  '独立驱动（A/B/C）': '独立驱动 A / B / C（五步 4）', '三情景与证伪': '三情景与证伪（五步 5）' };
const RUN_STATUS_CN = { queued: '排队中', running: '进行中', done: '已完成', failed: '失败' };

function sectionsHTML(sections, text) {
  const names = Object.keys(sections || {});
  const ordered = [...SECTION_ORDER.filter(n => names.includes(n)), ...names.filter(n => !SECTION_ORDER.includes(n))];
  return ordered.length
    ? ordered.map(n => `<section class="analysis-section"><h5>${esc(SECTION_SHORT[n] || n)}</h5>${richText(sections[n])}</section>`).join('')
    : richText(text);
}
function analysisHTML() {
  const saved = workspace.diarySave;
  const a = workspace.analysis;
  const hint = text => `<section class="panel workspace-block"><p class="empty" style="border:0">${text}</p></section>`;
  const notice = workspace.analysisMessage
    ? `<p class="notice" role="status">${esc(workspace.analysisMessage)}${saved && (!a || a.status === 'failed') ? ' <button data-analysis-retry>重试分析</button>' : ''}</p>` : '';
  if (!saved) return hint('先在左边写下点评，点「保存并分析」。AI 会用本地五步法推演出可操作的标的和关键位置。');
  if (!a && !workspace.analysisActive) return notice + hint(workspace.analysisStale
    ? `当前是第 ${saved.revision} 版点评，这一版还没有分析。`
    : '这一版点评还没有分析。点「保存并分析」发起。');
  if (workspace.analysisActive || ['queued', 'running'].includes(a?.status)) {
    return notice + `<section class="panel workspace-block"><p class="empty pending" style="border:0" role="status"><span class="spinner" aria-hidden="true"></span>${a?.status === 'running' ? '分析进行中' : '已提交，排队中'}。可以继续记笔记，完成后自动出现。</p></section>`;
  }
  if (a.status === 'failed') return notice + hint(`这次分析没有完成：${esc(a.error?.message || '原因未记录')}<br>原文已保存。排除提示里的问题后重试；问题不在本机时，重试也会如实再次失败。${saved ? ' <button data-analysis-retry>重试分析</button>' : ''}`);
  if (a.status !== 'done' || !a.result) return notice + hint('分析状态暂时读不到，稍后再看。');
  const result = a.result;
  const candidates = (Array.isArray(result.candidates) ? result.candidates : []).filter(c => c && typeof c.symbol === 'string' && c.symbol);
  /* 记住上次点开的标的；它不在本次候选里就回到第一个 */
  const known = candidates.some(c => c.symbol === workspace.analysisSymbol) ? workspace.analysisSymbol : (candidates[0]?.symbol || '');
  workspace.analysisSymbol = known;
  const pick = candidates.find(c => c.symbol === known) || null;
  const table = candidates.length
    ? `<div class="cand-table" role="table" aria-label="今日操作标的">
        <div class="cand-row cand-head" role="row"><span>标的</span><span>方向</span><span>关键位置</span><span>逻辑摘要</span></div>
        ${candidates.map(c => `<button class="cand-row${c.symbol === known ? ' sel' : ''}" role="row" data-analysis-symbol="${esc(c.symbol)}" aria-pressed="${c.symbol === known}">
          <span role="cell"><b>${esc(c.symbol)}</b></span>
          <span role="cell"><i class="pill ${ANALYSIS_STANCE[c.stance] || ''}">${esc(c.stance)}</i></span>
          <span role="cell" class="mono">${esc(c.zone || '—')}</span><span role="cell">${esc(c.logic || '')}</span></button>`).join('')}</div>`
    : `<p class="empty" style="border:0">${esc(result.candidates_note || '证据不足，这次没有可列出的候选。')}</p>`;
  const steps = pick ? `<div class="steps-five">${STEP_LABELS.map(([key, label, no]) =>
    `<div class="step5"><div class="step5-head">${no} ${label}</div><p>${esc(pick.steps?.[key] || '—')}</p></div>`).join('')}</div>
    <div class="workspace-actions step-actions"><button data-sym="${esc(pick.symbol)}">看 ${esc(pick.symbol)} 走势 →</button></div>` : '';
  const model = `模型 ${a.model?.resolved || a.model?.requested || 'glm-5.3-flash'}${a.model?.source === 'fallback' ? ' · 按显式路由派发（目录未列出）' : ''}${a.model?.verified === true ? '（已核对）' : a.model?.verified === false ? '（与指定不符）' : '（宿主未回传，未核对）'}`;
  const meta = `基于第 ${a.note_revision} 版点评 · ${model} · ${fmtStamp(result.completed_at || a.updated_at)}`;
  return `${notice}
    <section class="panel workspace-block"><div class="panel-head"><h3>今日操作标的</h3><small>AI 推荐 · 研究候选</small></div>${table}</section>
    <section class="panel workspace-block"><div class="panel-head"><h3>标的分析</h3><small>五步法 · AI 拆解</small>${pick ? `<span class="steps-tabs">${candidates.map(c =>
      `<button data-analysis-symbol="${esc(c.symbol)}" aria-pressed="${c.symbol === known}">${esc(c.symbol)}</button>`).join('')}</span>` : ''}</div>
      ${steps}
      <details class="workspace-entry analysis-full"${candidates.length ? '' : ' open'}><summary>完整分析（六节原文）<small>${esc(meta)}</small></summary>${sectionsHTML(result.sections, result.text)}</details></section>
    <p class="chart-note">AI 输出是研究候选，不是交易指令，也不是官方事实；仓位和买卖由你决定。关键位置来自 Desk 持久库的日线，带数据日期。</p>`;
}
function historyPanel() {
  const list = (state.notes || []).slice().sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at))).slice(0, 12);
  return `<section class="panel workspace-block"><div class="panel-head"><h3>历史记录</h3><small>最近 ${list.length} 条</small>${grow}<button data-route="history">完整历史与验证 →</button></div>
    ${list.map(n => `<button class="workspace-note${n.id === workspace.diarySave?.note_id ? ' sel' : ''}" data-diary-note="${esc(n.id)}"><small>${esc(fmtStamp(n.updated_at))} · v${esc(n.revision)}${(n.topics || []).includes('daily-commentary') ? ' · 每日点评' : ''}${n.verify_date ? ' · 验证 ' + esc(n.verify_date) : ''}</small><span>${esc((n.text_original || '').slice(0, 140))}</span></button>`).join('') || '<p class="empty" style="border:0">还没有日记。</p>'}</section>`;
}
function renderDiaryWorkspace() {
  const saved = workspace.diarySave;
  return `<div class="page-head"><h2>投资日记本</h2><span class="sub">记录市场判断 · 验证假设 · 生成交易方案</span>${grow}<button data-route="review">周复盘</button></div>
    ${timelinePanel()}
    <div class="journal-columns">
      <section class="panel workspace-block">
        <div class="panel-head"><h3>每日点评</h3><small>我的观点输入${saved ? ` · 第 ${saved.revision} 版已保存` : ''}</small>${grow}<button data-diary-history>${workspace.showHistory ? '收起历史' : '历史记录 →'}</button></div>
        <div class="workspace-inner diary-input">
          <textarea id="daily-text" aria-label="每日点评" placeholder="记录我对今日大事件、市场情绪、资金面的判断，以及想关注的方向…&#10;不必写标的代码，AI 会结合行情自己找。">${esc(workspace.diaryText)}</textarea>
          <p class="save-state" id="daily-status" role="status">${saved ? `已保存 v${saved.revision}` : '还没保存'}</p>
          <div class="workspace-actions"><button class="btn-primary btn-wide" data-diary-analyze${workspace.saving ? ' disabled' : ''}>保存并分析</button><button data-diary-save${workspace.saving ? ' disabled' : ''}>仅保存</button><button data-diary-new>新点评</button></div>
          <p class="chart-note">分析按本地五步法：定趋势 → 找位置 → 看反应 → 找驱动 → 做推演。会带上 Desk 里已有的日线和官方事实，并标明数据日期与来源；市场情绪沿用你的判断。</p>
        </div>
      </section>
      <div class="journal-result" id="daily-analysis">${analysisHTML()}</div>
    </div>
    ${workspace.showHistory ? historyPanel() : ''}${linkedRunsHTML()}
    <section class="panel workspace-block journal-opinions"><div class="panel-head"><h3>外部观点</h3>${grow}<button data-route="opinions">查看观点 →</button></div><div class="workspace-inner rich side-rich">${opinionSideHTML()}</div></section>`;
}

/* 首页自动接上今天最近的一条每日点评（重新打开后还能看到今天的分析与候选） */
async function pickTodayCommentary() {
  const today = cnDate();
  if (workspace.diarySave) return;
  const mine = (state.notes || []).filter(n => (n.topics || []).includes('daily-commentary'))
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  const note = mine.find(n => shanghaiDay(n.created_at) === today) || null;
  if (!note) return;
  workspace.diaryText = note.text_original || '';
  workspace.savedText = workspace.diaryText;
  workspace.diarySave = { note_id: note.id, revision: note.revision };
  state.noteSel = note.id;
}
let analysisTimer;
function paintAnalysis() {
  const target = $('#daily-analysis');
  if (target) target.innerHTML = analysisHTML();
}
function takeAnalysisReply(r) {
  if (r && r.ok === false) {
    workspace.analysisActive = false;
    workspace.analysisMessage = r.message || '分析任务读取失败。';
  } else if (r?.analysis) {
    workspace.analysis = r.analysis;
    workspace.analysisActive = ['queued', 'running'].includes(r.analysis.status);
    workspace.analysisMessage = r.analysis.status === 'failed'
      ? [r.message, r.analysis.error?.message].filter(Boolean).join(' ')
      : (r.message || '');
  } else {
    workspace.analysisActive = false;
    workspace.analysisMessage = r?.message || '分析任务没有返回记录。';
  }
}
async function readCurrentAnalysis() {
  clearTimeout(analysisTimer);
  const saved = workspace.diarySave;
  if (!saved || state.route !== 'diary') return;
  const current = () => state.route === 'diary' && workspace.diarySave === saved;
  try {
    const r = await wsRequest('journal.analysis', { note_id: saved.note_id, limit: 12 });
    if (!current()) return;
    const list = r?.analyses || (r?.analysis ? [r.analysis] : []);
    /* 只认「当前这一版点评」的分析：旧版本的迟到结果留在它自己的版本上，不顶替新版 */
    const mine = list.find(a => a && a.note_revision === saved.revision) || null;
    workspace.analysis = mine;
    workspace.analysisStale = !mine && list.length > 0;
    workspace.analysisActive = !!mine && ['queued', 'running'].includes(mine.status);
    if (mine && mine.status === 'done') workspace.analysisMessage = '';
    paintAnalysis();
    if (workspace.analysisActive) analysisTimer = setTimeout(readCurrentAnalysis, 3000);
  } catch (e) {
    if (!current()) return;
    workspace.analysis = null;
    workspace.analysisActive = false;
    workspace.analysisMessage = '读取分析状态失败：' + e.message;
    paintAnalysis();
  }
}
async function dispatchAnalysis() {
  const saved = workspace.diarySave;
  clearTimeout(analysisTimer);
  workspace.analysisMessage = '';
  workspace.analysisActive = true;
  paintAnalysis();
  try {
    takeAnalysisReply(await wsRequest('journal.analyze', { note_id: saved.note_id, revision: saved.revision }));
  } catch (e) {
    workspace.analysisActive = false;
    workspace.analysisMessage = '分析没有发起：' + e.message;
  }
  paintAnalysis();
  if (workspace.analysisActive) analysisTimer = setTimeout(readCurrentAnalysis, 2500);
}
async function saveDaily(andAnalyze) {
  if (workspace.saving) return;
  const feedback = $('#daily-status');
  const currentText = $('#daily-text')?.value ?? '';
  const prior = workspace.diarySave;
  if (!currentText.trim()) { if (feedback) { feedback.textContent = '先写点什么再保存。'; feedback.className = 'save-state'; } $('#daily-text')?.focus(); return; }
  if (feedback) { feedback.textContent = '正在保存…'; feedback.className = 'save-state saving'; }
  workspace.saving = true;
  let saved = null;
  try {
    saved = await wsRequest('notes.save', { text: currentText, note_id: prior?.note_id, base_revision: prior?.revision, topics: ['daily-commentary'] });
    if (!saved?.ok || saved.action === 'conflict') throw new Error(saved?.message || (saved?.action === 'conflict' ? '这条点评在另一端被改过；请从「历史记录」重新打开后再编辑。' : '保存失败'));
    workspace.diarySave = saved;
    workspace.savedText = currentText;
    state.noteSel = saved.note_id;
    if (saved.revision !== prior?.revision || saved.note_id !== prior?.note_id) {
      /* 新版本不沿用旧版本的分析；仅保存也要立刻重绘，不能把上一条的分析留在页面上冒充本条结果 */
      workspace.analysis = null; workspace.analysisActive = false; workspace.analysisStale = false; workspace.analysisSymbol = '';
      if (andAnalyze) workspace.analysisMessage = '';
      paintAnalysis();
    }
    await loadNotes().catch(() => {});
    if (!andAnalyze) { feedback.textContent = `已保存 v${saved.revision}`; feedback.className = 'save-state saved'; return; }
    workspace.analysisActive = true;
    paintAnalysis();
    await dispatchAnalysis();
    if (feedback) { feedback.textContent = `已保存 v${saved.revision}`; feedback.className = 'save-state saved'; }
  } catch (e) {
    workspace.analysisActive = false;
    if (andAnalyze && saved) workspace.analysisMessage = '分析没有发起：' + e.message;
    if (feedback) { feedback.textContent = e.message; feedback.className = 'save-state failed'; }
    if (andAnalyze) paintAnalysis();
  } finally {
    workspace.saving = false;
    if (state.route === 'diary') for (const b of document.querySelectorAll('[data-diary-analyze],[data-diary-save]')) b.disabled = false;
  }
}

/* ---------------- 外部观点（X 关注圈轮巡） ---------------- */
const dayOfReport = m => (/^x-daily-(\d{8})$/.exec(m?.logical_id || '') || [])[1] || '';
const dayLabel = day => day && day.length === 8 ? `${day.slice(4, 6)}-${day.slice(6, 8)}` : '';
const voiceLikes = m => Number((/·(\d+)\s*赞/.exec(m?.title || '') || [])[1]) || 0;
const STANCE_CN = { bull: '偏多', bear: '偏空', mixed: '分歧', unknown: '未知' };

/* 日观点正文由管线按固定行格式生成；对不上格式时整段原样显示，不硬拆 */
function parseViewpoint(m) {
  const v = { label: String(m.title || '').replace(/｜日观点$/, ''), summary: '', participants: null, counts: null, claims: [], symbols: m.symbols || [], parsed: false };
  for (const line of String(m.body || '').split(/\r?\n/)) {
    let x;
    if ((x = /^摘要：(.*)$/.exec(line))) { v.summary = x[1].trim(); v.parsed = true; }
    else if ((x = /^参与：(\d+) 位作者（牛 (\d+) \/ 熊 (\d+) \/ 混合 (\d+) \/ 未知 (\d+)/.exec(line))) { v.participants = Number(x[1]); v.counts = { bull: +x[2], bear: +x[3], mixed: +x[4], unknown: +x[5] }; }
    else if ((x = /^· (.+?)（(bull|bear|mixed|unknown)(?:，(\d+) 赞)?）：(.*)$/.exec(line))) {
      const url = /https?:\/\/\S+$/.exec(x[4]);
      v.claims.push({ author: x[1], stance: x[2], likes: x[3] ? Number(x[3]) : null, text: (url ? x[4].slice(0, url.index) : x[4]).trim(), url: url ? url[0] : null });
    }
  }
  return v;
}
function opinionParts(items) {
  const parts = { digest: null, health: null, viewpoints: [], voices: [] };
  for (const m of items) {
    if (m.kind === 'report') parts.digest = m;
    else if (m.kind === 'health') parts.health = m;
    else if ((m.topics || []).includes('x-voice')) parts.voices.push(m);
    else if (m.kind === 'opinion') parts.viewpoints.push(m);
  }
  parts.voices.sort((a, b) => voiceLikes(b) - voiceLikes(a));
  return parts;
}
const coverageShort = title => (/(\d+)\s*\/\s*(\d+)\s*账号成功/.exec(title || '') || [])[0] || '';
async function loadOpinionDay(day) {
  workspace.opinionDay = day || '';
  workspace.opinionItems = day ? ((await request('messages', { query: { prefix: 'x-daily-' + day, limit: 80 } }).catch(() => null))?.messages || []) : [];
}
async function loadDiaryWorkspace() {
  await loadEvents(workspace.eventRange);
  try {
    workspace.latestOpinion = (await request('messages', { query: { topic: 'x-daily', kind: 'report', limit: 1 } })).messages?.[0] || null;
  } catch (_) { workspace.latestOpinion = null; }
  await loadOpinionDay(dayOfReport(workspace.latestOpinion));
  await pickTodayCommentary();
  await loadLinkedRuns();
}
async function loadOpinions() {
  if (workspace.tab === 'weekly') {
    const [fresh, old] = await Promise.all([
      request('messages', { query: { kind: 'report', prefix: 'twitter-consensus-', limit: 20 } }),
      request('messages', { query: { kind: 'report', prefix: 'twitter-weekly-', limit: 20 } })]);
    workspace.weekly = [...(fresh.messages || []), ...(old.messages || [])]
      .sort((x, y) => String(y.event_time || y.created_at).localeCompare(String(x.event_time || x.created_at)));
    return;
  }
  workspace.opinionDays = ((await request('messages', { query: { topic: 'x-daily', kind: 'report', limit: 30 } })).messages || []).map(dayOfReport).filter(Boolean);
  await loadOpinionDay(workspace.opinionDays.includes(workspace.opinionDay) ? workspace.opinionDay : workspace.opinionDays[0]);
}
const voiceCard = v => `<article class="voice"><div class="voice-head"><b>${esc(v.author || '匿名')}</b>${voiceLikes(v) ? `<span>♡ ${voiceLikes(v)} 赞</span>` : ''}${v.published_at || v.event_time ? `<span>${esc(fmtStamp(v.published_at || v.event_time))}</span>` : ''}${grow}${safeLink(v.url)}</div>
  <p>${esc(v.body || String(v.title || '').replace(/^[^·]+·\d+\s*赞：/, ''))}</p></article>`;
function viewpointCard(m) {
  const v = parseViewpoint(m);
  return `<article class="vp-card"><div class="vp-head"><b>${esc(v.label)}</b><span class="pill ${m.stance === 'mixed' ? 'watch' : m.stance || ''}">${STANCE_CN[m.stance] || '未判定'}</span></div>
    ${v.parsed && v.summary ? `<p class="vp-summary">${esc(v.summary)}</p>` : ''}
    ${v.participants != null ? `<p class="vp-meta">${v.participants} 位作者${v.counts ? ` · 偏多 ${v.counts.bull} / 偏空 ${v.counts.bear} / 混合 ${v.counts.mixed}` : ''}</p>` : ''}
    ${v.claims.length ? `<ul class="vp-claims">${v.claims.map(c => `<li><span class="stance-${esc(c.stance)}">${STANCE_CN[c.stance] || ''}</span> <b>${esc(c.author)}</b>${c.likes != null ? ` <small>♡ ${c.likes}</small>` : ''}：${esc(c.text)} ${safeLink(c.url, '原帖')}</li>`).join('')}</ul>` : ''}
    ${!v.parsed ? `<div class="vp-raw">${esc(m.body || '')}</div>` : ''}
    ${v.symbols.length ? `<div class="ws-symbols">${v.symbols.map(s => `<button data-sym="${esc(s)}">${esc(s)}</button>`).join('')}</div>` : ''}</article>`;
}
const noVP = text => `<p class="empty" style="border:0">${text}</p>`;
function dailyHTML() {
  if (!workspace.opinionDay) return noVP('还没有日摘要。每天凌晨采集一组账号后生成，首轮数据要等采集完成。');
  const parts = opinionParts(workspace.opinionItems);
  const cons = parts.viewpoints.filter(v => v.stance === 'bull' || v.stance === 'bear');
  const div = parts.viewpoints.filter(v => v.stance === 'mixed');
  const rest = parts.viewpoints.filter(v => !cons.includes(v) && !div.includes(v));
  const health = parts.health;
  return `<div class="coverage"><b>${esc(dayLabel(workspace.opinionDay))}</b> · ${esc(coverageShort(health?.title) || '采集覆盖未知')}${health ? `<details><summary>采集说明</summary><p>${esc(health.body || '')}</p></details>` : ''}</div>
    <div class="vp-pair-page"><section class="panel workspace-block"><div class="panel-head"><h3>共性观点</h3><small>${cons.length}</small></div>${cons.map(viewpointCard).join('') || noVP('这一批没有归纳出方向一致的共性观点。')}</section>
    <section class="panel workspace-block"><div class="panel-head"><h3>分歧点</h3><small>${div.length}</small></div>${div.map(viewpointCard).join('') || noVP('这一批没有记录到明显的分歧。')}</section></div>
    ${rest.length ? `<section class="panel workspace-block"><div class="panel-head"><h3>其他观点</h3><small>${rest.length}</small></div>${rest.map(viewpointCard).join('')}</section>` : ''}
    ${parts.digest?.body ? `<section class="panel workspace-block"><div class="panel-head"><h3>当日摘要</h3><small>${esc((parts.digest.coverage_note || '').slice(0, 80))}</small></div><div class="workspace-inner rich">${richText(parts.digest.body)}</div></section>` : ''}
    ${!parts.viewpoints.length && !parts.digest ? noVP('这一天的日摘要还没有入库。') : ''}`;
}
function voicesHTML() {
  const parts = opinionParts(workspace.opinionItems);
  return `<p class="chart-note" style="padding-top:0">当日新帖按点赞数从高到低，最多 3 条。点赞只代表热度，不代表重要性；全文见原帖。</p>
    ${parts.voices.map(voiceCard).join('') || noVP(workspace.opinionDay ? '这一天的原帖缺点赞数据，没有选高赞代表。' : '还没有数据。')}`;
}
function weeklyHTML() {
  return workspace.weekly.map((m, i) => `<details class="panel workspace-entry weekly-entry"${i === 0 ? ' open' : ''}><summary><b>${esc(m.title)}</b><small>${esc([m.author, fmtStamp(m.event_time || m.created_at), m.coverage_note].filter(Boolean).join(' · '))}</small></summary>
    <div class="rich">${richText(m.body || '')}</div>${safeLink(m.url)}</details>`).join('')
    || noVP('还没有周报。每周日 18:00 汇总过去 7 天各组原帖后生成。');
}
function renderOpinions() {
  const tabs = { daily: '每日摘要', voices: '热门原声', weekly: '外部观点周报' };
  const dayChips = workspace.tab !== 'weekly' && workspace.opinionDays.length > 1 ? `<div class="day-chips" role="group" aria-label="选择日期">${workspace.opinionDays.slice(0, 14).map(d =>
    `<button data-opinion-day="${d}" aria-pressed="${workspace.opinionDay === d}">${dayLabel(d)}</button>`).join('')}</div>` : '';
  return `<div class="page-head"><h2>外部观点</h2><span class="sub">X 关注圈 · 每天采一组账号 · 共性与分歧由 AI 归纳，原帖保留</span></div>
    <div class="board-tabs" role="tablist">${Object.entries(tabs).map(([id, label]) => `<button role="tab" aria-selected="${workspace.tab === id}" data-opinion-tab="${id}">${label}</button>`).join('')}</div>
    ${dayChips}${workspace.tab === 'weekly' ? weeklyHTML() : workspace.tab === 'voices' ? voicesHTML() : dailyHTML()}`;
}
/* 日记页右栏（宽屏）与窄屏内嵌块的摘要 */
function opinionSideHTML() {
  if (!workspace.opinionDay) return '<p class="muted">还没有外部观点日摘要。每天凌晨采集一组账号后生成。</p>';
  const parts = opinionParts(workspace.opinionItems);
  const cons = parts.viewpoints.filter(v => v.stance === 'bull' || v.stance === 'bear');
  const div = parts.viewpoints.filter(v => v.stance === 'mixed');
  const li = v => { const p = parseViewpoint(v); return `<li><span class="stance-${esc(v.stance || 'unknown')}">${STANCE_CN[v.stance] || ''}</span> ${esc(p.parsed && p.summary ? p.summary : p.label)}</li>`; };
  return `<p class="side-meta">${esc(dayLabel(workspace.opinionDay))} · ${esc(coverageShort(parts.health?.title) || '采集覆盖未知')}</p>
    ${cons.length || div.length ? `<div class="vp-pair">${cons.length ? `<div><h4>共性观点</h4><ul>${cons.map(li).join('')}</ul></div>` : ''}${div.length ? `<div><h4>分歧点</h4><ul>${div.map(li).join('')}</ul></div>` : ''}</div>`
      : `<p>${esc((parts.digest?.body || '这一天的日摘要还没有入库。').slice(0, 260))}</p>`}
    ${parts.voices.slice(0, 2).map(voiceCard).join('')}
    ${parts.digest?.body ? `<details><summary>当日摘要全文</summary><p>${esc(parts.digest.body)}</p></details>` : ''}`;
}

/* ---------------- 周复盘 ---------------- */
function previousWeek() {
  const today = cnDate();
  const monday = dateShift(today, -((new Date(today + 'T00:00:00Z').getUTCDay() + 6) % 7));
  return { from: dateShift(monday, -7), to: dateShift(monday, -1) };
}
async function loadReviewContext(review) {
  workspace.reviewNotes = [];
  workspace.reviewDecisions = [];
  if (!review?.week_start) return;
  const inWeek = iso => { const d = shanghaiDay(iso); return d >= review.week_start && d <= review.week_end; };
  try {
    const [active, done, decisions] = await Promise.all([
      request('notes.list', { query: { status: 'active', limit: 300 } }),
      request('notes.list', { query: { status: 'done', limit: 300 } }).catch(() => ({ notes: [] })),
      request('decisions.list', { view: 'all', limit: 200 }).catch(() => ({ decisions: [] }))]);
    const seen = new Set();
    workspace.reviewNotes = [...(active.notes || []), ...(done.notes || [])].filter(n => inWeek(n.created_at) && !seen.has(n.id) && seen.add(n.id))
      .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    workspace.reviewDecisions = (decisions.decisions || []).filter(x => inWeek(x.created_at)).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  } catch (_) { /* 复盘正文照常显示，只是少了跳转清单 */ }
}
async function loadReview() {
  const r = await wsRequest('journal.review.latest');
  /* 通道成功但模块返回 ok:false → 有业务的失败原因，不冒充「还没有复盘」 */
  workspace.review = (r && r.ok === false) ? null : r;
  workspace.reviewError = (r && r.ok === false) ? (r.message || '周复盘读取失败') : '';
  await loadReviewContext(workspace.review?.review);
}
let reviewTimer;
async function pollReview() {
  clearTimeout(reviewTimer);
  if (state.route !== 'review') return;
  try {
    await loadReview();
    if (state.route !== 'review') return;
    render();
    if (['queued', 'running'].includes(workspace.review?.review?.status)) reviewTimer = setTimeout(pollReview, 4000);
  } catch (e) { workspace.reviewError = e.message; if (state.route === 'review') render(); }
}
async function openNoteInDiary(note) {
  clearTimeout(analysisTimer);
  workspace.diaryText = note.text_original || '';
  workspace.savedText = workspace.diaryText;
  workspace.diarySave = { note_id: note.id, revision: note.revision };
  workspace.analysis = null; workspace.analysisActive = false; workspace.analysisStale = false; workspace.analysisMessage = ''; workspace.analysisSymbol = '';
  state.noteSel = note.id;
  await navigate('diary');
}
function renderReview() {
  const review = workspace.review?.review || null;
  const head = `<div class="page-head"><h2>周复盘</h2><span class="sub">当时怎么判断 · 实际发生什么 · 哪里值得改</span>${grow}
    <button data-review-run${workspace.reviewBusy ? ' disabled' : ''}>${workspace.reviewBusy ? '生成中…' : '生成上一周复盘'}</button></div>`;
  if (workspace.reviewError) return head + `<p class="notice">${esc(workspace.reviewError)}</p>`;
  if (!review) return head + `<section class="panel workspace-block"><p class="empty" style="border:0">${esc(workspace.review?.message || '还没有周复盘。')}</p>
    <div class="workspace-inner"><p>每周日 20:00 自动生成上一周（${fmtMD(previousWeek().from)} – ${fmtMD(previousWeek().to)}）的复盘草稿。只读已有的日记、决定卡与成交记录，不改原始记录；缺成交或费用时写「待核对」。</p></div></section>`;
  const active = ['queued', 'running'].includes(review.status);
  const d = review.stats?.decisions, f = review.stats?.fills, n = review.stats?.notes;
  const kpi = (label, value, note) => `<div class="kpi"><span>${esc(label)}</span><b>${value}</b>${note ? `<small>${note}</small>` : ''}</div>`;
  const summary = d && f && n ? `<div class="kpi-row">
      ${kpi('决定卡', d.total, `加风险 ${d.risk_adding} · 减风险 ${d.risk_reducing} · 未交易样本 ${d.untraded_samples}`)}
      ${kpi('成交', f.total, f.with_realized_loss ? `已实现亏损已知合计 ${f.realized_loss_known_sum} · ${f.missing_realized_loss} 笔缺盈亏` : (f.total ? '盈亏数据缺失，待核对' : '本周无成交记录'))}
      ${kpi('日记', n.total, `验证到期 ${n.verify_due_in_window} · 逾期 ${n.verify_overdue_carried} · 缺验证问题 ${n.missing_verify_question}`)}
      ${kpi('R 基数', review.stats.risk?.r_ready ? '已设置' : '未设置', review.stats.risk?.r_ready ? '' : '预算占比无法计算')}</div>` : '';
  const body = active
    ? `<p class="empty pending" role="status"><span class="spinner" aria-hidden="true"></span>${RUN_STATUS_CN[review.status] || esc(review.status)}。完成后自动出现。</p>`
    : review.status === 'failed'
      ? `<p class="empty">这次周复盘没有完成：${esc(review.error?.message || '原因未记录')}。排除原因后再点右上角按钮重试。</p>`
      : review.result ? `<div class="workspace-inner rich">${sectionsHTML(review.result.sections, review.result.text)}</div>` : '';
  const model = review.model?.resolved ? `模型 ${esc(review.model.resolved)}${review.model.verified === true ? '（已核对）' : ''} · ` : '';
  return head + `<section class="panel workspace-block"><div class="panel-head"><h3>${esc(fmtMD(review.week_start))} – ${esc(fmtMD(review.week_end))} 这一周</h3><small>${model}${esc(fmtStamp(review.updated_at))}</small></div>${summary}${body}</section>
    <section class="panel workspace-block"><div class="panel-head"><h3>当时的判断</h3><small>本周写下的日记 ${workspace.reviewNotes.length} 条 · 点开回到原文和当时的分析</small></div>
      ${workspace.reviewNotes.map(note => `<button class="workspace-note" data-review-note="${esc(note.id)}"><small>${esc(fmtStamp(note.created_at))} · v${esc(note.revision)}${note.verify_date ? ' · 验证 ' + esc(note.verify_date) : ''}${note.outcome ? ' · 已写结果' : ''}</small><span>${esc((note.text_original || '').slice(0, 160))}</span></button>`).join('') || '<p class="empty" style="border:0">这一周没有写日记。</p>'}</section>
    <section class="panel workspace-block"><div class="panel-head"><h3>决定与成交</h3><small>本周创建的决定卡 ${workspace.reviewDecisions.length} 张</small>${grow}<button data-route="decisions">打开决定卡 →</button></div>
      ${workspace.reviewDecisions.map(x => `<div class="run-row"><span>${esc(fmtStamp(x.created_at))}</span><span class="kind ${x.action === '降级或退出' ? 'health' : 'event'}">${esc(x.action)}</span><b>${esc(x.target)}</b><span>${esc(DEC_STATUS_CN[x.status] || x.status || '')}</span>${x.fill ? `<span>成交价 ${esc(String(x.fill.price))}</span>` : ''}</div>`).join('') || '<p class="empty" style="border:0">这一周没有决定卡。</p>'}</section>
    <p class="chart-note">复盘是本地草稿：判断对错与执行好坏分开看，不以一次盈亏评价方法；费用或成交证据缺失时标「待核对」。</p>`;
}

/* ---------------- 市场概览 ---------------- */
const overviewIds = new Set(['market', 'nasdaq', 'vix', 'credit', 'rates', 'semi-ai']);
const overviewSlots = () => (state.context?.slots || []).filter(slot => overviewIds.has(slot.id));
function sparkline(values, label) {
  const data = values.map(v => typeof v === 'number' ? v : v?.equity).filter(Number.isFinite);
  if (data.length < 2) return '';
  const min = Math.min(...data);
  const range = Math.max(...data) - min;
  const points = data.map((v, i) => `${(i / (data.length - 1) * 156 + 2).toFixed(1)},${(range ? 33 - (v - min) / range * 30 : 18).toFixed(1)}`).join(' ');
  return `<svg class="workspace-sparkline" viewBox="0 0 160 36" role="img" aria-label="${esc(label)}"><polyline points="${points}" fill="none" stroke="currentColor" stroke-width="1.75" vector-effect="non-scaling-stroke"/></svg>`;
}
function renderMarketOverview() {
  return `<div class="page-head"><h2>市场概览</h2><span class="sub">大盘趋势与关键指标，看一眼就够</span>${grow}<button data-route="today">投资看板 →</button></div>
    <section class="slots overview-slots">${overviewSlots().map(slot => {
      const part = slot.parts?.[0];
      const line = sparkline((state.series[part?.key]?.observations || []).slice(-22).map(point => point.value), slot.title + '近一个月趋势');
      return `<div class="overview-card">${slotCard(slot, 0)}${line}</div>`;
    }).join('') || '<p class="empty">指标尚未载入。</p>'}</section>
    ${aShareSection()}
    <p class="chart-note">每张卡只显示最新值、单日变化和近一个月的小趋势；点卡片看完整图表与事件。数据日期与来源在卡内标注。</p>`;
}

/* ---------------- 外部研究来源（原 A 股观察区扩成三站板块） ----------------
 * 行情早知道/汪汪队按需经宿主内置网页视图打开（preview.hosts 白名单，点按钮才开，本页不自动加载）；
 * 半导体 Fear & Greed 用通用出链直达官网。同一站点全工作台只列一次；不自动抓取、不导入未核实数值。
 * 每站一行用途 + 一句关键口径 + 打开按钮；选站标准（出处可追溯、口径与时间戳明确、实测更新延迟、
 * 自动接入需来源稳定且许可明确）写在方案文档/README，不上页面。 */
const ASHARE_PAGES = [
  { id: 'gold', title: '行情早知道', url: 'https://market.etftrack.cc.cd/#gold-reserves-section', host: 'market.etftrack.cc.cd',
    use: '看央行黄金储备与宏观背景',
    note: '第三方整理的央行数据，非官方披露；数值以官方渠道为准。' },
  { id: 'dog', title: '汪汪队 ETF', url: 'https://dog.etftrack.cc.cd', host: 'dog.etftrack.cc.cd',
    use: '看份额净申赎 vs 内外盘主动成交估算',
    note: '「国家队动向」是站点估算口径，不当作官方事实。' },
  { id: 'semis-fg', title: '半导体 Fear & Greed', url: 'https://semiconductor.feargreedchart.com/', host: 'semiconductor.feargreedchart.com',
    external: true,
    use: '看 AI / 广泛 / 周期三个第三方情绪模型',
    note: '数值未自动接库；第三方模型观点，非官方统计。' }
];
function aSharePanel() {
  const p = ASHARE_PAGES.find(x => x.id === workspace.aShareTab) || ASHARE_PAGES[0];
  const st = workspace.aShareStatus[p.id] || {};
  const status = st.busy ? '<p class="notice" role="status">正在请宿主在内置网页视图打开…</p>'
    : st.error ? `<p class="notice" role="alert">待接入：${esc(st.error)}${st.errorCode ? `（${esc(st.errorCode)}）` : ''}</p>`
    : st.note ? `<p class="notice" role="status">${esc(st.note)}</p>` : '';
  const open = p.external
    ? `<p>${safeLink(p.url, '打开官网')}</p>`
    : `<p><button data-asopen="${esc(p.id)}" ${st.busy ? 'disabled' : ''}>在内置网页视图打开</button></p>`;
  return `<div class="workspace-inner rich">
      <p><b>${esc(p.title)}</b> · ${esc(p.use)}</p>
      <p>${esc(p.note)}</p>
      ${status}
      ${open}
    </div>`;
}
function aShareSection() {
  return `<section class="panel workspace-block"><div class="panel-head"><h3>外部研究来源</h3><small>第三方站点 · 按需打开 · 不自动加载</small></div>
    <div class="range-chips" role="group" aria-label="外部研究来源">${ASHARE_PAGES.map(p =>
      `<button data-astab="${esc(p.id)}" aria-pressed="${workspace.aShareTab === p.id}">${esc(p.title)}</button>`).join('')}</div>
    ${aSharePanel()}</section>`;
}

/* ---------------- 策略与回测 ---------------- */
const RUNNABLE_TAG = /SPY\/JNK/;
const RUN_STATUS = { success: '成功', imported: '已导入', failed: '失败', running: '运行中', queued: '排队中' };
const STRATEGY_KINDS = ['趋势', '短波段', '期权', '杠杆', '事件', '配对观察'];
const pctOf = v => typeof v === 'number' && Number.isFinite(v) ? `${v > 0 ? '+' : ''}${(v * 100).toFixed(2)}%` : '—';
const rateOf = v => typeof v === 'number' && Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : '—';   /* 胜率这类比率不带正负号 */
const ddOf = v => typeof v === 'number' && Number.isFinite(v) ? `${(Math.abs(v) * 100).toFixed(2)}%` : '无回撤数据';
const shortJson = v => v == null ? '—' : typeof v === 'object' ? JSON.stringify(v).slice(0, 90) : String(v);

async function loadStrategies() {
  const r = await wsRequest('strategy.list', { include_versions: true });
  if (r && r.ok === false) throw new Error(r.message || '策略库读取失败');
  workspace.strategies = (r.strategies || []).map(s => ({ ...s, spec: s.versions?.[s.versions.length - 1]?.spec || null }));
  if (!workspace.strategies.some(s => s.id === workspace.strategyId)) { workspace.strategyId = ''; workspace.strategyRunId = ''; workspace.strategyNotice = ''; }
  workspace.strategyRuns = [];
  workspace.strategyCurve = []; workspace.curveMeta = null;
  if (!workspace.strategyId) return;
  const status = await wsRequest('strategy.status', { strategy_id: workspace.strategyId, limit: 30 });
  if (status && status.ok === false) throw new Error(status.message || '运行记录读取失败');
  workspace.strategyRuns = status.runs || [];
  if (!workspace.strategyRunId) workspace.strategyRunId = workspace.strategyRuns.find(x => x.status === 'success' || x.status === 'imported')?.id || workspace.strategyRuns[0]?.id || '';
  if (workspace.strategyRunId) {
    try {
      const r2 = await wsRequest('strategy.status', { run_id: workspace.strategyRunId });
      if (r2 && r2.ok === false) { workspace.strategyCurve = []; workspace.curveMeta = null; workspace.strategyNotice = r2.message || '运行记录读取失败'; }
      else { workspace.strategyCurve = r2.equity_curve || []; workspace.curveMeta = r2.equity_curve_meta || null; }
    } catch (_) { workspace.strategyCurve = []; }
  }
}
function defaultRunDates() {
  const end = dateShift(cnDate(), -1);
  return { start: dateShift(end, -730), end };
}
function strategyFormHTML(kind) {
  const current = workspace.strategies.find(x => x.id === workspace.strategyId);
  const field = (label, control) => `<label>${label}${control}</label>`;
  const text = (name, placeholder = '', attrs = '') => `<input name="${name}" placeholder="${esc(placeholder)}" ${attrs}>`;
  const area = (name, placeholder, rows = 3) => `<textarea name="${name}" rows="${rows}" placeholder="${esc(placeholder)}"></textarea>`;
  const dates = defaultRunDates();
  const bodies = {
    save: `<div class="form-grid">
        ${field('策略名称 *', text('name', '例如：关键位置突破', 'required maxlength="80"'))}
        ${field('类型', `<select name="kind">${STRATEGY_KINDS.map(k => `<option>${k}</option>`).join('')}</select>`)}
        ${field('状态', '<select name="state"><option>待定义</option><option>待回测</option><option>已回测</option><option>已否决</option></select>')}
        ${field('标签', text('tag', '如：突破 / 波段', 'maxlength="24"'))}</div>
      ${field('适用场景', text('scene', '什么情况下适用'))}
      ${field('可能的操作手段', text('method', '具体怎么做'))}
      ${field('交易心法', text('mind', '一句话的原则'))}
      ${field('说明', area('desc', '背景与边界'))}
      <div class="form-grid">${field('观察', area('observe', '看什么', 2))}${field('确认', area('confirm', '什么条件才算数', 2))}${field('入场', area('entry', '怎么进', 2))}${field('退出', area('exit', '怎么退', 2))}</div>
      ${field('失效条件', area('invalidation', '什么发生，说明这个策略的前提不成立了'))}
      ${field('文档链接', text('document_url', 'https://…（可选）', 'type="url"'))}`,
    import: `${current ? '' : field('归属策略 *', `<select name="strategy_id" required><option value="">选择策略</option>${workspace.strategies.map(s => `<option value="${esc(s.id)}">${esc(s.name || s.id)}</option>`).join('')}</select>`)}
      <p class="chart-note" style="padding:0">把已有回测结果留档。可以只填指标，也可以贴资金曲线（至少两点）；没有曲线就不显示回撤，指标按导入原样保存并标「未验证」。</p>
      ${field('资金曲线 JSON（可留空）', area('equity_curve', '[{"date":"2026-07-01","equity":1.0},{"date":"2026-07-02","equity":1.01}]', 4))}
      ${field('指标 JSON（可留空）', area('metrics', '{"total_return":0.12,"win_rate":0.55,"n_trades":18}', 3))}
      <div class="form-grid">${field('回测来源链接', text('source_url', 'https://…（可选）', 'type="url"'))}${field('备注', text('note', '样本区间、数据来源'))}</div>`,
    run: `<div class="form-grid">
        ${field('开始日期 *', `<input name="start" type="date" required value="${dates.start}">`)}
        ${field('结束日期 *', `<input name="end" type="date" required value="${dates.end}">`)}
        ${field('entry_z *', text('entry_z', '如 1.5 或 -1.5', 'inputmode="decimal" required'))}
        ${field('入场方向', '<select name="entry_when"><option value="below">Z 低于 entry_z</option><option value="above">Z 高于 entry_z</option></select>')}
        ${field('exit_z', text('exit_z', '默认 0', 'inputmode="decimal"'))}
        ${field('出场方向', '<select name="exit_when"><option value="above">Z 高于 exit_z</option><option value="below">Z 低于 exit_z</option></select>')}
        ${field('持有天数（可空）', text('hold_days', '不填则等出场信号', 'inputmode="numeric"'))}
        ${field('方向', '<select name="side"><option value="long_ratio">做多 JNK 相对 SPY</option><option value="short_ratio">做空 JNK 相对 SPY</option></select>')}
        ${field('单次成本（bp）', text('cost_bps', '默认 0', 'inputmode="decimal"'))}</div>
      <p class="chart-note" style="padding:0">日线简化回放：收盘出信号，下一交易日计入收益，不检验日内规则。回执会关联到当前选中的每日点评${workspace.diarySave ? `（第 ${workspace.diarySave.revision} 版）` : '；现在没有选中，会自动新建一条当天的回测记录'}。</p>`
  };
  const titles = { save: '新建策略', import: `导入历史回测${current ? '：' + current.name : ''}`, run: `重跑：${current?.name || ''}` };
  return `<form class="panel workspace-block workspace-form" id="strategy-form" data-kind="${kind}">
    <div class="panel-head"><h3>${esc(titles[kind])}</h3>${grow}<button type="button" data-strategy-close>取消</button></div>
    <div class="workspace-inner rich">${bodies[kind]}</div>
    <div class="workspace-actions form-actions"><button class="btn-primary">${{ save: '保存策略', import: '导入', run: '开始回测' }[kind]}</button><span role="status"></span></div></form>`;
}
function strategyPayload(kind, f) {
  const num = (v, name, fallback) => {
    if (v === '' || v == null) { if (fallback === undefined) throw new Error(name + ' 必填'); return fallback; }
    const x = Number(v);
    if (!Number.isFinite(x)) throw new Error(name + ' 必须是数字');
    return x;
  };
  const json = (raw, name) => {
    if (!raw || !raw.trim()) return undefined;
    try { return JSON.parse(raw); } catch (e) { throw new Error(name + ' 不是合法 JSON：' + e.message); }
  };
  if (kind === 'save') {
    const p = { name: f.name, kind: f.kind, tag: f.tag, state: f.state, scene: f.scene, method: f.method, mind: f.mind, desc: f.desc,
      invalidation: f.invalidation, document_url: f.document_url, origin: 'user' };
    if (['observe', 'confirm', 'entry', 'exit'].some(k => f[k]?.trim())) p.rules = { observe: f.observe, confirm: f.confirm, entry: f.entry, exit: f.exit };
    return p;
  }
  const strategy_id = f.strategy_id || workspace.strategyId;
  if (!strategy_id) throw new Error('先选择这条回测结果属于哪条策略');
  if (kind === 'import') {
    const p = { strategy_id };
    const curve = json(f.equity_curve, '资金曲线'), metrics = json(f.metrics, '指标');
    if (curve !== undefined) {
      if (!Array.isArray(curve)) throw new Error('资金曲线必须是数组');
      p.equity_curve = curve;
    }
    if (metrics !== undefined) {
      if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics)) throw new Error('指标必须是 JSON 对象');
      p.metrics = metrics;
    }
    if (f.source_url?.trim()) p.source = { provider: 'manual', label: '手工导入', url: f.source_url.trim() };
    if (f.note?.trim()) p.note = f.note.trim();
    return p;
  }
  const date = (v, name) => {
    const ok = typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && new Date(v + 'T00:00:00Z').toISOString().slice(0, 10) === v;
    if (!ok) throw new Error(name + '必须是真实日期（YYYY-MM-DD）');
    return v;
  };
  const start = date(f.start, '开始日期'), end = date(f.end, '结束日期');
  if (start > end) throw new Error('开始日期不能晚于结束日期');
  return { strategy_id, engine: 'daily', start, end, note_id: workspace.diarySave?.note_id,
    strategy_params: { entry_z: num(f.entry_z, 'entry_z'), entry_when: f.entry_when, exit_z: num(f.exit_z, 'exit_z', 0), exit_when: f.exit_when,
      hold_days: num(f.hold_days, '持有天数', null), side: f.side, cost_bps: num(f.cost_bps, '单次成本', 0) } };
}
function renderStrategyLibrary() {
  const needle = workspace.strategySearch.trim().toLowerCase();
  const kinds = ['全部', ...new Set(workspace.strategies.map(s => s.kind).filter(Boolean))];
  /* 定义以最新一个版本为准；后台没带 spec 时自己从版本列表里取 */
  const specOf = s => s.spec || s.versions?.[s.versions.length - 1]?.spec || {};
  const rows = workspace.strategies.filter(s => (workspace.strategyKind === '全部' || s.kind === workspace.strategyKind) &&
    [s.name, specOf(s).scene, specOf(s).method, specOf(s).mind, s.tag, specOf(s).tag].some(v => String(v || '').toLowerCase().includes(needle)));
  return `<div class="page-head"><h2>策略库</h2><span class="sub">从交易想法到可验证规则 · 保留版本与回测证据</span>${grow}<button data-strategy-new>＋ 新建策略</button><button data-strategy-import>导入历史回测</button></div>
    <section class="panel workspace-block"><div class="panel-head"><div class="range-chips" role="group" aria-label="策略类型">${kinds.map(k =>
      `<button data-strategy-kind="${esc(k)}" aria-pressed="${workspace.strategyKind === k}">${esc(k)}</button>`).join('')}</div>${grow}
      <form id="strategy-search" class="ws-search" role="search"><input name="query" aria-label="搜索策略" placeholder="搜索名称、场景或心法" value="${esc(workspace.strategySearch)}"><button>搜索</button></form></div>
      ${rows.length ? `<div class="strat-table" role="table" aria-label="策略列表">
        <div class="strat-row strat-head" role="row"><span>策略名称</span><span>适用场景</span><span>可能的操作手段</span><span>交易心法</span><span>回测</span></div>
        ${rows.map(s => `<button class="strat-row" role="row" data-strategy-select="${esc(s.id)}">
          <span role="cell"><b>${esc(s.name || s.id)}</b><span class="strat-pills"><i class="pill">${esc(s.kind || '未分类')}</i><i class="pill state ${esc(specOf(s).state || '')}">${esc(specOf(s).state || '未标注')}</i></span></span>
          <span role="cell">${esc(specOf(s).scene || '—')}</span><span role="cell">${esc(specOf(s).method || '—')}</span><span role="cell">${esc(specOf(s).mind || '—')}</span>
          <span role="cell" class="mono">${s.runs_count ? `${s.runs_count} 次` : '—'}${s.last_run_at ? `<small>${esc(s.last_run_at.slice(0, 10))}</small>` : ''}</span></button>`).join('')}
      </div>` : `<p class="empty" style="border:0">${workspace.strategies.length ? '没有匹配的策略。' : '策略库还是空的。'}</p>`}</section>
    <p class="chart-note">待定义：规则未冻结。待回测：没有经过完整检验。首版只有 JNK/SPY 日线回放接入了回测引擎；其余策略可以先保存定义、导入历史回测结果。</p>`;
}
function equityCurveSVG(points, metrics) {
  const pts = (points || []).filter(p => p && Number.isFinite(p.equity));
  if (pts.length < 2) return '<p class="empty" style="border:0">这笔记录没有资金曲线：回撤和峰谷无法复算。</p>';
  const w = 640, h = 180, ml = 54, mr = 16, mt = 16, mb = 26, iw = w - ml - mr, ih = h - mt - mb;
  const vals = pts.map(p => p.equity);
  let min = Math.min(...vals), max = Math.max(...vals);
  if (min === max) { min -= 0.01; max += 0.01; }
  const pad = (max - min) * 0.08; min -= pad; max += pad;
  const X = i => ml + i / (pts.length - 1) * iw, Y = v => mt + ih - (v - min) / (max - min) * ih;
  const line = pts.map((p, i) => (i ? ' L' : 'M') + X(i).toFixed(1) + ' ' + Y(p.equity).toFixed(1)).join('');
  const base = Y(1);
  let marks = '';
  for (const [key, label] of [['peak_date', '峰'], ['valley_date', '谷']]) {
    const idx = metrics?.[key] ? pts.findIndex(p => p.date === metrics[key]) : -1;
    if (idx >= 0) marks += `<g class="dd-mark"><circle cx="${X(idx).toFixed(1)}" cy="${Y(pts[idx].equity).toFixed(1)}" r="3.5"/><text x="${X(idx).toFixed(1)}" y="${(Y(pts[idx].equity) + (key === 'peak_date' ? -9 : 16)).toFixed(1)}" text-anchor="middle">${label} ${esc(pts[idx].date.slice(5))}</text></g>`;
  }
  const ticks = [0, 1, 2, 3, 4].map(k => min + (max - min) * k / 4);
  return `<svg class="equity-chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="回测资金曲线，${pts.length} 个点">
    <rect x="${ml}" y="${mt}" width="${iw}" height="${ih}" fill="none" stroke="color-mix(in srgb,var(--line) 70%,transparent)"/>
    <line x1="${ml}" x2="${ml + iw}" y1="${base}" y2="${base}" stroke="var(--muted)" stroke-dasharray="3 4"/>
    ${ticks.map(v => `<line class="grid-line" x1="${ml}" x2="${ml + iw}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}"/><text class="axis-text" x="${ml - 6}" y="${(Y(v) + 3).toFixed(1)}" text-anchor="end">${v.toFixed(2)}</text>`).join('')}
    <path d="${line}" fill="none" stroke="var(--accent)" stroke-width="1.8" stroke-linejoin="round"/>${marks}
    <text class="axis-text" x="${ml}" y="${h - 6}">${esc(pts[0].date)}</text><text class="axis-text" x="${ml + iw}" y="${h - 6}" text-anchor="end">${esc(pts[pts.length - 1].date)}</text></svg>`;
}
function runKpis(run) {
  const m = run?.metrics || {}, data = run?.data || {};
  const kpi = (label, value, note) => `<div class="kpi"><span>${esc(label)}</span><b class="mono">${value}</b>${note ? `<small>${note}</small>` : ''}</div>`;
  if (!run || !Object.keys(m).length) return `<div class="kpi-row">${['样本区间', '总收益', '最大回撤', '交易笔数', '胜率', '年化'].map(label => kpi(label, '—', '待回测')).join('')}</div>`;
  return `<div class="kpi-row">
    ${kpi('样本区间', esc(m.start || data.start || '—'), `至 ${esc(m.end || data.end || '—')}${data.aligned_days ? ' · ' + esc(data.aligned_days) + ' 个共同交易日' : ''}`)}
    ${kpi('总收益', pctOf(m.total_return), run.engine === 'import' ? '导入值' : '')}
    ${kpi('最大回撤', ddOf(m.max_drawdown), m.peak_date ? `峰 ${esc(m.peak_date)} → 谷 ${esc(m.valley_date || '—')}` : (m.metrics_source === 'provided_unverified' ? '无曲线，未重算' : ''))}
    ${kpi('交易笔数', m.n_trades ?? '—')}
    ${kpi('胜率', rateOf(m.win_rate), m.avg_trade_ret != null ? `单笔均值 ${pctOf(m.avg_trade_ret)}` : '')}
    ${kpi('年化', pctOf(m.cagr))}</div>`;
}
function strategyDefinition(spec) {
  const square = (no, label, value) => `<div class="square"><div class="square-label">${no} / ${label}</div><div class="square-text">${esc(value || '待补充')}</div></div>`;
  const step = (label, value) => `<div class="step"><div class="step-label">${label}</div><div class="step-desc">${esc(value || '待补充')}</div></div>`;
  const rules = spec.rules || {};
  return `<section class="panel workspace-block"><div class="workspace-inner rich">
      <h4 class="section-title">策略四要素</h4><div class="foursquare">${square('01', '策略名称', spec.name)}${square('02', '适用场景', spec.scene)}${square('03', '可能起到的作用', spec.method)}${square('04', '交易心法', spec.mind)}</div>
      <div class="two-col"><div><h4 class="section-title">从假设到可执行规则</h4>${step('观察', rules.observe)}${step('确认', rules.confirm)}${step('入场', rules.entry)}${step('退出', rules.exit)}
        ${spec.invalidation ? `<p class="hero-line"><b>失效条件</b>${esc(spec.invalidation)}</p>` : ''}
        ${spec.state === '待定义' ? '<p class="gate">规则还没冻结：策略名称或市场跌幅不能直接当作买入信号。把观察、确认、入场、退出写清楚后再回测。</p>' : ''}</div>
      <div><h4 class="section-title">回测需要的输入</h4>${step('价格', 'OHLCV、复权、交易日历（持久库里已有日线）')}${step('衍生品', 'IV、期限、期权链：Desk 暂未接入')}${step('风险', '结构止损、单笔风险、跳空损失：由规则显式给出')}${step('样本外', '按时间切分；目前引擎只回放 JNK/SPY 日线')}
        <p class="muted">策略心法保留原始版本；修改定义会出新版本，旧版本不覆盖。</p></div></div></div></section>`;
}
function strategyReplay(spec, runnable) {
  const runs = workspace.strategyRuns;
  const selected = runs.find(r => r.id === workspace.strategyRunId) || runs[0] || null;
  const curveMeta = workspace.curveMeta;
  return `${workspace.strategyNotice ? `<p class="notice" role="status">${esc(workspace.strategyNotice)}</p>` : ''}
    <section class="panel workspace-block"><div class="panel-head"><h3>回测验证</h3><small>${runs.length ? `${runs.length} 次记录` : '还没有回测记录'}</small></div>
      <div class="workspace-inner rich">${runKpis(selected)}${selected ? equityCurveSVG(workspace.strategyCurve, selected.metrics) : ''}${curveMeta?.downsampled ? `<p class="chart-note" style="padding:4px 0 0">曲线按 ${curveMeta.stride} 点等距抽样显示（共 ${curveMeta.total_points} 点），峰谷点保留；数值以指标为准。</p>` : ''}</div>
      ${runs.length ? `<div class="run-list">${runs.map(r => `<button class="run-row run-pick${r.id === selected?.id ? ' sel' : ''}" data-strategy-run="${esc(r.id)}"><span class="st ${esc(r.status)}">${RUN_STATUS[r.status] || esc(r.status)}</span><span>${esc(fmtStamp(r.started_at))}</span><span>${r.engine === 'import' ? '导入' : esc(r.engine)}</span><span class="run-summary">${esc(r.summary || '')}${r.note_id ? ' · 已关联日记' : ''}</span></button>`).join('')}</div>` : ''}</section>
    ${runnable ? `<details class="panel workspace-entry"${runs.length ? '' : ' open'}><summary>重跑策略<small>用持久库里的 SPY/JNK 真实日线，按你填的参数回放</small></summary>${strategyFormHTML('run')}</details>` : ''}
    <details class="panel workspace-entry"><summary>导入历史回测结果<small>已有回测留档：指标、资金曲线与来源链接</small></summary>${strategyFormHTML('import')}</details>`;
}
function renderStrategyDetail() {
  const s = workspace.strategies.find(x => x.id === workspace.strategyId);
  if (!s) return renderStrategyLibrary();
  const spec = s.spec || s.versions?.[s.versions.length - 1]?.spec || {};
  const runnable = RUNNABLE_TAG.test(s.tag || '') || RUNNABLE_TAG.test(spec.tag || '');
  return `<div class="page-head"><button data-strategy-back>← 返回策略库</button><h2>${esc(s.name || s.id)}</h2><span class="sub">定义交易假设 · 回放历史 · 再评估有效性</span></div>
    <section class="panel workspace-block hero"><div class="hero-top"><p>${esc(spec.desc || '')}</p><div class="hero-meta"><i class="pill">${esc(s.kind || '未分类')}</i><i class="pill state ${esc(spec.state || '')}">${esc(spec.state || '待定义')}</i>${s.latest_version ? `<small>v${s.latest_version} · ${s.versions_count} 个版本</small>` : ''}</div></div>
      ${spec.document_url ? `<p class="hero-line"><b>策略文档</b>${safeLink(spec.document_url)}</p>` : ''}</section>
    <div class="board-tabs" role="tablist"><button role="tab" aria-selected="${workspace.strategyTab === 'definition'}" data-strategy-tab="definition">① 策略定义与交易规则</button><button role="tab" aria-selected="${workspace.strategyTab === 'replay'}" data-strategy-tab="replay">② 历史回放与回测验证</button></div>
    ${workspace.strategyTab === 'definition' ? strategyDefinition(spec) : strategyReplay(spec, runnable)}
    <section class="panel workspace-block"><div class="panel-head"><h3>版本</h3><small>原版本一律保留；改定义会出新版本</small></div>
      ${(s.versions || []).slice().reverse().map(v => `<div class="run-row"><span class="st">v${v.version}</span><span>${esc(v.origin)}</span><span>${esc(fmtStamp(v.created_at))}</span><span class="mono">${esc((v.spec_hash || '').slice(0, 8))}</span></div>`).join('') || '<p class="empty" style="border:0">暂无版本。</p>'}</section>`;
}
function renderStrategies() {
  return (workspace.strategyForm ? strategyFormHTML(workspace.strategyForm) : '') + (workspace.strategyId ? renderStrategyDetail() : renderStrategyLibrary());
}

/* 日记 ↔ 回测：回测回执会记下关联的日记；这里把当前这条点评关联的回测列出来 */
function linkedRunsHTML() {
  const id = workspace.diarySave?.note_id;
  if (!id) return '';
  const linked = (workspace.linkedRuns || []).filter(r => r.note_id === id || (workspace.diaryText || '').includes(r.id));
  if (!linked.length) return '';
  return `<section class="panel workspace-block"><div class="panel-head"><h3>关联的策略与回测</h3><small>${linked.length} 条回执</small></div>
    ${linked.map(r => `<button class="workspace-note" data-strategy-open="${esc(r.strategy_id)}" data-run-open="${esc(r.id)}"><small>${esc(fmtStamp(r.started_at))} · ${RUN_STATUS[r.status] || esc(r.status)}</small><span>${esc(r.summary || r.strategy_id)}</span></button>`).join('')}</section>`;
}
async function loadLinkedRuns() {
  try { const r = await wsRequest('strategy.status', { limit: 60 }); workspace.linkedRuns = (r && r.ok !== false ? r.runs : []) || []; }
  catch (_) { workspace.linkedRuns = []; }
}

/* ---------------- 交互 ---------------- */
function unsavedDiary() { return workspace.diaryText.trim() && workspace.diaryText !== workspace.savedText; }
async function handleWorkspaceClick(t) {
  const d = t.dataset;
  if (d.eventRange) {
    await loadEvents(d.eventRange);
    render();
  } else if (d.calendarDay) {
    workspace.day = d.calendarDay;
    workspace.month = d.calendarDay.slice(0, 7);
    await navigate('calendar');
  } else if ('calendarRegion' in d) {
    workspace.region = d.calendarRegion;
    render();
  } else if ('calendarKeyOnly' in d) {
    workspace.keyOnly = !workspace.keyOnly;
    render();
  } else if ('calendarRefresh' in d) {
    /* 刷新日历：重新向真实日历库发查询（周更入库后点它即可见新数据）；
     * 月份、选中日期、地区与重点筛选全部保留。只读库，不触发行情刷新。 */
    await loadCalendarMonth(workspace.month || cnDate().slice(0, 7));
    render();
  } else if (d.calendarMonth) {
    workspace.region = '';
    workspace.day = d.calendarMonth + '-01';
    await loadCalendarMonth(d.calendarMonth);
    render();
  } else if ('diaryAnalyze' in d || 'diarySave' in d) {
    await saveDaily('diaryAnalyze' in d);
  } else if ('diaryNew' in d) {
    if (workspace.saving || (unsavedDiary() && !confirm('当前点评还没保存，清空后这一稿不会保留。继续？'))) return true;
    clearTimeout(analysisTimer);
    workspace.diaryText = ''; workspace.savedText = ''; workspace.diarySave = null;
    workspace.analysis = null; workspace.analysisActive = false; workspace.analysisStale = false; workspace.analysisMessage = ''; workspace.analysisSymbol = '';
    state.noteSel = null;
    render();
    $('#daily-text')?.focus();
  } else if ('diaryHistory' in d) {
    workspace.showHistory = !workspace.showHistory;
    if (workspace.showHistory) await loadNotes();
    render();
  } else if (d.diaryNote) {
    if (workspace.saving || (unsavedDiary() && !confirm('当前点评还没保存，切换后会丢掉这一稿。继续？'))) return true;
    const note = [...(state.notes || []), ...(workspace.reviewNotes || [])].find(n => n.id === d.diaryNote);
    if (note) await openNoteInDiary(note);
  } else if ('analysisRetry' in d) {
    if (workspace.diarySave) await dispatchAnalysis();
  } else if (d.analysisSymbol) {
    workspace.analysisSymbol = d.analysisSymbol;
    paintAnalysis();
  } else if (d.opinionTab) {
    workspace.tab = d.opinionTab;
    await loadOpinions();
    render();
  } else if (d.opinionDay) {
    await loadOpinionDay(d.opinionDay);
    render();
  } else if ('reviewRun' in d) {
    workspace.reviewBusy = true;
    render();
    try {
      const r = await wsRequest('journal.review', {});
      if (r && r.ok === false) { workspace.reviewError = r.message || '周复盘生成失败'; workspace.review = null; }
      else { workspace.review = r; workspace.reviewError = ''; await loadReviewContext(workspace.review?.review); }
    } catch (e) { workspace.reviewError = e.message; }
    finally { workspace.reviewBusy = false; }
    if (state.route === 'review') {
      render();
      if (['queued', 'running'].includes(workspace.review?.review?.status)) { clearTimeout(reviewTimer); reviewTimer = setTimeout(pollReview, 4000); }
    }
  } else if (d.reviewNote) {
    const note = [...(workspace.reviewNotes || []), ...(state.notes || [])].find(n => n.id === d.reviewNote);
    if (note) await openNoteInDiary(note);
  } else if (d.strategySelect) {
    workspace.strategyId = d.strategySelect;
    workspace.strategyForm = ''; workspace.strategyTab = 'definition'; workspace.strategyRunId = ''; workspace.strategyNotice = '';
    await loadStrategies();
    render();
  } else if ('strategyBack' in d) {
    workspace.strategyId = ''; workspace.strategyRunId = ''; workspace.strategyNotice = '';
    await loadStrategies();
    render();
  } else if (d.strategyOpen) {
    workspace.strategyId = d.strategyOpen;
    workspace.strategyRunId = d.runOpen || '';
    workspace.strategyForm = ''; workspace.strategyTab = 'replay';
    await navigate('strategy');
  } else if (d.strategyTab) {
    workspace.strategyTab = d.strategyTab;
    render();
  } else if (d.strategyKind) {
    workspace.strategyKind = d.strategyKind;
    render();
  } else if ('strategyNew' in d || 'strategyImport' in d) {
    const kind = 'strategyNew' in d ? 'save' : 'import';
    workspace.strategyForm = workspace.strategyForm === kind ? '' : kind;
    render();
    if (workspace.strategyForm) $('#strategy-form')?.querySelector('input,textarea,select')?.focus();
  } else if ('strategyClose' in d) {
    workspace.strategyForm = '';
    render();
  } else if (d.astab) {
    workspace.aShareTab = d.astab;
    render();
  } else if (d.asopen) {
    const page = ASHARE_PAGES.find(p => p.id === d.asopen);
    if (page) {
      workspace.aShareStatus = { ...workspace.aShareStatus, [page.id]: { busy: true } };
      render();
      try {
        const r = await wsRequest('overview.openpage', { page: page.id });
        workspace.aShareStatus = { ...workspace.aShareStatus, [page.id]: r && r.ok === false
          ? { error: r.message || '打开失败', errorCode: r.errorCode }
          : { note: (r && r.note) || '已在内置网页视图打开。' } };
      } catch (e) { workspace.aShareStatus = { ...workspace.aShareStatus, [page.id]: { error: e.message } }; }
      if (state.route === 'overview') render();
    }
  } else if (d.strategyRun) {
    workspace.strategyRunId = d.strategyRun;
    workspace.strategyCurve = []; workspace.curveMeta = null;
    try {
      const r = await wsRequest('strategy.status', { run_id: d.strategyRun });
      if (r && r.ok === false) workspace.strategyNotice = r.message || '运行记录读取失败';
      else { workspace.strategyCurve = r.equity_curve || []; workspace.curveMeta = r.equity_curve_meta || null; }
    } catch (_) { workspace.strategyCurve = []; }
    render();
  } else return false;
  return true;
}
$('#center').addEventListener('input', e => {
  if (e.target.id === 'daily-text') workspace.diaryText = e.target.value;
});
$('#center').addEventListener('submit', async e => {
  const form = e.target;
  if (form.id === 'strategy-search') {
    e.preventDefault();
    workspace.strategySearch = String(new FormData(form).get('query') || '');
    render();
    return;
  }
  if (form.id !== 'strategy-form') return;
  e.preventDefault();
  const kind = form.dataset.kind;
  const fields = Object.fromEntries(new FormData(form).entries());
  const feedback = form.querySelector('[role="status"]');
  const button = form.querySelector('button:not([type])');
  feedback.textContent = kind === 'run' ? '回测运行中，最多约两分钟…' : '正在提交…';
  button.disabled = true;
  try {
    const payload = strategyPayload(kind, fields);
    const r = await wsRequest('strategy.' + kind, payload);
    if (r?.ok === false) throw new Error(r.message || r.errorCode || '提交失败');
    if (kind === 'save') {
      workspace.strategyId = r.strategy_id;
      workspace.strategyForm = ''; workspace.strategyTab = 'definition';
      workspace.strategyNotice = r.idempotent ? (r.dedup || '内容与已有版本一致。') : (r.created ? '策略已保存。' : (r.note || '已保存为新版本。'));
    } else {
      workspace.strategyTab = 'replay';
      if (kind === 'import' && fields.strategy_id) workspace.strategyId = fields.strategy_id;
      workspace.strategyNotice = [r.note, r.note_binding?.ok === false ? '日记没有关联上：' + (r.note_binding.error || '') : '',
        r.note_binding?.note_id ? '回执已关联日记。' : '', r.metrics?.metrics_note || ''].filter(Boolean).join(' ');
      workspace.strategyRunId = r.run_id || '';
    }
    await loadStrategies();
    render();
  } catch (err) {
    feedback.textContent = err.message;
    /* 失败的回测也会留下运行记录：刷新列表但保留表单和报错 */
    if (kind !== 'save') { try { await loadStrategies(); } catch (_) {} }
  } finally { button.disabled = false; }
});
