// El proceso que teclea /clear y "sigue" en Herdr, contra un hc falso: cuándo espera, cuándo reintenta y cuándo avisa.
// Los escenarios corren a la vez, cada uno con su propio HOME.
import { test, describe } from 'node:test'; import assert from 'node:assert/strict'; import { spawn } from 'node:child_process';
import { entorno, hasta, duerme, HOOK } from './comun.mjs';

const A = 'aaaaaaaa-1111', N = 'cccccccc-3333', T = 'tT';
const w = { app: 'claude-code', state: 'working', title: 'x' };
const listo = nombre => { const e = entorno(nombre); e.pide(A, T); return e; };
const clears = e => e.envios().filter(l => l.endsWith('send tT /clear')).length, sigues = e => e.envios().filter(l => l.endsWith('send tT sigue')).length;
const limpiaClaude = e => e.hook(N, 'SessionStart', { source: 'clear' }, T);          // lo que hace Claude Code al recibir /clear
const retoma = e => e.hook(N, 'UserPromptSubmit', { prompt: 'sigue' }, T);             // …y al recibir "sigue"

describe('herdr-clear', { concurrency: true }, () => {
  test('camino normal: /clear, sigue, una sola vez y sin aviso', async () => {
    const e = listo('normal'); e.hook(A, 'Stop', {}, T); e.hook(A, 'Stop', {}, T);
    await hasta(() => clears(e) === 1, 15000, 'no llegó /clear'); assert.equal(sigues(e), 0, 'sigue antes de limpiar');
    limpiaClaude(e); await hasta(() => sigues(e) === 1, 8000, 'no llegó sigue'); retoma(e); await duerme(4000);
    assert.deepEqual([clears(e), sigues(e), e.avisos()], [1, 1, '']); assert.equal(e.log().match(/lanza herdr-clear/g).length, 1);
    assert.doesNotMatch(e.hcLog(), /CON_HC send/, 'send con HC_TERMINAL_ID llegaría como mensaje <hc>');
    e.limpia();
  });

  test('un Shell corriendo no frena el relevo aunque Herdr diga "working"', async () => {
    const e = listo('shell'); e.pon({ status: 'working', records: { b1: w } }); e.hook(A, 'Stop', {}, T);
    await hasta(() => clears(e) === 1, 15000, 'el Shell frenó el /clear'); limpiaClaude(e);
    await hasta(() => sigues(e) === 1, 8000, 'no llegó sigue'); retoma(e); e.limpia();
  });

  test('con un Shell corriendo, un turno nuevo sí lo detiene hasta que termina', async () => {
    const e = listo('turno'); e.pon({ status: 'working', records: { b1: w } }); e.hook(A, 'Stop', {}, T); e.hook(A, 'UserPromptSubmit', { prompt: 'espera' }, T);
    await duerme(5000); assert.equal(clears(e), 0, 'tecleó a mitad de un turno');
    e.hook(A, 'Stop', {}, T); await hasta(() => clears(e) === 1, 15000, 'no siguió al cerrar el turno'); limpiaClaude(e); retoma(e); e.limpia();
  });

  test('espera con un permiso abierto y con un agente que apareció después; no por un servidor hijo', async () => {
    const e = listo('ocupada'); e.pon({ status: 'blocked' }); e.hook(A, 'Stop', {}, T); await duerme(3500); assert.equal(clears(e), 0, 'tecleó sobre un permiso');
    e.pon({ status: 'idle', records: { a1: w } }); await duerme(4500); assert.equal(clears(e), 0, 'tecleó con un subagente');
    e.pon({ records: {}, hijas: [{ address: 't9', agent: 'agy.exe', parent: T, state: 'live' }] }); await duerme(4500); assert.equal(clears(e), 0, 'tecleó con una hija Neon');
    e.pon({ hijas: [{ address: 't9', agent: 'node', parent: T, state: 'live' }] }); await hasta(() => clears(e) === 1, 15000, 'un servidor hijo lo frenó');
    limpiaClaude(e); retoma(e); e.limpia();
  });

  test('si el /clear falla o se pierde, reintenta una vez', async () => {
    const e = listo('reintento'); e.pon({ fallan: 1 }); e.hook(A, 'Stop', {}, T);
    await hasta(() => clears(e) === 2, 25000, 'no reintentó'); limpiaClaude(e); await hasta(() => sigues(e) >= 1, 8000, 'no llegó sigue'); retoma(e);
    await duerme(3000); assert.equal(e.avisos(), ''); e.limpia();
  });

  test('si el /clear se completa después de vencer la espera, no lo repite y sí manda "sigue"', async () => {
    const e = listo('tarde'); e.hook(A, 'Stop', {}, T); await hasta(() => /no se consumió tras/.test(e.log()), 20000, 'no venció la espera');
    limpiaClaude(e); await hasta(() => sigues(e) === 1, 10000, 'la sesión limpia se quedó parada'); retoma(e);
    await duerme(1500); assert.deepEqual([clears(e), e.avisos()], [1, '']); e.limpia();
  });

  test('si falla dos veces, avisa y no teclea más', async () => {
    const e = listo('doble'); e.hook(A, 'Stop', {}, T);
    await hasta(() => e.avisos(), 30000, 'no avisó'); assert.match(e.avisos(), /terminal tT.*\/clear/); assert.deepEqual([clears(e), sigues(e)], [2, 0]); e.limpia();
  });

  test('si la sesión limpia no retoma, repite "sigue" una vez y avisa; un aviso automático no cuenta como retomar', async () => {
    const e = listo('sigue'); e.hook(A, 'Stop', {}, T); await hasta(() => clears(e) === 1, 15000, 'no llegó /clear'); limpiaClaude(e);
    e.hook(N, 'UserPromptSubmit', { prompt: '<task-notification>\n<task-id>b1</task-id>' }, T);
    await hasta(() => e.avisos(), 20000, 'no avisó'); assert.equal(sigues(e), 2); assert.match(e.avisos(), /escribe "sigue"/); e.limpia();
  });

  test('/clear a mano o relevo cancelado mientras espera: no teclea nada', async () => {
    const e = listo('mano'); e.pon({ status: 'working' }); e.hook(A, 'Stop', {}, T); await duerme(1500); limpiaClaude(e); e.pon({ status: 'idle' });
    await hasta(() => /ya se consumió/.test(e.log()), 8000, 'no lo notó'); await duerme(1000); assert.equal(e.envios().length, 0); assert.equal(e.avisos(), ''); e.limpia();
  });

  test('un solo proceso por terminal: el viejo se retira', async () => {
    const e = listo('uno'); e.pon({ status: 'working' });
    const lanza = () => spawn(process.execPath, [HOOK, '--herdr-clear', T, A], { env: e.env(T), detached: true, stdio: 'ignore' }).unref();
    lanza(); await hasta(() => /espera: status working/.test(e.log()), 8000, 'no arrancó'); lanza(); await hasta(() => /se retira/.test(e.log()), 10000, 'el viejo no se retiró');
    e.pon({ status: 'idle' }); await hasta(() => clears(e) === 1, 15000, 'no llegó /clear'); limpiaClaude(e); retoma(e); await duerme(1000); assert.equal(clears(e), 1); e.limpia();
  });

  test('sin handoff escrito al terminar el turno: se lo recuerda una vez, con la ruta', () => {
    const e = entorno('recuerda'); const { h } = e.pide(A, T, null);
    const r = e.hook(A, 'Stop', {}, T); assert.equal(r.decision, 'block'); assert.ok(r.reason.includes(h));
    assert.equal(e.hook(A, 'Stop', { stop_hook_active: true }, T), null); assert.equal(e.hook(A, 'Stop', {}, T), null, 'insistió'); assert.equal(e.envios().length, 0); e.limpia();
  });

  test('fuera de Herdr, Stop no llama a hc', () => { const e = entorno('sinherdr'); e.pide(A); e.hook(A, 'Stop'); assert.equal(e.hcLog(), ''); e.limpia(); });
});
