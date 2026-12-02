#!/usr/bin/env node
// Checks every migrations/*.sql file only ADDS to the database (new tables, new
// nullable or defaulted columns, indexes), so the live till keeps working whether
// or not the booking code is deployed.
//
// Fails on: DROP, RENAME, TRUNCATE, DELETE, UPDATE, ALTER COLUMN ... TYPE,
// SET NOT NULL, CREATE OR REPLACE, and on ALTER TABLE of a table that may already
// exist: ADD CONSTRAINT / PRIMARY KEY / UNIQUE, or ADD COLUMN ... NOT NULL with no
// DEFAULT. (A table made by a plain CREATE TABLE earlier in the same file is new,
// so constraints and NOT NULL columns may be added to it.)
//
// To allow one on purpose, end the line it's on, or the statement's last line, with
//   -- allowed: <reason>
// SQL comments and quoted strings are ignored, and so are the ON DELETE / ON UPDATE
// parts of foreign keys, SELECT ... FOR UPDATE and trigger events (BEFORE UPDATE ...).
//
// Usage: node scripts/check-migrations.js [migrations-folder]

const fs = require('fs');
const path = require('path');

const NAME = String.raw`(?:"(?:[^"]|"")+"|[\w.]+)`;

const RULES = [
  { name: 'DROP', re: /\bDROP\b/gi },
  { name: 'RENAME', re: /\bRENAME\b/gi },
  { name: 'TRUNCATE', re: /\bTRUNCATE\b/gi },
  { name: 'DELETE', re: /\bDELETE\b/gi },
  { name: 'UPDATE', re: /\bUPDATE\b/gi },
  { name: 'ALTER COLUMN ... TYPE', re: new RegExp(String.raw`\bALTER\s+(?:COLUMN\s+)?(?!TABLE\b|COLUMN\b)${NAME}\s+(?:SET\s+DATA\s+)?TYPE\b`, 'gi') },
  { name: 'SET NOT NULL', re: /\bSET\s+NOT\s+NULL\b/gi },
  { name: 'CREATE OR REPLACE', re: /\bCREATE\s+OR\s+REPLACE\b/gi },
];

// Only checked on ALTER TABLE of a table that may already exist.
const EXISTING_TABLE_RULES = [
  { name: 'ADD CONSTRAINT', re: /\bADD\s+(?:CONSTRAINT|PRIMARY\s+KEY|UNIQUE|CHECK|FOREIGN\s+KEY|EXCLUDE)\b/gi },
];

const ALTER_TABLE = new RegExp(String.raw`^\s*ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(${NAME})`, 'i');
const CREATE_NEW_TABLE = new RegExp(String.raw`^\s*CREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?!IF\s+NOT\s+EXISTS\b)(${NAME})`, 'i');
const tableKey = (name) => name.replace(/"/g, '').toLowerCase().replace(/^public\./, '');

// Phrases that contain DELETE/UPDATE but don't change existing rows or tables.
const HARMLESS = [
  /\bON\s+(?:DELETE|UPDATE)\b/gi, // foreign key actions
  /\bFOR\s+(?:NO\s+KEY\s+)?UPDATE\b/gi, // row locks
  // trigger events: BEFORE UPDATE OR DELETE ON ..., AFTER INSERT OR UPDATE OF col ON ...
  /\b(?:BEFORE|AFTER|INSTEAD\s+OF)\s+(?:INSERT|UPDATE|DELETE|TRUNCATE)(?:\s+OF\s+[\w",\s]+?)?(?:\s+OR\s+(?:INSERT|UPDATE|DELETE|TRUNCATE)(?:\s+OF\s+[\w",\s]+?)?)*(?=\s+ON\b)/gi,
];

const ALLOWED = /^--\s*allowed:\s*\S/i;

// Blanks out comments and quoted strings (keeping line breaks so line numbers stay
// right), and records which characters sit inside $$-quoted function bodies, so
// statements can be split on semicolons correctly.
function scan(sql) {
  const out = sql.split('');
  const inBody = new Uint8Array(sql.length);
  const comments = []; // { offset, text } for -- comments
  const blank = (from, to) => { for (let k = from; k < to; k++) if (out[k] !== '\n' && out[k] !== '\r') out[k] = ' '; };
  const isIdent = (c) => c !== undefined && /[A-Za-z0-9_$]/.test(c);
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    const next = sql[i + 1];
    if (c === '-' && next === '-') {
      let end = sql.indexOf('\n', i);
      if (end === -1) end = sql.length;
      comments.push({ offset: i, text: sql.slice(i, end).replace(/\r$/, '').trim() });
      blank(i, end);
      i = end;
    } else if (c === '/' && next === '*') {
      let depth = 1;
      let j = i + 2;
      while (j < sql.length && depth) {
        if (sql[j] === '/' && sql[j + 1] === '*') { depth++; j += 2; } else if (sql[j] === '*' && sql[j + 1] === '/') { depth--; j += 2; } else j++;
      }
      blank(i, j);
      i = j;
    } else if (c === "'") {
      const escapes = (sql[i - 1] === 'E' || sql[i - 1] === 'e') && !isIdent(sql[i - 2]);
      let j = i + 1;
      while (j < sql.length) {
        if (escapes && sql[j] === '\\') { j += 2; continue; }
        if (sql[j] === "'") { if (sql[j + 1] === "'") { j += 2; continue; } break; }
        j++;
      }
      blank(i, j + 1);
      i = j + 1;
    } else if (c === '"') {
      // Quoted names are kept (they're part of the statement), just skipped over
      // so a ; or -- inside one isn't misread.
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === '"') { if (sql[j + 1] === '"') { j += 2; continue; } break; }
        j++;
      }
      i = j + 1;
    } else if (c === '$' && !isIdent(sql[i - 1])) {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (!m) { i++; continue; }
      const tag = m[0];
      const start = i + tag.length;
      let end = sql.indexOf(tag, start);
      if (end === -1) end = sql.length;
      // The body is code (DO blocks, functions): scan it too, then mark it so its
      // semicolons don't split the outer statement.
      const body = scan(sql.slice(start, end));
      for (let k = 0; k < body.code.length; k++) out[start + k] = body.code[k];
      for (const cm of body.comments) comments.push({ offset: start + cm.offset, text: cm.text });
      for (let k = i; k < end + tag.length && k < sql.length; k++) inBody[k] = 1;
      blank(i, start);
      blank(end, Math.min(end + tag.length, sql.length));
      i = end + tag.length;
    } else {
      i++;
    }
  }
  return { code: out.join(''), inBody, comments };
}

function lineAt(sql, offset) {
  let line = 1;
  for (let k = 0; k < offset && k < sql.length; k++) if (sql[k] === '\n') line++;
  return line;
}

// Returns a list of problems: { line, rule, statement }.
function checkSql(sql) {
  const { code, inBody, comments } = scan(sql);
  const allowedLines = new Set(comments.filter((c) => ALLOWED.test(c.text)).map((c) => lineAt(sql, c.offset)));

  // Split into statements on semicolons outside $$ bodies.
  const statements = [];
  let start = 0;
  for (let k = 0; k <= code.length; k++) {
    if (k === code.length || (code[k] === ';' && !inBody[k])) {
      if (code.slice(start, k).trim()) statements.push({ start, end: k });
      start = k + 1;
    }
  }

  const problems = [];
  const newTables = new Set();
  for (const st of statements) {
    let text = code.slice(st.start, st.end);
    for (const re of HARMLESS) text = text.replace(re, (m) => m.replace(/[^\n]/g, ' '));
    const lastLine = lineAt(sql, Math.min(st.end, sql.length - 1));
    const summary = text.replace(/\s+/g, ' ').trim().slice(0, 100);

    // A match is allowed by a comment on its own line, or (outside $$ bodies) on
    // the statement's last line.
    const report = (rule, index) => {
      const line = lineAt(sql, st.start + index);
      if (allowedLines.has(line)) return;
      if (!inBody[st.start + index] && allowedLines.has(lastLine)) return;
      problems.push({ line, rule, statement: summary });
    };
    const each = (rule, fn) => {
      rule.re.lastIndex = 0;
      for (let m; (m = rule.re.exec(text));) fn(m);
    };
    const firstAllowed = (rule) => {
      // Report each rule once per statement: its first match that isn't allowed.
      const before = problems.length;
      each(rule, (m) => { if (problems.length === before) report(rule.name, m.index); });
    };

    const created = CREATE_NEW_TABLE.exec(text);
    if (created) newTables.add(tableKey(created[1]));

    for (const rule of RULES) firstAllowed(rule);

    const altered = ALTER_TABLE.exec(text);
    if (altered && !newTables.has(tableKey(altered[1]))) {
      for (const rule of EXISTING_TABLE_RULES) firstAllowed(rule);
      // New columns on an existing table: NOT NULL without a DEFAULT fails on a
      // table that has rows, and a column's own CHECK / REFERENCES / UNIQUE is a
      // constraint on that table too (it must hold for every row the till writes).
      let notNullReported = false;
      let constraintReported = false;
      for (const clause of splitTopLevel(text, altered.index + altered[0].length)) {
        if (!/^\s*ADD\b(?!\s+(?:CONSTRAINT|PRIMARY|UNIQUE|CHECK|FOREIGN|EXCLUDE)\b)/i.test(clause.text)) continue;
        const nn = /\bNOT\s+NULL\b/i.exec(clause.text);
        if (!notNullReported && nn && !/\b(?:DEFAULT|GENERATED)\b/i.test(clause.text)) {
          const before = problems.length;
          report('ADD COLUMN ... NOT NULL without DEFAULT', clause.start + nn.index);
          notNullReported = problems.length > before;
        }
        const inline = /\b(?:CHECK|REFERENCES|UNIQUE|PRIMARY\s+KEY)\b/i.exec(clause.text);
        if (!constraintReported && inline) {
          const before = problems.length;
          report('ADD COLUMN with its own constraint', clause.start + inline.index);
          constraintReported = problems.length > before;
        }
      }
    }
  }
  return problems.sort((a, b) => a.line - b.line);
}

// Splits text (from `from`) on commas that aren't inside brackets.
function splitTopLevel(text, from) {
  const parts = [];
  let depth = 0;
  let start = from;
  for (let k = from; k <= text.length; k++) {
    const c = text[k];
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (k === text.length || (c === ',' && depth === 0)) {
      parts.push({ start, text: text.slice(start, k) });
      start = k + 1;
    }
  }
  return parts;
}

function checkDir(dir) {
  if (!fs.existsSync(dir)) return { files: 0, problems: [] };
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const problems = [];
  for (const f of files) {
    for (const p of checkSql(fs.readFileSync(path.join(dir, f), 'utf8'))) problems.push({ file: f, ...p });
  }
  return { files: files.length, problems };
}

if (require.main === module) {
  const dir = path.resolve(process.argv[2] || path.join(__dirname, '..', 'migrations'));
  const { files, problems } = checkDir(dir);
  if (problems.length) {
    console.error('Migration check failed. Migrations must only add to the database, so the live till keeps working.\n');
    for (const p of problems) {
      const where = path.relative(process.cwd(), path.join(dir, p.file)).replace(/\\/g, '/');
      console.error(`  ${where}:${p.line}  ${p.rule}  ${p.statement}`);
    }
    console.error('\nIf a change to existing data or tables is really needed, end that line (or the statement\'s last line) with "-- allowed: <reason>".');
    process.exit(1);
  }
  console.log(files ? `Migration check passed (${files} file${files === 1 ? '' : 's'}).` : 'Migration check passed (no migrations yet).');
}

module.exports = { checkSql, checkDir };
