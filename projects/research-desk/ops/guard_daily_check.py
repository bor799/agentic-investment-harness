#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""数据管道晨检（知识杂志 + Research Desk）· 零 token 脚本模式
每天 07:40 由 Cindy 调度执行。全部检查只读本地文件，不联网、不耗模型 token。
约定：健康 → stdout 不输出、exit 0（静默）；任何异常 → 诊断写 stderr、exit 1
（该轮 run 记 failed 并触发桌面通知）。不输出 cindy-script 协议帧（不用宿主能力）。
"""
import json
import os
import re
import sqlite3
import sys
from datetime import date, datetime, timedelta, timezone

HOME = os.path.expanduser("~")
OWNER = os.path.join(HOME, "Library/Application Support/Cindy/owners/887f64d1abd1c89cc781")
LIB = os.path.join(OWNER, "libraries/_ns__local__murphy-research-desk")
RD_KV = os.path.join(OWNER, "ghost-kv/_ns__local__murphy-research-desk.json")
KM_KV = os.path.join(OWNER, "ghost-kv/_ns__local__knowledge-magazine.json")
MAG = os.path.join(HOME, "Desktop/知识杂志/杂志")
WIRE_DIR = os.path.join(HOME, "Desktop/知识杂志/每日短讯")

problems = []


def fail(msg):
    problems.append(msg)


def read_json(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


# ---- 1. Research Desk：恢复标记还在（行情缓存写入曾把它整键抹掉，已修复，此处盯防复发）----
try:
    kv = read_json(RD_KV)
    marker = kv.get("deskDbPath")
    if not marker:
        fail("RD 恢复标记丢失：kv.deskDbPath 不存在，下次启动会打开已损坏的默认库（恢复方法：restore_marker use=desk-restored-20261205.sqlite）")
except Exception as e:
    fail("RD kv 读取失败：%s" % e)
    marker = None

# ---- 2. 活动库完整性 ----
if marker:
    db_path = os.path.join(LIB, marker)
    try:
        con = sqlite3.connect("file:%s?immutable=1" % db_path, uri=True)
        row = con.execute("PRAGMA quick_check").fetchone()
        con.close()
        if not row or row[0] != "ok":
            fail("RD 活动库 %s 完整性异常：%s" % (marker, (row[0] if row else "无输出")[:120]))
    except Exception as e:
        fail("RD 活动库 %s 打不开：%s" % (marker, e))

# ---- 3. 行情数据新鲜度：最新观测 ≥ 今天-5 天（容忍周末与当晚未收盘）----
try:
    dbs = [os.path.join(LIB, marker)] if marker and os.path.exists(os.path.join(LIB, marker)) else []
    if not dbs:
        if marker:
            fail("RD 活动库文件不存在：%s" % marker)
        # 无标记时检查 1 已报，不重复
    else:
        con = sqlite3.connect("file:%s?immutable=1" % dbs[0], uri=True)
        row = con.execute("SELECT MAX(date) FROM observations").fetchone()
        con.close()
        latest = row[0] if row else None
        limit = (date.today() - timedelta(days=5)).isoformat()
        if not latest or str(latest) < limit:
            fail("RD 行情观测过期：最新 %s，应 ≥ %s（行情刷新或夜间入库可能没跑）" % (latest, limit))
except Exception as e:
    fail("RD 行情新鲜度检查失败：%s" % e)

# ---- 4. 行情快照缓存 ≤3 天 ----
try:
    snap = (kv.get("snapshot") or {})
    fa = snap.get("fetchedAt")
    if not fa:
        fail("RD 行情快照缓存缺失（面板将无数据可显示）")
    else:
        t = datetime.fromisoformat(str(fa).replace("Z", "+00:00"))
        if datetime.now(timezone.utc) - t > timedelta(days=3):
            fail("RD 行情快照缓存已 %d 天未刷新（fetchedAt=%s）" % ((datetime.now(timezone.utc) - t).days, fa))
        if not snap.get("quotes"):
            fail("RD 行情快照 quotes 为空")
except Exception as e:
    fail("RD 快照缓存检查失败：%s" % e)

# ---- 5. 知识杂志：批次指针材料日不落后于最新短讯 ----
try:
    wires = sorted(
        re.match(r"每日短讯-(\d{4}-\d{2}-\d{2})\.html$", n).group(1)
        for n in os.listdir(WIRE_DIR)
        if re.match(r"每日短讯-(\d{4}-\d{2}-\d{2})\.html$", n)
    )
    if not wires:
        fail("杂志：每日短讯目录为空")
    latest_wire = wires[-1]
    pointer_text = open(os.path.join(MAG, "batch-pointer.js"), encoding="utf-8").read()
    pm = re.search(r'"material_date"\s*:\s*"(\d{4}-\d{2}-\d{2})"', pointer_text)
    if not pm:
        fail("杂志：batch-pointer.js 缺 material_date")
    elif pm.group(1) < latest_wire:
        fail("杂志：有新材料未出刊（最新短讯 %s > 当前批次材料日 %s）" % (latest_wire, pm.group(1)))
    material_date = pm.group(1) if pm else None
except Exception as e:
    fail("杂志指针检查失败：%s" % e)
    material_date = None

# ---- 6. 出刊状态文件：一致性 ok 且最近一次出刊尝试未失败 ----
try:
    st = read_json(os.path.join(MAG, "data", "publication-status.json"))
    cons = (st.get("consistency") or {}).get("state")
    if cons != "ok":
        fail("杂志：批次一致性状态 %s（非 ok）" % cons)
    la = st.get("last_attempt") or {}
    if la and la.get("ok") is False:
        fail("杂志：上次出刊尝试失败（stage=%s error=%s）" % (la.get("stage"), str(la.get("error"))[:100]))
except FileNotFoundError:
    fail("杂志：data/publication-status.json 不存在")
except Exception as e:
    fail("杂志出刊状态检查失败：%s" % e)

# ---- 7. 面板冷启动缓存跟批次同鲜（后台从未跑过时缓存会缺或过旧）----
try:
    kmc = read_json(KM_KV).get("magazineCache") or {}
    cd = (kmc.get("data") or {}).get("material_date")
    if not cd:
        fail("杂志：面板冷启动缓存缺失（后台没运行过；调用一次 get_magazine 即生成）")
    elif material_date and cd < material_date:
        fail("杂志：面板缓存落后（缓存 %s < 批次 %s）" % (cd, material_date))
except FileNotFoundError:
    fail("杂志：KM kv 文件不存在（面板冷启动将无缓存可显示）")
except Exception as e:
    fail("杂志面板缓存检查失败：%s" % e)

if problems:
    sys.stderr.write("[数据管道晨检] %s 发现 %d 个问题\n" % (datetime.now().strftime("%Y-%m-%d %H:%M"), len(problems)))
    for p in problems:
        sys.stderr.write("  ✗ %s\n" % p)
    sys.exit(1)  # 不发 complete 帧：宿主按失败收尾并触发通知

sys.stderr.write("[数据管道晨检] %s 全部通过（RD 库与行情、杂志批次与面板缓存）\n"
                 % datetime.now().strftime("%Y-%m-%d %H:%M"))
# cindy-script/1 契约：stdout 只能是协议帧，成功必须以 complete 帧收尾
sys.stdout.write(json.dumps({
    "protocol": "cindy-script/1",
    "type": "complete",
    "resultText": "数据管道晨检全部通过：RD 恢复标记与库完整性、行情观测与快照新鲜度、杂志批次指针、出刊状态与面板缓存。",
}, ensure_ascii=False) + "\n")
sys.exit(0)
