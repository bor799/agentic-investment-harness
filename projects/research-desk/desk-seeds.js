/* desk-seeds.js — Murphy 已确认的首批策略（来源：2026-11-29 策略库原型）。
 * 只在策略库为空时由 main.js 写入一次；strategy.save 按内容哈希去重，重复写入不产生新版本。
 * 前 7 条是原型里的示例策略：规则未冻结，状态按原型标「待定义 / 待回测」，不填充任何演示收益。
 * 最后 1 条对应本机已有的 JNK/SPY 日线回放脚本，是首版唯一可重跑的策略。
 * 这里只是数据：没有行为、不发请求。 */
(function (root) {
  'use strict';
  const PROTOTYPE_NOTE = '来源：Murphy 2026-11-29 策略库原型；示例信息，规则尚未冻结，未经完整检验。';
  root.DeskSeeds = {
    version: '2026-11-29',
    /* 首版只有 JNK/SPY 日线回放接进了固定接口；其余策略的引擎未接入 */
    runnable: ['spy-jnk-z-reversion'],
    strategies: [
      { id: 'tsla-tsll-swing', name: 'TSLA / TSLL 联动波段', kind: '杠杆', tag: '短波段', state: '待定义',
        scene: '特斯拉正股出现剧烈波动、趋势回稳',
        method: '正股确认价格结构后，再评估杠杆 ETF 参与方式',
        mind: '先确认正股，杠杆只是工具',
        desc: '围绕 TSLA 价格结构与 TSLL 杠杆特征的候选策略；具体入场阈值、仓位及退出规则待补充。' },
      { id: 'ndx-dip-options', name: '纳指跌 2% 后的期权', kind: '期权', tag: '事件', state: '待定义',
        scene: '纳指单日跌幅达到观察阈值（候选：2%）',
        method: '观察收盘结构、IV 与到期分布，评估期权入场',
        mind: '不把大跌等同于便宜',
        desc: '先把「纳指跌约 2%」保留为候选触发事件；期权方向、期限、Delta、执行价、买卖规则尚待确认。' },
      { id: 'high-vol-right-side-reversal', name: '高波动右侧止跌反转', kind: '短波段', tag: '反转', state: '待回测',
        scene: '高波动资产连续下跌后初步止跌',
        method: 'S1 / S2 / S3 候选 + 关键价位确认',
        mind: '不抄最低点，等待市场确认',
        desc: '把价格与 IV 背离、下跌放量、日内反转作为候选证据；确认后再入场。' },
      { id: 'trend-pullback', name: '趋势回踩', kind: '趋势', tag: '波段', state: '待回测',
        scene: '中期趋势明确，短线回调关键支撑',
        method: '回踩关键位置、重新站稳后试仓',
        mind: '顺势而为，不在弱势中硬接',
        desc: '以 3–6 个月趋势判断为背景，测试 1–15 个交易日的执行窗口。' },
      { id: 'key-level-breakout', name: '关键位置突破', kind: '短波段', tag: '突破', state: '待回测',
        scene: '横盘整理后放量突破或假突破修复',
        method: '突破确认、回踩验证、预设结构失效点',
        mind: '让价格先给证据',
        desc: '比较突破当日追入与突破回踩后入场的差异。' },
      { id: 'event-reaction', name: '事件驱动反应', kind: '事件', tag: '财报', state: '待回测',
        scene: '财报、政策、监管或行业事件冲击',
        method: '观察消息与实际价格反应的背离',
        mind: '交易价格反应，不交易标题',
        desc: '不把事件方向等同于价格方向；只用事前可见的事件与行情快照。' },
      { id: 'iv-divergence-panic-repair', name: 'IV 背离与恐慌修复', kind: '期权', tag: '波动率', state: '待回测',
        scene: '价格急跌、期权风险定价出现背离',
        method: '比较价格、ATM IV、Skew 与 VIX 期限结构',
        mind: '分清套保需求与真实止跌',
        desc: '回测「价格跌、IV 不涨」这类背离是否提高随后短期反弹的概率。' },
      { id: 'spy-jnk-z-reversion', name: 'JNK/SPY 相对强弱 Z 值回归（日线回放）', kind: '配对观察', tag: 'SPY/JNK 日线回放', state: '待回测',
        scene: '高收益债（JNK）相对标普 500（SPY）的强弱偏离近一年常态；观察信用风险偏好，不是日内触发规则',
        method: 'JNK/SPY 比值的近一年 Z 跌破或升破显式阈值时，回放 JNK 相对 SPY 的超额收益',
        mind: '先声明方向再谈阈值：旧 −1.5 阈值与当前 Z 定义方向存在数学冲突（2026-09-03 已记录），参数全部显式',
        desc: '对应本机已有的 JNK/SPY 日线回放脚本（此前只做过合成数据验证）。接入策略库后可按固定参数在持久库的真实日线上重跑，每次回测留独立回执并关联当天日记。',
        rules: {
          observe: 'JNK/SPY 比值与近一年 Z：共同交易日收盘比值，窗口 252，至少 120 个对齐点',
          confirm: 'Z 跌破或升破显式阈值（entry_z 与方向每次由你填写，引擎不隐含方向）',
          entry: '信号在 t 日收盘确认，收益按 t→t+1 计入；side 决定做多或做空比值',
          exit: 'Z 回到 exit_z 的另一侧，或持有满 hold_days；每次开平仓计 cost_bps 成本'
        },
        invalidation: '对齐交易日不足 120 点；JNK 或 SPY 复权口径变化；比值不再有均值回归特征（样本内外同时失效）' }
    ].map(spec => ({ ...spec, note: spec.id === 'spy-jnk-z-reversion'
      ? '来源：本机已有的 SPY/JNK 日线回放脚本（research desk 策略库 D 组）。'
      : PROTOTYPE_NOTE }))
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);

/* Node 测试沙箱与浏览器双端可用（与 desk-core.js 同模式）：require 直接拿到种子对象 */
if (typeof module !== 'undefined' && module.exports) module.exports = globalThis.DeskSeeds;
