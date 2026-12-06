/*
 * Sube de golpe los PDF de una carpeta como apuntes OPLORA de los temas de una convocatoria.
 *
 * - Cada archivo «Tema N.pdf» va al tema número N de la convocatoria elegida.
 * - El título del apunte es el nombre del archivo sin la extensión («Tema 1.pdf» → «Tema 1»).
 * - Usa la API de la app (POST /apuntes-oplora/tema/:temaId), igual que el formulario del admin: el
 *   archivo se guarda en Supabase, el PDF se clasifica con el mismo clasificador y, si no tiene texto,
 *   la app lo rechaza. El script no se conecta a la base de datos ni a Supabase.
 * - Sin --aplicar solo simula: dice qué subiría, qué saltaría y por qué.
 * - Si el tema ya tiene apuntes, no sube nada salvo que se pida --reemplazar: entonces sube el nuevo y,
 *   solo si la subida ha ido bien, borra los anteriores (con su progreso de lectura y subrayados).
 * - Deja un registro en scripts/salidas/ y con --revertir=<registro> borra los apuntes que creó.
 *
 * Instrucciones: scripts/LEEME-subir-apuntes.md
 */
import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';

export interface Opciones {
  api: string;
  carpeta: string;
  oposicion?: string;
  convocatoria?: string;
  anyo?: number;
  temas?: number[];
  aplicar: boolean;
  reemplazar: boolean;
  orden: number;
  pausaMs: number;
  revertir?: string;
}

export interface TemaApp { id: string; numero: number; titulo?: string }
export interface ApunteApp { id: string; titulo: string }

export type TipoAccion = 'subir' | 'reemplazar' | 'saltar' | 'error';

export interface Accion {
  archivo: string;
  titulo: string;
  numeroTema: number | null;
  temaId?: string;
  tipo: TipoAccion;
  motivo?: string;
  existentes: ApunteApp[];
}

const USO = `Uso (desde la carpeta backend):
  npx ts-node scripts/subir-apuntes.ts --api=<URL del backend> --carpeta="<carpeta con los PDF>" --oposicion=<id> [--anyo=2026] [opciones]

  --convocatoria=<id>   convocatoria concreta (en vez de --oposicion/--anyo)
  --temas=1,3,5         solo esos temas
  --reemplazar          si el tema ya tiene apuntes, los sustituye por el nuevo
  --orden=0             campo «orden» del apunte (por defecto 0, como el admin)
  --aplicar             sube de verdad (sin esto solo simula)
  --revertir=<registro> borra los apuntes creados en esa subida`;

export function leerArgumentos(argv: string[]): Opciones {
  const val = (n: string) => {
    const a = argv.find((x) => x === `--${n}` || x.startsWith(`--${n}=`));
    if (!a) return undefined;
    return a.includes('=') ? a.slice(a.indexOf('=') + 1) : 'true';
  };
  const temas = val('temas');
  const op: Opciones = {
    api: (val('api') ?? process.env.OPLORA_API_URL ?? '').replace(/\/+$/, ''),
    carpeta: val('carpeta') ?? '',
    oposicion: val('oposicion'),
    convocatoria: val('convocatoria'),
    anyo: val('anyo') ? Number(val('anyo')) : undefined,
    temas: temas ? temas.split(',').map((x) => Number(x.trim())).filter((x) => Number.isInteger(x) && x > 0) : undefined,
    aplicar: val('aplicar') === 'true',
    reemplazar: val('reemplazar') === 'true',
    orden: val('orden') !== undefined ? Number(val('orden')) : 0,
    pausaMs: val('pausa') !== undefined ? Number(val('pausa')) : 800,
    revertir: val('revertir'),
  };
  if (op.anyo !== undefined && !Number.isInteger(op.anyo)) throw new Error('--anyo no es un año válido');
  if (!Number.isFinite(op.orden)) throw new Error('--orden debe ser un número');
  return op;
}

/** «Tema 12.pdf», «tema 012.pdf», «Tema 3 - Las Cortes.pdf» → 12, 12, 3. Si no empieza por «Tema N», null. */
export function numeroTemaDeArchivo(nombre: string): number | null {
  const m = /^\s*tema\s*0*(\d+)(?!\d)/i.exec(path.parse(nombre).name);
  return m ? Number(m[1]) : null;
}

/** Nombre del archivo sin la extensión: «Tema 1.pdf» → «Tema 1». */
export function tituloDeArchivo(nombre: string): string {
  return path.parse(nombre).name.trim();
}

/** PDF de la carpeta (sin subcarpetas ni temporales de Office), ordenados por número de tema. */
export function listarPdfs(carpeta: string): string[] {
  return fs
    .readdirSync(carpeta, { withFileTypes: true })
    .filter((e) => e.isFile() && /\.pdf$/i.test(e.name) && !e.name.startsWith('~$'))
    .map((e) => e.name)
    .sort((a, b) => (numeroTemaDeArchivo(a) ?? 1e9) - (numeroTemaDeArchivo(b) ?? 1e9) || a.localeCompare(b, 'es'));
}

export function planificar(
  archivos: string[],
  temas: TemaApp[],
  apuntesPorTema: Map<string, ApunteApp[]>,
  op: { temas?: number[]; reemplazar?: boolean },
): Accion[] {
  const porNumero = new Map<number, TemaApp[]>();
  for (const t of temas) porNumero.set(Number(t.numero), [...(porNumero.get(Number(t.numero)) ?? []), t]);
  const archivosPorNumero = new Map<number, number>();
  for (const a of archivos) {
    const n = numeroTemaDeArchivo(a);
    if (n !== null) archivosPorNumero.set(n, (archivosPorNumero.get(n) ?? 0) + 1);
  }

  const acciones: Accion[] = [];
  for (const archivo of archivos) {
    const n = numeroTemaDeArchivo(archivo);
    if (op.temas && (n === null || !op.temas.includes(n))) continue; // con --temas solo van esos temas
    const base: Accion = { archivo, titulo: tituloDeArchivo(archivo), numeroTema: n, tipo: 'error', existentes: [] };
    if (n === null) {
      acciones.push({ ...base, motivo: 'el nombre no empieza por «Tema N»: no se sabe a qué tema va' });
      continue;
    }
    if ((archivosPorNumero.get(n) ?? 0) > 1) {
      acciones.push({ ...base, motivo: `hay más de un PDF para el tema ${n} en la carpeta` });
      continue;
    }
    const candidatos = porNumero.get(n) ?? [];
    if (candidatos.length === 0) {
      acciones.push({ ...base, motivo: `la convocatoria no tiene tema ${n}` });
      continue;
    }
    if (candidatos.length > 1) {
      acciones.push({ ...base, motivo: `la convocatoria tiene ${candidatos.length} temas con el número ${n}` });
      continue;
    }
    const tema = candidatos[0];
    const existentes = apuntesPorTema.get(tema.id) ?? [];
    if (existentes.length === 0) {
      acciones.push({ ...base, temaId: tema.id, tipo: 'subir' });
    } else if (op.reemplazar) {
      acciones.push({ ...base, temaId: tema.id, tipo: 'reemplazar', existentes });
    } else {
      acciones.push({
        ...base,
        temaId: tema.id,
        tipo: 'saltar',
        existentes,
        motivo: `el tema ya tiene ${existentes.length === 1 ? 'un apunte' : `${existentes.length} apuntes`} (${existentes
          .map((e) => `«${e.titulo}»`)
          .join(', ')}); usa --reemplazar para sustituirlo`,
      });
    }
  }
  return acciones;
}

export function resumir(acciones: Accion[]): Record<TipoAccion, number> {
  const r: Record<TipoAccion, number> = { subir: 0, reemplazar: 0, saltar: 0, error: 0 };
  for (const a of acciones) r[a.tipo]++;
  return r;
}

/** Elige la convocatoria: la del año pedido o, sin año, la activa. */
export function elegirConvocatoria(convocatorias: any[], anyo?: number): any {
  const lista = anyo !== undefined ? convocatorias.filter((c) => Number(c.anyo) === anyo) : convocatorias.filter((c) => c.estado === 'activa');
  const que = anyo !== undefined ? `del año ${anyo}` : 'activa';
  if (lista.length === 0) throw new Error(`No hay ninguna convocatoria ${que}. Usa --anyo o --convocatoria=<id>.`);
  if (lista.length > 1) {
    throw new Error(`Hay ${lista.length} convocatorias ${que} (${lista.map((c) => `${c.id} ${c.anyo} ${c.estado}`).join('; ')}). Usa --convocatoria=<id>.`);
  }
  return lista[0];
}

// ---------------------------------------------------------------------------------------------------
// Acceso a la API
// ---------------------------------------------------------------------------------------------------

const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class ClienteApi {
  token?: string;
  constructor(private readonly base: string, private readonly pausaMs = 800) {}

  async pedir(metodo: string, ruta: string, cuerpo?: any, intento = 1): Promise<any> {
    const headers: Record<string, string> = {};
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    let body: any;
    if (cuerpo instanceof FormData) body = cuerpo;
    else if (cuerpo !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(cuerpo);
    }
    const res = await fetch(this.base + ruta, { method: metodo, headers, body });
    if (this.pausaMs > 0) await esperar(this.pausaMs); // la API admite 100 peticiones por minuto
    if (res.status === 429 && intento <= 3) {
      const s = Number(res.headers.get('retry-after')) || 61;
      console.log(`   (la API pide esperar: ${s} s)`);
      await esperar(s * 1000);
      return this.pedir(metodo, ruta, cuerpo, intento + 1);
    }
    const texto = await res.text();
    let datos: any = texto;
    try { datos = texto ? JSON.parse(texto) : null; } catch { /* no es JSON */ }
    if (!res.ok) {
      const m = datos && typeof datos === 'object' ? datos.message : datos;
      throw new Error(`${metodo} ${ruta} → ${res.status}${m ? `: ${Array.isArray(m) ? m.join('; ') : m}` : ''}`);
    }
    return datos;
  }

  async entrar(email: string, password: string) {
    const r = await this.pedir('POST', '/auth/login', { email, password });
    if (!r?.token) throw new Error('El login no ha devuelto token');
    this.token = r.token;
    return r.usuario;
  }

  subirApunte(temaId: string, rutaPdf: string, titulo: string, orden: number) {
    const fd = new FormData();
    fd.append('archivo', new Blob([fs.readFileSync(rutaPdf)], { type: 'application/pdf' }), path.basename(rutaPdf));
    fd.append('titulo', titulo);
    fd.append('descripcion', '');
    fd.append('orden', String(orden));
    return this.pedir('POST', `/apuntes-oplora/tema/${temaId}`, fd);
  }
}

function preguntar(texto: string, oculto = false): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  return new Promise((resolve) => {
    if (oculto) {
      const r: any = rl;
      r._writeToOutput = (s: string) => {
        if (s.includes(texto)) r.output.write(s);
        else if (s.includes('\n') || s.includes('\r')) r.output.write('\n');
      };
    }
    rl.question(texto, (v) => {
      rl.close();
      resolve(v.trim());
    });
  });
}

async function credenciales(): Promise<{ email: string; password: string }> {
  const email = process.env.OPLORA_EMAIL || (await preguntar('Email o nick de administrador: '));
  const password = process.env.OPLORA_PASSWORD || (await preguntar('Contraseña (no se ve al escribir): ', true));
  return { email, password };
}

/** Resumen de lo que la app ha leído del PDF (lo mismo que enseña el admin tras subir). */
export function resumenApunte(apunte: any): string {
  const bloques: any[] = apunte?.contenidoEstructurado?.bloques ?? [];
  const titulos = bloques.filter((b) => b.tipo === 'titulo').length;
  const cajas = bloques.filter((b) => b.tipo === 'destacado').length;
  const oficiales = bloques.filter((b) => b.origenPregunta === 'oficial').length;
  const oplora = bloques.filter((b) => b.origenPregunta === 'oplora').length;
  return `${bloques.length} bloques · ${titulos} títulos · ${cajas} recuadros · preguntas: ${oficiales} oficiales, ${oplora} Oplora`;
}

function sello() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function guardarRegistro(nombre: string, datos: any) {
  const dir = path.join(__dirname, 'salidas');
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `${nombre}-${sello()}.json`);
  fs.writeFileSync(f, JSON.stringify(datos, null, 2), 'utf-8');
  return f;
}

async function revertir(op: Opciones) {
  const reg = JSON.parse(fs.readFileSync(op.revertir!, 'utf-8'));
  const api = new ClienteApi(op.api || reg.api, op.pausaMs);
  const creados: { id: string; titulo: string }[] = (reg.resultados ?? []).filter((r: any) => r.creadoId).map((r: any) => ({ id: r.creadoId, titulo: r.titulo }));
  console.log(`API: ${op.api || reg.api}\nRegistro: ${op.revertir}\nApuntes creados en esa subida: ${creados.length}`);
  if (!op.aplicar) {
    for (const c of creados) console.log(`  borraría «${c.titulo}» (${c.id})`);
    console.log('\nSIMULACIÓN: no se ha borrado nada. Para borrarlos, repite con --aplicar.');
    console.log('Ojo: los apuntes que esa subida sustituyó ya se borraron y no se recuperan con esto.');
    return;
  }
  const { email, password } = await credenciales();
  await api.entrar(email, password);
  let ok = 0;
  for (const c of creados) {
    try {
      await api.pedir('DELETE', `/apuntes-oplora/${c.id}`);
      ok++;
      console.log(`  borrado «${c.titulo}»`);
    } catch (e: any) {
      console.log(`  ERROR al borrar «${c.titulo}»: ${e.message}`);
    }
  }
  console.log(`\nBorrados ${ok} de ${creados.length}.`);
}

async function main() {
  const op = leerArgumentos(process.argv.slice(2));
  if (op.revertir) return revertir(op);
  if (!op.api || !op.carpeta || (!op.oposicion && !op.convocatoria)) {
    console.log(USO);
    process.exitCode = 1;
    return;
  }
  if (!fs.existsSync(op.carpeta)) throw new Error(`No existe la carpeta ${op.carpeta}`);

  const archivos = listarPdfs(op.carpeta);
  console.log(`API: ${op.api}`);
  console.log(`Carpeta: ${op.carpeta} (${archivos.length} PDF)`);
  if (archivos.length === 0) return;

  const api = new ClienteApi(op.api, op.pausaMs);
  const { email, password } = await credenciales();
  const usuario = await api.entrar(email, password);
  if (usuario?.rol !== 'admin') throw new Error('La cuenta no es de administrador: la API no dejaría subir apuntes.');
  console.log(`Sesión: ${usuario.email ?? email} (admin)`);

  let convocatoria: any;
  if (op.convocatoria) {
    convocatoria = await api.pedir('GET', `/convocatorias/${op.convocatoria}`);
  } else {
    convocatoria = elegirConvocatoria(await api.pedir('GET', `/convocatorias/oposicion/${op.oposicion}`), op.anyo);
  }
  console.log(`Convocatoria: ${convocatoria.anyo ?? '?'} · ${convocatoria.estado ?? '?'} · ${convocatoria.id}`);

  const temas: TemaApp[] = await api.pedir('GET', `/temas/convocatoria/${convocatoria.id}`);
  console.log(`Temas en la convocatoria: ${temas.length}`);

  // Apuntes que ya tiene cada tema al que va algún archivo
  const apuntesPorTema = new Map<string, ApunteApp[]>();
  const previo = planificar(archivos, temas, new Map(), op);
  for (const a of previo) {
    if (!a.temaId || apuntesPorTema.has(a.temaId)) continue;
    const lista = await api.pedir('GET', `/apuntes-oplora/tema/${a.temaId}`);
    apuntesPorTema.set(a.temaId, (lista ?? []).map((x: any) => ({ id: x.id, titulo: x.titulo })));
  }
  const acciones = planificar(archivos, temas, apuntesPorTema, op);

  console.log('');
  for (const a of acciones) {
    const etiqueta = { subir: 'SUBIR', reemplazar: 'REEMPLAZAR', saltar: 'SALTAR', error: 'ERROR' }[a.tipo];
    const extra =
      a.tipo === 'reemplazar'
        ? ` (después borra: ${a.existentes.map((e) => `«${e.titulo}»`).join(', ')}, con su progreso y subrayados)`
        : a.motivo ? ` — ${a.motivo}` : '';
    console.log(`  ${etiqueta.padEnd(10)} ${a.archivo} → tema ${a.numeroTema ?? '?'}, título «${a.titulo}»${extra}`);
  }
  const r = resumir(acciones);
  console.log(`\nResumen: subir ${r.subir} · reemplazar ${r.reemplazar} · saltar ${r.saltar} · error ${r.error}`);

  if (!op.aplicar) {
    console.log('\nSIMULACIÓN: no se ha subido nada. Revisa la lista y, si está bien, repite con --aplicar.');
    return;
  }

  const resultados: any[] = [];
  const hacer = acciones.filter((a) => a.tipo === 'subir' || a.tipo === 'reemplazar');
  console.log(`\nSubiendo ${hacer.length} apuntes…`);
  for (const [i, a] of hacer.entries()) {
    const res: any = { archivo: a.archivo, titulo: a.titulo, numeroTema: a.numeroTema, temaId: a.temaId, tipo: a.tipo };
    try {
      const apunte = await api.subirApunte(a.temaId!, path.join(op.carpeta, a.archivo), a.titulo, op.orden);
      res.creadoId = apunte?.id;
      res.lectura = resumenApunte(apunte);
      console.log(`  [${i + 1}/${hacer.length}] OK  ${a.titulo} · ${res.lectura}`);
      if (a.tipo === 'reemplazar') {
        res.borrados = [];
        for (const e of a.existentes) {
          try {
            await api.pedir('DELETE', `/apuntes-oplora/${e.id}`);
            res.borrados.push(e);
          } catch (err: any) {
            res.errorBorrado = `${res.errorBorrado ? res.errorBorrado + '; ' : ''}«${e.titulo}»: ${err.message}`;
            console.log(`        no se pudo borrar el anterior «${e.titulo}»: ${err.message}`);
          }
        }
        if (res.borrados.length) console.log(`        sustituido: ${res.borrados.map((e: ApunteApp) => `«${e.titulo}»`).join(', ')}`);
      }
    } catch (err: any) {
      res.error = err.message;
      console.log(`  [${i + 1}/${hacer.length}] ERROR ${a.titulo}: ${err.message}`);
    }
    resultados.push(res);
  }

  const ok = resultados.filter((x) => x.creadoId).length;
  const f = guardarRegistro('subida-apuntes', {
    fecha: new Date().toISOString(),
    api: op.api,
    convocatoria: { id: convocatoria.id, anyo: convocatoria.anyo },
    carpeta: op.carpeta,
    opciones: { temas: op.temas, reemplazar: op.reemplazar, orden: op.orden },
    acciones: acciones.map(({ existentes, ...a }) => ({ ...a, existentes })),
    resultados,
  });
  console.log(`\nSubidos ${ok} de ${hacer.length}. Errores: ${hacer.length - ok}.`);
  console.log(`Registro: ${f}`);
  console.log(`Para deshacerlo: npx ts-node scripts/subir-apuntes.ts --revertir="${f}" --aplicar`);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`\nERROR: ${e.message}`);
    process.exitCode = 1;
  });
}
