// Usage: node generator/build.js
// Builds workflows/*.json and sanity-checks them (JS syntax of every Code node, wiring, node counts).
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const CLEAN = process.env.CLEAN === '1';
if (!CLEAN) require('child_process').execSync('node ' + JSON.stringify(__filename), { env: Object.assign({}, process.env, { CLEAN: '1' }), stdio: 'inherit' });
const outDir = path.join(root, CLEAN ? 'workflows' : 'import');
fs.mkdirSync(outDir, { recursive: true });

const flows = [
  ['01-ap-invoice-guardian.json', require('./wf1')],
  ['02-support-desk-copilot.json', require('./wf2')],
];

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
let failed = false;

for (const [file, flow] of flows) {
  const wf = flow.json();
  const errs = [];

  // 1. Every Code node must be valid JavaScript.
  for (const n of wf.nodes.filter((n) => n.type === 'n8n-nodes-base.code')) {
    try {
      new AsyncFunction('$input', '$json', '$', n.parameters.jsCode);
    } catch (e) {
      errs.push(`Code node "${n.name}" has a syntax error: ${e.message}`);
    }
  }

  // 2. Wiring: connections point to real nodes, every non-trigger node is reachable.
  const names = new Set(wf.nodes.map((n) => n.name));
  const incoming = new Set();
  for (const [from, c] of Object.entries(wf.connections)) {
    if (!names.has(from)) errs.push(`connection from unknown node ${from}`);
    c.main.forEach((outs) => outs.forEach((o) => { if (!names.has(o.node)) errs.push(`connection to unknown node ${o.node}`); incoming.add(o.node); }));
  }
  const triggers = /trigger/i;
  for (const n of wf.nodes) {
    if (n.type === 'n8n-nodes-base.stickyNote') continue;
    if (!incoming.has(n.name) && !triggers.test(n.type)) errs.push(`orphan node (no input): ${n.name}`);
  }

  // 3. Every expression-looking string in non-code params has balanced braces.
  const walk = (v, where) => {
    if (typeof v === 'string' && v.startsWith('=')) {
      const open = (v.match(/\{\{/g) || []).length, close = (v.match(/\}\}/g) || []).length;
      if (open !== close) errs.push(`unbalanced {{ }} in ${where}`);
    } else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, where + '.' + k);
  };
  wf.nodes.forEach((n) => { if (n.type !== 'n8n-nodes-base.code') walk(n.parameters, n.name); });

  fs.writeFileSync(path.join(outDir, file), JSON.stringify(wf, null, 2));
  const s = flow.stats();
  console.log(`\n${file}\n  nodes (excl. sticky notes): ${s.total}`);
  console.log('  types: ' + Object.entries(s.types).map(([k, v]) => `${k}×${v}`).join(', '));
  if (errs.length) { failed = true; console.log('  PROBLEMS:\n   - ' + errs.join('\n   - ')); } else console.log('  checks: OK (syntax, wiring, expressions)');
}
process.exit(failed ? 1 : 0);
