(function (root) {
  'use strict';
  /* instruments: symbol → 展示与采集分组。
   * kind: market/metal/credit/volatility/sector/pool/aux
   * volatility 系列不走 Alpaca，由 CBOE 官方 CSV 接入。 */
  const instruments = [
    ['SPY', '标普 500 · ETF代理', 'market'], ['QQQ', '纳斯达克 100 · ETF代理', 'market'],
    ['IWM', '小盘股 · ETF代理', 'market'], ['GLD', '黄金 · ETF代理', 'metal'],
    ['SLV', '白银 · ETF代理', 'metal'], ['CPER', '铜 · 期货基金代理', 'metal'],
    ['JNK', '高收益债 · JNK', 'credit'], ['HYG', '高收益债 · HYG', 'credit'],
    ['^VIX', 'VIX · 隐含波动率', 'volatility'], ['^VIX3M', 'VIX3M · 三月隐含波动率', 'volatility'], ['^VVIX', 'VVIX · 波动率的波动率', 'volatility'],
    ['XLK', '科技 · ETF代理', 'sector'], ['XLF', '金融 · ETF代理', 'sector'],
    ['XLE', '能源 · ETF代理', 'sector'], ['XLI', '工业 · ETF代理', 'sector'],
    ['XLV', '医疗 · ETF代理', 'sector'], ['XLY', '可选消费 · ETF代理', 'sector'],
    ['XLP', '必选消费 · ETF代理', 'sector'], ['XLU', '公用事业 · ETF代理', 'sector'],
    ['XLC', '通信 · ETF代理', 'sector'], ['XLB', '材料 · ETF代理', 'sector'],
    ['XLRE', '房地产 · ETF代理', 'sector'],
    ['TSLL', '特斯拉杠杆 · 辅助观察', 'aux'], ['SOXX', '半导体 · 辅助观察', 'aux'],
    ['IEF', '中期国债 · 辅助观察', 'aux'],
    ['TER', 'Teradyne', 'pool'], ['AVGO', 'Broadcom', 'pool'],
    ['UNH', 'UnitedHealth', 'pool'], ['SILJ', '白银矿商', 'pool'],
    ['APP', 'AppLovin', 'pool'], ['BWXT', 'BWX Technologies', 'pool'],
    ['VST', 'Vistra', 'pool'], ['LMT', 'Lockheed Martin', 'pool'],
    ['LNN', 'Lindsay', 'pool'], ['LIN', 'Linde', 'pool'],
    ['TRP', 'TC Energy', 'pool'], ['WDC', 'Western Digital', 'pool'],
    ['CRWV', 'CoreWeave', 'pool'], ['MOS', 'Mosaic', 'pool'],
    ['GEV', 'GE Vernova', 'pool'], ['RCL', 'Royal Caribbean', 'pool'],
    ['XAR', 'SPDR 航天国防', 'pool'], ['NLR', '铀/核电 ETF', 'pool'],
    ['TSLA', 'Tesla', 'pool']
  ].map(([symbol, label, kind]) => ({ symbol, label, kind }));
  const finite = n => typeof n === 'number' && Number.isFinite(n);
  const percent = (a, b) => finite(a) && finite(b) && b > 0 ? (a / b - 1) * 100 : null;
  /* ---- v2.0.4 增量日线参数（纯常量，便于审计） ----
   * FRESH_DAYS：持久库最后日期在 30 个日历日内才做增量，更老直接全窗口重取；
   * OVERLAP_DAYS：增量窗口向历史多取 10 个日历日，重叠部分用新值修订；
   * RAW_METRIC_DAYS：现价/MA50距离/63日回撤/RV20 固定用近 110 个日历日的未复权收盘重算；
   * FULL_WINDOW_DAYS：首次/缺历史时的完整回看窗口（≈三年）；
   * MIN_HISTORY_POINTS：持久库低于该点数（如只剩 75 日短窗）时不得走增量，必须全窗口重建三年深度。 */
  const INCREMENTAL = { FRESH_DAYS: 30, OVERLAP_DAYS: 10, RAW_METRIC_DAYS: 110, FULL_WINDOW_DAYS: 1100, MIN_HISTORY_POINTS: 300 };
  function planWindows(storedLastDates, now = Date.now()) {
    const starts = {};
    for (const [symbol, lastDate] of Object.entries(storedLastDates || {})) {
      const t = Date.parse(String(lastDate) + 'T00:00:00Z');
      if (Number.isFinite(t) && now - t <= INCREMENTAL.FRESH_DAYS * 86400000)
        starts[symbol] = new Date(t - (INCREMENTAL.OVERLAP_DAYS - 1) * 86400000).toISOString().slice(0, 10);
    }
    return { starts, rawWindowDays: INCREMENTAL.RAW_METRIC_DAYS, fullWindowDays: INCREMENTAL.FULL_WINDOW_DAYS };
  }
  /* 合并持久库观测与增量取回序列。重叠日期逐一比对复权值：
   * 一致（容差 1e-6 相对）→ 重叠与新增日期以新值修订/追加；
   * 不一致 → inconsistent=true，调用方必须整段重取替换，禁止静默拼接
   * （vendor 因股息/拆分整段重算复权历史时即命中此路径）。 */
  function mergeQuoteSeries(stored, fetched) {
    const storedMap = new Map((stored || []).filter(p => /^\d{4}-\d{2}-\d{2}$/.test(p.date) && finite(p.value) && p.value > 0).map(p => [p.date, p.value]));
    let inconsistent = false, revised = 0, appended = 0, fromDate = null;
    const merged = new Map(storedMap);
    for (const p of fetched || []) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(p.date) || !finite(p.value) || p.value <= 0) continue;
      const old = storedMap.get(p.date);
      if (old != null) {
        if (Math.abs(p.value - old) > Math.max(1e-6, Math.abs(old) * 1e-6)) { inconsistent = true; break; }
        if (p.value !== old) { merged.set(p.date, p.value); revised++; fromDate = fromDate && fromDate < p.date ? fromDate : p.date; }
      } else { merged.set(p.date, p.value); appended++; fromDate = fromDate && fromDate < p.date ? fromDate : p.date; }/* 新日期（含增量窗口内的历史缺口补齐） */
    }
    const series = [...merged.entries()].map(([date, value]) => ({ date, value })).sort((a, b) => a.date < b.date ? -1 : 1);
    return { series, inconsistent, revised, appended, fromDate };
  }
  /* 指标计算与 parseChart 完全同源：rows=[{t,date,raw,adjusted}]。 */
  function quoteFromRows(item, rows, now, currency) {
    while(rows.length && !(finite(rows.at(-1).raw)&&rows.at(-1).raw>0))rows.pop();
    if (rows.length < 2) throw new Error('已完成交易日日线不足');
    const valid=p=>finite(p.raw)&&p.raw>0;
    const hasAdjusted = rows.filter(valid).every(p => finite(p.adjusted) && p.adjusted > 0);
    const series = rows.filter(valid).map(p => ({date:p.date, value:hasAdjusted ? p.adjusted : p.raw}));
    const last = rows.at(-1), end = series.at(-1).value;
    const ret = n => rows.length > n && rows.slice(-n-1).every(valid) ? percent(end, hasAdjusted?rows.at(-n-1).adjusted:rows.at(-n-1).raw) : null;
    const raw = rows.map(p => p.raw), mean = ns => ns.reduce((a,b) => a+b,0)/ns.length;
    const last21=raw.slice(-21), logs=last21.slice(1).map((v,i)=>Math.log(v/last21[i]));
    const vol20 = logs.length === 20 && rows.slice(-21).every(valid) ? Math.sqrt(logs.reduce((a,v)=>a+(v-mean(logs))**2,0)/19)*Math.sqrt(252)*100 : null;
    return {...item, currency:currency || '未知', asOf:last.date, observedAt:new Date(last.t*1000).toISOString(),
      close:last.raw, change1d:ret(1), return5d:ret(5), return21d:ret(21), return63d:ret(63),
      ma50Distance:raw.length >= 50 && rows.slice(-50).every(valid) ? percent(last.raw,mean(raw.slice(-50))) : null,
      drawdown63:raw.length >= 63 && rows.slice(-63).every(valid) ? percent(last.raw,Math.max(...raw.slice(-63))) : null,
      missingBars:rows.filter(p=>!valid(p)).length,
      volatility20:vol20, series, basis:(hasAdjusted ? '回报与曲线：供应商复权收盘（含分配调整）' : '回报与曲线：收盘价格（不含分配）')+'；现价、MA50距离、63日回撤及RV20：未复权收盘。',
      status:now-last.t*1000 > 5*86400000 ? 'stale' : 'available',
      freshnessNote:'已完成的日线；不是实时盘口。超过5个日历日标记陈旧；休市与发布日需结合来源核对。'};
  }
  function parseChart(payload, instrument, now = Date.now()) {
    const chart = payload && payload.chart;
    if (chart?.error) throw new Error(chart.error.description || '行情源返回错误');
    const r = chart?.result?.[0];
    if (!r?.timestamp?.length || !r.indicators?.quote?.[0]) throw new Error('行情源缺少日线数据');
    const q = r.indicators.quote[0], adjusted = r.indicators.adjclose?.[0]?.adjclose;
    const regular = r.meta?.currentTradingPeriod?.regular;
    const clockKnown=finite(regular?.start)&&finite(regular?.end);
    // Without a verified exchange close clock, today's bar is provisional.
    const today=new Date(now).toISOString().slice(0,10);
    const rows = r.timestamp.map((t, i) => ({t, date:finite(t)?new Date(t * 1000).toISOString().slice(0, 10):'', raw:q.close[i], adjusted:adjusted?.[i]}))
      .filter(p => finite(p.t) && p.t * 1000 <= now)
      .filter(p => clockKnown ? !(now < regular.end * 1000 && p.t >= regular.start) : p.date < today);
    const quote = quoteFromRows(instrument, rows, now, r.meta?.currency);
    return {...quote, sourceUrl:'https://finance.yahoo.com/quote/'+encodeURIComponent(instrument.symbol)+'/'};
  }
  /* 增量路径：从「未复权收盘窗口 + 合并后复权全序列」计算与 parseChart 同口径的 quote。
   * raw=[{date,close,t?}]（近 110 日窗口）；adjusted=[{date,value,t?}]（持久库合并后的全序列）。 */
  function computeQuoteFromSeries(item, rawCloses, adjustedValues, now = Date.now()) {
    const adjByDate = new Map((adjustedValues || []).filter(p => finite(p.value) && p.value > 0).map(p => [p.date, p.value]));
    const rows = (rawCloses || [])
      .filter(p => /^\d{4}-\d{2}-\d{2}$/.test(p.date) && finite(p.close) && p.close > 0)
      .map(p => { const t = finite(p.t) ? p.t : Date.parse(p.date + 'T00:00:00Z') / 1000; return { t, date: p.date, raw: p.close, adjusted: adjByDate.get(p.date) }; })
      .filter(p => Number.isFinite(p.t) && p.t * 1000 <= now)
      .sort((a, b) => a.t - b.t);
    return quoteFromRows(item, rows, now, 'USD');
  }

  /* ---- CBOE 官方指数 CSV ----
   * VIX/VIX3M: DATE,OPEN,HIGH,LOW,CLOSE；VVIX: DATE,VVIX。
   * 不套统一 OHLC 模板，两式分别解析；坏行跳过并在 note 中计数。 */
  function parseCboeCsv(text, symbol) {
    const rows = [];
    let bad = 0;
    const isoDate = (raw) => {
      const s = String(raw || '').trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
      const us = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s); /* CBOE 线上实际返回 MM/DD/YYYY */
      return us ? `${us[3]}-${us[1]}-${us[2]}` : null;
    };
    const lines = String(text || '').split(/\r?\n/);
    for (const line of lines) {
      if (!line || /^[Dd]ATE/.test(line)) continue;
      const cols = line.split(',');
      if (cols.length < 2) { bad++; continue; }
      const date = isoDate(cols[0]);
      if (!date) { bad++; continue; }
      const closeStr = cols.length >= 5 ? cols[4] : cols[1];
      const close = Number(closeStr);
      if (!finite(close) || close <= 0) { bad++; continue; }
      rows.push({ date, close });
    }
    if (rows.length < 2) throw new Error(symbol + ' CBOE CSV 缺少可用日线');
    rows.sort((a, b) => a.date < b.date ? -1 : 1);
    return { symbol, rows, bad };
  }

  /* ---- FRED CSV ----
   * 形如 observation_date,DGS10；缺失值 '.' 跳过。 */
  function parseFredCsv(text, seriesId) {
    const rows = [];
    let bad = 0;
    const lines = String(text || '').split(/\r?\n/);
    for (const line of lines) {
      if (!line || /^(observation_date|DATE)/i.test(line)) continue;
      const cols = line.split(',');
      if (cols.length < 2) continue;
      const date = cols[0].trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { bad++; continue; }
      const value = Number(cols[1]);
      if (!finite(value)) { bad++; continue; }
      rows.push({ date, value });
    }
    if (rows.length < 2) throw new Error(seriesId + ' FRED CSV 缺少可用观测');
    rows.sort((a, b) => a.date < b.date ? -1 : 1);
    return { seriesId, rows, bad };
  }

  /* 把 CBOE/FRED 行裁剪到最近 N 个日历日，转成 observations */
  function toObservations(rows, valueKey, keepDays) {
    const cutoff = new Date(Date.now() - keepDays * 86400000).toISOString().slice(0, 10);
    return rows.filter(r => r.date >= cutoff).map(r => ({ date: r.date, value: r[valueKey] }));
  }

  /* 增量门槛（全部满足才允许增量合并，否则整段重取或保留旧缓存）：
   * 1) provider 与持久库一致（换来源必须走全量替换）；
   * 2) 持久库序列与增量复权序列都有效，且二者存在非空有效重叠；
   * 3) 复权最新日期 ≥ 未复权最新日期（复权不得落后）；
   * 短窗缺复权时不得用未复权数据顶替口径——在调用方以 basis 检查兜底。 */
  function incrementalAdmissible(stored, fetched) {
    const reasons = [];
    const obs = (stored?.observations || []).filter(p => /^\d{4}-\d{2}-\d{2}$/.test(p.date) && finite(p.value) && p.value > 0);
    const adj = (fetched?.adjusted || []).filter(p => /^\d{4}-\d{2}-\d{2}$/.test(p.date) && finite(p.value) && p.value > 0);
    const raw = (fetched?.raw || []).filter(p => /^\d{4}-\d{2}-\d{2}$/.test(p.date) && finite(p.close) && p.close > 0);
    const sp = String(stored?.provider || '').trim(), fp = String(fetched?.provider || '').trim();
    if (!sp || !fp || sp !== fp) reasons.push('provider 口径不一致（' + (sp || '空') + ' → ' + (fp || '空') + '）');
    if (!String(stored?.basis || '').startsWith('回报与曲线：供应商复权收盘')) reasons.push('持久库复权口径未确认');
    if (obs.length < 2) reasons.push('持久库序列不足');
    if (obs.length && obs.length < INCREMENTAL.MIN_HISTORY_POINTS) reasons.push('持久库历史不足（<' + INCREMENTAL.MIN_HISTORY_POINTS + ' 点），须全窗口重建三年深度，不走增量');
    if (adj.length < 2) reasons.push('增量窗口缺有效复权序列');
    const lastOf = arr => arr.length ? arr.map(p => p.date).sort().at(-1) : null;
    const rawLast = lastOf(raw), adjLast = lastOf(adj);
    if (!rawLast || !adjLast || adjLast < rawLast) reasons.push('复权序列落后于未复权序列');
    if (obs.length && adj.length) {
      const storedDates = new Set(obs.map(p => p.date));
      if (!adj.some(p => storedDates.has(p.date))) reasons.push('增量与持久库无有效重叠');
    }
    return { ok: !reasons.length, reasons };
  }
  root.DeskMarket = { instruments, parseChart, parseCboeCsv, parseFredCsv, toObservations, percent, INCREMENTAL, planWindows, mergeQuoteSeries, computeQuoteFromSeries, incrementalAdmissible };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.DeskMarket;
})(globalThis);
