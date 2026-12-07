/* desk-strategy.js — 策略库与可重复回测（策略库 D 组，self-contained）
 * 职责：策略定义版本化保存（原始版本一律保留，AI 建议只出新版本）、
 * 历史回测结果交互导入（含收益曲线；最大回撤与峰谷一律从曲线重算，不复信导入值）、
 * 回测运行编排（daily 引擎走 node RPC、wf_intraday 走显式 CSV 导入）、运行记录与日记关联。
 * 不做：行情抓取（走既有 market 通道）、凭证读取、自动交易、买卖建议。
 *
 * 被 main.js（沙箱）与 tests/*.test.cjs（Node）共同加载（desk-core.js 同款双端模式）。
 *
 * handle(ctx, action, params) 的 ctx 契约（由 main.js 装配）：
 *   ctx.dbSelect(sql, params) → 行数组（同 main.js dbSelect）
 *   ctx.dbBatch(statements)   → 原子批量写（同 main.js dbBatch；失败抛错）
 *   ctx.nodeRequest({method, params, timeoutMs}) → {ok, result?, message?}（cindy.node.request 同形）
 *   ctx.now()                 → 可选，ISO 时钟；缺省真实时钟（测试注入固定时钟）
 *
 * 表结构自备：strategies / strategy_versions / backtest_runs（CREATE TABLE IF NOT EXISTS，
 * 每进程首个动作前以一次原子 batch 建齐；不依赖、不改动 desk-core 迁移清单）。
 * 另复用既有 runs 表写 task_key='strategy-backtest' 一行，供「运行健康」视图。
 *
 * 口径红线（与 catalog.rules 一致）：
 *   - 日线回放不是三版日内规则的检验；旧 −1.5 阈值方向与当前 Z 定义存在数学冲突
 *     （2026-09-03 已记录），引擎与导入都不隐含方向语义；
 *   - 导入结果的 OOS 声明、胜率等一律按导入原样保存并标注来源，只有回撤/峰谷/总收益
 *     由本模块从收益曲线重算（两套实现交叉核验，mismatch 显式保留）。
 */
(function (root) {
  'use strict';

  /* ---------- 常量 ---------- */
  const STRATEGY_KINDS = ['趋势', '短波段', '期权', '杠杆', '事件', '配对观察'];
  const STRATEGY_STATES = ['待定义', '待回测', '已回测', '已否决'];
  const SPEC_ORIGINS = ['user', 'ai_draft', 'import'];
  const RUN_ENGINES = ['daily', 'wf_intraday'];
  const IMPORT_ENGINE = 'import';
  const RUN_STATUSES = ['success', 'failed', 'imported'];
  const LIMITS = {
    name: 80, tag: 24, textField: 2000, ruleField: 500, note: 2000,
    invalidation: 500, documentUrl: 2000,
    equityPoints: 20000, listStrategies: 200, listRuns: 100,
    uiCurvePoints: 2000, autoNoteText: 2000
  };
  const DAILY_DEFAULTS = {
    window: 252, min_points: 120, side: 'long_ratio',
    entry_when: 'below', exit_when: 'above', hold_days: null, cost_bps: 0
  };
  const ENGINE_NOTE_DAILY = '日线简化回放（收盘信号、次日收益计入、零净敞口超额收益口径）：' +
    '不检验日内规则；旧 −1.5 阈值方向与当前 Z 定义存在数学冲突，参数方向全部显式声明。';

  /* ---------- 小工具 ---------- */
  /* 稳定哈希（djb2，32 位十六进制）。desk-core.hashString 的同源副本：本模块刻意不依赖
   * DeskCore（沙箱加载顺序由 main.js 决定），算法与 desk-core 保持一致，不用于安全。 */
  function hashString(input) {
    let h = 5381;
    const s = String(input);
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(16).padStart(8, '0');
  }
  const nowIsoOf = ctx => (ctx && typeof ctx.now === 'function') ? ctx.now() : new Date().toISOString();
  const isDateStr = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) &&
    (() => { const d = new Date(v + 'T00:00:00Z'); return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === v; })();
  const isFiniteNumber = v => typeof v === 'number' && Number.isFinite(v);
  const slugOk = v => typeof v === 'string' && /^[a-z0-9][a-z0-9-]{0,39}$/.test(v);
  const trimCap = (v, max) => {
    if (v == null) return null;
    if (typeof v !== 'string') return undefined;               // undefined = 类型错误
    const t = v.trim();
    return t ? t.slice(0, max) : null;
  };

  /* ---------- 策略定义校验与规范化 ---------- */
  function normalizeSpec(input) {
    const spec = {};
    const textFields = [['name', LIMITS.name], ['kind', 20], ['tag', LIMITS.tag], ['scene', LIMITS.textField],
      ['method', LIMITS.textField], ['mind', LIMITS.textField], ['desc', LIMITS.textField], ['state', 12],
      ['invalidation', LIMITS.invalidation], ['document_url', LIMITS.documentUrl]];
    for (const [key, max] of textFields) {
      const v = trimCap(input[key], max);
      if (v === undefined) return { ok: false, errors: [key + ' 必须是文本'] };
      spec[key] = v;
    }
    const rulesIn = input.rules;
    if (rulesIn == null) spec.rules = null;
    else if (typeof rulesIn !== 'object' || Array.isArray(rulesIn)) return { ok: false, errors: ['rules 必须是对象'] };
    else {
      spec.rules = {};
      for (const key of ['observe', 'confirm', 'entry', 'exit']) {
        const v = trimCap(rulesIn[key], LIMITS.ruleField);
        if (v === undefined) return { ok: false, errors: ['rules.' + key + ' 必须是文本'] };
        spec.rules[key] = v;
      }
    }
    return { ok: true, spec };
  }

  function validateSpec(spec) {
    const errors = [];
    if (!spec.name) errors.push('name 必填（策略名不能为空）');
    if (spec.kind != null && !STRATEGY_KINDS.includes(spec.kind)) errors.push('kind 必须是：' + STRATEGY_KINDS.join('/') + ' 之一');
    if (spec.state != null && !STRATEGY_STATES.includes(spec.state)) errors.push('state 必须是：' + STRATEGY_STATES.join('/') + ' 之一');
    /* document_url：给了就必须是 https 链接（缺省/null 合法——字段可选） */
    if (spec.document_url != null && !/^https:\/\//i.test(spec.document_url)) {
      errors.push('document_url 必须以 https:// 开头（策略文档链接）');
    }
    return { ok: !errors.length, errors };
  }

  /* 读边界规格化：旧版本 spec_json 没有新字段 → 按 null 读（不报错、不造新版本）。 */
  function presentSpec(spec) {
    return { ...(spec || {}), invalidation: (spec && spec.invalidation) != null ? spec.invalidation : null, document_url: (spec && spec.document_url) != null ? spec.document_url : null };
  }

  /* 固定键序的稳定序列化 → 哈希。rules 子对象键序也固定（observe/confirm/entry/exit），
   * 内容相同（含键序不同）的定义不产生新版本。
   * invalidation / document_url 只在【非空】时追加到稳定对象末尾（键序固定）：
   * 不含这两个字段的输入序列化结果与历史版本逐字节一致 → 哈希不变，
   * 旧版本不会因本次字段扩充被误判成需要新版本。 */
  function specHash(spec) {
    const r = spec.rules && typeof spec.rules === 'object' ? spec.rules : {};
    const stable = {
      name: spec.name, kind: spec.kind || '', tag: spec.tag || '',
      scene: spec.scene || '', method: spec.method || '', mind: spec.mind || '', desc: spec.desc || '',
      rules: { observe: r.observe || '', confirm: r.confirm || '', entry: r.entry || '', exit: r.exit || '' },
      state: spec.state || ''
    };
    if (typeof spec.invalidation === 'string' && spec.invalidation.trim()) stable.invalidation = spec.invalidation.trim();
    if (typeof spec.document_url === 'string' && spec.document_url.trim()) stable.document_url = spec.document_url.trim();
    return hashString(JSON.stringify(stable));
  }

  /* ---------- 收益曲线：校验、对齐、回撤重算 ---------- */
  /* 导入/引擎返回的曲线一律先过这里：≥2 点、日期升序严格递增、equity 正有限数。 */
  function validateEquityCurve(raw) {
    const errors = [];
    if (!Array.isArray(raw)) return { ok: false, errors: ['equity_curve 必须是数组'], curve: null };
    if (raw.length < 2) return { ok: false, errors: ['equity_curve 至少 2 个点（当前 ' + raw.length + '）'], curve: null };
    if (raw.length > LIMITS.equityPoints) return { ok: false, errors: ['equity_curve 超过 ' + LIMITS.equityPoints + ' 点上限'], curve: null };
    const curve = [];
    let prev = null;
    for (let i = 0; i < raw.length; i++) {
      const p = raw[i];
      if (!p || typeof p !== 'object') { errors.push('第 ' + i + ' 点必须是对象'); break; }
      if (!isDateStr(p.date)) { errors.push('第 ' + i + ' 点 date 必须是 YYYY-MM-DD'); break; }
      if (!isFiniteNumber(p.equity) || p.equity <= 0) { errors.push('第 ' + i + ' 点 equity 必须是正有限数'); break; }
      if (prev != null && p.date <= prev) { errors.push('第 ' + i + ' 点 date 必须 strictly 升序（' + p.date + ' ≤ ' + prev + '）'); break; }
      prev = p.date;
      curve.push({ date: p.date, equity: p.equity });
    }
    return errors.length ? { ok: false, errors, curve: null } : { ok: true, errors: [], curve };
  }

  /* 峰谷与最大回撤：峰值取「谷前最近一次触及该最高点」的日期（回落起点，eq >= peak 即更新）；
   * 全程无回撤时峰谷为 null。与 node/backtest_daily.py 的 drawdown() 同公式同顺序
   * （IEEE754 下同输入同输出），两套实现互为核验。 */
  function computeDrawdown(curve) {
    if (!Array.isArray(curve) || curve.length < 2) return null;
    let worst = 0;
    let peakDate = null, peakValue = null, valleyDate = null, valleyValue = null, recoveryDate = null;
    let pendingPeakValue = null, pendingPeakDate = null;
    for (const point of curve) {
      const eq = point.equity, d = point.date;
      if (pendingPeakValue == null || eq >= pendingPeakValue) { pendingPeakValue = eq; pendingPeakDate = d; }
      const dd = pendingPeakValue > 0 ? 1 - eq / pendingPeakValue : 0;
      if (dd > worst) {
        worst = dd;
        peakDate = pendingPeakDate; peakValue = pendingPeakValue;
        valleyDate = d; valleyValue = eq;
        recoveryDate = null;
      } else if (worst > 0 && recoveryDate == null && valleyDate != null && eq >= peakValue) {
        recoveryDate = d;
      }
    }
    return {
      max_drawdown: worst,
      peak_date: peakDate, peak_value: peakValue,
      valley_date: valleyDate, valley_value: valleyValue,
      recovery_date: recoveryDate
    };
  }

  const DRAWDOWN_TOL = 1e-6;
  /* 重算 vs 声明值：只有两者都存在才判 mismatch；重算值永远随回执返回。 */
  function verifyDrawdown(curve, claimed) {
    const recomputed = computeDrawdown(curve);
    if (!recomputed) return { recomputed: null, claimed: claimed == null ? null : claimed, match: null, note: '曲线不足 2 点，无法重算' };
    if (!isFiniteNumber(claimed)) return { recomputed, claimed: null, match: null, note: '未声明 max_drawdown，以重算值为准' };
    const match = Math.abs(recomputed.max_drawdown - claimed) <= DRAWDOWN_TOL;
    return {
      recomputed, claimed, match,
      note: match ? '重算一致（容差 1e-6）' : '重算与声明不一致：以重算值为准，声明值保留在 metrics_provided'
    };
  }

  function curveTotals(curve) {
    const first = curve[0].equity, last = curve[curve.length - 1].equity;
    const total = last / first - 1;
    const days = Math.max(1, curve.length - 1);
    const cagr = last > 0 ? Math.pow(last / first, 252 / days) - 1 : null;
    return { total_return: total, cagr, n_points: curve.length, start: curve[0].date, end: curve[curve.length - 1].date };
  }

  /* ---------- 序列读取辅助（daily 引擎） ---------- */
  function sliceObs(rows, start, end) {
    const out = [];
    for (const r of rows) {
      if (start && r.date < start) continue;
      if (end && r.date > end) continue;
      if (!isFiniteNumber(Number(r.value)) || !(Number(r.value) > 0)) continue;
      out.push([r.date, Number(r.value)]);
    }
    out.sort((a, b) => a[0] < b[0] ? -1 : 1);
    return out;
  }
  function alignPair(spy, jnk) {
    const jmap = new Map(jnk);
    const dates = [], spyV = [], jnkV = [];
    for (const [d, v] of spy) {
      if (jmap.has(d)) { dates.push(d); spyV.push(v); jnkV.push(jmap.get(d)); }
    }
    return { dates, spyV, jnkV };
  }

  /* ---------- 表结构（自备、幂等，一次原子 batch 建齐） ---------- */
  const SCHEMA_SQL = [
    'CREATE TABLE IF NOT EXISTS strategies (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)',
    'CREATE TABLE IF NOT EXISTS strategy_versions (strategy_id TEXT NOT NULL, version INTEGER NOT NULL, origin TEXT NOT NULL, spec_json TEXT NOT NULL, spec_hash TEXT NOT NULL, note TEXT, created_at TEXT NOT NULL, UNIQUE (strategy_id, version))',
    'CREATE TABLE IF NOT EXISTS backtest_runs (id TEXT PRIMARY KEY, strategy_id TEXT NOT NULL, version INTEGER NOT NULL, engine TEXT NOT NULL, status TEXT NOT NULL, params_json TEXT, data_json TEXT, metrics_json TEXT, metrics_provided_json TEXT, equity_json TEXT, trades_json TEXT, verification_json TEXT, engine_meta_json TEXT, errors_json TEXT, note_id TEXT, summary TEXT, started_at TEXT NOT NULL, finished_at TEXT, fingerprint TEXT)',
    'CREATE INDEX IF NOT EXISTS idx_strategy_versions ON strategy_versions (strategy_id, version)',
    'CREATE INDEX IF NOT EXISTS idx_backtest_runs_strategy ON backtest_runs (strategy_id, started_at)'
  ];
  const schemaReadySet = new WeakSet();
  async function ensureSchema(ctx) {
    if (schemaReadySet.has(ctx)) return;
    await ctx.dbBatch(SCHEMA_SQL.map(sql => ({ sql, params: [] })));
    /* 旧装（本模块早期建过 backtest_runs、无 fingerprint 列）补列；列已存在时
     * duplicate column 错误吞掉——只吞这一种，其余错误原样上抛。 */
    try {
      await ctx.dbBatch([{ sql: 'ALTER TABLE backtest_runs ADD COLUMN fingerprint TEXT', params: [] }]);
    } catch (e) {
      if (!/duplicate column|already exists/i.test(String(e && e.message || e))) throw e;
    }
    schemaReadySet.add(ctx);
  }

  /* ---------- 运行 id 与 runs 健康行 ---------- */
  /* 运行 id 带进程内单调序号：同策略同毫秒的两次调用也各得一个 id（导入是追加式记录，
   * 每次调用都必须有自己的回执行；id 只作主键，不承担内容指纹职责）。 */
  let runSeq = 0;
  function runIdOf(seed) { return 'bt-' + hashString(seed) + '-' + (++runSeq).toString(36); }

  /* ---------- 重试幂等（内容指纹） ----------
   * 同一确定性内容（同策略版本 + 同参数 + 同数据/曲线）的重复提交返回原回执，不建新 run；
   * 不同内容同毫秒提交各得独立 run（id 唯一性由单调序号保证）；只有成功/已导入的 run
   * 参与命中——失败的 run 不挡重试，重试永远可以再来一次；force_new=true 跳过去重。 */
  async function findIdempotentRun(ctx, fingerprint) {
    const row = (await ctx.dbSelect(
      "SELECT id, engine, status, metrics_json, verification_json, equity_json, note_id, summary, started_at FROM backtest_runs WHERE fingerprint = ? AND status IN ('success', 'imported') ORDER BY started_at DESC LIMIT 1",
      [fingerprint]))[0];
    return row || null;
  }
  async function recordHealthRun(ctx, run) {
    /* 复用既有 runs 表（迁移 v1 起就存在），供运行健康视图与 desk.get_desk_context 计数。 */
    await ctx.dbBatch([{
      sql: 'INSERT OR REPLACE INTO runs (id, task_key, batch_id, started_at, finished_at, status, coverage_json, errors_json, summary) VALUES (?,?,?,?,?,?,?,?,?)',
      params: [run.id, 'strategy-backtest', null, run.started_at, run.finished_at || null,
        run.status === 'imported' ? 'success' : run.status,
        JSON.stringify({ denominator: 1, succeeded: run.status === 'failed' ? 0 : 1 }),
        run.errors_json || '[]', run.summary || null]
    }]);
  }

  /* ---------- action: strategy.save ---------- */
  async function actionSave(ctx, params, nowIso) {
    const norm = normalizeSpec(params || {});
    if (!norm.ok) return { ok: false, errorCode: 'SPEC_INVALID', message: norm.errors.join('；') };
    const spec = norm.spec;
    const v = validateSpec(spec);
    if (!v.ok) return { ok: false, errorCode: 'SPEC_INVALID', message: v.errors.join('；') };
    const origin = params.origin == null ? 'user' : params.origin;
    if (!SPEC_ORIGINS.includes(origin)) return { ok: false, errorCode: 'ORIGIN_INVALID', message: 'origin 必须是：' + SPEC_ORIGINS.join('/') };
    const note = trimCap(params.note, LIMITS.note);
    if (note === undefined) return { ok: false, errorCode: 'SPEC_INVALID', message: 'note 必须是文本' };

    let id = params.id == null ? null : String(params.id);
    if (id != null && !slugOk(id)) return { ok: false, errorCode: 'ID_INVALID', message: 'id 必须是小写字母/数字/连字符、≤40 字符' };
    const hash = specHash(spec);
    /* 先派生自动 id 再查存在：同名自动 id 视为同一策略（同名不同内容 → 新版本）。 */
    if (id == null) id = 's-' + hashString(spec.name).slice(0, 8);
    const existing = await ctx.dbSelect('SELECT id FROM strategies WHERE id = ?', [id]);

    if (existing.length) {
      /* 版本级去重：与该策略【任何】既有版本内容一致都不新建版本行（含回退式重复保存）。 */
      const dup = (await ctx.dbSelect('SELECT version FROM strategy_versions WHERE strategy_id = ? AND spec_hash = ? ORDER BY version LIMIT 1', [id, hash]))[0];
      if (dup) {
        return { ok: true, strategy_id: id, version: dup.version, spec_hash: hash, spec: presentSpec(spec), created: false, idempotent: true, dedup: '与既有 v' + dup.version + ' 内容一致，未新建版本' };
      }
      const latest = (await ctx.dbSelect('SELECT version FROM strategy_versions WHERE strategy_id = ? ORDER BY version DESC LIMIT 1', [id]))[0];
      const nextVersion = (latest ? latest.version : 0) + 1;
      await ctx.dbBatch([
        { sql: 'INSERT INTO strategy_versions (strategy_id, version, origin, spec_json, spec_hash, note, created_at) VALUES (?,?,?,?,?,?,?)', params: [id, nextVersion, origin, JSON.stringify(spec), hash, note, nowIso] },
        { sql: 'UPDATE strategies SET updated_at = ? WHERE id = ?', params: [nowIso, id] }
      ]);
      return { ok: true, strategy_id: id, version: nextVersion, spec_hash: hash, spec: presentSpec(spec), created: false, new_version: true, note: '原版本一律保留；AI 建议请用 origin=ai_draft 出新版本，不覆盖原文' };
    }
    await ctx.dbBatch([
      { sql: 'INSERT INTO strategies (id, created_at, updated_at) VALUES (?,?,?)', params: [id, nowIso, nowIso] },
      { sql: 'INSERT INTO strategy_versions (strategy_id, version, origin, spec_json, spec_hash, note, created_at) VALUES (?,?,?,?,?,?,?)', params: [id, 1, origin, JSON.stringify(spec), hash, note, nowIso] }
    ]);
    return { ok: true, strategy_id: id, version: 1, spec_hash: hash, spec: presentSpec(spec), created: true };
  }

  /* ---------- action: strategy.list ---------- */
  async function actionList(ctx, params) {
    const strategies = await ctx.dbSelect('SELECT id, created_at, updated_at FROM strategies ORDER BY updated_at DESC LIMIT ?', [LIMITS.listStrategies]);
    const versions = await ctx.dbSelect('SELECT strategy_id, version, origin, spec_json, spec_hash, created_at FROM strategy_versions ORDER BY strategy_id, version');
    const runsAgg = await ctx.dbSelect('SELECT strategy_id, COUNT(*) AS runs_count, MAX(started_at) AS last_run_at FROM backtest_runs GROUP BY strategy_id');
    const byStrategy = new Map();
    for (const v of versions) {
      const list = byStrategy.get(v.strategy_id) || [];
      list.push({ version: v.version, origin: v.origin, spec_hash: v.spec_hash, created_at: v.created_at, spec: JSON.parse(v.spec_json) });
      byStrategy.set(v.strategy_id, list);
    }
    const runsByStrategy = new Map(runsAgg.map(r => [r.strategy_id, r]));
    const includeVersions = !!(params && params.include_versions);
    const out = strategies.map(s => {
      const vs = byStrategy.get(s.id) || [];
      const latest = vs[vs.length - 1] || null;
      const runs = runsByStrategy.get(s.id) || {};
      return {
        id: s.id, created_at: s.created_at, updated_at: s.updated_at,
        name: latest ? latest.spec.name : null, kind: latest ? latest.spec.kind : null,
        tag: latest ? latest.spec.tag : null, state: latest ? latest.spec.state : null,
        invalidation: latest ? (latest.spec.invalidation != null ? latest.spec.invalidation : null) : null,
        document_url: latest ? (latest.spec.document_url != null ? latest.spec.document_url : null) : null,
        latest_version: latest ? latest.version : null, versions_count: vs.length,
        runs_count: runs.runs_count || 0, last_run_at: runs.last_run_at || null,
        versions: includeVersions ? vs.map(x => ({ version: x.version, origin: x.origin, spec_hash: x.spec_hash, created_at: x.created_at, spec: presentSpec(x.spec) })) : undefined
      };
    });
    return { ok: true, strategies: out, count: out.length };
  }

  async function loadStrategy(ctx, strategyId, versionWanted) {
    const head = (await ctx.dbSelect('SELECT id FROM strategies WHERE id = ?', [strategyId]))[0];
    if (!head) return { ok: false, errorCode: 'NOT_FOUND', message: '策略不存在：' + strategyId };
    const rows = await ctx.dbSelect('SELECT strategy_id, version, origin, spec_json, spec_hash, created_at FROM strategy_versions WHERE strategy_id = ? ORDER BY version', [strategyId]);
    if (!rows.length) return { ok: false, errorCode: 'NOT_FOUND', message: '策略没有版本记录：' + strategyId };
    const version = versionWanted == null ? rows[rows.length - 1].version : Number(versionWanted);
    const row = rows.find(r => Number(r.version) === version);
    if (!row) return { ok: false, errorCode: 'VERSION_NOT_FOUND', message: '版本不存在：v' + versionWanted + '（可用 ' + rows.map(r => r.version).join(',') + '）' };
    return { ok: true, row, version, spec: JSON.parse(row.spec_json) };
  }

  async function validateNoteId(ctx, noteId) {
    if (noteId == null) return { ok: true };
    const rows = await ctx.dbSelect('SELECT id FROM notes WHERE id = ?', [String(noteId)]);
    return rows.length ? { ok: true } : { ok: false, message: 'note_id 不存在：' + noteId + '（关联日记必须先存在）' };
  }

  /* 回测完成后把结果绑进日记：显式 note_id 已在上面校验；没有 note_id 且未关掉
   * auto_note 时经 ctx.noteSave 自动建一条「当天回测记录」。
   * 契约（交给 main.js 适配）：ctx.noteSave({text_original, topics?, symbols?, context?}) → {ok: true, id}
   * 失败（缺 ctx.noteSave / 返回无 id / 抛错）→ 只把错误写进运行记录 errors_json，
   * 绝不把绑定失败伪装成成功：回执 note_binding.ok=false 原样带错误。 */
  async function bindRunNote(ctx, info) {
    if (typeof ctx.noteSave !== 'function') {
      return { ok: false, auto_created: false, error: 'ctx.noteSave 未提供：仅写入运行记录，未建日记' };
    }
    const text = [
      '【策略库回测】' + info.strategyId + ' v' + info.version + ' · ' + info.engine,
      info.title,
      info.detail,
      'run_id: ' + info.runId,
      info.caveat
    ].filter(Boolean).join('\n').slice(0, LIMITS.autoNoteText);
    try {
      const reply = await ctx.noteSave({
        text_original: text,
        topics: ['策略回测'],
        symbols: info.symbols || [],
        context: { source: 'strategy-backtest', run_id: info.runId, strategy_id: info.strategyId, version: info.version, engine: info.engine }
      });
      const id = reply && reply.ok ? (reply.id || (reply.note && reply.note.id)) : null;
      if (!id) return { ok: false, auto_created: false, error: 'noteSave 未返回 id：' + JSON.stringify(reply).slice(0, 200) };
      return { ok: true, auto_created: true, note_id: String(id) };
    } catch (e) {
      return { ok: false, auto_created: false, error: 'noteSave 失败：' + String(e && e.message || e).slice(0, 200) };
    }
  }

  /* 成功运行/导入收尾：先插运行行，再绑日记；绑定结果原样回填（含失败）。 */
  async function finalizeWithNote(ctx, runRow, params, info) {
    const binding = params.note_id != null
      ? { ok: true, note_id: String(params.note_id), auto_created: false }
      : (params.auto_note === false ? { ok: false, skipped: true, auto_created: false, note: 'auto_note=false：未自动建日记' } : await bindRunNote(ctx, info));
    const sets = [];
    const args = [];
    if (binding.ok && binding.note_id) { sets.push('note_id = ?'); args.push(binding.note_id); }
    if (!binding.ok && !binding.skipped) {
      const merged = JSON.stringify([{ source: 'note_binding', error: binding.error }]);
      sets.push('errors_json = ?'); args.push(merged);
    }
    if (sets.length) {
      args.push(runRow.id);
      await ctx.dbBatch([{ sql: 'UPDATE backtest_runs SET ' + sets.join(', ') + ' WHERE id = ?', params: args }]);
    }
    return binding;
  }

  /* ---------- action: strategy.import ---------- */
  /* equity_curve 可选：≥2 点 → 重算回撤/峰谷；缺省或显式 [] → 无曲线导入，
   * metrics 全部按导入原样保存并标 metrics_source='provided_unverified'（明确空，不冒充重算）。 */
  async function actionImport(ctx, params, nowIso) {
    const p = params || {};
    if (!slugOk(String(p.strategy_id || ''))) return { ok: false, errorCode: 'ID_INVALID', message: 'strategy_id 必填且为合法 slug' };
    const loaded = await loadStrategy(ctx, p.strategy_id, p.version);
    if (!loaded.ok) return loaded;
    const noteCheck = await validateNoteId(ctx, p.note_id);
    if (!noteCheck.ok) return { ok: false, errorCode: 'NOTE_NOT_FOUND', message: noteCheck.message };

    let curve = null;
    const curveRaw = p.equity_curve;
    if (curveRaw == null || (Array.isArray(curveRaw) && curveRaw.length === 0)) {
      curve = null;                                  // 无曲线 / 显式空：都按「明确无曲线」处理
    } else {
      const curveCheck = validateEquityCurve(curveRaw);
      if (!curveCheck.ok) return { ok: false, errorCode: 'CURVE_INVALID', message: curveCheck.errors.join('；') };
      curve = curveCheck.curve;
    }
    const provided = p.metrics && typeof p.metrics === 'object' ? p.metrics : null;
    const pick = key => provided && provided[key] != null ? provided[key] : null;
    /* 回测链接（来源）：{provider, label, url}，url 若提供必须 https://（与策略文档链接同规）。 */
    let source = null;
    if (p.source != null) {
      if (typeof p.source !== 'object' || Array.isArray(p.source)) return { ok: false, errorCode: 'SOURCE_INVALID', message: 'source 必须是 {provider, label, url} 对象' };
      source = {
        provider: trimCap(p.source.provider, 120) || null,
        label: trimCap(p.source.label, 200) || null,
        url: typeof p.source.url === 'string' && p.source.url.trim() ? p.source.url.trim().slice(0, LIMITS.documentUrl) : null
      };
      if (source.url != null && !/^https:\/\//i.test(source.url)) {
        return { ok: false, errorCode: 'SOURCE_INVALID', message: 'source.url 必须以 https:// 开头（回测文档链接）' };
      }
    }

    let metrics, verification, dataInfo;
    if (curve) {
      const totals = curveTotals(curve);
      const dd = computeDrawdown(curve);
      const claimedDd = isFiniteNumber(provided && provided.max_drawdown) ? provided.max_drawdown : null;
      verification = verifyDrawdown(curve, claimedDd);
      metrics = {
        ...totals,
        max_drawdown: dd.max_drawdown,
        peak_date: dd.peak_date, peak_value: dd.peak_value,
        valley_date: dd.valley_date, valley_value: dd.valley_value,
        recovery_date: dd.recovery_date,
        win_rate: pick('win_rate'), oos: pick('oos'),
        metrics_source: 'recomputed_from_curve',
        metrics_note: 'total_return/max_drawdown/峰谷由收益曲线重算；win_rate/oos 等按导入原样保存（来源见 source）。'
      };
      dataInfo = { ...(p.data_range || {}), n_points: curve.length, curve_start: totals.start, curve_end: totals.end, curve: 'present' };
    } else {
      verification = { recomputed: null, claimed: null, match: null, note: '无收益曲线：无回撤数据可重算，导入值未经验证，明确标记 provided_unverified' };
      metrics = {
        total_return: pick('total_return'), max_drawdown: null, peak_date: null, valley_date: null,
        win_rate: pick('win_rate'), oos: pick('oos'),
        n_points: 0,
        metrics_source: 'provided_unverified',
        metrics_note: '无收益曲线：无回撤数据，回撤/峰谷一律置空（不采信导入声明）；其余指标按导入原样保存，未经验证；后续可带曲线重新导入以获得重算值。'
      };
      dataInfo = { ...(p.data_range || {}), n_points: 0, curve: 'empty' };
    }
    /* 重试幂等：同一确定性内容返回原回执。指纹只含内容（曲线/导入指标/范围/参数/显式日记），
     * 不含时钟；自动日记是绑定行为不是内容，不参与指纹。 */
    const fingerprint = hashString(JSON.stringify({
      kind: 'import', strategy_id: p.strategy_id, version: loaded.version,
      curve: curve ? hashString(JSON.stringify(curve)) : 'nocurve',
      provided: provided || null, data_range: p.data_range || null,
      params: p.params || null, note_id: p.note_id != null ? String(p.note_id) : null
    }));
    if (!p.force_new) {
      const prior = await findIdempotentRun(ctx, fingerprint);
      if (prior) {
        const priorMetrics = safeJson(prior.metrics_json);
        return {
          ok: true, run_id: prior.id, strategy_id: p.strategy_id, version: loaded.version,
          idempotent: true, curve_present: !!(priorMetrics && priorMetrics.n_points > 0),
          metrics: priorMetrics, verification: safeJson(prior.verification_json),
          note_id: prior.note_id,
          note: '同一内容此前已导入（' + prior.started_at + '），返回原回执未新建 run；如需强制再导一份用 force_new=true。'
        };
      }
    }
    const runId = runIdOf(['import', p.strategy_id, loaded.version, nowIso, fingerprint].join('|'));
    const summary = curve
      ? ('导入历史结果：' + curve.length + ' 点曲线，' + metrics.start + ' → ' + metrics.end + '，回撤重算 ' + (verification.match === false ? '与声明不一致' : '完成'))
      : '导入历史结果：无收益曲线（明确空）——无回撤数据，指标未经验证（provided_unverified）';
    await ctx.dbBatch([{
      sql: 'INSERT INTO backtest_runs (id, strategy_id, version, engine, status, params_json, data_json, metrics_json, metrics_provided_json, equity_json, trades_json, verification_json, engine_meta_json, errors_json, note_id, summary, started_at, finished_at, fingerprint) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      params: [runId, p.strategy_id, loaded.version, IMPORT_ENGINE, 'imported',
        p.params ? JSON.stringify(p.params).slice(0, 8000) : null,
        JSON.stringify(dataInfo),
        JSON.stringify(metrics),
        provided ? JSON.stringify(provided).slice(0, 8000) : null,
        curve ? JSON.stringify(curve) : null,
        p.trades != null ? JSON.stringify(p.trades).slice(0, 200000) : null,
        JSON.stringify(verification),
        source ? JSON.stringify(source) : null,
        '[]', p.note_id ? String(p.note_id) : null,
        trimCap(p.note, LIMITS.note) || summary,
        p.started_at && typeof p.started_at === 'string' ? p.started_at : nowIso, nowIso, fingerprint]
    }]);
    const binding = await finalizeWithNote(ctx, { id: runId }, p, {
      strategyId: p.strategy_id, version: loaded.version, engine: IMPORT_ENGINE, runId,
      symbols: [],
      title: '导入历史结果（' + (curve ? curve.length + ' 点曲线' : '无曲线') + '）',
      detail: curve
        ? '区间 ' + metrics.start + ' → ' + metrics.end + '，总收益 ' + (metrics.total_return * 100).toFixed(2) + '%，最大回撤 ' + (metrics.max_drawdown * 100).toFixed(2) + '%（峰 ' + metrics.peak_date + ' / 谷 ' + metrics.valley_date + '）'
        : '指标：' + JSON.stringify(metrics).slice(0, 300),
      caveat: verification.match === false ? '注意：导入声明的回撤与重算不一致，以重算为准。' : '导入结果按原样保存；只有带曲线的重算值经过核验。'
    });
    return {
      ok: true, run_id: runId, strategy_id: p.strategy_id, version: loaded.version,
      curve_present: !!curve, metrics, metrics_provided: provided, verification,
      note_binding: binding,
      note: curve ? '回撤与峰谷已从曲线重算；与导入声明不一致时以重算为准，两者都保留。'
        : '无曲线导入：无回撤数据（回撤/峰谷置空不采信声明），其余指标按导入原样保存并标记 provided_unverified。'
    };
  }

  /* ---------- action: strategy.run ---------- */
  async function actionRun(ctx, params, nowIso) {
    const p = params || {};
    const engine = p.engine == null ? 'daily' : p.engine;
    if (!RUN_ENGINES.includes(engine)) return { ok: false, errorCode: 'ENGINE_INVALID', message: 'engine 必须是：' + RUN_ENGINES.join('/') };
    if (!slugOk(String(p.strategy_id || ''))) return { ok: false, errorCode: 'ID_INVALID', message: 'strategy_id 必填且为合法 slug' };
    const loaded = await loadStrategy(ctx, p.strategy_id, p.version);
    if (!loaded.ok) return loaded;
    const noteCheck = await validateNoteId(ctx, p.note_id);
    if (!noteCheck.ok) return { ok: false, errorCode: 'NOTE_NOT_FOUND', message: noteCheck.message };

    const runId = runIdOf(['run', p.strategy_id, loaded.version, engine, nowIso, hashString(JSON.stringify(p))].join('|'));
    const startedAt = nowIso;
    const fail = async (errorCode, message, extra) => {
      const errorsJson = JSON.stringify([{ source: engine, error: String(message).slice(0, 400) }]);
      await ctx.dbBatch([
        { sql: 'INSERT INTO backtest_runs (id, strategy_id, version, engine, status, params_json, data_json, errors_json, note_id, summary, started_at, finished_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', params: [runId, p.strategy_id, loaded.version, engine, 'failed', JSON.stringify(p).slice(0, 8000), extra || null, errorsJson, p.note_id ? String(p.note_id) : null, String(message).slice(0, 300), startedAt, nowIsoOf(ctx)] },
        { sql: 'INSERT OR REPLACE INTO runs (id, task_key, batch_id, started_at, finished_at, status, coverage_json, errors_json, summary) VALUES (?,?,?,?,?,?,?,?,?)', params: [runId, 'strategy-backtest', null, startedAt, nowIsoOf(ctx), 'failed', JSON.stringify({ denominator: 1, succeeded: 0 }), errorsJson, String(message).slice(0, 300)] }
      ]);
      return { ok: false, run_id: runId, errorCode, message };
    };

    if (engine === 'daily') {
      const rows = await ctx.dbSelect(`SELECT series_key, date, value FROM observations WHERE series_key IN ('SPY','JNK') ORDER BY date`);
      const spy = sliceObs(rows.filter(r => r.series_key === 'SPY'), p.start, p.end);
      const jnk = sliceObs(rows.filter(r => r.series_key === 'JNK'), p.start, p.end);
      if (spy.length < 3 || jnk.length < 3) {
        return fail('DATA_MISSING', `SPY/JNK 日线不足（SPY ${spy.length} 点、JNK ${jnk.length} 点）：先 refresh_market 或放宽范围；不冒充数据`);
      }
      const aligned = alignPair(spy, jnk);
      if (aligned.dates.length < 3) return fail('DATA_MISSING', `共同交易日仅 ${aligned.dates.length} 天，不足回放`);
      const sp = p.strategy_params && typeof p.strategy_params === 'object' ? p.strategy_params : {};
      if (sp.entry_z == null) return fail('PARAM_INVALID', 'strategy_params.entry_z 必填：引擎不隐含阈值方向（旧 −1.5 与当前 Z 定义方向冲突，2026-09-03 已记录）');
      const strategySpec = {
        window: sp.window == null ? DAILY_DEFAULTS.window : sp.window,
        min_points: sp.min_points == null ? DAILY_DEFAULTS.min_points : sp.min_points,
        entry_z: sp.entry_z, entry_when: sp.entry_when == null ? DAILY_DEFAULTS.entry_when : sp.entry_when,
        exit_z: sp.exit_z == null ? 0 : sp.exit_z, exit_when: sp.exit_when == null ? DAILY_DEFAULTS.exit_when : sp.exit_when,
        hold_days: sp.hold_days == null ? null : sp.hold_days,
        side: sp.side == null ? DAILY_DEFAULTS.side : sp.side,
        cost_bps: sp.cost_bps == null ? DAILY_DEFAULTS.cost_bps : sp.cost_bps
      };
      /* 重试幂等：指纹含对齐后数据哈希——同请求 + 数据未变 → 返回原回执；
       * 行情刷新后数据变化 → 自然产生新 run；force_new=true 跳过。 */
      const dailyFingerprint = hashString(JSON.stringify({
        kind: 'run', engine: 'daily', strategy_id: p.strategy_id, version: loaded.version,
        spec: strategySpec, range: { start: p.start || null, end: p.end || null },
        data: hashString(JSON.stringify(aligned.dates)) + '|' +
          hashString(JSON.stringify(aligned.spyV)) + '|' + hashString(JSON.stringify(aligned.jnkV))
      }));
      if (!p.force_new) {
        const prior = await findIdempotentRun(ctx, dailyFingerprint);
        if (prior) {
          return {
            ok: true, run_id: prior.id, strategy_id: p.strategy_id, version: loaded.version, engine: 'daily',
            idempotent: true, status: prior.status, metrics: safeJson(prior.metrics_json),
            verification: safeJson(prior.verification_json), note_id: prior.note_id,
            note: '同一请求与同一数据已有成功回执（' + prior.started_at + '），原样返回未重跑；刷新行情后数据哈希变化会产生新 run，或用 force_new=true 强制重跑。'
          };
        }
      }
      const rpcParams = {
        series: {
          SPY: aligned.dates.map((d, i) => [d, aligned.spyV[i]]),
          JNK: aligned.dates.map((d, i) => [d, aligned.jnkV[i]])
        },
        strategy: strategySpec
      };
      let reply;
      try {
        reply = await ctx.nodeRequest({ method: 'backtest.daily', params: rpcParams, timeoutMs: isFiniteNumber(p.timeout_ms) ? p.timeout_ms : 130000 });
      } catch (e) {
        return fail('NODE_UNAVAILABLE', '回测节点不可用：' + String(e && e.message || e).slice(0, 300));
      }
      const result = reply && reply.ok ? (reply.result !== undefined ? reply.result : reply) : null;
      if (!result) return fail('ENGINE_FAILED', '回放引擎失败：' + String((reply && reply.message) || '无结果').slice(0, 300));
      if (!result.ok) return fail('ENGINE_FAILED', '回放引擎报错：' + String(result.error || '未知').slice(0, 300));

      const engineCurve = Array.isArray(result.equity_curve) ? result.equity_curve : null;
      const curveCheck = engineCurve ? validateEquityCurve(engineCurve) : { ok: false, errors: ['引擎未返回收益曲线'] };
      const verification = curveCheck.ok
        ? verifyDrawdown(curveCheck.curve, result.metrics && result.metrics.max_drawdown)
        : { recomputed: null, claimed: null, match: null, note: '引擎曲线无效：' + curveCheck.errors.join('；') };

      const finishedAt = nowIsoOf(ctx);
      const dataInfo = { aligned_days: aligned.dates.length, start: aligned.dates[0], end: aligned.dates[aligned.dates.length - 1], source: 'desk_observations', sufficient: !!(result.data && result.data.sufficient) };
      await ctx.dbBatch([{
        sql: 'INSERT INTO backtest_runs (id, strategy_id, version, engine, status, params_json, data_json, metrics_json, equity_json, trades_json, verification_json, engine_meta_json, errors_json, note_id, summary, started_at, finished_at, fingerprint) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        params: [runId, p.strategy_id, loaded.version, engine, 'success',
          JSON.stringify({ ...strategySpec, _range: { start: p.start || null, end: p.end || null } }),
          JSON.stringify(dataInfo),
          result.metrics ? JSON.stringify(result.metrics) : null,
          curveCheck.ok ? JSON.stringify(curveCheck.curve) : null,
          Array.isArray(result.trades) ? JSON.stringify(result.trades).slice(0, 200000) : null,
          JSON.stringify(verification),
          result.engine_meta ? JSON.stringify(result.engine_meta) : null,
          '[]', p.note_id ? String(p.note_id) : null,
          `日线回放 ${aligned.dates.length} 天（${dataInfo.start}→${dataInfo.end}），交易 ${result.metrics && result.metrics.n_trades != null ? result.metrics.n_trades : '?'} 笔，最大回撤 ${(verification.recomputed ? verification.recomputed.max_drawdown : 0).toFixed(4)}`,
          startedAt, finishedAt, dailyFingerprint]
      }]);
      const binding = await finalizeWithNote(ctx, { id: runId }, p, {
        strategyId: p.strategy_id, version: loaded.version, engine, runId,
        symbols: ['SPY', 'JNK'],
        title: '日线回放（' + dataInfo.start + ' → ' + dataInfo.end + '，' + aligned.dates.length + ' 个共同交易日）',
        detail: `参数 entry_z=${strategySpec.entry_z}（${strategySpec.entry_when}）→ exit_z=${strategySpec.exit_z}（${strategySpec.exit_when}），side=${strategySpec.side}，成本 ${strategySpec.cost_bps}bp；交易 ${result.metrics && result.metrics.n_trades != null ? result.metrics.n_trades : '?'} 笔，胜率 ${result.metrics && result.metrics.win_rate != null ? (result.metrics.win_rate * 100).toFixed(1) + '%' : '—'}，总收益 ${result.metrics ? (result.metrics.total_return * 100).toFixed(2) + '%' : '—'}，最大回撤 ${verification.recomputed ? (verification.recomputed.max_drawdown * 100).toFixed(2) + '%' : '—'}（峰 ${verification.recomputed && verification.recomputed.peak_date || '—'} / 谷 ${verification.recomputed && verification.recomputed.valley_date || '—'}）；SPY 持有基准总收益 ${result.baseline ? (result.baseline.total_return * 100).toFixed(2) + '%' : '—'}`,
        caveat: ENGINE_NOTE_DAILY
      });
      await recordHealthRun(ctx, { id: runId, started_at: startedAt, finished_at: finishedAt, status: 'success', summary: '策略回测（daily）：' + p.strategy_id + ' v' + loaded.version });
      return {
        ok: true, run_id: runId, strategy_id: p.strategy_id, version: loaded.version, engine,
        status: 'success', data: dataInfo, metrics: result.metrics || null,
        baseline: result.baseline || null, trades: result.trades || [],
        equity_curve: curveCheck.ok ? curveCheck.curve : null, verification,
        note_binding: binding,
        engine_meta: result.engine_meta || null, note: ENGINE_NOTE_DAILY
      };
    }

    /* wf_intraday：日内 walk-forward，数据必须显式给（CSV path 或 inline）；持久库没有分钟线。 */
    const runArgs = {
      daily_csv: p.daily_csv, intraday_csv: p.intraday_csv,
      train_days: p.train_days, max_combos: p.max_combos, seed: p.seed, start: p.start, end: p.end
    };
    /* 指纹只含参数：path 型输入按路径参与指纹，文件内容变化检测不到（沙箱无 fs）；
     * 内容可能变了的场景请改内联（内联全文入指纹）或 force_new=true。 */
    const wfFingerprint = hashString(JSON.stringify({ kind: 'run', engine, strategy_id: p.strategy_id, version: loaded.version, args: runArgs }));
    if (!p.force_new) {
      const prior = await findIdempotentRun(ctx, wfFingerprint);
      if (prior) {
        return {
          ok: true, run_id: prior.id, strategy_id: p.strategy_id, version: loaded.version, engine,
          idempotent: true, status: prior.status, metrics: safeJson(prior.metrics_json),
          verification: safeJson(prior.verification_json), note_id: prior.note_id,
          note: '同一 wf 输入已有成功回执（' + prior.started_at + '），原样返回未重跑；path 型 CSV 内容变化不会被指纹检测到——改内联提交或用 force_new=true 强制重跑。'
        };
      }
    }
    let reply;
    try {
      reply = await ctx.nodeRequest({ method: 'backtest.wf', params: runArgs, timeoutMs: isFiniteNumber(p.timeout_ms) ? p.timeout_ms : 900000 });
    } catch (e) {
      return fail('NODE_UNAVAILABLE', '回测节点不可用：' + String(e && e.message || e).slice(0, 300));
    }
    const result = reply && reply.ok ? (reply.result !== undefined ? reply.result : reply) : null;
    if (!result) return fail('ENGINE_FAILED', 'wf 引擎失败：' + String((reply && reply.message) || '无结果').slice(0, 300));
    if (!result.ok) return fail('ENGINE_FAILED', 'wf 引擎报错：' + String((result.summary && result.summary.error) || result.error || '未知').slice(0, 300));
    const summary = result.summary || {};
    const finishedAt = nowIsoOf(ctx);
    const metrics = {
      oos: {
        day_n: summary.oos_day_n != null ? summary.oos_day_n : null,
        event_n: summary.oos_event_n != null ? summary.oos_event_n : null,
        weighted_win_rate: summary.oos_weighted_win_rate != null ? summary.oos_weighted_win_rate : null,
        weighted_mean_signed_bps: summary.oos_weighted_mean_signed_bps != null ? summary.oos_weighted_mean_signed_bps : null
      },
      range: summary.range || { start: p.start || null, end: p.end || null },
      params_chosen: summary.most_frequent_selected_params || null,
      warning: summary.warning || 'Only walk-forward results should be treated as out-of-sample evidence.',
      metrics_note: 'OOS 指标来自引擎 walk_forward 汇总；本引擎无收益曲线，回撤重算不适用。'
    };
    await ctx.dbBatch([{
      sql: 'INSERT INTO backtest_runs (id, strategy_id, version, engine, status, params_json, data_json, metrics_json, verification_json, engine_meta_json, errors_json, note_id, summary, started_at, finished_at, fingerprint) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      params: [runId, p.strategy_id, loaded.version, engine, 'success',
        JSON.stringify({ train_days: p.train_days || null, max_combos: p.max_combos || null, seed: p.seed || null, start: p.start || null, end: p.end || null, daily_csv: p.daily_csv && p.daily_csv.path ? String(p.daily_csv.path) : 'inline', intraday_csv: p.intraday_csv && p.intraday_csv.path ? String(p.intraday_csv.path) : 'inline' }),
        JSON.stringify({ source: 'csv_import', intraday_days: summary.intraday_days, intraday_rows: summary.intraday_rows, daily_rows: summary.daily_rows }),
        JSON.stringify(metrics),
        JSON.stringify({ match: null, note: 'walk-forward 无收益曲线：回撤重算不适用' }),
        result.engine_meta ? JSON.stringify(result.engine_meta) : null,
        '[]', p.note_id ? String(p.note_id) : null,
        `日内 walk-forward：OOS ${metrics.oos.day_n != null ? metrics.oos.day_n : '?'} 日 / ${metrics.oos.event_n != null ? metrics.oos.event_n : '?'} 事件`,
        startedAt, finishedAt, wfFingerprint]
    }]);
    const binding = await finalizeWithNote(ctx, { id: runId }, p, {
      strategyId: p.strategy_id, version: loaded.version, engine, runId,
      symbols: ['SPY', 'JNK'],
      title: '日内 walk-forward（固定范围 ' + (p.start || '全量') + ' → ' + (p.end || '末尾') + '）',
      detail: `train_days=${p.train_days || '默认'}、max_combos=${p.max_combos || '默认'}、seed=${p.seed || 42}；OOS ${metrics.oos.day_n != null ? metrics.oos.day_n : '?'} 日 / ${metrics.oos.event_n != null ? metrics.oos.event_n : '?'} 事件` + (metrics.oos.weighted_win_rate != null ? `，OOS 加权胜率 ${(metrics.oos.weighted_win_rate * 100).toFixed(1)}%` : '，OOS 无事件') + `；日内天数 ${summary.intraday_days != null ? summary.intraday_days : '?'}（${summary.intraday_rows != null ? summary.intraday_rows : '?'} 行）`,
      caveat: '只有 walk_forward 是样本外证据；OOS 事件过少时任何胜率都只是噪声，不构成规则验证。'
    });
    await recordHealthRun(ctx, { id: runId, started_at: startedAt, finished_at: finishedAt, status: 'success', summary: '策略回测（wf_intraday）：' + p.strategy_id + ' v' + loaded.version });
    return {
      ok: true, run_id: runId, strategy_id: p.strategy_id, version: loaded.version, engine,
      status: 'success', summary, walk_forward: result.walk_forward || { rows: [], truncated: false },
      metrics, note_binding: binding, engine_meta: result.engine_meta || null,
      note: '只有 walk_forward 是样本外证据；不要从训练内/网格搜索结果宣称胜率。'
    };
  }

  /* ---------- action: strategy.status ---------- */
  /* 两种模式：run_id 给出 → 单笔详情（含 UI 限长收益曲线，峰/谷点保底）；
   * 否则 → 最近运行列表（不含曲线本身）。 */
  async function actionStatus(ctx, params, nowIso) {
    const p = params || {};
    if (p.run_id != null) {
      const row = (await ctx.dbSelect('SELECT * FROM backtest_runs WHERE id = ?', [String(p.run_id)]))[0];
      if (!row) return { ok: false, errorCode: 'RUN_NOT_FOUND', message: '运行记录不存在：' + p.run_id };
      const metrics = safeJson(row.metrics_json);
      const curveFull = safeJson(row.equity_json);
      const capped = capCurveForUi(curveFull, metrics);
      const run = {
        ...row,
        equity_json: undefined,
        data: safeJson(row.data_json), metrics,
        verification: safeJson(row.verification_json), errors: safeJson(row.errors_json),
        engine_meta: safeJson(row.engine_meta_json), params: safeJson(row.params_json),
        data_json: undefined, verification_json: undefined, errors_json: undefined,
        engine_meta_json: undefined, params_json: undefined, metrics_json: undefined
      };
      return {
        ok: true, run,
        equity_curve: capped.points,
        equity_curve_meta: { total_points: capped.total_points, stride: capped.stride, downsampled: capped.downsampled, ui_limit: LIMITS.uiCurvePoints },
        note: capped.total_points === 0 ? '无回撤数据：该记录没有资金曲线（引擎无曲线或显式空导入）；回撤/峰谷不可复算，metrics 若有值均为导入原样（provided_unverified）。'
          : capped.downsampled ? '曲线已按 UI 上限 ' + LIMITS.uiCurvePoints + ' 点等距降采样；峰/谷点强制保留，重算请以 metrics 为准。' : '曲线完整返回。'
      };
    }
    const limitRaw = Number(p.limit);
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(LIMITS.listRuns, Math.round(limitRaw))) : 20;
    const where = [];
    const args = [];
    if (p.strategy_id != null) { where.push('strategy_id = ?'); args.push(String(p.strategy_id)); }
    const runs = await ctx.dbSelect(
      'SELECT id, strategy_id, version, engine, status, data_json, metrics_json, verification_json, errors_json, note_id, summary, started_at, finished_at FROM backtest_runs' +
      (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY started_at DESC LIMIT ?', [...args, limit]);
    const parsed = runs.map(r => ({
      ...r,
      data: safeJson(r.data_json), metrics: safeJson(r.metrics_json),
      verification: safeJson(r.verification_json), errors: safeJson(r.errors_json),
      data_json: undefined, metrics_json: undefined, verification_json: undefined, errors_json: undefined
    }));
    let engine = null;
    if (p.engine_check) {
      try {
        const reply = await ctx.nodeRequest({ method: 'backtest.ping', params: {}, timeoutMs: 20000 });
        engine = reply && reply.ok && reply.result ? reply.result : { available: false, error: String((reply && reply.message) || '无响应') };
      } catch (e) {
        engine = { available: false, error: '回测节点不可用：' + String(e && e.message || e).slice(0, 200) };
      }
    }
    const strategiesCount = (await ctx.dbSelect('SELECT COUNT(*) AS c FROM strategies', []))[0];
    return {
      ok: true, strategies_count: strategiesCount ? strategiesCount.c : 0,
      runs: parsed, engine,
      note: 'engine_check=true 时才探测回测节点；探测失败如实报缺，不冒充可用。读取单笔曲线传 run_id（限长返回，峰谷点保底）。'
    };
  }

  function safeJson(text) { try { return text == null ? null : JSON.parse(text); } catch (_) { return null; } }

  /* UI 读曲线的限长降采样：等距抽点 + 保底首尾 + 强制保留峰/谷点（峰谷不因抽点丢失）。 */
  function capCurveForUi(curve, metrics) {
    if (!Array.isArray(curve) || !curve.length) return { points: [], total_points: 0, stride: 1, downsampled: false };
    const n = curve.length;
    if (n <= LIMITS.uiCurvePoints) return { points: curve, total_points: n, stride: 1, downsampled: false };
    const stride = Math.ceil(n / LIMITS.uiCurvePoints);
    const keep = new Set();
    for (let i = 0; i < n; i += stride) keep.add(i);
    keep.add(0); keep.add(n - 1);
    for (const key of ['peak_date', 'valley_date']) {
      const d = metrics && metrics[key];
      if (typeof d === 'string') {
        const idx = curve.findIndex(pt => pt.date === d);
        if (idx >= 0) keep.add(idx);
      }
    }
    const sorted = [...keep].sort((a, b) => a - b);
    return { points: sorted.map(i => curve[i]), total_points: n, stride, downsampled: true };
  }

  /* ---------- 对外接口 ---------- */
  const ACTIONS = {
    'strategy.list': actionList,
    'strategy.save': actionSave,
    'strategy.import': actionImport,
    'strategy.run': actionRun,
    'strategy.status': actionStatus
  };

  async function handle(ctx, action, params) {
    if (!ctx || typeof ctx.dbSelect !== 'function' || typeof ctx.dbBatch !== 'function' || typeof ctx.nodeRequest !== 'function') {
      return { ok: false, errorCode: 'CTX_INVALID', message: 'ctx 需要 dbSelect / dbBatch / nodeRequest（见 schema.ctx）' };
    }
    const fn = ACTIONS[action];
    if (!fn) return { ok: false, errorCode: 'ACTION_UNKNOWN', message: '未知动作：' + action + '（可用：' + Object.keys(ACTIONS).join('/') + '）' };
    try {
      await ensureSchema(ctx);
      return await fn(ctx, params || {}, nowIsoOf(ctx));
    } catch (e) {
      return { ok: false, errorCode: 'INTERNAL', message: String(e && e.message || e).slice(0, 400) };
    }
  }

  /* schema：交给 main.js 做调用路由 / ghost.json 声明 / UI 表单时直接读这份契约。 */
  const schema = {
    name: 'strategy',
    version: '1.3.0',
    document_url: 'RESEARCH_DESK_SRC/murphy-research-desk/desk-strategy.js',
    description: '策略库：策略定义版本化（原文保留、重复保存按版本哈希去重；spec 含失效条件 invalidation 与文档链接 document_url，旧版本缺省按 null 读）、历史回测结果导入（有曲线→回撤/峰谷一律重算；无曲线→无回撤数据，明确空并标 provided_unverified；source={provider,label,url} 为回测文档链接，url 必须 https）、可重复回测（daily 引擎用持久库 SPY/JNK 日线；wf_intraday 用显式导入的分钟 CSV）、运行记录（重试幂等：同一确定性内容返回原回执，不重复建 run）；回测完成自动把结果绑进日记（ctx.noteSave 建当天回测记录，失败只写运行错误不伪装成功）。只做研究与回放，不产生买卖建议。',
    ctx: {
      dbSelect: '(sql, params) → rows，同 main.js',
      dbBatch: '(statements) → 原子写，失败抛错，同 main.js',
      nodeRequest: '({method, params, timeoutMs}) → {ok, result?, message?}，cindy.node.request 同形',
      noteSave: '可选 ({text_original, topics?, symbols?, context?}) → {ok: true, id}；提供且未显式传 note_id 时，回测完成后自动建当天回测日记并回填 note_id',
      now: '可选 () → ISO；缺省真实时钟'
    },
    tables: ['strategies', 'strategy_versions', 'backtest_runs（自备幂等建表）', 'runs（复用既有，task_key=strategy-backtest）'],
    node_methods: {
      'backtest.ping': '引擎可用性（document_url/provenance 见 backtest.cjs DOC）',
      'backtest.daily': '日线规则回放（node/backtest_daily.py）',
      'backtest.wf': '日内 walk-forward（node/backtest_wf.py；market.cjs require 复用，本模块不自起 readline）'
    },
    constants: { kinds: STRATEGY_KINDS, states: STRATEGY_STATES, origins: SPEC_ORIGINS, engines: RUN_ENGINES.concat([IMPORT_ENGINE]), daily_defaults: DAILY_DEFAULTS, limits: LIMITS },
    actions: {
      'strategy.list': { params: { include_versions: 'bool 可选：附全部版本定义' } },
      'strategy.save': {
        params: {
          id: '可选 slug（缺省 s-<hash8(name)>；同名自动 id 视为同一策略）', name: '必填 ≤80 字',
          kind: '可选：' + STRATEGY_KINDS.join('/'), tag: '可选 ≤24 字', state: '可选：' + STRATEGY_STATES.join('/'),
          scene: '适用场景 可选', method: '可能起到的作用 可选', mind: '交易心法 可选（原文永远保留，AI 改动请 origin=ai_draft 出新版本）',
          desc: '可选', rules: '可选 {observe, confirm, entry, exit} 各 ≤500 字',
          invalidation: '失效条件 可选 ≤500 字：什么发生说明这个策略的前提不成立（与 rules.exit 分开——exit 是退出规则，invalidation 是前提证伪）',
          document_url: '策略文档链接 可选 ≤2000 字：必须以 https:// 开头，否则拒绝保存',
          origin: '可选 user|ai_draft|import（缺省 user）', note: '可选 ≤2000 字'
        },
        idempotent: '版本级去重：内容哈希与该策略任何既有版本一致时返回那个版本，不新建版本行；invalidation/document_url 只在非空时参与哈希，不含它们的旧定义哈希不受字段扩充影响',
        receipt_spec: 'save 回执带 spec（规范化后全文，缺省字段为 null）'
      },
      'strategy.import': {
        params: {
          strategy_id: '必填', version: '可选（缺省最新）',
          equity_curve: '可选 [{date: YYYY-MM-DD, equity: 正数}] ≥2 点严格升序 ≤20000 点；缺省或显式 [] = 无曲线导入（明确空）',
          trades: '可选数组（原样保存）', metrics: '可选（有曲线：回撤/峰谷/总收益重算、win_rate/oos 按导入保存；无曲线：全部指标 provided_unverified）',
          data_range: '可选 {start, end, keys, provider}', params: '可选：原始运行参数',
          source: '回测文档链接 可选 {provider, label, url}：url 若提供必须以 https:// 开头，否则拒绝（SOURCE_INVALID）；非内容字段，不参与导入指纹',
          note_id: '可选：须已存在的日记 id（不给则按 auto_note 自动建）', auto_note: '可选 bool（缺省 true；false=不自动建日记）', note: '可选', started_at: '可选 ISO',
          force_new: '可选 bool：跳过内容指纹去重，强制再导一份'
        },
        idempotent: '重试幂等：同一内容（曲线+导入指标+范围+参数+显式日记）重复提交返回原回执（idempotent:true），不新建 run；不同内容同毫秒提交各得独立 run；失败的导入不参与命中，重试永远可再来'
      },
      'strategy.run': {
        params: {
          strategy_id: '必填', version: '可选（缺省最新）',
          engine: '可选 daily|wf_intraday（缺省 daily）',
          start: '可选 YYYY-MM-DD', end: '可选 YYYY-MM-DD',
          strategy_params: 'daily 可选：{window=252, min_points=120, entry_z 必填, entry_when=below, exit_z=0, exit_when=above, hold_days=null, side=long_ratio, cost_bps=0}',
          daily_csv: 'wf 必填 {path|inline}', intraday_csv: 'wf 必填 {path|inline}',
          train_days: 'wf 可选 ≤120', max_combos: 'wf 可选 ≤800', seed: 'wf 可选（缺省引擎 42）',
          note_id: '可选：须已存在的日记 id（不给则自动建当天回测记录）', auto_note: '可选 bool（缺省 true）', timeout_ms: '可选',
          force_new: '可选 bool：跳过内容指纹去重强制重跑'
        },
        honesty: 'daily 回放不是日内规则的检验；entry_z 不填直接拒绝，不猜方向；日记绑定失败只写运行错误，不伪装成功',
        idempotent: 'daily：指纹含对齐数据哈希，同请求+数据未变→原回执；刷新行情→新 run。wf：指纹只含参数（path 型 CSV 内容变化检测不到，改内联或 force_new）；失败 run 不参与命中'
      },
      'strategy.status': {
        params: { strategy_id: '可选（列表模式过滤）', run_id: '可选（单笔模式：返回完整记录 + UI 限长收益曲线）', limit: '列表模式可选 默认 20 ≤100', engine_check: 'bool 可选：探测回测节点' },
        single_run: 'run_id 模式返回 run 全字段 + equity_curve（≤' + LIMITS.uiCurvePoints + ' 点等距降采样，峰/谷点强制保留）+ equity_curve_meta'
      }
    }
  };

  const DeskStrategy = {
    schema, handle,
    STRATEGY_KINDS, STRATEGY_STATES, SPEC_ORIGINS, RUN_ENGINES, IMPORT_ENGINE, LIMITS, DAILY_DEFAULTS,
    hashString, specHash, normalizeSpec, validateSpec, presentSpec,
    validateEquityCurve, computeDrawdown, verifyDrawdown, curveTotals, capCurveForUi,
    sliceObs, alignPair
  };

  root.DeskStrategy = DeskStrategy;
  if (typeof module !== 'undefined' && module.exports) module.exports = DeskStrategy;
})(globalThis);
