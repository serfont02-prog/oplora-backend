# Vincular los artículos a los temas (AGE C1, convocatoria 2026)

`vincular-articulos-temas.ts` crea los vínculos tema ↔ artículo (`temas_normativa`) que hay en el Excel de
vinculación (`scripts/datos/vinculacion-articulos-age-c1.json`, sacado de la hoja «Artículos por tema»).
Son los mismos vínculos que crea el admin al vincular un artículo a un tema.

- Solo **añade** los que faltan; no borra ni cambia ningún vínculo existente.
- Usa la **versión activa** de cada ley, buscando la ley por sus **siglas** y el artículo por su número.
- Lo que no esté claro no se vincula: sale en el informe para revisarlo.
- No toca leyes, versiones, artículos ni temas.

La conexión es la de `src/data-source.ts` (DB_HOST, DB_PORT, DB_USERNAME, DB_PASSWORD, DB_NAME; las del
entorno tienen preferencia sobre el `.env`). El script muestra siempre a qué base se conecta.

## Pasos (desde la carpeta `backend`)

0. **Id de la oposición** (solo lectura):

       npx ts-node scripts/vincular-articulos-temas.ts --comprobar

0 bis. **Preparar las leyes.** Cambia a las siglas del Excel las leyes que están en la app con otras
   (lista cerrada en `scripts/datos/siglas-leyes-age-c1.json`, con comprobación del nombre) y asocia a la
   oposición las leyes del Excel que aún no lo estén. Primero simula; luego, con `--aplicar --bd=<nombre>`:

       npx ts-node scripts/vincular-articulos-temas.ts --preparar-leyes --oposicion=<id>
       npx ts-node scripts/vincular-articulos-temas.ts --preparar-leyes --oposicion=<id> --aplicar --bd=<nombre>

   Se deshace con `--revertir=scripts/salidas/vinculacion-preparar-aplicado-<fecha>.json --bd=<nombre>`.
   `--leyes` lista todas las leyes de la app con sus siglas.

1. **Comprobación de siglas** (solo lectura). Para cada sigla del Excel dice si la ley existe, su versión
   activa, cuántos artículos tiene, si está asociada a la oposición y qué números no encuentra:

       npx ts-node scripts/vincular-articulos-temas.ts --comprobar --oposicion=<id>

   Corrige en el admin lo que salga como FALTA o REVISAR y repite hasta que esté bien.

2. **Simulación** (solo lectura):

       npx ts-node scripts/vincular-articulos-temas.ts --simulacion --oposicion=<id> --anyo=2026

3. **Aplicación** (solo después de revisar la simulación). Todo en una transacción; se puede repetir sin
   duplicar nada:

       npx ts-node scripts/vincular-articulos-temas.ts --aplicar --oposicion=<id> --anyo=2026 --bd=<nombre de la base>

4. **Reversión**: borra solo los vínculos que creó esa aplicación (con el registro de «preparar», deshace
   el cambio de siglas y las asociaciones):

       npx ts-node scripts/vincular-articulos-temas.ts --revertir=scripts/salidas/vinculacion-aplicado-<fecha>.json --bd=<nombre>

Los informes quedan en `scripts/salidas/` (no hace falta subirlos al repositorio).
Si hay dos convocatorias del mismo año, añade `--convocatoria=<id>`.

**Reimportar una ley sin perder lo vinculado** («Importar JSON» del admin borra y recrea sus artículos):

       npx ts-node scripts/vincular-articulos-temas.ts --respaldo-ley=RGPD          (antes; solo lectura)
       npx ts-node scripts/vincular-articulos-temas.ts --restaurar-ley=scripts/salidas/respaldo-RGPD-<fecha>.json --bd=<nombre>   (después)

   Guarda por número de artículo los vínculos con temas, las preguntas de test, flashcards, preguntas cortas
   y del banco, y después los vuelve a enganchar al artículo nuevo con el mismo número. Lo que ya esté bien
   no lo toca. No puede restaurar subrayados ni notas de alumnos (los cuenta y avisa).

«Copiar convocatoria» copia también estos vínculos, así que la convocatoria siguiente los hereda.

Pruebas sin base de datos: `npx jest --rootDir . scripts/vincular-articulos-temas.spec.ts`

En Windows PowerShell, si sale «la ejecución de scripts está deshabilitada», usa `npx.cmd` en lugar de `npx`.
