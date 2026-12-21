// 会议纪要模板库（2026-12-21）
// 来源（成熟方案，不自己拍脑袋）：
//  - standard: Meetily "Standard Meeting Notes"（Key Points / Decisions / Action Items: Owner|Task|Due）
//  - weekly:   Tingji「周会」模板 + petehuax meeting-minutes（讨论要点/结论分开、行动项四字段）
//  - review:   petehuax meeting-minutes「议题 → 讨论要点 + 结论」+ 遗留问题/待确认
//  - oneonone: Meetily「1:1」风格（进展 / 阻塞 / 需求 / 下一步）
// 每个模板：sections 决定 topics 的章节顺序与命名；prompt 给 LLM 的额外要求。

export const TEMPLATES = {
  standard: {
    label: '标准会议纪事',
    source: 'Meetily Standard Meeting Notes',
    sections: ['会议要点', '决议', '待办事项'],
    prompt: [
      '按 Standard Meeting Notes 结构：摘要 3 条以内；要点按主题聚类；决议写成结论句；',
      '待办必须给 Owner / Task / Due 三字段，并在 deliverable 写交付物（没有就写空字符串）。',
    ],
  },
  weekly: {
    label: '周会',
    source: 'Tingji 周会模板 + petehuax meeting-minutes',
    sections: ['本周进展', '问题与阻塞', '已定结论', '下周待办'],
    prompt: [
      '周会模板：每个议题必须 stage 为 背景/问题/讨论/结论/行动 之一；',
      '议题的 points 拆成「讨论要点：」与「结论：」两行（讨论要点写事实，结论写拍板结果，没拍板的写未决）；',
      '待办带 deliverable（交付物）。',
    ],
  },
  review: {
    label: '方案评审',
    source: 'petehuax meeting-minutes',
    sections: ['背景与目标', '方案要点', '争议与风险', '结论与待办'],
    prompt: [
      '评审模板：先写问题与目标，再写方案要点；争议单列；',
      '结论区分「已定」与「待确认」；待办四字段（任务/责任人/截止/交付物）。',
    ],
  },
  oneonone: {
    label: '1v1',
    source: 'Meetily 1:1',
    sections: ['进展', '阻塞', '需求与支持', '下一步'],
    prompt: ['1v1 模板：按进展/阻塞/需求/下一步四节；关注个人相关而非会议纪要体。'],
  },
};

export function pickTemplate(meetingType) {
  const t = String(meetingType || '').trim();
  if (/周会|周例会|weekly/i.test(t)) return { key: 'weekly', ...TEMPLATES.weekly };
  if (/评审|方案|review/i.test(t)) return { key: 'review', ...TEMPLATES.review };
  if (/1v1|一对一|one/i.test(t)) return { key: 'oneonone', ...TEMPLATES.oneonone };
  return { key: 'standard', ...TEMPLATES.standard };
}

export function templatePrompt(t) {
  return `\n\n【本次使用的会议纪要模板】${t.label}（来源：${t.source}）\n章节顺序：${t.sections.map((s, i) => `${i + 1}. ${s}`).join(' / ')}\n要求：\n${t.prompt.map((x) => `- ${x}`).join('\n')}`;
}
