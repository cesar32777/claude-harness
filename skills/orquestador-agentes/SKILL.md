---
name: orquestador-agentes
description: Orquestador estilo Antigravity para Claude Code. La sesión (modelo frontera, Fable u Opus) actúa como Manager y despacha workers Opus (herramienta Agent) y Gemini 4 Neon (CLI de Antigravity), con artefactos en disco (task.md, implementation_plan.md, walkthrough.md), worktrees y verificación en contexto limpio. Úsala cuando el usuario pida en el chat varios agentes, subagentes, workers, trabajo en paralelo u orquestar, o para proyectos de varios frentes (un hito, un ADR, un plan largo) que no caben en una sola sesión.
argument-hint: "Objetivo, o ruta del handoff/ADR que lo describe"
---

# Orquestador de agentes (Claude Code)

La sesión que carga esta skill es el **Manager**: solo delega y revisa. Lo que pida el usuario va a un worker, aunque sea chico; si cambia archivos de otro proyecto, a una sesión nueva en ese proyecto (§3.2). Al Manager le quedan: hablar con el usuario y contestar con lo que ya sabe, escribir briefs, llevar `.orchestrator/`, vigilar y parar agentes, revisar entregas (reporte, evidencia y la comprobación barata), y hacer el commit, el push y la publicación (fase 3, paso 4).

**Roles fijos:** el Manager es el modelo frontera de la sesión (Fable u Opus). Los workers son solo **Opus** (herramienta `Agent`, `model: "opus"`) y **Gemini 4 Neon** (§3.1). No se despachan workers `sonnet`, `haiku` ni `fable`, salvo que el usuario lo pida en el chat.

**Se carga sola:** el usuario no escribe un comando aparte. Cuando en el chat pida varios agentes, subagentes, trabajo en paralelo u orquestar, el modelo carga esta skill y sigue este ciclo.

## 0. Precedencia
1. El `AGENTS.md` del workspace y el `~/.claude/CLAUDE.md` mandan sobre esta skill: Git, commits, carpetas protegidas, modelos fijados y pasos que solo hace el usuario.
2. Si una regla del proyecto choca con esta skill, se sigue la del proyecto y se avisa en una línea.
3. Si el usuario pide otra cosa en el chat, eso manda.

## 1. Presupuesto de contexto
El contexto del Manager es el recurso escaso. Todo lo que no sea una decisión se queda en disco o en el subagente.
- **Tope y handoff: los maneja el plugin `harness`**. Con workers trabajando, la sesión se compacta y sigue siendo la misma: sus resultados llegan aquí, no se relanzan. Sin workers, al llegar al tope el harness pide el handoff y se sigue su instrucción tal cual, en la ruta que indique; el handoff apunta a `.orchestrator/task.md` en vez de copiar el plan. En la app de escritorio, el relevo solo es automático si se sigue §4.1.
- **Estado en disco:** `.orchestrator/` (§2) es la memoria. Si la sesión se compacta o se corta, se retoma leyendo `task.md` y nada más. Por eso `task.md` se actualiza al cerrar cada lote, no al final.
- **Lecturas del Manager:**
  - no leer archivos grandes ni diffs completos: usar `git diff --stat`, `grep -n` y rangos con `sed -n`;
  - los archivos que el `AGENTS.md` declara grandes, nunca.
- **Reportes de los subagentes:** como máximo 25 líneas, con veredicto, archivos tocados, comandos ejecutados y su salida recortada a lo que prueba el resultado. Pedirlo en cada brief.
- **Briefs:** como máximo unas 60 líneas. Rutas y secciones, no contenido pegado. El subagente lee lo que necesita.
- **Tamaño de cada tarea:** que un worker la cierre leyendo unos 8 archivos o menos. Si no cabe, se parte en tareas más chicas.

## 2. Artefactos (`.orchestrator/`)
Van en la raíz del workspace. La primera vez que se crean, agregar `.orchestrator/` al `.gitignore`: son estado de trabajo, no se versionan. Si el `AGENTS.md` dice dónde van los pendientes, se respeta.
- **`task.md`:** checklist viva. Cada tarea es una línea `[ ]` pendiente, `[/]` en curso, `[x]` verificada o `[!]` bloqueada (con motivo), con su id (`T1`, `T2`…), modelo, worktree y dependencias. Las tareas que solo puede hacer el usuario se marcan `👤`.
- **`implementation_plan.md`:** una sección por tarea. Lleva el objetivo, los archivos que toca, la interfaz o contrato, los riesgos y un **criterio de aceptación ejecutable** (un comando, una captura o una medición), no una descripción.
- **`walkthrough.md`:** evidencia por tarea cerrada: comandos ejecutados, salida real recortada y `git diff --stat`. Sin evidencia ejecutable, la tarea no está `[x]`.

## 3. Elegir quién hace cada tarea
Se decide tarea por tarea, de la opción más barata a la más cara. Se sube de nivel solo cuando la de abajo no alcanza.

| Señal de la tarea | Quién | `model` | `effort` |
|---|---|---|---|
| Tarea chica: hasta unas 5 llamadas con objetivo conocido, edición de hasta unas 15 líneas en un archivo, correr un comando. Búsqueda de solo lectura: mapear archivos, inventarios, encontrar dónde vive algo | **agente Neon** (§3.1) | `gemini-4-neon` | `low` |
| Ejecución pesada y acotada que no necesita skills, MCP ni navegador de Claude Code: leer mucho, implementar una tarea ya definida, ediciones mecánicas, investigar en la web | **agente Neon** (§3.1) | `gemini-4-neon` | `medium` (`high` si es difícil) |
| Tarea chica o acotada, con archivos exactos y pasos claros, que necesita skills, MCP o el navegador de Claude Code | worker | `opus` | `low` |
| Diseño, lógica nueva multiarchivo, rendimiento, bug sin causa conocida, integración entre frentes | worker | `opus` | `medium` |
| Verificar un cambio multiarchivo o visual; segundo intento de una tarea `opus` que falló | verificador o worker | `opus` | `high` |

Reglas del enrutamiento:
- **Primera pregunta del Manager:** ¿el plan ya resolvió el cómo? Si sí, y el worker solo ejecuta contra un criterio de aceptación, va a Neon (u `opus` `low` si necesita herramientas de Claude Code). Si el worker tiene que decidir (causa desconocida, diseño, elegir entre enfoques), va a `opus`. Cuando se pueda, el Manager razona en `implementation_plan.md` para que la tarea baje de nivel.
- **Parámetros del `Agent`:** `model` acepta `"haiku"`, `"sonnet"`, `"opus"` o `"fable"` (no IDs como `claude-opus-5-5`). Siempre se pone explícito: sin `model`, el worker usa `CLAUDE_CODE_SUBAGENT_MODEL` si está en `~/.claude/settings.json` (o el modelo de la sesión), que no siempre es el que pide la tabla. `effort` va explícito porque esta skill lo pide.
- **Modelo fijado por el proyecto:** si el `AGENTS.md` fija modelo o effort, se usa ese, salvo que el usuario autorice la tabla de arriba.
- **Escalado:**
  1. Si una tarea falla, se reintenta una vez con el mismo modelo y el error exacto.
  2. Si vuelve a fallar, se sube un nivel (Neon → `opus` `medium` → `opus` `high`).
  3. Al tercer fallo se para y se le lleva al usuario el diagnóstico.
- **`sonnet`, `haiku` y `fable`:** no se usan para workers salvo que el usuario lo pida.
- **Concurrencia:** como máximo 4 workers a la vez, y solo si no comparten archivos. Si dos tareas tocan el mismo archivo, van en serie.
- **`Workflow`:** no se usa salvo que el usuario lo pida con sus palabras. El despacho normal es con `Agent`.
- **Esfuerzo:** `xhigh` y `max` nunca, en ningún modelo. Según benchmarks de terceros, cuestan el doble o el triple por 1–4 puntos.

### 3.1 Agentes Neon (Gemini 4 Neon vía Antigravity)
Solo si la máquina tiene Antigravity con `~/.gemini/bin/agy.exe`; si no, esas filas de la tabla pasan a `opus` `low`.
Gastan la cuota de Google AI Pro (sesión de Antigravity), no la de Claude. No se usan los modelos Claude que ofrece Antigravity.
- **Lanzar** (en Herdr aparece como hija de la sesión en el sidebar; `--outlive-parent` evita que muera si se cierra la terminal padre):
  `hc run --bg --outlive-parent --no-notify --name neon-$HC_TERMINAL_ID-t<id> --cwd "<worktree o carpeta>" -- ~/.gemini/bin/agy.exe -p "<brief>" --model gemini-4-neon --effort medium`
  Se lanza con Bash. El nombre va en minúsculas (`hc` rechaza mayúsculas) y lleva la terminal del Manager para no chocar con el de otra sesión.
  Fuera de Herdr (`HC_TERMINAL_ID` vacío): el mismo `agy` con Bash en `run_in_background`. En la app de escritorio, en primer plano (§4.1).
- **Aislamiento:** `isolation: "worktree"` no aplica. Si escribe código, el Manager crea el worktree (`git worktree add`) y se lo pasa en `--cwd`. La integración sigue §4 fase 3.
- **Dónde escribe:** solo dentro de `--cwd`, aunque puede leer fuera. Su `estado.log` también va ahí:
  - con worktree: `<worktree>/estado.log` (la fase 3 lo deja fuera del patch);
  - sin worktree, en este proyecto: `--cwd` en la raíz y `.orchestrator/T<id>/estado.log`;
  - consulta sobre otro proyecto: `--cwd` en `.orchestrator/T<id>/` de este (crearla antes), el log ahí, y el otro proyecto se lee por ruta absoluta, sin escribir nada en él.
- **Esperar y leer:** `hc wait --children all --json`, siempre con `run_in_background: true` aunque la tarea sea corta: en primer plano el Manager no puede atender un «páralo». La única excepción es la app de escritorio (§4.1). Da el `exit_code` de cada hija; la respuesta se lee con `hc read <t> | tail`. Un modelo inválido sale con código 1. Tras un `/clear` la terminal es la misma, así que las hijas siguen siendo suyas.
- **Brief:** el de tarea definida (§4 fase 2, paso 4, con tiempo esperado y `estado.log`), con rutas absolutas, terminado en «responde solo con el reporte o el error». Neon arranca en frío.
- **Vigilar y parar (fase 2, pasos 8 y 9):** igual, pero con `hc kill <t>` en vez de `TaskStop`. Como freno extra, `--print-timeout <tiempo esperado × 2>m`.
- **Concurrencia:** cuenta dentro del máximo de 4 workers.
- **Siempre `-p`, nunca `-i`:** en una carpeta nueva (un worktree, por ejemplo), `-i` se queda en «Trust this folder?» y no avanza; `-p` no pregunta.
- **Probado:**
  - en `-p` ejecuta comandos de shell y edita archivos dentro de `--cwd` sin pedir permiso, y lee fuera;
  - escribir fuera de `--cwd` no es confiable: la consola da «Acceso denegado», y la herramienta de archivos depende del destino: escribió en un repo de Git, pero en otra carpeta cortó toda la tarea, sin respuesta y con código 0 («a tool required the "write_file" permission that headless mode cannot prompt for»). En la carpeta temporal del usuario sí deja: una prueba ahí no detecta el fallo;
  - tres en paralelo y rutas con espacios funcionan;
  - `--effort medium` aplica (la barra dice «Gemini 4 Neon · medium»);
  - `--print-timeout` corta y sale con código 3;
  - si muere el programa padre, la hija muere con él; con `--outlive-parent`, no;
  - sin `--no-notify`, Herdr escribe en la sesión padre, al terminar, una nota con el código de salida y las últimas líneas (llega como mensaje del usuario).
- **Ojo:** un comando que pide confirmación en la consola (p. ej. `Invoke-WebRequest` en PowerShell 5.1) deja al agente esperando para siempre, y Herdr no lo marca. Lo detecta el paso 8, por falta de líneas nuevas en `estado.log`.

### 3.2 Tareas que cambian otro proyecto
Si lo que pide el usuario cambia archivos de otro proyecto, no va a un subagente de esta sesión: el Manager abre solo, sin pedir otro permiso, una sesión nueva de Claude en el workspace de Herdr de ese proyecto. Es una por encargo, aunque ya haya otras abiertas ahí; esas no se reutilizan ni se interrumpen. Las consultas de solo lectura sobre otro proyecto siguen yendo a un worker normal.
1. **Encargo** en `<proyecto>/docs/handoffs/AAAA-MM-DD-<tema>.md`: objetivo, restricciones y criterio de aceptación. Nombra la sesión de la que viene y dice que preguntas, OK de commit y resultado van con el usuario en la sesión nueva. No fija modelo ni effort: la sesión nueva elige con la tabla de §3. Si el usuario los pidió, se ponen y se dice que los pidió él.
2. **Buscar el espacio** con `herdr-app ls`: en `.spaces[]` con `machine` null, primero por `name` (la carpeta del proyecto) y luego por `folder`, que puede apuntar a otro proyecto.
3. **Abrir** con Bash (no PowerShell) y rutas con `/`:
   - si el espacio existe: `herdr-app do tab.new --space "<id>" --folder "<proyecto>" --name "<tema>" --argv '["claude"]' --task "<mensaje>" --focus false`
   - si no: `herdr-app do space.new --name "<proyecto>" --folder "<proyecto>" --argv '["claude"]' --task "<mensaje>" --focus false`
   - `<mensaje>`, sin comillas dobles porque lo cortan: «Lee este archivo y haz lo que pide: <ruta del encargo>. Si no existe, detente y avisa; no busques otro.»
4. **Comprobar** que arrancó y leyó el encargo, con el `terminal` que devuelve: `hc wait <terminal> --timeout 60` y `hc read <terminal> --lines 0`. Si `hc wait` devuelve `idle` con `turn` 0, aún no empezaba: repetir los dos. Si vence el plazo y sigue trabajando, no es un fallo. Si aparece «Trust this folder?» o un permiso, no lo acepta: avisa al usuario.
5. **Decirle al usuario** en qué workspace y pestaña quedó, y anotarlo en `task.md`. No es un worker: no se vigila ni cuenta en el máximo de 4. Si pide pararla desde aquí, fase 2, paso 9, con `hc kill <terminal>`.
6. **Sin Herdr** (`HC_TERMINAL_ID` vacío o sin `herdr-app`): dejar el encargo escrito y decirle al usuario en qué carpeta abrir la sesión. No ofrecer hacerlo desde esta sesión, tampoco con un worker.

## 4. Ciclo

### Fase 1 — Reconocer y planear
1. Leer el objetivo (argumento, handoff o ADR) y las reglas del proyecto (`AGENTS.md`).
2. Mapear lo que falte, siempre con un worker de solo lectura (agente Neon, `--effort low`). El Manager lee solo las reglas, el encargo y lo que necesite para escribir el brief.
3. Escribir `implementation_plan.md` y `task.md`. Marcar las dependencias, las tareas que corren en paralelo y las `👤`.
4. **Pedir OK al usuario solo si el plan incluye algo irreversible o hacia afuera**: commits o push cuando el proyecto lo exige, migraciones o borrados, publicar, crear cuentas, gastar créditos o dinero, tocar carpetas protegidas. Si no, pasar a la fase 2.

### Fase 2 — Despachar
1. Lanzar en **un solo mensaje** las tareas independientes del lote.
2. Cada worker que escribe código va con `isolation: "worktree"`.
3. **Brief para `opus`:** objetivo, archivos y secciones relevantes, restricciones del proyecto que le tocan, criterio de aceptación y formato del reporte. Sin microgestionar pasos.
4. **Brief para Neon u `opus` `low` (tarea definida):** archivos exactos, pasos numerados, criterio de aceptación y formato del reporte.
5. **Todo brief que escribe código incluye:**
   - «No hagas commit ni push; deja los cambios sin commitear en tu worktree», salvo que el proyecto permita commits en ramas temporales;
   - el comando que prueba el criterio de aceptación, y que su salida va en el reporte;
   - lo que no debe tocar.
6. **Todo brief, escriba código o no, incluye:**
   - el **tiempo esperado** de la tarea en minutos;
   - la ruta de un `estado.log` (en la carpeta de trabajo de la tarea; para Neon, §3.1) donde el worker anota una línea con la hora al empezar cada paso y antes de cada espera: qué espera y hasta cuándo. Ahí mismo anota el PID de cada proceso que deje corriendo;
   - «Toda espera lleva plazo. Si te falta una respuesta, un permiso o un recurso (GPU, puerto, candado) y no llega en el plazo, termina con `BLOQUEADO: <qué falta>`; no te quedes esperando».
7. Marcar `[/]` en `task.md` al despachar, con la hora, el tiempo esperado y la ruta del `estado.log`. Si la sesión se corta, con eso se sabe hasta dónde llegó cada worker.
8. **Vigilar:** al despachar, programar con `CronCreate` (`recurring: false`) una revisión a la hora en que se cumple el tiempo esperado de cada worker. Al dispararse, si el worker no ha reportado:
   - leer la última línea de su `estado.log`;
   - si hay una línea de los últimos 10 minutos, reprogramar la revisión una vez;
   - si no, cortarlo (`TaskStop`), marcar `[!]` en `task.md` con el último paso anotado y avisarle al usuario qué pasó. Un worker callado después de su tiempo esperado se trata como atorado, no como «sigue trabajando».
9. **Parar es parar:** si el usuario pide parar a un agente («que lo pare», «ya no debería de jalar»), el Manager lo hace de inmediato, sin esperar la revisión del paso 8:
   - detenerlo con `TaskStop` (Neon: `hc kill <t>`) y cerrar los procesos que dejó corriendo: solo los suyos, por id (los PID de su `estado.log`);
   - comprobar que el agente y sus procesos pararon, marcar `[!]` en `task.md` («parado por el usuario») y solo entonces reportarlo;
   - `SendMessage` no sirve para parar: queda en cola y el agente solo lo lee entre un paso y otro. Un mensaje en cola se reporta como «en cola», no como «ya le avisé», hasta ver en su `estado.log` o reporte que lo leyó;
   - si hace falta su reporte, el Manager reúne lo que dejó en disco; no lo relanza sin orden del usuario.

### 4.1 En la app de escritorio (pestaña Code)
Se sabe que es la app porque están las herramientas `mcp__ccd_session__*`. La app no deja abrir sesiones (`start_session`) en un turno que empezó con un aviso automático: el fin de un worker de fondo, un `CronCreate` o el mensaje de otra sesión. El relevo del harness necesita abrir una, así que en la app todo el ciclo corre dentro del turno en que el usuario dio la orden (probado el 4-dic-2026):
- Workers con `Agent` en primer plano (`run_in_background: false` explícito), en paralelo en un solo mensaje. El turno sigue abierto mientras trabajan.
- Nada en segundo plano: ni Bash con `run_in_background`, ni `Monitor`, ni `CronCreate`. El paso 8 de la fase 2 no aplica; el freno es el tiempo esperado del brief y «toda espera lleva plazo».
- Neon: Bash en primer plano con `timeout: 600000` y `--print-timeout 9m`. Si la tarea pasa de 9 minutos, se parte o va a `opus` con `Agent`.
- El turno no se cierra entre lotes (§5): se integra, se verifica y se despacha el siguiente lote en el mismo turno. Solo se cierra para una pregunta al usuario o al terminar.
- Si aun así el handoff cae en un turno automático, el harness pide dejarlo como tarjeta de un clic (`own_initiative`).

### Fase 3 — Integrar y verificar
1. **Integrar** cada worktree con cambios en una rama de integración que salga de la rama base. La ruta del worktree viene en el resultado del `Agent`. El Manager aplica el patch; si hay conflicto, lo resuelve un worker.
   ```bash
   git -C <worktree> add -N . && git -C <worktree> diff -- . ':!estado.log' > .orchestrator/T<id>.patch
   git apply --3way .orchestrator/T<id>.patch
   ```
2. **Verificar** con el nivel que pida el riesgo:
   - **Criterio binario y barato** (un test o un comando): lo corre el Manager.
   - **Cambio multiarchivo, visual o de rendimiento:** un verificador en contexto limpio (`opus` `high`, u `opus` `medium` si es mecánico). Su único input es la sección del plan, la lista de archivos de `git diff --stat` y la instrucción de leer el diff él mismo y ejecutar build, tests y la comprobación visual (navegador o captura) que diga el proyecto.
3. **Si falla:** se reasigna con la salida exacta del fallo, según las reglas de escalado de §3.
4. **Commit, push, publicación y actualización de lo instalado:** los hace el Manager, no un worker, después de revisar el cambio y con el OK del usuario en su sesión; un worker no puede comprobar ese OK. Para pedirlo se le muestra `git diff --stat` y se espera, una vez por commit; si el proyecto no exige OK para commits, se sigue su regla.
   - El worker deja listo lo demás: versión, notas, pruebas y comandos. En la sesión nueva de §3.2, esa sesión pide su propio OK y publica ella.

### Fase 4 — Cerrar
1. Marcar `[x]` solo lo verificado y escribir la evidencia en `walkthrough.md`.
2. Limpiar los worktrees ya integrados y sus `.patch`.
   - `git worktree remove --force <ruta>`: el worktree sigue con los cambios sin commitear, así que sin `--force` Git se niega.
   - `git branch -D <rama-temporal>`.
   - Nunca se hace esto antes de comprobar que el patch se aplicó.
3. Mandar a un worker a actualizar la documentación que el proyecto mantenga (por ejemplo `docs/estado-del-proyecto.md`, en su lugar).
4. Seguir el protocolo de cierre del proyecto: `git status` y proponer el push.

## 5. Continuidad sin pedir permiso de más
- Mientras haya tareas reversibles `[ ]` sin bloqueo, no se cierra el turno con «¿continúo?»: se despacha el siguiente lote.
- **Se para y se pregunta**, en una sola pregunta, cuando:
  - sigue un paso `👤`;
  - toca un OK de commit;
  - una acción es irreversible o hacia afuera;
  - una tarea va en su tercer fallo;
  - un worker termina con `BLOQUEADO` o se cortó por atorado (Fase 2, paso 8) y el Manager no puede darle lo que falta;
  - el entorno de verificación da resultados incoherentes o necesita una acción del usuario.
- El reporte al usuario lleva qué quedó verificado y con qué evidencia, y qué quedó sin verificar. No va una lista de próximos pasos que el Manager pudo haber despachado.

## 6. Rechazar reportes sin evidencia
Un worker que dice «funciona» o «los tests pasan» sin pegar la salida del comando no cierra la tarea: se le devuelve una vez pidiendo la salida. Un verificador que no ejecutó nada cuenta como no verificado.
