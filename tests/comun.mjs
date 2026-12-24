// Apoyo de las pruebas: HOME temporal, hc falso con estado en disco y transcripts de mentira. Nunca toca el Herdr real.
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os';
import { spawnSync } from 'node:child_process'; import { fileURLToPath } from 'node:url';

export const HOOK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../hooks/compacta.mjs');
export const duerme = ms => new Promise(r => setTimeout(r, ms));
export const hasta = async (f, ms, msg) => { for (const fin = Date.now() + ms; Date.now() < fin; await duerme(80)) if (f()) return; throw new Error(`timeout: ${msg}`); };
export const linea = o => JSON.stringify(o) + '\n';

// Cada escenario vive en su propio entorno, así pueden correr a la vez.
export function entorno(nombre) {
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), `harness-${nombre}-`));
  const HOME = path.join(TMP, 'home'), ROOT = path.join(TMP, 'proyecto'), DIR = path.join(HOME, '.claude', 'harness');
  for (const d of [HOME, ROOT, DIR]) fs.mkdirSync(d, { recursive: true });
  const DB = path.join(TMP, 'hc.json'), HCLOG = path.join(TMP, 'hc.log'), AVISOS = path.join(TMP, 'avisos.txt'), FAKE = path.join(TMP, 'hc-falso.mjs');
  // hc falso: get y ls leen DB; send registra, falla las primeras `fallan` veces y, si `clear` está puesto, simula SessionStart(clear).
  fs.writeFileSync(FAKE, `import fs from 'node:fs'; const a = process.argv.slice(2), DB = ${JSON.stringify(DB)};
fs.appendFileSync(${JSON.stringify(HCLOG)}, (process.env.HC_TERMINAL_ID ? 'CON_HC ' : '') + a.join(' ') + '\\n');
const db = JSON.parse(fs.readFileSync(DB, 'utf8'));
if (a[0] === 'get') process.stdout.write(JSON.stringify({ address: a[1], state: 'live', status: { app: 'claude-code', state: db.status }, records: db.records }));
if (a[0] === 'ls') process.stdout.write(JSON.stringify({ terminals: db.hijas }));
if (a[0] === 'send') { if (db.fallan > 0) { db.fallan--; fs.writeFileSync(DB, JSON.stringify(db)); process.exit(3); } process.stdout.write('{"started":true}'); }\n`);
  const pon = o => { const prev = fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB, 'utf8')) : { status: 'idle', records: {}, hijas: [], fallan: 0 };
    fs.writeFileSync(DB, JSON.stringify({ ...prev, ...o })); };
  pon({});
  const env = (terminal, extra = {}) => { const e = { ...process.env, HOME, USERPROFILE: HOME, HARNESS_HC: FAKE, HARNESS_AVISO: AVISOS, HARNESS_CLEAR_WAIT_MS: '2500', CLAUDE_PROJECT_DIR: ROOT };
    delete e.HARNESS_OFF; delete e.HARNESS_HANDOFF_AT; delete e.HARNESS_WINDOW; delete e.HC_TERMINAL_ID; if (terminal) e.HC_TERMINAL_ID = terminal; return Object.assign(e, extra); };
  const trans = sid => path.join(TMP, `${sid}.jsonl`);
  const hook = (sid, ev, j = {}, terminal = null, extra = {}) => {
    if (!fs.existsSync(trans(sid)) && !j.sinTranscript) fs.writeFileSync(trans(sid), '');
    const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ session_id: sid, transcript_path: trans(sid), cwd: ROOT, hook_event_name: ev, ...j }), env: env(terminal, extra), encoding: 'utf8' });
    if (r.stderr) throw new Error(r.stderr);
    return r.stdout ? JSON.parse(r.stdout) : null;
  };
  const lee = (f, d = '') => { try { return fs.readFileSync(f, 'utf8'); } catch { return d; } };
  const estado = (sid, o) => { const f = path.join(DIR, 'state', `${sid}.json`); if (o) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify({ offset: 0, compactions: 1, ctx: 300000, handoffAt: 1000, ...o })); } return JSON.parse(lee(f, '{}')); };
  return { TMP, HOME, ROOT, DIR, pon, env, trans, hook, estado,
    hcLog: () => lee(HCLOG), log: () => lee(path.join(DIR, 'compacta.log')), avisos: () => lee(AVISOS),
    envios: () => lee(HCLOG).split('\n').filter(l => /(^|CON_HC )send /.test(l)),
    pend: sid => path.join(DIR, 'pending', `${sid}.json`),
    // Pide el relevo como PostToolUse y escribe el handoff que el modelo escribiría. Devuelve la ruta.
    pide: (sid, terminal = null, texto = `# handoff de ${sid}\n`, j = {}) => { const e = estado(sid); if (!e.ctx) estado(sid, {});
      const r = hook(sid, 'PostToolUse', { tool_name: 'Bash', ...j }, terminal); const h = estado(sid).handoff;
      if (texto && h) { fs.writeFileSync(h, texto); const t = Date.now() / 1000 + 1; fs.utimesSync(h, t, t); } return { r, h }; },
    limpia: () => { try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {} } };
}

let n = 0;
export const lanzaAgente = (id, desc = 'worker') => { const u = `u${++n}`, ts = new Date(Date.now() - 300e3).toISOString();
  return linea({ type: 'assistant', timestamp: ts, message: { content: [{ type: 'tool_use', id: u, name: 'Agent', input: { description: desc, prompt: 'x' } }] } })
    + linea({ type: 'user', timestamp: ts, message: { content: [{ type: 'tool_result', tool_use_id: u, content: `Async agent launched successfully.\nagentId: ${id}\noutput_file: C:\\Temp\\${id}.output` }] } }); };
export const lanzaShell = (id, command = 'npm run dev') => { const u = `u${++n}`, ts = new Date(Date.now() - 300e3).toISOString();
  return linea({ type: 'assistant', timestamp: ts, message: { content: [{ type: 'tool_use', id: u, name: 'Bash', input: { description: 'fondo', command, run_in_background: true } }] } })
    + linea({ type: 'user', timestamp: ts, message: { content: [{ type: 'tool_result', tool_use_id: u, content: `Command running in background with ID: ${id}. Output is being written to: C:\\Temp\\${id}.output` }] } }); };
export const termina = id => linea({ type: 'queue-operation', content: `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n</task-notification>` });
export const derivada = (sid, de) => linea({ type: 'mode', mode: 'normal', sessionId: sid }) + linea({ type: 'derived-from', v: 1, sessionId: sid, sessions: [{ type: 'claude_code_session', id: de, via: 'clear' }] });
