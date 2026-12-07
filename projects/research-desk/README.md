# Murphy Research Desk · 统一投资工作台

每天的投资信息收口到这一个工作台：**看核心趋势 → 找到值得关注的变化 → 查看依据与多空观点 → 用语音或文字记下判断 → 到期复查。**

## 主视图（三列工作台）

- **左导航**：投资日记本 / 市场概览 / 投资看板 / 外部观点 / 策略与回测 / 周复盘 / 研究池 / 决定卡 / 运行记录。
- **中内容**：
  - 今日：13 个固定观察槽位（顺序稳定，不随涨跌重排）+ 消息看板（需我处理 / 重点更新 / 观点流 / 运行健康）。
  - 主题页：TradingView 式联动图表（1M/3M/1Y/3Y、十字光标、归一化对比、事件标记）+ 事件时间线 + 证据墙（官方事实 / 外部观点 / AI 解释分组）。
  - 市场概览：核心指标卡 + A 股观察区（两个按需打开的外部页签：央行黄金储备 / 汪汪队 ETF；宿主不允许插件页内嵌外部网页、汪汪队源站拒绝内嵌，统一在 Cindy 内置网页视图打开，不绕过源站限制；黄金储备为第三方整理数据，「国家队动向」是汪汪队站点基于 ETF 份额等数据的估算，不当作官方事实）。
  - 研究池：20 标的 + 7 辅助观察（研究池 ≠ 持仓；账户模块未接入就显示未接入）。
- **右操作台**：快速记录（投资日记，停止输入约 1 秒自动保存，支持系统听写；编辑冲突保留两版让你选）、当前上下文自动附加、观点参考。

## 数据来源（每条标供应商与口径，缺失保留缺口）

| 内容 | 来源 |
|---|---|
| ETF 日线（大盘/板块/金银/信用/池） | 本机 Alpaca SIP 连接优先，Yahoo 兜底 |
| JNK/SPY 日线观察 | 由上述 ETF 日线派生：共同交易日收盘比值 + 近一年 Z（观察口径，非日内规则触发，见市场页经验规则卡） |
| VIX / VIX3M / VVIX | CBOE 官方历史 CSV（VVIX 单列格式单独解析） |
| 利率 / 高收益利差 / 广义美元 | FRED（此前多次超时，未接通时如实显示缺口） |
| 半导体三个情绪视图 | semiconductor.feargreedchart.com 来源卡；数值由哨兵读页后入库，不编造 |
| 消息 / 观点 / 报告 | Agent 批次入库（ingest_batch），同根来源去重、修订生成新版本 |

## 工具

| 工具 | 用途 |
|---|---|
| `get_snapshot` / `refresh_market` | 读取 / 刷新行情快照；刷新同时把观测写入 Library 持久库 |
| `get_desk_context` | 槽位状态、数据截止、待验证与消息计数（不含私人日记正文） |
| `nightly_sync` | 夜间固定入库，一次调用完成、数据不经过模型：行情刷新 → 宏观序列（本机脚本采集）入库 → 到期扫描入库 → 回读核对；回执只给 `ok` / `notify` / `message` / `problems` 与各项计数，重复调用幂等 |
| `ingest_batch` | 批次入库：幂等（同 batch_id 返回原回执）、同事件内容变化出新版本、序列按 (key, date) 去重 |
| `list_updates` | 按视图/主题/标的/日期查询消息 |
| `submit_note_draft` | AI 整理草稿：独立保存，不覆盖用户原文，用户接受后才产生新版本 |
| `sync_automation_status` | 导入宿主调度读回的任务与运行状态 |

## 存储

用户数据存 Cindy Library 持久库（`desk.sqlite`）：消息与版本、日记原文/草稿/版本、验证事项、序列观测、批次回执、运行记录。Library 不可用时如实报障，不建空库冒充恢复；日记可导出 Markdown 到 Library `exports/`。

## X 关注圈：日摘要与周报

B 组每天 05:30（上海时间）轮巡采集原帖并留下完成回执：57 个账号按每组上限切组轮巡，每天只采一组，每组从本组上轮 cutoff 增量取新帖；名单变更在轮末生效，同批重试幂等（扩容与轮巡规则见 [采集脚本](../../PIPELINES/desk_twitter_collect.py) 与提示词）。上线前先跑 29 账号试跑：试跑期间每组就是 29 个账号（57 → 29/28），连续两轮在 105 分钟内且 ≥80% 账号取数成功即自动定为 29/28 两组，否则回退 26/26/5（`desk_twitter_collect.py --trial-start` 启动、`--trial-restart` 作废重跑，结论写入 rotation/config.json，下一轮生效）。

日摘要：[管线脚本](../../PIPELINES/desk_twitter_pipeline.py) 的 `daily-prepare` / `daily-build` 生成日报告（logical_id `x-daily-<日期>`，topic `x-daily`）与当日高赞代表原帖（topic `x-voice`，点赞降序取前 3，缺点赞数据不出并如实注记），执行提示词为 [日摘要提示词](../../PROMPTS/DESK_TWITTER_DAILY.md)；日摘要每天 07:30 运行（B 组 05:30 起跑，26 账号实测约 06:49 收尾）。

周报：E 组周日 18:00 汇总近七天已完成材料，经 [确定性脚本](../../PIPELINES/desk_twitter_pipeline.py) 筛选、去重和统计，由 [周报提示词](../../PROMPTS/DESK_TWITTER_CONSENSUS.md) 找出值得追踪的分歧（周报 digest 前缀 `twitter-consensus`），再由脚本校验批次入库并回读。主题解读和代表原帖在「外部观点」，缺口在「运行健康」。当日无完成材料时只发布缺口，不沿用旧批次。

观点人数按同一论题内的独立作者计算，卡片显示样本范围。经营解释附同口径数字、期间、基准和原始披露。缺可比数字的判断会显示为待验证，并注明下一观察。原帖是不可信数据：点赞只代表热度，不把传闻升级为事实。

## 测试

```sh
node tests/nightly-sync.test.cjs   # 夜间入库工具：入库与回读一致、幂等、新增到重点名、取数失败如实记录
```

```sh
node tests/market.test.cjs      # parseChart 边界、CBOE 双格式、FRED 缺失值
node tests/desk-core.test.cjs   # 批次契约、槽位口径、日记冲突、覆盖率
node tests/main-harness.test.cjs # vm 内跑真实 main.js + node:sqlite 的端到端
node tests/desk-workspace.test.cjs # vm 内真实 desk-workspace.js + 假后台（时间轴/日历/标的分析/观点解析/周复盘/策略/点击路由）
node tests/desk-journal.test.cjs   # 日记五步分析冻结、任务派发幂等、模型不静默错配、周复盘统计
node tests/desk-strategy.test.cjs  # 策略库版本化、导入与回撤重算、自动日记绑定、诚实拒绝面
node tests/backtest.test.cjs       # 回测 worker 与 Python 引擎（手算场景、同输入逐字节一致）
node tests/desk-opinions-e2e.test.cjs # 日摘要 build → 真实入库 → 页面查询 → 渲染全链路（合成轮巡批次）
```

## 红线

不自动交易、不改投资规则与仓位、AI 解释不当作官方事实、互动量不等于重要性、旧报告不当当前行情。JNK–SPY 的 −1.5 是历史经验口径，不是价格跌幅阈值；市场页的 JNK/SPY 比值与近一年 Z 是日线观察口径，历史领先性检验未通过，不构成触发或交易信号。
