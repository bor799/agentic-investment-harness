'use strict';
/* backtest.cjs — Research Desk 回测 worker（策略库 D 组）
 * 与 market.cjs 同一宿主包装协议：被 require 时无条件启动 stdin JSON-RPC 服务，
 * 除非 DESK_NODE_TEST=1（v2.0.0 教训：不能用 require.main 守卫，会整条通道静默超时）。
 *
 * 方法（只读研究，不做行情抓取、不读凭证、不写 Library；secret 不进本进程）：
 *   backtest.ping  → python 可用性、依赖版本、引擎清单
 *   backtest.daily → 日线规则回放（node/backtest_daily.py，纯标准库，确定性）
 *   backtest.wf    → 日内 walk-forward（node/backtest_wf.py，需 numpy/pandas；
 *                    计算逻辑来自 Murphy spy_jnk_backtest_lab.zip，仅加范围过滤与合法 JSON 输出）
 *
 * 数据进入方式：series 走 params（JSON 数组，≤5 万点/序列）；CSV 走显式路径（≤200MB）
 * 或内联文本（≤16MB）。临时文件写 os.tmpdir() 并在 finally 清理。
 * 子进程统一 python3 -I（隔离模式：不读 cwd/环境注入路径）；失败 fail-closed，不做降级冒充。
 *
 * 服务启动策略（重要）：本文件设计为被 market.cjs require 复用（宿主单 node entry 的
 * RPC 分支转发到这里）。同一 stdin 上两个 readline 会互相抢行，因此本文件【从不】在
 * 被 require 时自起服务：只有作为顶层入口直接运行（require.main === module）或显式
 * DESK_BACKTEST_STANDALONE=1（宿主把它声明为独立 node entry 时调试用）才启动。
 * market.cjs 侧只需在方法分支里调用本模块导出的 ping/runDaily/runWf。 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const readline = require('node:readline');

const PY = { daily: path.join(__dirname, 'backtest_daily.py'), wf: path.join(__dirname, 'backtest_wf.py') };
const LIMITS = {
  maxPointsPerSeries: 50000,
  maxInlineBytes: 16 * 1024 * 1024,
  maxPathBytes: 200 * 1024 * 1024,
  maxStdoutBytes: 2 * 1024 * 1024,
  maxWfRows: 2000,
  timeouts: { ping: 15000, daily: 120000, wf: 900000 }
};

function pythonBin() { return process.env.DESK_PYTHON_BIN || 'python3'; }

function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'desk-backtest-' + label + '-'));
}

/* 跑一个 python 子进程：-I 隔离、stdout 截断、超时 kill。 */
function runPython(args, timeoutMs) {
  return new Promise(resolve => {
    let stdout = '', stderr = '', done = false, killed = false;
    const child = spawn(pythonBin(), ['-I', ...args], { cwd: os.tmpdir(), stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => { killed = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', d => { if (stdout.length < LIMITS.maxStdoutBytes) stdout += d; });
    child.stderr.on('data', d => { if (stderr.length < 65536) stderr += d; });
    const finish = code => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, killed });
    };
    child.on('error', e => finish(-1));
    child.on('close', code => finish(code == null ? -1 : code));
  });
}

async function probePython() {
  const snippet = "import sys,json\nmods={}\nfor m in ('numpy','pandas'):\n    try:\n        mods[m]=__import__(m).__version__\n    except Exception:\n        mods[m]=None\nprint(json.dumps({'python':sys.version.split()[0],'mods':mods}))";
  const r = await runPython(['-c', snippet], LIMITS.timeouts.ping);
  if (r.code !== 0) return { available: false, error: (r.stderr || 'python 启动失败').slice(0, 300) };
  try {
    const info = JSON.parse(r.stdout.trim().split(/\r?\n/).pop());
    return {
      available: true, python: info.python,
      numpy: info.mods.numpy, pandas: info.mods.pandas,
      daily_available: fs.existsSync(PY.daily),
      wf_available: fs.existsSync(PY.wf) && !!info.mods.numpy && !!info.mods.pandas,
      wf_note: info.mods.pandas ? null : 'wf 引擎需要 numpy/pandas（见 spy_jnk_backtest_lab requirements）；缺依赖时如实报缺，不自动安装'
    };
  } catch (e) {
    return { available: false, error: '探测输出不可解析：' + r.stdout.slice(0, 120) };
  }
}

const DOC = {
  document_url: 'RESEARCH_DESK_SRC/murphy-research-desk/node/backtest.cjs',
  provenance: 'wf 引擎计算逻辑逐函数来自 spy_jnk_backtest_lab.zip backtest.py（2026-09-04），仅加固定范围过滤与合法 JSON（NaN→None）输出；daily 引擎为本仓库新写，口径见文件头。',
  version: '1.1.0'
};

async function ping() {
  const engine = await probePython();
  return { ok: true, python_bin: pythonBin(), engine, methods: ['backtest.ping', 'backtest.daily', 'backtest.wf'], ...DOC };
}

/* ---------- 输入校验 ---------- */
function validateSeriesPair(raw, name) {
  if (!Array.isArray(raw)) throw new Error('series.' + name + ' 必须是 [[date, value], ...]');
  if (raw.length > LIMITS.maxPointsPerSeries) throw new Error('series.' + name + ' 超过单序列上限 ' + LIMITS.maxPointsPerSeries + ' 点');
  const out = new Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    const row = raw[i];
    if (!Array.isArray(row) || row.length !== 2) throw new Error('series.' + name + ' 第 ' + i + ' 行必须是 [date, value]');
    const [d, v] = row;
    if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error('series.' + name + ' 日期必须是 YYYY-MM-DD：第 ' + i + ' 行');
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) throw Error('series.' + name + ' 值必须是正有限数：第 ' + i + ' 行');
    out[i] = [d, v];
  }
  return out;
}

function resolveCsv(spec, label) {
  if (!spec) throw new Error(label + ' 缺失：需要 path 或 inline 之一');
  if (spec.path) {
    const file = String(spec.path);
    let stat;
    try { stat = fs.statSync(file); } catch (e) { throw new Error(label + ' 路径不可读：' + file); }
    if (!stat.isFile()) throw new Error(label + ' 不是文件：' + file);
    if (stat.size > LIMITS.maxPathBytes) throw new Error(label + ' 超过大小上限 ' + LIMITS.maxPathBytes + ' 字节');
    return { file };
  }
  if (spec.inline) {
    const text = String(spec.inline);
    if (Buffer.byteLength(text, 'utf8') > LIMITS.maxInlineBytes) throw new Error(label + ' 内联超过 ' + LIMITS.maxInlineBytes + ' 字节上限，请改用 path');
    return { inline: text };
  }
  throw new Error(label + ' 需要 path 或 inline 之一');
}

/* ---------- backtest.daily ---------- */
async function runDaily(params) {
  const p = params || {};
  const series = {
    SPY: validateSeriesPair(p.series && p.series.SPY, 'SPY'),
    JNK: validateSeriesPair(p.series && p.series.JNK, 'JNK')
  };
  if (!series.SPY.length || !series.JNK.length) throw new Error('SPY/JNK 序列为空：先刷新行情或检查序列 key');
  if (typeof p.strategy !== 'object' || p.strategy == null) throw new Error('strategy 缺失');
  if (p.strategy.entry_z == null) throw new Error('strategy.entry_z 必填：引擎不隐含阈值方向（catalog 已记录旧 −1.5 与当前 Z 定义的方向冲突）');
  const dir = tempDir('daily');
  try {
    const inFile = path.join(dir, 'input.json'), outFile = path.join(dir, 'output.json');
    fs.writeFileSync(inFile, JSON.stringify({ series, strategy: p.strategy }));
    const r = await runPython([PY.daily, '--input', inFile, '--output', outFile], LIMITS.timeouts.daily);
    if (r.killed) throw new Error('日线回放超时（> ' + LIMITS.timeouts.daily + 'ms），已终止');
    let payload = null;
    try { payload = JSON.parse(fs.readFileSync(outFile, 'utf8')); } catch (e) { /* 落入下方 fail-closed */ }
    if (!payload) {
      throw new Error('回放引擎无有效输出（python exit=' + r.code + '）：' + (r.stderr || r.stdout || '').slice(0, 300));
    }
    if (payload.ok === false) { const e = new Error(payload.error || '引擎报错'); e.engine_payload = payload; throw e; }
    return { ok: true, ...payload };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/* ---------- backtest.wf ---------- */
/* RFC4180 行拆分：params 列是带逗号的引号字段（"" 转义），朴素 split(',') 会错位。 */
function splitCsvLine(line) {
  const cells = [];
  let cur = '', inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQ) {
      if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else inQ = false; }
      else cur += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ',') { cells.push(cur); cur = ''; }
    else cur += ch;
  }
  cells.push(cur);
  return cells;
}
function parseCsvRows(text, maxRows) {
  const lines = text.split(/\r?\n/).filter(l => l.length);
  if (!lines.length) return { header: [], rows: [], truncated: false };
  const header = splitCsvLine(lines[0]);
  const body = lines.slice(1);
  const rows = body.slice(0, maxRows).map(l => {
    const cells = splitCsvLine(l);
    const out = {};
    header.forEach((h, i) => {
      const raw = cells[i];
      out[h] = raw == null || raw === '' ? (raw === '' ? '' : null) : (Number.isFinite(Number(raw)) ? Number(raw) : raw);
    });
    return out;
  });
  return { header, rows, truncated: body.length > maxRows, total_rows: body.length };
}

async function runWf(params) {
  const p = params || {};
  const daily = resolveCsv(p.daily_csv, 'daily_csv');
  const intra = resolveCsv(p.intraday_csv, 'intraday_csv');
  const args = [];
  const dir = tempDir('wf');
  try {
    const dailyFile = daily.inline ? path.join(dir, 'daily.csv') : daily.file;
    const intraFile = intra.inline ? path.join(dir, 'intraday.csv') : intra.file;
    if (daily.inline) fs.writeFileSync(dailyFile, daily.inline);
    if (intra.inline) fs.writeFileSync(intraFile, intra.inline);
    args.push(PY.wf, '--daily', dailyFile, '--intraday', intraFile, '--outdir', path.join(dir, 'results'));
    const trainDays = Number(p.train_days);
    if (Number.isFinite(trainDays)) args.push('--train-days', String(Math.max(1, Math.min(120, Math.round(trainDays)))));
    const maxCombos = Number(p.max_combos);
    if (Number.isFinite(maxCombos)) args.push('--max-combos', String(Math.max(1, Math.min(800, Math.round(maxCombos)))));
    const seed = Number(p.seed);
    if (Number.isFinite(seed)) args.push('--seed', String(Math.round(seed)));
    for (const key of ['start', 'end']) if (typeof p[key] === 'string' && p[key]) args.push('--' + key, p[key]);

    const r = await runPython(args, LIMITS.timeouts.wf);
    if (r.killed) throw new Error('walk-forward 超时（> ' + LIMITS.timeouts.wf + 'ms），已终止');
    let summary = null;
    try { summary = JSON.parse(fs.readFileSync(path.join(dir, 'results', 'summary.json'), 'utf8')); } catch (e) { /* fail-closed */ }
    if (!summary) throw new Error('wf 引擎无有效 summary（python exit=' + r.code + '）：' + (r.stderr || r.stdout || '').slice(0, 300));
    if (summary.ok === false) { const e = new Error(summary.error || 'wf 引擎报错'); e.engine_payload = summary; throw e; }
    let wf = { header: [], rows: [], truncated: false };
    try { wf = parseCsvRows(fs.readFileSync(path.join(dir, 'results', 'walk_forward.csv'), 'utf8'), LIMITS.maxWfRows); } catch (e) { /* 表可缺 */ }
    return { ok: true, summary, walk_forward: wf, engine_meta: { python: (await probePython()).python } };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/* 服务自起条件见文件头「服务启动策略」：require.main === module（直接 node 运行，
 * 手动调试）或 DESK_BACKTEST_STANDALONE=1（宿主独立 entry 调试）；被 market.cjs
 * require 时（宿主单 entry 模式）绝不自起，方法由 market.cjs 分支转发。
 * 另：本文件不得 require market.cjs——会连带启动行情服务 readline 抢同一 stdin。 */
const isDirectRun = typeof require !== 'undefined' && require.main === module;
if ((isDirectRun || process.env.DESK_BACKTEST_STANDALONE === '1') && process.env.DESK_NODE_TEST !== '1') {
  process.stderr.write('[research-desk backtest worker] up node=' + process.version + ' pid=' + process.pid + '\n');
  readline.createInterface({ input: process.stdin }).on('line', async line => {
    let m; try { m = JSON.parse(line); } catch (_) { return; }
    if (m.id == null) return;
    const reply = (ok, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, ...(ok ? { result } : { error: { code: -32000, message: result } }) }) + '\n');
    process.stderr.write('[research-desk backtest worker] req ' + m.method + '\n');
    try {
      if (m.method === 'ping') reply(true, await ping());
      else if (m.method === 'backtest.ping') reply(true, await ping());
      else if (m.method === 'backtest.daily') reply(true, await runDaily(m.params));
      else if (m.method === 'backtest.wf') reply(true, await runWf(m.params));
      else reply(false, '未知回测方法');
    } catch (e) { reply(false, String((e && e.message) || e).slice(0, 500)); }
  });
}

module.exports = { ping, runDaily, runWf, parseCsvRows, validateSeriesPair, resolveCsv, LIMITS, PY };
