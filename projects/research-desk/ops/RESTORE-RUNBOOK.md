# Desk 库恢复预案（只备不执行 · 等待 Murphy 选择卡确认）

生成：2026-12-05（worker）。本文件是预案与回执记录；未对生产库做任何写操作。

## 1. 已核验事实（回执）

### 损坏原件（保持原样，未触碰）
- 路径：`~/Library/Application Support/Cindy/owners/887f64d1abd1c89cc781/libraries/_ns__local__murphy-research-desk/`
  - `desk.sqlite` 3,014,656 B（mtime 12-05 11:30）；`desk.sqlite-wal` 0 B；`desk.sqlite-shm` 32,768 B
- `PRAGMA integrity_check`（隔离副本）：`database disk image is malformed (11)`
- 插件工具读回（安装②后，逐步回执检查）：`INTERNAL 持久库不可用：db.open: database disk image is malformed`
- ⚠ lsof（Lead 提供）：Cindy 主进程仍持有损坏三件套的 FD —— 未退出 Cindy 前不得做任何文件级替换。

### 恢复源快照（已独立校验）
- 文件：`/Users/murphy/Projects/Reseach Desk/run/recovery/verified-pre-update-20261205-112901.sqlite`
- SHA256：`39d52f79d6a8fce248675a5ee461b2cd9e55d529b42da01079192dcfa169289c`（复核一致）
- `integrity_check`=ok；`user_version`=5
- 计数：messages 274（262 逻辑 ID）、notes 5、note_versions 12、decisions 0、decision_events 0、
  risk_settings 0、series 51、observations 35,897、batches 130、runs 63、tasks 11、strategies 8、sources 104、message_status 1
- **内容时界 = 2026-12-02T23:32:14Z（北京 12-03 07:32）**，不是 12-05 11:29 的现库状态：
  - 12/4 非农行是 **scheduled v1**（batch calendar-20261130，无 published/actual）
  - 无 calendar-20261203 批次（该批次 08:05 入库，晚于时界 33 分钟）
  - 无 12-05 的 calendar-backfill-20261205-bls（今日 published 补录）
  - 行情/宏观观测止于 12-02；日记止于 11-28

### 损坏镜像孤儿行取证（只读，.recover → lost_and_found 94,208 行）
- 快照时界后的行共 447 条，**全部归属可再生自动化批次**：
  market-2026-12-03/04、macro-20261203/04、macro-2026-12-02-backfill、expiry-20261203/04、
  x-daily-20261204/05、twitter-roster-20261203、material-gap-20261203-x-sw、
  calendar-20261203（12/3 日历批次行）、calendar-backfill-20261205（今日补录批次行）
- 65 秒窗口（03:29:01–03:30:06Z）：孤儿行中窗口时间戳 **0 条**；我方会话在该窗口亦无任何成功写回执
  （最后成功写入 = 11:13:38Z backfill；其后所有插件调用均 INTERNAL，无入库）。
- 用户记录证据：note_versions 孤儿行 12 条 = 快照同数；无 decisions 形状（nfield≈27）孤儿行。
  注意：孤儿恢复不完整（消息形状行仅 ~118 条 vs 实际更多），「无新增日记/决定卡」是证据而非证明，
  需 Murphy 本人确认 11-28 之后是否写过日记/建过决定卡。

## 2. 恢复方案（二选一，均未执行）

### PATH A（推荐 · 需完全退出 Cindy 释放句柄）
1. 退出 Cindy，`lsof | grep desk.sqlite` 确认无句柄。
2. 原地隔离（同目录 rename，原子、保留全部字节）：
   `desk.sqlite` → `desk.sqlite.corrupt-<ts>`；`desk.sqlite-wal` → `desk.sqlite-wal.corrupt-<ts>`；
   `desk.sqlite-shm` → `desk.sqlite-shm.corrupt-<ts>`
3. 放置快照：复制到同目录临时名 `desk.sqlite.restore-<ts>`（同卷保证原子）→ `shasum -a 256` 核对
   `39d5…89c` → rename 为 `desk.sqlite`。不遗留任何 `-wal`/`-shm`（快照为干净单文件）。
4. 启动 Cindy → 按 §3 清单回读验证 → 回放（§4）。
- 回滚：再次退出 Cindy → 三件套改回原名 → 另存后移除已放置的 desk.sqlite。全程可逆。

### PATH B（不退出 Cindy · 需宿主侧支持）
- 以新文件名（如 `desk-restored.sqlite`）放入 library 目录，由宿主 Library 恢复标记/路径原子切换。
- 插件侧 `dbPath` 固定为相对名 `desk.sqlite`（main.js），agent 无切换控件；
  需 Host 提供「受控仅本机的 Library 恢复路径/标记」。备件同 §1，随时可放。

## 3. 恢复后 live 回读验证清单
- `get_desk_context`：db_ready=true、db_note 为空
- messages 总数 ≈ 274 + 25（12/3 日历）+ 34（今日补录）= 333（± x-daily 等重建差异）
- `list_updates {prefix:"cal-bls"}` = 34；`cal-bls-2026-m12-employment-situation` = published、actual=-6,000
- notes=5、batches=132（130+2）

## 4. 恢复后回放/重建清单（顺序）
1. ingest canonical `RUNTIME/DESK_STATE/calendar-20261203.json` 的 batch（batch_id 同名；快照中无此行，直接入库）
2. ingest workspace `run/products/calendar-backfill-20261205-bls.json`（幂等 batch_id）
3. `refresh_market`（增量补 12-03/12-04 行情）+ 宏观/到期任务按各自 cron 自然补
4. x-daily-20261204 手动补跑一次（B 组日任务只取当日，12-04 批次需手跑或接受缺口）
5. 护栏 live 补验：对 12/4 条目回灌 held 排期 → 期望 `published_preserved=1`、written=0
6. 运行时版本差异处理：安装目录文件已是 2.2.2（含 boot 自愈），但 Lead 实机回读为 2.2.0 —— 恢复后按 Host 流程
   重新激活一次（不做第二笔安装，等待 Lead/用户确认方式）。

## 5. 红线（已遵守）
- 未对生产库/损坏路径做写操作；未新建空库；未改 Host 内部库；损坏原件三件套原样保留（仅隔离副本上做过诊断）。
- 本预案的任何执行步骤，须待 Murphy 恢复选择卡明确授权后进行。

## 6. 实际执行回执（2026-12-05 11:45–11:50，Murphy 第二选择卡授权后）
- 候选库：`restored-draft-20261205.sqlite`（隔离副本上以真实 main.js 代码路径回放构建）
  SHA256 `f6bf…37cc`，integrity=ok；已放置为 library 目录 `desk-restored-20261205.sqlite`（放置后 sha 复核一致）。
- 旧三件套：`desk.sqlite` / `-wal` / `-shm` **原样保留未动**（放置前后 mtime/size 核对一致）。
- Forge 原位更新③：{ok:true, action:"updated", version:"2.2.2"}（含恢复标记工具与 boot 自愈）；
  本次激活确认成功（restore_marker 工具在线，新 boot 代码生效，此前 2.2.0/2.2.2 运行时不一致随之消除）。
- 标记写入：restore_marker {use:"desk-restored-20261205.sqlite"} → ok；
  status 回执：db_ready=true、db_note=null、active_path=desk-restored-20261205.sqlite。
- 回读：12/4 非农 = published v2（actual=-6,000、修订、北京时间、双官方链接）；2027-01-08 非农 scheduled importance 1；
  messages=286、cal-bls 逻辑 ID=34、notes=5、decisions=0、batches=133、integrity=ok。
- 行情：refresh_market → 全部股票/ETF/行业/池序列补至 2026-12-04（LIN/WDC/MOS 复权口径整段重取替换，未拼接）。
- 护栏 live 补验：对 12/4 条目回灌 held 排期 → {written:0, published_preserved:1}，已公布值保留 ✓。
- 回滚方式：restore_marker {use:null} → 下次调用回退默认 desk.sqlite（损坏原件仍在原位），完全可逆。
- 用户数据闭环（2026-12-05，Murphy 本人确认）：11-28 之后未写过日记、未建过决定卡——恢复无用户数据损失，此项关闭。
- 用户数据闭环（二次确认）：Murphy 确认 11-28 后未写日记/未建决定卡 → 用户数据零损失，此项关闭。
- 授权补跑回执（2026-12-05 11:52–11:54，每项一轮）：
  - 行情刷新（本轮）：股票/ETF/行业/池维持 12-04；缺口如实保留——CBOE VIX 11-30 / VVIX·VIX3M 12-01（源返回无可用日线）、FRED DGS10·DFII10·BAMLH0A0HYM2 11-30 / DTWEXBGS 11-27（10s 超时）。
  - x-daily-20261204：入库 {written:7, duplicates:0, rejected:0}；回读 topic x-daily/x-voice 均见本批（含 3 条高赞原帖）。
  - x-daily-20261205：入库 {written:8, duplicates:0, rejected:0}；回读通过。采集产物 12-04/12-05 本就在
    ~/.agent-reach/x_digest_261105/weekly/（DONE/manifest/批次齐全）——**未消耗任何 X API 调用**。
  - twitter-roster-20261203：批次行（item_count=1）在孤儿行中完整，但其消息内容行未被挽救，重建即估算 →
    如实记缺口；roster 文件（accounts.txt）与轮巡状态（rotation/state.json）完好，下次 B 组运行自然产出新报告。
  - 日摘要序列回读：11-30 → 12-01 → 12-02 → 12-03 → 12-04 → 12-05 连续无缺口。
- 周日任务核对（只读）：schedule 257d59b9-374b-4b47-8d09-bd771d8ce02f active、cron 0 8 * * 0 Asia/Shanghai、
  workingDir=canonical vault 根、提示词引用 PROMPTS/DESK_CALENDAR_WEEKLY_RUN.md（存在，含本次增强）、
  管线 PIPELINES/desk_calendar_collect.py（存在，为增强后版本）；插件 ghost_id=murphy-research-desk（local）
  经恢复标记指向 desk-restored-20261205.sqlite。周日 08:00 即按此链路运行，未提前触发。
