// Activa el harness para la sesión actual: guarda su ID en .claude/harness.local.json.
// Conserva la configuración existente (limit, maxGen, model, effort) y reinicia el estado de ejecución.
import fs from 'node:fs'; import path from 'node:path'; import { execSync } from 'node:child_process';
const sid = process.env.CLAUDE_CODE_SESSION_ID;
if (!sid) { console.log('ERROR: no se encontró CLAUDE_CODE_SESSION_ID; no se activó nada.'); process.exit(0); }
const dir = path.join(process.cwd(), '.claude'), file = path.join(dir, 'harness.local.json');
let cfg = {};
try { cfg = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')); } catch {}
const keep = ({ limit, maxGen, model, effort }) => Object.fromEntries(Object.entries({ limit, maxGen, model, effort }).filter(([, v]) => v !== undefined));
const st = keep(cfg);
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--limit') st.limit = Number(args[++i]);
  else if (args[i] === '--max-gen') st.maxGen = Number(args[++i]);
}
let head = null; try { head = execSync('git rev-parse HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch {}
Object.assign(st, { session: sid, gen: 1, startHead: head });
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(file, JSON.stringify(st, null, 2));
console.log(`Harness activado en la sesión ${sid.slice(0, 8)}: límite ${st.limit ?? 250000} tokens, máx. ${st.maxGen ?? 5} generaciones.` +
  (head ? '' : ' AVISO: esta carpeta no es un repo git con commits; el freno "sin avance" detendrá la sesión al llegar al límite.') +
  ' Para apagarlo: borra .claude/harness.local.json.' +
  ' Orquestador incluido: pide varios agentes en el chat y la sesión los despacha (Opus y Gemini 4 Neon).');
