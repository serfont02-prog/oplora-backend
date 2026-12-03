# Migración: origen de las preguntas de los apuntes (1/12/2026)

Añade `origenPregunta` ('oficial' | 'oplora') y `aniosExamen` a las cajas de pregunta [PR] de los
apuntes ya guardados, sin volver a subirlos. Solo añade esos dos campos; no cambia textos, ids ni
nada más, y no toca los subrayados ni el progreso de los alumnos.

Reglas (las mismas que el clasificador, `src/apunte-oplora/origen-pregunta.ts`):
- «(Examen AAAA)», «(Examen AAAA y AAAA)», «(Exámenes AAAA y AAAA)» al principio del enunciado → oficial, con sus años.
- «(Pregunta tipo test)» → Oplora.
- Las 19 preguntas propias de AGE C1 sin prefijo de los apuntes antiguos → Oplora, solo si el
  enunciado coincide exactamente y el número de tema es el mismo (`datos/preguntas-oplora-sin-prefijo-age-c1.json`).
- Todo lo demás se queda sin origen (rótulo «Pregunta»).

## Pasos (desde la carpeta `backend`)

La conexión es la de `src/data-source.ts` (variables DB_HOST, DB_PORT, DB_USERNAME, DB_PASSWORD,
DB_NAME; si no están en el entorno, se leen del `.env`, que apunta a la base local). Para la base de
producción, pon antes sus variables en la consola: las del entorno tienen preferencia sobre el `.env`.
El script muestra siempre a qué base se conecta.

1. **Simulación (DRY-RUN)** — no escribe nada (transacción de solo lectura):

       npx ts-node scripts/migrar-origen-preguntas.ts --simulacion

   Revisa el resumen y el informe `scripts/salidas/origen-preguntas-simulacion-<fecha>.json`
   (totales por oposición, ambiguas, conflictos, ejemplos y detalle de cada caja).

2. **Migración real** (solo después de validar la simulación):

       npx ts-node scripts/migrar-origen-preguntas.ts --aplicar --bd=<nombre de la base>

   Guarda antes la copia `scripts/salidas/origen-preguntas-copia-<fecha>.json`. Todo va en una
   transacción, con las filas bloqueadas: si algo falla, no cambia nada. Se puede repetir sin efecto.

3. **Reversión**:

       npx ts-node scripts/migrar-origen-preguntas.ts --revertir=scripts/salidas/origen-preguntas-copia-<fecha>.json --bd=<nombre>

   Restaura el contenido de la copia en los apuntes que no han cambiado desde la migración.

Opción `--oposicion=<uuid>` para limitarlo a una oposición.

`scripts/salidas/` contiene copias del contenido de los apuntes: no la subas al repositorio.

Pruebas sin base de datos: `npx jest --rootDir . scripts/migrar-origen-preguntas.spec.ts`
