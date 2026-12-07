'use strict';
/* nightly-sync.test.cjs — nightly_sync 工具：vm 跑真实 main.js，cindy.node.request 脚本化。
 * 覆盖：宏观序列入库并回读一致、到期扫描入库、同日重放幂等、新增到期被点名、
 * 取数失败时如实记 problems 且不动已入库数据。全程无网络。 */
process.env.DESK_NODE_TEST = '1';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createFlowHarness } = require('./lib/desk-flow-harness.cjs');

const SERIES = [
  { key: 'DGS10', label: '美债 10 年名义利率', provider: 'FRED', unit: '%', observations: [{ date: '2026-11-25', value: 4.2 }, { date: '2026-11-27', value: 4.3 }] },
  { key: 'VIX', label: 'VIX', provider: 'CBOE', unit: '点', observations: [{ date: '2026-11-27', value: 15.5 }] },
];
const scan = expired => ({ ok: true, result: { expired, due_for_review: expired, missing_time_fields: [], inconsistent: [] } });

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-night-'));
  const db = new DatabaseSync(path.join(tmp, 'desk.sqlite'));
  let files = { date: '2026-11-29', macro: { ok: true, fetched_at: '2026-11-29T00:00:00Z', series: SERIES, errors: [] }, expiry: scan(['A', 'B']) };
  const harness = createFlowHarness({ db, nodeRequest: async req => {
    if (req.method === 'ping') return { ok: true, result: { pong: true } };
    if (req.method === 'market.indices') return { ok: true, result: { indices: [], macro: [], errors: [] } };
    if (req.method === 'night.files') return files ? { ok: true, result: files } : { ok: false, message: '节点不可用' };
    return { ok: false, message: '行情源不可用（测试环境无网络）' };
  } });
  await harness.waitBoot();

  /* a) 首轮：两步入库、回读一致；行情在无网络下降级被如实记下 */
  const r1 = await harness.toolCall('nightly_sync', {}, { raw: true });
  assert.equal(r1.date, '2026-11-29');
  assert.deepEqual({ ...r1.macro }, { series: 2, replayed: false, verified: true });  // vm 跨域对象先展开再比
  assert.equal(r1.expiry.added.length, 0);
  assert.ok(r1.problems.some(p => p.startsWith('行情刷新降级')), '行情失败如实进 problems');
  assert.equal(db.prepare("SELECT latest_date, latest_value FROM series WHERE key='DGS10'").get().latest_value, 4.3);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM observations WHERE series_key='VIX'").get().c, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM messages WHERE logical_id='expiry-20261129'").get().c, 1);
  assert.match(db.prepare("SELECT title FROM messages WHERE logical_id='expiry-20261129'").get().title, /expired 2 \/ due 2 .*无历史对比/);

  /* b) 同日重放：幂等，不产生新版本 */
  const r2 = await harness.toolCall('nightly_sync', {}, { raw: true });
  assert.equal(r2.macro.replayed, true);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM messages WHERE logical_id='expiry-20261129'").get().c, 1);

  /* c) 换一天出现新增到期：点名并要求提醒 */
  files = { date: '2026-11-30', macro: { ok: true, fetched_at: '2026-11-30T00:00:00Z', series: SERIES, errors: [] }, expiry: scan(['A', 'B', 'C']) };
  const frozen = Date.UTC(2026, 10, 30, 8);
  const r3 = await (async () => { const h = createFlowHarness({ db, frozenNow: frozen, nodeRequest: async req => req.method === 'night.files' ? { ok: true, result: files } : req.method === 'ping' ? { ok: true, result: {} } : { ok: true, result: { indices: [], macro: [], errors: [] } } }); await h.waitBoot(); return h.toolCall('nightly_sync', {}, { raw: true }); })();
  assert.deepEqual([...r3.expiry.added], ['C']);
  assert.match(r3.message, /新增到期 1 项：C/);

  /* d) 取数失败：两步都记 problems，已入库数据原样保留 */
  files = null;
  const r4 = await harness.toolCall('nightly_sync', {}, { raw: true });
  assert.equal(r4.ok, false);
  assert.ok(r4.problems.some(p => p.startsWith('宏观采集失败')) && r4.problems.some(p => p.startsWith('到期扫描失败')));
  assert.equal(db.prepare("SELECT latest_value FROM series WHERE key='DGS10'").get().latest_value, 4.3);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM messages WHERE logical_id='expiry-20261129'").get().c, 1);

  console.log('nightly-sync.test.cjs PASS');
})().catch(e => { console.error('FAIL', e); process.exit(1); });
