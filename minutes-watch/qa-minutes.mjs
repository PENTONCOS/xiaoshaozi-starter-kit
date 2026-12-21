// qa-minutes.mjs —— MESA 风格 8 类错误验收（LLM 打分，人工复核）
// 用法: node qa-minutes.mjs <data.json> [--json]
// 误差类别来自 QMSum Mistake / MESA (COLING 2025 industry track)：omission/repetition/incoherence/
// coreference/hallucination/language/structure/irrelevance. 分值 0=无,1=轻,2=中,3=重。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { chat, extractJson } from './lib/llm.mjs';

const argv = process.argv.slice(2);
const dataPath = argv.find((a) => !a.startsWith('--'));
const asJson = argv.includes('--json');
if (!dataPath) { console.error('用法: node qa-minutes.mjs <data.json> [--json]'); process.exit(2); }

const abs = (p) => (p ? p.replace(/^~/, os.homedir()) : p);
const data = JSON.parse(fs.readFileSync(path.resolve(abs(dataPath)), 'utf8'));

function findTranscript(d) {
  const cands = [d.transcriptPath && abs(d.transcriptPath)].filter(Boolean);
  const base = path.basename(dataPath).replace(/\.data\.json$/, '');
  cands.push(path.join(path.dirname(path.resolve(abs(dataPath))), base + '.transcript.txt'));
  cands.push(path.join(path.dirname(path.resolve(abs(dataPath))), base + '.speakers.txt'));
  return cands.find((p) => p && fs.existsSync(p));
}

const tPath = findTranscript(data);
if (!tPath) { console.error('找不到逐字稿'); process.exit(2); }
const transcript = fs.readFileSync(tPath, 'utf8').slice(0, 60000);
const summary = JSON.stringify({
  title: data.title, tldr: data.tldr, decisions: data.decisions, actions: data.actions,
  topics: data.topics, risks: data.risks, undecided: data.undecided, analysis: data.analysis,
  caveat: data.caveat,
}, null, 1).slice(0, 30000);

const system = `你是会议纪要质量评审。依据 MESA / QMSum Mistake 的 8 类错误给纪要打分。
类别定义：
- omission 遗漏：逐字稿里明确谈成的决议/待办没写进纪要
- repetition 重复：同一结论/待办多处重复
- incoherence 不连贯：句子或段落逻辑断裂
- coreference 指代错：人名/代词/议题张冠李戴
- hallucination 幻觉：纪要里出现逐字稿没有的人名、数字、日期、承诺
- language 语言问题：错别字、病句、明显语音识别残留
- structure 结构问题：章节混乱、层级错
- irrelevance 无关：写了与会议无关的内容
只输出 JSON：{"scores":{"omission":0-3,...},"notes":{"omit":["..."],"halluc":["..."],"other":["..."]},"verdict":"pass|warn|fail"}`;

const user = `【纪要 JSON】\n${summary}\n\n【逐字稿（节选）】\n${transcript}`;

const r = await chat({ system, user, model: undefined, temperature: 0 });
let j;
try { j = extractJson(r.content); } catch (e) { console.error('解析失败:', r.content.slice(0, 300)); process.exit(1); }

if (asJson) { console.log(JSON.stringify(j, null, 2)); process.exit(0); }
const names = ['omission','repetition','incoherence','coreference','hallucination','language','structure','irrelevance'];
const s = j.scores || {};
const total = names.reduce((a, k) => a + (Number(s[k]) || 0), 0);
console.log(`QA ${path.basename(dataPath)}`);
console.log(`  scores: ${names.map((k) => `${k}=${s[k] ?? '-'}`).join(' ')}`);
console.log(`  total=${total}  verdict=${j.verdict || '-'}`);
for (const [k, v] of Object.entries(j.notes || {})) {
  if (Array.isArray(v) && v.length) console.log(`  ${k}: ${v.join(' | ')}`);
}
