/* desk-journal.js — A 组：投资日记分析 / 周复盘
 * 职责：
 *   journal.analyze       按 261124 投资Harness V1 五步框架分析一条「已冻结」日记（note_id+revision）；
 *   journal.analysis      查询分析状态与结果（顺带向宿主同步 run 终态）；
 *   journal.review        本地周复盘草稿：复用 decisions/fills 可得字段做确定性统计，缺盈亏如实标注；
 *   journal.review.latest 最近一次周复盘。
 * 模型调用：cindy.tasks 普通任务（create/send/getRun/readMessages），requestKey 持久幂等；
 *   显式指定 glm-5.3-flash——先解析 tasks.models() 目录，找不到即报 MODEL_UNAVAILABLE，绝不静默换模型；
 *   run 完成后回读 acceptedConfig 核对模型，不一致按 model_mismatch 终态拒绝采信，不静默错配。
 * 行情材料：可选 ctx.marketBrief({symbols, topics}) 钩子（Lead 侧实现）。不存在/抛错/返回 null
 *   都视为未接入，照常分析；接入时把 fingerprint（行情数据日）计入 inputHash——同一版日记
 *   在新的行情日会生成新分析，而不是永远回放旧结果。
 * 边界：只读 notes/note_versions/decisions/risk_settings 等既有表；自身只写 journal_analyses /
 *   journal_reviews 两张新表与 runs 运行记录。不写日记原文、不改决定卡；AI 结果只是草稿/研究输入，
 *   不覆盖任何用户内容，不构成交易指令。
 */
const DeskJournal = (() => {
  'use strict';

  /* ---------------- 常量 ---------------- */
  const MODEL_REQUESTED = 'glm-5.3-flash';      // 指定模型；解析不到就报错，不静默换
  const ANALYZE_PROMPT_VERSION = 'jrn-analyze-harness-v1';   // 五步框架提示词版本
  const REVIEW_PROMPT_VERSION = 'jrn-review-weekly-v1';      // 周复盘提示词版本
  const CTX_LIMIT = 30000;                      // tasks.send context 上限 32768，留余量
  const WINDOW_MAX_DAYS = 31;
  const DECISION_ACTIONS = ['不投入', '继续观察', '建立验证仓', '升级确认仓', '不加仓', '降级或退出'];
  const RISK_ADDING_ACTIONS = ['建立验证仓', '升级确认仓'];
  const RISK_REDUCING_ACTION = '降级或退出';
  const UNTRADED_ACTIONS = ['不投入', '继续观察'];

  /* ---------------- 自身表（经 main.js boot 的 featureSchema 幂等执行） ---------------- */
  const schema = [
    'CREATE TABLE IF NOT EXISTS journal_analyses (id TEXT PRIMARY KEY, note_id TEXT NOT NULL, note_revision INTEGER NOT NULL, attempt INTEGER NOT NULL DEFAULT 1, input_hash TEXT NOT NULL, status TEXT NOT NULL DEFAULT \'queued\', model TEXT, model_verified INTEGER, task_id TEXT, run_id TEXT, request_key_create TEXT, request_key_send TEXT, prompt_version TEXT NOT NULL, result_text TEXT, result_meta_json TEXT, error_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)',
    'CREATE INDEX IF NOT EXISTS idx_journal_analyses_input ON journal_analyses (input_hash, attempt)',
    'CREATE INDEX IF NOT EXISTS idx_journal_analyses_note ON journal_analyses (note_id, created_at)',
    'CREATE TABLE IF NOT EXISTS journal_reviews (id TEXT PRIMARY KEY, week_start TEXT NOT NULL, week_end TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 1, input_hash TEXT NOT NULL, status TEXT NOT NULL DEFAULT \'queued\', model TEXT, model_verified INTEGER, task_id TEXT, run_id TEXT, request_key_create TEXT, request_key_send TEXT, prompt_version TEXT NOT NULL, stats_json TEXT, result_text TEXT, result_meta_json TEXT, error_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)',
    'CREATE INDEX IF NOT EXISTS idx_journal_reviews_input ON journal_reviews (input_hash, attempt)',
    'CREATE INDEX IF NOT EXISTS idx_journal_reviews_week ON journal_reviews (week_start, created_at)'
  ];

  /* ---------------- 小工具 ---------------- */
  const nowISOOf = ctx => (ctx && typeof ctx.nowISO === 'function' ? ctx.nowISO() : new Date().toISOString());
  const clampText = (s, n) => { const t = String(s == null ? '' : s); return t.length <= n ? t : t.slice(0, Math.max(0, n - 1)) + '…'; };
  function clampWithNote(text, n, marker) {
    const t = String(text == null ? '' : text);
    return t.length <= n ? t : t.slice(0, n) + '\n' + marker;
  }
  const parseJsonSafe = (text, fallback) => { try { return text == null ? fallback : JSON.parse(text); } catch (_) { return fallback; } };
  function hashStr(s) {
    let h1 = 0x811c9dc5 >>> 0, h2 = 0x01000193 >>> 0;
    for (let i = 0; i < s.length; i++) { h1 = ((h1 ^ s.charCodeAt(i)) * 16777619) >>> 0; h2 = (h2 + s.charCodeAt(i) * (i % 7 + 1)) >>> 0; }
    return ('0000000' + h1.toString(16)).slice(-8) + ('0000000' + h2.toString(16)).slice(-8) + '-' + s.length.toString(36);
  }
  function throwErr(code, message) { const e = new Error(message); e.errorCode = code; throw e; }
  const isDateStr = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
  const shanghaiDateStr = iso => { const t = Date.parse(iso); return Number.isFinite(t) ? new Date(t + 8 * 3600 * 1000).toISOString().slice(0, 10) : null; };
  const windowMs = (from, to) => ({ fromMs: Date.parse(from + 'T00:00:00+08:00'), toMs: Date.parse(to + 'T23:59:59+08:00') });
  /* 含某日期的那一周（上海周，周一为起点）→ [周一, 周日] */
  function weekOf(dateStr) {
    const base = Date.parse(dateStr + 'T00:00:00Z');
    if (!Number.isFinite(base)) return null;
    const wd = new Date(base).getUTCDay();
    const monday = base - ((wd + 6) % 7) * 86400000;
    return { from: new Date(monday).toISOString().slice(0, 10), to: new Date(monday + 6 * 86400000).toISOString().slice(0, 10) };
  }
  /* 默认窗口：上一个完整自然周（今天所在周未结束，不冒充完整周） */
  function lastFullWeek(nowIso) {
    const today = shanghaiDateStr(nowIso);
    const week = weekOf(today);
    const monday = Date.parse(week.from + 'T00:00:00Z');
    return { from: new Date(monday - 7 * 86400000).toISOString().slice(0, 10), to: new Date(monday - 86400000).toISOString().slice(0, 10) };
  }

  /* ---------------- 模型目录解析（不静默错配） ----------------
   * 文档：tasks.create 的 route = {agentKind:'cc'|'codex'|'pi', providerId, model, effort, fastMode}；
   * tasks.models() 只返回「可见模型」的统一目录（Murphy 的模型可见性里 glm-5.3-flash 被隐藏，
   * 2026-11-30 Lead 在真实宿主核实——模型本身可用：本协作组与定时任务都在显式指定它跑）。
   * 因此目录匹配得到就按目录选（glm 优先），匹配不到改用下面的显式兜底路由派发，由宿主裁决可用性；
   * 兜底是同一个模型，不是换模型；run 结束后 acceptedConfig 归一核对照旧。 */
  const MODEL_ROUTE_FALLBACK = { agentKind: 'cc', providerId: 'glm', model: 'glm-5.3-flash' };
  function normModelName(v) {
    return String(v == null ? '' : v).toLowerCase().trim()
      .replace(/\[[^\]]*\]\s*$/, '')   /* 去掉 [1m] 这类后缀 */
      .split('/').pop().trim();        /* 去掉「来源/」或「引擎/」前缀 */
  }
  function kindCanonical(k) {
    const s = String(k == null ? '' : k).toLowerCase().replace(/[_\s-]/g, '');
    if (s === 'cc' || s === 'claudecode' || s === 'claude') return 'cc';
    if (s === 'codex' || s === 'openai') return 'codex';
    if (s === 'pi') return 'pi';
    return k;
  }
  function flattenCatalog(catalog) {
    const out = [];
    const pushGroup = (kind, list) => {
      if (!Array.isArray(list)) return;
      for (const e of list) if (e && typeof e === 'object' && !Array.isArray(e)) out.push({ groupKind: kind || undefined, entry: e });
    };
    if (Array.isArray(catalog)) { pushGroup(undefined, catalog); return out; }
    if (!catalog || typeof catalog !== 'object') return out;
    if (Array.isArray(catalog.models)) pushGroup(undefined, catalog.models);
    else if (Array.isArray(catalog.routes)) pushGroup(undefined, catalog.routes);
    else if (Array.isArray(catalog.items)) pushGroup(undefined, catalog.items);
    else if (Array.isArray(catalog.options)) pushGroup(undefined, catalog.options);
    else for (const k of Object.keys(catalog)) pushGroup(k, catalog[k]);   /* 引擎名分组：{claude_code:[…], codex:[…]} */
    return out;
  }
  function findModelRoute(catalog) {
    const target = normModelName(MODEL_REQUESTED);
    const hits = [];
    for (const { groupKind, entry } of flattenCatalog(catalog)) {
      const r = entry.route && typeof entry.route === 'object' ? entry.route : null;
      const names = [entry.model, entry.modelId, entry.id, r && r.model, r && r.modelId]
        .filter(v => typeof v === 'string' && v.trim());
      if (!names.some(n => normModelName(n) === target)) continue;
      let route;
      if (r && (r.agentKind || r.model)) route = { ...r };   /* 条目自带完整 route：原样保留，不猜来源 */
      else {
        const provider = entry.providerId || (r && r.providerId) || entry.defaultProviderId ||
          (Array.isArray(entry.providers) && entry.providers[0] && entry.providers[0].id) || undefined;
        const model = entry.model || entry.modelId || (r && r.model) || (r && r.modelId) || entry.id;
        route = { agentKind: kindCanonical(entry.agentKind || entry.agent || groupKind) || 'cc', model };
        if (provider) route.providerId = provider;
        const eff = entry.defaultEffort || entry.effort || (r && r.effort);
        if (eff) route.effort = eff;
        const fm = entry.fastMode !== undefined ? entry.fastMode : (r ? r.fastMode : undefined);
        if (fm !== undefined && fm !== null) route.fastMode = fm;   /* 显式 false 也保留 */
        const dev = entry.agentDeviceId || (r && r.agentDeviceId);
        if (dev) route.agentDeviceId = dev;
      }
      const prov = String(entry.providerId || (r && r.providerId) || entry.providerName || entry.defaultProviderId || '').toLowerCase();
      hits.push({ score: prov === 'glm' ? 0 : prov.includes('z-ai') ? 1 : 2, route });
    }
    if (!hits.length) return null;
    hits.sort((a, b) => a.score - b.score);   /* glm 优先，其次 z-ai，其余取第一条 */
    return hits[0].route;
  }
  function catalogSummary(catalog) {
    const cands = flattenCatalog(catalog).slice(0, 12).map(({ groupKind, entry }) => {
      const r = entry.route && typeof entry.route === 'object' ? entry.route : null;
      const parts = [];
      const ak = entry.agentKind || entry.agent || (r && r.agentKind) || groupKind;
      if (ak != null) parts.push('kind:' + clampText(String(ak), 14));
      const idv = entry.id != null ? entry.id : (r && r.id);
      if (idv != null) parts.push('id:' + clampText(String(idv), 24));
      const mv = entry.model || (r && r.model);
      if (mv) parts.push('model:' + clampText(String(mv), 24));
      if (entry.modelId) parts.push('modelId:' + clampText(String(entry.modelId), 24));
      const pv = entry.providerId || (r && r.providerId) || entry.defaultProviderId;
      if (pv) parts.push('provider:' + clampText(String(pv), 18));
      return '{' + parts.join(', ') + '}';
    });
    let list = cands.join(' ');
    if (list.length > 600) list = list.slice(0, 600) + '…';
    const shape = Array.isArray(catalog) ? '数组' : (catalog && typeof catalog === 'object' ? '对象，顶层键: ' + Object.keys(catalog).slice(0, 10).join(',') : String(catalog));
    return shape + '；候选（最多 12 条）：' + (list || '（无法摊平出条目）');
  }
  async function resolveModelRoute(tasks) {
    if (!tasks || typeof tasks !== 'object' || typeof tasks.create !== 'function' || typeof tasks.send !== 'function') {
      throwErr('TASKS_UNAVAILABLE', '任务通道不可用：ctx.tasks 缺少 create/send。');
    }
    const fallback = note => ({ route: { ...MODEL_ROUTE_FALLBACK }, source: 'fallback', catalogSummary: null, note });
    if (typeof tasks.models !== 'function') return fallback('tasks.models 不可用：按显式兜底路由派发，由宿主裁决。');
    let catalog;
    try { catalog = await tasks.models(); }
    catch (e) { return fallback('tasks.models 抛错（' + clampText(e && e.message || e, 80) + '）：按显式兜底路由派发，由宿主裁决。'); }
    const route = findModelRoute(catalog);
    if (route) return { route, source: 'catalog', catalogSummary: null, note: null };
    return { route: { ...MODEL_ROUTE_FALLBACK }, source: 'fallback', catalogSummary: catalogSummary(catalog),
      note: '模型目录（只列可见模型）未列出 glm-5.3-flash：按显式路由派发，由宿主裁决可用性。' };
  }
  function acceptedModelOf(state) {
    const c = state && state.acceptedConfig;
    if (!c || typeof c !== 'object') return undefined;
    return (typeof c.model === 'string' && c.model) || (c.route && typeof c.route.model === 'string' && c.route.model) ||
      (typeof c.modelId === 'string' && c.modelId) || (c.route && typeof c.route.modelId === 'string' && c.route.modelId) || undefined;
  }

  /* ---------------- run 终态读取（SDK 失败抛错；这里全部防御式解析） ---------------- */
  const DONE_STATES = ['completed', 'done', 'succeeded'];
  const FAILED_STATES = ['failed', 'error', 'cancelled', 'canceled'];
  function messageText(m) {
    if (!m) return '';
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) return m.content.map(b => (b && typeof b === 'object' && typeof b.text === 'string' ? b.text : (typeof b === 'string' ? b : ''))).join('');
    if (typeof m.text === 'string') return m.text;
    return '';
  }
  function pickOutput(page, outputId) {
    const msgs = Array.isArray(page && page.messages) ? page.messages : [];
    if (outputId) {
      const hit = msgs.find(m => m && (m.id === outputId || m.messageId === outputId));
      if (hit) return messageText(hit);
    }
    for (let i = msgs.length - 1; i >= 0; i--) { const m = msgs[i]; const role = m && (m.role || m.sender); if (role === 'assistant') return messageText(m); }
    return msgs.length ? messageText(msgs[msgs.length - 1]) : '';
  }

  function parseSections(text) {
    if (typeof text !== 'string' || !text.trim()) return null;
    const sections = {}; let current = null; let buf = [];
    for (const line of text.split(/\r?\n/)) {
      const m = /^##\s+(.+)$/.exec(line.trim());
      if (m) { if (current) sections[current] = buf.join('\n').trim(); current = m[1].trim(); buf = []; }
      else if (current) buf.push(line);
    }
    if (current) sections[current] = buf.join('\n').trim();
    return Object.keys(sections).length ? sections : null;
  }

  /* ---------------- 第七节「可操作标的（JSON）」解析与逐条校验 ----------------
   * parseSections 只把行首 '## ' 当标题，JSON 代码块内的行原样保留在节正文里，
   * 不会被误当标题；候选抽取单独用围栏/数组定位，不依赖 parseSections。 */
  const CANDIDATE_STANCES = ['偏多', '偏空', '观察', '中性'];
  const CANDIDATE_STEP_KEYS = ['trend', 'level', 'reaction', 'driver', 'scenario'];
  function extractCandidateBlock(text) {
    if (typeof text !== 'string') return null;
    const m = /##\s*可操作标的[（(]JSON[)）]\s*\n([\s\S]*?)(?=\n##\s|$)/.exec(text);
    if (!m) return null;
    const body = m[1].trim();
    const fence = /```(?:json)?\s*\n([\s\S]*?)```/.exec(body);
    if (fence) return fence[1].trim();
    const arr = /\[[\s\S]*\]/.exec(body);
    return arr ? arr[0].trim() : (body || null);
  }
  function extractCandidates(text, universe) {
    const block = extractCandidateBlock(text);
    if (block == null) return { candidates: [], candidates_note: '该分析未包含结构化候选' };
    let arr;
    try { arr = JSON.parse(block); }
    catch (e) { return { candidates: [], candidates_note: '候选 JSON 解析失败：' + clampText(e && e.message, 80) }; }
    if (!Array.isArray(arr)) return { candidates: [], candidates_note: '候选 JSON 不是数组' };
    if (arr.length === 0) return { candidates: [], candidates_note: '模型未给出候选（证据不足或返回空数组）' };
    const universeSet = universe && universe.length ? new Set(universe.map(u => String(u).trim().toUpperCase())) : null;
    if (!universeSet) return { candidates: [], candidates_note: '没有行情材料，标的清单未知，候选全部丢弃' };
    const noteParts = [];
    const out = [];
    for (let i = 0; i < arr.length; i++) {
      if (out.length >= 5) { noteParts.push('候选超过 5 条，仅保留前 5'); break; }
      const raw = arr[i];
      const drop = reason => noteParts.push('丢弃第 ' + (i + 1) + ' 条：' + reason);
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { drop('不是对象'); continue; }
      const symbol = typeof raw.symbol === 'string' ? raw.symbol.trim().toUpperCase() : '';
      if (!symbol) { drop('缺少 symbol'); continue; }
      if (!universeSet.has(symbol)) { drop('symbol 不在行情材料清单：' + clampText(symbol, 16)); continue; }
      const stance = typeof raw.stance === 'string' ? raw.stance.trim() : '';
      if (!CANDIDATE_STANCES.includes(stance)) { drop('stance 非法：' + clampText(stance || '空', 12)); continue; }
      const stepsIn = raw.steps && typeof raw.steps === 'object' && !Array.isArray(raw.steps) ? raw.steps : null;
      const missing = stepsIn ? CANDIDATE_STEP_KEYS.filter(k => !(typeof stepsIn[k] === 'string' && stepsIn[k].trim())) : CANDIDATE_STEP_KEYS;
      if (missing.length) { drop('steps 缺 ' + missing.join('/')); continue; }
      out.push({
        symbol,
        stance,
        zone: clampText(String(raw.zone == null ? '' : raw.zone).trim() || '未给出', 80),
        logic: clampText(String(raw.logic == null ? '' : raw.logic).trim() || '未给出', 80),
        steps: (() => { const o = {}; for (const k of CANDIDATE_STEP_KEYS) o[k] = clampText(String(stepsIn[k]).trim(), 60); return o; })()
      });
    }
    const note = out.length === 0
      ? '候选全部不合格：' + noteParts.join('；')
      : (noteParts.length ? noteParts.join('；') : null);
    return { candidates: out, candidates_note: note };
  }

  /* ---------------- 行读写 ---------------- */
  async function insertAnalysis(ctx, row) {
    await ctx.dbBatch([{ sql: 'INSERT INTO journal_analyses (id, note_id, note_revision, attempt, input_hash, status, model, model_verified, task_id, run_id, request_key_create, request_key_send, prompt_version, result_text, result_meta_json, error_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      params: [row.id, row.note_id, row.note_revision, row.attempt, row.input_hash, row.status, row.model || null, row.model_verified == null ? null : row.model_verified, row.task_id || null, row.run_id || null, row.request_key_create || null, row.request_key_send || null, row.prompt_version, row.result_text || null, row.result_meta_json || null, row.error_json || null, row.created_at, row.updated_at] }]);
  }
  async function updateAnalysis(ctx, id, patch) {
    const sets = ['updated_at = ?']; const params = [ctx.nowISO()];
    for (const k of ['status', 'model', 'model_verified', 'task_id', 'run_id', 'request_key_create', 'request_key_send', 'result_text', 'result_meta_json', 'error_json']) {
      if (patch[k] !== undefined) { sets.push(k + ' = ?'); params.push(patch[k] == null ? null : patch[k]); }
    }
    params.push(id);
    await ctx.dbBatch([{ sql: 'UPDATE journal_analyses SET ' + sets.join(', ') + ' WHERE id = ?', params }]);
  }
  async function insertReview(ctx, row) {
    await ctx.dbBatch([{ sql: 'INSERT INTO journal_reviews (id, week_start, week_end, attempt, input_hash, status, model, model_verified, task_id, run_id, request_key_create, request_key_send, prompt_version, stats_json, result_text, result_meta_json, error_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      params: [row.id, row.week_start, row.week_end, row.attempt, row.input_hash, row.status, row.model || null, row.model_verified == null ? null : row.model_verified, row.task_id || null, row.run_id || null, row.request_key_create || null, row.request_key_send || null, row.prompt_version, row.stats_json || null, row.result_text || null, row.result_meta_json || null, row.error_json || null, row.created_at, row.updated_at] }]);
  }
  async function updateReview(ctx, id, patch) {
    const sets = ['updated_at = ?']; const params = [ctx.nowISO()];
    for (const k of ['status', 'model', 'model_verified', 'task_id', 'run_id', 'request_key_create', 'request_key_send', 'result_text', 'result_meta_json', 'error_json']) {
      if (patch[k] !== undefined) { sets.push(k + ' = ?'); params.push(patch[k] == null ? null : patch[k]); }
    }
    params.push(id);
    await ctx.dbBatch([{ sql: 'UPDATE journal_reviews SET ' + sets.join(', ') + ' WHERE id = ?', params }]);
  }
  async function recordRun(ctx, id, taskKey, startedAt, status, summary, errors) {
    try {
      await ctx.dbBatch([{ sql: 'INSERT OR REPLACE INTO runs (id, task_key, batch_id, started_at, finished_at, status, coverage_json, errors_json, summary) VALUES (?,?,?,?,?,?,?,?,?)',
        params: [String(id).slice(0, 128), taskKey, null, startedAt, ctx.nowISO(), status, null, JSON.stringify(errors || []), clampText(summary, 1000)] }]);
    } catch (_) { /* runs 表记录失败不阻断主流程 */ }
  }
  /* result_meta_json 形状：新版 = { sections, candidates?, candidates_note?, universe? }；
   * 旧版（升级前的历史行）= sections 映射本身。wantCandidates 仅分析行使用。 */
  function metaParts(metaJson, wantCandidates) {
    const meta = parseJsonSafe(metaJson, null);
    const isNew = meta && typeof meta === 'object' && !Array.isArray(meta) && (meta.sections !== undefined || meta.candidates !== undefined);
    const sections = isNew ? (meta.sections && typeof meta.sections === 'object' ? meta.sections : null)
      : (meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : null);
    if (!wantCandidates) return { sections, candidates: undefined, candidates_note: undefined };
    if (!isNew) return { sections, candidates: [], candidates_note: meta ? '该分析未包含结构化候选' : null };
    const candidates = Array.isArray(meta.candidates) ? meta.candidates : [];
    let note = meta.candidates_note != null ? meta.candidates_note : null;
    if (!candidates.length && note == null) note = '该分析未包含结构化候选';
    return { sections, candidates, candidates_note: note };
  }
  function rowView(row, wantCandidates) {
    const err = parseJsonSafe(row.error_json, null);
    const parts = metaParts(row.result_meta_json, wantCandidates === true);
    const env = parseJsonSafe(row.result_meta_json, null);
    const modelSource = env && typeof env === 'object' && !Array.isArray(env) && typeof env.model_source === 'string' ? env.model_source : undefined;
    const result = row.status === 'done' ? {
      text: row.result_text || '', sections: parts.sections, completed_at: row.updated_at,
      ...(wantCandidates === true ? { candidates: parts.candidates, candidates_note: parts.candidates_note } : {})
    } : null;
    return {
      id: row.id, status: row.status,
      model: { requested: MODEL_REQUESTED, resolved: row.model || null, verified: row.model_verified == null ? null : !!row.model_verified, ...(modelSource ? { source: modelSource } : {}) },
      task_id: row.task_id || null, run_id: row.run_id || null,
      request_keys: { create: row.request_key_create || null, send: row.request_key_send || null },
      prompt_version: row.prompt_version,
      result,
      error: err || null,
      created_at: row.created_at, updated_at: row.updated_at
    };
  }

  /* ---------------- 同步 run 终态（页面轮询入口顺带完成） ---------------- */
  async function syncRun(ctx, tasks, row, isReview) {
    if (!tasks || typeof tasks.getRun !== 'function') return row;
    if (row.status === 'done' || row.status === 'failed' || !row.run_id) return row;
    let state = null;
    try { state = await tasks.getRun({ runId: row.run_id }); }
    catch (_) { return row; /* 读取失败属暂时性：下轮再同步，不把 run 误判为失败 */ }
    const status = state && typeof state.status === 'string' ? state.status.toLowerCase() : '';
    const accepted = acceptedModelOf(state);
    /* 归一比对：宿主回传的模型名可能带来源前缀或 [1m] 后缀（如 z-ai/glm-5.3-flash[1m]） */
    const mismatch = typeof accepted === 'string' && normModelName(accepted) !== normModelName(MODEL_REQUESTED);
    if (DONE_STATES.includes(status)) {
      if (mismatch) {
        const err = { code: 'MODEL_MISMATCH', kind: 'model_mismatch', message: 'run 实际模型为 ' + accepted + '，与指定的 ' + MODEL_REQUESTED + ' 不符；结果不采信。' };
        await (isReview ? updateReview : updateAnalysis)(ctx, row.id, { status: 'failed', model_verified: 0, model: accepted, error_json: JSON.stringify(err) });
        await recordRun(ctx, row.id, isReview ? 'journal-review' : 'journal-analyze', row.created_at, 'failed', err.message, [{ source: 'journal', error: err.message }]);
        return { ...row, status: 'failed', error_json: JSON.stringify(err), model: accepted, model_verified: 0 };
      }
      if (!state.outputMessageId) {
        const err = { code: 'RUN_NO_OUTPUT', kind: 'execution', message: 'run 已结束但缺少最终消息 ID，结果无法取回；不冒充完成。' };
        await (isReview ? updateReview : updateAnalysis)(ctx, row.id, { status: 'failed', model_verified: accepted ? 1 : null, error_json: JSON.stringify(err) });
        await recordRun(ctx, row.id, isReview ? 'journal-review' : 'journal-analyze', row.created_at, 'failed', err.message, [{ source: 'journal', error: err.message }]);
        return { ...row, status: 'failed', error_json: JSON.stringify(err) };
      }
      let text = '';
      try { text = pickOutput(await tasks.readMessages({ taskId: row.task_id, limit: 100 }), state.outputMessageId); }
      catch (_) { return row; /* 消息页暂不可读：下轮再取 */ }
      if (!text.trim()) {
        const err = { code: 'RUN_EMPTY_OUTPUT', kind: 'execution', message: '最终消息为空，结果不采信。' };
        await (isReview ? updateReview : updateAnalysis)(ctx, row.id, { status: 'failed', model_verified: accepted ? 1 : null, error_json: JSON.stringify(err) });
        await recordRun(ctx, row.id, isReview ? 'journal-review' : 'journal-analyze', row.created_at, 'failed', err.message, [{ source: 'journal', error: err.message }]);
        return { ...row, status: 'failed', error_json: JSON.stringify(err) };
      }
      const meta = parseSections(text);
      let metaJson;
      if (isReview) {
        metaJson = meta ? JSON.stringify(meta) : null;
      } else {
        /* 派发时在 result_meta_json 里暂存 {universe}（当时模型看到的标的清单），完成时用于校验候选 */
        const prevMeta = parseJsonSafe(row.result_meta_json, null);
        const universe = prevMeta && typeof prevMeta === 'object' && !Array.isArray(prevMeta) && Array.isArray(prevMeta.universe) ? prevMeta.universe : null;
        const cand = extractCandidates(text, universe);
        metaJson = JSON.stringify({ sections: meta || {}, candidates: cand.candidates, candidates_note: cand.candidates_note, ...(universe ? { universe } : {}) });
      }
      await (isReview ? updateReview : updateAnalysis)(ctx, row.id, {
        status: 'done', model_verified: accepted ? 1 : null, result_text: text,
        result_meta_json: metaJson, error_json: null
      });
      await recordRun(ctx, row.id, isReview ? 'journal-review' : 'journal-analyze', row.created_at, 'success',
        (isReview ? '周复盘' : '日记分析') + '完成' + (accepted ? '（模型已核对：' + accepted + '）' : '（宿主未回传模型字段，无法核对，已如实标注）'), []);
      return { ...row, status: 'done', model_verified: accepted ? 1 : null, result_text: text, result_meta_json: metaJson, error_json: null };
    }
    if (FAILED_STATES.includes(status)) {
      const err = { code: 'RUN_FAILED', kind: 'execution', message: '任务 run 终态失败（' + (state && state.status) + '）' + ((state && state.message) ? '：' + clampText(state.message, 200) : '') + '。' };
      await (isReview ? updateReview : updateAnalysis)(ctx, row.id, { status: 'failed', error_json: JSON.stringify(err) });
      await recordRun(ctx, row.id, isReview ? 'journal-review' : 'journal-analyze', row.created_at, 'failed', err.message, [{ source: 'journal', error: err.message }]);
      return { ...row, status: 'failed', error_json: JSON.stringify(err) };
    }
    /* running / reconciling / 未知：继续等待；reconciling 不冒充终态 */
    if (row.status !== 'running') await (isReview ? updateReview : updateAnalysis)(ctx, row.id, { status: 'running' });
    return { ...row, status: 'running', reconciling: status === 'reconciling' };
  }

  /* ---------------- 派发（create + send，requestKey 持久幂等） ---------------- */
  function errKindOf(code) {
    const c = String(code || '');
    if (c === 'PERMISSION_DENIED') return 'permission';
    if (c === 'ROUTE_UNAVAILABLE' || c === 'MODEL_UNAVAILABLE') return 'model';
    if (c === 'DELIVERY_UNCERTAIN') return 'dispatch_uncertain';
    if (c === 'REQUEST_KEY_CONFLICT') return 'conflict';
    if (c === 'TASK_BUSY') return 'busy';
    return 'dispatch';
  }
  function errMessageOf(kind, code, raw) {
    const base = '任务派发失败（' + (code || '未知') + '）：' + clampText(raw || '', 260);
    if (kind === 'permission') return base + ' 需要在插件详情页确认任务权限后重试；不自动循环重试确认。';
    if (kind === 'model') return base + ' 模型/来源当前不可用；请在插件任务设置修复后再试，不静默换模型。';
    if (kind === 'dispatch_uncertain') return base + ' 受理结果未知；按约定不换键重发，请先在 Cindy 中核对该任务状态。';
    if (kind === 'conflict') return base + ' 同请求键内容不一致，可能是程序错误；未再次派发。';
    return base;
  }
  async function dispatch(ctx, tasks, opts) {
    const route = opts.routeInfo.route;
    const requestKeyCreate = ('jrn-' + opts.kind + '-' + opts.keyTail + '-c').slice(0, 64);
    const requestKeySend = ('jrn-' + opts.kind + '-' + opts.keyTail + '-s').slice(0, 64);
    const buildErr = (e, createdObj) => {
      const kind = errKindOf(e && e.code);
      let message = errMessageOf(kind, e && e.code, e && e.message);
      if (kind === 'model') {
        const desc = route.model + (route.providerId ? '@' + route.providerId : '');
        message += ' 宿主拒绝了 ' + desc + ' 这条路由：请到设置里确认智谱 GLM 连接可用，或取消隐藏该模型后重试。';
      }
      if (opts.routeInfo.note) message += ' ' + opts.routeInfo.note;
      const err = { code: e && e.code ? e.code : 'DISPATCH_FAILED', kind, message };
      if (opts.routeInfo.catalogSummary) err.details = { catalog: opts.routeInfo.catalogSummary };
      void createdObj;
      return err;
    };
    let created = null;
    try { created = await tasks.create({ requestKey: requestKeyCreate, title: opts.title, route }); }
    catch (e) {
      const err = buildErr(e, null);
      await opts.onSendError(null, err);
      return { ok: false, err, created: null };
    }
    let run = null;
    const sendReq = { taskId: created.taskId, requestKey: requestKeySend, text: opts.text, context: clampText(opts.context, 30000) };
    if (Number.isFinite(created.revision)) sendReq.expectedRevision = created.revision;
    try { run = await tasks.send(sendReq); }
    catch (e) {
      const err = buildErr(e, created);
      await opts.onSendError(created, err);
      return { ok: false, err, created };
    }
    return { ok: true, route, source: opts.routeInfo.source, note: opts.routeInfo.note || undefined, created, run, requestKeyCreate, requestKeySend };
  }

  /* ---------------- 日记冻结材料 ---------------- */
  async function loadFrozenNote(ctx, noteId, revision) {
    const rows = await ctx.dbSelect('SELECT id, revision, text_original, topics_json, symbols_json, context_json, verify_date, verify_question, status, outcome FROM notes WHERE id = ?', [noteId]);
    const note = rows[0];
    if (!note) throwErr('NOTE_NOT_FOUND', '日记不存在：' + noteId);
    const rev = Number.isInteger(revision) && revision >= 0 ? revision : note.revision;
    const vrows = await ctx.dbSelect("SELECT version, origin, text, context_json, created_at FROM note_versions WHERE note_id = ? AND version = ? ORDER BY CASE origin WHEN 'user' THEN 0 ELSE 1 END, id DESC LIMIT 1", [noteId, rev]);
    const v = vrows[0];
    if (v) return { note, revision: rev, text: v.text, version_created_at: v.created_at, freeze_source: 'note_versions' };
    if (rev === note.revision) return { note, revision: rev, text: note.text_original, version_created_at: note.updated_at, freeze_source: 'notes_current' };
    throwErr('REVISION_NOT_FOUND', '日记 ' + noteId + ' 没有版本 ' + rev + '，无法冻结该版分析。');
  }

  /* ---------------- 可选行情材料钩子（Lead 侧实现；不存在/抛错/null 都视为未接入） ---------------- */
  async function loadMarketBrief(ctx, want) {
    if (!ctx || typeof ctx.marketBrief !== 'function') return null;
    try {
      const r = await ctx.marketBrief({ symbols: want.symbols, topics: want.topics });
      if (!r || typeof r !== 'object' || r.ok !== true || typeof r.text !== 'string' || !r.text.trim()) return null;
      return {
        text: r.text,
        fingerprint: typeof r.fingerprint === 'string' ? r.fingerprint : '',
        generated_at: r.generated_at || null,
        universe: Array.isArray(r.universe) ? r.universe.filter(s => typeof s === 'string') : null
      };
    } catch (_) { return null; }
  }

  /* ---------------- 五步分析提示词（261124 投资Harness V1 + Murphy 原话） ---------------- */
  const ANALYZE_FRAMEWORK = [
    '=== 框架（261124 投资Harness V1：个股与大宗商品 + Murphy 原话；提示词版本 ' + ANALYZE_PROMPT_VERSION + '）===',
    '原则：价格是结果、供需是机制；先观察事实再构建解释；找独立证据，不把同一价格序列衍生出的多个指标重复计数；每个判断必须能被推翻；判断市场与管理持仓相互独立；不以盈亏反推决策质量；C 类未证实假设不得写成事实。',
    '五步（按序执行）：',
    '1 定趋势：月/周/日分层判断；材料中没有价格数据时逐层写「未知」，并说明需要补什么数字。',
    '2 找位置：关键区域给出处、所属周期、有效期与缓冲区间；无数据则列出「需补数据」清单。',
    '3 看反应：突破/回踩/失败/相对强弱的判定标准写清楚；无数据写「待观测」并给观测口径。',
    '4 找驱动：每条主张按「变量变化→传导机制→应出现的观测→可能反证」写；证据标 A（直接可核验）/B（间接支持）/C（未证实假设）。',
    '5 三情景：延续/震荡/反转，各写触发信号、证伪信号、观察周期与对应应对；不强制编造概率。',
    '红线：不把技术指标当因果；不把 ETF 申赎直接归因于特定机构；不给个性化仓位比例；不给无失效条件的确定买卖指令；不能判定时输出「等待 + 观察触发条件」；不得编造材料之外的行情、持仓或成本数字。'
  ].join('\n');

  function buildAnalyzeContext(frozen, brief) {
    const note = frozen.note;
    const ctxInfo = parseJsonSafe(note.context_json, null);
    const lines = [
      '=== 材料 ===',
      '[日记] note_id=' + note.id + ' revision=' + frozen.revision + '（已冻结版本；此后日记编辑不改变本次分析材料）',
      '版本写入时间：' + (frozen.version_created_at || '未知'),
      '主题：' + ((parseJsonSafe(note.topics_json, []) || []).length ? parseJsonSafe(note.topics_json, []).join('、') : '（未标注）'),
      '标的：' + ((parseJsonSafe(note.symbols_json, []) || []).length ? parseJsonSafe(note.symbols_json, []).join('、') : '（未标注）'),
      '上下文：' + (ctxInfo ? clampText(JSON.stringify(ctxInfo), 400) : '（无）'),
      '下一验证：' + (note.verify_date || '未设置') + (note.verify_question ? ' — ' + note.verify_question : ''),
      '正文（冻结原文）：',
      '"""',
      clampWithNote(frozen.text, 16000, '[原文超长，仅截取前 16000 字用于本次分析；结论请基于可见部分并注明截断]'),
      '"""',
      '',
      '=== 行情与事实材料（Desk 自动附加；每行带数据日期与来源）===',
      brief ? clampText(brief.text, 9000) : '行情材料：未接入',
      '',
      '=== 输出格式（固定六节 + 第七节，标题原样使用）===',
      '## 一句话结论',
      '（时间周期 + 对象 + 当前判断 + 最大不确定性；事实/判断/行动分句写）',
      '## 事实与口径',
      '（只列材料中可核验的事实与时点；缺口显式标注「未知」）',
      '## 结构与位置',
      '（五步 1–2 的结果；给出关键位置时必须引用行情材料里的数字（如 60 日高低、SMA50）并带上数据日期；行情材料里没有的写「未知」+ 需补清单）',
      '## 反应与观察',
      '（五步 3：观察标准与当前可观测状态）',
      '## 独立驱动（A/B/C）',
      '（五步 4：至少一条支持证据 + 一条反对证据或反证；标注 A/B/C 级）',
      '## 三情景与证伪',
      '（五步 5：分条写 情景/触发信号/证伪信号/观察周期/对应应对）',
      '## 可操作标的（JSON）',
      '（第七节正文是一个 ```json 代码块，内容为数组，最多 5 条，证据不足就写 []。每项形如 {"symbol":"AVGO","stance":"偏多","zone":"291.5–330","logic":"一句话逻辑","steps":{"trend":"…","level":"…","reaction":"…","driver":"…","scenario":"…"}}。symbol 用大写代码，且必须出现在【行情与事实材料】的标的清单里，没把握就不要编代码；stance 只能是 偏多、偏空、观察、中性 之一；zone 写关键位置区间或关键位；logic 一句话不超过 80 字；steps 五项各不超过 60 字：trend 定趋势、level 找位置（要给具体数字）、reaction 看反应、driver 找驱动、scenario 做推演（上破和跌破分别怎么看）。不给仓位比例，不给买卖指令。）',
      '末尾两行（原样前缀）：',
      '下一次更新触发器：…',
      '待验证清单：…',
      '自检要求：若日记中的判断缺少可证伪条件或关键数据，必须在对应节明确指出缺什么；禁止用流畅文字掩盖数据缺口。本分析是研究输入，不是自动交易指令。'
    ];
    return lines.join('\n');
  }

  /* ---------------- 周复盘：确定性统计（只读 decisions/notes/risk_settings） ---------------- */
  async function buildReviewStats(ctx, from, to) {
    const { fromMs, toMs } = windowMs(from, to);
    const dec = await ctx.dbSelect('SELECT id, target, bucket, action, quantity, order_type, deadline_at, reason, bad_branch, invalidation, re_entry_condition, entry_price, risk_amount, thesis_id, status, fill_price, fill_quantity, fill_time, fill_source, realized_loss, revoke_reason, has_new_fact, created_after_the_fact, resolved_at, created_at, updated_at FROM decisions', []);
    const notes = await ctx.dbSelect('SELECT id, created_at, updated_at, revision, text_original, topics_json, symbols_json, verify_date, verify_question, status, outcome FROM notes', []);
    const riskRows = await ctx.dbSelect('SELECT r_amount FROM risk_settings WHERE id = 1', []);
    const rAmount = riskRows[0] && typeof riskRows[0].r_amount === 'number' ? riskRows[0].r_amount : null;
    const inWin = iso => { const t = Date.parse(iso); return Number.isFinite(t) && t >= fromMs && t <= toMs; };
    const windowDec = dec.filter(d => inWin(d.created_at));
    const countBy = (list, key) => { const o = {}; for (const x of list) { const v = x[key] || '未知'; o[v] = (o[v] || 0) + 1; } return o; };
    const isFilled = d => d.status === 'filled' || (d.fill_time && inWin(d.fill_time));
    const fills = windowDec.filter(isFilled);
    const realizedKnown = fills.filter(d => typeof d.realized_loss === 'number');
    const realizedSum = realizedKnown.length ? Math.round(realizedKnown.reduce((s, d) => s + d.realized_loss, 0) * 10000) / 10000 : null;
    const resolvedInWin = dec.filter(d => d.resolved_at && inWin(d.resolved_at));
    const pendingStill = windowDec.filter(d => d.status === 'decided' || d.status === 'placed');
    const windowNotes = notes.filter(n => inWin(n.created_at));
    const dueInWin = notes.filter(n => n.status === 'active' && n.verify_date && n.verify_date >= from && n.verify_date <= to);
    const overdueCarried = notes.filter(n => n.status === 'active' && n.verify_date && n.verify_date < from);
    const stats = {
      window: { from, to, timezone: 'Asia/Shanghai', generated_note: '周一~周日为上海自然周口径' },
      decisions: {
        total: windowDec.length,
        by_action: countBy(windowDec, 'action'), by_status: countBy(windowDec, 'status'),
        risk_adding: windowDec.filter(d => RISK_ADDING_ACTIONS.includes(d.action)).length,
        risk_reducing: windowDec.filter(d => d.action === RISK_REDUCING_ACTION).length,
        untraded_samples: windowDec.filter(d => UNTRADED_ACTIONS.includes(d.action)).length,
        created_after_the_fact: windowDec.filter(d => d.created_after_the_fact === 1).length,
        revoked_total: windowDec.filter(d => d.status === 'revoked').length,
        revoked_with_new_fact: windowDec.filter(d => d.status === 'revoked' && d.has_new_fact === 1).length,
        revoked_without_new_fact: windowDec.filter(d => d.status === 'revoked' && d.has_new_fact !== 1).length,
        pending_still: pendingStill.length,
        resolved_in_window: resolvedInWin.length
      },
      fills: {
        total: fills.length, by_source: countBy(fills, 'fill_source'),
        with_realized_loss: realizedKnown.length,
        missing_realized_loss: fills.length - realizedKnown.length,
        realized_loss_known_sum: realizedSum,
        note: '盈亏仅有 realized_loss 字段可得；无成本、方向与费用数据，无法从成交价推算盈亏，缺多少写多少。'
      },
      notes: {
        total: windowNotes.length,
        with_verify_date: windowNotes.filter(n => n.verify_date).length,
        missing_verify_question: windowNotes.filter(n => !n.verify_question).length,
        with_outcome: windowNotes.filter(n => n.outcome).length,
        verify_due_in_window: dueInWin.length,
        verify_overdue_carried: overdueCarried.length
      },
      risk: { r_ready: rAmount != null && rAmount > 0, r_amount: rAmount }
    };
    const decLines = windowDec.slice(0, 40).map(d => [
      (d.created_at || '').slice(0, 10), d.target, d.action, 'bucket=' + (d.bucket || '?'), d.status,
      'entry=' + (d.entry_price != null ? d.entry_price : '缺'), 'fill=' + (d.fill_price != null ? d.fill_price : '缺'),
      'risk=' + (d.risk_amount != null ? d.risk_amount : '缺'), 'realized=' + (typeof d.realized_loss === 'number' ? d.realized_loss : '缺'),
      d.deadline_at ? 'deadline=' + d.deadline_at.slice(0, 16) : 'deadline=缺',
      d.invalidation ? '失效线=' + clampText(d.invalidation, 40) : '失效线=缺',
      d.reason ? '理由=' + clampText(d.reason, 80) : '',
      d.bad_branch ? '错分支=' + clampText(d.bad_branch, 60) : '',
      d.status === 'revoked' ? (d.has_new_fact === 1 ? '有新事实撤销' : '无新事实撤销') : ''
    ].filter(Boolean).join(' | '));
    const noteLines = windowNotes.slice(0, 30).map(n => {
      const topics = (parseJsonSafe(n.topics_json, []) || []).join('、');
      return '[' + (n.created_at || '').slice(0, 16) + '] ' + (topics ? '主题=' + topics + ' | ' : '') +
        (n.verify_date ? '验证=' + n.verify_date + (n.verify_question ? '（' + clampText(n.verify_question, 60) + '）' : '（无验证问题）') : '验证=未设置') + '\n' +
        clampText(n.text_original, 400);
    });
    return { stats, decLines, noteLines, dueInWinIds: dueInWin.map(n => n.id), overdueIds: overdueCarried.map(n => n.id) };
  }

  const REVIEW_FRAMEWORK = [
    '=== 复盘原则（Murphy 原话；提示词版本 ' + REVIEW_PROMPT_VERSION + '）===',
    '结果四象限：判断正确/错误 × 执行正确/错误；禁止以最终盈亏直接反推决策过程质量。',
    '保留未交易样本（条件触发未执行、未触发未交易）一起复盘，不只记住成功的交易。',
    '判断市场与管理持仓相互独立：已有仓位不等于应继续持有，继续持有不等于应加仓。',
    '缺失的数据（盈亏、成本、失效线、验证结果）必须如实写成缺口，不得脑补数字。',
    '本复盘是本地私人草稿：不写回任何原始记录，不产生个性化仓位或买卖指令，不下自动交易结论。'
  ].join('\n');

  function buildReviewContext(stats, decLines, noteLines) {
    const lines = [
      REVIEW_FRAMEWORK,
      '',
      '=== 本周统计（确定性计算，来自持久库 decisions/notes/risk_settings）===',
      JSON.stringify(stats),
      '',
      '=== 决定卡清单（窗口内创建；每行一条，字段缺写「缺」）===',
      decLines.length ? decLines.join('\n') : '（窗口内无决定卡）',
      '',
      '=== 日记摘录（窗口内创建；每条 ≤400 字）===',
      noteLines.length ? noteLines.join('\n---\n') : '（窗口内无日记）',
      '',
      '=== 输出格式（固定五节，标题原样使用）===',
      '## 一、本周事实与数字',
      '（复述统计中的关键数字与缺口；不得引入统计之外的新数字）',
      '## 二、纪律与执行观察（四象限）',
      '（把本周决定/成交/撤销按四象限归类；证据不足的写「无法归类」并说明缺什么）',
      '## 三、日记改进草稿',
      '（下周日记怎么写更可验证：具体到字段，例如事前判断/触发条件/失效线/下一验证日期）',
      '## 四、验证改进草稿',
      '（哪些 verify_date / verify_question 缺失或过期、如何改进、给出建议的下一验证清单）',
      '## 五、下周观察清单',
      '（≤5 条，每条可核验）'
    ];
    return lines.join('\n');
  }

  /* ---------------- journal.analyze ---------------- */
  async function analyze(input, ctx) {
    const noteId = input && typeof input.note_id === 'string' ? input.note_id.trim() : '';
    if (!noteId) throwErr('INVALID_INPUT', '缺少 note_id。');
    if (input.revision != null && (!Number.isInteger(input.revision) || input.revision < 0)) {
      throwErr('INVALID_INPUT', 'revision 必须是非负整数（日记已保存版本号）。');
    }
    const tasks = ctx.tasks;
    if (!tasks || typeof tasks.create !== 'function' || typeof tasks.send !== 'function' || typeof tasks.getRun !== 'function') {
      throwErr('TASKS_UNAVAILABLE', '任务通道不可用：ctx.tasks 缺少 create/send/getRun。');
    }
    const frozen = await loadFrozenNote(ctx, noteId, input.revision);
    /* 行情材料钩子（可选）：不存在/抛错/返回 null 都视为未接入；
     * 接入时 fingerprint（行情数据日）计入 inputHash——同一版日记在新行情日生成新分析。
     * 无钩子时 hash 与旧口径完全一致，旧行为不回归。 */
    const brief = await loadMarketBrief(ctx, {
      symbols: parseJsonSafe(frozen.note.symbols_json, []) || [],
      topics: parseJsonSafe(frozen.note.topics_json, []) || []
    });
    const hashParts = ['analyze', noteId, frozen.revision, ANALYZE_PROMPT_VERSION, clampText(frozen.text, 200)];
    if (brief && brief.fingerprint) hashParts.splice(4, 0, 'brief:' + brief.fingerprint);
    const inputHash = hashStr(hashParts.join('|'));
    const priorRows = await ctx.dbSelect('SELECT * FROM journal_analyses WHERE input_hash = ? ORDER BY attempt DESC, created_at DESC LIMIT 1', [inputHash]);
    const prior = priorRows[0] || null;
    if (prior) {
      if (prior.status === 'done') return { ok: true, action: 'analyze', replayed: true, analysis: analyzeView(await reloadAnalysis(ctx, prior.id)) };
      if (prior.status === 'queued' || prior.status === 'running') {
        const row = await syncRun(ctx, tasks, prior, false);
        return { ok: true, action: 'analyze', replayed: false, resumed: true, analysis: analyzeView(row) };
      }
      /* failed：执行类失败自动重试；permission/model/dispatch_uncertain 等需显式 retry */
      const err = parseJsonSafe(prior.error_json, {});
      const autoRetry = err.kind === 'execution';
      if (!autoRetry && input.retry !== true) {
        return { ok: true, action: 'analyze', replayed: false, resumed: false,
          analysis: analyzeView(prior),
          message: '上次分析失败（' + (err.kind || '未知原因') + '）。确认问题解决后带 retry:true 重试；未自动重新派发任务。' };
      }
    }
    const attempt = prior ? (prior.attempt || 1) + 1 : 1;
    const routeInfo = await resolveModelRoute(tasks);   /* 命中目录选 catalog；否则显式兜底路由，由宿主裁决 */
    const now = nowISOOf(ctx);
    const id = 'ja' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    const keyTail = (noteId + '-r' + frozen.revision + '-a' + attempt + '-p1').slice(0, 40);
    const row = { id, note_id: noteId, note_revision: frozen.revision, attempt, input_hash: inputHash, status: 'queued',
      model: MODEL_REQUESTED, task_id: null, run_id: null, request_key_create: null, request_key_send: null,
      prompt_version: ANALYZE_PROMPT_VERSION, created_at: now, updated_at: now };
    await insertAnalysis(ctx, row);
    const text = '请按五步 Harness 框架分析下面这条投资日记，输出固定六节 + 第七节可操作标的。只使用【材料】与【行情与事实材料】中的信息；行情材料里没有的（期权、期货、持仓成本、个股基本面数字）一律写「未知」并列入待补清单；不得编造数字。分析对象是日记里的判断质量与可证伪性；这是研究输入，不是交易指令。';
    const context = ANALYZE_FRAMEWORK + '\n\n' + buildAnalyzeContext(frozen, brief);
    const dispatched = await dispatch(ctx, tasks, {
      kind: 'ana', keyTail, routeInfo, title: '投资日记分析 · ' + noteId + ' r' + frozen.revision, text, context,
      onSendError: async (created, err) => {
        await updateAnalysis(ctx, id, { status: 'failed', task_id: created ? created.taskId : null, error_json: JSON.stringify(err) });
        await recordRun(ctx, id, 'journal-analyze', now, 'failed', err.message, [{ source: 'journal', error: err.message }]);
      }
    });
    if (!dispatched.ok) {
      const fresh = await reloadAnalysis(ctx, id);
      return { ok: true, action: 'analyze', replayed: false, analysis: analyzeView(fresh) };
    }
    /* 暂存派发时模型可见的标的清单（universe），完成同步时用于逐条校验候选；无行情材料存 null */
    const briefUniverse = brief && Array.isArray(brief.universe) ? brief.universe.filter(s => typeof s === 'string') : null;
    await updateAnalysis(ctx, id, { task_id: dispatched.created.taskId, run_id: dispatched.run ? dispatched.run.runId : null,
      request_key_create: dispatched.requestKeyCreate, request_key_send: dispatched.requestKeySend,
      model: dispatched.route.model + (dispatched.route.providerId ? '@' + dispatched.route.providerId : ''),
      result_meta_json: JSON.stringify({ universe: briefUniverse, model_source: dispatched.source }) });
    const fresh = await reloadAnalysis(ctx, id);
    return { ok: true, action: 'analyze', replayed: false, analysis: analyzeView(fresh), message: dispatched.note || undefined };
  }
  async function reloadAnalysis(ctx, id) {
    const rows = await ctx.dbSelect('SELECT * FROM journal_analyses WHERE id = ?', [id]);
    return rows[0] || null;
  }
  function analyzeView(row) {
    if (!row) return null;
    const v = rowView(row, true);
    return { ...v, note_id: row.note_id, note_revision: row.note_revision, attempt: row.attempt, freeze_source: row.freeze_source || undefined };
  }

  /* ---------------- journal.analysis ---------------- */
  async function analysisStatus(input, ctx) {
    const tasks = ctx.tasks;
    if (input && typeof input.analysis_id === 'string' && input.analysis_id) {
      const rows = await ctx.dbSelect('SELECT * FROM journal_analyses WHERE id = ?', [input.analysis_id]);
      if (!rows[0]) return { ok: true, analysis: null, message: '分析记录不存在。' };
      const row = await syncRun(ctx, tasks, rows[0], false);
      return { ok: true, analysis: analyzeView(row) };
    }
    const limit = Math.min(Math.max(Number(input && input.limit) || 10, 1), 50);
    let rows;
    if (input && typeof input.note_id === 'string' && input.note_id) {
      rows = await ctx.dbSelect('SELECT * FROM journal_analyses WHERE note_id = ? ORDER BY created_at DESC LIMIT ?', [input.note_id, limit]);
    } else {
      rows = await ctx.dbSelect('SELECT * FROM journal_analyses ORDER BY created_at DESC LIMIT ?', [limit]);
    }
    const synced = [];
    for (const r of rows) synced.push(analyzeView(r.status === 'queued' || r.status === 'running' ? await syncRun(ctx, tasks, r, false) : r));
    return { ok: true, analyses: synced };
  }

  /* ---------------- journal.review ---------------- */
  function resolveReviewWindow(input, nowIso) {
    if (input && (isDateStr(input.from) || isDateStr(input.to))) {
      const from = isDateStr(input.from) ? input.from : null;
      const to = isDateStr(input.to) ? input.to : null;
      if (!from || !to) throwErr('INVALID_INPUT', 'from 与 to 必须同时提供（YYYY-MM-DD）。');
      if (from > to) throwErr('INVALID_INPUT', 'from 不得晚于 to。');
      if ((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400000 >= WINDOW_MAX_DAYS) {
        throwErr('INVALID_INPUT', '窗口不得超过 ' + WINDOW_MAX_DAYS + ' 天。');
      }
      return { from, to };
    }
    if (input && input.week_end != null) {
      if (!isDateStr(input.week_end)) throwErr('INVALID_INPUT', 'week_end 必须是 YYYY-MM-DD 日期。');
      return weekOf(input.week_end);
    }
    return lastFullWeek(nowIso);
  }
  async function weeklyReview(input, ctx) {
    const nowIso = nowISOOf(ctx);
    const win = resolveReviewWindow(input, nowIso);
    const tasks = ctx.tasks;
    if (!tasks || typeof tasks.create !== 'function' || typeof tasks.send !== 'function' || typeof tasks.getRun !== 'function') {
      throwErr('TASKS_UNAVAILABLE', '任务通道不可用：ctx.tasks 缺少 create/send/getRun。');
    }
    const { stats, decLines, noteLines } = await buildReviewStats(ctx, win.from, win.to);
    const fingerprint = hashStr(JSON.stringify({
      d: (await ctx.dbSelect("SELECT id || ':' || updated_at AS k FROM decisions", [])).map(r => r.k),
      n: (await ctx.dbSelect("SELECT id || ':' || updated_at AS k FROM notes", [])).map(r => r.k)
    }));
    const inputHash = hashStr(['review', win.from, win.to, REVIEW_PROMPT_VERSION, fingerprint].join('|'));
    const priorRows = await ctx.dbSelect('SELECT * FROM journal_reviews WHERE input_hash = ? ORDER BY attempt DESC, created_at DESC LIMIT 1', [inputHash]);
    const prior = priorRows[0] || null;
    if (prior) {
      if (prior.status === 'done') return { ok: true, action: 'review', replayed: true, review: reviewView(prior) };
      if (prior.status === 'queued' || prior.status === 'running') {
        const row = await syncRun(ctx, tasks, prior, true);
        return { ok: true, action: 'review', replayed: false, resumed: true, review: reviewView(row) };
      }
      /* failed：执行类失败自动重试；permission/model/dispatch_uncertain 等需显式 retry */
      const err = parseJsonSafe(prior.error_json, {});
      const autoRetry = err.kind === 'execution';
      if (!autoRetry && (!input || input.retry !== true)) {
        return { ok: true, action: 'review', replayed: false, resumed: false,
          review: reviewView(prior),
          message: '上次周复盘失败（' + (err.kind || '未知原因') + '）。确认问题解决后带 retry:true 重试；未自动重新派发任务。' };
      }
    }
    const emptyWeek = stats.decisions.total === 0 && stats.notes.total === 0;
    const attempt = prior ? (prior.attempt || 1) + 1 : 1;
    const now = nowISOOf(ctx);
    const id = 'jr' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    const keyTail = (win.from.replace(/-/g, '') + win.to.replace(/-/g, '') + '-a' + attempt).slice(0, 40);
    if (emptyWeek) {
      const text = '本周窗口（' + win.from + ' ~ ' + win.to + '）内没有决定卡也没有日记，没有可复盘的内容。';
      const row = { id, week_start: win.from, week_end: win.to, attempt, input_hash: inputHash, status: 'done',
        model: null, model_verified: null, prompt_version: REVIEW_PROMPT_VERSION, stats_json: JSON.stringify(stats),
        result_text: text, result_meta_json: null, error_json: null, created_at: now, updated_at: now };
      await insertReview(ctx, row);
      await recordRun(ctx, id, 'journal-review', now, 'success', '周复盘：窗口内无记录，如实返回空窗口，未派发模型任务。', []);
      return { ok: true, action: 'review', replayed: false, review: reviewView(row), message: '窗口内无决定卡与日记，未派发模型任务。' };
    }
    const row = { id, week_start: win.from, week_end: win.to, attempt, input_hash: inputHash, status: 'queued',
      model: MODEL_REQUESTED, task_id: null, run_id: null, request_key_create: null, request_key_send: null,
      prompt_version: REVIEW_PROMPT_VERSION, stats_json: JSON.stringify(stats), created_at: now, updated_at: now };
    const routeInfo = await resolveModelRoute(tasks);   /* 命中目录选 catalog；否则显式兜底路由，由宿主裁决 */
    await insertReview(ctx, row);
    const text = '请基于【材料】做一周投资复盘草稿（本地私人草稿，不写回任何原始记录）。只用给定统计与摘录，不得新增数字；缺盈亏如实标注；按四象限区分判断与执行质量，不以单次盈亏评价方法。输出固定五节。';
    const context = buildReviewContext(stats, decLines, noteLines);
    const dispatched = await dispatch(ctx, tasks, {
      kind: 'rev', keyTail, routeInfo, title: '投资周复盘 · ' + win.from + '~' + win.to, text, context,
      onSendError: async (created, err) => {
        await updateReview(ctx, id, { status: 'failed', task_id: created ? created.taskId : null, error_json: JSON.stringify(err) });
        await recordRun(ctx, id, 'journal-review', now, 'failed', err.message, [{ source: 'journal', error: err.message }]);
      }
    });
    if (!dispatched.ok) {
      const fresh = await reloadReview(ctx, id);
      return { ok: true, action: 'review', replayed: false, review: reviewView(fresh) };
    }
    await updateReview(ctx, id, { task_id: dispatched.created.taskId, run_id: dispatched.run ? dispatched.run.runId : null,
      request_key_create: dispatched.requestKeyCreate, request_key_send: dispatched.requestKeySend,
      model: dispatched.route.model + (dispatched.route.providerId ? '@' + dispatched.route.providerId : '') });
    const fresh = await reloadReview(ctx, id);
    return { ok: true, action: 'review', replayed: false, review: reviewView(fresh) };
  }
  async function reloadReview(ctx, id) {
    const rows = await ctx.dbSelect('SELECT * FROM journal_reviews WHERE id = ?', [id]);
    return rows[0] || null;
  }
  function reviewView(row) {
    if (!row) return null;
    const v = rowView(row, false);
    return { ...v, week_start: row.week_start, week_end: row.week_end, attempt: row.attempt,
      stats: parseJsonSafe(row.stats_json, null) };
  }

  /* ---------------- journal.review.latest ---------------- */
  async function reviewLatest(input, ctx) {
    const tasks = ctx.tasks;
    const rows = await ctx.dbSelect('SELECT * FROM journal_reviews ORDER BY created_at DESC, id DESC LIMIT 1', []);
    if (!rows[0]) return { ok: true, review: null, message: '还没有周复盘。调用 journal.review 生成。' };
    const row = await syncRun(ctx, tasks, rows[0], true);
    return { ok: true, review: reviewView(row) };
  }

  /* ---------------- 入口 ---------------- */
  async function handle(action, input, ctx) {
    if (!ctx || typeof ctx.dbSelect !== 'function' || typeof ctx.dbBatch !== 'function') {
      throwErr('CTX_INVALID', 'ctx 缺少 dbSelect/dbBatch。');
    }
    switch (action) {
      case 'journal.analyze': return analyze(input || {}, ctx);
      case 'journal.analysis': return analysisStatus(input || {}, ctx);
      case 'journal.review': return weeklyReview(input || {}, ctx);
      case 'journal.review.latest': return reviewLatest(input || {}, ctx);
      default: throwErr('ACTION_UNKNOWN', '未知动作：' + action + '（支持 journal.analyze / journal.analysis / journal.review / journal.review.latest）');
    }
  }

  return { schema, handle };
})();

/* Node 测试与浏览器沙盒双端可用（与 desk-core.js 同模式） */
if (typeof globalThis !== 'undefined' && !globalThis.DeskJournal) globalThis.DeskJournal = DeskJournal;
if (typeof module !== 'undefined' && module.exports) module.exports = DeskJournal;
