# n8n AI Automation – two production-style workflows

Two end-to-end n8n workflows that solve real back-office problems for US/UK small businesses.
Both pair deterministic business logic (validation, policy engines, retrieval, guardrails) with an LLM
used only where language understanding is actually needed.

| # | Workflow | Nodes | Problem it solves |
|---|----------|-------|-------------------|
| 1 | [AP Invoice Guardian](workflows/01-ap-invoice-guardian.json) | 31 | Invoices land in an inbox, get typed into a spreadsheet by hand, duplicates get paid twice, and "our bank details changed" fraud slips through. |
| 2 | [Support Desk Copilot](workflows/02-support-desk-copilot.json) | 54 | A small e-commerce store answers every "where is my order / can I return this" e-mail by hand, and AI auto-replies that hallucinate refunds are a liability. |

## 1 · AP Invoice Guardian
`Gmail → attachment extraction → Gemini structured extraction → validation → duplicate/anomaly checks → decision engine → (auto-approve | human approval by e-mail | reject) → ledger + payment schedule → daily AI digest`

* **Extraction** – PDF/image invoices become typed JSON via a schema-constrained Gemini call (retry + error branch alerts finance if the AI step fails).
* **Validation without AI** – line items → subtotal → tax → total arithmetic, tax-rate sanity, date logic, currency whitelist, low-confidence flag.
* **Fraud & duplicates** – exact duplicates (vendor+invoice no.), *near*-duplicates (same vendor + amount, new invoice number), amount vs vendor history (2.5× average), and the classic "bank details changed" business-email-compromise signal.
* **Decision engine** – risk score → auto-approve small clean invoices, ask a human via Gmail *Approve / Reject* buttons (workflow pauses until clicked), or reject.
* **Output** – ledger row, payment date (2 days before due, never on weekends), early-payment discount detection (`2/10 net 30`), processing receipt, and a daily AI-written briefing.

## 2 · Support Desk Copilot
`Web form → ticket → PII redaction → AI triage → route (order | refund | knowledge | human) → evidence gathering → grounded draft → guardrails → (auto-send | human review + SLA timer) → log → CSAT`  +  `weekly KPI briefing`

* **Privacy by design** – cards, SSNs, UK NI numbers, phones and e-mails are redacted *before* any text reaches the LLM.
* **Prompt-injection aware** – customer text is treated as data; injection attempts are flagged and blocked.
* **Order lookup with identity check** – order details are only used if the sender's e-mail matches the order.
* **Refund policy engine** – deterministic rules (return window, value limit, damage claims need review). The AI can't invent a refund.
* **Retrieval** – BM25 ranking over a knowledge-base sheet; the model may answer only from retrieved articles.
* **Hallucination guardrails** – a reply auto-sends only if confidence ≥ threshold, every quoted amount and link exists in the source data, no forbidden refund promise, calm customer, no legal threat.
* **Human in the loop** – otherwise an agent gets an e-mail with the AI draft and one-click *Send / I'll handle it*, while a separate **SLA monitor** (runs every 5 minutes) alerts the manager if an escalated ticket stays unanswered.
* **Reporting** – CSAT follow-up and a Monday KPI briefing (auto-resolution rate, escalation reasons, SLA breaches).

## Setup (≈10 minutes)
1. Import both JSON files into n8n (`Workflows → Import from file`).
2. Create three credentials once: **Gmail OAuth2**, **Google Sheets OAuth2**, **Google Gemini (PaLM) API key**.
3. Create a Google Sheet and import the CSVs from [`sample-data/`](sample-data):
   * Workflow 1 – tab `Ledger` (header row only: `ledger-header.csv`)
   * Workflow 2 – tabs `Orders`, `KnowledgeBase`, `Tickets` (`orders.csv`, `knowledgebase.csv`, `tickets-header.csv`)
4. Open each workflow's **Config** node and set `sheetId` and the e-mail addresses. That is the only configuration.

No secrets are stored in the workflow files.

## Repo layout
```
workflows/      importable n8n workflow JSON
sample-data/    CSVs for the Google Sheet
generator/      script that builds the workflow JSON (node build.js)
```
