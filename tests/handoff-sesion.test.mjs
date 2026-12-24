// Cada sesión escribe y recibe su propio handoff, aunque haya varios managers en la misma carpeta (CLI, Herdr y app).
import { test } from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs'; import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { entorno, lanzaAgente, lanzaShell, termina, derivada, linea } from './comun.mjs';

const A = 'aaaaaaaa-1111', B = 'bbbbbbbb-2222', N = 'cccccccc-3333', M = 'dddddddd-4444';
const ctxDe = o => o?.hookSpecificOutput?.additionalContext ?? '';
const START = 'mcp__ccd_session__start_session';

test('el handoff va en docs/handoffs/sesiones con el id de la sesión, fuera de git y sin tocar .gitignore', () => {
  const e = entorno('ruta'); execFileSync('git', ['init', '-q'], { cwd: e.ROOT });
  const { r, h } = e.pide(A), f = path.relative(e.ROOT, h).replace(/\\/g, '/');
  assert.match(f, /^docs\/handoffs\/sesiones\/\d{4}-\d\d-\d\d-aaaaaaaa\.md$/); assert.ok(r.reason.includes(h), 'la petición no dice la ruta');
  e.pide(B);
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: e.ROOT, encoding: 'utf8' }), '', 'git ve los handoffs');
  assert.equal(fs.readFileSync(path.join(e.ROOT, '.git/info/exclude'), 'utf8').match(/handoffs\/sesiones/g).length, 1, 'regla repetida');
  assert.ok(!fs.existsSync(path.join(e.ROOT, '.gitignore')) && !fs.existsSync(path.join(e.ROOT, 'HANDOFF.md')));
  e.limpia();
});

test('Herdr: dos managers en la misma carpeta, cada pestaña recibe el suyo y el archivo se conserva', () => {
  const e = entorno('dos'); const a = e.pide(A, 't1', 'HANDOFF-A'), b = e.pide(B, 't2', 'HANDOFF-B');
  const ca = ctxDe(e.hook(N, 'SessionStart', { source: 'clear' }, 't1')); assert.ok(ca.includes('HANDOFF-A') && !ca.includes('HANDOFF-B'), ca);
  const cb = ctxDe(e.hook(M, 'SessionStart', { source: 'clear' }, 't2')); assert.ok(cb.includes('HANDOFF-B') && !cb.includes('HANDOFF-A'), cb);
  assert.ok(fs.existsSync(a.h) && fs.existsSync(b.h)); assert.ok(!fs.existsSync(e.pend(A)) && !fs.existsSync(e.pend(B)));
  assert.equal(e.hook(N, 'SessionStart', { source: 'clear' }, 't1'), null, 'lo entregó dos veces');
  e.limpia();
});

test('Herdr: un /clear en otra pestaña o una sesión nueva en la carpeta no reciben el handoff ajeno', () => {
  const e = entorno('ajena'); e.pide(A, 't1');
  assert.equal(e.hook(N, 'SessionStart', { source: 'clear' }, 't5'), null); assert.equal(e.hook(M, 'SessionStart', { source: 'startup' }, 't1'), null);
  assert.equal(e.hook(M, 'UserPromptSubmit', { prompt: 'hola' }, 't1'), null);
  fs.writeFileSync(e.trans(N), derivada(N, B)); assert.equal(e.hook(N, 'SessionStart', { source: 'clear' }, 't1'), null, 'viene de otra sesión');
  assert.ok(fs.existsSync(e.pend(A))); e.limpia();
});

test('fuera de Herdr: la línea derived-from decide; sin ella y con varios pendientes, pregunta en vez de adivinar', () => {
  const e = entorno('cli'); e.pide(A, null, 'HANDOFF-A'); e.pide(B, null, 'HANDOFF-B');
  const varios = ctxDe(e.hook(N, 'SessionStart', { source: 'clear' })); assert.match(varios, /pregunta al usuario cuál/); assert.ok(varios.includes('aaaaaaaa') && varios.includes('bbbbbbbb'));
  fs.writeFileSync(e.trans(N), derivada(N, A)); assert.ok(ctxDe(e.hook(N, 'SessionStart', { source: 'clear' })).includes('HANDOFF-A'));
  assert.ok(ctxDe(e.hook(M, 'SessionStart', { source: 'clear' })).includes('HANDOFF-B'), 'con uno solo, lo entrega');
  e.limpia();
});

test('app: el primer mensaje "sigue" sin transcript lo recibe; otro texto y la sesión vieja no', () => {
  const e = entorno('app'); e.pide(A, null, 'HANDOFF-A'); const sin = { sinTranscript: true };
  assert.equal(e.hook(N, 'SessionStart', { source: 'startup', ...sin }), null);
  assert.equal(e.hook(N, 'UserPromptSubmit', { prompt: 'hola', ...sin }), null); assert.equal(e.hook(A, 'UserPromptSubmit', { prompt: 'sigue' }), null);
  assert.ok(ctxDe(e.hook(N, 'UserPromptSubmit', { prompt: 'sigue', ...sin })).includes('HANDOFF-A'));
  e.pide(B, null, 'HANDOFF-B'); fs.writeFileSync(e.trans(M), derivada(M, B));
  assert.ok(ctxDe(e.hook(M, 'UserPromptSubmit', { prompt: 'otra cosa' })).includes('HANDOFF-B'), 'segundo mensaje con derived-from');
  e.limpia();
});

test('la sesión limpia recibe los Shell vivos, las hijas de Herdr y los crons de la anterior', () => {
  const e = entorno('vivo'), ts = new Date(Date.now() - 20e3).toISOString();
  fs.writeFileSync(e.trans(A), lanzaShell('bsrv') + lanzaShell('bfin') + termina('bfin')
    + linea({ type: 'assistant', timestamp: ts, message: { content: [{ type: 'tool_use', id: 'k1', name: 'CronCreate', input: { cron: '30 22 * * *', recurring: true, prompt: 'Revisar build' } }] } })
    + linea({ type: 'user', timestamp: ts, toolUseResult: { id: 'cab12345', recurring: true }, message: { content: [{ type: 'tool_result', tool_use_id: 'k1', content: 'ok' }] } }));
  e.pon({ hijas: [{ address: 't9', agent: 'node', name: 'web', parent: 't1', state: 'live' }] });
  e.estado(A, {}); e.pide(A, 't1');
  const c = ctxDe(e.hook(N, 'SessionStart', { source: 'clear' }, 't1'));
  assert.ok(c.includes('comando bsrv') && c.includes('C:\\Temp\\bsrv.output') && !c.includes('bfin'), c);
  assert.ok(c.includes('t9 (web)') && c.includes('30 22 * * *') && c.includes('Revisar build'), c);
  e.limpia();
});

test('app: start_session se permite solo para el handoff pedido y nunca en modo auto; lleva las tareas vivas', () => {
  const e = entorno('start');
  const pre = (pm, tool = START) => e.hook(A, 'PreToolUse', { tool_name: tool, permission_mode: pm, tool_input: { prompt: 'HANDOFF', title: 't' } })?.hookSpecificOutput;
  e.estado(A, {}); assert.equal(pre('acceptEdits'), undefined, 'sin petición');
  fs.writeFileSync(e.trans(A), lanzaShell('bsrv')); e.estado(A, { requestedAt: Date.now() });
  assert.equal(pre('auto'), undefined); assert.equal(pre('acceptEdits', 'mcp__ccd_session_mgmt__archive_session'), undefined);
  const r = pre('acceptEdits'); assert.equal(r.permissionDecision, 'allow'); assert.ok(r.updatedInput.prompt.startsWith('HANDOFF') && r.updatedInput.prompt.includes('comando bsrv')); assert.equal(r.updatedInput.title, 't');
  e.limpia();
});

test('app: tras start_session la vieja bloquea los avisos automáticos, no al usuario; la tarjeta own_initiative no suelta el pendiente', () => {
  const e = entorno('avisos'); const ups = p => e.hook(A, 'UserPromptSubmit', { prompt: p })?.decision;
  const post = text => e.hook(A, 'PostToolUse', { tool_name: START, tool_input: { prompt: 'handoff' }, tool_response: [{ type: 'text', text }] });
  e.pide(A); post('Proposed "Continúa: x" as a card (task_id: task_9).'); assert.ok(fs.existsSync(e.pend(A))); assert.equal(e.estado(A).relevo, undefined);
  assert.equal(ups('<system-reminder>\nThe session finished a turn.'), undefined, 'bloqueó sin relevo');
  post('Started session "Continúa: x" (session_id: local_abc-123, name: x).'); assert.ok(!fs.existsSync(e.pend(A)));
  assert.equal(ups('<system-reminder>\nThe session finished a turn.'), 'block'); assert.equal(ups('<task-notification>\n<task-id>a9</task-id>'), 'block');
  assert.equal(ups('oye, ¿cómo va? <task-notification>'), undefined);
  e.limpia();
});

test('instrucciones: en modo auto, archivo y /clear; fuera de auto conserva start_session; en Herdr no le pide nada al usuario', () => {
  const e = entorno('instr'); const r = (pm, t = null) => { e.estado(A, {}); return e.pide(A, t, null, { permission_mode: pm }).r.reason; };
  assert.ok(/Escribe \/clear y luego 'sigue'/.test(r('auto')) && !/user_asked/.test(r('auto')));
  assert.ok(/user_asked/.test(r('default')) && /own_initiative/.test(r('default')));
  assert.ok(/Herdr limpiará/.test(r('auto', 't1')) && !/Escribe \/clear/.test(r('auto', 't1')));
  e.limpia();
});
