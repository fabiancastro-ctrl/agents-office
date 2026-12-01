---
name: revisar-front-ofi
description: |
  Revisión del front de la Oficina de Agentes (web/ y edificio/) contra Modern Web Guidance (Chrome, Edge, Firefox, MDN).
  Usar SOLO cuando Fabian lo pida con palabras como «revisemos el front de la ofi» o con /revisar-front-ofi.
  NO usar por iniciativa propia en tareas normales de interfaz, arreglos o cambios de CSS/JS de la oficina: es pesado y
  los cambios del día a día no lo necesitan.
---

# Revisar el front de la oficina

Revisa `~/nr-fabi/agent-office/web/` y `~/nr-fabi/agent-office/edificio/` con la CLI de Modern Web Guidance y entrega
una lista de mejoras. **Solo diagnóstico**: no cambia código salvo que Fabian lo ordene después de ver la lista.

## Reglas fijas

- **Versión fija**: `modern-web-guidance@1.0.3`. Nunca `@latest`. Para subir de versión, preguntar.
- **Dónde correrla**: desde el scratchpad de la sesión, nunca desde dentro del repo; las rutas del repo van como argumento.
- **Safari tiene que seguir funcionando.** Lo que no sea Baseline amplio lleva respaldo (feature detection, el código
  actual como plan B o degradación sin daño). Nada de polyfills pesados ni dependencias nuevas.
- Lo ya hecho el 30-nov/01-dic no se vuelve a proponer (ver `~/nr-fabi/docs/agent-office-css-moderno-2026-11-30.md`):
  Enter seguro con IME, `<dialog closedby>` en el edificio, `<dialog>` en web/, menús con Popover y anchor positioning,
  tokens del tema claro, container queries en `.dlg-card`, view transition edificio↔oficina. Tooltips con `interestfor`
  siguen esperando a Safari.

## Pasos

1. **Escaneo automático** (cubre ~20 % de las guías):
   ```sh
   npx -y modern-web-guidance@1.0.3 legacy-scan ~/nr-fabi/agent-office/web --json > mwg-web.json
   npx -y modern-web-guidance@1.0.3 legacy-scan ~/nr-fabi/agent-office/edificio --json > mwg-edificio.json
   ```
   Verificar cada hallazgo contra su `keepWhen` / `dropWhen` mirando el código real; descartar falsos positivos.
2. **Guías por tema** (el otro 80 %): solo de lo que cambió desde la última revisión (`git log` desde la fecha del
   último informe en `~/nr-fabi/docs/agent-office-css-moderno-*.md`), o de todo si Fabian pide revisión completa.
   ```sh
   npx -y modern-web-guidance@1.0.3 search "<2-5 palabras en inglés>"
   npx -y modern-web-guidance@1.0.3 retrieve "<id>[,<id>]"
   ```
   Una búsqueda por tema; si la salida va a un archivo temporal, leerlo con Read.
3. **Informe** en `~/nr-fabi/docs/agent-office-front-AAAA-MM-DD.md`, en español: tabla ordenada por valor/esfuerzo
   (dónde, qué hay, qué recomienda la guía, qué se gana, Safari, esfuerzo S/M/L, riesgo) y una sección «Descartado».
4. **Respuesta a Fabian**: lo principal en pocas líneas y una propuesta de tandas (primero lo de bajo riesgo).

Si el trabajo es largo, delegarlo en un agente general-purpose con Sonnet con estas mismas reglas.
