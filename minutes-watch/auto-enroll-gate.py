#!/usr/bin/env python3
"""auto-enroll-gate.py —— 声纹自动入库判定（2026-12-23 固化，standing requirement 2026-11-19 + 2026-12-23）

用法:
  ~/.local/venvs/sv/bin/python auto-enroll-gate.py <slug> [--apply]

读 <meetings>/<slug>/<slug>.eres.npz + <slug>.diar.json + data.json 的 voiceprint 数组，
按 SKILL.md「Auto-enrol good recordings」门槛逐条判定，打印 PASS/FAIL 表。
--apply 且全部门槛 PASS 时：备份 gallery.json → 逐个 voiceprint.py enroll。

门槛（全部要过才入库）:
  G1 人数 2–3（簇数 = npz 键数，排除 _t）
  G2 每簇段数 ≥150（2026-12-23 标定：段数只是启发值，时长 ≥3 分钟才是硬门槛；
     S0 79/S1 81 段的 24 分钟双人会被判 FAIL，这是「只在用户确认后手动破例」的场景，勿自动放宽）
  G3 每簇语音时长 ≥3 分钟（end-start 累计）
  G4 簇间居中余弦 < 0（负 = 分得开）
  G5 簇纯净度：段对簇均值的余弦中位数 ≥0.6，<0.3 的段 ≤10%
  G6 名字已确认：voiceprint.status == voiceprint（声纹过线）或 human（用户直接确认）
  G7 没有 mixed 标记（speaker-map.json 里该簇 mixed）
  G8 名字不撞车：同一个名字没有挂在两个簇上

不进库的情况（打印原因）:
  - 人数 >3（六人会的分裂不可信）
  - 任一词条为上表门槛不满足
  - 名字未知（abstain）——不是错误，只是这场不入
"""
import json, os, sys, glob, collections
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
MEET = os.path.expanduser("~/sisyphus-output/meetings")
VOICE = os.path.expanduser("~/.openclaw/minutes-watch/voices")

def find(slug, suffix):
    pats = [
        os.path.join(MEET, f"{slug}.{suffix}"),
        os.path.join(MEET, slug, f"{slug}.{suffix}"),
        os.path.join(MEET, "archive", "*", slug, f"{slug}.{suffix}"),
        os.path.join(MEET, "archive", "*", slug, f"{slug}.{suffix.replace('.', '.')}"),
    ]
    for p in pats:
        g = glob.glob(p)
        if g: return g[0]
    # 也接受带日期前缀目录里的同名文件
    g = glob.glob(os.path.join(MEET, "archive", "*", slug, "*.%s" % suffix))
    return g[0] if g else None

def unit(v):
    return v / (np.linalg.norm(v, axis=-1, keepdims=True) + 1e-9)

def main():
    if len(sys.argv) < 2:
        sys.exit("用法: auto-enroll-gate.py <slug> [--apply]")
    slug = sys.argv[1]
    apply = "--apply" in sys.argv
    npz_path = find(slug, "eres.npz")
    diar_path = find(slug, "diar.json")
    data_path = find(slug, "data.json")
    if not npz_path: sys.exit(f"找不到 {slug} 的 eres.npz（先跑 embed_eres.py）")
    Z = np.load(npz_path)
    labels = [k for k in Z.files if not k.endswith("_t")]
    data = json.load(open(data_path, encoding="utf8")) if data_path and os.path.exists(data_path) else {}
    vp = {v["label"]: v for v in (data.get("voiceprint") or [])}
    segs = json.load(open(diar_path, encoding="utf8"))["segments"] if diar_path and os.path.exists(diar_path) else []
    dur = collections.Counter(); cnt = collections.Counter()
    for i, s in enumerate(segs):
        e = segs[i + 1]["start"] if i + 1 < len(segs) else s["start"] + 5
        dur[s["speaker"]] += max(0.1, e - s["start"]); cnt[s["speaker"]] += 1
    smap = {}
    if diar_path:
        sm = os.path.join(os.path.dirname(diar_path), "speaker-map.json")
        if os.path.exists(sm):
            try: smap = json.load(open(sm, encoding="utf8"))
            except Exception: smap = {}
    mixed = {k for k, v in smap.items() if isinstance(v, dict) and v.get("mixed")}

    # 簇间居中余弦
    means = {l: Z[l].mean(axis=0) for l in labels}
    if len(labels) >= 2:
        centre = np.mean(list(means.values()), axis=0)
        cm = {l: unit(means[l] - centre) for l in labels}
        pairs = [(a, b, float(cm[a] @ cm[b])) for i, a in enumerate(labels) for b in labels[i + 1:]]
        worst = max(p[2] for p in pairs) if pairs else 1.0
    else:
        pairs = []; worst = 1.0

    # 纯净度
    purity = {}
    for l in labels:
        M = Z[l]; mu = unit(M.mean(0))
        cs = unit(M) @ mu
        purity[l] = (float(np.median(cs)), float((cs < 0.3).mean()), int((cs < 0.5).sum()))

    fails = []
    n = len(labels)
    if n < 2 or n > 3: fails.append(f"G1 人数 {n}（要 2–3）")
    for l in labels:
        if cnt[l] < 150: fails.append(f"G2 {l} 段数 {cnt[l]} <150")
        if dur[l] < 180: fails.append(f"G3 {l} 时长 {dur[l]/60:.1f} 分 <3 分")
        med, bad, n5 = purity[l]
        if med < 0.60: fails.append(f"G5 {l} 中位 {med:.2f} <0.60")
        if bad > 0.10: fails.append(f"G5 {l} <0.3 段占 {bad:.0%} >10%")
        if l in mixed: fails.append(f"G7 {l} 被标 mixed")
        v = vp.get(l) or {}
        if v.get("status") not in ("voiceprint", "human"):
            fails.append(f"G6 {l} 状态 {v.get('status')} 未确认（abstain 不入库）")
    if worst >= 0: fails.append(f"G4 簇间居中余弦最高 {worst:+.3f} 不为负")
    names = [((vp.get(l) or {}).get("name")) for l in labels]
    dup = [x for x, c in collections.Counter([x for x in names if x]).items() if c > 1]
    if dup: fails.append(f"G8 撞名 {dup}")

    print(f"== {slug} 自动入库判定 ==")
    for l in labels:
        v = vp.get(l) or {}
        print(f"  {l}: {cnt[l]} 段 / {dur[l]/60:.1f} 分 / 中位 {purity[l][0]:.2f} / <0.3 占 {purity[l][1]:.0%} / 状态 {v.get('status')} / 名字 {v.get('name')}")
    if pairs: print("  簇间居中余弦:", ", ".join(f"{a}-{b} {c:+.3f}" for a, b, c in pairs))
    if fails:
        print("\nFAIL（不入库）：")
        for f in fails: print("  -", f)
        return 1
    print("\nPASS 全部门槛 → 可入库")

    if not apply:
        print("（只判定，未写入；加 --apply 才 enroll）")
        return 0

    # 备份
    gpath = os.path.join(VOICE, "gallery.json")
    bak = os.path.join(VOICE, "gallery.json.bak-" + slug.replace("-", "")[:8])
    with open(gpath) as f: gtxt = f.read()
    keep = bak if os.path.exists(bak) else bak
    if not os.path.exists(keep):
        open(keep, "w").write(gtxt); print("备份:", os.path.basename(keep))
    for l in labels:
        v = vp.get(l) or {}
        name = v.get("name")
        if not name: continue
        cmd = [sys.executable, os.path.join(HERE, "voiceprint.py"), "enroll", name,
               "--from-eres-npz", npz_path, "--label", l, "--source", slug]
        rc = os.system(" ".join("'%s'" % c for c in cmd))
        print("enroll", name, "rc", rc)
    return 0

if __name__ == "__main__":
    sys.exit(main())
