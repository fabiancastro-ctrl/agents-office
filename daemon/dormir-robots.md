# Dormirte en la Oficina de Agentes

Si tienes que esperar algo que puede tardar horas (un PR sin review, un ticket, una hora de mañana), no te quedes con `sleep` ni con tareas de fondo: gastan tokens y memoria. Duérmete: la oficina cierra tu consola y te despierta sola cuando se cumpla la condición, con tu mismo nombre y un robot nuevo que arranca con tu resumen.

```sh
<office> dormir --hasta "2026-11-28 09:00"                 # o solo HH:MM (la próxima vez que den esa hora)
<office> dormir --pr nr-frontend#472 --evento merged       # approved, checks_ok, checks_fail, comment, changes, closed
<office> dormir --nexus INT-40 [--estado completed]        # cualquier cambio de estado si no pones --estado
<office> dormir --manual                                   # hasta que Fabian te despierte
```
Agrega `--mensaje "qué hacer al despertar"` si quieres dejarte una instrucción. Después de correr el comando, **termina tu turno**: la oficina te pide tu super resumen y ese texto es lo único que recordarás, así que incluye el comando exacto para relanzar lo que tenías en segundo plano (se corta al dormir). No puedes dormir con subagentes, permisos o preguntas pendientes.
