#!/usr/bin/env node
// codex-reset — 手动消耗 Codex 重置卡（reset credit）+ 推【通知】群。
//
//   node codex-reset.mjs                    # 只读：当前额度 + 剩余重置卡
//   node codex-reset.mjs --consume --yes    # 消耗 1 张（不可逆，必须显式 --yes）
//   node codex-reset.mjs --json             # JSON 输出
//
// 安全：默认只读；只有 --consume --yes 才真正消耗。绝不挂调度、绝不由脚本自动执行——
//       仅当用户明确要求重置时才运行（用户 2026-10-13 定案：「帮我重置，但不能主动使用」）。
// 依赖：本机 opencodex (127.0.0.1:10100) 运行中 + ~/.opencodex/admin-api-token。
// 通知：重置结果推【通知】群（getSender("codex-anchor","push")），并同步 state 基线，
//       防止 monitor 在下一个采样周期对同一次消耗重复播报。

import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { getSender } from "/Users/cospeyton/notify/feishu-notify.mjs";

const BASE = "http://127.0.0.1:10100";
const STATE_PATH = join(homedir(), "my-assistant/state/codex-anchor-state.json");
const BEIJING = "Asia/Shanghai";
const args = process.argv.slice(2);
const wantConsume = args.includes("--consume");
const hasYes = args.includes("--yes");
const asJson = args.includes("--json");
const log = (...a) => console.log(...a);
const sleep = (ms) => new Promise((s) => setTimeout(s, ms));
const fmtT = (ts) => new Date(ts).toLocaleString("zh-CN", { timeZone: BEIJING, hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });

function token() {
  try { return readFileSync(join(homedir(), ".opencodex/admin-api-token"), "utf8").trim(); } catch { return ""; }
}
const H = () => ({ Authorization: "Bearer " + token(), "Content-Type": "application/json" });

// 多账号（2026-12-15）：--account 可传 土耳其账号/main、美服账号/new、命名空间（pbbec54）或完整账号 id
function accountNamespaceOf(accountId) {
  try {
    const cfg = JSON.parse(readFileSync(join(homedir(), ".opencodex/config.json"), "utf8"));
    for (const [ns, id] of Object.entries(cfg?.codexAccountNamespaces || {})) if (id === accountId) return ns;
  } catch { /* best-effort */ }
  return null;
}
function accountLabel(accountId) {
  // 2026-12-15 用户定：main = 土耳其；chatgpt-1797348034345 = 美国（2026-12-16 简化为只保留国家名）
  if (accountId === "__main__") return "土耳其";
  if (accountId === "chatgpt-1797348034345") return "美国";
  return accountNamespaceOf(accountId) || String(accountId).slice(0, 14);
}
function accountTag(accountId) { return "【" + accountLabel(accountId) + "】"; }
function resolveAccountId(arg) {
  if (!arg) return "__main__";
  if (arg === "main" || arg === "__main__" || arg === "老号" || arg === "土耳其" || arg === "土耳其账号" || arg === "turkey") return "__main__";
  if (arg === "美服" || arg === "美服账号" || arg === "us" || arg === "new" || arg === "新号") {
    try {
      const cfg = JSON.parse(readFileSync(join(homedir(), ".opencodex/config.json"), "utf8"));
      const ids = Object.values(cfg?.codexAccountNamespaces || {}).filter((v) => v && v !== "@main" && v !== "__main__");
      if (ids.length) return ids[ids.length - 1];
    } catch { /* fallthrough */ }
  }
  try {
    const cfg = JSON.parse(readFileSync(join(homedir(), ".opencodex/config.json"), "utf8"));
    const ns = cfg?.codexAccountNamespaces || {};
    if (ns[arg]) return ns[arg];
    const hit = Object.values(ns).find((v) => v === arg || (typeof v === "string" && v.endsWith(arg)));
    if (hit && hit !== "@main") return hit;
  } catch { /* fallthrough */ }
  return arg;
}
function statePathFor(accountId) {
  if (accountId === "__main__") return STATE_PATH;
  const safe = String(accountId).replace(/[^a-zA-Z0-9_-]/g, "_");
  return join(homedir(), "my-assistant/state/codex-anchor-state." + safe + ".json");
}
async function getQuotas() {
  const r = await fetch(BASE + "/api/codex-auth/quota", { headers: H(), signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error("quota HTTP " + r.status);
  return (await r.json()).quotas || {};
}
async function getQuota(accountId = "__main__") {
  const qs = await getQuotas();
  return { accountId, q: qs[accountId] || null };
}
async function getResetCredits(accountId) {
  const r = await fetch(BASE + "/api/codex-auth/reset-credits?accountId=" + encodeURIComponent(accountId), { headers: H(), signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error("reset-credits HTTP " + r.status);
  return r.json();
}
async function refresh() {
  try { await fetch(BASE + "/api/codex-auth/accounts/refresh", { method: "POST", headers: H(), signal: AbortSignal.timeout(20000) }); } catch { /* best-effort */ }
}
async function consume(accountId, operationId) {
  for (let i = 0; i < 3; i++) {
    let r;
    try {
      r = await fetch(BASE + "/api/codex-auth/reset-credits/consume", {
        method: "POST", headers: H(),
        body: JSON.stringify({ accountId, operationId }),
        signal: AbortSignal.timeout(30000),
      });
    } catch (e) { if (i < 2) { await sleep(2000); continue; } throw e; }
    if (r.status === 503) { await sleep(2000); continue; } // server_busy：重试同一 operationId（幂等）
    const body = await r.json().catch(() => ({}));
    return { status: r.status, body };
  }
  return { status: 503, body: { error: "server_busy" } };
}
function syncState(q, accountId = "__main__") {
  try {
    const p = statePathFor(accountId);
    const st = JSON.parse(readFileSync(p, "utf8"));
    if (q && q.resetCredits != null) st.seenResetCredits = q.resetCredits;
    if (q && q.credits && q.credits.balance != null) st.seenCredits = Number(q.credits.balance);
    writeFileSync(p, JSON.stringify(st));
  } catch (e) { log("[warn] state sync skipped:", e.message); }
}
async function notify(card) {
  const { send } = await getSender("codex-anchor", "push");
  return send(card);
}

// Credits 单位是「积分」，不是美元（2026-10-14 用户定案：500 积分 ≈ 20 美元）。符号：积分 💎（放数字前）/ $ / ¥（人民币实时汇率）。
const CREDIT_SYM = "💎";
const CARD_SYM = "🎫"; // 重置卡图标（放数字前）
const CREDITS_PER_USD = 25;
const FX_CACHE_PATH = join(homedir(), "my-assistant/state/fx-usd-cny.json");
let USD_CNY = 6.70, FX_ASOF = "兜底值";
const fmtCredits = (cr) => {
  if (cr == null || cr === "?" || !Number.isFinite(Number(cr))) return "?";
  const usd = Number(cr) / CREDITS_PER_USD;
  return `${CREDIT_SYM} ${Number(cr).toFixed(2)}（$${usd.toFixed(2)} · ¥${(usd * USD_CNY).toFixed(2)}）`;
};
async function refreshFx() {
  try {
    const c = JSON.parse(readFileSync(FX_CACHE_PATH, "utf8"));
    if (Number.isFinite(c?.rate) && c.rate > 0 && Date.now() - c.at < 12 * 3600e3) { USD_CNY = c.rate; FX_ASOF = c.date || "缓存"; return; }
  } catch { /* no cache */ }
  try {
    const r = await fetch("https://open.er-api.com/v6/latest/USD", { signal: AbortSignal.timeout(6000) });
    const rate = Number((await r.json())?.rates?.CNY);
    if (Number.isFinite(rate) && rate > 0) {
      USD_CNY = rate; FX_ASOF = new Date().toISOString().slice(0, 10);
      try { writeFileSync(FX_CACHE_PATH, JSON.stringify({ rate, date: FX_ASOF, at: Date.now() })); } catch { /* best-effort */ }
      return;
    }
  } catch { /* offline */ }
  try {
    const c = JSON.parse(readFileSync(FX_CACHE_PATH, "utf8"));
    if (Number.isFinite(c?.rate) && c.rate > 0) { USD_CNY = c.rate; FX_ASOF = (c.date || "缓存") + "(旧)"; return; }
  } catch { /* nothing */ }
  FX_ASOF = "兜底值";
}

function statusText(accountId, q, rc) {
  const short = q ? q.shortPercent : "?";
  const weekly = q ? q.weeklyPercent : "?";
  const bal = q && q.credits && q.credits.hasCredits ? Number(q.credits.balance).toFixed(2) : "?";
  const shortReset = q && q.shortResetAt ? fmtT(q.shortResetAt * 1000) : "?";
  const weeklyReset = q && q.weeklyResetAt ? fmtT(q.weeklyResetAt * 1000) : "?";
  const n = rc && typeof rc.available_count === "number" ? rc.available_count : "?";
  const exp = rc && Array.isArray(rc.credits) && rc.credits.length ? rc.credits.map((c) => String(c.expires_at || "").slice(0, 10)).join(" / ") : "-";
  return [
    "账号: " + accountLabel(accountId),
    `5h 窗口: ${short}%（${shortReset} 重置）`,
    `周窗口: ${weekly}%（${weeklyReset} 重置）`,
    `Credits: ${fmtCredits(bal)}`,
    `重置卡: ${CARD_SYM} ${n} 张（到期 ${exp}）`,
  ].join("\n");
}

async function main() {
  if (!token()) { console.error("缺少 ~/.opencodex/admin-api-token"); process.exit(1); }
  const acctArg = args.includes("--account") ? args[args.indexOf("--account") + 1] : null;
  await refreshFx();

  if (!wantConsume) {
    const quotas = await getQuotas();
    const ids = acctArg ? [resolveAccountId(acctArg)] : Object.keys(quotas);
    const rows = [];
    for (const id of ids) {
      const q = quotas[id] || null;
      const rc = await getResetCredits(id).catch((e) => ({ error: e.message }));
      rows.push({ accountId: id, label: accountLabel(id), quota: q, resetCredits: rc });
    }
    if (asJson) log(JSON.stringify(rows.length === 1 ? rows[0] : rows, null, 2));
    else {
      log(rows.map((r) => `【${r.label}】\n` + statusText(r.accountId, r.quota, r.resetCredits)).join("\n\n"));
    }
    if (rows.some((r) => r.resetCredits && r.resetCredits.error)) { console.error("reset-credits 查询失败"); process.exit(1); }
    return;
  }
  if (!hasYes) { console.error("拒绝执行：消耗重置卡需显式 --consume --yes（不可逆操作）"); process.exit(2); }

  const accountId = resolveAccountId(acctArg);
  const q0 = (await getQuota(accountId)).q;
  const rc = await getResetCredits(accountId).catch((e) => ({ error: e.message }));
  const beforeCards = rc && typeof rc.available_count === "number" ? rc.available_count : null;
  if (beforeCards === 0) { console.error(`【${accountLabel(accountId)}】没有可用的重置卡，未执行。`); process.exit(3); }
  if (beforeCards == null) { console.error(`【${accountLabel(accountId)}】读取重置卡失败: ${rc && rc.error || "unknown"}`); process.exit(3); }

  const operationId = randomUUID();
  log(`正在消耗 1 张重置卡（${accountLabel(accountId)}，operationId=${operationId}）…`);
  const res = await consume(accountId, operationId);
  log("consume →", res.status, JSON.stringify(res.body));

  const ok = res.status === 200 && ["reset", "already_redeemed"].includes(res.body && res.body.code);
  await refresh();
  const after = await getQuota(accountId);
  const rc2 = await getResetCredits(after.accountId).catch(() => rc);
  syncState(after.q, accountId);

  const newCards = rc2 && typeof rc2.available_count === "number" ? rc2.available_count : "?";
  const q2 = after.q;
  const body = [
    ok ? "✅ 重置成功" : "⚠️ 结果待确认（" + ((res.body && (res.body.code || res.body.error)) || res.status) + "）",
    `5h 窗口: ${q2 ? q2.shortPercent : "?"}%（${q2 && q2.shortResetAt ? fmtT(q2.shortResetAt * 1000) : "?"} 重置）`,
    `周窗口: ${q2 ? q2.weeklyPercent : "?"}%`,
    `Credits: ${fmtCredits(q2 && q2.credits ? Number(q2.credits.balance) : null)}`,
    `重置卡: ${CARD_SYM} ${newCards} 张${beforeCards != null && newCards !== "?" ? "（本次 -" + (beforeCards - newCards) + "）" : ""}`,
  ].join("\n");

  if (asJson) log(JSON.stringify({ ok, consume: res, quota: q2, resetCredits: rc2 }, null, 2));
  else log("\n" + body);

  try {
    await notify({ header: { template: ok ? "blue" : "orange", title: { tag: "plain_text", content: accountTag(accountId) + (ok ? "🔄 Codex 额度已重置" : "⚠️ Codex 重置结果待确认") } }, elements: [{ tag: "markdown", content: `**${accountLabel(accountId)}**\n${body}` }] });
    log("已推送【通知】群");
  } catch (e) { log("[warn] 通知推送失败:", e.message); }

  process.exit(ok ? 0 : 1);
}

main().catch((e) => { console.error("FATAL", e); process.exit(1); });
