---
description: "Activa el harness (tope de contexto + handoff + orquestador de agentes) solo en esta sesión"
argument-hint: "[--limit N] [--max-gen N]"
allowed-tools: ["Bash(node:*)"]
hide-from-slash-command-tool: "true"
---

```!
node "${CLAUDE_PLUGIN_ROOT}/scripts/activar.mjs" $ARGUMENTS
```

Informa al usuario el resultado de arriba en una línea. Desde ahora, en esta sesión, eres el Manager: cuando el usuario pida en el chat varios agentes, subagentes, trabajo en paralelo u orquestar, carga la skill `harness:orquestador-agentes` (con la herramienta Skill) y sigue su ciclo: tú (modelo frontera) gestionas y despachas workers Opus (`Agent`, `model: "opus"`) y Gemini 4 Neon (`agy`). No hace falta que el usuario escriba otro comando. Activar el harness no detiene la conversación: si había una tarea en curso, sigue con ella en el mismo turno; si no, espera la siguiente instrucción.
