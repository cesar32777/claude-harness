// Hook UserPromptSubmit (0.10.0): si el usuario pide en el chat varios agentes, subagentes, workers,
// trabajo en paralelo u orquestar, inyecta la orden de cargar la skill harness:orquestador-agentes antes
// de cualquier otra herramienta. La instrucción del comando /harness:activar sola no bastó en la prueba
// (el modelo empezaba a explorar sin cargarla). Apagar: HARNESS_OFF=1 o "auto": false en .claude/harness.local.json.
import fs from 'node:fs';
import path from 'node:path';

export const PIDE_AGENTES = /\bsub-?agentes?\b|\bagentes\b|\bworkers?\b|\ben paralelo\b|\borquest/i;

if (process.env.HARNESS_OFF === '1') process.exit(0);
let s = ''; process.stdin.on('data', d => s += d).on('end', () => {
  let j; try { j = JSON.parse(s); } catch { return; }
  if (j.agent_id || !PIDE_AGENTES.test(j.prompt ?? '')) return;
  if (/^\s*\/harness:orquestador-agentes\b/.test(j.prompt)) return;   // ya la lanzó el usuario
  let st = {}; try { st = JSON.parse(fs.readFileSync(path.join(j.cwd ?? '.', '.claude', 'harness.local.json'), 'utf8').replace(/^﻿/, '')); } catch {}
  if (st.auto === false) return;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext:
    'harness: el usuario pide varios agentes. Antes de cualquier otra herramienta, carga la skill `harness:orquestador-agentes` ' +
    '(herramienta Skill) y sigue su ciclo: tú eres el Manager y despachas workers Opus (Agent, model "opus") y Gemini 4 Neon (agy). ' +
    'Si el mensaje solo menciona agentes sin pedir que trabajen (p. ej. habla del propio harness), ignora este aviso.' } }));
});
