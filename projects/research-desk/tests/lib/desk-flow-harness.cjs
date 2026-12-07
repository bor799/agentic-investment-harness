'use strict';
/* desk-flow-harness.cjs — 策略库接线测试共享宿主。
 * 与 tests/main-harness.test.cjs 同法：vm 跑真实 main.js + node:sqlite 假 Library + FakeBC 页面通道。
 * 供 tests/desk-strategy-flow.test.cjs 与 ui-test/*.cjs 共用；注入 DeskStrategy / DeskSeeds 全局，
 * cindy.node.request 由调用方提供（假节点或真实 backtest.cjs 代理）。 */
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const PLUGIN_ROOT = path.join(__dirname, '..', '..');

function execOne(db, sql, params) {
  const first = sql.trimStart().split(/\s+/)[0].toUpperCase();
  if (first === 'SELECT' || first === 'WITH') return { rows: db.prepare(sql).all(...(params || [])) };
  const info = db.prepare(sql).run(...(params || []));
  return { changes: info.changes };
}

function buildFakeLibrary(db, onOp) {
  return async req => {
    if (onOp) onOp(req);
    switch (req.op) {
      case 'open': case 'status': case 'db.open': return { ok: true };
      case 'db.migrate': {
        const current = db.prepare('PRAGMA user_version').get().user_version;
        for (const step of req.steps) {
          if (step.toVersion <= current) continue;
          for (const sql of step.sql) db.exec(sql);
          db.exec(`PRAGMA user_version = ${Number(step.toVersion)}`);
        }
        return { ok: true };
      }
      case 'db.exec': return { ok: true, ...execOne(db, req.sql, req.params) };
      case 'db.batch': {
        db.exec('BEGIN');
        try { for (const s of req.statements) db.prepare(s.sql).run(...(s.params || [])); db.exec('COMMIT'); return { ok: true }; }
        catch (e) { db.exec('ROLLBACK'); return { ok: false, message: e.message }; }
      }
      default: return { ok: false, errorCode: 'UNSUPPORTED', message: 'fake: ' + req.op };
    }
  };
}

/* 建一个宿主实例：同一 db 可建多个实例（测二次 boot 不重播种）。
 * nodeRequest({method, params, timeoutMs}) → {ok, result?, message?}，由调用方决定真假。
 * onOp(req) 可选：观测 Library 调用流（诊断用）。 */
function createFlowHarness({ db, nodeRequest, frozenNow, onOp }) {
  const posted = [];
  const bcInstances = [];
  class FakeBC { constructor() { this.onmessage = null; bcInstances.push(this); } postMessage(m) { posted.push(m); } }
  const sentResults = [];
  let hostHandler = null;
  const fakeDocument = {
    head: { append(el) { queueMicrotask(() => el.onload && el.onload()); } },
    createElement: () => ({ src: '', onload: null, onerror: null })
  };
  const FROZEN = frozenNow || Date.UTC(2026, 10, 29, 8, 0, 0);
  class FrozenDate extends Date {
    constructor(...args) { super(...(args.length ? args : [FROZEN])); }
    static now() { return FROZEN; }
  }
  const fakeCindy = {
    library: buildFakeLibrary(db, onOp),
    fetch: async url => { if (url === '/kv') return { ok: true, json: async () => ({}) }; return { ok: false }; },
    node: { request: nodeRequest },
    tasks: { list: async () => [] },
    send: async m => { sentResults.push(m); },
    onHostMessage: fn => { hostHandler = fn; }
  };
  /* desk-seeds.js 已补 module.exports（Lead 修）：require 直接返回种子对象。
   * DeskCore 是 Node 侧 require 的对象：其 nowISO 闭包落在 Node 时域（用真实时钟），
   * vm 的 FrozenDate 管不到它 → 克隆一份并把 nowISO 换成冻结时钟，
   * 否则 created_at/started_at/run id 种子逐次生成都会漂移，fixtures 无法复现。 */
  const DeskCoreFrozen = Object.assign({}, require(path.join(PLUGIN_ROOT, 'desk-core.js')), { nowISO: () => new FrozenDate().toISOString() });
  const context = {
    console, Date: FrozenDate, Math, JSON, Map, Set, Promise, Object, Array, Number, String, Boolean, Error,
    TextEncoder, crypto, queueMicrotask, setTimeout, clearTimeout,
    document: fakeDocument, BroadcastChannel: FakeBC,
    DeskMarket: require(path.join(PLUGIN_ROOT, 'market.js')),
    DeskCore: DeskCoreFrozen,
    DeskStrategy: require(path.join(PLUGIN_ROOT, 'desk-strategy.js')),
    DeskSeeds: require(path.join(PLUGIN_ROOT, 'desk-seeds.js')),
    fetch: fakeCindy.fetch,
    cindy: fakeCindy
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(PLUGIN_ROOT, 'main.js'), 'utf8'), context);

  const sleep = ms => new Promise(r => setTimeout(r, ms));

  /* 页面通道请求：驱动真实 channel.onmessage，轮询 desk-response */
  async function pageRequest(action, payload) {
    const id = 'p' + posted.length + 1 + '-' + Math.random().toString(36).slice(2, 8);
    const bc = bcInstances.at(-1);
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const timer = setInterval(() => {
        const hit = posted.find(m => m.type === 'desk-response' && m.id === id);
        if (hit) { clearInterval(timer); hit.ok ? resolve(hit.result) : reject(new Error(hit.error)); }
        else if (Date.now() - started > 30000) { clearInterval(timer); reject(new Error(action + ' 页面请求超时')); }
      }, 5);
      bc.onmessage({ data: { type: 'desk-request', id, action, ...(payload || {}) } });
    });
  }

  /* 工具面请求（strategy_backtest / list_strategies 等） */
  async function toolCall(tool, args, { raw = false } = {}) {
    const callId = 'c' + (sentResults.length + 1);
    await hostHandler({ type: 'tool-call', tool, args, callId });
    const r = sentResults.find(m => m.callId === callId);
    if (!r) throw new Error(tool + ' 未交卷');
    if (!r.ok) throw new Error(r.message);
    if (!raw && r.result && r.result.ok === false) throw Object.assign(new Error(r.result.message), { errorCode: r.result.errorCode });
    return r.result;
  }

  /* 等 boot 完成（种子写入完成或已有 meta 跳过）：轮询到 strategies 表可用 */
  async function waitBoot(expectedStrategies) {
    const started = Date.now();
    for (;;) {
      try {
        const rows = db.prepare('SELECT COUNT(*) AS c FROM strategies').get();
        if (rows && (expectedStrategies == null || rows.c >= expectedStrategies)) return rows.c;
        if (expectedStrategies == null && rows) return rows.c;
      } catch (_) { /* 表还没建 */ }
      if (Date.now() - started > 15000) throw new Error('boot 超时：种子策略未就绪');
      await sleep(20);
    }
  }

  return { pageRequest, toolCall, posted, sentResults, db, sleep, waitBoot };
}

/* 真实回测节点的进程内代理：绕过 stdio，直接调 node/backtest.cjs 处理器。
 * 调用方可通过返回 {__fail:true} 的开关控制故障注入。 */
function createBacktestNodeProxy({ shouldFail } = {}) {
  process.env.DESK_NODE_TEST = '1';
  const BT = require(path.join(PLUGIN_ROOT, 'node', 'backtest.cjs'));
  return async req => {
    if (shouldFail && shouldFail()) throw new Error('回测节点不可用（注入故障）');
    try {
      if (req.method === 'backtest.ping') return { ok: true, result: await BT.ping() };
      if (req.method === 'backtest.daily') return { ok: true, result: await BT.runDaily(req.params) };
      if (req.method === 'backtest.wf') return { ok: true, result: await BT.runWf(req.params) };
      return { ok: false, message: 'harness 节点未知方法：' + req.method };
    } catch (e) {
      return { ok: false, message: String(e && e.message || e) };
    }
  };
}

/* 往假库里种 SPY/JNK 日线观测 */
function seedObservations(db, spyPairs, jnkPairs) {
  const ins = db.prepare('INSERT INTO observations (series_key, date, value) VALUES (?,?,?)');
  db.exec('DELETE FROM observations WHERE series_key IN (\'SPY\',\'JNK\')');
  for (const [d, v] of spyPairs) ins.run('SPY', d, v);
  for (const [d, v] of jnkPairs) ins.run('JNK', d, v);
}

/* 生成「真实形状」的确定性日线：几何随机游走 + 一段 JNK 信用利差走扩再收敛。
 * mulberry32 种子随机，固定 seed 输出固定 —— 供 fixtures 与回归共用。 */
function realisticSeries({ days = 320, seed = 20261129, endDate = '2026-11-27' } = {}) {
  const dates = [];
  const d = new Date(endDate + 'T00:00:00Z');
  while (dates.length < days) {
    const day = d.getUTCDay();
    if (day !== 0 && day !== 6) dates.unshift(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() - 1);
  }
  let s = seed >>> 0;
  const rand = () => { s |= 0; s = s + 0x6D2B79F5 | 0; let t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  const gauss = () => (rand() + rand() + rand() + rand() - 2) * 1.2;
  let spy = 640, jnk = 96.5;
  const spyPairs = [], jnkPairs = [];
  const dipStart = Math.floor(days * 0.45), dipEnd = Math.floor(days * 0.62);
  for (let i = 0; i < days; i++) {
    const inDip = i >= dipStart && i <= dipEnd;
    const spyShock = inDip && (i - dipStart) < Math.floor((dipEnd - dipStart) * 0.4) ? -0.006 : 0;
    const spyRet = 0.0004 + gauss() * 0.008 + spyShock;                 // 日波动 ≈1%
    const jnkRet = 0.0002 + gauss() * 0.003 + (inDip ? -0.0025 : 0) + spyShock * 0.35;  // 信用波动 ≈0.3%，跟跌但少
    spy *= 1 + spyRet;
    jnk *= 1 + jnkRet;
    spyPairs.push([dates[i], Number(spy.toFixed(6))]);
    jnkPairs.push([dates[i], Number(jnk.toFixed(6))]);
  }
  return { dates, spyPairs, jnkPairs };
}

module.exports = { createFlowHarness, createBacktestNodeProxy, seedObservations, realisticSeries, PLUGIN_ROOT };
