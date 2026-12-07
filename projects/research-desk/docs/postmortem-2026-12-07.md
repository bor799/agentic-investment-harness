# 事故复盘 · 2026-12-05 ~ 12-07 · Research Desk 数据不完整

> 结论先行：四个相互独立的根因叠加，让"数据明明在本地却展示不出来"。全部已修复并以真实调用链验证；同时加了三层防复发机制（每日晨检、每周自动备份、启动自愈）。本文记录根因推理、修复方式与适用条件，供后续任务避坑。知识杂志面板侧的同源问题（冷启动挂起）见 100x-research-engine 仓库 `cindy-plugin/docs/` 的同期复盘。

## 现象

- 面板行情区缺数据；12-05 曾出现数据库损坏后反复回落到坏库（数据不完整的直接来源）。

## 根因与修复（第一性分析）

### 根因 1 · /kv 整对象覆盖写抹掉恢复标记（数据丢失的总开关）

Cindy 宿主的 `/kv` 是**整对象覆盖写**：`POST /kv {"snapshot": …}` 会把整个 kv 换成只含 `snapshot` 一个键的对象。行情缓存写入恰好这么写，每次刷新都会把 `deskDbPath`（指向健康库 `desk-restored-20261205.sqlite` 的恢复标记）整键抹掉 → 下次启动回落到已损坏的默认库。

**修复**：
- 新增 `kvMergePut(patch)`（读 kv → 合并 patch → PUT 整对象），替换 main.js 全部 KV 写点；项目内禁止裸写 kv。
- 启动自愈：标记缺失或库损坏时，枚举库目录 `desk-*.sqlite` 按 mtime 排序，逐个 `db.open` → `db.check`（宿主约束：`db.check` 只对已打开的库有效），健康者写回标记。
- 每周自动备份（>6 天未备 → `db.backup`，label=weekly）。

### 根因 2 · 网络层按主机分化的 WAF/TLS 行为（行情取数失败）

矩阵实测（2026-12-07 时点）：
- `fred.stlouisfed.org` 对 Node 的 TLS 指纹**握手后静默断流**；同一机器 `curl` 0.6s 返回 200。
- 给 curl 或 Node 注入浏览器 UA 反而更糟（全部超时 / 收到挑战页）：UA ≠ TLS 指纹本身就是机器人特征。
- `cdn-api.cboe.com` 直连可用，代理隧道返回坏响应。

**修复**：`node/market.cjs` 的 `httpsText` 改为 per-host 通道顺序表（FRED: curl→proxy→direct；CBOE: direct→curl→proxy），显式不注入 UA；错误信息聚合所有通道的失败原因。超时 12-30s 分级。

### 根因 3 · CBOE CSV 日期格式漂移（解析器全军覆没）

2026-12-07 起 CBOE 线上 CSV 日期从 ISO 变为 `MM/DD/YYYY`，解析器只认 ISO → 所有行被判坏行 → "缺少可用日线"。

**修复**：`market.js` 的 `parseCboeCsv` 增加 `isoDate()` 双格式归一；`tests/market.test.cjs` 用线上真实样本加回归测试。

### 附带 · 出刊管道次序

07:47 生成的每日短讯晚于 06:46 的采集批次，12-07 期一度用旧采集——已自愈重出；晨检把「批次材料日落后于最新短讯」列为固定检查项。

## 防复发机制

| 机制 | 位置 | 说明 |
|---|---|---|
| 每日晨检（零 token） | 本机 `~/Projects/Reseach Desk/run/scripts/guard_daily_check.py`（仓库镜像 `ops/guard_daily_check.py`） | 7 项只读检查：RD 恢复标记、库完整性、行情观测新鲜度、快照缓存、杂志批次指针、出刊状态、面板缓存。07:40 每日执行，**异常才通知** |
| 每周自动备份 | main.js（dbReady 后） | meta.last_db_backup_at > 6 天 → db.backup(label=weekly) |
| 启动自愈 | main.js（bootSequence） | 坏库/丢标记时自动找回健康副本 |
| 恢复手册 | 本机 `run/recovery/RESTORE-RUNBOOK.md`（仓库镜像 `ops/RESTORE-RUNBOOK.md`） | 12-05 数据库损坏的完整恢复流程 |

晨检脚本注意事项（踩过的坑）：cindy-script/1 脚本模式的 stdout 只能是协议帧且**必须以 complete 帧收尾**；script 模式不支持 `silentWhenIdle`。

## 经验清单（规则化）

1. `/kv` 是整对象覆盖写：任何写键必须读-合-写；给写操作封装函数并全项目禁裸写。
2. mainView 不唤醒按需 brain：面板必须有冷启动兜底（缓存先行 + 实时替换）。
3. `/kv` 有 64KB 上限：大对象必须级联裁剪（压文本 → 删节）。
4. WAF/TLS：浏览器 UA 配非浏览器 TLS 指纹比不配更可疑；被拦主机优先 curl/裸客户端；per-host 通道顺序 + 聚合错误。
5. 外部数据源格式会漂移：解析器接受多格式，回归测试用线上真实样本。
6. 宿主 `db.check` 只对已打开的库有效，自愈流程必须先 `db.open`；验证健康后再切换。
7. 修复后必须做真实调用链验证（restore_marker / refresh_market），单测通过 ≠ 修好。
8. 时间线类排查先看宿主日志对齐进程生命周期，再怀疑代码。

## 适用条件

- **环境**：macOS + Cindy 宿主；Node ≥ 18；curl 在 PATH；插件为本地 namespace 安装。
- `/kv` 覆盖写语义、64KB 上限、`db.check` 前置 `db.open`、BroadcastChannel 不唤醒按需大脑——均为 Cindy 宿主语义，适用于一切 Cindy 插件开发；宿主大版本升级后需复核。
- WAF 结论是 2026-12-07 时点的 FRED/CBOE 线路实测，网络环境变化后需重测（保留三通道矩阵测试法）。
- 晨检脚本头部路径常量绑定本机 Cindy owner 目录 id，换机器/换账号需改常量。
- 行情实时刷新需 Alpaca API key；未配置时面板走缓存路径（快照 ≤3 天）。

## 未尽事项

- 已损坏的旧 `desk.sqlite` 未删除（宿主持有文件句柄；自愈已兜底，可择机重启后隔离归档）。
- 3 个与本事故无关的环境依赖旧测试失败（numpy/pandas 未装、Twitter 管道路径、数据断言）。
