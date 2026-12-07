'use strict';
/* desk-opinions-e2e.test.cjs — 「daily-build 产物 → 真实 main.js 入库 → 页面查询 → 真实 desk-workspace.js 渲染」全链路。
 * 轮巡批次由真实 desk_twitter_pipeline.py（daily-prepare / daily-build）从合成采集目录生成：
 * 三天三组（26/27/28 日 g1/g2/g3）、点赞数分层、含限流缺失、第三天缺点赞数据。
 * 无网络、无真实账号、无付费调用；入库走 vm 沙箱里的真实 main.js（node:sqlite 假宿主），
 * 页面渲染走 vm 沙箱里的真实 desk-workspace.js（假后台直连真实 list_updates）。 */
const assert = require('node:assert/strict');
/* 沙箱里创建的对象原型不同于本进程：结构比较用非严格版（同 desk-workspace.test.cjs） */
const sameStructure = require('node:assert').deepEqual;
const { execFileSync } = require('node:child_process');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');

const PIPELINE = path.join(__dirname, '..', '..', '..', 'PIPELINES', 'desk_twitter_pipeline.py');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-opinions-e2e-'));
const root = path.join(tmp, 'weekly');

/* ---- 合成轮巡采集目录（rotation manifest + cutoff 增量帖子文件，schema 同真实采集端） ---- */
const post = (pid, screen, text, iso, likes) => {
  const p = { id: pid, text, createdAtISO: iso, createdAt: 'Thu Nov 26 01:00:00 +0000 2026', isRetweet: false,
    author: { id: '1', name: screen, screenName: screen } };
  if (likes != null) p.metrics = { likes, retweets: 0, replies: 0, quotes: 0, views: 0, bookmarks: 0 };
  return p;
};
const writeBatch = (day, groupId, groupIndex, accounts, postsMap) => {
  const d = path.join(root, day);
  fs.mkdirSync(path.join(d, 'posts'), { recursive: true });
  const rotation = { round: 1, group_index: groupIndex, group_id: groupId, group_size: accounts.length,
    roster_total: 7, roster_sha: 'e2e012345678', roster_change_pending: false };
  const manifest = { fired_at: 1, started_at: `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}T00:30:00+00:00`,
    finished_at: `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}T01:30:00+00:00`,
    protocol_note: 'e2e 合成', status: 'complete', rotation, accounts };
  fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(d, 'DONE.json'), '{"status":"complete"}');
  for (const [handle, posts] of Object.entries(postsMap)) {
    fs.writeFileSync(path.join(d, 'posts', handle + '.json'),
      JSON.stringify({ ok: true, schema_version: 2, data: posts,
        meta: { handle, fetched: posts.length, kept: posts.length, cutoff_before: null, cutoff_after_id: null, fetched_at: manifest.started_at } }));
  }
};
const acc = (handle, status, newPosts, cutoffBefore) => {
  const a = { handle, status, new_posts: newPosts, cutoff_after: status === 'fetched' ? '2026-11-26T01:00:00+00:00' : null, cutoff_after_id: null };
  if (cutoffBefore) a.cutoff_before = cutoffBefore;
  return a;
};
writeBatch('20261126', 'g1', 0, [
  acc('alpha_test', 'fetched', 2, '2026-11-25T00:00:00+00:00'),
  acc('beta_test', 'fetched', 2, '2026-11-25T00:00:00+00:00'),
  acc('gamma_test', 'rate_limited', 0),
], {
  alpha_test: [post('1101', 'alpha_test', 'alpha：电力需求的结构性缺口被低估了。', '2026-11-26T01:00:00+00:00', 120),
               post('1102', 'alpha_test', 'alpha：电网资本开支周期才刚开始。', '2026-11-25T21:00:00+00:00', 10)],
  beta_test: [post('2101', 'beta_test', 'beta：估值已经透支了两年的成长。', '2026-11-26T00:30:00+00:00', 60),
              post('2102', 'beta_test', 'beta：中性看待本轮反弹的持续性。', '2026-11-25T22:00:00+00:00', 45)],
});
writeBatch('20261127', 'g2', 1, [
  acc('delta_test', 'fetched', 2, '2026-11-26T00:00:00+00:00'),
  acc('epsilon_test', 'fetched', 1, '2026-11-26T00:00:00+00:00'),
], {
  delta_test: [post('3101', 'delta_test', 'delta：AI 资本开支的回报周期被高估。', '2026-11-26T23:00:00+00:00', 200),
               post('3102', 'delta_test', 'delta：算力租赁价格开始松动。', '2026-11-26T20:00:00+00:00', 7)],
  epsilon_test: [post('4101', 'epsilon_test', 'epsilon：半导体先进封装订单仍然紧张。', '2026-11-27T00:30:00+00:00', 90)],
});
writeBatch('20261128', 'g3', 2, [
  acc('zeta_test', 'fetched', 2, null),           /* 首轮：无 cutoff */
  acc('eta_test', 'rate_limited', 0),
], {
  zeta_test: [post('5101', 'zeta_test', 'zeta：贵金属回调是仓位问题，不是趋势问题。', '2026-11-27T12:00:00+00:00'),
              post('5102', 'zeta_test', 'zeta：关注下周的 CPI 数据。', '2026-11-27T09:00:00+00:00')],  /* 无 metrics：缺点赞 */
});

/* ---- 跑真实管线：daily-prepare → daily-build ---- */
const runPy = (args) => {
  const out = execFileSync('python3', [PIPELINE, ...args], { encoding: 'utf8' });
  return JSON.parse(out.trim().splitlines ? out.trim().split('\n').at(-1) : out.trim().split('\n').at(-1));
};
const analyses = {
  '20261126': { digest: '冒烟用日摘要：电力与估值两条线；高赞为 alpha 的电力观点；gamma 限流缺失，该组下轮补齐。',
    viewpoints: [
      { id: 'power-demand', label: '电力需求缺口', summary: 'alpha 连续看多电力缺口与电网开支。',
        claims: [{ post_id: '1101', stance: 'bull', summary: 'alpha 认为电力缺口被低估' },
                 { post_id: '1102', stance: 'bull', summary: 'alpha 看好电网资本开支周期' }],
        symbols: ['VST'] },
      { id: 'valuation', label: '估值是否透支', summary: 'alpha 与 beta 在估值上正面冲突。',
        claims: [{ post_id: '1101', stance: 'bull', summary: 'alpha 认为缺口被低估' },
                 { post_id: '2101', stance: 'bear', summary: 'beta 认为估值透支两年成长' }],
        symbols: ['SPY'] } ] },
  '20261127': { digest: '冒烟用日摘要：AI 资本开支回报被质疑，封装订单仍紧；delta 高赞。',
    viewpoints: [
      { id: 'ai-capex', label: 'AI 资本开支回报', summary: 'delta 认为回报周期被高估。',
        claims: [{ post_id: '3101', stance: 'bear', summary: 'delta 认为回报被高估' },
                 { post_id: '3102', stance: 'bear', summary: 'delta 观察到租赁价格松动' }],
        symbols: ['NVDA'] },
      { id: 'packaging', label: '先进封装订单', summary: 'epsilon 认为订单仍然紧张。',
        claims: [{ post_id: '4101', stance: 'bull', summary: 'epsilon 说封装订单紧张' }],
        symbols: ['AVGO'] } ] },
  '20261128': { digest: '本组今日缺点赞数据：只记录 zeta 的两条中性观察与覆盖缺口（eta 限流）。', viewpoints: [] },
};
const batches = {};
for (const day of ['20261126', '20261127', '20261128']) {
  const preview = path.join(tmp, `preview-${day}.json`);
  const p = runPy(['daily-prepare', '--root', root, '--day', day, '--output', preview]);
  assert.equal(p.ok, true, 'daily-prepare ok ' + day);
  const analysis = path.join(tmp, `analysis-${day}.json`);
  fs.writeFileSync(analysis, JSON.stringify(analyses[day]));
  const out = path.join(tmp, `batch-${day}.json`);
  const b = runPy(['daily-build', '--input', preview, '--analysis', analysis, '--output', out]);
  assert.equal(b.ok, true, 'daily-build ok ' + day);
  batches[day] = JSON.parse(fs.readFileSync(out, 'utf8')).batch;
}

/* ---- build 产物规则 ---- */
assert.equal(batches['20261126'].batch_id, 'x-daily-20261126', 'batch_id=x-daily-<day>');
assert.equal(batches['20261126'].coverage, undefined || batches['20261126'].coverage, 'coverage 透传');
assert.deepEqual(batches['20261126'].coverage, { denominator: 3, succeeded: 2, missing: 1, errors: 0 });
const idsOf = b => b.items.map(i => i.logical_id);
assert.ok(idsOf(batches['20261126']).includes('x-daily-20261126'), '日报告 logical_id=x-daily-<day>');
assert.ok(idsOf(batches['20261126']).includes('x-daily-20261126-health'));
assert.deepEqual(idsOf(batches['20261126']).filter(id => id.includes('-voice-')),
  ['x-daily-20261126-voice-1101', 'x-daily-20261126-voice-2101', 'x-daily-20261126-voice-2102'], '原帖按点赞降序取前 3');
assert.equal(batches['20261128'].items.filter(i => i.topics.includes('x-voice')).length, 0, '缺点赞数据不出原帖');
assert.match(batches['20261128'].items.find(i => i.kind === 'report').coverage_note, /缺点赞数据/);

/* ---- 真实 main.js：vm 沙箱 + node:sqlite 假宿主（同 main-harness.test.cjs 写法） ---- */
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
  fetch: async () => ({ ok: false }),
  node: { request: async () => ({ ok: false, message: 'e2e 不触达行情' }) },
  send: async m => { sentResults.push(m); },
  onHostMessage: fn => { hostHandler = fn; }
};
const fakeDocument = {
  head: { append(el) { queueMicrotask(() => el.onload && el.onload()); } },
  createElement: () => ({ src: '', onload: null, onerror: null })
};
const mainContext = {
  console, Date, Math, JSON, Map, Set, Promise, Object, Array, Number, String, Boolean, Error,
  TextEncoder, crypto, queueMicrotask, setTimeout, clearTimeout,
  document: fakeDocument, BroadcastChannel: FakeBC,
  DeskMarket: require('../market.js'), DeskCore: require('../desk-core.js'),
  fetch: async () => ({ ok: false }), cindy: fakeCindy
};
mainContext.globalThis = mainContext;
vm.createContext(mainContext);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8'), mainContext);

let callSeq = 0;
async function toolCall(tool, args) {
  const callId = 'c' + (++callSeq); /* 自增：页面 Promise.all 并发请求不撞号 */
  await hostHandler({ type: 'tool-call', tool, args, callId });
  const r = sentResults.find(m => m.callId === callId);
  if (!r) throw new Error(tool + ' 未交卷');
  return r.ok ? r.result : Promise.reject(new Error(r.message));
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  await sleep(50);
  /* ---- 入库 + 同日重复入库幂等 ---- */
  let receipt = await toolCall('ingest_batch', { batch: batches['20261126'] });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.written, batches['20261126'].items.length);
  const countDay = day => db.prepare("SELECT COUNT(*) c FROM messages WHERE logical_id LIKE 'x-daily-" + day + "%'").get().c;
  const before = countDay('20261126');
  receipt = await toolCall('ingest_batch', { batch: batches['20261126'] });
  assert.equal(receipt.replayed, true, '同 batch_id 重放幂等返回原回执');
  assert.equal(countDay('20261126'), before, '重放不产生重复条目');
  await toolCall('ingest_batch', { batch: batches['20261127'] });
  await toolCall('ingest_batch', { batch: batches['20261128'] });
  /* 周报两类 digest（真实生产由 E 组 agent 单独入库） */
  const weeklyItem = (id, day, title) => ({ logical_id: id, kind: 'report', category: 'ai_explainer', title,
    body: '周报正文（fixture ' + day + '）。', topics: ['X 关注圈', '周报'], event_time: day + 'T18:00:00+08:00',
    coverage_note: '采集覆盖 147/182 账号日成功', importance: 2 });
  await toolCall('ingest_batch', { batch: { batch_id: 'x-consensus-20261122-digest', kind: 'twitter', items: [weeklyItem('twitter-consensus-20261122', '2026-11-22', 'X 关注圈共识差 11-22')] } });
  await toolCall('ingest_batch', { batch: { batch_id: 'x-consensus-20261115-digest', kind: 'twitter', items: [weeklyItem('twitter-consensus-20261115', '2026-11-15', 'X 关注圈共识差 11-15')] } });
  await toolCall('ingest_batch', { batch: { batch_id: 'x-weekly-20261108-digest', kind: 'twitter', items: [weeklyItem('twitter-weekly-20261108', '2026-11-08', 'X 关注圈周报（旧）11-08')] } });

  /* ---- 三类查询 ---- */
  const reports = (await toolCall('list_updates', { topic: 'x-daily', kind: 'report', limit: 30 })).messages;
  assert.deepEqual(reports.map(m => m.logical_id).sort(),
    ['x-daily-20261126', 'x-daily-20261127', 'x-daily-20261128'], '日报告按 topic+kind 取回');
  const day1 = (await toolCall('list_updates', { prefix: 'x-daily-20261126', limit: 80 })).messages;
  assert.equal(day1.length, 7, '当天恰好 7 条：health + 2 观点 + 3 原帖 + 报告');
  assert.ok(day1.every(m => m.logical_id.startsWith('x-daily-20261126')), 'prefix 不混入其它日期');
  assert.equal(day1.filter(m => m.kind === 'health').length, 1);
  assert.equal(day1.filter(m => m.kind === 'report').length, 1);
  assert.equal(day1.filter(m => m.kind === 'opinion' && m.category === 'ai_explainer').length, 2);
  assert.equal(day1.filter(m => m.topics.includes('x-voice')).length, 3);
  const day2 = (await toolCall('list_updates', { prefix: 'x-daily-20261127', limit: 80 })).messages;
  assert.equal(day2.length, 7);
  assert.ok(day2.every(m => m.logical_id.startsWith('x-daily-20261127')));

  /* ---- 真实 desk-workspace.js：vm 沙箱，假后台直连真实 list_updates ---- */
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const elements = new Map();
  const element = sel => {
    if (!elements.has(sel)) elements.set(sel, { innerHTML: '', textContent: '', value: '', disabled: false, listeners: {}, addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); } });
    return elements.get(sel);
  };
  const pageContext = {
    console, Date, Math, JSON, Map, Set, Promise, Object, Array, Number, String, Boolean, Error, Intl, FormData,
    setTimeout, clearTimeout, confirm: () => true,
    document: { querySelector: element, querySelectorAll: () => [] }, $: element,
    esc, fmtDate: d => typeof d === 'string' ? d.slice(0, 10) : '—', shortDate: d => typeof d === 'string' ? d.slice(5, 10) : '',
    pct: v => typeof v === 'number' ? v.toFixed(2) + '%' : '—', slotCard: s => `<div class="slot">${String(s.title)}</div>`,
    DEC_STATUS_CN: { decided: '已决定', placed: '已下单', filled: '已成交', revoked: '已撤销', expired: '已过期' },
    state: { route: 'opinions', notes: [], noteSel: null, context: { slots: [] }, series: {} },
    render: () => {}, navigate: async () => {}, loadNotes: async () => {},
    request: async (action, payload) => {
      if (action === 'messages') return toolCall('list_updates', (payload || {}).query || {}); /* list_updates 结果本身就是 {messages} */
      throw new Error('e2e 假后台不支持：' + action);
    }
  };
  vm.createContext(pageContext);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'desk-workspace.js'), 'utf8'), pageContext);
  const run = (expr, ...args) => vm.runInContext(`(${expr})(${args.map(a => JSON.stringify(a)).join(',')})`, pageContext);
  const set = (expr, value) => vm.runInContext(`${expr} = ${JSON.stringify(value)}`, pageContext);
  const get = expr => vm.runInContext(expr, pageContext);

  /* 日报告列表 → 日期 chips */
  set('workspace.tab', 'daily');
  await run('loadOpinions');
  assert.deepEqual([...get('workspace.opinionDays')].sort(), ['20261126', '20261127', '20261128'], '日报告 logical_id 映射出日期列表');

  /* 26 日：观点卡解析（真实 build 行格式） */
  await run('loadOpinionDay', '20261126');
  const vpItem = get('workspace.opinionItems').find(m => m.logical_id === 'x-daily-20261126-valuation');
  const v = run('parseViewpoint', vpItem);
  assert.equal(v.parsed, true, '真实 build 格式可被页面解析');
  assert.equal(v.label, '估值是否透支');
  assert.equal(v.summary, 'alpha 与 beta 在估值上正面冲突。');
  assert.equal(v.participants, 2, '参与人数按独立作者');
  sameStructure({ ...v.counts }, { bull: 1, bear: 1, mixed: 0, unknown: 0 });
  sameStructure(v.claims[0], { author: 'alpha_test', stance: 'bull', likes: 120, text: 'alpha 认为缺口被低估', url: 'https://x.com/alpha_test/status/1101' });
  assert.equal(v.claims[1].likes, 60);

  set('workspace.tab', 'daily');
  const daily = run('renderOpinions');
  assert.match(daily, /<h3>共性观点<\/h3><small>1<\/small>/, 'bull/bear 进共性');
  assert.match(daily, /<h3>分歧点<\/h3><small>1<\/small>/, 'mixed 进分歧');
  assert.ok(daily.indexOf('<h3>共性观点') < daily.indexOf('电力需求缺口') && daily.indexOf('电力需求缺口') < daily.indexOf('<h3>分歧点')
    && daily.indexOf('<h3>分歧点') < daily.indexOf('估值是否透支'), '共性在前、分歧在后，卡片归位');
  assert.match(daily, /<b>alpha_test<\/b> <small>♡ 120<\/small>/);
  assert.match(daily, /href="https:\/\/x\.com\/alpha_test\/status\/1101"[^>]*>原帖 ↗<\/a>/);
  assert.match(daily, /2 位作者 · 偏多 1 \/ 偏空 1 \/ 混合 0/);
  assert.match(daily, /2\/3 账号成功/, '健康条目标题给出采集覆盖');
  assert.match(daily, /冒烟用日摘要：电力与估值两条线/, '当日摘要渲染');

  /* 热门原声：点赞降序 */
  set('workspace.tab', 'voices');
  const voices = run('renderOpinions');
  assert.equal((voices.match(/class="voice"/g) || []).length, 3);
  const at = s => voices.indexOf(s);
  assert.ok(at('♡ 120 赞') >= 0 && at('♡ 120 赞') < at('♡ 60 赞') && at('♡ 60 赞') < at('♡ 45 赞'), '原帖按点赞降序');

  /* 侧栏 */
  const side = run('opinionSideHTML');
  assert.match(side, /<h4>共性观点<\/h4>/);
  assert.match(side, /<h4>分歧点<\/h4>/);
  assert.match(side, /♡ 120 赞/, '侧栏取点赞前 2');

  /* 27 日切换：prefix 只取当天 */
  set('workspace.tab', 'daily');
  await run('loadOpinionDay', '20261127');
  const daily2 = run('renderOpinions');
  assert.match(daily2, /<h3>共性观点<\/h3><small>2<\/small>/);
  assert.match(daily2, /<h3>分歧点<\/h3><small>0<\/small>/, '没有 mixed 就不出分歧卡');
  assert.match(daily2, /<b>delta_test<\/b> <small>♡ 200<\/small>/, '27 日观点卡带每条论点点赞');
  assert.match(daily2, /2\/2 账号成功/);

  /* 周报：两类前缀合并 + 时间倒序 */
  set('workspace.tab', 'weekly');
  await run('loadOpinions');
  sameStructure(get('workspace.weekly').map(m => m.logical_id),
    ['twitter-consensus-20261122', 'twitter-consensus-20261115', 'twitter-weekly-20261108'], '两类周报按时间倒序合并');
  const weeklyHTML = run('renderOpinions');
  assert.match(weeklyHTML, /X 关注圈共识差 11-22/);
  assert.ok(weeklyHTML.indexOf('11-22') < weeklyHTML.indexOf('11-15') && weeklyHTML.indexOf('11-15') < weeklyHTML.indexOf('11-08'));
  const consensusRows = (await toolCall('list_updates', { kind: 'report', prefix: 'twitter-consensus-', limit: 20 })).messages;
  const weeklyRows = (await toolCall('list_updates', { kind: 'report', prefix: 'twitter-weekly-', limit: 20 })).messages;
  assert.equal(consensusRows.length, 2);
  assert.equal(weeklyRows.length, 1);

  /* 缺点赞数据的一天：原帖不进热门，且有文字说明 */
  const day3 = (await toolCall('list_updates', { prefix: 'x-daily-20261128', limit: 80 })).messages;
  assert.equal(day3.filter(m => m.topics.includes('x-voice')).length, 0, '缺点赞不产原帖条目');
  assert.match(day3.find(m => m.kind === 'report').coverage_note, /缺点赞数据/);
  await run('loadOpinionDay', '20261128');
  set('workspace.tab', 'voices');
  assert.match(run('renderOpinions'), /这一天的原帖缺点赞数据，没有选高赞代表。/);

  console.log('PASS: build 产物规则（batch_id/logical_id/voice 降序/缺点赞不出）、入库幂等、prefix 恰好当天 7 条、观点卡解析（摘要/参与/牛熊混合/作者/点赞/链接）、共性只收 bull/bear 分歧只收 mixed、周报两类前缀时间倒序、缺点赞日有文字说明');
  fs.rmSync(tmp, { recursive: true, force: true });
})().catch(e => { console.error('FAIL:', e && e.message); console.error(e && e.stack); process.exit(1); });
