/**
 * vincular-articulos-temas.ts
 *
 * ⭐ Vincula a los temas de una convocatoria los artículos que cita cada tema, a partir de los datos
 * del Excel de vinculación (scripts/datos/vinculacion-articulos-age-c1.json). Crea las mismas filas
 * que el admin al pulsar «vincular artículo»: temas_normativa { nivel: 'articulo', tema, articulo }.
 *
 * Qué hace y qué no:
 *   - Solo AÑADE vínculos que faltan. No borra ni cambia ningún vínculo existente (ni los puestos a mano).
 *   - Busca cada artículo en la versión ACTIVA de la ley con esas siglas, por su número exacto
 *     (sin distinguir mayúsculas ni espacios de los extremos), igual que la app al reenlazar.
 *   - Si algo no está claro (ley sin dar de alta, sin versión activa, varias activas, artículo
 *     inexistente o repetido en la versión, tema inexistente o repetido), NO vincula y lo informa.
 *   - No toca leyes, versiones, artículos, temas ni la asociación ley ↔ oposición: solo la informa.
 *
 * Modos (desde la carpeta backend; mismas variables que src/data-source.ts: DB_HOST, DB_PORT,
 * DB_USERNAME, DB_PASSWORD, DB_NAME; las variables del entorno tienen preferencia sobre el .env):
 *
 *   0) Sin --oposicion: lista las oposiciones con su id y termina. Con --leyes, lista todas las
 *      leyes de la app con sus siglas (para localizar las que estén con otras siglas).
 *        npx ts-node scripts/vincular-articulos-temas.ts --comprobar
 *
 *   0 bis) Preparar las leyes (siglas del Excel + asociación a la oposición). Sin --aplicar simula:
 *        npx ts-node scripts/vincular-articulos-temas.ts --preparar-leyes --oposicion=<uuid>
 *        npx ts-node scripts/vincular-articulos-temas.ts --preparar-leyes --oposicion=<uuid> --aplicar --bd=<nombre>
 *      Se revierte con --revertir=<registro vinculacion-preparar-aplicado-…json> --bd=<nombre>.
 *
 *   1) Comprobación de siglas (solo lectura):
 *        npx ts-node scripts/vincular-articulos-temas.ts --comprobar --oposicion=<uuid>
 *      Para cada sigla del Excel: si la ley existe, su versión activa, cuántos artículos tiene,
 *      si está asociada a la oposición y qué números del Excel no aparecen.
 *
 *   2) Simulación de los vínculos (solo lectura):
 *        npx ts-node scripts/vincular-articulos-temas.ts --simulacion --oposicion=<uuid> --anyo=2026
 *
 *   3) Aplicación (solo después de revisar la simulación):
 *        npx ts-node scripts/vincular-articulos-temas.ts --aplicar --oposicion=<uuid> --anyo=2026 --bd=<nombre>
 *      Todo en UNA transacción; deja el registro de los vínculos creados en scripts/salidas/.
 *
 *   4) Reversión (borra SOLO los vínculos que creó la aplicación):
 *        npx ts-node scripts/vincular-articulos-temas.ts --revertir=scripts/salidas/vinculacion-aplicado-<fecha>.json --bd=<nombre>
 *
 * Opciones: --convocatoria=<uuid> (si hay varias del mismo año), --datos=<ruta del JSON>.
 * Es idempotente: una segunda aplicación no crea nada.
 */
import "reflect-metadata";
import { createHash } from "crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { DataSource } from "typeorm";

// Conexión propia, con los mismos datos que src/data-source.ts pero SIN entidades: el script solo usa
// SQL, y así no carga los .entity.js antiguos que pueda haber dentro de src (compilaciones viejas
// que hacen fallar a TypeORM con «Cannot read properties of undefined (reading 'constructor')»).
try {
  (process as any).loadEnvFile?.(".env");
} catch {
  // sin .env: las variables ya están en el entorno
}
const dataSource = new DataSource({
  type: "postgres",
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT ?? 5432),
  username: process.env.DB_USERNAME,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  entities: [],
  synchronize: false,
});

type Modo =
  | "oposiciones"
  | "leyes"
  | "comprobar"
  | "simulacion"
  | "aplicar"
  | "preparar"
  | "preparar-aplicar"
  | "respaldo"
  | "restaurar"
  | "revertir";
type Consulta = (sql: string, parametros?: unknown[]) => Promise<any[]>;

export interface FilaDatos {
  tema: number;
  siglas: string;
  ley: string;
  articulos: string[];
}

export interface Ley {
  id: string;
  nombre: string;
  siglas: string;
}
export interface Version {
  id: string;
  leyId: string;
  version: string;
}
export interface Tema {
  id: string;
  numero: number;
  titulo: string;
  activo: boolean;
}

/** Lo que se sabe de la base de datos, ya indexado. */
export interface Catalogo {
  leyPorSiglas: Map<string, Ley>;
  versionesActivas: Map<string, Version[]>; // leyId → versiones activas
  articulos: Map<string, Map<string, string[]>>; // versionId → número normalizado → ids
  temas: Map<number, Tema[]>; // número → temas de la convocatoria
  existentes: Set<string>; // `${temaId}|${articuloId}`
}

export type Resultado =
  | "crear"
  | "ya_vinculado"
  | "repetido_en_datos"
  | "tema_no_existe"
  | "tema_repetido"
  | "ley_no_existe"
  | "sin_version_activa"
  | "varias_versiones_activas"
  | "articulo_no_existe"
  | "articulo_repetido_en_version";

export interface Plan {
  tema: number;
  siglas: string;
  numero: string;
  resultado: Resultado;
  temaId?: string;
  articuloId?: string;
  detalle?: string;
}

const DIR_SALIDAS = join(__dirname, "salidas");
const SIGLAS_POR_DEFECTO = join(__dirname, "datos", "siglas-leyes-age-c1.json");
const DATOS_POR_DEFECTO = join(
  __dirname,
  "datos",
  "vinculacion-articulos-age-c1.json",
);

export const normSiglas = (s: string) =>
  String(s ?? "")
    .trim()
    .toUpperCase();
export const normNumero = (n: string) =>
  String(n ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
const sha256 = (v: unknown) =>
  createHash("sha256")
    .update(typeof v === "string" ? v : JSON.stringify(v))
    .digest("hex");
const sello = () => new Date().toISOString().replace(/[:.]/g, "-");

function guardar(nombre: string, datos: unknown): string {
  if (!existsSync(DIR_SALIDAS)) mkdirSync(DIR_SALIDAS, { recursive: true });
  const ruta = join(DIR_SALIDAS, nombre);
  writeFileSync(ruta, JSON.stringify(datos, null, 2), "utf-8");
  return ruta;
}

export function leerArgumentos(argv: string[]) {
  const valor = (k: string) =>
    argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
  const revertir = valor("revertir");
  const oposicionId = valor("oposicion");
  const anyo = valor("anyo") ? Number(valor("anyo")) : undefined;
  let modo: Modo;
  if (revertir) modo = "revertir";
  else if (argv.includes("--aplicar")) modo = "aplicar";
  else if (argv.includes("--simulacion")) modo = "simulacion";
  else if (argv.includes("--comprobar")) modo = "comprobar";
  else modo = "oposiciones";
  if (modo !== "revertir" && !oposicionId) modo = "oposiciones";
  if (argv.includes("--leyes")) modo = "leyes";
  if (valor("respaldo-ley")) modo = "respaldo";
  if (valor("restaurar-ley")) modo = "restaurar";
  if (argv.includes("--preparar-leyes") && oposicionId)
    modo = argv.includes("--aplicar") ? "preparar-aplicar" : "preparar";
  return {
    modo,
    oposicionId,
    anyo,
    convocatoriaId: valor("convocatoria"),
    datos: valor("datos") ?? DATOS_POR_DEFECTO,
    siglas: valor("siglas") ?? SIGLAS_POR_DEFECTO,
    registro: revertir,
    bd: valor("bd"),
    respaldoLey: valor("respaldo-ley"),
    restaurarLey: valor("restaurar-ley"),
  };
}

export function cargarDatos(ruta: string): {
  filas: FilaDatos[];
  meta: any;
  sha256: string;
} {
  const texto = readFileSync(ruta, "utf-8");
  const d = JSON.parse(texto);
  const filas: FilaDatos[] = (d.filas as any[]).map((f) => ({
    tema: Number(f.tema),
    siglas: String(f.siglas),
    ley: String(f.ley ?? ""),
    articulos: (f.articulos as any[])
      .map((a) => String(a).trim())
      .filter(Boolean),
  }));
  for (const f of filas) {
    if (!Number.isInteger(f.tema) || f.tema < 1)
      throw new Error(`Tema no válido en los datos: ${JSON.stringify(f)}`);
    if (!f.siglas.trim())
      throw new Error(`Fila sin siglas en los datos (tema ${f.tema})`);
  }
  return {
    filas,
    meta: {
      origen: d.origen,
      sha256Excel: d.sha256Excel,
      generado: d.generado,
    },
    sha256: sha256(texto),
  };
}

/** Decide, sin tocar la base de datos, qué pasa con cada artículo de los datos. */
export function planificar(filas: FilaDatos[], cat: Catalogo): Plan[] {
  const planes: Plan[] = [];
  const vistos = new Set<string>();
  for (const f of filas) {
    for (const numero of f.articulos) {
      const base = { tema: f.tema, siglas: f.siglas, numero };
      const temas = cat.temas.get(f.tema) ?? [];
      if (temas.length === 0) {
        planes.push({ ...base, resultado: "tema_no_existe" });
        continue;
      }
      if (temas.length > 1) {
        planes.push({
          ...base,
          resultado: "tema_repetido",
          detalle: temas.map((t) => t.id).join(", "),
        });
        continue;
      }
      const tema = temas[0];
      const ley = cat.leyPorSiglas.get(normSiglas(f.siglas));
      if (!ley) {
        planes.push({ ...base, resultado: "ley_no_existe", temaId: tema.id });
        continue;
      }
      const versiones = cat.versionesActivas.get(ley.id) ?? [];
      if (versiones.length === 0) {
        planes.push({
          ...base,
          resultado: "sin_version_activa",
          temaId: tema.id,
        });
        continue;
      }
      if (versiones.length > 1) {
        planes.push({
          ...base,
          resultado: "varias_versiones_activas",
          temaId: tema.id,
        });
        continue;
      }
      const ids =
        cat.articulos.get(versiones[0].id)?.get(normNumero(numero)) ?? [];
      if (ids.length === 0) {
        planes.push({
          ...base,
          resultado: "articulo_no_existe",
          temaId: tema.id,
        });
        continue;
      }
      if (ids.length > 1) {
        planes.push({
          ...base,
          resultado: "articulo_repetido_en_version",
          temaId: tema.id,
          detalle: `${ids.length} artículos con ese número`,
        });
        continue;
      }
      const clave = `${tema.id}|${ids[0]}`;
      if (vistos.has(clave)) {
        planes.push({
          ...base,
          resultado: "repetido_en_datos",
          temaId: tema.id,
          articuloId: ids[0],
        });
        continue;
      }
      vistos.add(clave);
      planes.push({
        ...base,
        resultado: cat.existentes.has(clave) ? "ya_vinculado" : "crear",
        temaId: tema.id,
        articuloId: ids[0],
      });
    }
  }
  return planes;
}

export function resumir(planes: Plan[]) {
  const porResultado: Record<string, number> = {};
  for (const p of planes)
    porResultado[p.resultado] = (porResultado[p.resultado] ?? 0) + 1;
  const porTema: Record<number, Record<string, number>> = {};
  for (const p of planes) {
    porTema[p.tema] ??= {};
    porTema[p.tema][p.resultado] = (porTema[p.tema][p.resultado] ?? 0) + 1;
  }
  return { total: planes.length, porResultado, porTema };
}

// ─── Lectura de la base de datos ──────────────────────────────────────────────

async function leerLeyes(q: Consulta, siglas: string[]) {
  const leyes: Ley[] = await q(
    `SELECT id, nombre, siglas FROM leyes WHERE upper(trim(siglas)) = ANY($1)`,
    [siglas.map(normSiglas)],
  );
  const leyPorSiglas = new Map(leyes.map((l) => [normSiglas(l.siglas), l]));
  const versiones: Version[] = leyes.length
    ? await q(
        `SELECT id, "leyId", version FROM versiones_ley WHERE activa = true AND "leyId" = ANY($1)`,
        [leyes.map((l) => l.id)],
      )
    : [];
  const versionesActivas = new Map<string, Version[]>();
  for (const v of versiones)
    versionesActivas.set(v.leyId, [
      ...(versionesActivas.get(v.leyId) ?? []),
      v,
    ]);
  // Mismo camino que la app (normativa.service buscarArticuloPorNumero): el artículo cuelga de un
  // título de la versión, directamente, a través de su capítulo o a través de su sección.
  const filas: { id: string; numero: string; versionId: string }[] =
    versiones.length
      ? await q(
          `SELECT DISTINCT a.id, a.numero, t."versionLeyId" AS "versionId"
           FROM articulos a
           LEFT JOIN capitulos c ON c.id = a."capituloId"
           LEFT JOIN secciones s ON s.id = a."seccionId"
           LEFT JOIN capitulos sc ON sc.id = s."capituloId"
           JOIN titulos t ON t.id IN (a."tituloRefId", c."tituloRefId", sc."tituloRefId")
          WHERE a.vigente = true AND a.numero IS NOT NULL AND t."versionLeyId" = ANY($1)`,
          [versiones.map((v) => v.id)],
        )
      : [];
  const articulos = new Map<string, Map<string, string[]>>();
  for (const a of filas) {
    if (!articulos.has(a.versionId)) articulos.set(a.versionId, new Map());
    const m = articulos.get(a.versionId)!;
    const k = normNumero(a.numero);
    m.set(k, [...(m.get(k) ?? []), a.id]);
  }
  return { leyPorSiglas, versionesActivas, articulos };
}

async function leerOposicion(q: Consulta, oposicionId: string) {
  const [op] = await q(`SELECT id, nombre FROM oposiciones WHERE id = $1`, [
    oposicionId,
  ]);
  if (!op)
    throw new Error(
      `No existe la oposición ${oposicionId}. Ejecuta el script sin --oposicion para ver la lista.`,
    );
  const asociadas: { leyId: string }[] = await q(
    `SELECT "leyId" FROM oposiciones_leyes WHERE "oposicionId" = $1`,
    [oposicionId],
  );
  return { op, leyesAsociadas: new Set(asociadas.map((x) => x.leyId)) };
}

async function leerConvocatoria(
  q: Consulta,
  oposicionId: string,
  anyo?: number,
  convocatoriaId?: string,
) {
  const convs: any[] = await q(
    `SELECT id, anyo, estado FROM convocatorias WHERE "oposicionId" = $1 ORDER BY anyo DESC`,
    [oposicionId],
  );
  const lista = convs
    .map((c) => `${c.anyo} (${c.estado}) ${c.id}`)
    .join("\n   ");
  const elegidas = convocatoriaId
    ? convs.filter((c) => c.id === convocatoriaId)
    : convs.filter((c) => c.anyo === anyo);
  if (!convocatoriaId && anyo === undefined)
    throw new Error(
      `Indica --anyo=<año> (o --convocatoria=<uuid>). Convocatorias:\n   ${lista}`,
    );
  if (elegidas.length === 0)
    throw new Error(
      `No se encuentra esa convocatoria. Convocatorias de la oposición:\n   ${lista}`,
    );
  if (elegidas.length > 1)
    throw new Error(
      `Hay ${elegidas.length} convocatorias de ${anyo}: indica cuál con --convocatoria=<uuid>.\n   ${lista}`,
    );
  return elegidas[0];
}

async function leerTemas(
  q: Consulta,
  convocatoriaId: string,
  bloquear = false,
) {
  const temas: Tema[] = await q(
    `SELECT id, numero, titulo, activo FROM temas WHERE "convocatoriaId" = $1 ORDER BY numero`,
    [convocatoriaId],
  );
  const porNumero = new Map<number, Tema[]>();
  for (const t of temas)
    porNumero.set(Number(t.numero), [
      ...(porNumero.get(Number(t.numero)) ?? []),
      t,
    ]);
  const existentes: { temaId: string; articuloId: string }[] = temas.length
    ? await q(
        `SELECT "temaId", "articuloId" FROM temas_normativa WHERE "temaId" = ANY($1) AND "articuloId" IS NOT NULL${bloquear ? " FOR UPDATE" : ""}`,
        [temas.map((t) => t.id)],
      )
    : [];
  return {
    temas: porNumero,
    totalTemas: temas.length,
    existentes: new Set(existentes.map((e) => `${e.temaId}|${e.articuloId}`)),
  };
}

// ─── Modos ────────────────────────────────────────────────────────────────────

async function enLectura<T>(fn: (q: Consulta) => Promise<T>): Promise<T> {
  const qr = dataSource.createQueryRunner();
  await qr.connect();
  try {
    await qr.query("BEGIN TRANSACTION READ ONLY"); // garantía extra: estos modos no pueden escribir
    try {
      return await fn((sql, par) => qr.query(sql, par));
    } finally {
      await qr.query("ROLLBACK");
    }
  } finally {
    await qr.release();
  }
}

/** Lista todas las leyes de la app (solo lectura), para localizar las que tienen otras siglas. */
async function listarLeyes() {
  const leyes = await enLectura((q) =>
    q(
      `SELECT l.siglas, l.nombre,
              (SELECT count(*)::int FROM versiones_ley v WHERE v."leyId" = l.id AND v.activa) AS activas,
              (SELECT count(*)::int FROM oposiciones_leyes ol WHERE ol."leyId" = l.id) AS oposiciones
         FROM leyes l ORDER BY l.siglas`,
    ),
  );
  const ruta = guardar(`vinculacion-leyes-${sello()}.json`, leyes);
  console.log(`Leyes en la app: ${leyes.length}`);
  for (const l of leyes)
    console.log(
      `  ${String(l.siglas ?? "(sin siglas)").padEnd(10)} ${String(l.nombre).slice(0, 90)}${l.activas === 1 ? "" : ` · versiones activas: ${l.activas}`}`,
    );
  console.log(`Lista completa: ${ruta}`);
}

async function listarOposiciones() {
  const ops = await enLectura((q) =>
    q(`SELECT id, nombre FROM oposiciones ORDER BY nombre`),
  );
  console.log("Oposiciones (usa el id con --oposicion=<id>):");
  for (const o of ops) console.log(`  ${o.id}  ${o.nombre}`);
}

async function comprobar(a: ReturnType<typeof leerArgumentos>) {
  const datos = cargarDatos(a.datos);
  const siglas = [...new Set(datos.filas.map((f) => f.siglas))];
  const { cat, op, leyesAsociadas } = await enLectura(async (q) => {
    const cat = await leerLeyes(q, siglas);
    const { op, leyesAsociadas } = await leerOposicion(q, a.oposicionId!);
    return { cat, op, leyesAsociadas };
  });
  const filas = siglas.map((s) => {
    const nums = [
      ...new Set(
        datos.filas.filter((f) => f.siglas === s).flatMap((f) => f.articulos),
      ),
    ];
    const temas = [
      ...new Set(datos.filas.filter((f) => f.siglas === s).map((f) => f.tema)),
    ];
    const nombreExcel = datos.filas.find((f) => f.siglas === s)!.ley;
    const ley = cat.leyPorSiglas.get(normSiglas(s));
    if (!ley)
      return {
        siglas: s,
        ley: nombreExcel,
        temas,
        estado: "FALTA: no hay ninguna ley con estas siglas",
        articulosExcel: nums.length,
      };
    const vers = cat.versionesActivas.get(ley.id) ?? [];
    const asociada = leyesAsociadas.has(ley.id);
    if (vers.length !== 1) {
      return {
        siglas: s,
        ley: ley.nombre,
        temas,
        estado:
          vers.length === 0
            ? "FALTA: sin versión activa"
            : `REVISAR: ${vers.length} versiones activas`,
        asociadaOposicion: asociada,
        articulosExcel: nums.length,
      };
    }
    const m = cat.articulos.get(vers[0].id) ?? new Map();
    const noEncontrados = nums.filter(
      (n) => (m.get(normNumero(n)) ?? []).length === 0,
    );
    const repetidos = nums.filter(
      (n) => (m.get(normNumero(n)) ?? []).length > 1,
    );
    const estado =
      noEncontrados.length || repetidos.length
        ? "REVISAR: hay artículos del Excel que no se encuentran o están repetidos"
        : "OK";
    return {
      siglas: s,
      ley: ley.nombre,
      siglasEnLaApp: ley.siglas,
      temas,
      estado,
      version: vers[0].version,
      articulosEnLaVersion: [...m.values()].reduce(
        (n, ids) => n + ids.length,
        0,
      ),
      asociadaOposicion: asociada,
      articulosExcel: nums.length,
      noEncontrados,
      repetidos,
    };
  });
  const inf = {
    modo: "comprobar",
    fecha: new Date().toISOString(),
    oposicion: op.nombre,
    datos: { ruta: a.datos, ...datos.meta, sha256: datos.sha256 },
    resumen: {
      siglas: filas.length,
      ok: filas.filter((f) => f.estado === "OK").length,
      faltan: filas
        .filter((f) => f.estado.startsWith("FALTA"))
        .map((f) => f.siglas),
      revisar: filas
        .filter((f) => f.estado.startsWith("REVISAR"))
        .map((f) => f.siglas),
      noAsociadasOposicion: filas
        .filter((f: any) => f.asociadaOposicion === false)
        .map((f) => f.siglas),
    },
    leyes: filas,
  };
  const ruta = guardar(`vinculacion-comprobacion-${sello()}.json`, inf);
  console.log(`\nOposición: ${op.nombre}`);
  console.log(
    `Siglas del Excel: ${inf.resumen.siglas} · correctas: ${inf.resumen.ok}`,
  );
  for (const f of filas) {
    if (f.estado === "OK") continue;
    const extra = (f as any).noEncontrados?.length
      ? ` · no encontrados: ${(f as any).noEncontrados.join(", ")}`
      : "";
    console.log(`  ${f.siglas.padEnd(9)} ${f.estado}${extra}`);
  }
  if (inf.resumen.noAsociadasOposicion.length)
    console.log(
      `Leyes que existen pero no están asociadas a la oposición: ${inf.resumen.noAsociadasOposicion.join(", ")}`,
    );
  console.log(`Informe completo: ${ruta}\n`);
}

async function planCompleto(
  q: Consulta,
  a: ReturnType<typeof leerArgumentos>,
  datos: ReturnType<typeof cargarDatos>,
  bloquear = false,
) {
  const { op } = await leerOposicion(q, a.oposicionId!);
  const conv = await leerConvocatoria(
    q,
    a.oposicionId!,
    a.anyo,
    a.convocatoriaId,
  );
  const leyes = await leerLeyes(q, [
    ...new Set(datos.filas.map((f) => f.siglas)),
  ]);
  const t = await leerTemas(q, conv.id, bloquear);
  const planes = planificar(datos.filas, {
    ...leyes,
    temas: t.temas,
    existentes: t.existentes,
  });
  return { op, conv, totalTemas: t.totalTemas, planes };
}

function informe(
  modo: Modo,
  a: ReturnType<typeof leerArgumentos>,
  datos: ReturnType<typeof cargarDatos>,
  p: Awaited<ReturnType<typeof planCompleto>>,
) {
  const r = resumir(p.planes);
  return {
    modo,
    fecha: new Date().toISOString(),
    oposicion: p.op.nombre,
    convocatoria: {
      id: p.conv.id,
      anyo: p.conv.anyo,
      estado: p.conv.estado,
      temas: p.totalTemas,
    },
    datos: { ruta: a.datos, ...datos.meta, sha256: datos.sha256 },
    resumen: r,
    noVinculables: p.planes.filter(
      (x) =>
        !["crear", "ya_vinculado", "repetido_en_datos"].includes(x.resultado),
    ),
    detalle: p.planes,
  };
}

function mostrar(inf: any, ruta: string) {
  console.log(
    `\nOposición: ${inf.oposicion} · convocatoria ${inf.convocatoria.anyo} (${inf.convocatoria.temas} temas)`,
  );
  console.log(`Artículos en los datos: ${inf.resumen.total}`);
  for (const [k, n] of Object.entries(inf.resumen.porResultado))
    console.log(`  ${k.padEnd(30)} ${n}`);
  const agrupados: Record<string, string[]> = {};
  for (const x of inf.noVinculables)
    (agrupados[`${x.resultado} · ${x.siglas}`] ??= []).push(
      `T${x.tema} ${x.numero}`,
    );
  if (Object.keys(agrupados).length) {
    console.log("No vinculables (se dejan sin tocar):");
    for (const [k, v] of Object.entries(agrupados))
      console.log(
        `  ${k}: ${v.slice(0, 12).join(", ")}${v.length > 12 ? ` … (${v.length})` : ""}`,
      );
  }
  console.log(`Informe completo: ${ruta}\n`);
}

async function simular(a: ReturnType<typeof leerArgumentos>) {
  const datos = cargarDatos(a.datos);
  const p = await enLectura((q) => planCompleto(q, a, datos));
  const inf = informe("simulacion", a, datos, p);
  mostrar(inf, guardar(`vinculacion-simulacion-${sello()}.json`, inf));
}

async function aplicar(a: ReturnType<typeof leerArgumentos>) {
  const datos = cargarDatos(a.datos);
  const qr = dataSource.createQueryRunner();
  await qr.connect();
  await qr.startTransaction();
  const q: Consulta = (sql, par) => qr.query(sql, par);
  let p: Awaited<ReturnType<typeof planCompleto>>;
  const creados: {
    id: string;
    temaId: string;
    articuloId: string;
    tema: number;
    siglas: string;
    numero: string;
  }[] = [];
  try {
    // Nadie puede crear vínculos en estos temas mientras dura la transacción (evita duplicados).
    await qr.query("LOCK TABLE temas_normativa IN SHARE ROW EXCLUSIVE MODE");
    p = await planCompleto(q, a, datos, true);
    for (const x of p.planes.filter((y) => y.resultado === "crear")) {
      const [fila] = await q(
        `INSERT INTO temas_normativa (nivel, "temaId", "articuloId") VALUES ('articulo', $1, $2) RETURNING id`,
        [x.temaId, x.articuloId],
      );
      creados.push({
        id: fila.id,
        temaId: x.temaId!,
        articuloId: x.articuloId!,
        tema: x.tema,
        siglas: x.siglas,
        numero: x.numero,
      });
    }
    // Comprobación: todos los vínculos planificados existen ahora una sola vez.
    const [{ n }] = await q(
      `SELECT count(*)::int AS n FROM temas_normativa WHERE id = ANY($1) AND nivel = 'articulo'`,
      [creados.map((c) => c.id)],
    );
    if (n !== creados.length)
      throw new Error(
        `Comprobación fallida (${n} de ${creados.length}); se cancela todo`,
      );
    await qr.commitTransaction();
  } catch (e) {
    await qr.rollbackTransaction();
    throw e;
  } finally {
    await qr.release();
  }
  const inf: any = { ...informe("aplicar", a, datos, p), creados };
  inf.sha256Creados = sha256(creados);
  mostrar(inf, guardar(`vinculacion-aplicado-${sello()}.json`, inf));
  console.log(
    creados.length
      ? `Vínculos creados: ${creados.length}`
      : "No había nada que vincular.",
  );
}

async function revertir(rutaRegistro: string) {
  const reg = JSON.parse(readFileSync(rutaRegistro, "utf-8"));
  if (reg.modo === "preparar-leyes")
    return revertirPreparacion(reg, rutaRegistro);
  if (reg.modo !== "aplicar" || !Array.isArray(reg.creados))
    throw new Error(
      "El archivo no es un registro de aplicación de este script",
    );
  if (sha256(reg.creados) !== reg.sha256Creados)
    throw new Error(
      "El registro no coincide con su huella (archivo alterado); no se revierte nada",
    );
  const qr = dataSource.createQueryRunner();
  await qr.connect();
  await qr.startTransaction();
  let borrados = 0;
  const omitidos: { id: string; motivo: string }[] = [];
  try {
    for (const c of reg.creados) {
      // Resultado estructurado (QueryResult): en un DELETE, `affected` es el número de filas borradas.
      const r = await qr.query(
        `DELETE FROM temas_normativa WHERE id = $1 AND "temaId" = $2 AND "articuloId" = $3`,
        [c.id, c.temaId, c.articuloId],
        true,
      );
      if (r.affected === 1) borrados++;
      else omitidos.push({ id: c.id, motivo: "ya no existe o ha cambiado" });
    }
    await qr.commitTransaction();
  } catch (e) {
    await qr.rollbackTransaction();
    throw e;
  } finally {
    await qr.release();
  }
  const ruta = guardar(`vinculacion-revertido-${sello()}.json`, {
    modo: "revertir",
    fecha: new Date().toISOString(),
    registro: rutaRegistro,
    borrados,
    omitidos,
  });
  console.log(
    `Reversión: ${borrados} vínculos borrados · ${omitidos.length} omitidos. Registro: ${ruta}`,
  );
}

// ─── Preparar las leyes: siglas del Excel y asociación a la oposición ──────────

export interface Renombre {
  siglasApp: string;
  siglasNuevas: string;
  nombreContiene: string;
}

/**
 * ⭐ Modo --preparar-leyes. Deja las leyes listas para vincular, con dos cambios mínimos:
 *   1) Renombra las siglas de las leyes que están en la app con otras siglas (lista cerrada de
 *      scripts/datos/siglas-leyes-age-c1.json). Solo si la ley existe con esas siglas, su nombre
 *      contiene el texto de control y las siglas nuevas están libres.
 *   2) Asocia a la oposición (oposiciones_leyes, con su versión activa, como «vincular a oposición»
 *      del admin) las leyes del Excel que existan y aún no estén asociadas.
 * Sin --aplicar solo simula. Con --aplicar --bd=<nombre> lo hace en una transacción y guarda el
 * registro para --revertir.
 */
async function prepararLeyes(
  a: ReturnType<typeof leerArgumentos>,
  escribir: boolean,
) {
  const datos = cargarDatos(a.datos);
  const renombres: Renombre[] = JSON.parse(
    readFileSync(a.siglas, "utf-8"),
  ).renombrar;
  const siglasExcel = [...new Set(datos.filas.map((f) => f.siglas))];
  const qr = dataSource.createQueryRunner();
  await qr.connect();
  await qr.query(escribir ? "BEGIN" : "BEGIN TRANSACTION READ ONLY");
  const q: Consulta = (sql, par) => qr.query(sql, par);
  const plan = {
    renombrar: [] as any[],
    asociar: [] as any[],
    avisos: [] as string[],
  };
  try {
    if (escribir)
      await q(
        "LOCK TABLE leyes, oposiciones_leyes IN SHARE ROW EXCLUSIVE MODE",
      );
    const { op, leyesAsociadas } = await leerOposicion(q, a.oposicionId!);
    const todas: Ley[] = await q(`SELECT id, nombre, siglas FROM leyes`);
    const porSiglas = new Map(todas.map((l) => [normSiglas(l.siglas), l]));
    // 1) siglas
    for (const r of renombres) {
      const ley = porSiglas.get(normSiglas(r.siglasApp));
      const ocupada = porSiglas.get(normSiglas(r.siglasNuevas));
      if (ocupada && (!ley || ocupada.id !== ley.id)) {
        if (ocupada.nombre.includes(r.nombreContiene) && !ley) continue; // ya renombrada antes
        plan.avisos.push(
          `${r.siglasNuevas}: ya hay otra ley con esas siglas («${ocupada.nombre}»); no se cambia ${r.siglasApp}`,
        );
        continue;
      }
      if (!ley) {
        plan.avisos.push(
          `${r.siglasApp}: no existe en la app; no se puede pasar a ${r.siglasNuevas}`,
        );
        continue;
      }
      if (!ley.nombre.includes(r.nombreContiene)) {
        plan.avisos.push(
          `${r.siglasApp}: su nombre («${ley.nombre}») no contiene «${r.nombreContiene}»; no se cambia`,
        );
        continue;
      }
      plan.renombrar.push({
        leyId: ley.id,
        nombre: ley.nombre,
        de: ley.siglas,
        a: normSiglas(r.siglasNuevas),
      });
    }
    // siglas como quedarán después del cambio
    const tras = new Map(porSiglas);
    for (const r of plan.renombrar) {
      tras.delete(normSiglas(r.de));
      tras.set(r.a, { id: r.leyId, nombre: r.nombre, siglas: r.a });
    }
    // 2) asociación a la oposición
    for (const s of siglasExcel) {
      const ley = tras.get(normSiglas(s));
      if (!ley) {
        plan.avisos.push(
          `${s}: no hay ninguna ley con estas siglas en la app; no se asocia`,
        );
        continue;
      }
      if (leyesAsociadas.has(ley.id)) continue;
      const vers: { id: string }[] = await q(
        `SELECT id FROM versiones_ley WHERE "leyId" = $1 AND activa = true`,
        [ley.id],
      );
      if (vers.length !== 1) {
        plan.avisos.push(
          `${s}: tiene ${vers.length} versiones activas; no se asocia`,
        );
        continue;
      }
      plan.asociar.push({
        siglas: normSiglas(s),
        leyId: ley.id,
        nombre: ley.nombre,
        versionLeyId: vers[0].id,
      });
    }
    const hechos = { renombradas: [] as any[], asociaciones: [] as any[] };
    if (escribir) {
      for (const r of plan.renombrar) {
        const res = await qr.query(
          `UPDATE leyes SET siglas = $1 WHERE id = $2 AND siglas = $3`,
          [r.a, r.leyId, r.de],
          true,
        );
        if (res.affected !== 1)
          throw new Error(`No se pudo cambiar ${r.de}; se cancela todo`);
        hechos.renombradas.push(r);
      }
      for (const x of plan.asociar) {
        const [fila] = await q(
          `INSERT INTO oposiciones_leyes (obligatoria, "oposicionId", "leyId", "versionLeyId")
           VALUES (true, $1, $2, $3) RETURNING id`,
          [a.oposicionId, x.leyId, x.versionLeyId],
        );
        hechos.asociaciones.push({ ...x, id: fila.id });
      }
      await qr.query("COMMIT");
    } else {
      await qr.query("ROLLBACK");
    }
    const inf: any = {
      modo: escribir ? "preparar-leyes" : "preparar-leyes-simulacion",
      fecha: new Date().toISOString(),
      oposicion: op.nombre,
      oposicionId: a.oposicionId,
      ...(escribir ? hechos : plan),
      avisos: plan.avisos,
    };
    if (escribir) inf.sha256Hechos = sha256(hechos);
    const ruta = guardar(
      `vinculacion-preparar-${escribir ? "aplicado" : "simulacion"}-${sello()}.json`,
      inf,
    );
    console.log(`\nOposición: ${op.nombre}`);
    console.log(
      `Siglas que ${escribir ? "se han cambiado" : "se cambiarían"}: ${plan.renombrar.length}`,
    );
    for (const r of plan.renombrar)
      console.log(
        `  ${r.de.padEnd(11)} → ${r.a.padEnd(8)} ${r.nombre.slice(0, 70)}`,
      );
    console.log(
      `Leyes que ${escribir ? "se han asociado" : "se asociarían"} a la oposición: ${plan.asociar.length}`,
    );
    console.log(`  ${plan.asociar.map((x) => x.siglas).join(", ")}`);
    if (plan.avisos.length) {
      console.log("Avisos (no se toca):");
      for (const v of plan.avisos) console.log(`  ${v}`);
    }
    console.log(`Informe: ${ruta}\n`);
  } catch (e) {
    await qr.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    await qr.release();
  }
}

async function revertirPreparacion(reg: any, rutaRegistro: string) {
  const hechos = {
    renombradas: reg.renombradas,
    asociaciones: reg.asociaciones,
  };
  if (sha256(hechos) !== reg.sha256Hechos)
    throw new Error(
      "El registro no coincide con su huella (archivo alterado); no se revierte nada",
    );
  const qr = dataSource.createQueryRunner();
  await qr.connect();
  await qr.startTransaction();
  let siglas = 0;
  let asociaciones = 0;
  const omitidos: string[] = [];
  try {
    for (const x of reg.asociaciones) {
      const r = await qr.query(
        `DELETE FROM oposiciones_leyes WHERE id = $1 AND "leyId" = $2 AND "oposicionId" = $3`,
        [x.id, x.leyId, reg.oposicionId],
        true,
      );
      if (r.affected === 1) asociaciones++;
      else omitidos.push(`asociación ${x.siglas}`);
    }
    for (const x of reg.renombradas) {
      const r = await qr.query(
        `UPDATE leyes SET siglas = $1 WHERE id = $2 AND siglas = $3`,
        [x.de, x.leyId, x.a],
        true,
      );
      if (r.affected === 1) siglas++;
      else omitidos.push(`siglas ${x.a}`);
    }
    await qr.commitTransaction();
  } catch (e) {
    await qr.rollbackTransaction();
    throw e;
  } finally {
    await qr.release();
  }
  const ruta = guardar(`vinculacion-preparar-revertido-${sello()}.json`, {
    registro: rutaRegistro,
    siglas,
    asociaciones,
    omitidos,
  });
  console.log(
    `Reversión: ${siglas} siglas restauradas · ${asociaciones} asociaciones quitadas · ${omitidos.length} omitidos. Registro: ${ruta}`,
  );
}

// ─── Respaldo y restauración de lo que cuelga de los artículos de una ley ─────
// ⭐ Para reimportar una ley con «Importar JSON» sin perder nada: antes se guarda, por número de
// artículo, todo lo que está enganchado a su versión activa; después se vuelve a enganchar al
// artículo nuevo con el mismo número. Si la app ya lo ha reenganchado, no hace nada.

const SQL_ARTICULOS_VERSION = `
  SELECT DISTINCT a.id, a.numero
    FROM articulos a
    LEFT JOIN capitulos c ON c.id = a."capituloId"
    LEFT JOIN secciones s ON s.id = a."seccionId"
    LEFT JOIN capitulos sc ON sc.id = s."capituloId"
    JOIN titulos t ON t.id IN (a."tituloRefId", c."tituloRefId", sc."tituloRefId")
   WHERE t."versionLeyId" = $1 AND a.numero IS NOT NULL`;

async function versionActivaDe(q: Consulta, siglas: string) {
  const [ley] = await q(
    `SELECT id, nombre, siglas FROM leyes WHERE upper(trim(siglas)) = $1`,
    [normSiglas(siglas)],
  );
  if (!ley) throw new Error(`No hay ninguna ley con las siglas ${siglas}`);
  const vers = await q(
    `SELECT id, version FROM versiones_ley WHERE "leyId" = $1 AND activa = true`,
    [ley.id],
  );
  if (vers.length !== 1)
    throw new Error(`${siglas} tiene ${vers.length} versiones activas`);
  return { ley, version: vers[0] };
}

async function respaldarLey(siglas: string) {
  const r = await enLectura(async (q) => {
    const { ley, version } = await versionActivaDe(q, siglas);
    const arts: { id: string; numero: string }[] = await q(
      SQL_ARTICULOS_VERSION,
      [version.id],
    );
    const ids = arts.map((x) => x.id);
    const num = new Map(arts.map((x) => [x.id, x.numero]));
    const filas = async (sql: string) =>
      ids.length
        ? (await q(sql, [ids])).map((f) => ({
            ...f,
            numero: num.get(f.articuloId),
          }))
        : [];
    return {
      modo: "respaldo-ley",
      fecha: new Date().toISOString(),
      ley: { id: ley.id, nombre: ley.nombre, siglas: ley.siglas },
      versionId: version.id,
      articulos: arts.length,
      temasNormativa: await filas(
        `SELECT id, "temaId", nivel, "articuloId" FROM temas_normativa WHERE "articuloId" = ANY($1)`,
      ),
      preguntasTest: await filas(
        `SELECT "preguntasTestId", "articulosId" AS "articuloId" FROM preguntas_test_articulos_articulos WHERE "articulosId" = ANY($1)`,
      ),
      flashcards: await filas(
        `SELECT id, "articuloId" FROM flashcards WHERE "articuloId" = ANY($1)`,
      ),
      preguntasCortas: await filas(
        `SELECT id, "articuloId" FROM preguntas_cortas WHERE "articuloId" = ANY($1)`,
      ),
      preguntasBanco: await filas(
        `SELECT id, "articuloId" FROM preguntas_banco WHERE "articuloId" = ANY($1)`,
      ),
      subrayados: (
        await q(
          `SELECT count(*)::int AS n FROM subrayados_articulo WHERE "articuloId" = ANY($1)`,
          [ids],
        )
      )[0].n,
      notas: (
        await q(
          `SELECT count(*)::int AS n FROM notas_articulo WHERE "articuloId" = ANY($1)`,
          [ids],
        )
      )[0].n,
    };
  });
  const ruta = guardar(`respaldo-${normSiglas(siglas)}-${sello()}.json`, r);
  console.log(
    `\n${r.ley.siglas} · ${r.ley.nombre} · ${r.articulos} artículos en la versión activa`,
  );
  console.log(
    `Guardado: ${r.temasNormativa.length} vínculos con temas · ${r.preguntasTest.length} preguntas de test · ${r.flashcards.length} flashcards · ${r.preguntasCortas.length} preguntas cortas · ${r.preguntasBanco.length} preguntas del banco`,
  );
  if (r.subrayados || r.notas)
    console.log(
      `AVISO: hay ${r.subrayados} subrayados y ${r.notas} notas de alumnos; este respaldo no los puede restaurar.`,
    );
  console.log(`Respaldo: ${ruta}\n`);
}

async function restaurarLey(rutaRespaldo: string) {
  const rsp = JSON.parse(readFileSync(rutaRespaldo, "utf-8"));
  if (rsp.modo !== "respaldo-ley")
    throw new Error("El archivo no es un respaldo de --respaldo-ley");
  const qr = dataSource.createQueryRunner();
  await qr.connect();
  await qr.startTransaction();
  const q: Consulta = (sql, par) => qr.query(sql, par);
  const cuenta = {
    yaBien: 0,
    reenganchados: 0,
    recreados: 0,
    sinArticulo: [] as string[],
  };
  try {
    const [ley] = await q(`SELECT id, siglas FROM leyes WHERE id = $1`, [
      rsp.ley.id,
    ]);
    if (!ley) throw new Error("La ley del respaldo ya no existe");
    const vers = await q(
      `SELECT id FROM versiones_ley WHERE "leyId" = $1 AND activa = true`,
      [ley.id],
    );
    if (vers.length !== 1)
      throw new Error(`La ley tiene ${vers.length} versiones activas`);
    const arts: { id: string; numero: string }[] = await q(
      SQL_ARTICULOS_VERSION,
      [vers[0].id],
    );
    const porNumero = new Map<string, string[]>();
    for (const x of arts)
      porNumero.set(normNumero(x.numero), [
        ...(porNumero.get(normNumero(x.numero)) ?? []),
        x.id,
      ]);
    const nuevo = (numero: string, que: string) => {
      const ids = porNumero.get(normNumero(numero)) ?? [];
      if (ids.length !== 1) cuenta.sinArticulo.push(`${que} (art. ${numero})`);
      return ids.length === 1 ? ids[0] : null;
    };
    const actuales = new Set(arts.map((x) => x.id));
    for (const v of rsp.temasNormativa) {
      const id = nuevo(v.numero, "vínculo con tema");
      if (!id) continue;
      const [fila] = await q(
        `SELECT "articuloId" FROM temas_normativa WHERE id = $1`,
        [v.id],
      );
      if (fila && actuales.has(fila.articuloId)) {
        cuenta.yaBien++;
        continue;
      }
      const dup = await q(
        `SELECT 1 FROM temas_normativa WHERE "temaId" = $1 AND "articuloId" = $2`,
        [v.temaId, id],
      );
      if (dup.length) {
        cuenta.yaBien++;
        continue;
      }
      if (fila) {
        await q(`UPDATE temas_normativa SET "articuloId" = $1 WHERE id = $2`, [
          id,
          v.id,
        ]);
        cuenta.reenganchados++;
      } else {
        await q(
          `INSERT INTO temas_normativa (nivel, "temaId", "articuloId") VALUES ($1, $2, $3)`,
          [v.nivel ?? "articulo", v.temaId, id],
        );
        cuenta.recreados++;
      }
    }
    for (const p of rsp.preguntasTest) {
      const id = nuevo(p.numero, "pregunta de test");
      if (!id) continue;
      const r = await qr.query(
        `INSERT INTO preguntas_test_articulos_articulos ("preguntasTestId", "articulosId")
         SELECT $1, $2 WHERE EXISTS (SELECT 1 FROM preguntas_test WHERE id = $1) ON CONFLICT DO NOTHING`,
        [p.preguntasTestId, id],
        true,
      );
      if (r.affected) cuenta.reenganchados++;
      else cuenta.yaBien++;
    }
    for (const [tabla, filas] of [
      ["flashcards", rsp.flashcards],
      ["preguntas_cortas", rsp.preguntasCortas],
      ["preguntas_banco", rsp.preguntasBanco],
    ] as const) {
      for (const f of filas as any[]) {
        const id = nuevo(f.numero, tabla);
        if (!id) continue;
        const r = await qr.query(
          `UPDATE ${tabla} SET "articuloId" = $1 WHERE id = $2 AND ("articuloId" IS NULL OR "articuloId" <> ALL($3))`,
          [id, f.id, [...actuales]],
          true,
        );
        if (r.affected) cuenta.reenganchados++;
        else cuenta.yaBien++;
      }
    }
    await qr.commitTransaction();
  } catch (e) {
    await qr.rollbackTransaction();
    throw e;
  } finally {
    await qr.release();
  }
  const ruta = guardar(
    `restaurado-${normSiglas(rsp.ley.siglas)}-${sello()}.json`,
    { respaldo: rutaRespaldo, ...cuenta },
  );
  console.log(
    `\nRestauración de ${rsp.ley.siglas}: ${cuenta.yaBien} ya estaban bien · ${cuenta.reenganchados} reenganchados · ${cuenta.recreados} vínculos con temas recreados`,
  );
  if (cuenta.sinArticulo.length)
    console.log(
      `Sin artículo con ese número en la versión nueva (no se tocan): ${cuenta.sinArticulo.join(", ")}`,
    );
  console.log(`Registro: ${ruta}\n`);
}

async function main() {
  const a = leerArgumentos(process.argv.slice(2));
  const o: any = dataSource.options;
  console.log(
    `Base de datos: ${o.host}:${o.port}/${o.database} · modo: ${a.modo}`,
  );
  // ⭐ Seguro para los modos que escriben: hay que repetir el nombre de la base de datos.
  if (
    (a.modo === "aplicar" ||
      a.modo === "revertir" ||
      a.modo === "preparar-aplicar" ||
      a.modo === "restaurar") &&
    a.bd !== o.database
  ) {
    console.error(
      `Para --${a.modo} añade --bd=${o.database} (comprobación de la base de datos de destino).`,
    );
    process.exit(1);
  }
  await dataSource.initialize();
  try {
    if (a.modo === "oposiciones") await listarOposiciones();
    else if (a.modo === "leyes") await listarLeyes();
    else if (a.modo === "respaldo") await respaldarLey(a.respaldoLey!);
    else if (a.modo === "restaurar") await restaurarLey(a.restaurarLey!);
    else if (a.modo === "comprobar") await comprobar(a);
    else if (a.modo === "simulacion") await simular(a);
    else if (a.modo === "aplicar") await aplicar(a);
    else if (a.modo === "preparar" || a.modo === "preparar-aplicar")
      await prepararLeyes(a, a.modo === "preparar-aplicar");
    else await revertir(a.registro!);
  } finally {
    await dataSource.destroy();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error("ERROR:", e?.message ?? e);
    process.exit(1);
  });
}
