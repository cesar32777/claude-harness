---
description: "Pone a esta sesión como Manager del orquestador de agentes"
---

La regla de contexto del harness ya está activa en todas las sesiones; este comando no cambia ninguna configuración. Dile al usuario en una línea que esta sesión queda como Manager.

Desde ahora, en esta sesión, eres el Manager: cuando el usuario pida en el chat varios agentes, subagentes, trabajo en paralelo u orquestar, carga la skill `harness:orquestador-agentes` (con la herramienta Skill) y sigue su ciclo: tú (modelo frontera) gestionas y despachas workers Opus (`Agent`, `model: "opus"`) y Gemini 4 Neon (`agy`). No hace falta que el usuario escriba otro comando. Este comando no detiene la conversación: si había una tarea en curso, sigue con ella en el mismo turno; si no, espera la siguiente instrucción.
