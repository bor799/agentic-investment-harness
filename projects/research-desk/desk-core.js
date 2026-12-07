/* desk-core.js — Murphy Research Desk 共享核心（浏览器 + Node 双端）
 * 纯逻辑，不做 IO：槽位与池定义、库迁移 SQL、批次契约校验、
 * 幂等/版本化决策、日记冲突判定、视图分流、覆盖率计算。
 * 被 main.js（沙箱）与 tests/*.test.cjs（Node）共同加载。
 */
(function (root) {
  'use strict';

  /* ---------- 常量：固定观察槽位（顺序固定，不随涨跌重排） ---------- */
  const SLOTS = [
    { id: 'market', title: '大盘趋势', theme: 'market', series: ['SPY', 'JNK'], labels: { SPY: 'SPY', JNK: 'JNK' }, derived: 'jnk_spy', derivedNote: '收盘比值与近一年 Z，观察口径非触发；比值升=信用相对股票走强。', expand: 'JNK–SPY 经验规则与日线观察在主题页展开；QQQ/IWM 为辅助代理。' },
    { id: 'nasdaq', title: '纳斯达克 100', theme: 'market', series: ['QQQ'], labels: { QQQ: 'QQQ 代理' }, gapNote: 'QQQ 为纳斯达克 100 ETF 价格代理，不是综合指数 ^IXIC；Alpaca SIP 日线，未接入时如实保留缺口。' },
    { id: 'vix', title: 'VIX', theme: 'market', series: ['VIX'] },
    { id: 'vvix', title: 'VVIX', theme: 'market', series: ['VVIX'] },
    { id: 'vix3m', title: 'VIX3M 与期限', theme: 'market', series: ['VIX3M'], derived: 'vix_ratio', derivedNote: 'VIX/VIX3M 比值按同时点收盘相除，缺任一项则不显示。' },
    { id: 'credit', title: '高收益信用利差', theme: 'market', series: ['BAMLH0A0HYM2'], gapNote: '首选 FRED ICE BofA 美国高收益利差；JNK/HYG 是价格代理，不冒充利差。' },
    { id: 'rates', title: '美债 10 年利率', theme: 'market', series: ['DGS10', 'DFII10'], labels: { DGS10: '名义', DFII10: '实际' } },
    { id: 'dollar', title: '广义美元指数', theme: 'market', series: ['DTWEXBGS'], gapNote: 'FRED 广义贸易加权美元指数；不是 DXY。' },
    { id: 'metals', title: '黄金 · 白银', theme: 'metals', series: ['GLD', 'SLV'], expand: '铜（CPER）在金银主题页辅助区。' },
    { id: 'gsr', title: '金银比', theme: 'metals', series: ['GLD', 'SLV'], derived: 'gsr', derivedNote: 'ETF 价格比（GLD/SLV），口径显式标注；不是现货金银比。' },
    { id: 'semi-ai', title: '半导体 AI 主导情绪', theme: 'semis', series: ['SEMIS_AI'], sourceCard: { provider: 'semiconductor.feargreedchart.com', url: 'https://semiconductor.feargreedchart.com/', note: '外部模型观点，非官方统计。数值未接入时显示来源卡与最后人工导入日期。' } },
    { id: 'semi-broad', title: '半导体广泛情绪', theme: 'semis', series: ['SEMIS_BROAD'], sourceCard: { provider: 'semiconductor.feargreedchart.com', url: 'https://semiconductor.feargreedchart.com/', note: '同上，广泛口径。' } },
    { id: 'semi-cycle', title: '半导体周期情绪', theme: 'semis', series: ['SEMIS_CYCLE'], sourceCard: { provider: 'semiconductor.feargreedchart.com', url: 'https://semiconductor.feargreedchart.com/', note: '同上，周期口径。' } }
  ];

  /* ---------- 常量：研究池（不是持仓） ---------- */
  const POOL = {
    version: '2026-11-16',
    symbols: ['TER', 'AVGO', 'UNH', 'SILJ', 'APP', 'BWXT', 'VST', 'LMT', 'LNN', 'LIN', 'TRP', 'WDC', 'CRWV', 'MOS', 'GEV', 'RCL', 'SLV', 'XAR', 'NLR', 'TSLA'],
    auxiliary: ['TSLL', 'SPY', 'QQQ', 'SOXX', 'JNK', 'HYG', 'IEF'],
    note: '研究池 ≠ 持仓。辅助观察保留角色，不扩写成持仓。'
  };

  /* ---------- 常量：消息视图与种类 ---------- */
  const VIEWS = ['needs', 'updates', 'opinions', 'health', 'opportunities', 'risks', 'problems'];
  const MESSAGE_KINDS = ['event', 'fact', 'opinion', 'report', 'health', 'verify'];
  const CATEGORIES = ['fact', 'external_opinion', 'ai_explainer'];
  const BATCH_KINDS = ['market', 'metals', 'semis', 'pool', 'sentinel', 'calendar', 'earnings', 'aicapex', 'power', 'twitter', 'expiry', 'diary-clock', 'material-gap', 'health', 'report', 'manual'];

  /* ---------- 常量：决定卡（六档动作来自 00_DECISION_CONTRACT，语义不改写） ---------- */
  const DECISION_ACTIONS = ['不投入', '继续观察', '建立验证仓', '升级确认仓', '不加仓', '降级或退出'];
  const RISK_ADDING_ACTIONS = ['建立验证仓', '升级确认仓'];   /* 加风险 */
  const RISK_REDUCING_ACTION = '降级或退出';                  /* 降风险：永远不被阻断 */
  const DECISION_BUCKETS = ['O', 'H'];                        /* O=赔率/波段，H=价值 */
  const DECISION_ORDER_TYPES = ['市价', '可成交限价', '等待反弹单'];
  const DECISION_STATUSES = ['decided', 'placed', 'filled', 'revoked', 'expired'];
  const DECISION_EVENT_TYPES = ['created', 'placed', 'filled', 'revoked', 'expired', 'invalidation_changed', 'note'];
  const FILL_SOURCES = ['user_reported', 'broker_confirmed'];
  const INVAL_DIRECTIONS = ['收紧', '放宽'];
  const DECISION_TRANSITIONS = { decided: ['placed', 'revoked', 'expired'], placed: ['filled', 'revoked', 'expired'] };
  const RULE_LABELS = {
    single_loss: '单笔最大损失 ≤ 0.5%R',
    thesis_loss: '同一思路累计最大损失 ≤ 1%R',
    rolling_budget: '近12个月已实现亏损+在途+新增 ≤ 3%R',
    freeze_24h: '亏损后 24 小时冻结新增风险',
    executable_order: '降风险委托必须可成交',
    invalidation_fixed: '失效线创建后不得放宽',
    unplanned: '加风险必须先有决定卡',
    deadline: '降风险决定按时限了结'
  };
  const SHANGHAI_OFFSET_MS = 8 * 3600 * 1000; /* Asia/Shanghai 无夏令时，固定 +8 */

  /* ---------- 库迁移（宿主按 user_version 幂等续跑） ---------- */
  const MIGRATIONS = [
    {
      toVersion: 1,
      sql: [
        'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
        'CREATE TABLE IF NOT EXISTS batches (batch_id TEXT PRIMARY KEY, job_id TEXT, run_id TEXT, kind TEXT, window_start TEXT, window_end TEXT, data_cutoff TEXT, sources_json TEXT, coverage_json TEXT, errors_json TEXT, received_at TEXT NOT NULL, item_count INTEGER NOT NULL DEFAULT 0, written INTEGER NOT NULL DEFAULT 0, duplicates INTEGER NOT NULL DEFAULT 0, rejected_json TEXT)',
        'CREATE TABLE IF NOT EXISTS sources (root_id TEXT PRIMARY KEY, title TEXT, url TEXT, provider TEXT, kind TEXT, first_seen TEXT, last_seen TEXT)',
        'CREATE TABLE IF NOT EXISTS series (key TEXT PRIMARY KEY, label TEXT, provider TEXT, unit TEXT, basis TEXT, source_url TEXT, latest_date TEXT, latest_value REAL, updated_at TEXT, status TEXT)',
        'CREATE TABLE IF NOT EXISTS observations (series_key TEXT NOT NULL, date TEXT NOT NULL, value REAL NOT NULL, PRIMARY KEY (series_key, date))',
        'CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, logical_id TEXT NOT NULL, version INTEGER NOT NULL, content_hash TEXT NOT NULL, batch_id TEXT, root_source_id TEXT, kind TEXT, category TEXT, title TEXT NOT NULL, body TEXT, url TEXT, author TEXT, stance TEXT, event_time TEXT, published_at TEXT, topics_json TEXT, symbols_json TEXT, importance INTEGER NOT NULL DEFAULT 2, actionable INTEGER NOT NULL DEFAULT 0, coverage_note TEXT, created_at TEXT NOT NULL, UNIQUE (logical_id, version))',
        'CREATE TABLE IF NOT EXISTS message_status (logical_id TEXT PRIMARY KEY, read_at TEXT, handled_at TEXT, handle_action TEXT, snooze_until TEXT)',
        'CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, text_original TEXT NOT NULL, topics_json TEXT, symbols_json TEXT, context_json TEXT, verify_date TEXT, verify_question TEXT, status TEXT NOT NULL DEFAULT \'active\', outcome TEXT)',
        'CREATE TABLE IF NOT EXISTS note_versions (id INTEGER PRIMARY KEY AUTOINCREMENT, note_id TEXT NOT NULL, version INTEGER NOT NULL, origin TEXT NOT NULL, text TEXT NOT NULL, context_json TEXT, created_at TEXT NOT NULL, UNIQUE (note_id, version, origin))',
        'CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, task_key TEXT, batch_id TEXT, started_at TEXT, finished_at TEXT, status TEXT, coverage_json TEXT, errors_json TEXT, summary TEXT)',
        'CREATE TABLE IF NOT EXISTS tasks (task_key TEXT PRIMARY KEY, group_id TEXT, name TEXT, schedule_id TEXT, cron_expr TEXT, timezone TEXT, execution TEXT, status TEXT, device TEXT, last_run_json TEXT, verified_at TEXT, source TEXT)'
      ]
    },
    {
      toVersion: 2,
      sql: [
        'CREATE INDEX IF NOT EXISTS idx_messages_created ON messages (created_at DESC)',
        'CREATE INDEX IF NOT EXISTS idx_messages_kind ON messages (kind)',
        'CREATE INDEX IF NOT EXISTS idx_observations_key_date ON observations (series_key, date)',
        'CREATE INDEX IF NOT EXISTS idx_notes_updated ON notes (updated_at DESC)',
        'CREATE INDEX IF NOT EXISTS idx_runs_started ON runs (started_at DESC)'
      ]
    },
    {
      toVersion: 3,
      sql: [
        'ALTER TABLE batches ADD COLUMN fingerprint TEXT'
      ]
    },
    /* 决定卡（v2.1.0）：追加式迁移，不动已有表；decisions 创建后除状态类字段外不可修改，
     * 任何变化都经 decision_events 追加；risk_settings 只能由 Murphy 确认后写入。 */
    {
      toVersion: 4,
      sql: [
        'CREATE TABLE IF NOT EXISTS decisions (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, target TEXT NOT NULL, bucket TEXT NOT NULL DEFAULT \'O\', action TEXT NOT NULL, quantity REAL, order_type TEXT, deadline_at TEXT, reason TEXT, bad_branch TEXT, invalidation TEXT, re_entry_condition TEXT, entry_price REAL, risk_amount REAL, thesis_id TEXT, status TEXT NOT NULL DEFAULT \'decided\', fill_price REAL, fill_quantity REAL, fill_time TEXT, fill_source TEXT, realized_loss REAL, loss_recorded_at TEXT, revoke_reason TEXT, has_new_fact INTEGER, created_after_the_fact INTEGER NOT NULL DEFAULT 0, resolved_at TEXT)',
        'CREATE TABLE IF NOT EXISTS decision_events (id INTEGER PRIMARY KEY AUTOINCREMENT, decision_id TEXT NOT NULL, event TEXT NOT NULL, payload_json TEXT, created_at TEXT NOT NULL)',
        'CREATE TABLE IF NOT EXISTS risk_settings (id INTEGER PRIMARY KEY CHECK (id = 1), r_amount REAL NOT NULL, params_version TEXT NOT NULL, confirmed_at TEXT NOT NULL, updated_at TEXT NOT NULL)',
        'CREATE INDEX IF NOT EXISTS idx_decisions_created ON decisions (created_at DESC)',
        'CREATE INDEX IF NOT EXISTS idx_decisions_status ON decisions (status)',
        'CREATE INDEX IF NOT EXISTS idx_decision_events_decision ON decision_events (decision_id, id)'
      ]
    }
  ];
  MIGRATIONS.push({ toVersion: 5, sql: [
    'ALTER TABLE messages ADD COLUMN calendar_json TEXT'
  ] });
  /* 防降级护栏（2.2.2）按验收结论不引入 schema 迁移：published_preserved 只随当次
   * ingest 回执与 runs 摘要留痕，不进 batches 表（幂等重放回执不带该计数，可接受）。 */
  const DB_VERSION = MIGRATIONS[MIGRATIONS.length - 1].toVersion;

  /* ---------- 小工具 ---------- */
  const nowISO = () => new Date().toISOString();
  const isISO = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/.test(v);
  /* 日历真校验：正则过 + Date 解析回同一日期（拒绝 2026-13-99 这类格式正确但不存在的日期） */
  const isDate = v => {
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
    const d = new Date(v + 'T00:00:00Z');
    return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === v;
  };
  const isFiniteNumber = v => typeof v === 'number' && Number.isFinite(v);
  const clampText = (v, max) => typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;

  /* 稳定哈希（djb2，32 位十六进制）。用于内容版本判定，不用于安全。 */
  function hashString(input) {
    let h = 5381;
    const s = String(input);
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  /* 条目内容哈希：与 batch_id / 入库时间无关的稳定指纹 */
  function itemContentHash(item) {
    const stable = {
      logical_id: item.logical_id, root_source_id: item.root_source_id || '', kind: item.kind,
      category: item.category, title: item.title, body: item.body || '', url: item.url || '',
      author: item.author || '', stance: item.stance || '', event_time: item.event_time || '',
      published_at: item.published_at || '', topics: (item.topics || []).slice().sort(),
      symbols: (item.symbols || []).slice().sort(), importance: item.importance,
      actionable: item.actionable ? 1 : 0, coverage_note: item.calendar ? '' : item.coverage_note || ''
    };
    if (item.calendar) {
      stable.calendar = normalizeCalendar(item.calendar);
      delete stable.calendar.fetched_at;
    }
    return hashString(JSON.stringify(stable));
  }

  /* ---------- 批次契约校验（§6.2 最小契约） ---------- */
  const MAX_ITEMS = 500;
  function validateBatch(batch) {
    const errors = [];
    if (!batch || typeof batch !== 'object') return { ok: false, errors: ['批次必须是对象'] };
    const batch_id = typeof batch.batch_id === 'string' ? batch.batch_id.trim() : '';
    if (!/^[A-Za-z0-9._:-]{4,128}$/.test(batch_id)) errors.push('batch_id 必须是 4–128 位稳定标识');
    if (!BATCH_KINDS.includes(batch.kind)) errors.push('kind 不在支持的批次类型内');
    if (batch.window && ((batch.window.start && !isISO(batch.window.start)) || (batch.window.end && !isISO(batch.window.end)))) errors.push('window.start/end 必须是 ISO 日期时间');
    if (batch.data_cutoff && !isISO(batch.data_cutoff)) errors.push('data_cutoff 必须是 ISO 日期时间');
    if (batch.items && !Array.isArray(batch.items)) errors.push('items 必须是数组');
    if (Array.isArray(batch.items) && batch.items.length > MAX_ITEMS) errors.push(`单批 items 超过 ${MAX_ITEMS} 条上限`);
    return { ok: errors.length === 0, errors };
  }

  function normalizeCalendar(value) {
    const result = {};
    for (const key of ['source', 'timezone', 'region', 'type', 'status', 'precision', 'reference', 'unit', 'actual', 'forecast', 'previous', 'revised', 'impact', 'date_precision', 'reference_period', 'start_date', 'end_date', 'start_time', 'end_time', 'time_note', 'key_note', 'venue', 'source_url', 'source_title', 'fetched_at']) {
      const v = value[key];
      if (typeof v === 'string') result[key] = v.slice(0, 500);
      if (isFiniteNumber(v)) result[key] = v;
    }
    const start = value.start_date || value.start;
    const end = value.end_date || value.end;
    if (isDate(start) && (value.all_day || start !== end || value.start_date)) result.start_date = start;
    if (isDate(end) && (value.all_day || start !== end || value.end_date)) result.end_date = end;
    if (!result.timezone && typeof value.tz === 'string') result.timezone = value.tz.slice(0, 100);
    if (typeof value.all_day === 'boolean') result.all_day = value.all_day;
    if (Array.isArray(value.changes)) {
      result.changes = value.changes.slice(0, 16).map(change => Object.fromEntries(
        ['field', 'from', 'to', 'detected_at', 'at'].filter(key => typeof change?.[key] === 'string')
          .map(key => [key, change[key].slice(0, 180)])));
    }
    return result;
  }

  /* ---------- 已公布实际值的防降级护栏（data-release 专用，窄口径） ----------
   * 背景：排期采集（desk_calendar_collect）重跑同一 logical_id 时永远只带排期信息；
   * 官方公布后由人工/Agent 核对实际值入库为 status=published。此后同周更的排期重采
   * 不允许把「当前最新版本」从已公布降级回纯排期（那会把已核实的实际值藏起来）。
   * 窄条件（全部满足才拦，宁漏勿误伤）：
   * 1. 来件带 calendar 且 type === 'data-release'（FOMC 等会议不受影响）；
   * 2. 来件 status 是纯排期（scheduled/held）；cancelled/rescheduled/published 等正式
   *    状态修正一律放行，不拦；
   * 3. 来件不带实际值（actual 为 null/undefined/空串才算纯排期；数字 0 算有值）；
   * 4. 当前最新版本（只看 latest，不扫历史——历史被降级时护栏救不回来，恢复走精确补档）
   *    status === 'published' 且真有实际值（actual 为非空串或有限数字）；
   * 5. 该最新版本与来件 start_date、reference_period 完全一致（缺失视为不一致，不拦）。
   * 只带排期来源链接、没有 actual 的 published 最新版本不受保护（排期更正照常流动）。 */
  function hasActualValue(cal) {
    if (!cal) return false;
    const a = cal.actual;
    if (typeof a === 'number') return Number.isFinite(a);
    return typeof a === 'string' && a.trim() !== '';
  }
  function downgradesPublishedEntry(latestCalendar, item) {
    const cal = item && item.calendar;
    if (!cal || cal.type !== 'data-release') return false;
    const status = typeof cal.status === 'string' ? cal.status : '';
    if (status !== 'scheduled' && status !== 'held') return false;
    if (hasActualValue(cal)) return false;
    const prev = latestCalendar;
    if (!prev || prev.status !== 'published' || !hasActualValue(prev)) return false;
    return typeof prev.start_date === 'string' && prev.start_date !== '' && prev.start_date === cal.start_date
      && prev.reference_period != null && prev.reference_period === cal.reference_period;
  }

  function validateItem(item, index) {
    const rejects = [];
    if (!item || typeof item !== 'object') return { ok: false, rejects: [`items[${index}] 不是对象`] };
    if (typeof item.logical_id !== 'string' || !/^[A-Za-z0-9._:-]{3,160}$/.test(item.logical_id)) rejects.push(`items[${index}].logical_id 必须是 3–160 位稳定标识`);
    if (!MESSAGE_KINDS.includes(item.kind)) rejects.push(`items[${index}].kind 非法`);
    if (!CATEGORIES.includes(item.category)) rejects.push(`items[${index}].category 非法`);
    if (!clampText(item.title, 300)) rejects.push(`items[${index}].title 缺失`);
    if (item.event_time && !isISO(item.event_time)) rejects.push(`items[${index}].event_time 非法`);
    if (item.published_at && !isISO(item.published_at)) rejects.push(`items[${index}].published_at 非法`);
    if (item.url && !/^https:\/\//.test(item.url)) rejects.push(`items[${index}].url 必须是 https`);
    if (item.topics && !Array.isArray(item.topics)) rejects.push(`items[${index}].topics 必须是数组`);
    if (item.symbols && (!Array.isArray(item.symbols) || item.symbols.some(s => typeof s !== 'string' || !/^[A-Z0-9.^-]{1,12}$/.test(s)))) rejects.push(`items[${index}].symbols 含非法代码`);
    if (item.importance != null && ![1, 2, 3].includes(item.importance)) rejects.push(`items[${index}].importance 只能是 1–3`);
    if (item.calendar != null && (item.kind !== 'event' || !item.calendar || typeof item.calendar !== 'object' || Array.isArray(item.calendar))) rejects.push(`items[${index}].calendar 仅接受事件对象`);
    if (item.calendar && ['start_date', 'end_date', 'start', 'end'].some(k => item.calendar[k] && !isDate(item.calendar[k]))) rejects.push(`items[${index}].calendar 日期非法`);
    if (item.stance && !['bull', 'bear', 'mixed', 'unknown'].includes(item.stance)) rejects.push(`items[${index}].stance 非法`);
    return { ok: rejects.length === 0, rejects };
  }

  function normalizeItem(item, batch) {
    return {
      logical_id: item.logical_id, root_source_id: clampText(item.root_source_id, 160) || batch.batch_id,
      kind: item.kind, category: item.category, title: clampText(item.title, 300),
      body: clampText(item.body, 8000), url: item.url || null, author: clampText(item.author, 120),
      stance: item.stance || null, event_time: item.event_time || null, published_at: item.published_at || null,
      topics: (item.topics || []).filter(t => typeof t === 'string').slice(0, 8),
      symbols: (item.symbols || []).slice(0, 12), importance: item.importance || 2,
      actionable: item.actionable ? 1 : 0, coverage_note: clampText(item.coverage_note, 500),
      calendar: item.calendar ? normalizeCalendar(item.calendar) : null,
      content_hash: itemContentHash(item)
    };
  }

  /* 序列观测校验 */
  function validateSeries(s, index) {
    const rejects = [];
    if (!s || typeof s !== 'object') return { ok: false, rejects: [`series[${index}] 不是对象`] };
    if (!/^[A-Z0-9._^-]{1,24}$/.test(s.key || '')) rejects.push(`series[${index}].key 非法`);
    if (!Array.isArray(s.observations)) rejects.push(`series[${index}].observations 必须是数组`);
    else {
      if (s.observations.length > 1200) rejects.push(`series[${index}].observations 超过 1200 点上限`);
      for (let i = 0; i < s.observations.length; i++) {
        const o = s.observations[i];
        if (!o || !isDate(o.date) || !isFiniteNumber(o.value)) { rejects.push(`series[${index}].observations[${i}] 需要 YYYY-MM-DD 日期与有限数值`); break; }
      }
    }
    return { ok: rejects.length === 0, rejects };
  }

  /* ---------- JNK/SPY 日线相对强弱观察（观察口径，非规则触发） ----------
   * 口径（冻结）：
   * - 只用两序列共同交易日：ratio = JNK 收盘 / SPY 收盘（均为入库日线口径）；
   * - Z = (最新比值 − 近 window 个对齐交易日比值均值) / 同窗口总体标准差（÷N，含当日）；
   *   window 取 min(252, 对齐点数)；对齐点 < minPoints 时仍显示比值，Z 置 null 并给原因；
   * - 方向语义：比值上升 = 信用相对股票走强（常见于股票跌得更快的避险时段）；比值下跌 = 信用侧相对走弱。
   *   旧日内规则 Z<−1.5 的方向与本定义存在数学冲突（2026-09-03 已记录），
   *   本函数只输出观测值，不解释为任何触发方向，不构成交易信号。 */
  const JNK_SPY_DEFAULTS = { window: 252, minPoints: 120 };
  function jnkSpyDerived(jnk, spy, opts) {
    const o = { ...JNK_SPY_DEFAULTS, ...(opts || {}) };
    const clean = s => (s && Array.isArray(s.observations) ? s.observations.filter(p => p && isDate(p.date) && isFiniteNumber(p.value) && p.value > 0) : []);
    const jnkObs = clean(jnk), spyObs = clean(spy);
    if (!jnkObs.length || !spyObs.length) return { ok: false, reason: 'JNK 或 SPY 序列缺失', jnkPoints: jnkObs.length, spyPoints: spyObs.length, aligned: 0 };
    const spyMap = new Map(spyObs.map(p => [p.date, p.value]));
    const ratio = jnkObs.filter(p => spyMap.has(p.date)).map(p => ({ date: p.date, value: p.value / spyMap.get(p.date) }));
    ratio.sort((a, b) => (a.date < b.date ? -1 : 1));
    if (!ratio.length) return { ok: false, reason: '两序列无共同交易日', jnkPoints: jnkObs.length, spyPoints: spyObs.length, aligned: 0 };
    const last = ratio[ratio.length - 1];
    const win = Math.min(o.window, ratio.length);
    const used = ratio.slice(-win);
    const mean = used.reduce((s, p) => s + p.value, 0) / used.length;
    const std = Math.sqrt(used.reduce((s, p) => s + (p.value - mean) * (p.value - mean), 0) / used.length);
    let z = null, zReason = null;
    if (ratio.length < o.minPoints) zReason = `对齐 ${ratio.length} 点 < ${o.minPoints}，Z 暂不计算`;
    else if (std <= 0) zReason = '窗口内比值无波动，Z 不可计算';
    else z = (last.value - mean) / std;
    const out = {
      ok: true, date: last.date,
      ratio: Math.round(last.value * 10000) / 10000,
      z: z == null ? null : Math.round(z * 100) / 100,
      zReason, mean: Math.round(mean * 10000) / 10000,
      window: win, windowRequested: o.window, aligned: ratio.length,
      jnkPoints: jnkObs.length, spyPoints: spyObs.length
    };
    if (o.includeSeries) out.series = ratio;
    return out;
  }

  /* ---------- 槽位状态计算（纯函数：由序列快照推导） ---------- */
  function slotStatus(slot, seriesMap) {
    const out = { id: slot.id, title: slot.title, theme: slot.theme, series: slot.series || [], status: 'missing', parts: [], note: slot.gapNote || null, expand: slot.expand || null };
    if (slot.sourceCard) { out.sourceCard = slot.sourceCard; }
    if (Array.isArray(slot.series) && slot.series.length) {
      const parts = slot.series.map(key => {
        const s = seriesMap[key] || null;
        if (!s || !s.observations || s.observations.length === 0) return { key, status: 'missing', label: (slot.labels && slot.labels[key]) || key };
        const last = s.observations[s.observations.length - 1], prev = s.observations[s.observations.length - 2] || null;
        const change = prev && prev.value !== 0 ? (last.value / prev.value - 1) * 100 : null;
        return { key, label: (slot.labels && slot.labels[key]) || key, status: s.status === 'stale' ? 'stale' : 'ok', date: last.date, value: last.value, change1d: change, provider: s.provider || null, basis: s.basis || null, unit: s.unit || null, points: s.observations.length };
      });
      out.parts = parts;
      const ok = parts.filter(p => p.status === 'ok').length;
      out.status = ok === parts.length ? 'ok' : ok > 0 ? 'partial' : parts.some(p => p.status === 'stale') ? 'stale' : 'missing';
      if (slot.derived === 'vix_ratio') {
        const vix = seriesMap.VIX, v3 = seriesMap.VIX3M;
        if (vix && v3 && vix.observations.length && v3.observations.length) {
          const d = vix.observations[vix.observations.length - 1].date === v3.observations[v3.observations.length - 1].date ? vix.observations[vix.observations.length - 1].date : null;
          const r = d ? vix.observations[vix.observations.length - 1].value / v3.observations[v3.observations.length - 1].value : null;
          out.derived = r != null && isFiniteNumber(r) ? { label: 'VIX/VIX3M', date: d, value: Math.round(r * 1000) / 1000 } : null;
        }
      }
      if (slot.derived === 'gsr') {
        const g = seriesMap.GLD, s2 = seriesMap.SLV;
        if (g && s2 && g.observations.length && s2.observations.length) {
          const d = g.observations[g.observations.length - 1].date === s2.observations[s2.observations.length - 1].date ? g.observations[g.observations.length - 1].date : null;
          const r = d ? g.observations[g.observations.length - 1].value / s2.observations[s2.observations.length - 1].value : null;
          out.derived = r != null && isFiniteNumber(r) ? { label: '金银比（ETF 价格比）', date: d, value: Math.round(r * 1000) / 1000, note: slot.derivedNote } : null;
        }
      }
      if (slot.derived === 'jnk_spy') {
        const d = jnkSpyDerived(seriesMap.JNK, seriesMap.SPY, {});
        if (d.ok) {
          out.derived = { label: 'JNK/SPY', date: d.date, value: d.ratio, z: d.z, zReason: d.zReason || null, mean: d.mean, window: d.window, aligned: d.aligned,
            note: d.z != null ? `近${d.window}日Z ${d.z} · ` + slot.derivedNote : (d.zReason || slot.derivedNote) };
        } else out.derived = null;
      }
    }
    return out;
  }

  /* ---------- 日记保存计划（冲突 = 保留两版，不静默覆盖） ---------- */
  function noteSavePlan(existing, incoming) {
    if (!existing) return { action: 'insert' };
    const incomingHash = hashString(incoming.text || '');
    const currentHash = hashString(existing.text_original || '');
    if (incoming.base_revision === existing.revision) {
      if (incomingHash === currentHash) return { action: 'noop' };
      return { action: 'update', from_revision: existing.revision, to_revision: existing.revision + 1 };
    }
    if (incoming.base_revision == null || incoming.base_revision < existing.revision) {
      if (incomingHash === currentHash) return { action: 'noop' };
      return { action: 'conflict', server_revision: existing.revision, base_revision: incoming.base_revision == null ? -1 : incoming.base_revision };
    }
    return { action: 'update', from_revision: existing.revision, to_revision: existing.revision + 1, out_of_order: true };
  }

  /* ---------- 日记导出 Markdown ---------- */
  function notesToMarkdown(notes, generatedAt) {
    const lines = [`# 投资日记导出`, ``, `- 导出时间：${generatedAt}`, `- 条数：${notes.length}`, `- 说明：原文与 AI 草稿分开；本导出仅含用户原文与验证信息。`, ``];
    for (const n of notes) {
      lines.push(`---`, ``, `## ${n.created_at.slice(0, 10)} · ${n.id}`, ``);
      if (n.topics && n.topics.length) lines.push(`主题：${n.topics.join('、')}`);
      if (n.symbols && n.symbols.length) lines.push(`标的：${n.symbols.join(' ')}`);
      if (n.verify_date) lines.push(`下一验证：${n.verify_date}${n.verify_question ? ' — ' + n.verify_question : ''}`);
      if (n.outcome) lines.push(`结果：${n.outcome}`);
      if (n.context && n.context.sources && n.context.sources.length) {
        lines.push(``, `记录时上下文：`);
        for (const s of n.context.sources.slice(0, 8)) lines.push(`- ${s.title || s.url || ''}${s.url ? '（' + s.url + '）' : ''}`);
      }
      lines.push(``, (n.text_original || '').trim(), ``);
    }
    return lines.join('\n');
  }

  /* ---------- 决定卡：时间口径（Asia/Shanghai 计算，存储 UTC ISO） ---------- */
  const shanghaiDayIndex = ms => Math.floor((ms + SHANGHAI_OFFSET_MS) / 86400000);
  function shanghaiDateOf(value) {
    const ms = typeof value === 'number' ? value : Date.parse(value);
    if (!Number.isFinite(ms)) return null;
    return new Date(ms + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
  }
  /* 创建至今第几天：上海日历日差 +1，跨上海零点即进一天 */
  function decisionDayNumber(createdIso, nowIso) {
    const a = Date.parse(createdIso), b = Date.parse(nowIso);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    return shanghaiDayIndex(b) - shanghaiDayIndex(a) + 1;
  }
  /* 截止时间归一：纯日期按上海当日 23:59:59 理解；完整 ISO 日期时间原样保留 */
  function normalizeDeadline(v) {
    if (typeof v !== 'string') return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return isDate(v) ? v + 'T23:59:59+08:00' : null;
    if (isISO(v) && v.includes('T')) return Number.isFinite(Date.parse(v)) ? v : null;
    return null;
  }
  /* 是否已过截止时间：按时刻比较（截止时刻本身不算超时） */
  function isOverdue(deadlineIso, nowIso) {
    const a = Date.parse(deadlineIso), b = Date.parse(nowIso);
    return Number.isFinite(a) && Number.isFinite(b) && b > a;
  }

  /* ---------- 决定卡：校验（必填项来自 Murphy 的规则原文） ---------- */
  /* 失效价提取：仅当失效线明确写出价格时解析（用于推算 risk_amount）；
   * 含糊表述（如「跌破 20 日均线」「跌破 MA20」「跌破前低」）一律返回 null——
   * 宁可要求显式 risk_amount，也不猜一个错的价格。 */
  function parseInvalidationPrice(text) {
    if (typeof text !== 'string') return null;
    const t = text.trim();
    let m = t.match(/^[<=≤]?\s*([0-9]+(?:\.[0-9]+)?)\s*(?:元)?$/);              /* 「28」「≤28.5」「28.5元」 */
    if (m) return Number(m[1]);
    m = t.match(/(?:跌破|低于|下破|失守)\s*([0-9]+(?:\.[0-9]+)?)(?!\s*[0-9.a-zA-Z日天周月线均%倍])/); /* 「跌破 28」 */
    if (m) return Number(m[1]);
    m = t.match(/^([0-9]+(?:\.[0-9]+)?)\s*(?:元)?\s*(?:以下|下方)/);            /* 「28.5 以下」 */
    if (m) return Number(m[1]);
    return null;
  }
  function validateDecision(input) {
    const errors = [];
    if (!input || typeof input !== 'object') return { ok: false, errors: ['决定必须是对象'], normalized: null };
    const target = clampText(input.target, 120);
    if (!target) errors.push('target（代码与名称）必填');
    const bucket = input.bucket || 'O';
    if (!DECISION_BUCKETS.includes(bucket)) errors.push('bucket 只能是 O（赔率/波段）或 H（价值）');
    const action = input.action;
    if (!DECISION_ACTIONS.includes(action)) errors.push('action 必须是六档动作之一：' + DECISION_ACTIONS.join(' / '));
    let orderType = typeof input.order_type === 'string' && input.order_type.trim() ? input.order_type.trim() : null;
    if (orderType && !DECISION_ORDER_TYPES.includes(orderType)) errors.push('order_type 只能是：' + DECISION_ORDER_TYPES.join(' / '));
    if (input.quantity != null && !(isFiniteNumber(input.quantity) && input.quantity > 0)) errors.push('quantity 必须是正数');
    const deadlineAt = input.deadline_at != null ? normalizeDeadline(input.deadline_at) : null;
    if (input.deadline_at != null && !deadlineAt) errors.push('deadline_at 必须是 ISO 日期（YYYY-MM-DD）或日期时间');
    const reason = clampText(input.reason, 300);
    const badBranch = clampText(input.bad_branch, 500);
    const invalidation = clampText(input.invalidation, 300);
    const reEntry = clampText(input.re_entry_condition, 300);
    if (action === RISK_REDUCING_ACTION) {
      if (!deadlineAt) errors.push('降级或退出必须填 deadline_at（最晚执行时间）');
      if (!badBranch) errors.push('降级或退出必须填 bad_branch（不反弹/不按预期走时怎么办）');
    }
    if (RISK_ADDING_ACTIONS.includes(action)) {
      if (!reason) errors.push(action + '必须填 reason（赚哪种钱、为什么是现在）');
      if (!invalidation) errors.push(action + '必须填 invalidation（失效价或失效条件）');
    }
    if (input.entry_price != null && !(isFiniteNumber(input.entry_price) && input.entry_price > 0)) errors.push('entry_price 必须是正数');
    if (input.risk_amount != null && !(isFiniteNumber(input.risk_amount) && input.risk_amount >= 0)) errors.push('risk_amount 必须是 ≥ 0 的数（元）');
    /* O 侧加风险：risk_amount 与 thesis_id 必填——按规则任一未知视同不增加风险，不允许带着未知预算进仓。
     * risk_amount 可显式给出，也可由 entry_price、失效价、quantity 推算（|入场价 − 失效价| × 数量）；
     * 失效线含糊到提取不出价格时，要求显式给数，不猜。H 侧护栏本期未实现，保持未知口径。 */
    let riskAmount = isFiniteNumber(input.risk_amount) ? input.risk_amount : null;
    let riskDerived = null;
    if (RISK_ADDING_ACTIONS.includes(action) && bucket === 'O') {
      if (!clampText(input.thesis_id, 120)) errors.push(action + '（O 侧）必须填 thesis_id：同思路累计 1%R 检查依赖它，按规则任一未知视同不增加风险');
      if (riskAmount == null) {
        const invPrice = parseInvalidationPrice(input.invalidation);
        if (isFiniteNumber(input.entry_price) && invPrice != null && isFiniteNumber(input.quantity) && input.quantity > 0) {
          riskAmount = Math.round(Math.abs(input.entry_price - invPrice) * input.quantity * 100) / 100;
          riskDerived = { entry_price: input.entry_price, invalidation_price: invPrice, quantity: input.quantity, formula: '|entry_price − 失效价| × quantity' };
        } else {
          errors.push(action + '（O 侧）必须填 risk_amount（元），或提供 entry_price、quantity 与含明确失效价的 invalidation 供推算');
        }
      }
    }
    return {
      ok: errors.length === 0, errors,
      normalized: {
        target, bucket, action,
        quantity: isFiniteNumber(input.quantity) ? input.quantity : null,
        order_type: orderType, deadline_at: deadlineAt,
        reason, bad_branch: badBranch, invalidation, re_entry_condition: reEntry,
        entry_price: isFiniteNumber(input.entry_price) ? input.entry_price : null,
        risk_amount: riskAmount, risk_amount_derived: riskDerived,
        thesis_id: clampText(input.thesis_id, 120),
        created_after_the_fact: input.created_after_the_fact === true ? 1 : 0
      }
    };
  }
  /* 状态迁移：decided → placed → filled；decided/placed → revoked / expired，其余非法 */
  function decisionTransitionAllowed(from, to) {
    return (DECISION_TRANSITIONS[from] || []).includes(to);
  }
  const isRiskAddingDecision = d => !!d && RISK_ADDING_ACTIONS.includes(d.action);
  const isRiskReducingDecision = d => !!d && d.action === RISK_REDUCING_ACTION;
  /* R 金额是私人数据：输出一律用占 R 百分比（保留 3 位小数） */
  const pctOfR = (amount, R) => (isFiniteNumber(amount) && isFiniteNumber(R) && R > 0) ? Math.round(amount / R * 100 * 1000) / 1000 : null;
  const fmtRpct = p => p == null ? '—' : (Math.round(p * 1000) / 1000) + '%R';

  /* ---------- 决定卡：预算口径 ----------
   * 在途 = asOf 时刻仍承担风险的加风险 O 决定：未了结（decided/placed），
   * 或已成交但未记平仓结果（持仓中；平仓时经 note_decision 记 realized_loss 后移出，
   * 无亏损平仓记 0）。已实现亏损 = realized_loss > 0（盈利不抵扣，无须上报盈利）。 */
  function riskExposureAt(allDecisions, asIso, excludeId) {
    const t = Date.parse(asIso);
    if (!Number.isFinite(t)) return [];
    return (allDecisions || []).filter(d => {
      if (!isRiskAddingDecision(d) || d.bucket !== 'O' || d.id === excludeId) return false;
      const c = Date.parse(d.created_at);
      if (!Number.isFinite(c) || c > t) return false;
      if (d.realized_loss != null && d.loss_recorded_at && Date.parse(d.loss_recorded_at) <= t) return false;
      if (d.resolved_at && Date.parse(d.resolved_at) <= t && d.status !== 'filled') return false;
      return true;
    });
  }
  function realizedOLossesAt(allDecisions, asIso, windowMs) {
    const t = Date.parse(asIso);
    if (!Number.isFinite(t)) return 0;
    const from = t - (windowMs || 365 * 86400000);
    let sum = 0;
    for (const d of allDecisions || []) {
      if (!isRiskAddingDecision(d) || d.bucket !== 'O' || !isFiniteNumber(d.realized_loss) || d.realized_loss <= 0) continue;
      const lt = Date.parse(d.loss_recorded_at || '');
      if (Number.isFinite(lt) && lt <= t && lt >= from) sum += d.realized_loss;
    }
    return sum;
  }
  /* 最近一笔已实现亏损时刻（24 小时冻结用；任何桶的亏损都触发冷静期） */
  function lastRealizedLossAt(allDecisions, beforeIso) {
    const t = Date.parse(beforeIso);
    if (!Number.isFinite(t)) return null;
    let latest = null;
    for (const d of allDecisions || []) {
      if (!isRiskAddingDecision(d) || !isFiniteNumber(d.realized_loss) || d.realized_loss <= 0) continue;
      const lt = Date.parse(d.loss_recorded_at || '');
      if (Number.isFinite(lt) && lt <= t && (latest == null || lt > latest)) latest = lt;
    }
    return latest;
  }

  /* ---------- 决定卡：创建时点的预算与规则检查 ----------
   * 每条只给 pass / fail / unknown，不打综合分、不阻止保存；H 侧护栏本期不实现，不默认通过。 */
  function decisionChecks(decision, allDecisions, R) {
    const checks = [];
    const asOf = decision.created_at;
    if (isRiskAddingDecision(decision)) {
      const hasR = isFiniteNumber(R) && R > 0;
      const own = isFiniteNumber(decision.risk_amount) ? decision.risk_amount : null;
      if (decision.bucket === 'H') {
        for (const rule of ['single_loss', 'thesis_loss', 'rolling_budget']) {
          checks.push({ rule, label: RULE_LABELS[rule], result: 'unknown', detail: 'H 侧暴露护栏（10%R/25%R 等）本期未实现，不默认通过' });
        }
      } else if (!hasR || own == null) {
        for (const rule of ['single_loss', 'thesis_loss', 'rolling_budget']) {
          checks.push({ rule, label: RULE_LABELS[rule], result: 'unknown', detail: !hasR ? 'R 未设置：需 Murphy 确认后经 set_risk_settings 写入' : '未填 risk_amount，预算无法计算' });
        }
      } else {
        checks.push({ rule: 'single_loss', label: RULE_LABELS.single_loss, result: own <= 0.005 * R + 1e-9 ? 'pass' : 'fail', detail: `单笔拟损 ${fmtRpct(pctOfR(own, R))}，上限 0.5%R` });
        if (!decision.thesis_id) {
          checks.push({ rule: 'thesis_loss', label: RULE_LABELS.thesis_loss, result: 'unknown', detail: '未填 thesis_id，同一思路累计无法计算' });
        } else {
          const peers = riskExposureAt(allDecisions, asOf, decision.id).filter(d => d.thesis_id === decision.thesis_id);
          const total = own + peers.reduce((s, d) => s + (isFiniteNumber(d.risk_amount) ? d.risk_amount : 0), 0);
          checks.push({ rule: 'thesis_loss', label: RULE_LABELS.thesis_loss, result: total <= 0.01 * R + 1e-9 ? 'pass' : 'fail', detail: `同思路在途累计 ${fmtRpct(pctOfR(total, R))}${peers.length ? `（含同思路其它在途 ${peers.length} 张）` : ''}，上限 1%R` });
        }
        const realized = realizedOLossesAt(allDecisions, asOf);
        const inFlight = riskExposureAt(allDecisions, asOf, decision.id).reduce((s, d) => s + (isFiniteNumber(d.risk_amount) ? d.risk_amount : 0), 0);
        const total = realized + inFlight + own;
        checks.push({ rule: 'rolling_budget', label: RULE_LABELS.rolling_budget, result: total <= 0.03 * R + 1e-9 ? 'pass' : 'fail', detail: `近12个月已实现亏损 ${fmtRpct(pctOfR(realized, R))} + 在途 ${fmtRpct(pctOfR(inFlight, R))} + 本次 ${fmtRpct(pctOfR(own, R))} = ${fmtRpct(pctOfR(total, R))}，上限 3%R；盈利不抵扣` });
      }
      const lastLoss = lastRealizedLossAt(allDecisions, asOf);
      if (lastLoss != null && Date.parse(asOf) - lastLoss < 24 * 3600000) {
        checks.push({ rule: 'freeze_24h', label: RULE_LABELS.freeze_24h, result: 'fail', needs_murphy_confirmation: true, detail: `创建于已实现亏损（${shanghaiDateOf(lastLoss)}）后 24 小时内：需 Murphy 明确确认后才可执行；此标记不阻止保存` });
      } else {
        checks.push({ rule: 'freeze_24h', label: RULE_LABELS.freeze_24h, result: 'pass', detail: lastLoss == null ? '创建前 24 小时内无已实现亏损记录' : '距上一笔已实现亏损已超过 24 小时' });
      }
    } else if (isRiskReducingDecision(decision)) {
      if (!decision.order_type) checks.push({ rule: 'executable_order', label: RULE_LABELS.executable_order, result: 'unknown', detail: '未填 order_type，委托可成交性无法判定' });
      else if (decision.order_type === '等待反弹单') checks.push({ rule: 'executable_order', label: RULE_LABELS.executable_order, result: 'fail', detail: '降风险委托是「等待反弹单」：违规标记。降低风险必须可成交并持续核验，不得声称已执行退出' });
      else checks.push({ rule: 'executable_order', label: RULE_LABELS.executable_order, result: 'pass', detail: '委托方式：' + decision.order_type });
    }
    return checks;
  }

  /* ---------- 决定卡：事后逐条评分（get_discipline 用） ----------
   * 创建时检查 + 只有了结后才能判定的规则；带新事实撤销单独计数，不算违规。 */
  function decisionRuleScores(decision, allDecisions, events, R, nowIso) {
    const rules = decisionChecks(decision, allDecisions, R);
    /* 事件形状双收：main.js disciplineGet 传 {event, payload} 对象；测试/历史调用传 [event, payload] 元组。
     * 不认识的形状不能静默当「没发生」——纪律评分里那等于把违规判成通过。 */
    const evts = (Array.isArray(events) ? events : []).map(e => Array.isArray(e) ? { event: e[0], payload: e.length > 1 ? (e[1] ?? null) : null } : e);
    const changes = evts.filter(e => e && e.event === 'invalidation_changed');
    if (decision.invalidation || changes.length) {
      const loosened = changes.some(e => e.payload && e.payload.direction === '放宽');
      rules.push({ rule: 'invalidation_fixed', label: RULE_LABELS.invalidation_fixed, result: loosened ? 'fail' : 'pass', detail: loosened ? '创建后放宽过失效线' : (changes.length ? `仅收紧 ${changes.length} 次，已记录在案` : '失效线未改动') });
    }
    if (isRiskAddingDecision(decision)) {
      rules.push({ rule: 'unplanned', label: RULE_LABELS.unplanned, result: decision.created_after_the_fact ? 'fail' : 'pass', detail: decision.created_after_the_fact ? '计划外补记：成交已发生才建卡' : '计划内：先建卡后成交' });
    }
    if (isRiskReducingDecision(decision)) {
      const deadline = Date.parse(decision.deadline_at || '');
      if (decision.status === 'filled') {
        const fill = Date.parse(decision.fill_time || decision.resolved_at || '');
        const onTime = Number.isFinite(fill) && Number.isFinite(deadline) && fill <= deadline;
        rules.push({ rule: 'deadline', label: RULE_LABELS.deadline, result: onTime ? 'pass' : 'fail', detail: onTime ? '截止时间前已成交' : '超过截止时间才成交' });
      } else if (decision.status === 'revoked') {
        if (decision.has_new_fact) rules.push({ rule: 'deadline', label: RULE_LABELS.deadline, result: 'unknown', excluded: true, detail: '带新事实撤销：单独计数，不算违规' });
        else rules.push({ rule: 'deadline', label: RULE_LABELS.deadline, result: 'fail', detail: '无新事实撤销：' + (decision.revoke_reason || '未写原因') });
      } else if (decision.status === 'expired') {
        rules.push({ rule: 'deadline', label: RULE_LABELS.deadline, result: 'fail', detail: '过期未处理' });
      } else {
        const now = Date.parse(nowIso);
        const overdue = Number.isFinite(now) && Number.isFinite(deadline) && now > deadline;
        rules.push({ rule: 'deadline', label: RULE_LABELS.deadline, result: overdue ? 'fail' : 'unknown', detail: overdue ? '已过截止时间仍未了结' : '尚未了结，暂无法判定' });
      }
    }
    return rules;
  }

  /* ---------- 决定卡：预算使用情况（占 R 百分比；R 未设置时如实标注） ---------- */
  function decisionBudgetUsage(decision, allDecisions, R, nowIso) {
    if (!isRiskAddingDecision(decision)) return null;
    if (decision.bucket === 'H') return { bucket: 'H', note: 'H 侧暴露护栏（10%R/25%R 等）本期未实现，不默认通过' };
    if (!(isFiniteNumber(R) && R > 0)) return { r_missing: true, note: 'R 未设置：预算以占 R 百分比呈现，需 Murphy 确认后经 set_risk_settings 写入' };
    const own = isFiniteNumber(decision.risk_amount) ? decision.risk_amount : null;
    const exposure = riskExposureAt(allDecisions, nowIso, decision.id);
    const thesisPeers = decision.thesis_id ? exposure.filter(d => d.thesis_id === decision.thesis_id) : [];
    const sum = list => list.reduce((s, d) => s + (isFiniteNumber(d.risk_amount) ? d.risk_amount : 0), 0);
    const realized = realizedOLossesAt(allDecisions, nowIso);
    return {
      single_pct: pctOfR(own, R),
      thesis_pct: decision.thesis_id ? pctOfR((own || 0) + sum(thesisPeers), R) : null,
      rolling_pct: pctOfR(realized + sum(exposure) + (own || 0), R),
      limits_pct: { single: 0.5, thesis: 1, rolling: 3 },
      note: '口径：在途=未了结或已成交未记平仓结果的加风险 O 卡；已实现亏损=平仓时记录的 realized_loss；盈利不抵扣。'
    };
  }

  /* ---------- 决定卡：每日待办（无待办时静默；有则返回可直接发送的中文提醒） ---------- */
  function dailyCheckSummary(pendingDecisions, allDecisions, nowIso, R) {
    const items = [];
    for (const d of pendingDecisions || []) {
      if (!d.deadline_at) continue;
      if (isOverdue(d.deadline_at, nowIso)) {
        items.push({ kind: 'overdue', decision_id: d.id, target: d.target, action: d.action, day_number: decisionDayNumber(d.created_at, nowIso), deadline_at: d.deadline_at, text: `已超时未执行：${d.target}「${d.action}」第 ${decisionDayNumber(d.created_at, nowIso)} 天，截止 ${shanghaiDateOf(d.deadline_at)} 已过；今天必须变成已成交，或撤销并写下理由` });
      } else if (shanghaiDateOf(d.deadline_at) === shanghaiDateOf(nowIso)) {
        items.push({ kind: 'due_today', decision_id: d.id, target: d.target, action: d.action, day_number: decisionDayNumber(d.created_at, nowIso), deadline_at: d.deadline_at, text: `今日截止：${d.target}「${d.action}」今天内必须成交，或撤销并写下理由` });
      }
    }
    for (const d of pendingDecisions || []) {
      if (!isRiskAddingDecision(d)) continue;
      const last = lastRealizedLossAt(allDecisions, d.created_at);
      if (last != null && Date.parse(d.created_at) - last < 24 * 3600000) {
        items.push({ kind: 'needs_confirmation', decision_id: d.id, target: d.target, action: d.action, text: `待确认：${d.target}「${d.action}」创建于已实现亏损后 24 小时内，需 Murphy 明确确认后才执行` });
      }
    }
    /* 预算使用（近 12 个月已实现亏损 + 在途，占 R 百分比，上限 3%R）：
     * 两种返回都带 budget 数据；提醒文本只在有待办时附预算行。 */
    const hasR = isFiniteNumber(R) && R > 0;
    const inFlightSum = riskExposureAt(allDecisions, nowIso, null).reduce((s, d) => s + (isFiniteNumber(d.risk_amount) ? d.risk_amount : 0), 0);
    const realizedSum = hasR ? realizedOLossesAt(allDecisions, nowIso) : null;
    const budget = hasR
      ? { realized_12m_pct: pctOfR(realizedSum, R), in_flight_pct: pctOfR(inFlightSum, R), used_pct: pctOfR(realizedSum + inFlightSum, R), limit_pct: 3, note: '近 12 个月已实现亏损 + 在途，占 R 百分比；上限 3%R；盈利不抵扣。' }
      : { r_missing: true, note: 'R 未设置：预算使用无法计算，需 Murphy 确认后经 set_risk_settings 写入。' };
    if (!items.length) return { silent: true, budget };
    const lines = ['【决定卡 · 今日待办】'];
    items.forEach((it, i) => lines.push(`${i + 1}. ${it.text}`));
    lines.push('一个决定只能变成「已成交」或「撤销并写下理由」，没有第三种中间状态。');
    lines.push(hasR
      ? `预算使用：近 12 个月已实现亏损 + 在途 已用 ${fmtRpct(budget.used_pct)} / 上限 3%R（盈利不抵扣）。`
      : '预算使用：R 未设置，无法计算（需 Murphy 确认后经 set_risk_settings 写入）。');
    return { silent: false, items, text: lines.join('\n'), budget };
  }

  /* ---------- 覆盖率计算 ---------- */
  function coverageSummary(coverage) {
    if (!coverage || typeof coverage !== 'object') return { denominator: 0, succeeded: 0, pct: null, missing: [], errors: [] };
    const denominator = isFiniteNumber(coverage.denominator) ? coverage.denominator : 0;
    const succeeded = isFiniteNumber(coverage.succeeded) ? coverage.succeeded : 0;
    const pct = denominator > 0 ? Math.round(succeeded / denominator * 1000) / 10 : null;
    return { denominator, succeeded, pct, missing: coverage.missing || [], errors: coverage.errors || [] };
  }

  /* SQL 字符串字面量安全转义（db.exec 支持参数，读取尽量用参数；
   * 此函数只用于无法参数化的少数场景，值域受上游格式校验约束）。 */
  function sqlText(value) {
    return '\'' + String(value == null ? '' : value).replace(/'/g, '\'\'') + '\'';
  }

  const DeskCore = {
    SLOTS, POOL, VIEWS, MESSAGE_KINDS, CATEGORIES, BATCH_KINDS, MIGRATIONS, DB_VERSION,
    DECISION_ACTIONS, RISK_ADDING_ACTIONS, RISK_REDUCING_ACTION, DECISION_BUCKETS, DECISION_ORDER_TYPES,
    DECISION_STATUSES, DECISION_EVENT_TYPES, FILL_SOURCES, INVAL_DIRECTIONS, DECISION_TRANSITIONS, RULE_LABELS,
    nowISO, isISO, isDate, isFiniteNumber, clampText, hashString, itemContentHash,
    validateBatch, validateItem, normalizeItem, validateSeries, downgradesPublishedEntry,
    slotStatus, jnkSpyDerived, noteSavePlan, notesToMarkdown, coverageSummary, sqlText,
    shanghaiDateOf, decisionDayNumber, normalizeDeadline, isOverdue, validateDecision, decisionTransitionAllowed, parseInvalidationPrice,
    isRiskAddingDecision, isRiskReducingDecision, pctOfR, riskExposureAt, realizedOLossesAt, lastRealizedLossAt,
    decisionChecks, decisionRuleScores, decisionBudgetUsage, dailyCheckSummary
  };

  root.DeskCore = DeskCore;
  if (typeof module !== 'undefined' && module.exports) module.exports = DeskCore;
})(globalThis);
