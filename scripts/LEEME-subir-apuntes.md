# Subir todos los apuntes de golpe

`subir-apuntes.ts` sube los PDF de una carpeta como apuntes OPLORA de los temas de una convocatoria.

- **Tema:** cada archivo «Tema N.pdf» va al tema número N de la convocatoria.
- **Título:** es el nombre del archivo sin la extensión («Tema 1.pdf» → «Tema 1»).
- **Mismo proceso que el admin:** sube por la API de la app, igual que el formulario de «Apuntes». La app guarda el archivo, lo clasifica con el mismo clasificador y rechaza los PDF sin texto. El script no entra en la base de datos ni en Supabase.
- **Solo lee los PDF:** los Word (.docx) y los demás archivos de la carpeta se ignoran.
- **Simula por defecto:** sin `--aplicar` no sube nada; enseña qué haría.
- **Temas con apuntes:** si un tema ya tiene apuntes, lo **salta**. Con `--reemplazar`, sube el nuevo y, solo si ha ido bien, borra los anteriores. Al borrarlos se borran también su progreso de lectura y sus subrayados.
- **No adivina:** no sube nada que no esté claro (un nombre sin «Tema N», dos PDF para el mismo tema, un tema que no existe). Lo enseña como ERROR.
- **Registro:** deja un registro en `scripts/salidas/` y se puede deshacer con `--revertir`.

## Qué hace falta

- **La dirección del backend en producción.** Es la URL pública del servicio del backend en Railway (servicio → Settings → Networking → Public domain), la misma que tiene el frontend en Vercel como `NEXT_PUBLIC_API_URL`. Por ejemplo, `https://algo.up.railway.app`.
- **Una cuenta de administrador.** El script pide el email (o nick) y la contraseña al empezar, y la contraseña no se ve al escribirla. No se guardan en ningún sitio.
- **El id de la oposición.** AGE C1: `5f8d34ab-efeb-4f12-a6d4-c474d11fbfa8`.

## Pasos (PowerShell, desde la carpeta `OPO\backend`)

1. **Simulación** (no sube nada):

       npx.cmd ts-node scripts/subir-apuntes.ts --api=https://TU-BACKEND --carpeta="C:\Users\serfo\Desktop\AGE\AGE C1\Temas unificados (app)" --oposicion=5f8d34ab-efeb-4f12-a6d4-c474d11fbfa8 --anyo=2026

   Para cada PDF dice SUBIR, REEMPLAZAR, SALTAR o ERROR, y el título que llevará.

2. **Subida**, cuando la lista esté bien: repite el mismo comando añadiendo `--aplicar`. Sube un PDF detrás de otro y, de cada uno, enseña lo que la app ha leído: bloques, títulos, recuadros y preguntas oficiales y Oplora.

3. **Comprobación:** en el admin, abre «Apuntes» y despliega algún tema.

## Opciones

| Opción | Para qué sirve |
|---|---|
| `--temas=1,3,5` | Solo esos temas, por ejemplo para subir únicamente los que han cambiado. |
| `--reemplazar` | Sustituye los apuntes que ya tenga el tema (sube el nuevo y después borra los anteriores). |
| `--anyo=2026` | Convocatoria de ese año. Sin `--anyo`, usa la convocatoria **activa**. |
| `--convocatoria=<id>` | Una convocatoria concreta, en lugar de `--oposicion` y `--anyo`. |
| `--orden=0` | Campo «orden» del apunte (0, como el admin). |
| `--revertir=<registro> --aplicar` | Borra los apuntes que creó esa subida. Los que sustituyó con `--reemplazar` ya se borraron y no vuelven. |

Ejemplo: volver a subir solo los temas 1, 3 y 5, que ya estaban subidos:

    npx.cmd ts-node scripts/subir-apuntes.ts --api=https://TU-BACKEND --carpeta="C:\Users\serfo\Desktop\AGE\AGE C1\Temas unificados (app)" --oposicion=5f8d34ab-efeb-4f12-a6d4-c474d11fbfa8 --anyo=2026 --temas=1,3,5 --reemplazar

Añade `--aplicar` cuando la simulación esté bien.

## Notas

- La API admite 100 peticiones por minuto. El script espera 0,8 s entre peticiones, y si la API pide esperar, espera y reintenta. Con 45 temas tarda unos 2 minutos.
- El login admite 5 intentos por minuto.
- Si un PDF da ERROR al subir (por ejemplo, porque la app no puede leerlo), los demás siguen. El error queda en la pantalla y en el registro.
- **Pruebas:** no usan la app. Levantan un servidor falso en local. Se ejecutan con `npx.cmd jest --rootDir . scripts/subir-apuntes.spec.ts`.
