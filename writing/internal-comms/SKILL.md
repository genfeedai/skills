---
name: internal-comms
description: 'Draft internal communications in structured formats: status reports, 3P updates, leadership updates, newsletters, FAQs, incident reports, and project updates. Triggers on internal updates, company newsletters, FAQ responses, and incident comms.'
license: MIT
metadata:
  author: genfeedai
  version: 1.0.0
  source: https://github.com/anthropics/skills/blob/main/skills/internal-comms/SKILL.md
  upstream_repo: anthropics/skills
  upstream_ref: main
  upstream_commit: ef740771ac90
  last_synced: '2026-06-12'
  license: MIT
  short-description: "Draft structured internal communications for teams and leaders"
  cover: "https://cdn.genfeed.ai/assets/cards/skills/writing.webp"
  tags: communications, writing, internal-comms, status-updates, updates
  outputs: text
  triggers: "write a status update; draft internal comms; 3P update; leadership update; company newsletter; incident report; project update; FAQ response; weekly team update; internal announcement"
---
## When to use this skill

To write internal communications, use this skill for:

- 3P updates (Progress, Plans, Problems)
- Company newsletters
- FAQ responses
- Status reports
- Leadership updates
- Project updates
- Incident reports

## How to use this skill

To write any internal communication:

1. **Identify the communication type** from the request
2. **Load the appropriate guideline file** from the `examples/` directory:
   - `examples/3p-updates.md` - For Progress/Plans/Problems team updates
   - `examples/company-newsletter.md` - For company-wide newsletters
   - `examples/faq-answers.md` - For answering frequently asked questions
   - `examples/general-comms.md` - For anything else that doesn't explicitly match one of the above
3. **Follow the specific instructions** in that file for formatting, tone, and content gathering

If the communication type doesn't match any existing guideline, ask for clarification or more context about the desired format.

## Keywords

3P updates, company newsletter, company comms, weekly update, faqs, common questions, updates, internal comms
