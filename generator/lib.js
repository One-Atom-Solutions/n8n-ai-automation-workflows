// Small DSL for generating n8n workflow JSON. Keeps workflows readable & reproducible.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const uuid = (s) => {
  const h = crypto.createHash('md5').update(s).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
};

// Turn a real JS function into the body string of an n8n Code node.
const body = (fn) => {
  const s = fn.toString();
  return s.slice(s.indexOf('{') + 1, s.lastIndexOf('}')).trim();
};

// Optional credential ids (NOT secrets) so imported nodes are pre-linked.
let creds = {};
const credFile = path.join(__dirname, '..', 'creds.json');
if (process.env.CLEAN !== '1' && fs.existsSync(credFile)) creds = JSON.parse(fs.readFileSync(credFile, 'utf8'));
const cred = {
  gmail: () => (creds.gmail ? { gmailOAuth2: creds.gmail } : undefined),
  sheets: () => (creds.sheets ? { googleSheetsOAuth2Api: creds.sheets } : undefined),
  gemini: () => (creds.gemini ? { googlePalmApi: creds.gemini } : undefined),
};

const LOOSE = { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 2 };
const bool = (expr, i = 0) => ({
  id: uuid('cond' + expr + i),
  leftValue: `={{ ${expr} }}`,
  rightValue: '',
  operator: { type: 'boolean', operation: 'true', singleValue: true },
});

class Flow {
  constructor(name) {
    this.name = name;
    this.nodes = [];
    this.connections = {};
    this.byName = {};
  }

  node(name, type, typeVersion, parameters, o = {}) {
    if (this.byName[name]) throw new Error('Duplicate node name: ' + name);
    const n = {
      parameters,
      id: uuid(this.name + '::' + name),
      name,
      type,
      typeVersion,
      position: [Math.round((o.x || 0) * 240), Math.round((o.y || 0) * 170)],
    };
    if (o.cred) n.credentials = o.cred;
    for (const k of ['onError', 'alwaysOutputData', 'executeOnce', 'notes', 'retryOnFail', 'maxTries', 'waitBetweenTries'])
      if (o[k] !== undefined) n[k] = o[k];
    if (o.webhook) n.webhookId = uuid('wh::' + this.name + name);
    this.nodes.push(n);
    this.byName[name] = n;
    return name;
  }

  link(from, to, out = 0, inp = 0) {
    if (!this.byName[from]) throw new Error('Unknown source node: ' + from);
    if (!this.byName[to]) throw new Error('Unknown target node: ' + to);
    const c = (this.connections[from] = this.connections[from] || { main: [] });
    while (c.main.length <= out) c.main.push([]);
    c.main[out].push({ node: to, type: 'main', index: inp });
  }

  chain(...names) {
    for (let i = 0; i < names.length - 1; i++) this.link(names[i], names[i + 1]);
  }

  // ---- node helpers -------------------------------------------------------
  set(name, fields, o = {}) {
    const assignments = Object.entries(fields).map(([k, v]) => ({
      id: uuid(name + k),
      name: k,
      value: v,
      type: typeof v === 'number' ? 'number' : typeof v === 'boolean' ? 'boolean' : 'string',
    }));
    return this.node(name, 'n8n-nodes-base.set', 3.4, { assignments: { assignments }, includeOtherFields: o.keep !== false, options: {} }, o);
  }

  ifx(name, expr, o = {}) {
    return this.node(name, 'n8n-nodes-base.if', 2.2, { conditions: { options: LOOSE, conditions: [bool(expr)], combinator: 'and' }, looseTypeValidation: true, options: {} }, o);
  }

  switchx(name, rules, o = {}) {
    const values = rules.map(([key, expr], i) => ({
      conditions: { options: LOOSE, conditions: [bool(expr, i)], combinator: 'and' },
      renameOutput: true,
      outputKey: key,
    }));
    const options = o.fallback ? { fallbackOutput: 'extra', renameFallbackOutput: o.fallback } : {};
    return this.node(name, 'n8n-nodes-base.switch', 3.2, { rules: { values }, looseTypeValidation: true, options }, o);
  }

  code(name, fn, o = {}) {
    const pre = (o.pre || []).join('\n') + (o.pre ? '\n' : '');
    const parameters = { jsCode: pre + body(fn) };
    if (o.each) parameters.mode = 'runOnceForEachItem';
    return this.node(name, 'n8n-nodes-base.code', 2, parameters, o);
  }

  // Gemini REST call. The model comes from the Config node, the API key from ONE credential.
  gemini(name, o = {}) {
    return this.node(
      name,
      'n8n-nodes-base.httpRequest',
      4.2,
      {
        method: 'POST',
        url: "=https://generativelanguage.googleapis.com/v1beta/models/{{ $('Config').first().json.geminiModel }}:generateContent",
        authentication: 'predefinedCredentialType',
        nodeCredentialType: 'googlePalmApi',
        sendHeaders: true,
        headerParameters: { parameters: [{ name: 'Content-Type', value: 'application/json' }] },
        sendBody: true,
        specifyBody: 'json',
        jsonBody: '={{ JSON.stringify($json.payload) }}',
        options: { timeout: 90000 },
      },
      { cred: cred.gemini(), onError: 'continueErrorOutput', retryOnFail: true, maxTries: 5, waitBetweenTries: 5000, ...o }
    );
  }

  gmailSend(name, to, subject, message, o = {}) {
    return this.node(
      name,
      'n8n-nodes-base.gmail',
      2.1,
      { resource: 'message', operation: 'send', sendTo: to, subject, message, options: { appendAttribution: false } },
      { cred: cred.gmail(), ...o }
    );
  }

  gmailAsk(name, to, subject, message, approveLabel, disapproveLabel, o = {}) {
    return this.node(
      name,
      'n8n-nodes-base.gmail',
      2.1,
      {
        resource: 'message',
        operation: 'sendAndWait',
        sendTo: to,
        subject,
        message,
        responseType: 'approval',
        approvalOptions: { values: { approvalType: 'double', approveLabel, disapproveLabel } },
        options: {},
      },
      { cred: cred.gmail(), webhook: true, ...o }
    );
  }

  sheetRef(tab) {
    return {
      documentId: { __rl: true, mode: 'id', value: "={{ $('Config').first().json.sheetId }}" },
      sheetName: { __rl: true, mode: 'name', value: tab },
    };
  }

  sheetsRead(name, tab, lookup, o = {}) {
    const p = { resource: 'sheet', operation: 'read', ...this.sheetRef(tab), options: {} };
    if (lookup) p.filtersUI = { values: [{ lookupColumn: lookup[0], lookupValue: lookup[1] }] };
    return this.node(name, 'n8n-nodes-base.googleSheets', 4.5, p, { cred: cred.sheets(), ...o });
  }

  // mapping: { column: expression }; match: optional array of match columns (=> appendOrUpdate)
  sheetsWrite(name, tab, mapping, match, o = {}) {
    const schema = Object.keys(mapping).map((id) => ({
      id, displayName: id, required: false, defaultMatch: false, display: true, type: 'string', canBeUsedToMatch: true,
    }));
    return this.node(
      name,
      'n8n-nodes-base.googleSheets',
      4.5,
      {
        resource: 'sheet',
        operation: match ? 'appendOrUpdate' : 'append',
        ...this.sheetRef(tab),
        columns: { mappingMode: 'defineBelow', value: mapping, matchingColumns: match || [], schema, attemptToConvertTypes: false, convertFieldsToString: false },
        options: {},
      },
      { cred: cred.sheets(), ...o }
    );
  }

  note(text, x, y, w = 5, h = 2, color = 4) {
    const name = 'Note: ' + text.split('\n')[0].slice(0, 40);
    return this.node(name, 'n8n-nodes-base.stickyNote', 1, { content: text, height: h * 170, width: w * 240, color }, { x, y });
  }

  json() {
    return {
      name: this.name,
      nodes: this.nodes,
      connections: this.connections,
      active: false,
      settings: { executionOrder: 'v1' },
      pinData: {},
    };
  }

  stats() {
    const real = this.nodes.filter((n) => n.type !== 'n8n-nodes-base.stickyNote');
    const types = {};
    real.forEach((n) => (types[n.type.replace('n8n-nodes-base.', '')] = (types[n.type.replace('n8n-nodes-base.', '')] || 0) + 1));
    return { total: real.length, types };
  }
}

// Shared snippets injected at the top of Code nodes.
const SNIPPETS = {
  gemini: body(function () {
    function geminiRaw(j) {
      return (j && j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts || []).map((p) => p.text || '').join('');
    }
    function geminiJson(j) {
      const t = geminiRaw(j);
      try { return JSON.parse(t); } catch (e) {
        const m = t.match(/\{[\s\S]*\}/);
        if (m) { try { return JSON.parse(m[0]); } catch (e2) { /* fall through */ } }
        return null;
      }
    }
  }),
  esc: body(function () {
    function esc(s) {
      return String(s === undefined || s === null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }
    function money(n, cur) {
      const v = Number(n);
      return (cur ? cur + ' ' : '') + (isNaN(v) ? '-' : v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
    }
  }),
};

module.exports = { Flow, body, uuid, cred, SNIPPETS, local: creds };
