// Con agentes trabajando la sesión se compacta y sigue; sin agentes, pide el relevo. Shell, Monitor y servidores no cuentan.
import { test } from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs';
import { entorno, lanzaAgente, lanzaShell, termina, linea } from './comun.mjs';
import { extraerTranscript } from '../lib/trabajo-vivo.mjs';

const S = 'aaaaaaaa-1111';
const auto = { trigger: 'auto' };

test('autocompactación: pasa la primera, se bloquea la segunda sin agentes y pasa las que hagan falta con un subagente vivo', () => {
  const e = entorno('compact');
  e.estado(S, { compactions: 0 }); assert.equal(e.hook(S, 'PreCompact', auto), null, 'bloqueó la primera');
  e.estado(S, { compactions: 1 }); assert.equal(e.hook(S, 'PreCompact', auto).decision, 'block', 'dejó pasar la segunda sin agentes');
  fs.writeFileSync(e.trans(S), lanzaAgente('a1b2'));
  for (const c of [1, 2, 7]) { e.estado(S, { compactions: c }); assert.equal(e.hook(S, 'PreCompact', auto), null, `bloqueó con un subagente vivo (compactions=${c})`); }
  fs.appendFileSync(e.trans(S), termina('a1b2'));
  e.estado(S, { compactions: 2 }); assert.equal(e.hook(S, 'PreCompact', auto).decision, 'block', 'el subagente ya terminó');
  e.limpia();
});

test('un Shell de fondo no cuenta como agente; un agente de CLI lanzado por Shell sí', () => {
  const e = entorno('shell');
  fs.writeFileSync(e.trans(S), lanzaShell('bsrv', 'npx vite --port 5173'));
  e.estado(S, {}); assert.equal(e.hook(S, 'PreCompact', auto).decision, 'block');
  e.estado(S, {}); assert.equal(e.pide(S).r.decision, 'block', 'un servidor frenó el relevo');
  fs.appendFileSync(e.trans(S), lanzaShell('bneo', '~/.gemini/bin/agy.exe -p "haz algo" --model gemini-4-neon'));
  e.estado(S, {}); assert.equal(e.hook(S, 'PreCompact', auto), null, 'agy -p en Shell es un agente');
  e.limpia();
});

test('Herdr: cuentan los records de subagentes y las hijas Neon; no los Shell, las hijas servidor ni un agente ocioso', () => {
  const e = entorno('herdr'), T = 'tT';
  const pasa = () => { e.estado(S, {}); return e.hook(S, 'PreCompact', auto, T) === null; };
  const w = { app: 'claude-code', state: 'working', title: 'x' };
  e.pon({ status: 'working', records: { a1: w } }); assert.ok(pasa(), 'record de subagente');
  e.pon({ records: { b1: w } }); assert.ok(!pasa(), 'record de Shell');
  e.pon({ records: {}, hijas: [{ address: 't9', agent: 'agy.exe', name: 'neon-t20-t3', parent: T, state: 'live' }] }); assert.ok(pasa(), 'hija Neon');
  e.pon({ hijas: [{ address: 't9', agent: 'node', name: 'web', parent: T, state: 'live' }, { address: 't8', agent: 'agy.exe', name: 'neon', parent: 'tOTRO', state: 'live' },
    { address: 't7', agent: 'claude-code', parent: T, state: 'live', status: 'idle' }] }); assert.ok(!pasa(), 'servidor, hija ajena o agente ocioso');
  // Un subagente que solo queda en el transcript (sesión cerrada y reanudada) no retiene para siempre.
  fs.writeFileSync(e.trans(S), lanzaAgente('amuerto')); e.pon({ hijas: [] }); assert.ok(!pasa(), 'subagente muerto');
  e.limpia();
});

test('al tope con agentes no pide handoff; cuando terminan, sí', () => {
  const e = entorno('tope');
  fs.writeFileSync(e.trans(S), lanzaAgente('a1b2')); e.estado(S, {});
  assert.equal(e.hook(S, 'PostToolUse', { tool_name: 'Bash' }), null); assert.ok(!fs.existsSync(e.pend(S)));
  assert.match(e.log(), /no pide handoff .*subagente a1b2/);
  fs.appendFileSync(e.trans(S), termina('a1b2'));
  assert.equal(e.hook(S, 'PostToolUse', { tool_name: 'Bash' }).decision, 'block');
  e.limpia();
});

test('si lanza agentes después de la petición, el relevo se cancela y se vuelve a pedir después', () => {
  const e = entorno('cancela'), T = 'tT';
  e.pide(S, T); assert.ok(fs.existsSync(e.pend(S)));
  e.pon({ status: 'working', records: { a1: { state: 'working', title: 'nuevo' } } });
  assert.equal(e.hook(S, 'Stop', {}, T), null); assert.ok(!fs.existsSync(e.pend(S))); assert.doesNotMatch(e.log(), /lanza herdr-clear/);
  e.pon({ status: 'idle', records: {} }); assert.equal(e.pide(S, T).r.decision, 'block', 'no lo volvió a pedir');
  // Lo mismo si toca compactar antes de que termine el turno: tras compactar se le dice que sigue en esta sesión.
  e.pon({ records: { a1: { state: 'working', title: 'nuevo' } } });
  assert.equal(e.hook(S, 'PreCompact', auto, T), null); assert.ok(!fs.existsSync(e.pend(S)));
  const ctx = e.hook(S, 'SessionStart', { source: 'compact' }, T).hookSpecificOutput.additionalContext;
  assert.match(ctx, /quedó cancelado/); assert.match(ctx, /subagente a1/);
  e.limpia();
});

test('los eventos que vienen de un subagente no tocan a la sesión', () => {
  const e = entorno('sub'); e.estado(S, {});
  assert.equal(e.hook(S, 'PostToolUse', { tool_name: 'Bash', agent_id: 'a1' }), null); assert.ok(!fs.existsSync(e.pend(S)));
  e.limpia();
});

test('el tope por defecto es la ventana de autocompactación (250k)', () => {
  const e = entorno('ventana'), x = { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '250000' };
  e.estado(S, { ctx: 240000, handoffAt: undefined }); assert.equal(e.hook(S, 'PostToolUse', { tool_name: 'Bash' }, null, x), null);
  e.estado(S, { ctx: 250001, handoffAt: undefined }); assert.match(e.hook(S, 'PostToolUse', { tool_name: 'Bash' }, null, x).reason, /tope 250000/);
  e.limpia();
});

test('transcript: tareas, TaskStop, crons (borrados antes y después de la petición, durables, vencidos) y wakeups', () => {
  const e = entorno('trans'), now = Date.now(), ts = d => new Date(now - d).toISOString(), req = now - 5000;
  const uso = (id, name, input, d = 60e3) => linea({ type: 'assistant', timestamp: ts(d), message: { content: [{ type: 'tool_use', id, name, input }] } });
  const res = (id, content, tur, d = 55e3) => linea({ type: 'user', timestamp: ts(d), toolUseResult: tur, message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } });
  const cron = (id, cid, extra = {}, next = now + 3600e3) => uso(id, 'CronCreate', { cron: '13 21 * * *', recurring: false, prompt: `p-${cid}` }) + res(id, 'ok', { id: cid, humanSchedule: 'x', recurring: false, durable: false, nextFireAt: next, ...extra });
  fs.writeFileSync(e.trans(S), lanzaAgente('avivo', 'F1h pies') + lanzaShell('bvivo', 'python render.py') + lanzaShell('bfin')
    + uso('s1', 'TaskStop', { task_id: 'bfin' }) + res('s1', 'Successfully stopped task: bfin')
    + cron('c1', 'c1111111') + cron('c2', 'c2222222') + cron('c3', 'c3333333', { durable: true, recurring: true }) + cron('c4', 'c4444444', {}, now - 600e3)
    + uso('d2', 'CronDelete', { id: 'c2222222' }, 30e3) + uso('d1', 'CronDelete', { id: 'c1111111' }, 1000)
    + uso('w1', 'ScheduleWakeup', { reason: 'build', delaySeconds: 900 }) + res('w1', 'ok', { scheduledFor: now + 900e3 }));
  const r = extraerTranscript(e.trans(S), { ignorarCronDeleteDesde: req, ahora: now });
  assert.deepEqual(r.tasks.map(t => [t.id, t.agente]).sort(), [['avivo', true], ['bvivo', false]]);
  assert.equal(r.tasks.find(t => t.id === 'avivo').description, 'F1h pies');
  assert.deepEqual(r.crons.map(c => c.id), ['c1111111']); assert.equal(r.wakeups.length, 1);
  e.limpia();
});
