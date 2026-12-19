// Pruebas de relevo de contexto sin pérdidas (manifiesto, crons, tareas de fondo, hijos hc transitivos,
// etiquetas Herdr, vigía con cadena multi-generación, colisión contexto vs compacta, y reenvío de avisos).
// Uso: node plugins/harness/tests/relevo-sin-perdidas.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { extraerTranscript } from '../lib/trabajo-vivo.mjs';

const AQUI = path.dirname(fileURLToPath(import.meta.url));
const CONTEXTO = path.resolve(AQUI, '../hooks/contexto.mjs');
const COMPACTA = path.resolve(AQUI, '../hooks/compacta.mjs');
const AUTOACT = path.resolve(AQUI, '../hooks/autoactivar.mjs');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-relevo-'));
const HOME = path.join(TMP, 'home');
const STATE_DB = path.join(TMP, 'hc-state.json');
const HCLOG = path.join(TMP, 'hc.log');
const APPLOG = path.join(TMP, 'app.log');
fs.mkdirSync(HOME, { recursive: true });

// Fake hc con estado mutable en disco (soporta get, ls, ls --all, ls --label, label, send)
const FAKE_HC = path.join(TMP, 'fake-hc.mjs');
fs.writeFileSync(FAKE_HC, `
import fs from 'node:fs';
const DB = ${JSON.stringify(STATE_DB)};
const LOG = ${JSON.stringify(HCLOG)};
const a = process.argv.slice(2);
fs.appendFileSync(LOG, JSON.stringify(a) + '\\n');
const db = fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB, 'utf8')) : { terminals: {} };
const save = () => fs.writeFileSync(DB, JSON.stringify(db, null, 2));
if (a[0] === 'get') {
  const t = db.terminals[a[1]];
  if (!t) process.exit(3);
  process.stdout.write(JSON.stringify(t));
} else if (a[0] === 'ls') {
  const all = a.includes('--all');
  const li = a.indexOf('--label');
  const filter = li >= 0 ? a[li + 1] : null;
  let list = Object.values(db.terminals).filter(t => all || t.state === 'live');
  if (filter) {
    const [k, v] = filter.split('=');
    list = list.filter(t => t.labels?.[k] === v);
  }
  process.stdout.write(JSON.stringify({ hidden_finished: 0, terminals: list }));
} else if (a[0] === 'label') {
  const t = db.terminals[a[1]];
  if (!t) process.exit(3);
  t.labels = t.labels || {};
  for (const kv of a.slice(2)) {
    const eq = kv.indexOf('=');
    const k = kv.slice(0, eq), v = kv.slice(eq + 1);
    if (v === '') delete t.labels[k]; else t.labels[k] = v;
  }
  save();
  process.stdout.write(JSON.stringify(t));
} else if (a[0] === 'send') {
  process.stdout.write(JSON.stringify({ ok: true }));
}
`);

// Fake herdr-app que devuelve { terminal: <env FAKE_NEW_TERM> }
const FAKE_APP = path.join(TMP, 'fake-app.mjs');
fs.writeFileSync(FAKE_APP, `
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(APPLOG)}, JSON.stringify(process.argv.slice(2)) + '\\n');
const term = process.env.FAKE_NEW_TERM || 'tNEW1';
process.stdout.write(JSON.stringify({ ok: true, terminal: term }));
`);

const setDb = terminals => fs.writeFileSync(STATE_DB, JSON.stringify({ terminals }, null, 2));
const getDb = () => JSON.parse(fs.readFileSync(STATE_DB, 'utf8')).terminals;
const hcCalls = () => fs.existsSync(HCLOG) ? fs.readFileSync(HCLOG, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
const hasta = async (fn, ms, msg) => {
  for (const fin = Date.now() + ms; Date.now() < fin; await new Promise(r => setTimeout(r, 80))) {
    if (fn()) return;
  }
  throw new Error(`timeout: ${msg}`);
};

const envBase = (extra = {}) => {
  const e = {
    ...process.env,
    HOME,
    USERPROFILE: HOME,
    HARNESS_HC: JSON.stringify(['node', FAKE_HC]),
    HARNESS_HERDR_APP: JSON.stringify(['node', FAKE_APP]),
    HARNESS_VIGIA_MS: '80',
    HARNESS_VIGIA_MAX_MS: '15000',
    ...extra,
  };
  delete e.HARNESS_OFF;
  delete e.HARNESS_DRY_RUN;
  if (extra.HC_TERMINAL_ID === undefined) delete e.HC_TERMINAL_ID;
  return e;
};

const runHook = (hook, payload, extraEnv = {}) =>
  spawnSync(process.execPath, [hook], { input: JSON.stringify(payload), env: envBase(extraEnv), encoding: 'utf8' });

const line = o => JSON.stringify(o) + '\n';
const now = Date.now();
const future1 = now + 3600e3;
const future2 = now + 7200e3;
const past = now - 600e3;

// =========================================================================
// (a) Extracción de transcript: Agent, Bash, Monitor, TaskStop, CronCreate,
//     CronDelete antes/después de requestedAt, durable, expirados y Wakeup
// =========================================================================
{
  const tr = path.join(TMP, 'a.jsonl');
  const reqAt = now - 5000;
  const content =
    line({ type: 'assistant', timestamp: new Date(now - 60000).toISOString(), message: { model: 'claude-opus-5-5', usage: { input_tokens: 260000 }, content: [
      { type: 'tool_use', id: 'u-ag1', name: 'Agent', input: { description: 'F1h pies', prompt: 'Analiza pies' } },
      { type: 'tool_use', id: 'u-bash1', name: 'Bash', input: { description: 'Render 3 videos', command: 'python render.py', run_in_background: true } },
      { type: 'tool_use', id: 'u-bash-stop', name: 'Bash', input: { description: 'Server temporal', command: 'vite', run_in_background: true } },
      { type: 'tool_use', id: 'u-cron1', name: 'CronCreate', input: { cron: '13 21 17 12 *', recurring: false, prompt: 'Revisa F1h' } },
      { type: 'tool_use', id: 'u-cron2', name: 'CronCreate', input: { cron: '*/20 * * * *', recurring: true, prompt: 'Vigila alcance C2d' } },
      { type: 'tool_use', id: 'u-cron-del-antes', name: 'CronCreate', input: { cron: '0 22 17 12 *', recurring: false, prompt: 'Borrado antes' } },
      { type: 'tool_use', id: 'u-cron-dur', name: 'CronCreate', input: { cron: '0 9 * * *', recurring: true, durable: true, prompt: 'Durable workspace' } },
      { type: 'tool_use', id: 'u-cron-exp', name: 'CronCreate', input: { cron: '0 10 17 12 *', recurring: false, prompt: 'Ya disparado' } },
      { type: 'tool_use', id: 'u-wake', name: 'ScheduleWakeup', input: { reason: 'Revisar build', delaySeconds: 900 } },
    ] } }) +
    line({ type: 'user', timestamp: new Date(now - 59000).toISOString(), message: { content: [
      { type: 'tool_result', tool_use_id: 'u-ag1', content: 'Async agent launched successfully.\nagentId: a337bf50\noutput_file: C:\\Temp\\tasks\\a337bf50.output' },
    ] } }) +
    line({ type: 'user', timestamp: new Date(now - 58000).toISOString(), toolUseResult: { backgroundTaskId: 'bapg4tnwg' }, message: { content: [
      { type: 'tool_result', tool_use_id: 'u-bash1', content: 'Command running in background with ID: bapg4tnwg. Output is being written to: C:\\Temp\\tasks\\bapg4tnwg.output' },
    ] } }) +
    line({ type: 'user', timestamp: new Date(now - 57000).toISOString(), toolUseResult: { backgroundTaskId: 'bstopped1' }, message: { content: [
      { type: 'tool_result', tool_use_id: 'u-bash-stop', content: 'Command running in background with ID: bstopped1. Output is being written to: C:\\Temp\\tasks\\bstopped1.output' },
    ] } }) +
    // TaskStop detiene bstopped1
    line({ type: 'assistant', timestamp: new Date(now - 50000).toISOString(), message: { content: [{ type: 'tool_use', id: 'u-stop1', name: 'TaskStop', input: { task_id: 'bstopped1' } }] } }) +
    line({ type: 'user', timestamp: new Date(now - 49000).toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: 'u-stop1', content: 'Successfully stopped task: bstopped1' }] } }) +
    // Resultados de CronCreate
    line({ type: 'user', timestamp: new Date(now - 55000).toISOString(), toolUseResult: { id: 'c1111111', humanSchedule: '13 21 17 12 *', recurring: false, durable: false, nextFireAt: future1 }, message: { content: [{ type: 'tool_result', tool_use_id: 'u-cron1', content: 'Scheduled' }] } }) +
    line({ type: 'user', timestamp: new Date(now - 55000).toISOString(), toolUseResult: { id: 'c2222222', humanSchedule: '*/20 * * * *', recurring: true, durable: false, nextFireAt: future2 }, message: { content: [{ type: 'tool_result', tool_use_id: 'u-cron2', content: 'Scheduled' }] } }) +
    line({ type: 'user', timestamp: new Date(now - 55000).toISOString(), toolUseResult: { id: 'c3333333', humanSchedule: '0 22 17 12 *', recurring: false, durable: false, nextFireAt: future1 }, message: { content: [{ type: 'tool_result', tool_use_id: 'u-cron-del-antes', content: 'Scheduled' }] } }) +
    line({ type: 'user', timestamp: new Date(now - 55000).toISOString(), toolUseResult: { id: 'c4444444', humanSchedule: '0 9 * * *', recurring: true, durable: true, nextFireAt: future2 }, message: { content: [{ type: 'tool_result', tool_use_id: 'u-cron-dur', content: 'Scheduled' }] } }) +
    line({ type: 'user', timestamp: new Date(now - 55000).toISOString(), toolUseResult: { id: 'c5555555', humanSchedule: '0 10 17 12 *', recurring: false, durable: false, nextFireAt: past }, message: { content: [{ type: 'tool_result', tool_use_id: 'u-cron-exp', content: 'Scheduled' }] } }) +
    line({ type: 'user', timestamp: new Date(now - 55000).toISOString(), toolUseResult: { scheduledFor: future1 }, message: { content: [{ type: 'tool_result', tool_use_id: 'u-wake', content: 'Wakeup set' }] } }) +
    // CronDelete ANTES de requestedAt (c3333333) -> debe quedar borrado
    line({ type: 'assistant', timestamp: new Date(now - 30000).toISOString(), message: { content: [{ type: 'tool_use', id: 'u-cd1', name: 'CronDelete', input: { id: 'c3333333' } }] } }) +
    // CronDelete DESPUÉS de requestedAt (c1111111, durante preparación del handoff) -> debe PRESERVARSE en el manifiesto
    line({ type: 'assistant', timestamp: new Date(reqAt + 1000).toISOString(), message: { content: [{ type: 'tool_use', id: 'u-cd2', name: 'CronDelete', input: { id: 'c1111111' } }] } });

  fs.writeFileSync(tr, content);
  const res = extraerTranscript(tr, { ignorarCronDeleteDesde: reqAt, ahora: now });
  assert.deepEqual(res.tasks.map(t => t.id).sort(), ['a337bf50', 'bapg4tnwg'], 'TaskStop no descartó bstopped1 o faltó tarea');
  assert.equal(res.tasks.find(t => t.id === 'a337bf50').description, 'F1h pies');
  assert.equal(res.tasks.find(t => t.id === 'bapg4tnwg').output, 'C:\\Temp\\tasks\\bapg4tnwg.output');
  assert.deepEqual(res.crons.map(c => c.id).sort(), ['c1111111', 'c2222222'], 'crons activos incorrectos');
  assert.equal(res.crons.find(c => c.id === 'c1111111').prompt, 'Revisa F1h');
  assert.equal(res.wakeups.length, 1);
  console.log('(a) ok: extracción exacta de Agent/Bash/TaskStop/CronCreate/CronDelete(pre+post)/durable/expirados/Wakeup');
}

// =========================================================================
// (b)+(c)+(d) Relevo gen1 -> gen2 -> gen3 con trabajo vivo, labels hc,
//             autoactivar SessionStart, arrastre transitivo y vigía multi-gen
// =========================================================================
{
  const cwd = path.join(TMP, 'proj-chain');
  fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
  const sid1 = '11111111-1111-1111-1111-111111111111';
  const tr1 = path.join(cwd, 't1.jsonl');
  const reqAt = now - 10000;

  fs.writeFileSync(tr1,
    line({ type: 'assistant', timestamp: new Date(now - 30000).toISOString(), message: { model: 'claude-opus-5-5', usage: { input_tokens: 260000 }, content: [
      { type: 'tool_use', id: 'u1', name: 'Agent', input: { description: 'Subagente F1h' } },
      { type: 'tool_use', id: 'u2', name: 'CronCreate', input: { cron: '15 21 17 12 *', recurring: false, prompt: 'Checar F1h y Neon' } },
    ] } }) +
    line({ type: 'user', timestamp: new Date(now - 29000).toISOString(), message: { content: [
      { type: 'tool_result', tool_use_id: 'u1', content: 'Async agent launched successfully.\nagentId: ag-f1h\noutput_file: C:\\Temp\\ag-f1h.output' },
    ] } }) +
    line({ type: 'user', timestamp: new Date(now - 29000).toISOString(), toolUseResult: { id: 'cr-f1h', humanSchedule: '15 21 17 12 *', recurring: false, durable: false, nextFireAt: future1 }, message: { content: [{ type: 'tool_result', tool_use_id: 'u2', content: 'Scheduled' }] } })
  );

  // Estado inicial en hc: tGEN1 con record ag-f1h trabajando + hijo Neon tNEON1 (outlive-parent)
  setDb({
    tGEN1: { address: 'tGEN1', state: 'live', labels: { 'herdr.space': 'spM' }, records: { 'ag-f1h': { state: 'working', title: 'Subagente F1h' } } },
    tNEON1: { address: 'tNEON1', name: 'neon-b6', cwd, parent: 'tGEN1', die_with_parent: false, state: 'live', labels: {} },
    tGEN2: { address: 'tGEN2', state: 'live', labels: { 'herdr.space': 'spM' }, records: {} },
    tGEN3: { address: 'tGEN3', state: 'live', labels: { 'herdr.space': 'spM' }, records: {} },
  });

  // Simula que compacta.mjs dejó un pending viejo para sid1 -> contexto.mjs debe limpiarlo
  const cwdKey = crypto.createHash('sha1').update(path.resolve(cwd).toLowerCase()).digest('hex').slice(0, 16);
  const stalePending = path.join(HOME, '.claude', 'harness', 'pending', `${cwdKey}.json`);
  fs.mkdirSync(path.dirname(stalePending), { recursive: true });
  fs.writeFileSync(stalePending, JSON.stringify({ from: sid1, handoff: path.join(cwd, 'HANDOFF.md'), cwd, at: now }));

  fs.writeFileSync(path.join(cwd, '.claude', 'harness.local.json'), JSON.stringify({ session: sid1, gen: 1, limit: 1000, requestedAt: reqAt }));
  fs.writeFileSync(path.join(cwd, 'HANDOFF.md'), '# Handoff gen 1\n');

  // Relevo gen 1 -> gen 2
  const r1 = runHook(CONTEXTO, { cwd, session_id: sid1, transcript_path: tr1 }, { HC_TERMINAL_ID: 'tGEN1', FAKE_NEW_TERM: 'tGEN2' });
  assert.ok(r1.stdout.includes('"continue":false'), 'gen1 no detuvo la sesión');
  assert.ok(!fs.existsSync(stalePending), 'no limpió pending duplicado de compacta.mjs');

  const stAfter1 = JSON.parse(fs.readFileSync(path.join(cwd, '.claude', 'harness.local.json'), 'utf8'));
  const sid2 = stAfter1.session;
  assert.notEqual(sid2, sid1);

  const m1 = JSON.parse(fs.readFileSync(path.join(cwd, '.claude', 'harness-relevo.json'), 'utf8'));
  assert.equal(m1.from.terminal, 'tGEN1');
  assert.equal(m1.to.terminal, 'tGEN2');
  assert.equal(m1.tasks.length, 1);
  assert.equal(m1.hcChildren.length, 1);
  assert.equal(m1.hcChildren[0].address, 'tNEON1');
  assert.equal(m1.crons.length, 1);

  const db1 = getDb();
  assert.equal(db1.tGEN1.labels['harness.relevada_a'], 'tGEN2', 'falta label harness.relevada_a en tGEN1');
  assert.equal(db1.tGEN1.labels['harness.trabajo_vivo'], '1', 'falta label harness.trabajo_vivo=1 en tGEN1');
  assert.equal(db1.tNEON1.labels['harness.owner'], 'tGEN2', 'falta label harness.owner en tNEON1');
  console.log('(b) ok: contexto.mjs escribe manifiesto, etiqueta oldTerm+hijo hc, limpia pending y lanza vigía');

  // (c) SessionStart en gen 2 (autoactivar.mjs) inyecta el manifiesto una sola vez
  const rStart2 = runHook(AUTOACT, { hook_event_name: 'SessionStart', source: 'startup', cwd, session_id: sid2 }, { HC_TERMINAL_ID: 'tGEN2' });
  const out2 = JSON.parse(rStart2.stdout);
  const ctx2 = out2.hookSpecificOutput.additionalContext;
  assert.ok(ctx2.includes('15 21 17 12 *') && ctx2.includes('Checar F1h y Neon'), 'no inyectó CronCreate exacto');
  assert.ok(ctx2.includes('tNEON1') && ctx2.includes('outlive-parent'), 'no inyectó hijo hc');
  assert.ok(ctx2.includes('ag-f1h') && ctx2.includes('C:\\Temp\\ag-f1h.output'), 'no inyectó subagente + output');
  const rStart2Again = runHook(AUTOACT, { hook_event_name: 'SessionStart', source: 'resume', cwd, session_id: sid2 }, { HC_TERMINAL_ID: 'tGEN2' });
  assert.equal(rStart2Again.stdout, '', 'inyectó manifiesto dos veces');
  console.log('(c) ok: autoactivar.mjs inyecta manifiesto completo una sola vez en SessionStart');

  // (d) Relevo gen 2 -> gen 3 mientras tNEON1 y ag-f1h (de tGEN1) siguen vivos -> arrastre transitivo + cadena del vigía
  const tr2 = path.join(cwd, 't2.jsonl');
  fs.writeFileSync(tr2, line({ type: 'assistant', timestamp: new Date().toISOString(), message: { model: 'claude-opus-5-5', usage: { input_tokens: 260000 }, content: [] } }));
  fs.writeFileSync(path.join(cwd, '.claude', 'harness.local.json'), JSON.stringify({ session: sid2, gen: 2, limit: 1000, requestedAt: Date.now() - 5000 }));
  fs.writeFileSync(path.join(cwd, 'HANDOFF.md'), '# Handoff gen 2\n');

  runHook(CONTEXTO, { cwd, session_id: sid2, transcript_path: tr2 }, { HC_TERMINAL_ID: 'tGEN2', FAKE_NEW_TERM: 'tGEN3', HARNESS_NO_VIGIA: '1' });
  const m2 = JSON.parse(fs.readFileSync(path.join(cwd, '.claude', 'harness-relevo.json'), 'utf8'));
  assert.equal(m2.hcChildren.length, 1, 'perdió hijo hc en arrastre transitivo gen2->gen3');
  assert.equal(m2.hcChildren[0].address, 'tNEON1');
  assert.equal(m2.tasks.length, 1, 'perdió subagente de tGEN1 en arrastre transitivo gen2->gen3');
  assert.equal(m2.tasks[0].id, 'ag-f1h');
  const db2 = getDb();
  assert.equal(db2.tGEN2.labels['harness.relevada_a'], 'tGEN3');
  assert.equal(db2.tNEON1.labels['harness.owner'], 'tGEN3', 'no actualizó harness.owner a tGEN3');

  // Ahora terminan ag-f1h en tGEN1 y tNEON1 -> el vigía de tGEN1 debe seguir la cadena tGEN2->tGEN3, avisar a tGEN3 y limpiar harness.trabajo_vivo en tGEN1
  db2.tGEN1.records['ag-f1h'].state = 'done';
  db2.tNEON1.state = 'finished';
  db2.tNEON1.exit_code = 0;
  setDb(db2);

  await hasta(() => {
    const sends = hcCalls().filter(c => c[0] === 'send' && c[1] === 'tGEN3');
    return sends.some(c => c[2].includes('ag-f1h')) && sends.some(c => c[2].includes('tNEON1'));
  }, 8000, 'el vigía no reenvió los avisos siguiendo la cadena tGEN2->tGEN3');

  await hasta(() => !getDb().tGEN1.labels['harness.trabajo_vivo'], 8000, 'el vigía no limpió harness.trabajo_vivo en tGEN1');
  console.log('(d) ok: arrastre transitivo gen1->gen2->gen3, vigía siguió cadena a tGEN3 y limpió harness.trabajo_vivo');
}

// =========================================================================
// (e) Colisión eliminada: compacta.mjs cede si contexto.mjs es dueño activo,
//     pero mantiene PreCompact bloqueado
// =========================================================================
{
  const cwd = path.join(TMP, 'proj-colision');
  fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
  const sid = '33333333-3333-3333-3333-333333333333';
  const tr = path.join(cwd, 't.jsonl');
  fs.writeFileSync(tr, '');
  fs.writeFileSync(path.join(cwd, '.claude', 'harness.local.json'), JSON.stringify({ session: sid, gen: 1, limit: 250000 }));
  const stCompacta = path.join(HOME, '.claude', 'harness', 'state', `${sid}.json`);
  fs.mkdirSync(path.dirname(stCompacta), { recursive: true });
  fs.writeFileSync(stCompacta, JSON.stringify({ offset: 0, compactions: 1, ctx: 260000 }));

  // PreCompact sigue bloqueando
  const rPre = runHook(COMPACTA, { hook_event_name: 'PreCompact', trigger: 'auto', cwd, session_id: sid, transcript_path: tr }, { HC_TERMINAL_ID: 'tCOL' });
  assert.ok(rPre.stdout.includes('"decision":"block"'), 'compacta.mjs dejó de bloquear PreCompact');

  // PostToolUse cede a contexto.mjs (no pide handoff duplicado ni crea pending)
  const rPost = runHook(COMPACTA, { hook_event_name: 'PostToolUse', tool_name: 'Bash', cwd, session_id: sid, transcript_path: tr }, { HC_TERMINAL_ID: 'tCOL', CLAUDE_PROJECT_DIR: cwd });
  assert.equal(rPost.stdout, '', 'compacta.mjs colisionó pidiendo handoff cuando contexto.mjs es dueño');
  const cwdKey = crypto.createHash('sha1').update(path.resolve(cwd).toLowerCase()).digest('hex').slice(0, 16);
  assert.ok(!fs.existsSync(path.join(HOME, '.claude', 'harness', 'pending', `${cwdKey}.json`)), 'compacta.mjs creó pending huérfano');
  console.log('(e) ok: compacta.mjs mantiene PreCompact y cede PostToolUse a contexto.mjs sin colisión');
}

// =========================================================================
// (f) compacta.mjs en /clear (cuando contexto.mjs está desactivado) inyecta crons e hijos hc
// =========================================================================
{
  const cwd = path.join(TMP, 'proj-clear');
  fs.mkdirSync(cwd, { recursive: true });
  const oldSid = '44444444-vieja', newSid = '55555555-nueva';
  const oldTr = path.join(TMP, 'old-clear.jsonl');
  fs.writeFileSync(oldTr,
    line({ type: 'assistant', timestamp: new Date(now - 20000).toISOString(), message: { content: [
      { type: 'tool_use', id: 'uc1', name: 'CronCreate', input: { cron: '30 22 17 12 *', recurring: false, prompt: 'Revisar build tras clear' } },
    ] } }) +
    line({ type: 'user', timestamp: new Date(now - 19000).toISOString(), toolUseResult: { id: 'cr-clr', humanSchedule: '30 22 17 12 *', recurring: false, durable: false, nextFireAt: future1 }, message: { content: [{ type: 'tool_result', tool_use_id: 'uc1', content: 'ok' }] } })
  );
  setDb({
    tCLR: { address: 'tCLR', state: 'live', labels: {}, records: {} },
    tKID: { address: 'tKID', name: 'neon-clr', cwd, parent: 'tCLR', die_with_parent: false, state: 'live', labels: {} },
  });
  const cwdKey = crypto.createHash('sha1').update(path.resolve(cwd).toLowerCase()).digest('hex').slice(0, 16);
  const pPath = path.join(HOME, '.claude', 'harness', 'pending', `${cwdKey}.json`);
  fs.mkdirSync(path.dirname(pPath), { recursive: true });
  const hPath = path.join(cwd, 'HANDOFF.md');
  fs.writeFileSync(hPath, '# Handoff clear\n');
  fs.writeFileSync(pPath, JSON.stringify({ handoff: hPath, from: oldSid, cwd, at: now - 1000, requestedAt: now - 5000, terminal: 'tCLR', transcript: oldTr }));

  const rClr = runHook(COMPACTA, { hook_event_name: 'SessionStart', source: 'clear', cwd, session_id: newSid, transcript_path: path.join(TMP, 'new-clear.jsonl') }, { HC_TERMINAL_ID: 'tCLR' });
  const ctx = JSON.parse(rClr.stdout).hookSpecificOutput.additionalContext;
  assert.ok(ctx.includes('30 22 17 12 *') && ctx.includes('Revisar build tras clear'), 'compacta /clear no inyectó CronCreate');
  assert.ok(ctx.includes('tKID') && ctx.includes('neon-clr'), 'compacta /clear no inyectó hijo hc');
  console.log('(f) ok: compacta.mjs (/clear) preserva e inyecta CronCreate e hijos hc');
}

// =========================================================================
// (g) UserPromptSubmit en sesión vieja relevada: reenvía <task-notification>
//     una sola vez a relevoTerminal (deduplicado con manifiesto) y bloquea
// =========================================================================
{
  const cwd = path.join(TMP, 'proj-ups');
  fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
  const oldSid = '66666666-vieja';
  const mPath = path.join(cwd, '.claude', 'harness-relevo.json');
  fs.writeFileSync(mPath, JSON.stringify({ tasks: [{ id: 'task-xyz', kind: 'subagent', state: 'working' }] }));
  const stPath = path.join(HOME, '.claude', 'harness', 'state', `${oldSid}.json`);
  fs.mkdirSync(path.dirname(stPath), { recursive: true });
  fs.writeFileSync(stPath, JSON.stringify({ relevo: '77777777-nueva', relevoTerminal: 'tDEST', relevoManifest: mPath }));

  fs.rmSync(HCLOG, { force: true });
  const notif = '<task-notification>\n<task-id>task-xyz</task-id>\n<status>completed</status>\n<summary>Listo F1h</summary>\n</task-notification>';
  const r1 = runHook(COMPACTA, { hook_event_name: 'UserPromptSubmit', cwd, session_id: oldSid, prompt: notif }, { HC_TERMINAL_ID: 'tOLD' });
  assert.equal(JSON.parse(r1.stdout).decision, 'block', 'no bloqueó aviso en sesión vieja');
  assert.equal(hcCalls().filter(c => c[0] === 'send' && c[1] === 'tDEST' && c[2].includes('task-xyz')).length, 1, 'no reenvió aviso a tDEST');

  // Segunda llegada del mismo task-id: bloquea sin reenviar duplicado
  const r2 = runHook(COMPACTA, { hook_event_name: 'UserPromptSubmit', cwd, session_id: oldSid, prompt: notif }, { HC_TERMINAL_ID: 'tOLD' });
  assert.equal(JSON.parse(r2.stdout).decision, 'block');
  assert.equal(hcCalls().filter(c => c[0] === 'send' && c[1] === 'tDEST' && c[2].includes('task-xyz')).length, 1, 'reenvió duplicado');
  console.log('(g) ok: UserPromptSubmit reenvía <task-notification> una sola vez a relevoTerminal y bloquea la sesión vieja');
}

fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
console.log('relevo-sin-perdidas: todo ok');
