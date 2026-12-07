'use strict';
/* Murphy Research Desk 电子脑 v2
 * 职责：Library 持久层（desk.sqlite）、批次入库与回执、消息/日记/验证/任务查询、
 * 决定卡（六档动作、只追加事件日志、预算与纪律检查、每日待办）、
 * 行情采集（Alpaca SIP 增量日线，10 日重叠修订、口径变化整段重取；CBOE 指数 + FRED 宏观；
 * 默认不使用 Yahoo 兜底，缺项如实保留）、页面通道。
 * 红线：不自动改投资规则与仓位；AI 草稿不覆盖用户原文；回执以持久化为准；
 * 决定卡只记录、提醒、计算、评分，不产生买卖建议，不阻止任何保存。
 */
const ready = new Promise((resolve, reject) => {
  const files = ['market.js', 'desk-core.js', 'desk-journal.js', 'desk-strategy.js', 'desk-seeds.js'];
  let pending = files.length;
  const done = () => { if (--pending === 0) resolve(); };
  for (const src of files) {
    const script = document.createElement('script');
    script.src = src;
    script.onload = done;
    script.onerror = () => reject(new Error('模块加载失败：' + src));
    document.head.append(script);
  }
});
const channel = new BroadcastChannel('murphy-research-desk-v2');
const DB_PATH = 'desk.sqlite';
/* 恢复标记（仅本机 /kv，缺省不存在）：deskDbPath 可把本插件的库指向同目录下的独立副本文件
 * （如 desk-restored-<ts>.sqlite），用于库损坏后的受控恢复——旧 desk.sqlite/WAL/SHM 原样保留，
 * 删除 kv 键即回退默认路径，完全可逆。只接受同目录相对单文件名，拒绝任何路径分隔符。 */
const DB_PATH_RE = /^[A-Za-z0-9._-]{1,64}\.sqlite$/;
let DB_PATH_ACTIVE = DB_PATH;
async function resolveDbPath() {
  try {
    const kv = await (await fetch('/kv')).json();
    DB_PATH_ACTIVE = (kv && typeof kv.deskDbPath === 'string' && DB_PATH_RE.test(kv.deskDbPath)) ? kv.deskDbPath : DB_PATH;
  } catch (_) { DB_PATH_ACTIVE = DB_PATH; }
  return DB_PATH_ACTIVE;
}
/* KV 写入必须「读-合-写」：/kv 是整个对象的 last-write-wins 覆盖（POST/PUT 等价、无字段级合并）。
 * 曾经只写 {snapshot}，把恢复标记 deskDbPath 等其它键整键抹掉，导致默认库（损坏原件）被再次打开、
 * 13 个槽位全空（2026-12-05~06 反复复发的事故根因）。此后所有 kv 写入一律走这里。 */
async function kvMergePut(patch) {
  let kv = {};
  try {
    const raw = await (await fetch('/kv')).json();
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) kv = raw;
  } catch (_) {}
  const merged = { ...kv, ...patch };
  const body = JSON.stringify(merged);
  if (new TextEncoder().encode(body).length > 64000) throw new Error('KV 超限（既有键：' + Object.keys(kv).join(', ') + '）');
  const r = await fetch('/kv', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return merged;
}
const C = () => globalThis.DeskCore;
const M = () => globalThis.DeskMarket;

let booted = null;          // boot promise
let dbReady = false;
let dbDisabledReason = null;
let snapshot = null;        // 行情快照（KV 缓存 + 内存）
let inFlight = null;
const replies = new Map();  // 页面请求去重
const nodeDiag = { lastStatus: null, lastStatusAt: null, ping: null };

/* ---------------- Library DB 层 ---------------- */
async function lib(req) { return cindy.library(req); }
function rowsOf(reply) {
  if (!reply || reply.ok === false) return [];
  if (Array.isArray(reply)) return reply;
  for (const key of ['rows', 'results', 'data', 'statements']) if (Array.isArray(reply[key])) return reply[key];
  const vals = Object.values(reply).filter(Array.isArray);
  if (vals.length === 1) return vals[0];
  return [];
}
async function dbExec(sql, params) {
  const r = await lib({ op: 'db.exec', dbPath: DB_PATH_ACTIVE, sql, params: params || [] });
  if (!r || r.ok === false) throw new Error((r && (r.message || r.errorCode)) || 'db.exec 失败');
  return r;
}
async function dbBatch(statements) {
  const r = await lib({ op: 'db.batch', dbPath: DB_PATH_ACTIVE, statements });
  if (!r || r.ok === false) throw new Error((r && (r.message || r.errorCode)) || 'db.batch 失败');
  return r;
}
async function dbSelect(sql, params) { return rowsOf(await dbExec(sql, params)); }

/* 打开序列重试：热更新/宿主桥重置窗口内 open/db.open/migrate 可能瞬断。
 * 之前 boot 有两个问题：① 各步只看异常不看结构化回执——宿主库桥以 ok:false 回执表达失败时，
 * 真正的第一个失败被掩盖到后面的 db.batch；② 一次性失败被永久缓存在 booted promise 里，
 * 热更新撞上瞬断就永远不可写。现在：每步检查结构化回执（失败带步骤名，看见第一个失败）、
 * 带退避重试；成功清 dbDisabledReason；最终失败在本次 Promise 完成路径上重置 booted
 * （防并发重入），下次工具调用重新走完整 boot；不做空库冒充恢复。 */
const BOOT_OPEN_ATTEMPTS = 3;
const BOOT_RETRY_DELAY_MS = 1200;
async function bootStep(name, req) {
  const r = await lib(req);
  if (!r || r.ok === false) throw new Error(`${name}: ${(r && (r.message || r.errorCode)) || '宿主回执缺失'}`);
  return r;
}
async function bootSequence() {
  await ready;
  await resolveDbPath();   /* 每次打开序列前解析恢复标记（kv.deskDbPath），缺省回退默认路径 */
  let lastError = null;
  let selfHealTried = false;
  for (let attempt = 1; attempt <= BOOT_OPEN_ATTEMPTS; attempt++) {
    try {
      await bootStep('open', { op: 'open' });
      await bootStep('db.open', { op: 'db.open', dbPath: DB_PATH_ACTIVE });
      await bootStep('db.migrate', { op: 'db.migrate', dbPath: DB_PATH_ACTIVE, targetVersion: C().DB_VERSION, steps: C().MIGRATIONS });
      const featureSchema = typeof DeskJournal !== 'undefined' && Array.isArray(DeskJournal.schema) ? DeskJournal.schema : [];
      if (featureSchema.length) await dbBatch(featureSchema.map(sql => ({ sql, params: [] })));
      const existing = await dbSelect('SELECT value FROM meta WHERE key = ?', ['pool_version']);
      if (!existing.length) await dbBatch([{ sql: 'INSERT INTO meta (key, value) VALUES (?, ?)', params: ['pool_version', C().POOL.version] }]);
      dbReady = true;
      break;
    } catch (e) {
      dbReady = false;
      lastError = e;
      /* 库损坏自愈（每轮一次）：默认路径报 malformed 时，探测同目录 desk-*.sqlite 独立副本，
       * 把第一个通过 db.check 的写入恢复标记后立即重连；损坏原件原样保留，restore_marker use:null 可回退。 */
      if (!selfHealTried && DB_PATH_ACTIVE === DB_PATH && /malformed|corrupt|disk image/i.test(String((e && e.message) || e))) {
        selfHealTried = true;
        if (await selfHealDbPath()) continue;
      }
      if (attempt < BOOT_OPEN_ATTEMPTS) {
        await new Promise(resolve => setTimeout(resolve, BOOT_RETRY_DELAY_MS * attempt));
        continue;
      }
      dbDisabledReason = '持久库不可用：' + (e && e.message ? e.message : String(e)) + '。行情仍可看，日记与消息不可写；不做空库冒充恢复。'
        + (selfHealNote ? '（自愈未成功：' + selfHealNote + '）' : '');
    }
  }
  if (dbReady) dbDisabledReason = null;   /* 自愈成功后清掉上次失败原因，页面不再显示旧故障 */
  /* 每周滚动备份（≤6 天一次）：宿主在 .cindy-library/backups/ 留快照，库再损坏时始终有近期副本可回。 */
  if (dbReady) {
    (async () => {
      try {
        const rows = await dbSelect('SELECT value FROM meta WHERE key = ?', ['last_db_backup_at']);
        const last = rows.length ? Date.parse(rows[0].value) : 0;
        if (!Number.isFinite(last) || Date.now() - last > 6 * 86400000) {
          const r = await lib({ op: 'db.backup', dbPath: DB_PATH_ACTIVE, label: 'weekly' });
          if (r && r.ok !== false) {
            await dbBatch([{ sql: 'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', params: ['last_db_backup_at', new Date().toISOString()] }]);
          }
        }
      } catch (_) { /* 备份失败不阻断启动 */ }
    })();
  }
  /* 策略库第一次为空时，写入 Murphy 确认的首批策略（desk-seeds.js）。strategy.save 按内容去重，
   * 这里的标记只是省掉每次启动的扫描。写入失败不阻断启动（持久库照常可用），下次启动再试。 */
  if (dbReady && typeof DeskSeeds !== 'undefined' && Array.isArray(DeskSeeds.strategies) && DeskSeeds.strategies.length &&
      typeof DeskStrategy !== 'undefined' && typeof DeskStrategy.handle === 'function') {
    try {
      if (!(await dbSelect('SELECT value FROM meta WHERE key = ?', ['strategy_seeds_version'])).length) {
        await DeskStrategy.handle(featureContext(), 'strategy.list', {});   /* 顺带建好策略库的表 */
        const count = await dbSelect('SELECT COUNT(*) AS c FROM strategies', []);
        if (!(count[0] && count[0].c)) {
          for (const spec of DeskSeeds.strategies) {
            const r = await DeskStrategy.handle(featureContext(), 'strategy.save', { ...spec, origin: 'user' });
            if (!r || r.ok === false) throw new Error((r && r.message) || ('策略种子写入失败：' + spec.id));
          }
        }
        await dbBatch([{ sql: 'INSERT INTO meta (key, value) VALUES (?, ?)', params: ['strategy_seeds_version', String(DeskSeeds.version || '')] }]);
      }
    } catch (e) { console.warn('[research-desk] 策略种子未写入，下次启动重试：', e && e.message); }
  }
  try { const kv = await (await fetch('/kv')).json(); if (kv?.snapshot?.quotes) snapshot = kv.snapshot; } catch (_) {}
  return { dbReady, dbDisabledReason };
}
async function boot() {
  if (booted) return booted;
  booted = (async () => {
    const result = await bootSequence();
    /* 失败时重置放在本次 Promise 完成路径上：并发调用方共享同一结果，之后新调用重新 boot。 */
    if (!dbReady) booted = null;
    return result;
  })();
  return booted;
}

/* ---------------- 库恢复维护（仅本机，不依赖持久库可用） ----------------
 * restore_marker：status 查询当前库路径与恢复标记；use:<文件名> 切换到同目录独立副本
 * （严格单文件名校验；旧 desk.sqlite/WAL/SHM 原样保留）；use:null 清除标记回退默认。
 * 全程走主机代管的 /kv（保留路径，持久库不可用时仍可用），删除标记即完全回退。 */
async function restoreMarker(input) {
  const raw = await (await fetch('/kv')).json();
  const kv = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const use = input ? input.use : undefined;
  const release = (marker, note) => {
    booted = null; dbReady = false; dbDisabledReason = null; DB_PATH_ACTIVE = DB_PATH;
    return { ok: true, marker, note };
  };
  if (use === null) {
    const { deskDbPath, ...rest } = kv;
    await fetch('/kv', { method: 'PUT', body: JSON.stringify(rest) });
    return release(null, '已清除恢复标记；下一次工具调用回退默认 desk.sqlite（原文件原样保留）。');
  }
  if (typeof use === 'string') {
    if (!DB_PATH_RE.test(use)) {
      return { ok: false, errorCode: 'BAD_PATH', message: '只接受同目录相对单文件名（A-Za-z0-9._-，≤64 字符，.sqlite 结尾）；拒绝任何路径分隔符。' };
    }
    await fetch('/kv', { method: 'PUT', body: JSON.stringify({ ...kv, deskDbPath: use }) });
    return release(use, `已写入恢复标记 ${use}；下一次工具调用将打开该独立库（候选库须已通过 integrity 校验；旧 desk.sqlite/WAL/SHM 原样保留）。`);
  }
  return { ok: true, db_ready: dbReady, db_note: dbDisabledReason, active_path: DB_PATH_ACTIVE, marker: kv.deskDbPath ?? null, self_heal_note: selfHealNote };
}

/* ---------------- 库损坏自愈（只切换指针，不改任何文件） ---------------- */
let selfHealNote = null;
async function candidateDbPaths() {
  const found = [];
  try {
    const r = await lib({ op: 'list', path: '' });
    if (r && r.ok !== false && Array.isArray(r.entries)) {
      for (const en of r.entries) {
        if (en && typeof en.path === 'string' && /^desk-[A-Za-z0-9._-]+\.sqlite$/.test(en.path)) {
          found.push({ path: en.path, mtime: en.mtime || en.mtimeMs || '' });
        }
      }
    }
  } catch (_) {}
  if (!found.some(e => e.path === 'desk-restored-20261205.sqlite')) found.push({ path: 'desk-restored-20261205.sqlite', mtime: '' });
  found.sort((a, b) => (Date.parse(b.mtime) || 0) - (Date.parse(a.mtime) || 0));
  return found.map(e => e.path);
}
async function selfHealDbPath() {
  for (const cand of await candidateDbPaths()) {
    if (cand === DB_PATH) continue;
    try {
      /* 宿主的 db.check 只作用于已打开的库（未 open 会回 DB_NOT_OPEN），先打开再体检 */
      const open = await lib({ op: 'db.open', dbPath: cand });
      if (!open || open.ok === false) continue;
      const chk = await lib({ op: 'db.check', dbPath: cand });
      if (chk && chk.ok !== false && chk.healthy === true) {
        await kvMergePut({ deskDbPath: cand });
        DB_PATH_ACTIVE = cand;
        selfHealNote = null;
        return true;
      }
    } catch (_) {}
  }
  selfHealNote = '探测了同目录 desk-*.sqlite 副本，但没有一份能通过完整性检查';
  return false;
}

/* ---------------- 序列读取与缓存 ---------------- */
const seriesCache = new Map(); // key → {meta, observations}
const SERIES_TTL = 10 * 60 * 1000;
function parseJsonSafe(text, fallback) { try { return text == null ? fallback : JSON.parse(text); } catch (_) { return fallback; } }
async function getSeriesMap(keys, minPoints) {
  const now = Date.now(), wanted = new Set(keys);
  const result = {};
  const toFetch = [];
  for (const key of keys) {
    const hit = seriesCache.get(key);
    if (hit && now - hit.fetchedAt < SERIES_TTL) result[key] = hit.payload;
    else toFetch.push(key);
  }
  if (toFetch.length && dbReady) {
    const quoted = toFetch.map(k => C().sqlText(k)).join(',');
    const metas = await dbSelect(`SELECT key, label, provider, unit, basis, source_url, latest_date, latest_value, updated_at, status FROM series WHERE key IN (${quoted})`);
    const metaMap = new Map(metas.map(m => [m.key, m]));
    for (const key of toFetch) {
      const meta = metaMap.get(key);
      if (!meta) { seriesCache.set(key, { fetchedAt: now, payload: null }); result[key] = null; continue; }
      const points = await dbSelect(`SELECT date, value FROM observations WHERE series_key = ? ORDER BY date DESC LIMIT ?`, [key, Math.max(minPoints || 800, 30)]);
      const observations = points.reverse();
      const payload = { ...meta, observations };
      seriesCache.set(key, { fetchedAt: now, payload });
      result[key] = payload;
    }
  }
  return result;
}

/* ---------------- 批次入库（幂等 + 版本化） ---------------- */
async function ingestBatch(batch, { replaceKeys } = {}) {
  await boot();
  if (!dbReady) throw new Error(dbDisabledReason || '持久库未就绪');
  const v = C().validateBatch(batch);
  if (!v.ok) return { ok: false, errorCode: 'BATCH_INVALID', message: '批次校验失败：' + v.errors.join('；'), errors: v.errors };
  /* 批次指纹：区分「真重试」（内容一致 → 幂等返回原回执）与「撞号」（同 id 不同内容 → 合并处理，不丢条目）。
   * 背景：并发哨兵轮次曾共用 sentinel-<日期>-<序号> 导致第二个批次被短路静默丢失。 */
  const fingerprint = C().hashString(JSON.stringify({
    kind: batch.kind, window: batch.window || null, data_cutoff: batch.data_cutoff || null,
    items: (batch.items || []).map(i => C().normalizeItem(i, batch)).map(i => i.content_hash).sort(),
    series: (batch.series || []).map(s => s.key + ':' + (s.observations || []).length).sort()
  }));
  const existingBatch = await dbSelect('SELECT * FROM batches WHERE batch_id = ?', [batch.batch_id]);
  if (existingBatch.length) {
    const b = existingBatch[0];
    if (b.fingerprint && b.fingerprint === fingerprint) {
      return { ok: true, batch_id: b.batch_id, replayed: true, written: b.written, duplicates: b.duplicates,
        rejected: parseJsonSafe(b.rejected_json, []), item_count: b.item_count,
        note: '相同 batch_id 且内容一致（真重试），返回原回执；未重复写入。' };
    }
    /* 撞号合并：继续走条目级去重（同 logical_id 同内容计 duplicate，新条目写入），最后更新批次行为本轮回执 */
  }
  const rejected = [];
  const statements = [];
  const now = C().nowISO();
  let written = 0, duplicates = 0, versioned = 0, published_preserved = 0;
  const items = Array.isArray(batch.items) ? batch.items : [];
  for (let i = 0; i < items.length; i++) {
    const check = C().validateItem(items[i], i);
    if (!check.ok) { rejected.push({ index: i, logical_id: items[i] && items[i].logical_id, reasons: check.rejects }); continue; }
    const item = C().normalizeItem(items[i], batch);
    /* 防降级护栏：只看当前最新版本的 calendar，判断来件是否会把已公布实际值降级回纯排期
     * （判定条件见 desk-core downgradesPublishedEntry，data-release 专用窄口径）。
     * 命中就不写新版本，最新版本保持已公布的核对结果；计数只随当次回执与 runs 摘要留痕，
     * 不进 schema。历史版本若已被降级，护栏不负责恢复——恢复走精确补档。 */
    const prior = await dbSelect('SELECT version, content_hash, calendar_json FROM messages WHERE logical_id = ? ORDER BY version DESC LIMIT 1', [item.logical_id]);
    if (C().downgradesPublishedEntry(prior.length ? parseJsonSafe(prior[0].calendar_json, null) : null, item)) { published_preserved++; continue; }
    if (prior.length && prior[0].content_hash === item.content_hash) { duplicates++; continue; }
    const version = prior.length ? prior[0].version + 1 : 1;
    if (prior.length) versioned++;
    statements.push({ sql: `INSERT INTO messages (logical_id, version, content_hash, batch_id, root_source_id, kind, category, title, body, url, author, stance, event_time, published_at, topics_json, symbols_json, importance, actionable, coverage_note, created_at, calendar_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      params: [item.logical_id, version, item.content_hash, batch.batch_id, item.root_source_id, item.kind, item.category, item.title, item.body, item.url, item.author, item.stance, item.event_time, item.published_at, JSON.stringify(item.topics), JSON.stringify(item.symbols), item.importance, item.actionable, item.coverage_note, now, item.calendar ? JSON.stringify(item.calendar) : null] });
    written++;
  }
  /* 序列观测。全量替换（先 DELETE 旧观测再重插，含清除保留窗口以外旧行）只由内部调用
   * 以私有 replaceKeys 授予（refresh 复权重取）；公开 ingest_batch 输入不读取任何 replace
   * 字段，始终行级 upsert——外部带 replace/额外字段不得触发删历史。整组替换语句不得跨
   * db.batch 分块。 */
  const seriesList = Array.isArray(batch.series) ? batch.series : [];
  const replaceSet = replaceKeys instanceof Set ? replaceKeys : new Set(Array.isArray(replaceKeys) ? replaceKeys : []);
  const replaceRanges = [];
  for (let i = 0; i < seriesList.length; i++) {
    const s = seriesList[i];
    const check = C().validateSeries(s, i);
    if (!check.ok) { rejected.push({ index: i, series: s && s.key, reasons: check.rejects }); continue; }
    const obs = s.observations.filter(o => C().isDate(o.date) && C().isFiniteNumber(o.value)).slice(-1200);
    if (!obs.length) { rejected.push({ index: i, series: s.key, reasons: ['无可写入观测'] }); continue; }
    const doReplace = replaceSet.has(s.key);
    const groupStart = statements.length;
    if (doReplace) statements.push({ sql: 'DELETE FROM observations WHERE series_key = ?', params: [s.key] });
    statements.push({ sql: `INSERT INTO series (key, label, provider, unit, basis, source_url, latest_date, latest_value, updated_at, status) VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET label=excluded.label, provider=excluded.provider, unit=excluded.unit, basis=excluded.basis, source_url=excluded.source_url, latest_date=excluded.latest_date, latest_value=excluded.latest_value, updated_at=excluded.updated_at, status=excluded.status`,
      params: [s.key, s.label || s.key, s.provider || null, s.unit || null, s.basis || null, s.source_url || null, obs[obs.length - 1].date, obs[obs.length - 1].value, now, s.status || 'ok'] });
    /* 多行 INSERT：每条语句 ≤80 行观测，控制在宿主 db.batch 200 条语句上限内 */
    for (let i = 0; i < obs.length; i += 80) {
      const slice = obs.slice(i, i + 80);
      const params = [];
      for (const o of slice) params.push(s.key, o.date, o.value);
      statements.push({ sql: `INSERT OR REPLACE INTO observations (series_key, date, value) VALUES ${slice.map(() => '(?,?,?)').join(',')}`, params });
    }
    if (doReplace) replaceRanges.push([groupStart, statements.length]);
    seriesCache.delete(s.key);
    written++;
  }
  /* 来源登记 */
  for (const src of (Array.isArray(batch.sources) ? batch.sources.slice(0, 60) : [])) {
    if (!src || typeof src.root_id !== 'string' || !src.root_id) continue;
    statements.push({ sql: `INSERT INTO sources (root_id, title, url, provider, kind, first_seen, last_seen) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(root_id) DO UPDATE SET title=excluded.title, url=excluded.url, provider=excluded.provider, kind=excluded.kind, last_seen=excluded.last_seen`,
      params: [String(src.root_id).slice(0, 160), C().clampText(src.title, 300), /^https:\/\//.test(src.url || '') ? src.url : null, C().clampText(src.provider, 120), C().clampText(src.kind, 40), now, now] });
  }
  statements.push({ sql: `INSERT OR REPLACE INTO batches (batch_id, job_id, run_id, kind, window_start, window_end, data_cutoff, sources_json, coverage_json, errors_json, received_at, item_count, written, duplicates, rejected_json, fingerprint) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    params: [batch.batch_id, C().clampText(batch.job_id, 128), C().clampText(batch.run_id, 128), batch.kind,
      batch.window && batch.window.start || null, batch.window && batch.window.end || null, batch.data_cutoff || null,
      JSON.stringify((batch.sources || []).slice(0, 60)), JSON.stringify(batch.coverage || null), JSON.stringify(batch.errors || []),
      now, items.length + seriesList.length, written, duplicates, JSON.stringify(rejected), fingerprint] });
  if (batch.run_id) statements.push({ sql: `INSERT OR REPLACE INTO runs (id, task_key, batch_id, started_at, finished_at, status, coverage_json, errors_json, summary) VALUES (?,?,?,?,?,?,?,?,?)`,
    params: [String(batch.run_id).slice(0, 128), C().clampText(batch.task_key, 64) || batch.kind, batch.batch_id, now, now, 'success', JSON.stringify(batch.coverage || null), JSON.stringify(batch.errors || []),
      `批次入库：写入 ${written}、重复 ${duplicates}、拒绝 ${rejected.length}` + (published_preserved ? `、保留已公布 ${published_preserved}（排期重采不覆盖已核实值）` : '')] });
  /* 分块写入：宿主 db.batch 单批上限 200 条语句；replace 组（DELETE+重插）不得跨块，
   * 保证整段替换原子；批次回执行在最后一块，未完成重试幂等 */
  {
    const chunks = [];
    let start = 0;
    while (start < statements.length) {
      let end = Math.min(start + 170, statements.length);
      for (const [gs, ge] of replaceRanges) if (gs < end && ge > end) end = gs;
      if (end <= start) end = start + 1;
      chunks.push(statements.slice(start, end));
      start = end;
    }
    for (const chunk of chunks) await dbBatch(chunk);
  }
  return { ok: true, batch_id: batch.batch_id, replayed: false, written, duplicates, versioned, rejected, item_count: items.length + seriesList.length, published_preserved, received_at: now };
}

/* ---------------- 消息查询 ---------------- */
const OPPORTUNITY = `actionable = 1 AND kind IN ('event','fact','verify','report') AND topics_json LIKE '%"investment-opportunity"%'`;
const RISK = `actionable = 1 AND kind IN ('event','fact','verify','report') AND topics_json LIKE '%"active-risk"%'`;
const VIEW_RULES = {
  needs: "kind = 'verify' AND actionable = 1",
  opportunities: OPPORTUNITY,
  risks: `(${RISK}) AND NOT EXISTS (
    SELECT 1 FROM message_status ms WHERE ms.logical_id = m.logical_id
    AND ms.handled_at >= m.created_at
    AND (ms.handle_action IN ('handle','dismiss') OR (ms.handle_action = 'snooze' AND ms.snooze_until > date('now','localtime')))
  )`,
  problems: `kind = 'health' OR (kind = 'verify' AND NOT (${OPPORTUNITY}) AND NOT (${RISK}))`,
  updates: "kind IN ('event','fact')",
  opinions: "kind = 'opinion'",
  health: "kind = 'health'"
};
async function listUpdates(query) {
  await boot();
  if (!dbReady) throw new Error(dbDisabledReason || '持久库未就绪');
  const q = query || {};
  const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 200);
  const offset = Math.max(Number(q.offset) || 0, 0);
  const where = []; const params = [];
  if (q.view && VIEW_RULES[q.view]) where.push('(' + VIEW_RULES[q.view] + ')');
  if (q.kind) { where.push('kind = ?'); params.push(q.kind); }
  if (q.topic) { where.push('EXISTS (SELECT 1 FROM json_each(m.topics_json) WHERE value = ?)'); params.push(q.topic); }
  if (q.symbol) { where.push('symbols_json LIKE ?'); params.push('%"' + q.symbol.replace(/[^A-Z0-9.^-]/gi, '') + '"%'); }
  if (q.from) { where.push('created_at >= ?'); params.push(q.from); }
  if (q.to) { where.push('created_at <= ?'); params.push(q.to); }
  if (q.prefix) { where.push('substr(m.logical_id, 1, length(?)) = ?'); params.push(q.prefix, q.prefix); }
  const eventClock = 'COALESCE(julianday(m.event_time), julianday(m.published_at), julianday(m.created_at))';
  const calendarStart = "COALESCE(json_extract(m.calendar_json, '$.start_date'), date(m.event_time, '+8 hours'))";
  const calendarEnd = "COALESCE(json_extract(m.calendar_json, '$.end_date'), json_extract(m.calendar_json, '$.start_date'), date(m.event_time, '+8 hours'))";
  if (q.event_from) { where.push(calendarEnd + ' >= ?'); params.push(q.event_from); }
  if (q.event_to) { where.push(calendarStart + ' <= ?'); params.push(q.event_to); }
  const order = q.event_from || q.event_to ? eventClock + ' ASC' : q.view === 'opinions' || q.kind === 'opinion' ? eventClock + ' DESC' : 'm.created_at DESC';
  const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';
  /* 每个逻辑事件取最高版本（修订后旧版本仍可按 logical_id 查询） */
  const rows = await dbSelect(`SELECT m.* FROM messages m JOIN (SELECT logical_id, MAX(version) AS v FROM messages GROUP BY logical_id) latest ON m.logical_id = latest.logical_id AND m.version = latest.v ${whereSql} ORDER BY ${order}, m.logical_id ASC LIMIT ? OFFSET ?`, [...params, limit, offset]);
  const statusRows = rows.length ? await dbSelect(`SELECT * FROM message_status WHERE logical_id IN (${rows.map(r => C().sqlText(r.logical_id)).join(',')})`) : [];
  const statusMap = new Map(statusRows.map(s => [s.logical_id, s]));
  return rows.map(r => ({
    logical_id: r.logical_id, version: r.version, kind: r.kind, category: r.category, title: r.title,
    body: r.body, url: r.url, author: r.author, stance: r.stance, event_time: r.event_time || r.published_at,
    published_at: r.published_at, calendar: parseJsonSafe(r.calendar_json, null),
    created_at: r.created_at, topics: parseJsonSafe(r.topics_json, []), symbols: parseJsonSafe(r.symbols_json, []),
    importance: r.importance, actionable: !!r.actionable, coverage_note: r.coverage_note, root_source_id: r.root_source_id,
    read: !!(statusMap.get(r.logical_id) || {}).read_at, handled: !!(statusMap.get(r.logical_id) || {}).handled_at,
    handle_action: (statusMap.get(r.logical_id) || {}).handle_action || null, batch_id: r.batch_id
  }));
}

/* ---------------- 上下文（不给 AI 整本日记） ---------------- */
async function getDeskContext() {
  await boot();
  const slotKeys = [...new Set(C().SLOTS.flatMap(s => s.series || []))];
  const seriesMap = dbReady ? await getSeriesMap(slotKeys, 1100) : {};
  const slots = C().SLOTS.map(s => C().slotStatus(s, seriesMap));
  const dates = Object.values(seriesMap).filter(Boolean).map(s => s.latest_date).filter(Boolean).sort();
  const out = { generated_at: C().nowISO(), db_ready: dbReady, db_note: dbDisabledReason, pool_version: C().POOL.version, pool_symbols: C().POOL.symbols,
    data_cutoff: dates.length ? dates[dates.length - 1] : null, slots,
    snapshot_fetched_at: snapshot?.fetchedAt || null };
  if (dbReady) {
    const needs = await dbSelect(`SELECT COUNT(*) AS c FROM notes WHERE status = 'active' AND verify_date IS NOT NULL AND verify_date <= date('now','localtime')`, []);
    const pendingVerify = await dbSelect(`SELECT COUNT(*) AS c FROM notes WHERE status = 'active' AND verify_date IS NOT NULL`, []);
    const counts = await dbSelect(`SELECT kind, COUNT(DISTINCT logical_id) AS c FROM messages WHERE created_at >= datetime('now','-7 days') GROUP BY kind`, []);
    const runs = await dbSelect(`SELECT COUNT(*) AS c FROM runs WHERE status = 'failed' AND started_at >= datetime('now','-3 days')`, []);
    const noteCount = await dbSelect(`SELECT COUNT(*) AS c FROM notes`, []);
    out.counts = {
      verify_due: needs[0]?.c || 0, verify_open: pendingVerify[0]?.c || 0, notes: noteCount[0]?.c || 0,
      recent_failures: runs[0]?.c || 0,
      by_kind: Object.fromEntries(counts.map(r => [r.kind, r.c]))
    };
  }
  return out;
}

/* ---------------- 日记 ---------------- */
async function noteGet(id) { const rows = await dbSelect('SELECT * FROM notes WHERE id = ?', [id]); return rows[0] || null; }
async function noteSave(input) {
  await boot();
  if (!dbReady) throw new Error(dbDisabledReason || '持久库未就绪');
  const text = typeof input.text === 'string' ? input.text : '';
  if (!text.trim() && !input.note_id) return { ok: false, errorCode: 'EMPTY_NOTE', message: '日记正文为空，未保存。' };
  const now = C().nowISO();
  const context = input.context && typeof input.context === 'object' ? (() => {
    const legacy = { theme: input.context.theme || null, slot: input.context.slot || null, event: input.context.event || null, sources: (input.context.sources || []).slice(0, 8) };
    /* 策略库等功能模块的上下文键（source/run_id 等）原样并入四键骨架（四键净化语义不变）；
     * 序列化超过 2000 字符或失败时退回旧四键形式，避免日记上下文被写大。 */
    try {
      const merged = JSON.stringify({ ...input.context, ...legacy });
      return merged.length <= 2000 ? merged : JSON.stringify(legacy);
    } catch (_) { return JSON.stringify(legacy); }
  })() : null;
  const topics = (input.topics || []).slice(0, 6), symbols = (input.symbols || []).slice(0, 10);
  const existing = input.note_id ? await noteGet(input.note_id) : null;
  const plan = C().noteSavePlan(existing, { text, base_revision: input.base_revision });
  if (plan.action === 'noop') return { ok: true, action: 'noop', note_id: existing.id, revision: existing.revision, saved_at: existing.updated_at };
  if (plan.action === 'conflict') {
    const drafts = await dbSelect(`SELECT version, origin, text, created_at FROM note_versions WHERE note_id = ? ORDER BY version DESC LIMIT 6`, [existing.id]);
    return { ok: true, action: 'conflict', note_id: existing.id, server: { revision: existing.revision, text: existing.text_original, updated_at: existing.updated_at, versions: drafts }, yours: { base_revision: input.base_revision, text }, message: '此日记已被另一端修改。两个版本都已保留，请选择保留哪一版。' };
  }
  if (plan.action === 'insert') {
    const id = input.note_id || ('n' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7));
    await dbBatch([
      { sql: `INSERT INTO notes (id, created_at, updated_at, revision, text_original, topics_json, symbols_json, context_json, verify_date, verify_question, status) VALUES (?,?,?,?,?,?,?,?,?,?,'active')`,
        params: [id, now, now, 1, text, JSON.stringify(topics), JSON.stringify(symbols), context, C().isDate(input.verify_date) ? input.verify_date : null, C().clampText(input.verify_question, 300)] },
      { sql: `INSERT INTO note_versions (note_id, version, origin, text, context_json, created_at) VALUES (?,?, 'user', ?, ?, ?)`, params: [id, 1, text, context, now] }
    ]);
    return { ok: true, action: 'insert', note_id: id, revision: 1, saved_at: now };
  }
  /* update */
  const toRev = plan.to_revision;
  await dbBatch([
    { sql: `UPDATE notes SET updated_at = ?, revision = ?, text_original = ?, topics_json = ?, symbols_json = ?, context_json = COALESCE(?, context_json), verify_date = COALESCE(?, verify_date), verify_question = COALESCE(?, verify_question) WHERE id = ?`,
      params: [now, toRev, text, JSON.stringify(topics), JSON.stringify(symbols), context, C().isDate(input.verify_date) ? input.verify_date : null, C().clampText(input.verify_question, 300), existing.id] },
    { sql: `INSERT INTO note_versions (note_id, version, origin, text, context_json, created_at) VALUES (?,?, 'user', ?, ?, ?)`, params: [existing.id, toRev, text, context, now] }
  ]);
  return { ok: true, action: 'update', note_id: existing.id, revision: toRev, saved_at: now };
}
async function noteList(query) {
  await boot();
  if (!dbReady) return [];
  const limit = Math.min(Math.max(Number(query?.limit) || 60, 1), 300);
  const status = query?.status || 'active';
  const rows = await dbSelect(`SELECT id, created_at, updated_at, revision, text_original, topics_json, symbols_json, context_json, verify_date, verify_question, status, outcome FROM notes WHERE status = ? ORDER BY updated_at DESC LIMIT ?`, [status, limit]);
  return rows.map(r => ({ ...r, topics: parseJsonSafe(r.topics_json, []), symbols: parseJsonSafe(r.symbols_json, []), context: parseJsonSafe(r.context_json, null), text: r.text_original }));
}
async function noteDraft(input) {
  await boot();
  if (!dbReady) throw new Error(dbDisabledReason || '持久库未就绪');
  if (!input || typeof input.text !== 'string' || !input.text.trim()) return { ok: false, errorCode: 'EMPTY_DRAFT', message: '草稿正文为空。' };
  const now = C().nowISO();
  const draftMeta = JSON.stringify({ observation: C().clampText(input.observation, 2000), interpretation: C().clampText(input.interpretation, 2000), to_verify: C().clampText(input.to_verify, 1000), counter_move: C().clampText(input.counter_move, 1000), verify_hint: C().isDate(input.verify_hint) ? input.verify_hint : null });
  if (input.note_id) {
    const existing = await noteGet(input.note_id);
    if (!existing) return { ok: false, errorCode: 'NOTE_NOT_FOUND', message: '目标日记不存在，草稿未写入。' };
    const rows = await dbSelect(`SELECT MAX(version) AS v FROM note_versions WHERE note_id = ? AND origin = 'ai_draft'`, [input.note_id]);
    const v = (rows[0]?.v || 0) + 1;
    await dbBatch([{ sql: `INSERT INTO note_versions (note_id, version, origin, text, context_json, created_at) VALUES (?,?, 'ai_draft', ?, ?, ?)`, params: [input.note_id, v, input.text, draftMeta, now] }]);
    return { ok: true, note_id: input.note_id, draft_version: v, saved_at: now };
  }
  /* 生成锚定草稿：返回草稿 ID，由用户在页面接受后转正 */
  const id = 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  await dbBatch([
    { sql: `INSERT INTO notes (id, created_at, updated_at, revision, text_original, topics_json, symbols_json, context_json, verify_date, verify_question, status) VALUES (?,?,?,?,?,?,?,?,?,?,'draft')`,
      params: [id, now, now, 0, input.text, JSON.stringify((input.topics || []).slice(0, 6)), JSON.stringify((input.symbols || []).slice(0, 10)), draftMeta, null, null] },
    { sql: `INSERT INTO note_versions (note_id, version, origin, text, context_json, created_at) VALUES (?,0,'ai_draft',?,?,?)`, params: [id, input.text, draftMeta, now] }
  ]);
  return { ok: true, note_id: id, draft_version: 0, saved_at: now, message: 'AI 草稿已单独保存；不会覆盖任何用户原文。' };
}
async function noteAcceptDraft(noteId) {
  await boot();
  if (!dbReady) throw new Error(dbDisabledReason || '持久库未就绪');
  const note = await noteGet(noteId);
  if (!note) return { ok: false, errorCode: 'NOTE_NOT_FOUND', message: '日记不存在。' };
  const wasDraft = note.status === 'draft';
  const now = C().nowISO();
  const toRev = note.revision + 1;
  await dbBatch([
    { sql: `UPDATE notes SET status = 'active', revision = ?, updated_at = ? WHERE id = ?`, params: [toRev, now, noteId] },
    { sql: `INSERT INTO note_versions (note_id, version, origin, text, context_json, created_at) VALUES (?,?, 'user', ?, ?, ?)`, params: [noteId, toRev, note.text_original, note.context_json, now] }
  ]);
  return { ok: true, note_id: noteId, revision: toRev, accepted_draft: wasDraft, saved_at: now };
}
async function noteUpdate(input) {
  await boot();
  if (!dbReady) throw new Error(dbDisabledReason || '持久库未就绪');
  const note = input.note_id ? await noteGet(input.note_id) : null;
  if (!note) return { ok: false, errorCode: 'NOTE_NOT_FOUND', message: '日记不存在。' };
  const now = C().nowISO();
  const sets = ['updated_at = ?']; const params = [now];
  if (input.status && ['active', 'done', 'archived'].includes(input.status)) { sets.push('status = ?'); params.push(input.status); }
  if (typeof input.outcome === 'string') { sets.push('outcome = ?'); params.push(C().clampText(input.outcome, 2000)); }
  if (C().isDate(input.verify_date)) { sets.push('verify_date = ?'); params.push(input.verify_date); }
  if (input.verify_question != null) { sets.push('verify_question = ?'); params.push(C().clampText(input.verify_question, 300)); }
  params.push(input.note_id);
  await dbBatch([{ sql: `UPDATE notes SET ${sets.join(', ')} WHERE id = ?`, params }]);
  return { ok: true, note_id: input.note_id, saved_at: now };
}
async function noteExport() {
  await boot();
  if (!dbReady) throw new Error(dbDisabledReason || '持久库未就绪');
  const rows = await dbSelect(`SELECT * FROM notes ORDER BY created_at ASC`, []);
  const notes = rows.map(r => ({ ...r, topics: parseJsonSafe(r.topics_json, []), symbols: parseJsonSafe(r.symbols_json, []), context: parseJsonSafe(r.context_json, null) }));
  const md = C().notesToMarkdown(notes, C().nowISO());
  const path = `exports/diary-${new Date().toISOString().slice(0, 10)}.md`;
  const w = await lib({ op: 'write', path, content: md });
  if (!w || w.ok === false) throw new Error('导出写入 Library 失败：' + ((w && (w.message || w.errorCode)) || '未知'));
  return { ok: true, path, bytes: md.length, note: '已导出到作品库（Library）exports/ 目录；可在插件详情的 Library 中查看。' };
}

/* ---------------- 消息状态 ---------------- */
async function messageMark(input) {
  await boot();
  if (!dbReady) throw new Error(dbDisabledReason || '持久库未就绪');
  if (!input || typeof input.logical_id !== 'string') return { ok: false, errorCode: 'INVALID', message: '缺少 logical_id。' };
  const now = C().nowISO();
  const existing = await dbSelect('SELECT logical_id FROM message_status WHERE logical_id = ?', [input.logical_id]);
  const action = input.action || 'read';
  if (!existing.length) {
    await dbBatch([{ sql: 'INSERT INTO message_status (logical_id, read_at, handled_at, handle_action, snooze_until) VALUES (?,?,?,?,?)',
      params: [input.logical_id, action === 'unread' ? null : now, ['handle', 'snooze', 'dismiss'].includes(action) ? now : null, ['handle', 'snooze', 'dismiss'].includes(action) ? action : null, action === 'snooze' && C().isDate(input.snooze_until) ? input.snooze_until : null] }]);
  } else {
    const sets = [];
    const params = [];
    if (action === 'read') { sets.push('read_at = ?'); params.push(now); }
    if (action === 'unread') { sets.push('read_at = NULL'); }
    if (['handle', 'dismiss'].includes(action)) { sets.push('handled_at = ?', 'handle_action = ?'); params.push(now, action); }
    if (action === 'snooze' && C().isDate(input.snooze_until)) { sets.push('snooze_until = ?', 'handle_action = ?'); params.push(input.snooze_until, 'snooze'); }
    if (sets.length) { params.push(input.logical_id); await dbBatch([{ sql: `UPDATE message_status SET ${sets.join(', ')} WHERE logical_id = ?`, params }]); }
  }
  return { ok: true, logical_id: input.logical_id, action };
}

/* ---------------- 决定卡 ----------------
 * 立场：AI 只记录、提醒、计算、评分；不产生买卖建议，不阻止任何保存。
 * 决定创建后除状态类字段外不可修改；一切变化经 decision_events 追加。 */
async function decisionGet(id) { return (await dbSelect('SELECT * FROM decisions WHERE id = ?', [id]))[0] || null; }
async function decisionAll() { return dbSelect('SELECT * FROM decisions ORDER BY created_at DESC LIMIT 500', []); }
async function decisionEvents(id) { return dbSelect('SELECT id, decision_id, event, payload_json, created_at FROM decision_events WHERE decision_id = ? ORDER BY id ASC', [id]); }
async function riskSettingsGet() { return (await dbSelect('SELECT * FROM risk_settings WHERE id = 1', []))[0] || null; }

async function decisionSave(input) {
  await boot();
  if (!dbReady) throw new Error(dbDisabledReason || '持久库未就绪');
  const v = C().validateDecision(input);
  if (!v.ok) return { ok: false, errorCode: 'DECISION_INVALID', message: '决定卡校验失败：' + v.errors.join('；'), errors: v.errors };
  const n = v.normalized;
  const id = 'dc' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const now = C().nowISO();
  await dbBatch([
    { sql: `INSERT INTO decisions (id, created_at, updated_at, target, bucket, action, quantity, order_type, deadline_at, reason, bad_branch, invalidation, re_entry_condition, entry_price, risk_amount, thesis_id, status, created_after_the_fact) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      params: [id, now, now, n.target, n.bucket, n.action, n.quantity, n.order_type, n.deadline_at, n.reason, n.bad_branch, n.invalidation, n.re_entry_condition, n.entry_price, n.risk_amount, n.thesis_id, 'decided', n.created_after_the_fact] },
    { sql: `INSERT INTO decision_events (decision_id, event, payload_json, created_at) VALUES (?, 'created', ?, ?)`, params: [id, JSON.stringify(n), now] }
  ]);
  const all = await decisionAll();
  const R = (await riskSettingsGet())?.r_amount ?? null;
  const checks = C().decisionChecks({ ...n, id, created_at: now, status: 'decided', resolved_at: null, realized_loss: null, loss_recorded_at: null, fill_time: null }, all, R);
  return {
    ok: true, decision_id: id, created_at: now, status: 'decided',
    risk_amount: n.risk_amount, risk_amount_derived: n.risk_amount_derived || null,
    checks, violations: checks.filter(c => c.result === 'fail').map(c => c.rule),
    note: n.risk_amount_derived
      ? '决定卡已保存；risk_amount 由入场价与失效价推算（' + n.risk_amount_derived.formula + '）。检查结果只做记录与提醒：不阻止保存、不构成买卖建议；降风险动作永不被阻断。'
      : '决定卡已保存。检查结果只做记录与提醒：不阻止保存、不构成买卖建议；降风险动作永不被阻断。'
  };
}

async function decisionResolve(input) {
  await boot();
  if (!dbReady) throw new Error(dbDisabledReason || '持久库未就绪');
  const d = input && typeof input.decision_id === 'string' ? await decisionGet(input.decision_id) : null;
  if (!d) { const e = new Error('决定卡不存在：' + ((input && input.decision_id) || '')); e.errorCode = 'DECISION_NOT_FOUND'; throw e; }
  const to = input.to;
  if (!['placed', 'filled', 'revoked', 'expired'].includes(to)) { const e = new Error('to 必须是 placed / filled / revoked / expired。'); e.errorCode = 'INVALID_TARGET'; throw e; }
  if (!C().decisionTransitionAllowed(d.status, to)) {
    const e = new Error(`不允许从 ${d.status} 迁移到 ${to}：合法路径是 decided → placed → filled；decided 或 placed → revoked / expired。`);
    e.errorCode = 'INVALID_TRANSITION'; throw e;
  }
  const now = C().nowISO();
  const note = C().clampText(input.note, 2000);
  const sets = ['status = ?', 'updated_at = ?'];
  const params = [to, now];
  const payload = { to };
  if (to === 'filled') {
    if (!(C().isFiniteNumber(input.fill_price) && input.fill_price > 0)) { const e = new Error('filled 必须带 fill_price（正数成交价）。'); e.errorCode = 'FILL_INVALID'; throw e; }
    if (input.fill_source && !C().FILL_SOURCES.includes(input.fill_source)) { const e = new Error('fill_source 只能是 user_reported / broker_confirmed。'); e.errorCode = 'FILL_INVALID'; throw e; }
    const fillTime = typeof input.fill_time === 'string' && input.fill_time ? input.fill_time : now;
    if (!C().isISO(fillTime) || !Number.isFinite(Date.parse(fillTime))) { const e = new Error('fill_time 必须是 ISO 日期时间。'); e.errorCode = 'FILL_INVALID'; throw e; }
    const fillQty = C().isFiniteNumber(input.fill_quantity) ? input.fill_quantity : d.quantity;
    sets.push('fill_price = ?', 'fill_quantity = ?', 'fill_time = ?', 'fill_source = ?', 'resolved_at = ?');
    params.push(input.fill_price, fillQty, fillTime, input.fill_source || 'user_reported', now);
    Object.assign(payload, { fill_price: input.fill_price, fill_quantity: fillQty, fill_time: fillTime, fill_source: input.fill_source || 'user_reported' });
  } else if (to === 'revoked') {
    const reason = C().clampText(input.reason, 500);
    if (!reason) { const e = new Error('撤销必须带原因（reason）。'); e.errorCode = 'REVOKE_INVALID'; throw e; }
    if (typeof input.has_new_fact !== 'boolean') { const e = new Error('撤销必须明确 has_new_fact（是否出现新事实，true/false）。'); e.errorCode = 'REVOKE_INVALID'; throw e; }
    sets.push('revoke_reason = ?', 'has_new_fact = ?', 'resolved_at = ?');
    params.push(reason, input.has_new_fact ? 1 : 0, now);
    Object.assign(payload, { reason, has_new_fact: input.has_new_fact });
  } else {
    sets.push('resolved_at = ?'); params.push(now);
  }
  if (note) payload.note = note;
  params.push(d.id);
  await dbBatch([
    { sql: `UPDATE decisions SET ${sets.join(', ')} WHERE id = ?`, params },
    { sql: 'INSERT INTO decision_events (decision_id, event, payload_json, created_at) VALUES (?, ?, ?, ?)', params: [d.id, to, JSON.stringify(payload), now] }
  ]);
  return { ok: true, decision_id: d.id, from: d.status, status: to, saved_at: now, resolved_at: to === 'placed' ? null : now };
}

/* 追加备注 / 更新失效线（收紧或放宽）/ 记录平仓结果：唯一允许的非状态修改，全部经事件日志 */
async function decisionNote(input) {
  await boot();
  if (!dbReady) throw new Error(dbDisabledReason || '持久库未就绪');
  const d = input && typeof input.decision_id === 'string' ? await decisionGet(input.decision_id) : null;
  if (!d) { const e = new Error('决定卡不存在：' + ((input && input.decision_id) || '')); e.errorCode = 'DECISION_NOT_FOUND'; throw e; }
  const note = C().clampText(input.note, 2000);
  const invalidation = C().clampText(input.invalidation, 300);
  const hasLoss = input.realized_loss != null;
  if (!note && invalidation == null && !hasLoss) { const e = new Error('至少提供 note、invalidation 或 realized_loss 之一。'); e.errorCode = 'EMPTY'; throw e; }
  const now = C().nowISO();
  const stmts = [];
  const events = [];
  if (invalidation != null) {
    if (!C().INVAL_DIRECTIONS.includes(input.direction)) { const e = new Error('更新失效线必须带 direction：收紧 或 放宽。'); e.errorCode = 'INVAL_DIRECTION_REQUIRED'; throw e; }
    if (d.status !== 'decided' && d.status !== 'placed') { const e = new Error('已了结的决定卡不能再改失效线；只能追加备注。'); e.errorCode = 'DECISION_CLOSED'; throw e; }
    stmts.push({ sql: 'UPDATE decisions SET invalidation = ?, updated_at = ? WHERE id = ?', params: [invalidation, now, d.id] });
    events.push(['invalidation_changed', { from: d.invalidation, to: invalidation, direction: input.direction }]);
  }
  const notePayload = {};
  if (hasLoss) {
    if (!(C().isFiniteNumber(input.realized_loss) && input.realized_loss >= 0)) { const e = new Error('realized_loss 必须是 ≥ 0 的金额（元）；无亏损平仓记 0，盈利不抵扣、无须上报。'); e.errorCode = 'LOSS_INVALID'; throw e; }
    if (!C().isRiskAddingDecision(d)) { const e = new Error('平仓结果记在加风险的持仓卡上；本卡动作不是加风险。'); e.errorCode = 'LOSS_INVALID'; throw e; }
    if (d.status !== 'filled') { const e = new Error('只有已成交（filled）的持仓卡才能记录平仓结果。'); e.errorCode = 'LOSS_INVALID'; throw e; }
    stmts.push({ sql: 'UPDATE decisions SET realized_loss = ?, loss_recorded_at = ?, updated_at = ? WHERE id = ?', params: [input.realized_loss, now, now, d.id] });
    notePayload.realized_loss = input.realized_loss;
  }
  if (note) notePayload.note = note;
  if (Object.keys(notePayload).length) events.push(['note', notePayload]);
  for (const [ev, payload] of events) stmts.push({ sql: 'INSERT INTO decision_events (decision_id, event, payload_json, created_at) VALUES (?, ?, ?, ?)', params: [d.id, ev, JSON.stringify(payload), now] });
  await dbBatch(stmts);
  return { ok: true, decision_id: d.id, saved_at: now, events: events.map(e => e[0]), warning: invalidation != null && input.direction === '放宽' ? '已记录放宽失效线：纪律评分中「失效线创建后不得放宽」将记为未通过。' : null };
}

/* R 只能由 Murphy 确认后写入；AI 无权修改资本参数 */
async function riskSettingsSet(input) {
  await boot();
  if (!dbReady) throw new Error(dbDisabledReason || '持久库未就绪');
  if (!input || input.confirmed_by_murphy !== true) return { ok: false, errorCode: 'NOT_CONFIRMED', message: 'R 属于资本参数：必须由 Murphy 明确确认（confirmed_by_murphy: true）后才能写入；AI 无权修改。' };
  if (!(C().isFiniteNumber(input.r_amount) && input.r_amount > 0)) return { ok: false, errorCode: 'R_INVALID', message: 'r_amount 必须是正数（元）。' };
  const paramsVersion = C().clampText(input.params_version, 60) || C().nowISO().slice(0, 10);
  const now = C().nowISO();
  await dbBatch([{ sql: `INSERT INTO risk_settings (id, r_amount, params_version, confirmed_at, updated_at) VALUES (1, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET r_amount=excluded.r_amount, params_version=excluded.params_version, confirmed_at=excluded.confirmed_at, updated_at=excluded.updated_at`,
    params: [input.r_amount, paramsVersion, now, now] }]);
  return { ok: true, r_amount: input.r_amount, params_version: paramsVersion, confirmed_at: now, note: 'R 已按 Murphy 确认写入；此后预算与纪律输出以占 R 百分比呈现。' };
}

function decisionView(d, all, R, nowIso) {
  const v = {
    id: d.id, target: d.target, bucket: d.bucket, action: d.action, status: d.status,
    quantity: d.quantity, order_type: d.order_type,
    deadline_at: d.deadline_at, deadline_shanghai_date: d.deadline_at ? C().shanghaiDateOf(d.deadline_at) : null,
    overdue: !!(d.deadline_at && (d.status === 'decided' || d.status === 'placed') && C().isOverdue(d.deadline_at, nowIso)),
    day_number: C().decisionDayNumber(d.created_at, nowIso),
    created_at: d.created_at, resolved_at: d.resolved_at || null,
    reason: d.reason, bad_branch: d.bad_branch, invalidation: d.invalidation, re_entry_condition: d.re_entry_condition,
    thesis_id: d.thesis_id, entry_price: d.entry_price, risk_amount: d.risk_amount,
    created_after_the_fact: !!d.created_after_the_fact,
    budget: C().decisionBudgetUsage(d, all, R, nowIso)
  };
  if (d.status === 'filled') {
    v.fill = { price: d.fill_price, quantity: d.fill_quantity, time: d.fill_time, source: d.fill_source, realized_loss: C().isFiniteNumber(d.realized_loss) ? d.realized_loss : null };
    v.position_open = !!(C().isRiskAddingDecision(d) && d.realized_loss == null);
    if (v.position_open) v.position_open_note = '持仓未平：计入在途预算；平仓后请经 note_decision 补记 realized_loss（无亏损记 0）。';
  }
  if (d.status === 'revoked') v.revoke = { reason: d.revoke_reason, has_new_fact: !!d.has_new_fact };
  return v;
}

async function decisionList(view, q) {
  await boot();
  if (!dbReady) throw new Error(dbDisabledReason || '持久库未就绪');
  const nowIso = C().nowISO();
  const all = await decisionAll();
  const R = (await riskSettingsGet())?.r_amount ?? null;
  const hasR = C().isFiniteNumber(R) && R > 0;
  const viewKey = view || 'pending';
  const pending = all.filter(d => d.status === 'decided' || d.status === 'placed');
  if (viewKey === 'daily_check') {
    const summary = C().dailyCheckSummary(pending, all, nowIso, R);
    return { view: 'daily_check', generated_at: nowIso, r_ready: hasR, ...summary };
  }
  let rows;
  if (viewKey === 'pending') rows = pending;
  else if (viewKey === 'overdue') rows = pending.filter(d => d.deadline_at && C().isOverdue(d.deadline_at, nowIso));
  else if (viewKey === 'today') rows = pending.filter(d => d.deadline_at && C().shanghaiDateOf(d.deadline_at) === C().shanghaiDateOf(nowIso));
  else if (viewKey === 'all') rows = all;
  else { const e = new Error('view 只能是 pending / overdue / today / all / daily_check。'); e.errorCode = 'VIEW_INVALID'; throw e; }
  const limit = Math.min(Math.max(Number(q && q.limit) || 100, 1), 300);
  const exposureNow = C().riskExposureAt(all, nowIso, null);
  const sum = list => list.reduce((s, d) => s + (C().isFiniteNumber(d.risk_amount) ? d.risk_amount : 0), 0);
  return {
    view: viewKey, generated_at: nowIso, r_ready: hasR,
    budget_summary: hasR ? { realized_12m_pct: C().pctOfR(C().realizedOLossesAt(all, nowIso), R), in_flight_pct: C().pctOfR(sum(exposureNow), R), rolling_limit_pct: 3, note: '占 R 百分比；盈利不抵扣。' } : { r_missing: true, note: 'R 未设置：预算以占 R 百分比呈现，需 Murphy 确认后经 set_risk_settings 写入。' },
    decisions: rows.slice(0, limit).map(d => decisionView(d, all, R, nowIso))
  };
}

/* 日期范围边界：纯日期按上海日初/日终理解 */
function rangeBoundMs(v, endOfDay) {
  if (typeof v !== 'string' || !v) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return Date.parse(v + (endOfDay ? 'T23:59:59+08:00' : 'T00:00:00+08:00'));
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

/* ---------------- A 股观察区：宿主内置网页视图入口 ----------------
 * 宿主已核实（0.1.148）：插件页面 CSP 只放行本源 frame，不允许内嵌外部网页；
 * 汪汪队源站又带 X-Frame-Options: DENY。两条路都不改用系统浏览器、不绕过源站限制：
 * 统一走 cindy.preview 在右侧栏内置网页视图打开，URL 必须命中身份卡 preview.hosts 白名单。
 * 页面只认显式两个 ID：hasOwnProperty 校验，拒绝原型属性与任意 URL；
 * 打开成功严格以 SDK 回执 ok === true 为准，回执缺失或形状异常都如实报败。 */
const ASHARE_PAGE_IDS = ['gold', 'dog'];
const ASHARE_PREVIEW_URLS = {
  gold: { url: 'https://market.etftrack.cc.cd/#gold-reserves-section' },
  dog: { url: 'https://dog.etftrack.cc.cd' }
};
async function openOverviewPage(input) {
  const id = input && input.page;
  if (typeof id !== 'string' || !Object.prototype.hasOwnProperty.call(ASHARE_PREVIEW_URLS, id)) {
    return { ok: false, errorCode: 'PAGE_UNKNOWN', message: '未知观察页：' + (id || '') + '。只支持：' + ASHARE_PAGE_IDS.join(' / ') + '。' };
  }
  const page = ASHARE_PREVIEW_URLS[id];
  if (typeof cindy.preview !== 'function') {
    return { ok: false, errorCode: 'PREVIEW_UNAVAILABLE', message: '当前宿主没有提供内置网页视图入口（cindy.preview）：待接入。不会退到系统浏览器，也不绕过源站限制。' };
  }
  try {
    const r = await cindy.preview({ url: page.url, reuseExisting: true });
    if (!r || r.ok !== true) {
      const code = (r && typeof r.errorCode === 'string' && r.errorCode) || 'PREVIEW_UNVERIFIED';
      const detail = (r && typeof r.message === 'string' && r.message) || '宿主回执缺失或没有确认打开成功。';
      return { ok: false, errorCode: code, message: '宿主未确认在内置网页视图打开该页面' + (code === 'PREVIEW_UNVERIFIED' ? '' : `（${code}）`) + '：' + detail };
    }
    return { ok: true, url: page.url, reused: r.reused === true, note: r.reused === true ? '已聚焦已打开的页面。' : '已在右侧栏内置网页视图打开；宿主会显示来源提示。' };
  } catch (e) {
    return { ok: false, errorCode: e.errorCode || 'PREVIEW_ERROR', message: e.message || String(e) };
  }
}

async function disciplineGet(input) {
  await boot();
  if (!dbReady) throw new Error(dbDisabledReason || '持久库未就绪');
  const q = input || {};
  const nowIso = C().nowISO();
  const toMs = rangeBoundMs(q.to, true) != null ? rangeBoundMs(q.to, true) : Date.parse(nowIso);
  const fromMs = rangeBoundMs(q.from, false) != null ? rangeBoundMs(q.from, false) : toMs - 30 * 86400000;
  const all = await decisionAll();
  const R = (await riskSettingsGet())?.r_amount ?? null;
  const rows = all.filter(d => { const c = Date.parse(d.created_at); return Number.isFinite(c) && c >= fromMs && c <= toMs; });
  const decisions = [];
  const stats = {};
  for (const d of rows) {
    const evts = (await decisionEvents(d.id)).map(e => ({ event: e.event, payload: parseJsonSafe(e.payload_json, null), created_at: e.created_at }));
    const rules = C().decisionRuleScores(d, all, evts, R, nowIso);
    decisions.push({ decision_id: d.id, target: d.target, action: d.action, bucket: d.bucket, status: d.status, created_at: d.created_at, resolved_at: d.resolved_at || null, rules });
    for (const r of rules) {
      const s = stats[r.rule] || (stats[r.rule] = { label: r.label, pass: 0, fail: 0, unknown: 0, revoked_with_new_fact: 0 });
      if (r.excluded) s.revoked_with_new_fact++;
      else if (r.result === 'pass') s.pass++;
      else if (r.result === 'fail') s.fail++;
      else s.unknown++;
    }
  }
  return {
    generated_at: nowIso, from: q.from || null, to: q.to || null,
    range_note: '未传 from/to 时默认最近 30 天；日期按 Asia/Shanghai 理解。',
    r_ready: C().isFiniteNumber(R) && R > 0, decisions, stats,
    note: '逐条规则只给 通过/未通过/未知，不打综合分；金额以占 R 百分比呈现。本评分只复盘纪律，不构成买卖建议。'
  };
}

/* ---------------- 运行与任务 ---------------- */
async function recordRun(run) {
  await boot();
  if (!dbReady || !run || !run.id) return { ok: false };
  await dbBatch([{ sql: `INSERT OR REPLACE INTO runs (id, task_key, batch_id, started_at, finished_at, status, coverage_json, errors_json, summary) VALUES (?,?,?,?,?,?,?,?,?)`,
    params: [String(run.id).slice(0, 128), C().clampText(run.task_key, 64), run.batch_id || null, run.started_at || C().nowISO(), run.finished_at || C().nowISO(), run.status || 'success', JSON.stringify(run.coverage || null), JSON.stringify(run.errors || []), C().clampText(run.summary, 1000)] }]);
  return { ok: true, id: run.id };
}
async function runsList(limit) {
  await boot();
  if (!dbReady) return [];
  return dbSelect('SELECT * FROM runs ORDER BY started_at DESC LIMIT ?', [Math.min(limit || 40, 200)]);
}
async function syncAutomation(input) {
  await boot();
  if (!dbReady) throw new Error(dbDisabledReason || '持久库未就绪');
  const tasks = Array.isArray(input?.tasks) ? input.tasks.slice(0, 40) : [];
  const now = C().nowISO();
  const statements = [];
  const known = new Set();
  for (const t of tasks) {
    if (!t || typeof t.task_key !== 'string' || !t.task_key) continue;
    known.add(t.task_key);
    statements.push({ sql: `INSERT INTO tasks (task_key, group_id, name, schedule_id, cron_expr, timezone, execution, status, device, last_run_json, verified_at, source) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(task_key) DO UPDATE SET group_id=excluded.group_id, name=excluded.name, schedule_id=excluded.schedule_id, cron_expr=excluded.cron_expr, timezone=excluded.timezone, execution=excluded.execution, status=excluded.status, device=excluded.device, last_run_json=excluded.last_run_json, verified_at=excluded.verified_at, source=excluded.source`,
      params: [t.task_key.slice(0, 64), C().clampText(t.group_id, 8), C().clampText(t.name, 120), C().clampText(t.schedule_id, 64), C().clampText(t.cron, 40) || null, C().clampText(t.timezone, 40) || null, C().clampText(t.execution, 16) || 'agent', C().clampText(t.status, 16) || 'unknown', C().clampText(t.device, 64), JSON.stringify(t.last_run || null), now, C().clampText(t.source, 40) || 'host-verified'] });
  }
  if (statements.length) await dbBatch(statements);
  return { ok: true, synced: statements.length, verified_at: now, note: '任务状态来自宿主调度读回；不是插件缓存冒充的宿主真相。' };
}
async function tasksList() {
  await boot();
  if (!dbReady) return [];
  return dbSelect('SELECT * FROM tasks ORDER BY group_id, task_key', []);
}

/* ---------------- 行情采集管线 ---------------- */
async function loadSnapshotCache() {
  if (!snapshot) try { const kv = await (await fetch('/kv')).json(); if (kv?.snapshot?.quotes) snapshot = kv.snapshot; } catch (_) {}
  if (snapshot) {
    /* 读取时按 5 个日历日重新判定陈旧，避免把旧缓存看成当前盘面 */
    snapshot = { ...snapshot, quotes: snapshot.quotes.map(q => ({ ...q, status: q.status === 'available' && (!Number.isFinite(Date.parse(q.observedAt)) || Date.now() - Date.parse(q.observedAt) > 5 * 86400000) ? 'stale' : q.status })) };
  }
  return snapshot || { fetchedAt: null, quotes: [], indices: [], macro: [], errors: [], note: '尚未获取行情。' };
}
/* 缺新数据标的的承接：有上次缓存 → 保留数值并标陈旧；从未接入 → missing 占位（不找 Yahoo 顶替）。 */
function carriedQuote(item, previous, error) {
  const old = (previous.quotes || []).find(q => q.symbol === item.symbol);
  if (old) return { ...old, status: 'stale', error: error || '本轮未取到新日线', series: [] };
  return { ...item, status: 'missing', close: null, asOf: null, series: [], error: error || '尚未接入日线（默认不使用 Yahoo 兜底）' };
}
function fullEquityQuote(item, fetched, stored) {
  /* now 显式取本模块时钟：陈旧判定与 desk 其余时间逻辑同源（生产环境与 market.js 同一沙盒同一时钟） */
  const q = M().computeQuoteFromSeries(item, fetched.raw, fetched.adjusted, Date.now());
  const end = fetched.adjusted?.at(-1)?.date;
  if (!q.basis.startsWith('回报与曲线：供应商复权收盘') || end !== q.asOf) {
    throw new Error('全窗口未返回完整同口径复权行情');
  }
  const old = stored?.observations || [];
  const cutoff = new Date(Date.now() - M().INCREMENTAL.FULL_WINDOW_DAYS * 86400000).toISOString().slice(0, 10);
  const newDates = new Set(fetched.adjusted.map(p => p.date));
  if (old.some(p => p.date > cutoff && !newDates.has(p.date))) {
    throw new Error('全窗口缺少缓存中已有的交易日，保留原历史待复查');
  }
  return { ...q, series: fetched.adjusted, replacesStored: old.length > 0 };
}
async function refresh(callId) {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    await boot();
    await ready;
    const previous = await loadSnapshotCache();
    const quotes = [], indices = [], macro = [], errors = [];
    const startedAt = C().nowISO();
    const runId = 'run-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    /* 0) 节点诊断探针：区分「worker 起不来」与「某方法慢」 */
    try {
      const ping = await cindy.node.request({ method: 'ping', params: {}, timeoutMs: 12000 });
      nodeDiag.ping = ping.ok ? ('ok ' + (ping.result?.node || '')) : ('fail ' + (ping.message || ''));
    } catch (e) { nodeDiag.ping = 'error ' + (e.message || e); }
    /* 1) 增量规划：持久库最后日期 ≤30 天新鲜的标的做 10 日重叠增量；首见/缺库/超期 → 全窗口（≈三年）。
     * 全窗口响应按 8 个标的分批（raw+adjusted 双序列约 ≤0.7 MB），增量响应按 12 个分批，
     * 每批独立 allSettled，单批失败不拖垮其余批次。 */
    const equities = M().instruments.filter(i => i.kind !== 'volatility');
    let storedLast = {};
    if (dbReady) {
      try {
        const rows = await dbSelect(`SELECT key, latest_date FROM series WHERE key IN (${equities.map(i => C().sqlText(i.symbol)).join(',')})`);
        for (const r of rows) if (r.key && r.latest_date) storedLast[r.key] = r.latest_date;
      } catch (e) { errors.push({ source: '增量规划', error: '读取最后日期失败，按全窗口处理：' + String(e.message || e).slice(0, 120) }); }
    }
    const plan = M().planWindows(storedLast, Date.now());
    const incrementalSymbols = equities.filter(i => plan.starts[i.symbol]).map(i => i.symbol);
    const fullSymbols = equities.filter(i => !plan.starts[i.symbol]).map(i => i.symbol);
    const alpacaBatches = [];
    for (let i = 0; i < fullSymbols.length; i += 8) alpacaBatches.push(fullSymbols.slice(i, i + 8));
    for (let i = 0; i < incrementalSymbols.length; i += 12) alpacaBatches.push(incrementalSymbols.slice(i, i + 12));
    const fetchedBy = new Map();
    const alpacaResults = await Promise.allSettled(alpacaBatches.map(async symbols => {
      const local = await cindy.node.request({ method: 'market.refresh', params: { symbols, starts: plan.starts, rawWindowDays: plan.rawWindowDays }, timeoutMs: 90000, ...(callId ? { callId } : {}) });
      if (!local.ok || !Array.isArray(local.result?.quotes)) throw new Error(local.message || '本机行情连接未返回数据');
      for (const q of local.result.quotes) if (symbols.includes(q.symbol)) fetchedBy.set(q.symbol, q);
      return local.result.quotes.length;
    }));
    const alpacaTotalBatches = alpacaBatches.length;
    const alpacaOkBatches = alpacaResults.filter(r => r.status === 'fulfilled').length;
    for (const result of alpacaResults) {
      if (result.status === 'rejected') errors.push({ source: 'Alpaca SIP', error: '本机行情批次不可用：' + (result.reason?.message || '').slice(0, 160) });
    }
    /* 2) 整轮 Alpaca 全失败 → 不冒充本轮成功：行情保留上次快照（真实旧时点 + degraded 标记），
     * CBOE/FRED 仍独立刷新；不以其他来源顶替行情。 */
    if (!alpacaOkBatches) {
      const msg = 'Alpaca 拉取失败（' + String(alpacaResults[0]?.reason?.message || '全部批次不可用').slice(0, 160) + '）；行情保留上次快照，数据时点 ' + (previous.fetchedAt || '无') + '，不以其他来源顶替；CBOE/FRED 独立刷新。';
      try {
        const idx = await cindy.node.request({ method: 'market.indices', params: {}, timeoutMs: 110000, ...(callId ? { callId } : {}) });
        if (!idx.ok || !idx.result) throw new Error(idx.message || '指数/宏观源未返回');
        indices.push(...(idx.result.indices || []));
        macro.push(...(idx.result.macro || []));
        for (const e of (idx.result.errors || [])) errors.push(e);
      } catch (e) {
        errors.push({ source: 'CBOE/FRED 节点', error: String(e.message || e).slice(0, 160) });
        indices.push(...(previous.indices || []).map(i => ({ ...i, carried: true })));
        macro.push(...(previous.macro || []).map(m => ({ ...m, carried: true })));
      }
      const carried = (previous.quotes || []).map(q => q.status === 'missing' ? q : { ...q, status: 'stale', error: 'Alpaca 本轮失败，保留上次数据', series: [] });
      snapshot = { fetchedAt: previous.fetchedAt || null, degraded: true, quotes: carried, indices, macro, errors: [...errors, { source: 'Alpaca', error: msg }], note: msg };
      try {
        const cached = { ...snapshot, quotes: snapshot.quotes.map(({ series, ...q }) => q), indices: snapshot.indices.map(({ rows, ...i }) => ({ ...i, latest: rows?.at(-1) || i.latest || null, points: rows?.length ?? i.points ?? 0 })), macro: snapshot.macro.map(({ rows, ...m }) => ({ ...m, latest: rows?.at(-1) || m.latest || null, points: rows?.length ?? m.points ?? 0 })) };
        await kvMergePut({ snapshot: cached });
      } catch (_) { /* 降级快照缓存失败不阻塞回执 */ }
      if (dbReady) {
        const series = [];
        for (const idx of indices) if (!idx.carried) series.push({ key: idx.key, label: idx.label, provider: idx.provider || 'CBOE 官方 CSV', unit: idx.unit, basis: idx.provider ? '兜底口径；来源变化时口径在卡上标明' : 'CBOE 日收盘；VVIX 为单列 CSV 单独解析', source_url: idx.url || null, status: 'ok', observations: M().toObservations(idx.rows, 'close', 1100) });
        for (const m of macro) if (!m.carried) series.push({ key: m.key, label: m.label, provider: 'FRED', unit: m.unit, basis: 'FRED 日频序列；缺失值跳过不插值', source_url: m.url, status: 'ok', observations: M().toObservations(m.rows, 'value', 1100) });
        try { if (series.length) await ingestBatch({ batch_id: 'market-' + new Date().toISOString().slice(0, 10) + '-degraded', kind: 'market', data_cutoff: snapshot.fetchedAt, coverage: { denominator: M().instruments.length, succeeded: indices.length + macro.length, missing: [], errors: errors.slice(0, 20) }, series }); } catch (_) {}
        await recordRun({ id: runId, task_key: 'market-refresh', started_at: startedAt, finished_at: C().nowISO(), status: 'failed', errors: [{ source: 'Alpaca', error: msg.slice(0, 200) }], summary: msg });
      }
      return snapshot;
    }
    /* 3) 与持久库序列合并 + 统一计算指标（与 parseChart 同源口径）。
     * 增量门槛 incrementalAdmissible：provider 同口径、持久库与增量有非空有效重叠、复权最新 ≥ 未复权最新；
     * 未达标或复权重叠值不一致（股息/拆分重算）或增量短窗复权缺失（不得改用未复权口径）→ 整段重取替换，不静默拼接。 */
    const refetch = [];
    for (const item of equities) {
      const fq = fetchedBy.get(item.symbol);
      if (!fq) { quotes.push(carriedQuote(item, previous)); continue; }
      const incremental = !!(plan.starts[item.symbol] && dbReady);
      try {
        const stored = dbReady ? (await getSeriesMap([item.symbol], 1200))[item.symbol] : null;
        if (incremental) {
          const gate = M().incrementalAdmissible(stored, fq);
          if (!gate.ok) { refetch.push(item, gate.reasons.join('；')); continue; }
        }
        let mergedSeries = fq.adjusted;
        if (incremental) {
          const m = M().mergeQuoteSeries(stored.observations, fq.adjusted);
          if (m.inconsistent) { refetch.push(item, '复权重叠值不一致（供应商重算复权历史）'); continue; }
          mergedSeries = m.series;
        }
        const q = incremental ? M().computeQuoteFromSeries(item, fq.raw, mergedSeries, Date.now()) : fullEquityQuote(item, fq, stored);
        /* 指标只用 110 日 raw 窗口计算；序列必须显式回填完整合并/复权序列，三年深度不缩水 */
        if (incremental && !/^回报与曲线：供应商复权收盘/.test(q.basis)) { refetch.push(item, '增量短窗复权缺失，不得改用未复权口径'); continue; }
        quotes.push({ ...q, series: mergedSeries, provider: fq.provider, sourceUrl: fq.sourceUrl, freshnessNote: fq.freshnessNote, incremental: incremental ? true : undefined });
      } catch (e) { quotes.push(carriedQuote(item, previous, String(e.message || e).slice(0, 120))); }
    }
    if (refetch.length) {
      /* refetch 内为 [item, reason] 成对元素；整段重取按 ≤8 标的分批（与全窗口批次同上限） */
      const refetchItems = [], refetchReasons = [];
      for (let i = 0; i < refetch.length; i += 2) { refetchItems.push(refetch[i]); refetchReasons.push(String(refetch[i + 1] || '')); }
      const refetchSymbols = refetchItems.map(i => i.symbol);
      const refetchBatches = [];
      for (let i = 0; i < refetchItems.length; i += 8) refetchBatches.push(refetchItems.slice(i, i + 8));
      const refetchedBy = new Map();
      const secondResults = await Promise.allSettled(refetchBatches.map(async items => {
        const symbols = items.map(i => i.symbol);
        const second = await cindy.node.request({ method: 'market.refresh', params: { symbols, starts: {}, rawWindowDays: plan.rawWindowDays }, timeoutMs: 90000, ...(callId ? { callId } : {}) });
        if (!second.ok || !Array.isArray(second.result?.quotes)) throw new Error(second.message || '整段重取未返回数据');
        return second.result.quotes.filter(q => symbols.includes(q.symbol));
      }));
      for (const r of secondResults) {
        if (r.status === 'fulfilled') for (const q of r.value) refetchedBy.set(q.symbol, q);
        else errors.push({ source: '增量口径', error: '整段重取批次失败：' + String(r.reason?.message || '').slice(0, 140) });
      }
      for (let i = 0; i < refetchItems.length; i++) {
        const item = refetchItems[i];
        const fq = refetchedBy.get(item.symbol);
        if (!fq) { quotes.push(carriedQuote(item, previous)); continue; }
        try {
          const stored = dbReady ? (await getSeriesMap([item.symbol], 1200))[item.symbol] : null;
          const q = fullEquityQuote(item, fq, stored);
          quotes.push({ ...q, series: fq.adjusted, provider: fq.provider, sourceUrl: fq.sourceUrl, freshnessNote: fq.freshnessNote, refetched: true,
            revisionNote: '增量门槛未过（' + refetchReasons[i] + '）：该标的整段重取替换，未与旧序列拼接。' });
        } catch (e) { quotes.push(carriedQuote(item, previous)); }
      }
      errors.push({ source: '增量口径', error: '整段重取替换（不静默拼接）：' + refetchSymbols.join(', ') });
    }
    /* 4) CBOE 指数 + FRED 宏观：节点进程经本机代理取（原路径不动；缺项如实保留缺口，不找 Yahoo 顶替） */
    try {
      const idx = await cindy.node.request({ method: 'market.indices', params: {}, timeoutMs: 110000, ...(callId ? { callId } : {}) });
      if (!idx.ok || !idx.result) throw new Error(idx.message || '指数/宏观源未返回');
      indices.push(...(idx.result.indices || []));
      macro.push(...(idx.result.macro || []));
      for (const e of (idx.result.errors || [])) errors.push(e);
    } catch (e) { errors.push({ source: 'CBOE/FRED 节点', error: String(e.message || e).slice(0, 160) + '；节点诊断 ping=' + nodeDiag.ping + '，status=' + (nodeDiag.lastStatus || '未知') }) }
    quotes.sort((a, b) => M().instruments.findIndex(x => x.symbol === a.symbol) - M().instruments.findIndex(x => x.symbol === b.symbol));
    snapshot = { fetchedAt: C().nowISO(), quotes, indices, macro, errors,
      note: 'Alpaca SIP 日线增量更新（10 日重叠修订；复权口径变化整段重取不拼接；缺历史自动补全窗口；批次 ' + alpacaOkBatches + '/' + alpacaTotalBatches + '）；CBOE 官方 CSV 提供 VIX/VIX3M/VVIX；FRED 提供利率/利差/美元（经本机代理）。默认不使用 Yahoo；未接通的槽位如实保留缺口。' };
    try {
      /* KV 只存轻量元数据：图表序列一律走 Library 持久库（series 通道），避免 64KB 上限。
       * 写入必须走 kvMergePut：直接 POST {snapshot} 会把恢复标记等其它键整键抹掉。 */
      const cached = { ...snapshot, quotes: snapshot.quotes.map(({ series, ...q }) => q), indices: snapshot.indices.map(({ rows, ...i }) => ({ ...i, latest: rows.at(-1) || null, points: rows.length })), macro: snapshot.macro.map(({ rows, ...m }) => ({ ...m, latest: rows.at(-1) || null, points: rows.length })) };
      await kvMergePut({ snapshot: cached });
    } catch (e) { snapshot.storageWarning = '快照缓存保存失败；本次显示有效，重开后需重新刷新：' + e.message; }
    /* 5) 观测入库（增量只写新增/修订日期段，行级 REPLACE 幂等）+ 运行记录 */
    let ingestReceipt = null;
    if (dbReady) {
      const series = [];
      for (const q of quotes) {
        if (!Array.isArray(q.series) || q.series.length < 2) continue;
        const full = q.refetched || !plan.starts[q.symbol];
        const cutoff = full ? null : new Date(Date.parse(plan.starts[q.symbol]) - 2 * 86400000).toISOString().slice(0, 10);
        const windowed = full ? q.series : q.series.filter(p => p.date >= cutoff);
        const obs = (windowed.length >= 2 ? windowed : q.series).map(p => ({ date: p.date, value: p.value }));
        /* 全量修订/换口径（refetched）→ 整段原子替换旧观测；普通增量只写实际下载窗口段 */
        series.push({ key: q.symbol.replace('^', ''), label: q.label, provider: q.provider || 'Alpaca SIP', unit: q.currency || null, basis: q.basis, source_url: q.sourceUrl, status: q.status === 'available' ? 'ok' : 'stale', observations: obs });
      }
      for (const idx of indices) series.push({ key: idx.key, label: idx.label, provider: idx.provider || 'CBOE 官方 CSV', unit: idx.unit, basis: idx.provider ? '兜底口径；来源变化时口径在卡上标明' : 'CBOE 日收盘；VVIX 为单列 CSV 单独解析', source_url: idx.url || null, status: 'ok', observations: M().toObservations(idx.rows, 'close', 1100) });
      for (const m of macro) series.push({ key: m.key, label: m.label, provider: 'FRED', unit: m.unit, basis: 'FRED 日频序列；缺失值跳过不插值', source_url: m.url, status: 'ok', observations: M().toObservations(m.rows, 'value', 1100) });
      const usable = quotes.filter(q => q.status !== 'missing');
      /* 全量替换权限只随内部调用传递；公开 ingest_batch 工具入口拿不到该参数 */
      const replaceKeys = new Set(quotes.filter(q => q.replacesStored).map(q => q.symbol.replace('^', '')));
      try {
        ingestReceipt = await ingestBatch({ batch_id: 'market-' + new Date().toISOString().slice(0, 10), kind: 'market', data_cutoff: snapshot.fetchedAt,
          coverage: { denominator: M().instruments.length, succeeded: usable.length + indices.length + macro.length, missing: quotes.filter(q => q.status === 'missing').map(q => q.symbol), errors: errors.slice(0, 20) },
          series }, { replaceKeys });
      } catch (e) { errors.push({ source: 'desk.sqlite', error: String(e.message || e).slice(0, 200) }); }
      await recordRun({ id: runId, task_key: 'market-refresh', started_at: startedAt, finished_at: C().nowISO(), status: 'success', coverage: { denominator: M().instruments.length, succeeded: usable.length }, errors: errors.slice(0, 20), summary: `行情刷新：可用 ${usable.length}/${M().instruments.length}（增量 ${incrementalSymbols.length} 标的，批次 ${alpacaOkBatches}/${alpacaTotalBatches}），指数 ${indices.length}/3，宏观 ${macro.length}/4，错误 ${errors.length}` });
    }
    return snapshot;
  })().finally(() => { inFlight = null; });
  return inFlight;
}

/* ---------------- 日记分析的行情与事实材料（desk-journal 经 ctx.marketBrief 调用） ---------------- */
/* 只读：把持久库里已有的日线与官方事实整理成带「数据日期 + 来源」的文字，供五步分析引用关键位置。
 * 不取新行情、不估值、不判断；缺数据写「未接入」。任何失败都返回 null，调用方按「没有行情材料」处理。 */
const BRIEF_LIMITS = { text: 9000, facts: 18, factDays: 30 };
const BRIEF_CONTEXT = [
  ['SPY', '标普500'], ['QQQ', '纳斯达克100'], ['IWM', '罗素2000'], ['VIX', 'VIX隐含波动'], ['VIX3M', 'VIX3M'],
  ['DGS10', '美债10年收益率%'], ['BAMLH0A0HYM2', '高收益债利差%'], ['SEMIS_AI', '半导体情绪·AI'],
  ['SEMIS_BROAD', '半导体情绪·广义'], ['SEMIS_CYCLE', '半导体情绪·周期'], ['GLD', '黄金'], ['SLV', '白银'], ['SOXX', '半导体ETF']
];
const BRIEF_PRICE_LIKE = new Set(['SPY', 'QQQ', 'IWM', 'GLD', 'SLV', 'SOXX']);
const briefSigned = (v, dp = 2, suffix = '') => v == null || !Number.isFinite(v) ? '—' : (v > 0 ? '+' : '') + v.toFixed(dp) + suffix;
const briefValue = v => v == null || !Number.isFinite(v) ? '—' : (Math.abs(v) >= 1000 ? v.toFixed(0) : v.toFixed(2));
function briefStats(observations) {
  const obs = (observations || []).filter(p => p && C().isDate(p.date) && Number.isFinite(p.value));
  const n = obs.length;
  if (!n) return null;
  const last = obs[n - 1];
  const at = i => obs[Math.max(0, Math.min(n - 1, i))];
  const chg = days => n > days ? (last.value / at(n - 1 - days).value - 1) * 100 : null;
  const yearStart = obs.findIndex(p => p.date >= last.date.slice(0, 4) + '-01-01');
  const win = days => obs.slice(Math.max(0, n - days));
  const hiLo = days => { const w = win(days); return w.length > 1 ? [Math.min(...w.map(p => p.value)), Math.max(...w.map(p => p.value))] : null; };
  const sma = days => n >= days ? win(days).reduce((s, p) => s + p.value, 0) / days : null;
  const dist = v => v ? (last.value / v - 1) * 100 : null;
  return { n, last, d1: chg(1), d21: chg(21), d63: chg(63), ytd: yearStart > 0 ? dist(at(yearStart - 1).value) : null,
    w20: hiLo(20), w60: hiLo(60), w250: hiLo(250), s20: sma(20), s50: sma(50), s200: sma(200), dist,
    diff21: n > 21 ? last.value - at(n - 22).value : null };
}
function briefStale(date) {
  const age = Date.now() - Date.parse(date + 'T00:00:00Z');
  return Number.isFinite(age) && age > 5 * 86400000;
}
async function journalMarketBrief(opts) {
  try {
    await boot();
    const now = C().nowISO();
    const mentioned = [...new Set((opts?.symbols || []).map(s => String(s || '').toUpperCase().trim()).filter(s => /^[A-Z0-9.^-]{1,12}$/.test(s)))];
    const snap = await loadSnapshotCache().catch(() => null);
    let order = (snap?.quotes || []).map(q => q.symbol).filter(Boolean);
    if (order.length < C().POOL.symbols.length) order = [...C().POOL.symbols, ...C().POOL.auxiliary, 'GLD', 'SLV', 'CPER'];
    /* 默认只带研究池、辅助观察与金银铜；板块 ETF 等其余标的只在日记里提到时才带上 */
    const core = new Set([...C().POOL.symbols, ...C().POOL.auxiliary, 'GLD', 'SLV', 'CPER', ...mentioned]);
    order = [...new Set(order)].filter(s => core.has(s));
    order.sort((a, b) => Number(mentioned.includes(b)) - Number(mentioned.includes(a)));
    const labels = new Map((snap?.quotes || []).map(q => [q.symbol, String(q.label || '').split('·')[0].trim()]));
    const seriesMap = dbReady ? await getSeriesMap([...order, ...BRIEF_CONTEXT.map(([k]) => k)], 320) : {};
    const dates = Object.values(seriesMap).map(s => s?.observations?.at(-1)?.date).filter(Boolean).sort();
    const fingerprint = dates.length ? dates[dates.length - 1] : 'no-market-' + now.slice(0, 10);
    const lines = [];
    let used = 0;
    const push = line => { used += line.length + 1; lines.push(line); };
    push(`生成时间 ${now}。以下数字只读整理自 Desk 持久库：日线收盘（不是实时报价），每行带数据日期与来源；未接入的如实写「未接入」。`);
    push('【大盘与状态】最新值（数据日，来源）｜较 21 个交易日前');
    for (const [key, label] of BRIEF_CONTEXT) {
      const s = seriesMap[key], st = s ? briefStats(s.observations) : null;
      /* 价格类给涨跌百分比；利率、利差、波动与情绪给点位差 */
      const change = st ? (BRIEF_PRICE_LIKE.has(key) ? briefSigned(st.d21, 1, '%') : briefSigned(st.diff21)) : '';
      push(st ? `${label} ${briefValue(st.last.value)}（${st.last.date}，${s.provider || '来源未标'}）${briefStale(st.last.date) ? '［数据已陈旧］' : ''}｜${change}`
        : `${label}：未接入`);
    }
    push('【标的日线结构】收盘（数据日，来源）｜1日 21日 3月 年初至今｜20日低-高｜60日低-高｜250日低-高｜SMA20 SMA50 SMA200（括号内为收盘距该均线%）');
    const skipped = [];
    for (const sym of order) {
      const s = seriesMap[sym], st = s ? briefStats(s.observations) : null;
      const line = st
        ? `${sym}${labels.get(sym) ? ' ' + labels.get(sym).slice(0, 14) : ''}${mentioned.includes(sym) ? '〔日记提到〕' : ''} ${briefValue(st.last.value)}（${st.last.date}，${s.provider || '来源未标'}）${briefStale(st.last.date) ? '［数据已陈旧］' : ''}｜${briefSigned(st.d1, 1, '%')} ${briefSigned(st.d21, 1, '%')} ${briefSigned(st.d63, 1, '%')} ${briefSigned(st.ytd, 1, '%')}｜${st.w20 ? st.w20.map(briefValue).join('-') : '—'}｜${st.w60 ? st.w60.map(briefValue).join('-') : '—'}｜${st.w250 ? st.w250.map(briefValue).join('-') : '—'}｜${[st.s20, st.s50, st.s200].map(v => v ? `${briefValue(v)}(${briefSigned(st.dist(v), 1, '%')})` : '—').join(' ')}`
        : `${sym}${mentioned.includes(sym) ? '〔日记提到〕' : ''}：未接入日线`;
      /* 上限优先留给日记提到的标的；超出上限的其余标的只报名字 */
      if (used + line.length > BRIEF_LIMITS.text - 1500 && !mentioned.includes(sym)) { skipped.push(sym); continue; }
      push(line);
    }
    if (skipped.length) push(`（篇幅上限，省略 ${skipped.length} 个标的的日线结构：${skipped.join(' ')}）`);
    if (dbReady) {
      const since = new Date(Date.now() - BRIEF_LIMITS.factDays * 86400000).toISOString();
      const facts = await listUpdates({ view: 'updates', from: since, limit: 120 });
      const bySymbol = new Map(); const general = [];
      for (const m of facts) {
        const text = `${fmtShortDay(m.event_time || m.created_at)} ${C().clampText(m.title, 90)}`;
        if (m.symbols?.length) { for (const sym of m.symbols.slice(0, 3)) { if (!bySymbol.has(sym)) bySymbol.set(sym, []); bySymbol.get(sym).push(text); } }
        else general.push(text);
      }
      const factLines = [];
      for (const [sym, list] of bySymbol) factLines.push(`${sym}：${list.slice(0, 3).join('；')}`);
      if (general.length) factLines.push(`宏观与官方事件：${general.slice(0, 6).join('；')}`);
      push(`【近 ${BRIEF_LIMITS.factDays} 天已入库的官方事实】（事件日期 + 标题；原文与出处见 Desk 消息）`);
      for (const line of factLines.slice(0, BRIEF_LIMITS.facts)) push(line);
      if (!factLines.length) push('（窗口内没有带标的的官方事实）');
    }
    push('【未接入】期权链、期货期限结构、持仓与成本、个股财务明细不在 Desk 库内；需要时写「未知」并列入待补清单。');
    return { ok: true, fingerprint, generated_at: now, text: C().clampText(lines.join('\n'), BRIEF_LIMITS.text), universe: order, mentioned, skipped };
  } catch (e) { return null; }
}
function fmtShortDay(iso) { return typeof iso === 'string' && iso.length >= 10 ? iso.slice(5, 10) : '日期未知'; }

/* 功能模块用的 noteSave：模块按 {text_original, topics, symbols, context} 调用、按 {ok, id} 读回。
 * 策略回测回执靠它自动建「当天回测记录」；不传 note_id 时永远新建一条日记，不覆盖已有原文。 */
async function featureNoteSave(input) {
  const text = typeof input?.text === 'string' ? input.text : input?.text_original;
  const r = await noteSave({ text, topics: input?.topics, symbols: input?.symbols, context: input?.context,
    note_id: input?.note_id, base_revision: input?.base_revision });
  return r && r.ok ? { ...r, ok: true, id: r.note_id } : r;
}

/* ---------------- 夜间固定搬运（零判断） ---------------- */
/* 一次调用完成：行情刷新 → 宏观序列入库 → 到期扫描入库 → 回读核对，只回结论。
 * 数据不经过模型：序列与名单由 Node worker 直接取自宿主脚本产物。任何一步失败只记入
 * problems，其余步照做；重复调用幂等（同 batch_id）。 */
async function nightlySync(callId) {
  const day = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10), ymd = day.replace(/-/g, '');
  const out = { date: day, problems: [] }, problems = out.problems;
  const brief = e => String(e && e.message || e).slice(0, 200);
  try {
    const data = await refresh(callId);
    out.market = { quotes: data.quotes.length, errors: data.errors.length };
    if (data.degraded) problems.push('行情刷新降级：' + JSON.stringify(data.degraded).slice(0, 200));
    if (data.storageWarning) problems.push('行情存储告警：' + String(data.storageWarning).slice(0, 200));
  } catch (e) { problems.push('行情刷新失败：' + brief(e)); }
  let files = null;
  try {
    const r = await cindy.node.request({ method: 'night.files', params: {}, timeoutMs: 90000, maxTotalMs: 600000, ...(callId ? { callId } : {}) });
    if (!r.ok || !r.result) problems.push('夜间取数失败：' + String(r.message || '节点无返回').slice(0, 200));
    else files = r.result;
  } catch (e) { problems.push('夜间取数失败：' + brief(e)); }
  if (files && files.macro && files.macro.ok) {
    const series = (files.macro.series || []).filter(s => s && Array.isArray(s.observations) && s.observations.length);
    try {
      const errors = (files.macro.errors || []).map(e => (e.key || '?') + ': ' + (e.error || ''));
      const r = await ingestBatch({ batch_id: 'macro-' + ymd, kind: 'market', data_cutoff: files.macro.fetched_at, series,
        coverage: { denominator: series.length + errors.length, succeeded: series.length, missing: [], errors },
        sources: [{ root_id: 'fred-cboe-csv', title: 'FRED / CBOE 官方 CSV（本机脚本采集）', provider: 'desk_macro_collect.py' }] });
      if (r.ok === false) throw new Error(r.message);
      const latest = new Map((await dbSelect(`SELECT key, latest_date, latest_value FROM series WHERE key IN (${series.map(s => C().sqlText(s.key)).join(',')})`)).map(x => [x.key, x]));
      const mismatched = series.filter(s => { const l = s.observations.at(-1), row = latest.get(s.key); return !row || row.latest_date !== l.date || Number(row.latest_value) !== Number(l.value); }).map(s => s.key);
      if (r.rejected.length) problems.push('宏观有序列被拒：' + r.rejected.map(x => x.series).join('、'));
      if (mismatched.length) problems.push('宏观入库后回读不一致：' + mismatched.join('、'));
      if (errors.length) out.macro_failed_sources = errors;
      out.macro = { series: series.length, replayed: !!r.replayed, verified: !mismatched.length };
    } catch (e) { problems.push('宏观入库失败：' + brief(e)); }
  } else problems.push('宏观采集失败：' + String((files && files.macro && files.macro.error) || '无产物').slice(0, 200));
  const attention = [];
  if (files && files.expiry && files.expiry.ok) {
    const s = files.expiry.result, n = k => (Array.isArray(s[k]) ? s[k] : []).length;
    try {
      const prev = await dbSelect("SELECT body FROM messages WHERE logical_id LIKE 'expiry-%' AND logical_id < ? ORDER BY created_at DESC LIMIT 1", ['expiry-' + ymd]);
      const before = prev.length ? (/^expired（\d+）：(.+)$/m.exec(prev[0].body) || [null, null])[1] : null;
      const added = before != null ? (s.expired || []).filter(x => !before.split('、').includes(x)) : [];
      const line = k => `${k}（${n(k)}）：${(s[k] || []).join('、')}`;
      const now = C().nowISO();
      const body = ['只读扫描（investment_monitor.state_expiry_scan），未续期任何 Current；处置留 Murphy。',
        line('expired'), line('due_for_review'), line('missing_time_fields'), line('inconsistent'),
        before != null ? (added.length ? '较上一条记录新增到期：' + added.join('、') : '较上一条记录无新增到期') : '库内无更早的到期扫描记录，未作对比'].join('\n');
      const r = await ingestBatch({ batch_id: 'expiry-' + ymd, kind: 'expiry', data_cutoff: now, items: [{ logical_id: 'expiry-' + ymd, kind: 'health', category: 'fact',
        title: `到期扫描 ${day}：expired ${n('expired')} / due ${n('due_for_review')} / 缺时间字段 ${n('missing_time_fields')} / 不一致 ${n('inconsistent')}，${added.length ? '新增到期 ' + added.length + ' 项' : before != null ? '无新增到期' : '无历史对比'}`,
        body, event_time: now, topics: ['到期扫描'], coverage_note: '只读扫描 03_STATE 三个目录的 frontmatter；未自动续期' }] });
      if (r.ok === false) throw new Error(r.message);
      out.expiry = { expired: n('expired'), due_for_review: n('due_for_review'), missing_time_fields: n('missing_time_fields'), inconsistent: n('inconsistent'), added };
      if (added.length) attention.push('新增到期 ' + added.length + ' 项：' + added.join('、'));
    } catch (e) { problems.push('到期扫描入库失败：' + brief(e)); }
  } else problems.push('到期扫描失败：' + String((files && files.expiry && files.expiry.error) || '无产物').slice(0, 200));
  out.ok = problems.length === 0;
  out.notify = !out.ok || attention.length > 0;
  out.message = problems.concat(attention).join('；') || '夜间入库正常：行情已刷新，宏观序列与到期扫描已入库并回读一致。';
  return out;
}

/* ---------------- 工具面 ---------------- */
function featureContext() {
  return { dbSelect, dbBatch, noteSave: featureNoteSave, listUpdates, tasks: cindy.tasks, library: lib, nowISO: C().nowISO,
    now: C().nowISO, node: cindy.node, marketBrief: journalMarketBrief,
    nodeRequest: ({ method, params, timeoutMs }) => cindy.node.request({ method, params,
      timeoutMs: Math.min(timeoutMs || 120000, 120000), ...(timeoutMs > 120000 ? { maxTotalMs: Math.min(timeoutMs, 900000) } : {}) }) };
}

async function handleTool(msg) {
  const args = msg.args || {};
  if (msg.tool === 'restore_marker') return await restoreMarker(args);
  if (msg.tool === 'get_snapshot') {
    const data = await loadSnapshotCache();
    return { ...data, quotes: data.quotes.map(({ series, ...q }) => ({ ...q, observations: series?.length || 0 })), db_ready: dbReady };
  }
  if (msg.tool === 'refresh_market') {
    const data = await refresh(msg.callId);
    return { fetchedAt: data.fetchedAt, degraded: data.degraded || null, errors: data.errors, storageWarning: data.storageWarning || null, quotes: data.quotes.map(({ series, ...q }) => ({ ...q, observations: series?.length || 0 })), indices: data.indices.map(i => ({ key: i.key, latest: i.rows.at(-1), points: i.rows.length })), macro: data.macro.map(i => ({ key: i.key, latest: i.rows.at(-1), points: i.rows.length })), db_ready: dbReady, ingest: null };
  }
  if (msg.tool === 'nightly_sync') return await nightlySync(msg.callId);
  if (msg.tool === 'get_desk_context') return await getDeskContext();
  if (msg.tool === 'ingest_batch') {
    /* 参数形状先体检：缺批次对象/多包一层/字符串化时直接给定位错误，
     * 不走通用校验——否则「batch_id 必须是 4–128 位稳定标识」会让无人值守任务
     * 误以为正文内容触发校验而反复二分探针（2026-11-30 C 组哨兵教训）。
     * 回执只含形状描述，不含任何正文内容。 */
    const shape = args && typeof args === 'object' && !Array.isArray(args) ? args : null;
    let batch = shape && shape.batch !== undefined ? shape.batch : shape;
    if (batch && typeof batch === 'object' && !Array.isArray(batch) && batch.batch && typeof batch.batch === 'object' && !Array.isArray(batch.batch)) {
      throw Object.assign(new Error('ingest_batch 检测到多包了一层：batch 字段里又含一层 batch 对象。请把 {batch_id, kind, items, …} 只放在 batch 字段下（或参数顶层），去掉多余的一层。'), { errorCode: 'BATCH_SHAPE' });
    }
    if (!(batch && typeof batch === 'object' && !Array.isArray(batch) && typeof batch.batch_id === 'string')) {
      let hint;
      if (batch && typeof batch === 'object' && batch.input && typeof batch.input === 'object' && (typeof batch.input.batch_id === 'string' || Array.isArray(batch.input.items))) {
        hint = '检测到批次被放在 input 字段下（那是页面通道的形状）；工具调用请把 {batch_id, kind, items, …} 直接放在参数顶层，或放在 batch 字段下';
      } else if (shape && typeof shape.batch === 'string') {
        hint = 'batch 字段是字符串（疑似把整批 JSON 文本当成了参数）；请解析成对象后放在 batch 字段下';
      } else if (batch && typeof batch === 'object') {
        hint = '取到的对象里没有字符串类型的 batch_id';
      } else if (typeof args === 'string') {
        hint = '参数整体是字符串（疑似把整批 JSON 文本当成了参数）；请解析成对象后放在 batch 字段下';
      } else {
        hint = '参数为空或不是对象';
      }
      throw Object.assign(new Error('ingest_batch 没有收到批次对象：' + hint + '。'), { errorCode: 'BATCH_SHAPE' });
    }
    const r = await ingestBatch(batch);
    if (r && r.ok === false) throw Object.assign(new Error(r.message), { errorCode: r.errorCode });
    return r;
  }
  if (msg.tool === 'list_updates') return { messages: await listUpdates(args), query: args };
  if (msg.tool === 'submit_note_draft') return await noteDraft(args);
  if (msg.tool === 'sync_automation_status') return await syncAutomation(args);
  if (msg.tool === 'save_decision') { const r = await decisionSave(args); if (r && r.ok === false) throw Object.assign(new Error(r.message), { errorCode: r.errorCode }); return r; }
  if (msg.tool === 'list_decisions') return await decisionList(args.view, args);
  if (msg.tool === 'resolve_decision') return await decisionResolve(args);
  if (msg.tool === 'note_decision') return await decisionNote(args);
  if (msg.tool === 'set_risk_settings') { const r = await riskSettingsSet(args); if (r && r.ok === false) throw Object.assign(new Error(r.message), { errorCode: r.errorCode }); return r; }
  if (msg.tool === 'strategy_backtest' || msg.tool === 'list_strategies') {
    if (!dbReady) throw new Error(dbDisabledReason || '持久库未就绪');
    const action = msg.tool === 'strategy_backtest' ? 'strategy.run' : 'strategy.list';
    const result = await DeskStrategy.handle(featureContext(), action, args);
    if (result?.ok === false) throw Object.assign(new Error(result.message), { errorCode: result.errorCode });
    return result;
  }
  if (msg.tool === 'journal_weekly_review') {
    if (!dbReady) throw new Error(dbDisabledReason || '持久库未就绪');
    return DeskJournal.handle('journal.review', args, featureContext());
  }
  if (msg.tool === 'get_discipline') return await disciplineGet(args);
  throw new Error('未知工具：' + msg.tool);
}
cindy.onHostMessage(async msg => {
  if (msg.type === 'event' && msg.name === 'node-status') { nodeDiag.lastStatus = (msg.state || '') + (msg.entry ? '@' + msg.entry : ''); nodeDiag.lastStatusAt = new Date().toISOString(); return; }
  if (msg.type !== 'tool-call') return;
  try { await boot(); const result = await handleTool(msg); await cindy.send({ type: 'tool-result', callId: msg.callId, ok: true, result }); }
  catch (e) { await cindy.send({ type: 'tool-result', callId: msg.callId, ok: false, errorCode: e.errorCode, message: '操作未完成：' + (e.message || e) + '。可重试；已入库内容不受影响。' }); }
});

/* ---------------- 页面通道（BroadcastChannel v2） ---------------- */
const PAGE_ACTIONS = ['snapshot', 'refresh', 'context', 'series', 'messages', 'message.mark', 'notes.list', 'notes.save', 'notes.update', 'notes.draft.accept', 'notes.export', 'tasks.list', 'runs.list', 'decisions.list', 'decisions.resolve', 'journal.analyze', 'journal.analysis', 'journal.review', 'journal.review.latest',
  'strategy.list', 'strategy.save', 'strategy.import', 'strategy.run', 'strategy.status', 'overview.openpage'];
channel.onmessage = async ({ data: m }) => {
  if (m?.type !== 'desk-request' || typeof m.id !== 'string' || !PAGE_ACTIONS.includes(m.action)) return;
  if (replies.has(m.id)) { const cached = replies.get(m.id); if (cached) channel.postMessage(cached); return; }
  replies.set(m.id, null);
  let answer;
  try {
    await boot();
    let result;
    if (m.action.startsWith('journal.') || m.action.startsWith('strategy.')) {
      if (!dbReady) throw new Error(dbDisabledReason || '持久库未就绪');
      result = m.action.startsWith('journal.')
        ? await DeskJournal.handle(m.action, m.input || {}, featureContext())
        : await DeskStrategy.handle(featureContext(), m.action, m.input || {});
    } else switch (m.action) {
      case 'snapshot': result = await loadSnapshotCache(); break;
      case 'refresh': result = await refresh(null); break;
      case 'context': result = await getDeskContext(); break;
      case 'series': result = await getSeriesMap(Array.isArray(m.keys) ? m.keys.slice(0, 12) : [], 1100); break;
      case 'messages': result = { messages: await listUpdates(m.query || {}) }; break;
      case 'message.mark': result = await messageMark(m.input); break;
      case 'notes.list': result = { notes: await noteList(m.query || {}) }; break;
      case 'notes.save': result = await noteSave(m.input || {}); break;
      case 'notes.update': result = await noteUpdate(m.input || {}); break;
      case 'notes.draft.accept': result = await noteAcceptDraft(m.note_id); break;
      case 'notes.export': result = await noteExport(); break;
      case 'tasks.list': result = { tasks: await tasksList() }; break;
      case 'runs.list': result = { runs: await runsList(m.limit) }; break;
      case 'decisions.list': result = await decisionList(m.view || 'pending', m.query || {}); break;
      case 'decisions.resolve': result = await decisionResolve(m.input || {}); break;
      case 'overview.openpage': result = await openOverviewPage(m.input || {}); break;
    }
    answer = { type: 'desk-response', id: m.id, ok: true, result };
  } catch (e) { answer = { type: 'desk-response', id: m.id, ok: false, error: '操作失败：' + (e.message || e) }; }
  replies.set(m.id, answer);
  if (replies.size > 200) replies.delete(replies.keys().next().value);
  channel.postMessage(answer);
};
boot();
