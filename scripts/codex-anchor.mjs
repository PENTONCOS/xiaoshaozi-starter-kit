#!/usr/bin/env node
// codex-anchor — Codex 5h 窗口锚定 + 余量监控. Zero-LLM (仅 spawn codex CLI 探测).
//
// 锚定     : 无固定定时探测。09:00–21:00 且 5h 窗口处于「空闲未认领」（relay 报 reset = 观测时刻 + 整窗长）时，
//            判闲即探（2026-10-14 用户定案：去掉「连续空闲 ≥8min」等待），把窗口锚在当下；
//            90min 冷却 + 6 次/天上限兜成本。调度上保证每天 09:00 有一跳（整点对齐 :00/:10/…/:50）。
//            依据：重置/自然到期只清零、不锚定，空闲窗口只有发请求才认领锚点（2026-10-13 实测）。
// 状态卡   : 每次自动补锚成功 → 推一张状态卡到通知群（5h/周窗口、Credits、上一窗口峰值、ΔCredits、重置卡余额）。
//            （原 09:00/14:05 固定日报卡已于 2026-10-13 退休，格式并入此卡——用户定案：固定探测逻辑改用自动补锚。）
// monitor  : 每 10 分钟（24/7 全天候）读 ocx quota（rollout 快照兜底，>60min 视为过期跳过），
//            60/80/95% 每窗口各告警一次；30min 涨 ≥15pp 触发燃烧过快告警（45min 冷却）；周窗口 50/75/90%。
// 失败处理 : probe 失败自动重试 1 次，仍失败走告警路由（告警群），失败卡冷却 1h。
// 数据来源 : opencodex quota API（127.0.0.1:10100，零额度观测）；rollout 快照兜底。
// 路由     : 状态卡 / 重置卡被使用 / 重置卡到期提醒 → 通知群（getSender "push"）；
//            Credits 被消耗 → 告警群（getSender "alert"，不进通知群；2026-10-13 用户定案）；
//            余量/燃烧过快/失败卡 → 告警群（getSender "alert"）。
// 到期提醒 : 监控每轮读 reset-credits，最近一张卡 ≤7 天到期且未提醒过 → 单独推一条（按 expires_at 去重）。
// 调度     : monitor 24/7 每 10 分钟（整点对齐 :00/:10/…/:50，含 09:00 一跳）；不区分工作日与时段（2026-10-12 定案）。

import { readdirSync, statSync, readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { join, dirname } from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { getSender } from "/Users/cospeyton/notify/feishu-notify.mjs";

const SESSIONS = join(homedir(), ".codex/sessions");
// 多账号（2026-12-15）：ANCHOR_ACCOUNT = 账号 key（__main__ 或 chatgpt-<id>）。
// 每个账号各自一份 state 文件，单账号逻辑原样复用；不设时只跑 __main__。
const ACCOUNT = process.env.ANCHOR_ACCOUNT || "__main__";
const ACCOUNT_SAFE = String(ACCOUNT).replace(/[^a-zA-Z0-9_-]/g, "_");
function accountNamespaceOf(accountId) {
  try {
    const cfg = JSON.parse(readFileSync(join(homedir(), ".opencodex/config.json"), "utf8"));
    for (const [ns, id] of Object.entries(cfg?.codexAccountNamespaces || {})) if (id === accountId) return ns;
  } catch { /* best-effort */ }
  return null;
}
const ACCOUNT_NAMESPACE = ACCOUNT === "__main__" ? null : accountNamespaceOf(ACCOUNT);
// 账号称呼（2026-12-15 用户定）：土耳其账号（每月 12 日续费）/ 美服账号（每月 15 日续费）
const ACCOUNT_LABELS = { "__main__": "土耳其", "chatgpt-1797348034345": "美国", "chatgpt-1798093328380": "质保号" }; // 2026-12-16 用户定：只保留 土耳其/美国，放标题最前面；2026-12-24 新号（12.24 开始质保 25 天）称「质保号」
const ACCOUNT_LABEL = ACCOUNT_LABELS[ACCOUNT] || (ACCOUNT === "__main__" ? "土耳其" : (ACCOUNT_NAMESPACE || ACCOUNT.slice(0, 14)));
const ACCOUNT_TAG = `【${ACCOUNT_LABEL}】`;
const STATE_PATH = process.env.ANCHOR_STATE || (ACCOUNT === "__main__"
  ? join(homedir(), "my-assistant/state/codex-anchor-state.json")
  : join(homedir(), "my-assistant/state/codex-anchor-state." + ACCOUNT_SAFE + ".json")); // 测试可指向临时文件，避免污染真实状态
const LOG_TAG = "[codex-anchor" + (ACCOUNT === "__main__" ? "" : ":" + (ACCOUNT_NAMESPACE || ACCOUNT_SAFE)) + "]";
const BURN_WINDOW_MIN = 30;     // 燃烧速率观察窗
const BURN_JUMP_PP = 15;        // 30min 内涨 15 个百分点 → 燃烧过快
const SAFE_RESERVE_PP = 10;     // 安全余量：建议速度按「到重置留 10% 不用光」计算
const PRE_WARN_PP = 75;         // 5h 提前哨档位（2026-10-13 用户从 60 提到 75）
const BURN_COOLDOWN_MS = 45 * 60 * 1000;
const FAIL_COOLDOWN_MS = 60 * 60 * 1000;
const AUTO_PROBE_FROM = 8, AUTO_PROBE_TO = 21; // 自动补锚时段（北京时间）：2026-12-10 用户定案，早 9 点改 8 点
const AUTO_PROBE_IDLE_MIN_MS = Number(process.env.AUTO_PROBE_IDLE_MS ?? 0); // 去抖窗（2026-10-14 用户定案改为 0 = 判闲即探；设 >0 可恢复等待）
const AUTO_PROBE_COOLDOWN_MS = 90 * 60 * 1000; // 两次自动补锚最短间隔
const AUTO_PROBE_MAX_PER_DAY = 6;              // 每日自动补锚上限（成为主力后放宽；真正的成本闸门是「仅在真空闲时探」）
// 边界追赶（2026-10-21 用户定案 A）：monitor 每 10 分钟一跳，若重置点落在 tick 之后几秒，
// 该轮必然读到旧窗口末尾、白等一个整 tick，空档期还会被真实调用抢走。读到「重置距今 ≤3 分钟」
// 就先等到 reset+15s 再重读，让窗口归零那一刻当轮就被抓到。
const CATCHUP_MAX_MS = 3 * 60 * 1000;        // 距重置 ≤3 分钟才追赶
const CATCHUP_PAD_MS = 15 * 1000;            // 等过边界 15s 再读，避开秒级抖动
const CATCHUP_WAIT_CAP_MS = 4 * 60 * 1000;   // 单次等待上限，绝不越过下一个 10 分钟 tick
const BEIJING = "Asia/Shanghai";
// 重置卡到期前自动使用（2026-10-30 用户定案）：到期前 1 小时自动兑现，避免白白作废。
// 兑现不可逆，所以有三道闸：①距到期 ≤60min ②当前 5h/周至少有一项有用量（否则兑现没有收益）
// ③同一张卡（按 expires_at）只兑现一次。AUTO_CONSUME_DRYRUN=1 只记日志不动手。
const AUTO_CONSUME_BEFORE_MS = Number(process.env.AUTO_CONSUME_BEFORE_MS ?? 60 * 60 * 1000);

const mode = process.argv[2] || "";
const now = () => Date.now();
const log = (...a) => console.log(new Date().toISOString(), LOG_TAG, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const fmtT = (ts) => new Date(ts).toLocaleString("zh-CN", { timeZone: BEIJING, hour12: false, hour: "2-digit", minute: "2-digit" });
const fmtDT = (ts) => new Date(ts).toLocaleString("zh-CN", { timeZone: BEIJING, hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
const fmtD = (ts) => new Date(ts).toLocaleDateString("zh-CN", { timeZone: BEIJING, month: "2-digit", day: "2-digit" });
const fmtDSec = (ts) => new Date(ts).toLocaleString("zh-CN", { timeZone: BEIJING, hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// ---------- state ----------
function loadState() {
  try { return JSON.parse(readFileSync(STATE_PATH, "utf8")); } catch { return { samples: [], windowAlerts: {}, peaks: {}, burnLast: 0, failLast: 0, dayCredits: {} }; }
}
function saveState(s) {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify(s));
}

// 窗口去重键的稳定性（2026-10-13 修复）：API 报的 resets_at 会在同一窗口内小幅漂移
// （实测 5h 窗口内漂 1s〜11min），直接用 resets_at 当键→每次漂移都变成“新窗口”→闸门重新武装→重复告警。
const WINDOW_JITTER_SEC = 30 * 60; // 重置点差 ≤30min 视为同一窗口（真新窗口差 5h/数天）
function resolveWindow(st, field, prefix, resetSec, containers) {
  if (resetSec == null) return null;
  const cur = st[field];
  if (cur && Math.abs(cur.resetSec - resetSec) <= WINDOW_JITTER_SEC) { cur.resetSec = resetSec; return cur.key; }
  // 容错/迁移：已有同前缀 key 且重置点接近 → 沿用旧 key（升级当天不重报已报过的级别）
  for (const c of containers || []) {
    for (const k of Object.keys(c || {})) {
      if (!k.startsWith(prefix + "|")) continue;
      const v = Number(k.slice(prefix.length + 1));
      if (Number.isFinite(v) && Math.abs(v - resetSec) <= WINDOW_JITTER_SEC) { st[field] = { key: k, resetSec }; return k; }
    }
  }
  const key = prefix + "|" + resetSec;
  st[field] = { key, resetSec };
  return key;
}

// ---------- snapshot mining (same source as codex-quota.mjs) ----------
function candidateFiles(maxDays = 2) {
  const out = [];
  let years;
  try { years = readdirSync(SESSIONS).filter((d) => /^\d{4}$/.test(d)).sort().reverse(); } catch { return out; }
  for (const y of years.slice(0, 2)) {
    let months;
    try { months = readdirSync(join(SESSIONS, y)).filter((d) => /^\d{2}$/.test(d)).sort().reverse(); } catch { continue; }
    for (const m of months.slice(0, 2)) {
      let days;
      try { days = readdirSync(join(SESSIONS, y, m)).filter((d) => /^\d{2}$/.test(d)).sort().reverse(); } catch { continue; }
      for (const d of days.slice(0, maxDays)) {
        let files;
        try { files = readdirSync(join(SESSIONS, y, m, d)).filter((f) => f.endsWith(".jsonl")); } catch { continue; }
        files.sort().reverse();
        for (const f of files) out.push(join(SESSIONS, y, m, d, f));
      }
    }
    if (out.length) break;
  }
  return out;
}
function findRl(o) {
  if (!o || typeof o !== "object") return null;
  if (o.rate_limits && typeof o.rate_limits === "object" && o.rate_limits.primary) return o.rate_limits;
  for (const k of Object.keys(o)) {
    const v = o[k];
    if (v && typeof v === "object") {
      const r = Array.isArray(v) ? v.map(findRl).find(Boolean) : findRl(v);
      if (r) return r;
    }
  }
  return null;
}
function readSnapshot() {
  for (const f of candidateFiles()) {
    let raw;
    try { if (statSync(f).size > 50e6) continue; raw = readFileSync(f, "utf8"); } catch { continue; }
    let best = null;
    for (const line of raw.split("\n")) {
      if (!line.includes('"rate_limits"') || !line.includes('"primary":{')) continue;
      try { const found = findRl(JSON.parse(line)); if (found) best = found; } catch { /* partial line */ }
    }
    if (best) {
      const m = f.match(/rollout-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})/);
      const ts = m ? new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}+08:00`).getTime() : statSync(f).mtimeMs;
      return { rl: best, ts };
    }
  }
  return null;
}

// ---------- probe ----------
// 探针是后台调用（不是部署工作流量）：发请求前打标记，供 codex-usage-stat 统计时剔除。
const PROBE_MODEL = "openai/gpt-6.1-terra"; // 2026-12-17 用户定：探针统一用 terra
const BACKGROUND_CALLS = process.env.OCX_USAGE_BACKGROUND || join(homedir(), ".opencodex", "background-calls.jsonl");
function markBackgroundCall(model, caller) {
  try {
    mkdirSync(dirname(BACKGROUND_CALLS), { recursive: true });
    appendFileSync(BACKGROUND_CALLS, JSON.stringify({ model, caller, ts: Date.now() }) + "\n");
  } catch { /* marker is best-effort; never break the probe */ }
}
function probeModel() {
  // 2026-12-17 修复：__main__ 也要带账号命名空间。
  // 之前用裸 "openai/gpt-6.1-sol" 会被 relay 路由到「当前激活账号」（12-15 加美国号后变成 pbbec54），
  // 导致土耳其的补锚探针实际打在美国账号上：土耳其窗口一直空闲、每 90 分钟重复探测+发卡。
  const bare = PROBE_MODEL.includes("/") ? PROBE_MODEL.slice(PROBE_MODEL.indexOf("/") + 1) : PROBE_MODEL;
  const ns = ACCOUNT === "__main__" ? "main" : ACCOUNT_NAMESPACE;
  return ns ? `${ns}/${bare}` : PROBE_MODEL;
}
function probeOnce() {
  const model = probeModel();
  markBackgroundCall(model, "codex-anchor");
  const r = spawnSync("codex", ["exec", "--skip-git-repo-check", "-s", "read-only", "-m", model, "Reply with exactly: OK"], { timeout: 180000, encoding: "utf8" });
  return !r.error && (r.status === 0 || r.stdout);
}
async function probeWithRetry() {
  if (probeOnce()) return true;
  log("probe failed once, retrying...");
  await new Promise((r) => setTimeout(r, 15_000));
  return probeOnce();
}

// ---------- feishu ----------
// 多账号合并（2026-12-15）：子进程不直接发卡，先写进collect文件，父进程按「同类型」合并成一张卡再发。
const COLLECT = process.env.ANCHOR_COLLECT === "1";
const COLLECT_FILE = process.env.ANCHOR_COLLECT_FILE || "";
function collectCard(channel, card) {
  if (!COLLECT_FILE) return;
  try { appendFileSync(COLLECT_FILE, JSON.stringify({ channel, acct: ACCOUNT, label: ACCOUNT_LABEL, card }) + "\n"); }
  catch (e) { log("collect write failed:", e.message); }
}
async function sendPush(card) { // 日报卡 → 通知群
  if (COLLECT) { collectCard("push", card); return true; }
  if (process.env.ANCHOR_DRY_SEND === "1") { log("DRY-SEND push:", card?.header?.title?.content || ""); return true; }
  const { send } = await getSender("codex-anchor", "push");
  return send(card);
}
async function sendAlert(card) { // 余量/燃烧过快 → 告警群
  if (COLLECT) { collectCard("alert", card); return true; }
  if (process.env.ANCHOR_DRY_SEND === "1") { log("DRY-SEND alert:", card?.header?.title?.content || ""); return true; }
  const { send } = await getSender("codex-anchor", "alert");
  return send(card);
}
async function sendFailureCard(text) {
  try {
    await sendAlert({ header: { template: "red", title: { tag: "plain_text", content: ACCOUNT_TAG + "🚨 Codex 锚定脚本失败" } }, elements: [{ tag: "markdown", content: esc(text) }] });
  } catch (e) { log("failure card also failed:", e.message); }
}

// ---------- cards ----------
function remainStr(resetsSec) {
  const ms = resetsSec * 1000 - now();
  if (ms <= 0) return "已过期";
  const totalMin = Math.max(0, Math.round(ms / 6e4)); // 先归整到分钟：锚定后 reset−now ≈ 5h−ε 会被误算成「4h60m」
  const h = Math.floor(totalMin / 60), m = totalMin % 60;
  return h > 0 ? `还剩 ${h}h${m}m` : `还剩 ${m}m`;
}
// 5h 燃烧外推：何时用光 + 建议压到多少（留 SAFE_RESERVE_PP% 余量）
function burnTail5h(usedPct, jump, minsLeft, resetTs) {
  const remainPp = 100 - usedPct;
  const perMin = jump / BURN_WINDOW_MIN;
  const exhaustMin = perMin > 0 ? remainPp / perMin : Infinity;
  if (minsLeft > 0 && exhaustMin < minsLeft) {
    const rec30 = Math.max(1, Math.floor(((remainPp - SAFE_RESERVE_PP) / minsLeft) * BURN_WINDOW_MIN));
    return `照此速度约 **${fmtT(now() + exhaustMin * 6e4)}** 就会用光（早于 ${fmtT(resetTs)} 刷新）\n想撑到刷新并留 ${SAFE_RESERVE_PP}% 余量：把速度压到 ≤ **${rec30}%/30min**（现在 ${Math.round(jump)}%/30min）`;
  }
  const proj = minsLeft > 0 ? Math.min(100, Math.round(usedPct + perMin * Math.min(minsLeft, 300))) : usedPct;
  return `按此速率到重置预计 **${proj}%**（不会用光）`;
}
// 周窗口燃烧外推：同逻辑，单位换成 pp/天
function burnTailWeekly(usedPct, jump, daysLeft, resetTs) {
  const wPerDay = jump * 8;
  const wRemain = 100 - usedPct;
  const exhaustDays = wPerDay > 0 ? wRemain / wPerDay : Infinity;
  if (exhaustDays < daysLeft) {
    const recDay = Math.max(1, Math.floor((wRemain - SAFE_RESERVE_PP) / daysLeft));
    return "照此速度约 **" + fmtDT(now() + exhaustDays * 864e5) + "** 就会用光（早于 " + fmtDT(resetTs) + " 刷新）\n想撑到刷新并留 " + SAFE_RESERVE_PP + "% 余量：把日耗压到 ≤ **" + recDay + "%/天**（现在约 " + Math.round(wPerDay) + "%/天）";
  }
  const wProj = Math.min(100, Math.round(usedPct + wPerDay * daysLeft));
  return "按此速率到重置预计 **" + wProj + "%**（不会用光）";
}
// 档位卡也要给「预计何时用光」：阈值卡原来只有用量，ETA 只在燃烧卡里（2026-11-24 用户要求补上）
function eta5h(st, p, usedPct) {
  const key = st.win5?.key || `w|${p.resets_at}`;
  const recent = st.samples.filter((x) => x.t >= now() - BURN_WINDOW_MIN * 6e4 && x.p5 != null && (x.k ? x.k === key : x.w5 === p.resets_at));
  if (recent.length < 2) return "样本不足，暂无法外推（窗口刚重置或脚本刚启动）";
  const jump = Math.max(0, recent[recent.length - 1].p5 - recent[0].p5);
  const minsLeft = (p.resets_at * 1000 - now()) / 6e4;
  return `按近 ${BURN_WINDOW_MIN} 分钟速度（+${Math.round(jump)}%）：` + burnTail5h(usedPct, jump, minsLeft, p.resets_at * 1000);
}
function etaWeek(st, sw, jumpWindowH = 3) {
  const wkey = st.winwk?.key || "wk|" + sw.resets_at;
  const recent = st.samples.filter((x) => x.t >= now() - jumpWindowH * 3.6e6 && x.pw != null && (x.kw ? x.kw === wkey : x.ww === sw.resets_at));
  if (recent.length < 2) return "样本不足，暂无法外推（本周刚重置或脚本刚启动）";
  const jump = Math.max(0, recent[recent.length - 1].pw - recent[0].pw);
  const daysLeft = Math.max(0.01, (sw.resets_at * 1000 - now()) / 864e5);
  return `按近 ${jumpWindowH} 小时速度（+${Math.round(jump)}%）：` + burnTailWeekly(sw.used_percent, jump, daysLeft, sw.resets_at * 1000);
}
// 档位卡（5h/周）：标题=实际用量，档位挪进正文——避免「窗口 80%」被误读成用量只有 80%（2026-10-13 用户反馈歧义）
function levelCard5h(lvl, usedPct, resetSec, weeklyPct, test = false, eta = null) {
  const tpl = lvl >= 95 ? ["red", "🔴"] : lvl >= 80 ? ["orange", "🟠"] : ["yellow", "🟡"];
  const kind = lvl === PRE_WARN_PP ? "提前哨线" : "告警线";
  const base = `5h 窗口已用 **${usedPct}%**（${fmtT(resetSec * 1000)} 重置，${remainStr(resetSec)}）`;
  return { header: { template: tpl[0], title: { tag: "plain_text", content: ACCOUNT_TAG + (test ? "【测试】" : "") + `${tpl[1]}⏱ Codex 5h 窗口 · 已用 ${usedPct}%` } }, elements: [{ tag: "markdown", content: `**⏱ 5 小时窗口**（每 5 小时重置）\n${base}\n已越过 **${lvl}%** ${kind}${eta ? `\n⏳ ${eta}` : ""}\n—— 周窗口是另一条线：已用 **${weeklyPct ?? "?"}%**` }] };
}
function levelCardWeek(lvl, usedPct, resetSec, p5, test = false, eta = null) {
  const tpl = lvl >= 90 ? ["red", "🔴"] : lvl >= 75 ? ["orange", "🟠"] : ["yellow", "🟡"];
  return { header: { template: tpl[0], title: { tag: "plain_text", content: ACCOUNT_TAG + (test ? "【测试】" : "") + `${tpl[1]}📅 Codex 周窗口 · 已用 ${usedPct}%` } }, elements: [{ tag: "markdown", content: `**📅 周窗口**（每周重置一次）\n已用 **${usedPct}%**（${fmtDT(resetSec * 1000)} 重置）\n已越过 **${lvl}%** 告警线${eta ? `\n⏳ ${eta}` : ""}\n—— 5h 窗口是另一条线：已用 ${p5}%` }] };
}
// Credits 单位是「积分」，不是美元（2026-10-14 用户定案：500 积分 ≈ 20 美元 → 1 美元 ≈ 25 积分）。
// 三个单位均用符号：积分 💎 / 美刀 $ / 人民币 ¥（人民币按实时汇率，缓存 12h）。
// 2026-10-14 用户定案：积分符号一律放在数字前面。
const CREDIT_SYM = "💎";
const CARD_SYM = "🎫"; // 重置卡图标（2026-10-14 用户定案：重置卡也带图标，放数字前）
const CREDITS_PER_USD = 25;
const FX_CACHE_PATH = join(homedir(), "my-assistant/state/fx-usd-cny.json");
const FX_FALLBACK = 6.70;
let USD_CNY = FX_FALLBACK, FX_ASOF = "兜底值";
const usdOf = (cr) => Number(cr) / CREDITS_PER_USD;
const fmtMoney = (cr) => `$${usdOf(cr).toFixed(2)} · ¥${(usdOf(cr) * USD_CNY).toFixed(2)}`;
const fmtCredits = (cr) => `${CREDIT_SYM} ${Number(cr).toFixed(2)}（${fmtMoney(cr)}）`;
// 取实时 USD→CNY：缓存 <12h 直接用；过期再联网；联网失败退回过期缓存/常量
async function refreshFx() {
  try {
    const c = JSON.parse(readFileSync(FX_CACHE_PATH, "utf8"));
    if (Number.isFinite(c?.rate) && c.rate > 0 && now() - c.at < 12 * 3600e3) { USD_CNY = c.rate; FX_ASOF = c.date || "缓存"; return; }
  } catch { /* no cache */ }
  try {
    const r = await fetch("https://open.er-api.com/v6/latest/USD", { signal: AbortSignal.timeout(6000) });
    const rate = Number((await r.json())?.rates?.CNY);
    if (Number.isFinite(rate) && rate > 0) {
      USD_CNY = rate; FX_ASOF = new Date().toISOString().slice(0, 10);
      try { mkdirSync(dirname(FX_CACHE_PATH), { recursive: true }); writeFileSync(FX_CACHE_PATH, JSON.stringify({ rate, date: FX_ASOF, at: now() })); } catch { /* best-effort */ }
      return;
    }
  } catch { /* offline */ }
  try {
    const c = JSON.parse(readFileSync(FX_CACHE_PATH, "utf8"));
    if (Number.isFinite(c?.rate) && c.rate > 0) { USD_CNY = c.rate; FX_ASOF = (c.date || "缓存") + "(旧)"; return; }
  } catch { /* nothing */ }
  FX_ASOF = "兜底值";
}

// 状态卡（原日报卡格式，2026-10-13 并入自动补锚卡；锚定/事件复用同一格式）
function buildStatusCard(rl, snapTs, st, anchored, resetCredits = null, resetCards = null) {
  const p = rl.primary, s = rl.secondary;
  const ageMin = Math.max(0, Math.round((now() - snapTs) / 6e4));
  const credits = rl.credits?.has_credits ? Number(rl.credits.balance).toFixed(2) : null;
  const today = new Date().toLocaleDateString("zh-CN", { timeZone: BEIJING });
  const dayCred = st.dayCredits[today];
  const dCred = credits && dayCred != null ? (credits - dayCred) : null;
  const dSign = dCred == null ? "" : dCred > 0 ? "+" : dCred < 0 ? "-" : "";
  const dUsd = dCred == null ? 0 : Math.abs(dCred) / CREDITS_PER_USD;
  const dCredStr = dCred == null ? "" : `｜今日 ${CREDIT_SYM} ${dSign}${Math.abs(dCred).toFixed(2)}（${dSign}$${dUsd.toFixed(2)} · ${dSign}¥${(dUsd * USD_CNY).toFixed(2)}）`;
  const curKey = p ? (st.win5?.key || `w|${p.resets_at}`) : null; // 上一窗口峰值：排除当前（刚锚定）窗口，取其前一个
  const prevPeak = Object.entries(st.peaks).filter(([k]) => k !== curKey).sort((a, b) => Number(b[0].split("|")[1]) - Number(a[0].split("|")[1]))[0];
  const peak = prevPeak ? prevPeak[1] : null;
  const title = anchored ? "⚓ Codex 窗口已锚定（自动补锚）" : "⏱ Codex 窗口进行中";
  // 逐张列出重置卡到期时间（按过期时间升序）
  let resetCardList = null;
  if (Array.isArray(resetCards) && resetCards.length) {
    const items = resetCards
      .map((c) => ({ exp: Date.parse(c && c.expires_at) }))
      .filter((c) => Number.isFinite(c.exp))
      .sort((a, b) => a.exp - b.exp);
    if (items.length) {
      resetCardList = items
        .map((c, i) => {
          const d = (c.exp - now()) / 864e5;
          const left = d >= 1 ? `还剩 ${Math.ceil(d)} 天` : d > 0 ? "不足 1 天" : "已过期";
          return `• ${fmtDSec(c.exp)} 到期（${left}）`;
        })
        .join("\n");
    }
  }
  const lines = [
    `**5h 窗口**：已用 ${p ? p.used_percent : "?"}%｜${p ? `${fmtT(p.resets_at * 1000)} 重置（${remainStr(p.resets_at)}）` : "无数据"}`,
    `**周窗口**：已用 ${s ? s.used_percent : "?"}%｜${s ? `${fmtDT(s.resets_at * 1000)} 重置` : "无数据"}`,
    credits ? `**Credits**：${fmtCredits(credits)}${dCredStr}` : null,
    resetCredits!= null ? `**重置卡**：${CARD_SYM} ${resetCredits} 张` : null,
    peak != null ? `**上一窗口峰值**：${peak}%` : null,
    `快照：${fmtT(snapTs)}（${ageMin} 分钟前）${credits ? `｜汇率 1$=${USD_CNY.toFixed(3)}¥（${FX_ASOF}）` : ""}`,
  ].filter(Boolean);
  const els = [{ tag: "markdown", content: lines.join("\n") }];
  if (resetCardList) {
    // 逐张过期时间单独成块：用 div + lark_md 分行，避免塞进同一个 markdown 块被挤压变形
    els.push({ tag: "hr" });
    els.push({ tag: "div", text: { tag: "lark_md", content: `**🎫 重置卡到期时间**\n${resetCardList}` } });
  }
  return { header: { template: p && p.used_percent >= 80 ? "orange" : "green", title: { tag: "plain_text", content: ACCOUNT_TAG + title } }, elements: els };
}

// ---------- opencodex real quota (zero-LLM API source) ----------
const OCX_QUOTA_URL = process.env.OCX_QUOTA_URL || "http://127.0.0.1:10100/api/codex-auth/quota";
const OCX_REFRESH_URL = process.env.OCX_REFRESH_URL || "http://127.0.0.1:10100/api/codex-auth/accounts/refresh";
const OCX_RESET_CREDITS_URL = "http://127.0.0.1:10100/api/codex-auth/reset-credits?accountId=" + encodeURIComponent(ACCOUNT);
const OCX_RESET_CONSUME_URL = "http://127.0.0.1:10100/api/codex-auth/reset-credits/consume";
const OCX_STALE_MS = 5 * 60 * 1000; // 缓存超过 5 分钟就主动刷新（观测性、零额度）——15min 太松，阈值穿越会被漏报（2026-10-13 实测 78% vs 真实 91%）
const EXPIRY_WARN_DAYS = 7; // 重置卡到期提醒阈值（天）
function ocxToken() { try { return readFileSync(join(homedir(), ".opencodex/admin-api-token"), "utf8").trim(); } catch { return ""; } }
function ocxSnap(j) {
  const qs = (j && j.quotas) || {};
  const q = qs[ACCOUNT] || null;   // 多账号：只取当前 ACCOUNT，取不到就返回 null（不回落别的账号）
  if (!q) return null;
  const bal = q.credits && q.credits.hasCredits ? Number(q.credits.balance) : null;
  const rl = {
    primary: q.shortPercent != null && q.shortResetAt ? { used_percent: q.shortPercent, resets_at: q.shortResetAt, window_minutes: Math.round((q.shortWindowSeconds || 18000) / 60) } : null,
    secondary: q.weeklyPercent != null && q.weeklyResetAt ? { used_percent: q.weeklyPercent, resets_at: q.weeklyResetAt } : null,
    credits: { has_credits: bal != null, balance: bal },
  };
  return { rl, ts: now(), updatedAt: q.updatedAt || null, resetCredits: q.resetCredits ?? null, observedAt: q.shortObservedAt ?? null, windowSeconds: q.shortWindowSeconds || 18000 };
}
async function fetchOcxQuota(allowRefresh, forceRefresh = false) {
  const token = ocxToken();
  if (!token) return null;
  const H = { Authorization: "Bearer " + token };
  try {
    const r = await fetch(OCX_QUOTA_URL, { headers: H, signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    let snap = ocxSnap(await r.json());
    // 2026-12-31 修：relay 重启后 /api/codex-auth/quota 可能返回 {"quotas":{}}（磁盘缓存超 6h 被丢弃，
    // 内存里还没有任何快照）。旧逻辑只有 snap 存在时才会去 POST /accounts/refresh → 永远补不回来。
    if (allowRefresh && (!snap || forceRefresh || !snap.updatedAt || now() - snap.updatedAt > OCX_STALE_MS)) {
      try {
        await fetch(OCX_REFRESH_URL, { method: "POST", headers: H, signal: AbortSignal.timeout(20000) });
        const r2 = await fetch(OCX_QUOTA_URL, { headers: H, signal: AbortSignal.timeout(8000) });
        if (r2.ok) { const s2 = ocxSnap(await r2.json()); if (s2) snap = s2; }
      } catch { /* refresh is best-effort, observational for raw admin */ }
    }
    return snap && snap.rl ? snap : null;
  } catch { return null; }
}

// 读重置卡列表（含逐张 expires_at）——只读观测，零额度消耗
async function fetchResetCredits() {
  const token = ocxToken();
  if (!token) return null;
  try {
    const r = await fetch(OCX_RESET_CREDITS_URL, { headers: { Authorization: "Bearer " + token }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    const j = await r.json();
    return j && Array.isArray(j.credits) ? j : null;
  } catch { return null; }
}
// 最早到期的一张卡（用于日报卡到期提醒）：无卡/无有效日期 → null
function expiringCredit(rc) {
  if (!rc || !Array.isArray(rc.credits) || !rc.credits.length) return null;
  let best = null;
  for (const c of rc.credits) {
    const exp = Date.parse(c && c.expires_at);
    if (!Number.isFinite(exp)) continue;
    if (!best || exp < best.exp) best = { exp };
  }
  return best ? { exp: best.exp, daysLeft: (best.exp - now()) / 864e5 } : null;
}

// 兑现一张重置卡（不可逆）。operationId 由 relay 侧做 v4 UUID 格式校验 + 幂等去重。
async function consumeResetCredit() {
  const token = ocxToken();
  if (!token) return { ok: false, error: "admin token missing" };
  try {
    const r = await fetch(OCX_RESET_CONSUME_URL, {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ accountId: ACCOUNT, operationId: crypto.randomUUID() }),
      signal: AbortSignal.timeout(30000),
    });
    const txt = await r.text();
    let body = null;
    try { body = JSON.parse(txt); } catch { body = txt.slice(0, 200); }
    // relay 用 HTTP 200 + code 表达业务结果。nothing_to_reset = 当前窗口没有消耗可重置，
    // 这时卡没有被用掉（2026-12-01 实测：5h 0% 时返回这个，卡随后过期作废）。
    // 必须当成「可重试的失败」，否则会被记成 ok 而不再重试。
    const code = body && typeof body === "object" ? String(body.code || "") : "";
    const retryable = code === "nothing_to_reset";
    if (retryable) return { ok: false, retryable: true, status: r.status, body };
    return { ok: r.ok, status: r.status, body };
  } catch (e) { return { ok: false, error: e.message }; }
}

// 到期前 1 小时自动兑现（2026-10-30 用户定案）：别让卡白白作废。
async function maybeAutoConsume(st, snap, rcs) {
  if (!rcs || !Array.isArray(rcs.credits) || !rcs.credits.length) return false;
  const ec = expiringCredit(rcs);
  if (!ec) return false;
  const left = ec.exp - now();
  if (left < 0 || left > AUTO_CONSUME_BEFORE_MS) return false;
  const key = `auto:${ec.exp}`;
  st.autoConsumed = st.autoConsumed || {};
  if (st.autoConsumed[key]) return false;
  const p5 = snap?.rl?.primary?.used_percent ?? 0;
  const pw = snap?.rl?.secondary?.used_percent ?? 0;
  if (p5 <= 0 && pw <= 0) {
    st.autoConsumed[key] = now();
    saveState(st);
    log(`auto-consume skipped: nothing to reset (5h 0%, week 0%), card expires ${fmtD(ec.exp)}`);
    return false;
  }
  const mins = Math.round(left / 6e4);
  if (process.env.AUTO_CONSUME_DRYRUN === "1") {
    log(`[dryrun] auto-consume would redeem card expiring in ${mins}m (5h ${p5}%, week ${pw}%)`);
    return false;
  }
  log(`auto-consume: redeeming card expiring in ${mins}m (5h ${p5}%, week ${pw}%)`);
  const res = await consumeResetCredit();
  if (res.retryable) {
    // 不写 autoConsumed：10 分钟后再试，直到窗口里出现消耗或卡到期
    log(`auto-consume: nothing_to_reset, will retry (5h ${p5}%, week ${pw}%, expires ${fmtD(ec.exp)})`);
    saveState(st);
    // 只提示一次：这张卡现在兑不了，原因写清楚，免得到了期才问为什么
    st.autoConsumeWarned = st.autoConsumeWarned || {};
    if (!st.autoConsumeWarned[key] && !inQuietHours()) {
      st.autoConsumeWarned[key] = now();
      saveState(st);
      try {
        await sendPush({
          header: { template: "yellow", title: { tag: "plain_text", content: ACCOUNT_TAG + "🎫 重置卡到期前兑不了" } },
          elements: [{ tag: "markdown", content: `最近一张卡 **${fmtDSec(ec.exp)} 到期**，但**现在用不掉**：窗口里没有消耗可重置（5h ${p5}%｜周 ${pw}%）。\n\n重置卡的作用是把「已用额度」清零，没用掉额度时它无处可用。\n我会每 10 分钟重试一次，直到到期；期间只要产生消耗就会自动兑现。` }],
        });
        log("auto-consume: warned nothing_to_reset");
      } catch (e) { log("auto-consume warn card failed:", e.message); }
    }
    return false;
  }
  st.autoConsumed[key] = now();
  // 自己兑现会让数量下降，先同步 seenResetCredits，避免 usageEvents 再报一条「被使用」
  if (res.ok) st.seenResetCredits = Math.max(0, (st.seenResetCredits ?? (snap?.resetCredits ?? 1)) - 1);
  saveState(st);
  log(res.ok
    ? `auto-consume: redeemed ok ${JSON.stringify(res.body).slice(0, 160)}`
    : `auto-consume: failed ${res.status ?? ""} ${JSON.stringify(res.body ?? res.error).slice(0, 200)}`);
  // 免打扰时段不推卡（兑现照做，只压掉通知），避免半夜扰人
  if (inQuietHours()) {
    log(`auto-consume: card suppressed (quiet hours), result ok=${res.ok}`);
    return res.ok;
  }
  try {
    await sendPush({
      header: { template: res.ok ? "green" : "red", title: { tag: "plain_text", content: ACCOUNT_TAG + (res.ok ? "🔄 重置卡已自动使用（到期前 1 小时）" : "🚨 重置卡自动使用失败") } },
      elements: [{ tag: "markdown", content: res.ok
        ? `到期前 ${mins} 分钟自动兑现成功\n兑现前：5h 窗口 ${p5}%｜周窗口 ${pw}%\n回执：\`${JSON.stringify(res.body).slice(0, 140)}\``
        : `到期前自动兑现失败（${res.status ?? "-"}）：${JSON.stringify(res.body ?? res.error).slice(0, 180)}\n卡还在，需要手动处理。` }],
    });
  } catch (e) { log("auto-consume card failed:", e.message); }
  return res.ok;
}

// ---------- usage-change notifications -> 通知群 (zero-LLM) ----------
function usageEvents(st, snap, rcs = null) {
  const out = [];
  const rc = snap.resetCredits;
  // 有明细就按 expires_at 区分「被用掉」和「过期作废」；没有明细退回旧行为（按数量差）
  const exps = rcs && Array.isArray(rcs.credits) ? rcs.credits.map((c) => Date.parse(c && c.expires_at)).filter(Number.isFinite) : null;
  // 记下每张卡的完整信息（发放 + 到期），才能报出「是哪一张」（2026-12-02 用户要求）
  const cur = rcs && Array.isArray(rcs.credits)
    ? rcs.credits.map((c) => ({ exp: Date.parse(c && c.expires_at), granted: Date.parse(c && c.granted_at) })).filter((c) => Number.isFinite(c.exp))
    : null;
  const fmtCard = (c) => `• 发 ${c.granted ? fmtDSec(c.granted) : "未知"} → 到 ${fmtDSec(c.exp)}`;
  const prevInfo = Array.isArray(st.creditCards) ? st.creditCards : null;
  if (rc != null) {
    if (st.seenResetCredits == null) st.seenResetCredits = rc;
    else if (rc < st.seenResetCredits) {
      let usedN = st.seenResetCredits - rc;
      let expiredN = 0;
      let known = false;
      // 用上一轮存的「卡片完整信息」认出具体是哪一张消失（2026-12-02 用户要求）
      let goneCards = [];
      if (exps && Array.isArray(st.creditExps)) {
        const goneExps = st.creditExps.filter((e) => !exps.includes(e));
        const prevList = prevInfo || goneExps.map((e) => ({ exp: e, granted: null }));
        goneCards = prevList.filter((c) => goneExps.includes(c.exp));
        if (goneExps.length) {
          expiredN = goneExps.filter((e) => e <= now()).length;
          usedN = goneExps.length - expiredN;
          known = true;
        }
      }
      if (!known) usedN = st.seenResetCredits - rc;
      if (usedN > 0) {
        const usedCards = goneCards.filter((c) => c.exp > now());
        const list = usedCards.length ? "\n" + usedCards.map(fmtCard).join("\n") : "";
        out.push({
          title: "🔄 Codex 重置卡被使用",
          body: `重置卡被使用 **${usedN}** 张｜剩余 **${CARD_SYM} ${rc}** 张${list}` + "\n5h 窗口已用 " + (snap.rl.primary?.used_percent ?? "?") + "%｜周窗口已用 " + (snap.rl.secondary?.used_percent ?? "?") + "%",
        });
      }
      if (expiredN > 0) {
        const expiredCards = goneCards.filter((c) => c.exp <= now());
        const list = expiredCards.length ? "\n" + expiredCards.map(fmtCard).join("\n") : "";
        out.push({
          title: "🎫 Codex 重置卡已过期",
          body: `**${expiredN}** 张重置卡到期未使用，已作废｜当前剩 **${CARD_SYM} ${rc}** 张${list}` + "\n（到期前 1 小时会自动兑现，出现这条说明自动兑现没赶上或没满足条件）",
        });
      }
      st.seenResetCredits = rc;
    } else if (rc > st.seenResetCredits) {
      // 新增/补发重置卡：推送一条（2026-11-13 用户要求，原先静默同步）
      const added = rc - st.seenResetCredits;
      const addedList = (exps || []).map((e) => Number(e)).filter(Number.isFinite).filter((e) => !(st.creditExps || []).includes(e) || !(st.creditExps || []).length).sort((a, b) => a - b);
      // 新增卡的发放时间，用于卡片上写「发 → 到」
      const addedGranted = addedList.map((e) => (cur || []).find((c) => c.exp === e)?.granted ?? null);
      const lines2 = addedList
        .map((e, idx) => {
          const d = (e - now()) / 864e5;
          const left = d >= 1 ? `还剩 ${Math.ceil(d)} 天` : d > 0 ? "不足 1 天" : "已过期";
          const g = addedGranted[idx];
          return `• 发 ${g ? fmtDSec(g) : "未知"} → 到 ${fmtDSec(e)}（${left}）`;
        })
        .join("\n");
      out.push({
        title: "🎫 Codex 重置卡 +" + added,
        body: `新增 **${added}** 张重置卡｜当前共 **${CARD_SYM} ${rc}** 张` + (lines2 ? "\n" + lines2 : ""),
      });
      st.seenResetCredits = rc;
    }
  }
  if (exps) st.creditExps = exps;
  if (cur) st.creditCards = cur; // 存完整卡片（发放+到期），供下一轮认出「哪一张」
  const cr = snap.rl.credits?.has_credits ? Number(snap.rl.credits.balance) : null;
  if (cr != null) {
    if (st.seenCredits == null) st.seenCredits = cr;
    else {
      const d = st.seenCredits - cr;
      if (d >= 0.001) {
        // alert:true → 这张除通知群外，额外推一份到告警群（2026-10-13 用户定案）
        out.push({ title: "💳 Codex 积分被消耗", body: `消耗 **${CREDIT_SYM} ${d.toFixed(2)}**（${fmtMoney(d)}）｜余额 **${CREDIT_SYM} ${cr.toFixed(2)}**（${fmtMoney(cr)}）`, alert: true });
        st.seenCredits = cr;
      } else if (d < 0) st.seenCredits = cr; // 充值/回补：静默同步
    }
  }
  return out;
}
function beijingHour() { return Number(new Intl.DateTimeFormat("en-US", { timeZone: BEIJING, hour: "2-digit", hour12: false }).format(new Date())); }
function inQuietHours() { if (process.env.ANCHOR_TEST_NO_QUIET === "1") return false; const h = beijingHour(); return h >= 23 || h < 8; }
// 空闲窗口判定：relay 对「无活动窗口」报 reset = 观测时刻 + 整窗长（2026-10-13 实测会随刷新滑动）；
// 真锚定后该差值 < 整窗长并持续缩小。rollout 快照无 observedAt → 不触发。
function windowIdle(snap) {
  const p = snap?.rl?.primary, obs = snap?.observedAt, win = snap?.windowSeconds || 18000;
  if (!p || !p.resets_at) return false;
  // 观测停摆兜底（2026-10-24）：睡眠/断网期间 relay 不再采样，快照会停在旧窗口，
  // 表现为「用量 0% + 重置时刻已过期」。此时窗口早已归零且无人认领，正是该补的时机，
  // 不能因为 reset−obs 不足整窗就判成「非空闲」。
  if (p.used_percent === 0 && p.resets_at * 1000 <= now()) return true;
  if (obs == null) return false;
  return (p.resets_at - obs / 1000) >= win - 10;
}
// 自动补锚：09:00–21:00 且窗口空闲时就探一次（探完锚点落下，条件自失效，天然不循环）
// 去抖窗 AUTO_PROBE_IDLE_MIN_MS 默认 0：首轮判闲即探；设为 >0 则需连续判闲达窗才探。
// 补锚闸门（时段/日上限/冷却）——边界追赶前先问一遍，免得白等 3 分钟
function canAutoProbe(st) {
  const h = beijingHour();
  if (h < AUTO_PROBE_FROM || h >= AUTO_PROBE_TO) return false;
  const today = new Date().toLocaleDateString("zh-CN", { timeZone: BEIJING });
  const cnt = st.autoProbeDay && st.autoProbeDay.date === today ? st.autoProbeDay.count : 0;
  if (cnt >= AUTO_PROBE_MAX_PER_DAY) return false;
  if (now() - (st.lastAutoProbe || 0) < AUTO_PROBE_COOLDOWN_MS) return false;
  return true;
}
// 纯决策：距 reset 多远才值得等（可单测，不碰网络/时钟）
function catchUpPlan(primary, atMs = now()) {
  const resetsAt = primary && primary.resets_at;
  if (!resetsAt) return null;
  const delta = resetsAt * 1000 - atMs;
  if (delta > CATCHUP_MAX_MS) return null;   // 还早：等下个 tick 就行
  if (delta < -CATCHUP_MAX_MS) return null;  // 已过边界太久：缓存早该更新，无需追
  const wait = Math.max(0, delta) + CATCHUP_PAD_MS;
  if (wait > CATCHUP_WAIT_CAP_MS) return null; // 绝不越过下一个 tick
  return { wait, resetAt: resetsAt, delta };
}
// 边界追赶：等到 reset+15s 再重读，直到读到「新窗口」（reset 在未来）；读不到就退回旧快照
async function catchUpAcrossReset(snap) {
  const plan = catchUpPlan(snap?.rl?.primary);
  if (!plan) return snap;
  log(`reset boundary in ${Math.round(plan.delta / 1000)}s, waiting ${Math.round(plan.wait / 1000)}s then re-read`);
  await sleep(plan.wait);
  for (let i = 0; i < 3; i++) {
    const fresh = await fetchOcxQuota(true, i > 0); // 第 2 轮起强制刷新，绕过 5 分钟缓存
    const p = fresh?.rl?.primary;
    if (p && p.resets_at * 1000 - now() > 60_000) {
      log(`catch-up: new window ${p.used_percent}% (reset ${fmtT(p.resets_at * 1000)})`);
      return fresh;
    }
    log(`catch-up: still old window (${p ? p.used_percent + "%" : "no data"}), retry ${i + 1}/3`);
    if (i < 2) await sleep(5000);
  }
  log("catch-up: gave up, keeping previous snapshot");
  return snap;
}
async function maybeAutoAnchor(st, snap) {
  const p = snap.rl?.primary;
  const idle = p && p.used_percent === 0 && windowIdle(snap);
  const h = beijingHour();
  if (!idle || h < AUTO_PROBE_FROM || h >= AUTO_PROBE_TO) { if (st.idleFirstSeen) { st.idleFirstSeen = null; saveState(st); } return false; }
  if (AUTO_PROBE_IDLE_MIN_MS > 0) { // 去抖（默认关闭）
    if (!st.idleFirstSeen) { st.idleFirstSeen = now(); saveState(st); log("auto-anchor: window idle, watching..."); return false; }
    if (now() - st.idleFirstSeen < AUTO_PROBE_IDLE_MIN_MS) return false;
  }
  const today = new Date().toLocaleDateString("zh-CN", { timeZone: BEIJING });
  const cnt = st.autoProbeDay && st.autoProbeDay.date === today ? st.autoProbeDay.count : 0;
  if (cnt >= AUTO_PROBE_MAX_PER_DAY) { log("auto-anchor: daily cap reached, skip"); return false; }
  if (now() - (st.lastAutoProbe || 0) < AUTO_PROBE_COOLDOWN_MS) { log("auto-anchor: cooldown, skip"); return false; }
  if (process.env.AUTO_PROBE_DRYRUN === "1") { log("[dryrun] auto-anchor would probe now"); return false; }
  st.lastAutoProbe = now(); st.autoProbeDay = { date: today, count: cnt + 1 }; st.idleFirstSeen = null; saveState(st);
  log(`auto-anchor: idle confirmed, probing (${cnt + 1}/${AUTO_PROBE_MAX_PER_DAY})...`);
  const ok = await probeWithRetry();
  if (ok) {
    // 2026-12-31 修：探针刚落地时 reset−obs 仍 ≈ 整窗（09:03:43 锚、09:03:52 观测 → 差 17991s ≥ 18000−10），
    // 会被 windowIdle 误判成「还空闲」。等 12s 再验，锚定过的窗口差值必然 < 整窗−10。
    await sleep(12000);
    // 校验探针真的打在当前账号上：探针返回成功但窗口仍空闲 → 请求被路由到别的账号，不能发「已锚定」卡
    const fresh = await fetchOcxQuota(true, true);
    if (fresh && fresh.rl?.primary && windowIdle(fresh)) {
      log("auto-anchor: probe ok but window still idle (routed to another account?); not claiming/card");
      return false;
    }
    log("auto-anchor: probe done, window claimed");
    return true;
  }
  log("auto-anchor: probe failed");
  return false;
}
function usageCard(items) {
  return {
    header: { template: "blue", title: { tag: "plain_text", content: ACCOUNT_TAG + (process.env.USAGE_TEST === "1" ? "【测试】" : "") + (items.length > 1 ? `💳 Codex 额度变动（${items.length} 条）` : items[0].title) } },
    elements: items.map((it) => ({ tag: "markdown", content: `**${it.title}**\n${it.body}` })),
  };
}
async function flushUsage(st, fresh) {
  const items = [...(st.pendingUsage || []), ...fresh];
  if (!items.length) return;
  if (inQuietHours()) { st.pendingUsage = items; log("usage notify queued (quiet hours):", items.length); return; }
  st.pendingUsage = [];
  // 2026-10-13 用户定案：item.alert 的条目不进通知群，只进告警群（Credits 被消耗）。
  const alertItems = items.filter((it) => it.alert);
  const pushItems = items.filter((it) => !it.alert);
  const requeue = [];
  // 一张卡只讲一件事：多条变动拆成多张卡，不再合并成「额度变动（N 条）」。
  // 卡片之间留间隔，避免飞书侧排序错乱或触发限流。
  const sendEach = async (sendFn, list, label) => {
    for (let i = 0; i < list.length; i++) {
      const it = list[i];
      try {
        await sendFn(usageCard([it]));
        log(`${label} sent:`, it.title);
      } catch (e) {
        requeue.push(it);
        log(`${label} failed, requeued:`, it.title, e.message);
      }
      if (i < list.length - 1) await new Promise((r) => setTimeout(r, 1200));
    }
  };
  if (pushItems.length) await sendEach(sendPush, pushItems, "usage notify");
  if (alertItems.length) await sendEach(sendAlert, alertItems, "usage alert");
  if (requeue.length) st.pendingUsage = requeue;
}

// 重置卡到期提醒卡（独立推送，不含在状态卡里——用户定案 2026-10-13）
function buildExpiryCard(ec, n) {
  const d = Math.max(0, Math.ceil(ec.daysLeft));
  return {
    header: { template: "yellow", title: { tag: "plain_text", content: ACCOUNT_TAG + "🎫 Codex 重置卡即将过期" } },
    elements: [{ tag: "markdown", content: `最近一张重置卡 **${fmtDSec(ec.exp)} 到期**（${d > 0 ? `还剩 ${d} 天` : "不足 1 天"}）${n != null ? `｜当前剩 ${n} 张` : ""}\n趁没过期先用掉，否则作废。` }],
  };
}
// 监控每轮调用：最近一张卡 ≤EXPIRY_WARN_DAYS 天到期且未提醒过 → 推一条（按 expires_at 去重；静默时段顺延）
async function maybeExpiryReminder(st) {
  const rcs = await fetchResetCredits();
  const ec = expiringCredit(rcs);
  if (!ec || ec.daysLeft > EXPIRY_WARN_DAYS) return false;
  const key = String(ec.exp);
  if (st.expiryWarned && st.expiryWarned[key]) return false;
  if (inQuietHours()) { log("expiry reminder deferred (quiet hours)"); return false; }
  const n = rcs && typeof rcs.available_count === "number" ? rcs.available_count : null;
  try {
    await sendPush(buildExpiryCard(ec, n));
    st.expiryWarned = st.expiryWarned || {};
    st.expiryWarned[key] = now();
    const ks = Object.keys(st.expiryWarned);
    if (ks.length > 10) ks.sort((a, b) => Number(a) - Number(b)).slice(0, ks.length - 10).forEach((k) => delete st.expiryWarned[k]);
    log(`expiry reminder sent: ${fmtD(ec.exp)} (${ec.daysLeft.toFixed(2)}d), ${n} 张`);
    return true;
  } catch (e) { log("expiry reminder failed:", e.message); return false; }
}

// ---------- morning（2026-10-13 退休：固定日报取消，锚定交给 monitor 的自动补锚）----------

// ---------- sampling & alerts ----------
function recordSample(st, snap) {
  const p = snap.rl.primary, s = snap.rl.secondary;
  const k5 = p ? resolveWindow(st, "win5", "w", p.resets_at, [st.windowAlerts, st.peaks]) : null;
  const kw = s ? resolveWindow(st, "winwk", "wk", s.resets_at, [st.windowAlerts]) : null;
  st.samples.push({ t: snap.ts, p5: p?.used_percent ?? null, w5: p?.resets_at ?? null, k: k5, pw: s?.used_percent ?? null, ww: s?.resets_at ?? null, kw, cr: snap.rl.credits?.has_credits ? Number(snap.rl.credits.balance) : null });
  // per-window peak tracking (key: resolved window key, drift-proof)
  if (p && k5) {
    const winKey = k5;
    st.peaks[winKey] = Math.max(st.peaks[winKey] ?? 0, p.used_percent);
    const keys = Object.keys(st.peaks);
    if (keys.length > 4) keys.sort((a, b) => Number(a.split("|")[1]) - Number(b.split("|")[1])).slice(0, keys.length - 4).forEach((k) => delete st.peaks[k]);
  }
  // prune >6h and cap
  const cutoff = now() - 6 * 3.6e6;
  st.samples = st.samples.filter((x) => x.t >= cutoff).slice(-200);
  // daily credits baseline
  const today = new Date().toLocaleDateString("zh-CN", { timeZone: BEIJING });
  if (snap.rl.credits?.has_credits && st.dayCredits[today] == null) st.dayCredits[today] = Number(snap.rl.credits.balance);
  const days = Object.keys(st.dayCredits);
  if (days.length > 7) days.sort().slice(0, days.length - 7).forEach((d) => delete st.dayCredits[d]);
}

async function monitor() {
  await refreshFx();
  // 24/7：不区分工作日与时段，缓存读快照零请求
  let snap = await fetchOcxQuota(true);
  let src = "ocx";
  // rollout 兜底只认主号（~/.codex/sessions 里混着所有账号/命名空间的会话，分不清归属）
  if (!snap && ACCOUNT === "__main__") { snap = readSnapshot(); src = "rollout"; }
  if (!snap) { log("no snapshot yet"); return; }
  const snapAgeMin = Math.round((now() - snap.ts) / 6e4);
  if (src === "rollout" && snapAgeMin > 60) { log("stale rollout snapshot " + snapAgeMin + "m, skip"); return; }
  const st = loadState();
  // 边界追赶（定案 A）：只在真能补锚的前提下才等，避免空等
  if (src === "ocx" && canAutoProbe(st)) {
    const crossed = await catchUpAcrossReset(snap);
    if (crossed && crossed !== snap) snap = crossed;
    // 醒来补齐（2026-10-24）：睡眠/断网导致观测停摆，快照停在「0% + 重置已过期」。
    // 先强制刷新一次拿最新窗口，再交给 maybeAutoAnchor 判定；零 LLM，不额外花钱。
    const p0 = snap?.rl?.primary;
    if (p0 && p0.used_percent === 0 && p0.resets_at * 1000 <= now()) {
      const fresh = await fetchOcxQuota(true, true);
      if (fresh) {
        snap = fresh;
        const p1 = snap.rl?.primary;
        log(`wake catch-up: refresh stale snapshot -> ${p1 ? p1.used_percent + "%" : "no data"}`);
      }
    }
  }
  // 迁移（2026-10-13）：提前哨 60%→75%；已报过更高级别时低级别一并标记，避免升级/跳档后重报一条
  for (const k of Object.keys(st.windowAlerts || {})) {
    const a = st.windowAlerts[k];
    if (!Array.isArray(a) || !a.length) continue;
    const s = new Set(a.map((x) => (x === "60" ? String(PRE_WARN_PP) : x)));
    const nums = [...s].map(Number).filter(Number.isFinite);
    const top = nums.length ? Math.max(...nums) : -1;
    for (const v of [PRE_WARN_PP, 80, 95]) if (v <= top) s.add(String(v));
    st.windowAlerts[k] = [...s];
  }
  // 空闲窗口自动补锚（09:00–21:00）：重置/到期只清零不锚定，补一次请求把窗口锚在当下
  const anchored = await maybeAutoAnchor(st, snap);
  if (anchored) {
    const fresh = await fetchOcxQuota(true);
    if (fresh) { snap = fresh; src = "ocx"; }
  }
  recordSample(st, snap);
  // 补锚成功 → 推状态卡（原日报卡格式）到通知群
  if (anchored) {
    const rcsForCard = await fetchResetCredits();
    const rcCount = rcsForCard && typeof rcsForCard.available_count === "number"
      ? rcsForCard.available_count
      : (snap.resetCredits != null ? snap.resetCredits : null);
    await sendPush(buildStatusCard(snap.rl, snap.ts, st, true, rcCount, rcsForCard && rcsForCard.credits ? rcsForCard.credits : null));
    log("anchor status card sent");
  }
  // 重置卡：到期前 1 小时自动兑现（零 LLM，只调 relay 的 consume 接口）
  const rcsNow = await fetchResetCredits();
  await maybeAutoConsume(st, snap, rcsNow);
  const freshEvents = usageEvents(st, snap, rcsNow);
  if (process.env.USAGE_TEST === "1") freshEvents.push({ title: "🔄 Codex 重置卡被使用", body: `（自检）模拟消耗 1 张｜剩余 ${CARD_SYM} 3 张` });
  await flushUsage(st, freshEvents);
  const p = snap.rl.primary;
  if (!p) { saveState(st); return; }
  const winKey = st.win5?.key || `w|${p.resets_at}`;
  st.windowAlerts[winKey] = st.windowAlerts[winKey] || [];
  const alerted = st.windowAlerts[winKey];
  const lines = [];
  let card = null;

  const base = `5h 窗口已用 **${p.used_percent}%**（${fmtT(p.resets_at * 1000)} 重置，${remainStr(p.resets_at)}）`;
  const mark5h = (lv) => { for (const v of [PRE_WARN_PP, 80, 95]) if (v <= lv && !alerted.includes(String(v))) alerted.push(String(v)); }; // 报高级别时把更低的闸一并标记，避免跳档后补报一条
  for (const lv of [95, 80, PRE_WARN_PP]) { // 高级别优先；标题用实际用量，档位写正文
    if (p.used_percent >= lv && !alerted.includes(String(lv))) { mark5h(lv); card = levelCard5h(lv, p.used_percent, p.resets_at, snap.rl.secondary?.used_percent, false, eta5h(st, p, p.used_percent)); break; }
  }

  if (!card && now() - st.burnLast > BURN_COOLDOWN_MS) {
    const recent = st.samples.filter((x) => x.t >= now() - BURN_WINDOW_MIN * 6e4 && x.p5 != null && (x.k ? x.k === winKey : x.w5 === p.resets_at)); // 仅同窗口：跨重置取样本会把真实爬升稀释（重置后 first 可能拿到重置前高值）
    if (recent.length >= 2) {
      const first = recent[0], last = recent[recent.length - 1];
      const jump = last.p5 - first.p5;
      if (jump >= BURN_JUMP_PP) {
        st.burnLast = now();
        const minsLeft = (p.resets_at * 1000 - now()) / 6e4;
        const tail = burnTail5h(last.p5, jump, minsLeft, p.resets_at * 1000);
        card = { header: { template: "orange", title: { tag: "plain_text", content: ACCOUNT_TAG + "⏱🔥 Codex 5h 消耗过快" } }, elements: [{ tag: "markdown", content: `${base}\n近 ${BURN_WINDOW_MIN} 分钟涨 **${jump}%**｜${tail}` }] };
      }
    }
  }

  // prune old window dedupe keys (keep 4)
  // weekly window alerts (2026-10-13): level gates one-shot per week + 3h burn projection
  const sw = snap.rl.secondary;
  if (!card && sw && sw.used_percent != null && sw.resets_at) {
    const wkey = st.winwk?.key || "wk|" + sw.resets_at;
    const isFirst = !st.windowAlerts[wkey];
    const wAlerted = (st.windowAlerts[wkey] = st.windowAlerts[wkey] || []);
    for (const lv of [50, 75, 90]) if (isFirst && sw.used_percent >= lv && !wAlerted.includes(String(lv))) wAlerted.push(String(lv));
    const wBase = "周窗口已用 **" + sw.used_percent + "%**（" + fmtDT(sw.resets_at * 1000) + " 重置）";
    for (const gate of [[90, "red", "🔴"], [75, "orange", "🟠"], [50, "yellow", "🟡"]]) {
      if (sw.used_percent >= gate[0] && !wAlerted.includes(String(gate[0]))) {
        wAlerted.push(String(gate[0]));
        card = levelCardWeek(gate[0], sw.used_percent, sw.resets_at, p.used_percent, false, etaWeek(st, sw));
        break;
      }
    }
    if (!card && now() - (st.wkBurnLast || 0) > 6 * 3.6e6) {
      const wRecent = st.samples.filter((x) => x.t >= now() - 3 * 3.6e6 && x.pw != null && (x.kw ? x.kw === wkey : x.ww === sw.resets_at)); // 仅同周窗口
      if (wRecent.length >= 2) {
        const wJump = wRecent[wRecent.length - 1].pw - wRecent[0].pw;
        if (wJump >= 10) {
          st.wkBurnLast = now();
          const wDaysLeft = Math.max(0.01, (sw.resets_at * 1000 - now()) / 864e5);
          const wTail = burnTailWeekly(sw.used_percent, wJump, wDaysLeft, sw.resets_at * 1000);
          card = { header: { template: "orange", title: { tag: "plain_text", content: ACCOUNT_TAG + "📅🔥 Codex 周窗口消耗过快" } }, elements: [{ tag: "markdown", content: wBase + "\n近 3 小时涨 **" + wJump + "%**｜" + wTail }] };
        }
      }
    }
  }

  const wk = Object.keys(st.windowAlerts);
  if (wk.length > 8) wk.sort((a, b) => Number(a.split("|")[1]) - Number(b.split("|")[1])).slice(0, wk.length - 8).forEach((k) => delete st.windowAlerts[k]);

  await maybeExpiryReminder(st); // 重置卡 7 天到期提醒（独立推送，按 expires_at 去重）
  saveState(st);
  if (card) { await sendAlert(card); log("alert sent:", card.header.title.content); }
  else log(`monitor ok: ${p.used_percent}% [${src}]`);
}

// ---------- self-test: 档位卡文案预览（不读真实数据、不改 state）----------
async function levelTest() {
  const reset5 = Math.floor((now() + 16 * 6e4) / 1000);
  const resetw = Math.floor((now() + 4.2 * 864e5) / 1000);
  const st = loadState();
  const p5 = { resets_at: reset5, used_percent: 91 };
  const sw = { resets_at: resetw, used_percent: 53 };
  for (const c of [levelCard5h(80, 91, reset5, 14, true, eta5h(st, p5, 91)), levelCardWeek(50, 53, resetw, 91, true, etaWeek(st, sw))]) {
    await sendAlert(c); log("alert sent(test):", c.header.title.content);
  }
}

// ---------- self-test: 推一张积分/美刀/人民币符号版测试卡（发告警群；不读真实判定、不改 state）----------
async function creditTest() {
  await refreshFx();
  const cr = 2926.29, d = 2.67;
  const rl = {
    primary: { used_percent: 3, resets_at: Math.floor((now() + 4.8 * 3.6e6) / 1000) },
    secondary: { used_percent: 1, resets_at: Math.floor((now() + 6.9 * 864e5) / 1000) },
    credits: { has_credits: true, balance: cr },
  };
  const st = { dayCredits: {}, peaks: { "w|1000000000": 53 }, samples: [] };
  const sc = buildStatusCard(rl, now(), st, true, 2);
  sc.header.title.content = "【测试】" + sc.header.title.content;
  await sendAlert(sc); log("test sent:", sc.header.title.content, "| \u6c47\u7387", USD_CNY.toFixed(4));
  const cc = { header: { template: "red", title: { tag: "plain_text", content: ACCOUNT_TAG + "【测试】💳 Codex 积分被消耗" } }, elements: [{ tag: "markdown", content: `消耗 **${CREDIT_SYM} ${d.toFixed(2)}**（${fmtMoney(d)}）｜余额 **${CREDIT_SYM} ${cr.toFixed(2)}**（${fmtMoney(cr)}）` }] };
  await sendAlert(cc); log("test sent:", cc.header.title.content);
}

// ---------- self-test: 往告警群推一张模拟燃烧卡（不读真实数据、不改 state）----------
async function burnedTest() {
  const u5 = Number(process.env.BURN_TEST_USED || 28);
  const j5 = Number(process.env.BURN_TEST_JUMP || 21);
  const ml = Number(process.env.BURN_TEST_MINSLEFT || 200);
  const reset5 = now() + ml * 6e4;
  const base5 = `5h 窗口已用 **${u5}%**（${fmtT(reset5)} 重置，${remainStr(Math.floor(reset5 / 1000))}）`;
  const c5 = { header: { template: "orange", title: { tag: "plain_text", content: ACCOUNT_TAG + "【测试】⏱🔥 Codex 5h 消耗过快" } }, elements: [{ tag: "markdown", content: `${base5}\n近 ${BURN_WINDOW_MIN} 分钟涨 **${j5}%**｜${burnTail5h(u5, j5, ml, reset5)}` }] };
  await sendAlert(c5); log("alert sent(test):", c5.header.title.content);

  const uw = Number(process.env.BURN_TEST_WUSED || 21);
  const jw = Number(process.env.BURN_TEST_WJUMP || 12);
  const dl = Number(process.env.BURN_TEST_WDAYSLEFT || 5.27);
  const resetw = now() + dl * 864e5;
  const cw = { header: { template: "orange", title: { tag: "plain_text", content: ACCOUNT_TAG + "【测试】📅🔥 Codex 周窗口消耗过快" } }, elements: [{ tag: "markdown", content: `周窗口已用 **${uw}%**（${fmtDT(resetw)} 重置）\n近 3 小时涨 **${jw}%**｜${burnTailWeekly(uw, jw, dl, resetw)}` }] };
  await sendAlert(cw); log("alert sent(test):", cw.header.title.content);
}

// ---------- 手动推一次真卡（只读 quota + reset-credits，不发告警，不补锚）----------
async function cardSendOnce() {
  await refreshFx();
  const snap = await fetchOcxQuota(false);
  if (!snap || !snap.rl) { console.error("quota 读取失败，未推送"); process.exit(1); }
  const rcs = await fetchResetCredits();
  const rcCount = rcs && typeof rcs.available_count === "number" ? rcs.available_count : null;
  const card = buildStatusCard(snap.rl, snap.ts || now(), loadState(), true, rcCount, rcs && rcs.credits ? rcs.credits : null);
  card.header.title.content = "（测试）" + card.header.title.content;
  await sendPush(card);
  log("manual card sent");
  console.log("sent");
}

// ---------- self-test: 打印状态卡 + 到期提醒卡（不发卡；另做真实路径只读校验）----------
async function cardTest() {
  await refreshFx();
  const real = await fetchResetCredits();
  const realEc = expiringCredit(real);
  console.log("real reset-credits:", real ? `${real.available_count} 张` : "读取失败");
  console.log("real earliest expiry:", realEc ? `${new Date(realEc.exp).toISOString()} (${realEc.daysLeft.toFixed(2)} 天，提醒=${realEc.daysLeft <= EXPIRY_WARN_DAYS})` : "-");
  const rl = {
    primary: { used_percent: 1, resets_at: Math.floor((now() + 5 * 3.6e6) / 1000) },
    secondary: { used_percent: 30, resets_at: Math.floor((now() + 4 * 864e5) / 1000) },
    credits: { has_credits: true, balance: 2955.17 },
  };
  const st = { dayCredits: {}, peaks: { "w|1000000000": 53 }, samples: [] };
  console.log("--- status card (auto-anchor) ---");
  console.log(JSON.stringify(buildStatusCard(rl, now(), st, true, real?.available_count ?? 3, real?.credits || null), null, 2));
  const days = Number(process.env.CREDIT_TEST_DAYS || 5.2);
  console.log("--- expiry reminder card (synthetic " + days + "d) ---");
  console.log(JSON.stringify(buildExpiryCard({ exp: now() + days * 864e5, daysLeft: days }, 3), null, 2));
}

// ---------- self-test: 窗口键漂移鲁棒性 ----------
function windowTest() {
  const st = {};
  const seq = [1791886824, 1791887504, 1791887725, 1791887724, 1791887724];
  for (const r of seq) console.log("reset", r, "->", resolveWindow(st, "win5", "w", r, []));
  const nw = 1791887724 + 18000;
  console.log("reset", nw, "(真·新窗口 +5h) ->", resolveWindow(st, "win5", "w", nw, []));
  const st2 = { windowAlerts: { "w|1791887504": ["60"], "wk|1792474524": ["50"] } };
  const k1 = resolveWindow(st2, "win5", "w", 1791887724, [st2.windowAlerts]);
  const k2 = resolveWindow(st2, "winwk", "wk", 1792474524, [st2.windowAlerts]);
  console.log("迁移 5h ->", k1, "| 已报级别:", st2.windowAlerts[k1]);
  console.log("迁移 wk ->", k2, "| 已报级别:", st2.windowAlerts[k2]);
}

// ---------- self-test: 边界追赶决策（纯函数，不碰网络） ----------
function catchUpTest() {
  const base = 1792600000; // 固定时刻，仅用于比较
  const t0 = base * 1000;
  const cases = [
    ["重置还有 10 分钟", base + 600, t0, null],
    ["重置还有 3 分 01 秒", base + 181, t0, null],
    ["重置还有 3 分钟", base + 180, t0, 195000],
    ["重置还有 10 秒", base + 10, t0, 25000],
    ["重置还有 0 秒", base, t0, 15000],
    ["刚过重置 20 秒", base - 20, t0, 15000],
    ["已过重置 5 分钟", base - 300, t0, null],
    ["无数据", null, t0, null],
  ];
  for (const [name, resetSec, at, want] of cases) {
    const plan = catchUpPlan(resetSec == null ? null : { resets_at: resetSec }, at);
    const got = plan ? plan.wait : null;
    console.log(`${got === want ? "PASS" : "FAIL"}  ${name} -> wait=${got}${want ? ` (${Math.round(got / 1000)}s)` : "(不追赶)"}`);
  }
}

// ---------- multi-account: 遍历 quota API 里所有账号，每个账号起一个子进程 ----------
// 子进程复用单账号逻辑（ANCHOR_ACCOUNT + 独立 state 文件），互不干扰。
async function listQuotaAccounts() {
  const token = ocxToken();
  if (!token) return ["__main__"];
  try {
    const r = await fetch(OCX_QUOTA_URL, { headers: { Authorization: "Bearer " + token }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) return ["__main__"];
    const j = await r.json();
    const keys = Object.keys((j && j.quotas) || {});
    if (!keys.length) return ["__main__"];
    return keys.sort((a, b) => (a === "__main__" ? -1 : b === "__main__" ? 1 : 0));
  } catch { return ["__main__"]; }
}
function stripAcctTag(t) {
  return String(t || "").replace(/^(【[^】]*】)\s*/g, "").replace(/\s*·\s*(土耳其|美国|土耳其账号|美服账号|[a-z0-9_-]+)\s*$/i, "").trim();
}
function cardKind(card) {
  const t = stripAcctTag(card?.header?.title?.content || "");
  if (t.includes("消耗过快")) return t.includes("周窗口") ? "burn-week" : "burn-5h";
  if (t.includes("5h 窗口")) return "5h";
  if (t.includes("周窗口")) return "week";
  if (t.includes("窗口已锚定")) return "anchor";
  return t;
}
function cardBodyText(card) {
  return (card.elements || [])
    .map((e) => (e.tag === "markdown" ? e.content : e.tag === "div" ? (e.text?.content || "") : ""))
    .filter(Boolean).join("\n\n");
}
// 同类型 + 不同账号 → 合成一张卡（每个账号一个小节）
function mergeCard(entries) {
  const first = entries[0].card;
  let base = stripAcctTag(first?.header?.title?.content || "");
  base = base.replace(/已用 \d+%/, "").replace(/\s*·\s*$/, "").trim();
  const acctCount = new Set(entries.map((e) => e.acct)).size;
  const names = [...new Set(entries.map((e) => `【${e.label}】`))].join("");
  const title = `${names}${base}`;
  const els = [];
  const byAcct = new Map();
  for (const e of entries) {
    if (!byAcct.has(e.acct)) byAcct.set(e.acct, { label: e.label, cards: [] });
    byAcct.get(e.acct).cards.push(e.card);
  }
  let i = 0;
  for (const [, grp] of byAcct) {
    if (i++) els.push({ tag: "hr" });
    els.push({ tag: "markdown", content: `**【${grp.label}】**` });
    for (const c of grp.cards) for (const el of (c?.elements || [])) els.push(el);
  }
  return { ...first, header: { ...(first.header || {}), title: { tag: "plain_text", content: title } }, elements: els };
}
async function flushOutbox(entries) {
  const groups = new Map();
  for (const e of entries) {
    const k = e.channel + "|" + cardKind(e.card);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(e);
  }
  for (const [, list] of groups) {
    const acctsInGroup = new Set(list.map((e) => e.acct));
    const merge = list.length > 1 && acctsInGroup.size > 1;
    if (merge) {
      if (list.length > 4) {
        // 4 个号以上：按账号切成多张卡，每张 ≤4 个小节，标题带 (1/2)
        const merged = mergeCard(list);
        const byAcct = new Map();
        for (const e of list) {
          if (!byAcct.has(e.acct)) byAcct.set(e.acct, { label: e.label, cards: [] });
          byAcct.get(e.acct).cards.push(e.card);
        }
        const grps = [...byAcct.values()];
        const perCard = 4;
        for (let i = 0; i < grps.length; i += perCard) {
          const slice = grps.slice(i, i + perCard);
          const els = [];
          let n = 0;
          for (const g of slice) {
            if (n++) els.push({ tag: "hr" });
            els.push({ tag: "markdown", content: `**【${g.label}】**` });
            for (const c of g.cards) for (const el of (c?.elements || [])) els.push(el);
          }
          const c = { ...merged, header: { ...merged.header, title: { tag: "plain_text", content: `${merged.header.title.content}（${Math.floor(i / perCard) + 1}/${Math.ceil(grps.length / perCard)}）` } }, elements: els };
          if (list[0].channel === "alert") await sendAlert(c); else await sendPush(c);
          log("merged card sent (chunked):", c.header.title.content || "");
        }
        continue;
      }
      const card = mergeCard(list);
      if (list[0].channel === "alert") await sendAlert(card); else await sendPush(card);
      log("merged card sent:", card.header?.title?.content || "");
    } else {
      for (const e of list) {
        if (e.channel === "alert") await sendAlert(e.card); else await sendPush(e.card);
        log("card sent:", e.card?.header?.title?.content || "");
      }
    }
  }
}
async function monitorAll() {
  const accts = await listQuotaAccounts();
  // 2026-12-19 用户定「一起补锚」：各账号子进程并发跑，同一 tick 内各自判定空闲并补锚，
  // 这样两个号会在同一轮锚定（卡也会被合并成【土耳其】【美国】一张）。
  const runChild = (a) => new Promise((resolve) => {
    const collectFile = join(tmpdir(), `codex-anchor-collect-${process.pid}-${String(a).replace(/[^a-zA-Z0-9_-]/g, "_")}.jsonl`);
    try { writeFileSync(collectFile, ""); } catch { /* best-effort */ }
    const child = spawn(process.execPath, [process.argv[1], "monitor"], {
      env: { ...process.env, ANCHOR_ACCOUNT: a, ANCHOR_COLLECT: "1", ANCHOR_COLLECT_FILE: collectFile },
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (child.stdout) child.stdout.on("data", (d) => process.stdout.write(d));
    if (child.stderr) child.stderr.on("data", (d) => process.stderr.write(d));
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      console.error("[codex-anchor] child timeout for", a);
    }, 300000);
    const done = () => { clearTimeout(timer); resolve(collectFile); };
    child.on("close", (code, sig) => { if (code !== 0) console.error("[codex-anchor] child exit", a, code, sig || ""); done(); });
    child.on("error", (e) => { console.error("[codex-anchor] child failed for", a, e.message); done(); });
  });
  const files = await Promise.all(accts.map(runChild));
  let entries = [];
  for (const cf of files) {
    try { entries.push(...readFileSync(cf, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))); } catch { /* none */ }
    try { unlinkSync(cf); } catch { /* ignore */ }
  }
  if (entries.length) await flushOutbox(entries);
}

// ---------- main ----------
try {
  if (process.env.WINDOW_TEST === "1") windowTest();
  else if (process.env.CATCHUP_TEST === "1") catchUpTest();
  else if (process.env.PROBE_TEST === "1") console.log("probe:", probeOnce(), "marker:", BACKGROUND_CALLS);
  else if (process.env.CREDIT_TEST === "1") await creditTest();
  else if (process.env.CARD_TEST === "1") await cardTest();
  else if (process.env.CARD_SEND === "1") await cardSendOnce(); // 手动推一次真卡（只读，不补锚）
  else if (process.env.BURN_TEST === "1") await burnedTest();
  else if (process.env.LEVEL_TEST === "1") await levelTest();
  else if (mode === "monitor") { if (process.env.ANCHOR_ACCOUNT) await monitor(); else await monitorAll(); }
  else if (process.env.MERGE_TEST === "1") {
    const a = { header: { template: "orange", title: { tag: "plain_text", content: "【土耳其】🟠⏱ Codex 5h 窗口 · 已用 83%" } }, elements: [{ tag: "markdown", content: "AAA body" }] };
    const b = { header: { template: "yellow", title: { tag: "plain_text", content: "【美国】🟡⏱ Codex 5h 窗口 · 已用 76%" } }, elements: [{ tag: "markdown", content: "BBB body" }] };
    console.log(JSON.stringify(mergeCard([{ acct: "__main__", label: "土耳其", card: a }, { acct: "chatgpt-x", label: "美国", card: b }]), null, 1));
    process.env.ANCHOR_DRY_SEND = "1";
    await flushOutbox([
      { channel: "alert", acct: "__main__", label: "土耳其", card: a },
      { channel: "alert", acct: "chatgpt-1797348034345", label: "美国", card: b },
    ]);
  }
  else { console.error("usage: codex-anchor.mjs monitor"); process.exit(2); }
} catch (e) {
  console.error("FATAL", e);
  if (now() - loadState().failLast > FAIL_COOLDOWN_MS) await sendFailureCard(`未捕获异常: ${e.message}`);
  process.exit(1);
}
