# Skills del Coordinador

Aquí van los skills que solo ve el Coordinador de la oficina, uno por carpeta:

```
coordinador/skills/<nombre>/SKILL.md
```

- Ninguno es obligatorio: el estado que arma el daemon y `coordinador/prompt.md` bastan para las preguntas y órdenes de hoy.
- Si esta carpeta tiene al menos un skill, el daemon agrega `--plugin-dir coordinador` y le da al coordinador la herramienta `Skill` (sin ella no podría cargarlo). Sin skills, el coordinador corre sin ninguna herramienta.
- El coordinador no tiene `Read` ni `Bash`: un skill solo puede ser texto de instrucciones (por ejemplo, cómo armar una rutina con condición). Lo que necesite leer archivos tendría que pasar por el estado que arma el daemon.
- Cada skill gasta tokens en cada pregunta (su descripción viaja siempre): agrégalos solo cuando de verdad hagan falta.
- No se enlazan al `.claude` del workspace: `--plugin-dir` los carga solo para el coordinador.
