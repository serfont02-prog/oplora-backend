/**
 * migrar-origen-preguntas.ts
 *
 * ⭐ Añade el origen (oficial / Oplora) a las cajas de pregunta [PR] de los apuntes YA GUARDADOS,
 * sin volver a subirlos. Usa las mismas reglas que el clasificador (src/apunte-oplora/origen-pregunta.ts)
 * y, para las 19 preguntas propias de AGE C1 que no llevaban prefijo, una lista auditada
 * (scripts/datos/preguntas-oplora-sin-prefijo-age-c1.json).
 *
 * Qué cambia: SOLO se añaden los campos `origenPregunta` y `aniosExamen` a las cajas
 * `{ tipo: 'destacado', titulo: 'PREGUNTA FRECUENTE' }` de `apuntes_oplora.contenidoEstructurado`.
 * No se crean ni borran apuntes, no cambian los ids, ni el texto, ni el orden, ni ningún otro campo.
 * Los subrayados y el progreso de lectura de los alumnos no se tocan.
 *
 * Modos (desde la carpeta backend; usa la conexión de src/data-source.ts: DB_HOST, DB_PORT...):
 *
 *   1) Simulación (DRY-RUN, por defecto). No escribe NADA en la base de datos (transacción de solo lectura):
 *        npx ts-node scripts/migrar-origen-preguntas.ts --simulacion
 *      Deja un informe en scripts/salidas/origen-preguntas-simulacion-<fecha>.json
 *
 *   2) Migración real (solo después de revisar la simulación):
 *        npx ts-node scripts/migrar-origen-preguntas.ts --aplicar --bd=<nombre de la base de datos>
 *      Antes de escribir guarda la copia de seguridad de los apuntes afectados en
 *      scripts/salidas/origen-preguntas-copia-<fecha>.json y después el registro
 *      scripts/salidas/origen-preguntas-aplicado-<fecha>.json. Todo va en UNA transacción:
 *      si algo falla, no se cambia nada.
 *
 *   3) Reversión:
 *        npx ts-node scripts/migrar-origen-preguntas.ts --revertir=scripts/salidas/origen-preguntas-copia-<fecha>.json --bd=<nombre>
 *      Restaura el contenido guardado en la copia, solo en los apuntes que no hayan cambiado
 *      desde la migración (aparte de los dos campos añadidos). Los demás se omiten y se listan.
 *
 * Opción: --oposicion=<uuid> limita el trabajo a los apuntes de esa oposición.
 *
 * Es idempotente: una caja que ya tiene el origen correcto no se vuelve a escribir, y una segunda
 * ejecución no cambia nada. Una caja con un origen distinto del calculado NO se sobrescribe: se
 * informa como conflicto.
 */
import 'reflect-metadata';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { isDeepStrictEqual } from 'util';
import dataSource from '../src/data-source';
import {
  DatosOrigenPregunta,
  TITULO_CAJA_PREGUNTA,
  detectarOrigenPregunta,
  primerParrafoDeCaja,
} from '../src/apunte-oplora/origen-pregunta';

type Modo = 'simulacion' | 'aplicar' | 'revertir';

interface FilaApunte {
  id: string;
  titulo: string;
  versionParser: number;
  contenidoEstructurado: any;
  temaNumero: number | null;
  convocatoriaAnyo: number | null;
  oposicionNombre: string | null;
}

interface CajaInforme {
  apunteId: string;
  apunte: string;
  oposicion: string | null;
  tema: number | null;
  bloqueId: number;
  enunciado: string;
  resultado: string;
  propuesta?: DatosOrigenPregunta;
  actual?: { origenPregunta?: unknown; aniosExamen?: unknown };
  fuente?: 'prefijo' | 'lista_auditada';
}

const CAMPOS_NUEVOS = ['origenPregunta', 'aniosExamen'] as const;
const DIR_SALIDAS = join(__dirname, 'salidas');
const RUTA_LISTA = join(__dirname, 'datos', 'preguntas-oplora-sin-prefijo-age-c1.json');

// Prefijos parecidos a los reconocidos pero que no encajan en el patrón: no se asigna origen y se
// informan como ambiguos para revisarlos a mano.
const REGEX_PREFIJO_DUDOSO = /^\(\s*(ex[aá]men|pregunta|oficial|oplora)/i;

const normalizar = (t: string) => t.replace(/\s+/g, ' ').trim();
const sha256 = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const sello = () => new Date().toISOString().replace(/[:.]/g, '-');

function leerArgumentos(): { modo: Modo; oposicionId?: string; copia?: string } {
  const args = process.argv.slice(2);
  const oposicionId = args.find((a) => a.startsWith('--oposicion='))?.split('=')[1];
  const revertir = args.find((a) => a.startsWith('--revertir='));
  if (revertir) return { modo: 'revertir', copia: revertir.slice('--revertir='.length), oposicionId };
  if (args.includes('--aplicar')) return { modo: 'aplicar', oposicionId };
  return { modo: 'simulacion', oposicionId };
}

function cargarLista(): { tema: number; enunciado: string }[] {
  const datos = JSON.parse(readFileSync(RUTA_LISTA, 'utf-8'));
  return (datos.preguntas as any[]).map((p) => ({ tema: Number(p.tema), enunciado: normalizar(String(p.enunciado)) }));
}

function guardar(nombre: string, datos: unknown): string {
  if (!existsSync(DIR_SALIDAS)) mkdirSync(DIR_SALIDAS, { recursive: true });
  const ruta = join(DIR_SALIDAS, nombre);
  writeFileSync(ruta, JSON.stringify(datos, null, 2), 'utf-8');
  return ruta;
}

function sinCamposNuevos(valor: any): any {
  if (Array.isArray(valor)) return valor.map(sinCamposNuevos);
  if (valor && typeof valor === 'object') {
    const res: any = {};
    for (const [k, v] of Object.entries(valor)) {
      if ((CAMPOS_NUEVOS as readonly string[]).includes(k)) continue;
      res[k] = sinCamposNuevos(v);
    }
    return res;
  }
  return valor;
}

type Consulta = (sql: string, parametros?: unknown[]) => Promise<any>;

async function leerApuntes(q: Consulta, oposicionId?: string, bloquear = false): Promise<FilaApunte[]> {
  // La oposición sale del propio apunte o de su tema → convocatoria → oposición.
  const filas: FilaApunte[] = await q(
    `SELECT a.id, a.titulo, a."versionParser", a."contenidoEstructurado",
            t.numero AS "temaNumero", c.anyo AS "convocatoriaAnyo",
            COALESCE(o1.nombre, o2.nombre) AS "oposicionNombre"
       FROM apuntes_oplora a
       LEFT JOIN temas t ON t.id = a."temaId"
       LEFT JOIN convocatorias c ON c.id = t."convocatoriaId"
       LEFT JOIN oposiciones o1 ON o1.id = c."oposicionId"
       LEFT JOIN oposiciones o2 ON o2.id = a."oposicionId"
      WHERE ($1::uuid IS NULL OR COALESCE(c."oposicionId", a."oposicionId") = $1::uuid)
      ORDER BY 7, 6, 5, a.titulo, a.id${bloquear ? ' FOR UPDATE OF a' : ''}`,
    [oposicionId ?? null],
  );
  return filas;
}

/**
 * Calcula, sin escribir nada, el contenido migrado de un apunte y el detalle de cada caja.
 * Devuelve `nuevo` = null si el apunte no necesita cambios.
 */
function planificarApunte(
  fila: FilaApunte,
  lista: { tema: number; enunciado: string }[],
  usosLista: Map<number, string[]>,
): { nuevo: any | null; cajas: CajaInforme[]; omitido?: string } {
  const cajas: CajaInforme[] = [];
  const contenido = fila.contenidoEstructurado;
  if (fila.versionParser !== 2 || !contenido || !Array.isArray(contenido.bloques)) {
    return { nuevo: null, cajas, omitido: 'formato antiguo o sin bloques (no tiene cajas [PR] estructuradas)' };
  }

  let cambia = false;
  const bloques = contenido.bloques.map((b: any) => {
    if (!b || b.tipo !== 'destacado' || b.titulo !== TITULO_CAJA_PREGUNTA) return b;

    const enunciado = primerParrafoDeCaja(b.contenido) ?? '';
    const base: CajaInforme = {
      apunteId: fila.id,
      apunte: fila.titulo,
      oposicion: fila.oposicionNombre,
      tema: fila.temaNumero,
      bloqueId: b.id,
      enunciado: enunciado.slice(0, 140),
      resultado: '',
    };

    let propuesta: DatosOrigenPregunta | null = detectarOrigenPregunta(enunciado);
    let fuente: CajaInforme['fuente'] = propuesta ? 'prefijo' : undefined;
    if (!propuesta && fila.temaNumero != null) {
      const idx = lista.findIndex((p) => p.tema === fila.temaNumero && p.enunciado === normalizar(enunciado));
      if (idx >= 0) {
        propuesta = { origenPregunta: 'oplora' };
        fuente = 'lista_auditada';
        usosLista.set(idx, [...(usosLista.get(idx) ?? []), `${fila.id}#${b.id}`]);
      }
    }

    const tieneCampos = CAMPOS_NUEVOS.some((k) => k in b);
    const actual = { origenPregunta: b.origenPregunta, aniosExamen: b.aniosExamen };

    if (tieneCampos) {
      const coincide =
        propuesta &&
        b.origenPregunta === propuesta.origenPregunta &&
        isDeepStrictEqual(b.aniosExamen, propuesta.aniosExamen);
      cajas.push({ ...base, actual, propuesta: propuesta ?? undefined, fuente, resultado: coincide ? 'ya_correcto' : 'conflicto' });
      return b; // nunca se sobrescribe un origen ya guardado
    }

    if (!propuesta) {
      const dudoso = REGEX_PREFIJO_DUDOSO.test(enunciado.trim());
      cajas.push({ ...base, resultado: dudoso ? 'ambiguo' : 'sin_origen' });
      return b;
    }

    cambia = true;
    cajas.push({ ...base, propuesta, fuente, resultado: propuesta.origenPregunta });
    return { ...b, ...propuesta };
  });

  if (!cambia) return { nuevo: null, cajas };
  const nuevo = { ...contenido, bloques };
  // Comprobación de seguridad: quitando los dos campos nuevos, el contenido es idéntico al original.
  if (!isDeepStrictEqual(sinCamposNuevos(nuevo), sinCamposNuevos(contenido))) {
    throw new Error(`El contenido calculado del apunte ${fila.id} cambia algo más que los campos autorizados`);
  }
  return { nuevo, cajas };
}

function resumir(cajas: CajaInforme[]) {
  const cuenta = (r: string) => cajas.filter((c) => c.resultado === r).length;
  return {
    cajasPregunta: cajas.length,
    oficiales: cuenta('oficial'),
    oplora: cuenta('oplora'),
    oploraPorPrefijo: cajas.filter((c) => c.resultado === 'oplora' && c.fuente === 'prefijo').length,
    oploraPorListaAuditada: cajas.filter((c) => c.resultado === 'oplora' && c.fuente === 'lista_auditada').length,
    sinOrigen: cuenta('sin_origen'),
    ambiguas: cuenta('ambiguo'),
    yaCorrectas: cuenta('ya_correcto'),
    conflictos: cuenta('conflicto'),
  };
}

function resumenPorOposicion(cajas: CajaInforme[]) {
  const grupos = new Map<string, CajaInforme[]>();
  for (const c of cajas) {
    const k = c.oposicion ?? '(sin oposición)';
    grupos.set(k, [...(grupos.get(k) ?? []), c]);
  }
  return Object.fromEntries([...grupos].map(([k, v]) => [k, resumir(v)]));
}

async function planificar(q: Consulta, oposicionId?: string, bloquear = false) {
  const lista = cargarLista();
  const usosLista = new Map<number, string[]>();
  const filas = await leerApuntes(q, oposicionId, bloquear);
  const planes = filas.map((f) => ({ fila: f, ...planificarApunte(f, lista, usosLista) }));
  const cajas = planes.flatMap((p) => p.cajas);
  const listaSinUsar = lista.filter((_, i) => !usosLista.has(i));
  const listaRepetida = [...usosLista].filter(([, usos]) => usos.length > 1).map(([i, usos]) => ({ ...lista[i], usos }));
  return { filas, planes, cajas, listaSinUsar, listaRepetida, lista };
}

function informe(modo: Modo, p: Awaited<ReturnType<typeof planificar>>) {
  const afectados = p.planes.filter((x) => x.nuevo);
  const ejemplos = (r: string, n = 5) => p.cajas.filter((c) => c.resultado === r).slice(0, n);
  return {
    modo,
    fecha: new Date().toISOString(),
    apuntesLeidos: p.filas.length,
    apuntesAfectados: afectados.length,
    apuntesSinCambios: p.planes.length - afectados.length,
    apuntesOmitidos: p.planes.filter((x) => x.omitido).map((x) => ({ id: x.fila.id, apunte: x.fila.titulo, oposicion: x.fila.oposicionNombre, motivo: x.omitido })),
    total: resumir(p.cajas),
    porOposicion: resumenPorOposicion(p.cajas),
    listaAuditada: {
      entradas: p.lista.length,
      // Puede salir más de una vez si el mismo apunte está copiado en varias convocatorias.
      sinEncontrar: p.listaSinUsar,
      usadasEnVariasCajas: p.listaRepetida,
    },
    ambiguas: ejemplos('ambiguo', 1000),
    conflictos: ejemplos('conflicto', 1000),
    ejemplos: {
      oficial: ejemplos('oficial'),
      oplora: ejemplos('oplora'),
      sin_origen: ejemplos('sin_origen'),
    },
    apuntes: afectados.map((x) => ({
      id: x.fila.id,
      apunte: x.fila.titulo,
      oposicion: x.fila.oposicionNombre,
      convocatoria: x.fila.convocatoriaAnyo,
      tema: x.fila.temaNumero,
      ...resumir(x.cajas),
    })),
    detalleCajas: p.cajas,
  };
}

function mostrar(inf: any, ruta: string) {
  console.log(`\n=== Origen de las preguntas · ${inf.modo.toUpperCase()} ===`);
  console.log(`Apuntes leídos: ${inf.apuntesLeidos} · con cambios: ${inf.apuntesAfectados} · sin cambios: ${inf.apuntesSinCambios} · omitidos (formato antiguo): ${inf.apuntesOmitidos.length}`);
  console.log('Total de cajas de pregunta:', inf.total);
  console.log('Por oposición:');
  for (const [k, v] of Object.entries(inf.porOposicion)) console.log(`  - ${k}:`, v);
  console.log(`Lista auditada: ${inf.listaAuditada.entradas} entradas · sin encontrar: ${inf.listaAuditada.sinEncontrar.length} · en varias cajas: ${inf.listaAuditada.usadasEnVariasCajas.length}`);
  if (inf.ambiguas.length) console.log(`⚠ Ambiguas (no se tocan): ${inf.ambiguas.length}`);
  if (inf.conflictos.length) console.log(`⚠ Conflictos (origen ya guardado distinto; no se tocan): ${inf.conflictos.length}`);
  console.log(`Informe completo: ${ruta}\n`);
}

async function simular(oposicionId?: string) {
  const qr = dataSource.createQueryRunner();
  await qr.connect();
  try {
    await qr.query('BEGIN TRANSACTION READ ONLY'); // garantía extra: la simulación no puede escribir
    let p;
    try {
      p = await planificar((sql, par) => qr.query(sql, par), oposicionId);
    } finally {
      await qr.query('ROLLBACK');
    }
    const inf = informe('simulacion', p);
    mostrar(inf, guardar(`origen-preguntas-simulacion-${sello()}.json`, inf));
  } finally {
    await qr.release();
  }
}

async function aplicar(oposicionId?: string) {
  const qr = dataSource.createQueryRunner();
  await qr.connect();
  await qr.startTransaction();
  let p: Awaited<ReturnType<typeof planificar>>;
  let rutaCopia: string | null = null;
  try {
    // Lectura dentro de la transacción y con las filas bloqueadas: nadie puede cambiarlas hasta el final.
    p = await planificar((sql, par) => qr.query(sql, par), oposicionId, true);
    const afectados = p.planes.filter((x) => x.nuevo);

    if (afectados.length > 0) {
      // 1) Copia de seguridad ANTES de escribir.
      const copia = {
        fecha: new Date().toISOString(),
        descripcion: 'Contenido original de los apuntes antes de añadir origenPregunta / aniosExamen',
        apuntes: afectados.map((x) => ({ id: x.fila.id, titulo: x.fila.titulo, sha256: sha256(x.fila.contenidoEstructurado), contenidoEstructurado: x.fila.contenidoEstructurado })),
      };
      rutaCopia = guardar(`origen-preguntas-copia-${sello()}.json`, copia);
      console.log(`Copia de seguridad: ${rutaCopia}`);

      // 2) Actualizaciones puntuales, una por apunte, solo si el contenido sigue siendo el leído.
      for (const x of afectados) {
        const r = await qr.query(
          `UPDATE apuntes_oplora SET "contenidoEstructurado" = $1::jsonb
            WHERE id = $2 AND "contenidoEstructurado" = $3::jsonb`,
          [JSON.stringify(x.nuevo), x.fila.id, JSON.stringify(x.fila.contenidoEstructurado)],
          true,
        );
        if (r.affected !== 1) throw new Error(`El apunte ${x.fila.id} ha cambiado desde la lectura (o no existe); se cancela todo`);
      }

      // 3) Comprobación: cada apunte conserva todo su contenido salvo los dos campos nuevos.
      for (const x of afectados) {
        const [fila] = await qr.query(`SELECT "contenidoEstructurado" FROM apuntes_oplora WHERE id = $1`, [x.fila.id]);
        if (!isDeepStrictEqual(sinCamposNuevos(fila.contenidoEstructurado), sinCamposNuevos(x.fila.contenidoEstructurado))) {
          throw new Error(`Comprobación fallida en el apunte ${x.fila.id}; se cancela todo`);
        }
        if (!isDeepStrictEqual(fila.contenidoEstructurado, x.nuevo)) {
          throw new Error(`El apunte ${x.fila.id} no ha quedado como se esperaba; se cancela todo`);
        }
      }
    }
    await qr.commitTransaction();
  } catch (e) {
    await qr.rollbackTransaction();
    throw e;
  } finally {
    await qr.release();
  }

  const inf = { ...informe('aplicar', p), copiaDeSeguridad: rutaCopia };
  mostrar(inf, guardar(`origen-preguntas-aplicado-${sello()}.json`, inf));
  if (!rutaCopia) console.log('No había nada que migrar.');
}

async function revertir(rutaCopia: string) {
  const copia = JSON.parse(readFileSync(rutaCopia, 'utf-8'));
  const qr = dataSource.createQueryRunner();
  await qr.connect();
  await qr.startTransaction();
  const restaurados: string[] = [];
  const omitidos: { id: string; motivo: string }[] = [];
  try {
    for (const a of copia.apuntes as any[]) {
      if (sha256(a.contenidoEstructurado) !== a.sha256) {
        omitidos.push({ id: a.id, motivo: 'la copia de este apunte no coincide con su huella (archivo alterado)' });
        continue;
      }
      const [fila] = await qr.query(`SELECT "contenidoEstructurado" FROM apuntes_oplora WHERE id = $1 FOR UPDATE`, [a.id]);
      if (!fila) { omitidos.push({ id: a.id, motivo: 'el apunte ya no existe' }); continue; }
      if (!isDeepStrictEqual(sinCamposNuevos(fila.contenidoEstructurado), sinCamposNuevos(a.contenidoEstructurado))) {
        omitidos.push({ id: a.id, motivo: 'el apunte ha cambiado después de la migración; se deja como está' });
        continue;
      }
      await qr.query(`UPDATE apuntes_oplora SET "contenidoEstructurado" = $1::jsonb WHERE id = $2`, [JSON.stringify(a.contenidoEstructurado), a.id]);
      restaurados.push(a.id);
    }
    await qr.commitTransaction();
  } catch (e) {
    await qr.rollbackTransaction();
    throw e;
  } finally {
    await qr.release();
  }
  const inf = { modo: 'revertir', fecha: new Date().toISOString(), copia: rutaCopia, restaurados: restaurados.length, omitidos };
  const ruta = guardar(`origen-preguntas-revertido-${sello()}.json`, inf);
  console.log(`Reversión: ${restaurados.length} apuntes restaurados · ${omitidos.length} omitidos. Registro: ${ruta}`);
}

async function main() {
  const { modo, oposicionId, copia } = leerArgumentos();
  const o: any = dataSource.options;
  const destino = `${o.host}:${o.port}/${o.database}`;
  console.log(`Base de datos: ${destino} · modo: ${modo}`);
  // ⭐ Seguro para los modos que escriben: hay que repetir el nombre de la base de datos
  // (--bd=<nombre>), para no escribir por error en una base distinta de la revisada.
  if (modo !== 'simulacion') {
    const bd = process.argv.slice(2).find((a) => a.startsWith('--bd='))?.slice('--bd='.length);
    if (bd !== o.database) {
      console.error(`Para --${modo === 'aplicar' ? 'aplicar' : 'revertir'} añade --bd=${o.database} (comprobación de la base de datos de destino).`);
      process.exit(1);
    }
  }
  await dataSource.initialize();
  try {
    if (modo === 'simulacion') await simular(oposicionId);
    else if (modo === 'aplicar') await aplicar(oposicionId);
    else await revertir(copia!);
  } finally {
    await dataSource.destroy();
  }
}

// Exportado para las pruebas (sin base de datos).
export { planificarApunte, sinCamposNuevos, resumir };

if (require.main === module) {
  main().catch((e) => {
    console.error('ERROR:', e?.message ?? e);
    process.exit(1);
  });
}
