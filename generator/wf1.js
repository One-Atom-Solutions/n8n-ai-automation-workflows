// Workflow 1 - AP Invoice Guardian
// Accounts-payable automation for US/UK small businesses: invoices arrive by email,
// get extracted, fraud/error-checked, routed for approval, logged and scheduled for payment.
const { Flow, SNIPPETS, local } = require('./lib');

const f = new Flow('AP Invoice Guardian - invoice intake, fraud checks & approval');
const GEM = SNIPPETS.gemini;
const ESC = SNIPPETS.esc;

// ───────────────────────── Triggers & config ─────────────────────────
f.node(
  'Gmail Trigger – New invoice email',
  'n8n-nodes-base.gmailTrigger',
  1.2,
  {
    event: 'messageReceived',
    pollTimes: { item: [{ mode: 'everyMinute' }] },
    simple: false,
    filters: { q: 'has:attachment (filename:pdf OR filename:png OR filename:jpg OR filename:jpeg)' },
    options: { downloadAttachments: true },
  },
  { x: 0, y: 1, cred: require('./lib').cred.gmail() }
);

f.code(
  'Extract invoice attachments',
  async function () {
    // Pull every PDF / image attachment out of the incoming emails (one item per file).
    const out = [];
    const items = $input.all();
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const bin = it.binary || {};
      for (const key of Object.keys(bin)) {
        const b = bin[key];
        const mt = String(b.mimeType || '').toLowerCase();
        if (!(mt.includes('pdf') || mt.startsWith('image/'))) continue;
        const buf = await this.helpers.getBinaryDataBuffer(i, key);
        const from = it.json.from && it.json.from.value && it.json.from.value[0];
        out.push({
          json: {
            messageId: it.json.id,
            from: from ? from.address : String((it.json.from && it.json.from.text) || ''),
            fromName: from ? from.name : '',
            subject: it.json.subject || '',
            receivedAt: it.json.date || new Date().toISOString(),
            fileName: b.fileName || key,
            mimeType: mt.includes('pdf') ? 'application/pdf' : mt,
            sizeKb: Math.round(buf.length / 1024),
            file_b64: buf.toString('base64'),
          },
        });
      }
    }
    if (!out.length) return [{ json: { noAttachment: true } }];
    return out;
  },
  { x: 1, y: 1 }
);

f.ifx('Invoice file found?', '!$json.noAttachment', { x: 2, y: 1 });
f.node('Skip – no invoice file', 'n8n-nodes-base.noOp', 1, {}, { x: 3, y: 0 });

f.set(
  'Config',
  {
    sheetId: local.apSheetId || 'PASTE_GOOGLE_SHEET_ID_HERE',
    ledgerTab: 'Ledger',
    approverEmail: local.mainEmail || 'approver@example.com',
    financeEmail: local.mainEmail || 'finance@example.com',
    geminiModel: 'gemini-3.5-flash-lite',
    autoApproveLimit: 1000,
    tolerance: 0.02,
    dupWindowDays: 120,
    payDaysBeforeDue: 2,
  },
  { x: 3, y: 1 }
);

f.ifx('Digest run?', '$json.messageId === undefined', { x: 4, y: 1 });

// ───────────────────────── Extraction ─────────────────────────
f.code(
  'Build Gemini extraction request',
  async function () {
    const j = $json;
    const prompt =
      'You are an accounts-payable data-extraction engine for a US/UK finance team. ' +
      'Read the attached invoice and return ONLY the JSON that matches the schema. ' +
      'Use null for fields that are not present. Dates must be ISO (YYYY-MM-DD). Amounts are plain numbers without currency symbols. ' +
      'Set states_bank_details_changed to true ONLY if the document says bank/payment details have changed, moved or been updated. ' +
      'confidence is your 0-1 certainty that the extraction is correct.';
    const num = { type: 'NUMBER', nullable: true };
    const str = { type: 'STRING', nullable: true };
    const payload = {
      contents: [{ role: 'user', parts: [{ text: prompt }, { inlineData: { mimeType: j.mimeType, data: j.file_b64 } }] }],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            vendor_name: str, invoice_number: str, po_number: str, invoice_date: str, due_date: str,
            currency: { type: 'STRING', nullable: true, description: 'ISO 4217 code such as USD, GBP, EUR' },
            subtotal: num, tax_amount: num, total: num, payment_terms: str,
            line_items: {
              type: 'ARRAY',
              items: { type: 'OBJECT', properties: { description: str, quantity: num, unit_price: num, amount: num } },
            },
            states_bank_details_changed: { type: 'BOOLEAN' },
            confidence: { type: 'NUMBER' },
          },
          required: ['vendor_name', 'invoice_number', 'total', 'currency', 'states_bank_details_changed', 'confidence'],
        },
      },
    };
    const rest = Object.assign({}, j);
    delete rest.file_b64; // keep memory small: the file is only needed for the AI call
    return { json: Object.assign(rest, { payload }) };
  },
  { x: 5, y: 0, each: true }
);

f.gemini('Gemini – extract invoice fields', { x: 6, y: 0 });
f.gmailSend(
  'Gmail – extraction failed alert',
  "={{ $('Config').first().json.financeEmail }}",
  '=⚠️ Invoice could not be read automatically',
  "={{ '<p>The AI extraction step failed for an invoice email. Please process it manually.</p><p><b>Error:</b> ' + ($json.error && $json.error.message ? $json.error.message : 'unknown') + '</p>' }}",
  { x: 7, y: -1 }
);

// ───────────────────────── Validation ─────────────────────────
f.code(
  'Parse & validate invoice',
  async function () {
    const cfg = $('Config').first().json;
    const src = $('Build Gemini extraction request').all();
    const out = [];
    const num = (v) => { const n = parseFloat(v); return isNaN(n) ? null : n; };
    const today = new Date(); today.setHours(0, 0, 0, 0);
    $input.all().forEach((it, i) => {
      const idx = it.pairedItem && it.pairedItem.item !== undefined ? it.pairedItem.item : i;
      const s = (src[idx] || src[0]).json;
      const d = geminiJson(it.json) || {};
      const lines = Array.isArray(d.line_items) ? d.line_items : [];
      const subtotal = num(d.subtotal), tax = num(d.tax_amount) || 0, total = num(d.total);
      const sumLines = lines.reduce((a, l) => a + (num(l.amount) || 0), 0);
      const flags = [], critical = [];
      if (!d.vendor_name) critical.push('Vendor name could not be read');
      if (total === null) critical.push('Invoice total could not be read');
      if (!d.invoice_number) flags.push('No invoice number found');
      if (!['USD', 'GBP', 'EUR', 'CAD', 'AUD'].includes(String(d.currency || '').toUpperCase())) flags.push('Unusual or missing currency');
      if (lines.length && subtotal !== null && Math.abs(sumLines - subtotal) > cfg.tolerance)
        flags.push('Line items add up to ' + sumLines.toFixed(2) + ' but subtotal says ' + subtotal.toFixed(2));
      if (subtotal !== null && total !== null && Math.abs(subtotal + tax - total) > cfg.tolerance)
        flags.push('Subtotal + tax (' + (subtotal + tax).toFixed(2) + ') does not equal total (' + total.toFixed(2) + ')');
      if (subtotal && tax / subtotal > 0.25) flags.push('Tax rate of ' + ((tax / subtotal) * 100).toFixed(1) + '% looks too high');
      const inv = d.invoice_date ? new Date(d.invoice_date) : null;
      const due = d.due_date ? new Date(d.due_date) : null;
      if (inv && due && due < inv) flags.push('Due date is before the invoice date');
      if (inv && inv > new Date(today.getTime() + 2 * 86400000)) flags.push('Invoice is dated in the future');
      if (due && due < today) flags.push('Invoice is already overdue');
      if ((d.confidence || 0) < 0.7) flags.push('Low AI extraction confidence (' + Math.round((d.confidence || 0) * 100) + '%)');
      const key = (String(d.vendor_name || '') + '|' + String(d.invoice_number || '')).toLowerCase().replace(/[^a-z0-9|]/g, '');
      out.push({
        json: Object.assign({}, s, {
          vendor: d.vendor_name || '', invoiceNumber: d.invoice_number || '', poNumber: d.po_number || '',
          invoiceDate: d.invoice_date || '', dueDate: d.due_date || '', currency: String(d.currency || '').toUpperCase(),
          subtotal, tax, total, paymentTerms: d.payment_terms || '', lineItems: lines, lineItemCount: lines.length,
          bankDetailsChanged: d.states_bank_details_changed === true, confidence: d.confidence || 0,
          invoiceKey: key, flags, critical,
        }),
      });
    });
    return out;
  },
  { x: 8, y: 0, pre: [GEM] }
);

f.sheetsRead('Read ledger', "={{ $('Config').first().json.ledgerTab }}", null, { x: 9, y: 0, executeOnce: true, alwaysOutputData: true });

f.code(
  'Duplicate, vendor & anomaly check',
  async function () {
    const cfg = $('Config').first().json;
    const invoices = $('Parse & validate invoice').all();
    const ledger = $input.all().map((i) => i.json).filter((r) => r.invoice_key);
    const dayDiff = (a, b) => Math.abs((new Date(a) - new Date(b)) / 86400000);
    const byVendor = {};
    ledger.forEach((r) => { (byVendor[r.vendor] = byVendor[r.vendor] || []).push(r); });
    return invoices.map((it) => {
      const j = it.json;
      const flags = j.flags.slice();
      const exact = ledger.find((r) => r.invoice_key === j.invoiceKey);
      const near = ledger.find(
        (r) => r.vendor === j.vendor && r.invoice_key !== j.invoiceKey && Math.abs(parseFloat(r.total) - j.total) < 0.005 &&
          (!r.invoice_date || !j.invoiceDate || dayDiff(r.invoice_date, j.invoiceDate) <= cfg.dupWindowDays)
      );
      const hist = byVendor[j.vendor] || [];
      const avg = hist.length ? hist.reduce((a, r) => a + (parseFloat(r.total) || 0), 0) / hist.length : 0;
      if (near) flags.push('Same vendor and amount as invoice ' + near.invoice_number + ' (possible duplicate with new number)');
      if (hist.length >= 2 && j.total > avg * 2.5) flags.push('Amount is ' + (j.total / avg).toFixed(1) + 'x this vendor\'s average');
      return {
        json: Object.assign({}, j, { flags, duplicate: !!exact, possibleDuplicate: !!near, newVendor: hist.length === 0, vendorHistoryCount: hist.length, vendorAvg: Math.round(avg * 100) / 100 }),
      };
    });
  },
  { x: 10, y: 0 }
);

f.code(
  'Decision engine',
  async function () {
    const cfg = $('Config').first().json;
    const j = $json;
    const reasons = [];
    let decision = 'AUTO', risk = 0;
    if (j.duplicate) {
      decision = 'REJECT'; risk = 100; reasons.push('Exact duplicate of an invoice already in the ledger');
    } else if (j.critical.length) {
      decision = 'REJECT'; risk = 90; j.critical.forEach((c) => reasons.push(c));
    } else {
      if (j.bankDetailsChanged) { risk += 50; reasons.push('Invoice says bank details changed - verify by phone with a known contact before paying (common fraud pattern)'); }
      if (j.possibleDuplicate) risk += 30;
      if (j.newVendor) { risk += 15; reasons.push('First invoice from this vendor'); }
      j.flags.forEach((x) => { risk += 10; reasons.push(x); });
      if (j.total > cfg.autoApproveLimit) { risk += 10; reasons.push('Above the ' + j.currency + ' ' + cfg.autoApproveLimit + ' auto-approve limit'); }
      if (reasons.length) decision = 'APPROVAL';
    }
    return { json: Object.assign({}, j, { decision, riskScore: Math.min(100, risk), reasons }) };
  },
  { x: 11, y: 0, each: true }
);

f.switchx(
  'Route by decision',
  [
    ['Auto-approve', "$json.decision === 'AUTO'"],
    ['Needs approval', "$json.decision === 'APPROVAL'"],
    ['Reject', "$json.decision === 'REJECT'"],
  ],
  { x: 12, y: 0 }
);

// ───────────────────────── Branch: auto-approve ─────────────────────────
f.set('Status: AUTO_APPROVED', { status: 'AUTO_APPROVED', approvedBy: 'policy-engine' }, { x: 13, y: -1 });

// ───────────────────────── Branch: human approval ─────────────────────────
f.code(
  'Build approval email',
  async function () {
    const j = $json;
    const rows = (j.lineItems || []).slice(0, 8).map((l) => '<tr><td>' + esc(l.description) + '</td><td align="right">' + esc(l.quantity) + '</td><td align="right">' + money(l.amount) + '</td></tr>').join('');
    const reasons = j.reasons.map((r) => '<li>' + esc(r) + '</li>').join('');
    const color = j.riskScore >= 50 ? '#b42318' : j.riskScore >= 25 ? '#b54708' : '#067647';
    const html =
      '<div style="font-family:Arial,sans-serif;max-width:620px">' +
      '<h2 style="margin:0 0 4px">Invoice approval needed</h2>' +
      '<p style="margin:0 0 12px;color:#555">' + esc(j.vendor) + ' &middot; #' + esc(j.invoiceNumber) + '</p>' +
      '<p style="font-size:26px;margin:8px 0"><b>' + money(j.total, j.currency) + '</b> <span style="font-size:14px;color:#555">due ' + esc(j.dueDate || 'n/a') + '</span></p>' +
      '<p style="color:' + color + '"><b>Risk score: ' + j.riskScore + '/100</b></p>' +
      '<p><b>Why a human is needed:</b></p><ul>' + reasons + '</ul>' +
      (rows ? '<table width="100%" cellpadding="4" style="border-top:1px solid #ddd;border-collapse:collapse"><tr><th align="left">Item</th><th align="right">Qty</th><th align="right">Amount</th></tr>' + rows + '</table>' : '') +
      '<p style="color:#777;font-size:12px">File: ' + esc(j.fileName) + ' &middot; From: ' + esc(j.from) + ' &middot; AI confidence ' + Math.round(j.confidence * 100) + '%</p></div>';
    return { json: Object.assign({}, j, { approvalHtml: html }) };
  },
  { x: 13, y: 0, each: true, pre: [ESC] }
);

f.gmailAsk(
  'Gmail – request approval (waits)',
  "={{ $('Config').first().json.approverEmail }}",
  "={{ 'Approval needed: ' + $json.vendor + ' – ' + $json.currency + ' ' + $json.total + ' (risk ' + $json.riskScore + ')' }}",
  '={{ $json.approvalHtml }}',
  '✅ Approve for payment',
  '❌ Reject invoice',
  { x: 14, y: 0 }
);

f.code(
  'Attach approval decision',
  async function () {
    const cfg = $('Config').first().json;
    const inv = $('Build approval email').all();
    return $input.all().map((it, i) => {
      const j = (inv[$runIndex + i] || inv[0]).json; // one run per loop iteration
      const ok = !!(it.json.data && it.json.data.approved === true);
      return { json: Object.assign({}, j, { status: ok ? 'APPROVED_BY_MANAGER' : 'REJECTED_BY_MANAGER', approvedBy: ok ? cfg.approverEmail : '' }) };
    });
  },
  { x: 15, y: 0 }
);

// ───────────────────────── Branch: reject ─────────────────────────
f.set('Status: REJECTED_POLICY', { status: 'REJECTED_POLICY', approvedBy: '' }, { x: 13, y: 1 });
f.gmailSend(
  'Gmail – rejection notice',
  "={{ $('Config').first().json.financeEmail }}",
  "={{ '🚫 Invoice rejected automatically: ' + ($json.vendor || 'unknown vendor') + ' #' + $json.invoiceNumber }}",
  "={{ '<p>This invoice was blocked by policy and was <b>not</b> queued for payment.</p><ul><li>' + $json.reasons.join('</li><li>') + '</li></ul><p>File: ' + $json.fileName + '</p>' }}",
  { x: 14, y: 2 }
);

// ───────────────────────── Ledger + payment plan ─────────────────────────
f.code(
  'Build ledger row & payment plan',
  async function () {
    const cfg = $('Config').first().json;
    const j = $json;
    const approved = ['AUTO_APPROVED', 'APPROVED_BY_MANAGER'].includes(j.status);
    let pay = '', saving = '';
    if (approved) {
      const today = new Date(); today.setHours(0, 0, 0, 0);
      let d = j.dueDate ? new Date(j.dueDate) : new Date(today.getTime() + 14 * 86400000);
      d = new Date(d.getTime() - cfg.payDaysBeforeDue * 86400000);
      if (d < today) d = today;
      while (d.getDay() === 0 || d.getDay() === 6) d = new Date(d.getTime() - 86400000); // never pay on a weekend
      if (d < today) d = new Date(today.getTime() + ((8 - today.getDay()) % 7 || 1) * 86400000);
      pay = d.toISOString().slice(0, 10);
      const m = String(j.paymentTerms || '').match(/(\d+(?:\.\d+)?)\s*\/\s*(\d+)/); // e.g. "2/10 net 30"
      if (m && j.total) saving = (j.total * parseFloat(m[1]) / 100).toFixed(2);
    }
    return {
      json: {
        processed_at: new Date().toISOString(), invoice_key: j.invoiceKey, vendor: j.vendor, invoice_number: j.invoiceNumber,
        po_number: j.poNumber, invoice_date: j.invoiceDate, due_date: j.dueDate, currency: j.currency, subtotal: j.subtotal,
        tax: j.tax, total: j.total, status: j.status, risk_score: j.riskScore, flags: (j.reasons || []).join(' | '),
        approved_by: j.approvedBy, scheduled_payment_date: pay, early_pay_saving: saving, source_email: j.from, file_name: j.fileName,
      },
    };
  },
  { x: 16, y: 0, each: true }
);

const ledgerCols = ['processed_at', 'invoice_key', 'vendor', 'invoice_number', 'po_number', 'invoice_date', 'due_date', 'currency', 'subtotal', 'tax', 'total', 'status', 'risk_score', 'flags', 'approved_by', 'scheduled_payment_date', 'early_pay_saving', 'source_email', 'file_name'];
f.sheetsWrite('Append to ledger', "={{ $('Config').first().json.ledgerTab }}", Object.fromEntries(ledgerCols.map((c) => [c, `={{ $json.${c} }}`])), null, { x: 17, y: 0 });

f.gmailSend(
  'Gmail – processing receipt',
  "={{ $('Config').first().json.financeEmail }}",
  "={{ '[' + $json.status + '] ' + $json.vendor + ' #' + $json.invoice_number + ' – ' + $json.currency + ' ' + $json.total }}",
  "={{ '<p><b>Status:</b> ' + $json.status + '<br><b>Scheduled payment:</b> ' + ($json.scheduled_payment_date || 'not scheduled') + '<br><b>Early-pay saving:</b> ' + ($json.early_pay_saving || 'none') + '<br><b>Risk score:</b> ' + $json.risk_score + '</p>' }}",
  { x: 17, y: 1 }
);

// ───────────────────────── Daily AP digest ─────────────────────────
f.node(
  'Schedule – daily AP digest',
  'n8n-nodes-base.scheduleTrigger',
  1.2,
  { rule: { interval: [{ field: 'days', triggerAtHour: 17 }] } },
  { x: 0, y: 4 }
);
f.sheetsRead('Read ledger (digest)', "={{ $('Config').first().json.ledgerTab }}", null, { x: 5, y: 4, alwaysOutputData: true });

f.code(
  'Compute AP metrics',
  async function () {
    const rows = $input.all().map((i) => i.json).filter((r) => r.invoice_key);
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const inDays = (d) => (new Date(d) - today) / 86400000;
    const sum = (arr) => arr.reduce((a, r) => a + (parseFloat(r.total) || 0), 0);
    const approved = rows.filter((r) => ['AUTO_APPROVED', 'APPROVED_BY_MANAGER'].includes(r.status));
    const rejected = rows.filter((r) => String(r.status).startsWith('REJECTED'));
    const dupBlocked = rejected.filter((r) => /duplicate/i.test(r.flags || ''));
    const dueSoon = approved.filter((r) => r.scheduled_payment_date && inDays(r.scheduled_payment_date) >= 0 && inDays(r.scheduled_payment_date) <= 7);
    const overdue = approved.filter((r) => r.due_date && inDays(r.due_date) < 0);
    const vendors = {};
    approved.forEach((r) => { vendors[r.vendor] = (vendors[r.vendor] || 0) + (parseFloat(r.total) || 0); });
    const top = Object.entries(vendors).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([vendor, total]) => ({ vendor, total: Math.round(total * 100) / 100 }));
    const high = rows.filter((r) => parseFloat(r.risk_score) >= 50);
    const savings = approved.reduce((a, r) => a + (parseFloat(r.early_pay_saving) || 0), 0);
    return [{
      json: {
        asOf: today.toISOString().slice(0, 10), invoicesTotal: rows.length, approvedCount: approved.length, approvedValue: Math.round(sum(approved) * 100) / 100,
        rejectedCount: rejected.length, duplicateValueBlocked: Math.round(sum(dupBlocked) * 100) / 100, highRiskCount: high.length,
        dueSoon: dueSoon.map((r) => ({ vendor: r.vendor, invoice: r.invoice_number, total: r.total, currency: r.currency, payOn: r.scheduled_payment_date })),
        overdueCount: overdue.length, topVendors: top, earlyPaySavingsAvailable: Math.round(savings * 100) / 100,
      },
    }];
  },
  { x: 6, y: 4 }
);

f.code(
  'Build digest prompt',
  async function () {
    const m = $json;
    const prompt =
      'You are the finance controller writing a 5-sentence end-of-day accounts-payable briefing for a small business owner in the US/UK. ' +
      'Be factual, plain English, no fluff. Mention anything that needs action (high-risk invoices, upcoming payments, blocked duplicates, savings). ' +
      'Do not invent numbers: use only this data.\n\nDATA:\n' + JSON.stringify(m);
    return { json: Object.assign({}, m, { payload: { contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { temperature: 0.4 } } }) };
  },
  { x: 7, y: 4, each: true }
);
f.gemini('Gemini – digest narrative', { x: 8, y: 4 });

f.code(
  'Format digest email',
  async function () {
    const m = $('Build digest prompt').first().json;
    const narrative = geminiRaw($json) || 'AI summary unavailable - figures below are still accurate.';
    const dueRows = m.dueSoon.map((r) => '<tr><td>' + esc(r.vendor) + '</td><td>#' + esc(r.invoice) + '</td><td align="right">' + money(r.total, r.currency) + '</td><td>' + esc(r.payOn) + '</td></tr>').join('') || '<tr><td colspan="4">Nothing scheduled in the next 7 days</td></tr>';
    const top = m.topVendors.map((v) => '<li>' + esc(v.vendor) + ' – ' + money(v.total) + '</li>').join('');
    const html =
      '<div style="font-family:Arial,sans-serif;max-width:640px"><h2>AP daily digest – ' + esc(m.asOf) + '</h2>' +
      '<p style="line-height:1.5">' + esc(narrative).replace(/\n/g, '<br>') + '</p>' +
      '<table cellpadding="6" style="background:#f6f7f9;border-radius:8px;width:100%"><tr>' +
      '<td><b>' + m.invoicesTotal + '</b><br>processed</td><td><b>' + money(m.approvedValue) + '</b><br>approved value</td>' +
      '<td><b>' + m.rejectedCount + '</b><br>rejected</td><td><b>' + money(m.duplicateValueBlocked) + '</b><br>duplicates blocked</td></tr></table>' +
      '<h3>Payments due in 7 days</h3><table width="100%" cellpadding="4"><tr><th align="left">Vendor</th><th align="left">Invoice</th><th align="right">Amount</th><th align="left">Pay on</th></tr>' + dueRows + '</table>' +
      (top ? '<h3>Top vendors by approved spend</h3><ul>' + top + '</ul>' : '') + '</div>';
    return { json: { html, subject: 'AP digest ' + m.asOf + ' – ' + m.approvedCount + ' approved, ' + m.rejectedCount + ' rejected' } };
  },
  { x: 9, y: 4, each: true, pre: [GEM, ESC] }
);
f.gmailSend('Gmail – send digest', "={{ $('Config').first().json.financeEmail }}", '={{ $json.subject }}', '={{ $json.html }}', { x: 10, y: 4 });

// ───────────────────────── Wiring ─────────────────────────
f.chain('Gmail Trigger – New invoice email', 'Extract invoice attachments', 'Invoice file found?');
f.link('Invoice file found?', 'Config', 0); // true
f.link('Invoice file found?', 'Skip – no invoice file', 1); // false
f.link('Schedule – daily AP digest', 'Config');
f.link('Config', 'Digest run?');
f.link('Digest run?', 'Read ledger (digest)', 0); // true  -> digest
f.link('Digest run?', 'Build Gemini extraction request', 1); // false -> invoice
f.link('Build Gemini extraction request', 'Gemini – extract invoice fields');
f.link('Gemini – extract invoice fields', 'Parse & validate invoice', 0);
f.link('Gemini – extract invoice fields', 'Gmail – extraction failed alert', 1);
f.chain('Parse & validate invoice', 'Read ledger', 'Duplicate, vendor & anomaly check', 'Decision engine', 'Route by decision');
f.link('Route by decision', 'Status: AUTO_APPROVED', 0);
f.link('Route by decision', 'Build approval email', 1);
f.link('Route by decision', 'Status: REJECTED_POLICY', 2);
// Send-and-Wait pauses the whole execution and forwards only ONE item, so invoices are approved one at a time via a loop.
f.node('Approve one at a time', 'n8n-nodes-base.splitInBatches', 3, { batchSize: 1, options: {} }, { x: 13.6, y: 0.5 });
f.link('Build approval email', 'Approve one at a time');
f.link('Approve one at a time', 'Build ledger row & payment plan', 0); // done: all decisions
f.link('Approve one at a time', 'Gmail – request approval (waits)', 1); // loop: next invoice
f.link('Gmail – request approval (waits)', 'Attach approval decision');
f.link('Attach approval decision', 'Approve one at a time');
f.link('Status: AUTO_APPROVED', 'Build ledger row & payment plan');
f.link('Status: REJECTED_POLICY', 'Gmail – rejection notice');
f.link('Status: REJECTED_POLICY', 'Build ledger row & payment plan');
f.link('Build ledger row & payment plan', 'Append to ledger');
f.link('Build ledger row & payment plan', 'Gmail – processing receipt');
f.chain('Read ledger (digest)', 'Compute AP metrics', 'Build digest prompt', 'Gemini – digest narrative');
f.link('Gemini – digest narrative', 'Format digest email', 0);
f.link('Format digest email', 'Gmail – send digest');

// Documentation stickies (not counted as workflow nodes)
f.note('## 1 · Intake\nGmail trigger → pull PDF/image attachments → Gemini reads the invoice into structured JSON.', 0, -1.6, 6, 1.2, 7);
f.note('## 2 · Guardrails\nMath check (lines → subtotal → tax → total), date sanity, duplicate & near-duplicate detection, vendor anomaly vs history, and the classic "our bank details changed" fraud signal.', 8, -1.6, 5, 1.2, 6);
f.note('## 3 · Decision\nPolicy engine routes: auto-approve small clean invoices, ask a human (Gmail approve/reject buttons, workflow pauses) when risky, reject duplicates/unreadable. Everything is logged + payment date scheduled (never on weekends).', 12, -2.4, 5, 1.2, 5);
f.note('## Setup\nEdit ONLY the Config node: sheetId, approverEmail, financeEmail.\nSheet needs a tab called Ledger with the header row from sample-data/ledger-header.csv.', 3, 2.2, 5, 1.3, 3);

module.exports = f;
