// 把「结构化纪要 JSON」渲染成 Markdown 存档 + 飞书卡片，并可推送
// 用法:
//   node render-minutes.mjs <data.json>                # 只生成 .md
//   node render-minutes.mjs <data.json> --card         # 同时生成 .card.json
//   node render-minutes.mjs <data.json> --send <chat_id>  # 生成并推送卡片
//   node render-minutes.mjs <data.json> --no-archive   # 不归档（默认归档）
// 归档行为：渲染完成后自动调用 archive.mjs，把该会议全部产物移进
//          ~/sisyphus-output/meetings/archive/YYYY-MM/<YYYYMMDD-slug>/ 并重建 INDEX.md
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import { toMarkdown, toCard, toCards } from './lib/render.mjs';
import { sendApp } from './lib/config.mjs';
import { tenantToken, http } from './lib/feishu.mjs';

const here = path.dirname(new URL(import.meta.url).pathname);

const [dataPath, ...rest] = process.argv.slice(2);
if (!dataPath) {
  console.error('用法: node render-minutes.mjs <data.json> [--card] [--send <chat_id>]');
  process.exit(1);
}
const doCard = rest.includes('--card') || rest.includes('--send');
const doArchive = !rest.includes('--no-archive');
const sendIdx = rest.indexOf('--send');
const chatId = sendIdx >= 0 ? rest[sendIdx + 1] : null;

// 纪要保真门禁（2026-10-28 定案）：决议必须能回原文，不通过则阻止发卡
if (chatId && !rest.includes('--force')) {
  const gates = [
    ['verify-minutes.mjs', '纪要保真（写错检查）', '给决议补时间戳，或按逐字稿原话改写决议句'],
    ['scan-decisions.mjs', '反向覆盖（写漏检查）', '把漏掉的写成决议，或加进 ignoredDecisions 并写明为什么不是决议'],
  ];
  for (const [script, label, fix] of gates) {
    try {
      execFileSync(process.execPath, [path.join(here, script), dataPath], { stdio: 'inherit' });
    } catch {
      console.error(`\n✗ ${label} 未通过 → 已阻止发送`);
      console.error(`  修：${fix}`);
      console.error('  确认无碍仍要发：加 --force');
      process.exit(1);
    }
  }
  // 可选 QA 门（MESA 8 类错误）：--qa 或 QA_MINUTES=1 时启用；warn 不拦，fail 拦。
  if (rest.includes('--qa') || process.env.QA_MINUTES === '1') {
    try {
      const out = execFileSync(process.execPath, [path.join(here, 'qa-minutes.mjs'), dataPath], { encoding: 'utf8' });
      console.log(out.trim());
      if (/verdict=fail/.test(out)) {
        console.error('\n✗ QA 判定 fail → 已阻止发送（加 --force 可跳过）');
        process.exit(1);
      }
    } catch (e) {
      console.error('QA 脚本出错:', e.message);
      process.exit(1);
    }
  }
}

const m = JSON.parse(fs.readFileSync(dataPath, 'utf8'));
const dir = path.dirname(path.resolve(dataPath));
const base = path.basename(dataPath).replace(/\.json$/, '');

const mdPath = path.join(dir, `${base}.md`);
fs.writeFileSync(mdPath, toMarkdown(m), 'utf8');
console.log('markdown:', mdPath, fs.statSync(mdPath).size, 'bytes');

const split = rest.includes('--split');
const bundle = doCard ? (split ? toCards(m) : { cards: [toCard(m)], counts: [] }) : null;
const card = bundle ? bundle.cards[0] : null;
if (card) {
  const cardPath = path.join(dir, `${base}.card.json`);
  fs.writeFileSync(cardPath, JSON.stringify(card, null, 2), 'utf8');
  console.log('card:', cardPath, fs.statSync(cardPath).size, 'bytes');
}

let sent = true;
if (card && chatId) {
  const app = sendApp();
  const token = await tenantToken(app);
  const { status, json } = await http('POST', '/im/v1/messages', {
    token,
    query: { receive_id_type: 'chat_id' },
    body: { receive_id: chatId, msg_type: 'interactive', content: JSON.stringify(card) },
  });
  console.log('send:', status, 'code', json.code, json.msg || '');
  if (json.code !== 0) {
    console.error('第一步失败，退回纯文本版重发：', JSON.stringify(json).slice(0, 300));
    const fallback = toCard(m, { simple: true });
    const r2 = await http('POST', '/im/v1/messages', {
      token, query: { receive_id_type: 'chat_id' },
      body: { receive_id: chatId, msg_type: 'interactive', content: JSON.stringify(fallback) },
    });
    console.log('fallback send:', r2.status, 'code', r2.json.code, r2.json.msg || '');
    if (r2.json.code !== 0) { sent = false; } else { console.log('message_id:', r2.json.data?.message_id); }
  } else {
    console.log('message_id:', json.data?.message_id);
    // 第二张卡（详情）
    if (bundle && bundle.cards.length > 1) {
      for (const c2 of bundle.cards.slice(1)) {
        const r3 = await http('POST', '/im/v1/messages', {
          token, query: { receive_id_type: 'chat_id' },
          body: { receive_id: chatId, msg_type: 'interactive', content: JSON.stringify(c2) },
        });
        console.log('card2 send:', r3.status, 'code', r3.json.code, '| message_id:', r3.json.data?.message_id);
      }
    }
  }
}

// ---------------------------------------------------------------- archive
// 归档无条件执行（只在推送失败时跳过）：即使推送失败，本地产物也不会丢
if (doArchive && sent) {
  const m2 = base.match(/^(\d{8})-(.+?)(\.data)?$/);
  const slug = m2 ? `${m2[1]}-${m2[2]}` : base;
  try {
    const out = execFileSync(process.execPath, [path.join(here, 'archive.mjs'), slug], {
      encoding: 'utf8',
      cwd: here,
    });
    process.stdout.write(out);
  } catch (e) {
    console.error('[archive] 失败，产物保留在原位：', e.message);
  }
  // 声纹自动入库判定（2026-12-23 固化，standing requirement 2026-11-19）
  // 门槛全过用 --apply 自动登记；不过只打印，不阻断发送。
  try {
    const out2 = execFileSync(path.join(os.homedir(), '.local/venvs/sv/bin/python'), [path.join(here, 'auto-enroll-gate.py'), slug, '--apply'], {
      encoding: 'utf8', cwd: here,
    });
    console.log(out2.trim());
  } catch (e) {
    // gate 返回 rc=1 且带 FAIL 表时，把 stdout 打出来（execFileSync 的 error 里带 stdout）
    const so = (e.stdout ? String(e.stdout) : '').trim();
    if (so) console.log(so);
    console.log('[voiceprint gate] ' + (so ? '门槛未过（不入库，不影响交付）' : '出错（不影响交付）: ' + String(e.message || e).slice(0, 200)));
  }
}

if (!sent) process.exit(2);
