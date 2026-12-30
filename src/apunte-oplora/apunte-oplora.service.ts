import { accesoDeUsuario, errorSuscripcion, estaInscrito, TEMA_GRATIS } from '../common/helpers/acceso.helper';
import { Injectable, NotFoundException, BadRequestException, ForbiddenException, forwardRef  } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In, Not } from 'typeorm';
import { ApunteOplora } from './apunte-oplora.entity';
import { ProgresoLectura } from './progreso-lectura.entity';
import { createClient } from '@supabase/supabase-js';
import pdfParse = require('pdf-parse');
import { SubrayadoApunte } from './subrayado-apunte.entity';
import { extraerLineasPDF } from './pdf-extractor';
import { clasificarDocumento } from './pdf-classifier';
import { NormativaService } from '../normativa/normativa.service';
import { sanitizarNombreArchivo } from '../common/helpers/sanitizar-nombre-archivo.helper';

// Lo que se envía en las listas de apuntes: todo menos el contenido
const CAMPOS_LISTA = {
  id: true, titulo: true, descripcion: true, urlArchivo: true, tipo: true, orden: true, activo: true,
  versionLeyId: true, paginas: true, tamanoBytes: true, versionParser: true, creadoEn: true,
} as const;


@Injectable()
export class ApunteOploraService {
  private supabase = createClient(
    process.env.SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_KEY!,
  );

  constructor(
    @InjectRepository(ApunteOplora)
    private readonly repo: Repository<ApunteOplora>,
    @InjectRepository(ProgresoLectura)
    private readonly progresoRepo: Repository<ProgresoLectura>,
    @InjectRepository(SubrayadoApunte)
    private readonly subrayadoRepo: Repository<SubrayadoApunte>,
    private readonly normativaService: NormativaService,
    @InjectRepository(ProgresoLectura)
    private readonly progresoLecturaRepo: Repository<ProgresoLectura>,
  ) {}

  
private parsearEstructura(texto: string) {
  const lineas = texto.split('\n').map(l => l.trim()).filter(l => l.length > 0);
  const secciones: { titulo: string; nivel: number; contenido: string }[] = [];
  let seccionActual: { titulo: string; nivel: number; contenido: string } | null = null;

  for (const linea of lineas) {
    const esTituloNumerico = /^\d+[\.\-]\s+[A-ZÁÉÍÓÚÑ]/.test(linea);
    const esTituloMayusculas = linea.length < 80 && linea === linea.toUpperCase() && linea.length > 3;

    if (esTituloNumerico || esTituloMayusculas) {
      if (seccionActual) secciones.push(seccionActual);
      seccionActual = {
        titulo: linea,
        nivel: esTituloNumerico ? 2 : 1,
        contenido: '',
      };
    } else if (seccionActual) {
      seccionActual.contenido += (seccionActual.contenido ? ' ' : '') + linea;
    } else {
      seccionActual = { titulo: 'Introducción', nivel: 1, contenido: linea };
    }
  }

  if (seccionActual) secciones.push(seccionActual);
  return secciones;
}
async subirArchivo(
  buffer: Buffer,
  nombreArchivo: string,
  mimeType: string,
  titulo: string,
  descripcion?: string,
  orden?: number,
  temaId?: string,
  oposicionId?: string,
  versionLeyId?: string,
): Promise<ApunteOplora> {
  const nombreSanitizado = sanitizarNombreArchivo(nombreArchivo);

  const carpeta = temaId ? `temas/${temaId}` : `oposiciones/${oposicionId}`;
  const path = `${carpeta}/${Date.now()}_${nombreSanitizado}`;

  const { error } = await this.supabase.storage
    .from('apuntes-oplora')
    .upload(path, buffer, { contentType: mimeType, upsert: false });

  if (error) throw new Error(`Error subiendo archivo: ${error.message}`);

  const { data: urlData } = this.supabase.storage
    .from('apuntes-oplora')
    .getPublicUrl(path);

  const tipo = mimeType.includes('pdf') ? 'pdf' : 'imagen';

  let contenidoEstructurado: any = null;
  let textoCompleto: string | null = null;

if (tipo === 'pdf') {
  try {
    const paginas = await extraerLineasPDF(buffer);
    const documentoLectura = clasificarDocumento(paginas, titulo);

    contenidoEstructurado = documentoLectura; // ⭐ nuevo formato completo
    textoCompleto = documentoLectura.bloques
      .map((b: any) => {
        if (b.tipo === 'lista') return b.items.join('. ');
        if (b.tipo === 'titulo' || b.tipo === 'parrafo' || b.tipo === 'articulo_legal') return b.texto;
        return '';
      })
      .join(' ');
  } catch (e) {
    console.error('Error parseando PDF con nuevo parser:', e);
    // Fallback al parser viejo si el nuevo falla
    try {
      const data = await pdfParse(buffer);
      textoCompleto = data.text;
      const secciones = this.parsearEstructura(data.text);
      contenidoEstructurado = { secciones };
    } catch (e2) {
      console.error('Error también en parser legacy:', e2);
    }
  }

  // ⭐ Antes, si no se podía leer el PDF, el apunte se guardaba igual y el alumno veía un lector
  // vacío. Ahora se avisa al admin y no se guarda (también se borra el archivo ya subido).
  if (!textoCompleto || textoCompleto.replace(/\s+/g, ' ').trim().length < 100) {
    await this.supabase.storage.from('apuntes-oplora').remove([path]).catch(() => undefined);
    throw new BadRequestException(
      'No se ha podido leer el texto de este PDF (o casi no tiene texto). Si es un PDF escaneado como imagen, ' +
      'pásalo por un OCR o expórtalo de nuevo con texto seleccionable y vuelve a subirlo.',
    );
  }
}

  const apunte = this.repo.create({
    titulo,
    descripcion,
    urlArchivo: urlData.publicUrl,
    tipo,
    orden: orden ?? 0,
    tamanoBytes: buffer.length,
    contenidoEstructurado,
    textoCompleto,
    versionParser: 2,
    versionLeyId,
    ...(temaId ? { tema: { id: temaId } as any } : {}),
    ...(oposicionId ? { oposicion: { id: oposicionId } as any } : {}),
  });

  return this.repo.save(apunte);
}

  async findByTema(temaId: string, conContenido = false): Promise<ApunteOplora[]> {
    return this.repo.find({
      where: { tema: { id: temaId }, activo: true },
      // ⭐ Sin el contenido: esta lista la recibe cualquiera y con ella se podían descargar enteros
      // los apuntes de pago. El contenido solo se da al abrir uno (findOne + exigirAccesoApunte).
      ...(conContenido ? {} : { select: CAMPOS_LISTA }),
      order: { orden: 'ASC', creadoEn: 'ASC' },
    });
  }

  // ⭐ Versión "batch" de findByTema: trae de una sola vez los apuntes de varios temas
  // (usado para evitar N+1 al calcular el progreso de todos los temas de una convocatoria).
  async findByTemas(temaIds: string[]): Promise<ApunteOplora[]> {
    if (temaIds.length === 0) return [];
    return this.repo.find({
      where: { tema: { id: In(temaIds) }, activo: true },
      relations: ['tema'],
      order: { orden: 'ASC', creadoEn: 'ASC' },
    });
  }

  // ⭐ Versión "batch" de getProgreso: una sola query con IN en vez de una query por apunte.
  async getProgresosBatch(usuarioId: string, apunteIds: string[]): Promise<Map<string, number>> {
    const mapa = new Map<string, number>();
    if (apunteIds.length === 0) return mapa;
    const progresos = await this.progresoRepo.find({
      where: { usuario: { id: usuarioId }, apunte: { id: In(apunteIds) } },
      relations: ['apunte'],
    });
    for (const p of progresos) {
      if (p.apunte?.id) mapa.set(p.apunte.id, p.porcentaje);
    }
    return mapa;
  }

  async eliminar(id: string): Promise<void> {
    const apunte = await this.repo.findOne({ where: { id } });
    if (!apunte) return;

     await this.progresoRepo.delete({ apunte: { id } as any });
     await this.subrayadoRepo.delete({ apunte: { id } as any });

    // ⭐ Auditoría M8: «Copiar convocatoria» copia los apuntes con el mismo archivo. Antes, al borrar
    // uno se borraba el archivo y la copia de la otra convocatoria se quedaba sin él. Ahora el
    // archivo solo se borra si ningún otro apunte lo usa.
    const otrosConElMismoArchivo = apunte.urlArchivo
      ? await this.repo.count({ where: { urlArchivo: apunte.urlArchivo, id: Not(id) } })
      : 0;
    let path: string | undefined;
    try {
      path = apunte.urlArchivo ? decodeURIComponent(new URL(apunte.urlArchivo).pathname.split('/apuntes-oplora/')[1] ?? '') || undefined : undefined;
    } catch {
      path = undefined; // enlace mal guardado: se borra la fila igualmente
    }

    if (path && otrosConElMismoArchivo === 0) {
      await this.supabase.storage
        .from('apuntes-oplora')
        .remove([path]);
    }

    // Borrado de la fila en BD se hace al final, tras confirmar la limpieza en Supabase:
    // si el borrado del storage fallase, la fila permanece y el borrado es reintentable.
    await this.repo.delete(id);
  }

  async actualizar(id: string, datos: { titulo?: string; descripcion?: string; orden?: number }): Promise<ApunteOplora> {
    await this.repo.update(id, datos);
    return this.repo.findOne({ where: { id } }) as Promise<ApunteOplora>;
  }

  async findOne(id: string): Promise<ApunteOplora> {
  // ⭐ El frontend necesita llegar hasta la oposición (vía tema.convocatoria.oposicion, o vía
  // el propio apunte.oposicion) para poder resolver las siglas de las leyes y pintar los
  // enlaces [SIGLAS artículo N] como clicables. Sin estas relaciones, oposicionId sale
  // undefined y los enlaces se quedan como texto plano sin poder hacer click.
  const apunte = await this.repo.findOne({
    where: { id },
    relations: ['tema', 'tema.convocatoria', 'tema.convocatoria.oposicion', 'oposicion'],
  });
  if (!apunte) throw new NotFoundException('Apunte no encontrado');
  return apunte;
}

  /**
   * ⭐ Sin acceso completo solo se puede abrir el apunte del Tema 1 (los generales de la
   * oposición y los de otros temas quedan para OPLORA). La lista de apuntes sí se ve.
   */
  async exigirAccesoApunte(usuarioId: string, apunte: ApunteOplora): Promise<void> {
    const acceso = await accesoDeUsuario(this.repo.manager, usuarioId);
    // ⭐ Solo los de la oposición que prepara (antes valía cualquier id)
    const opo = (apunte as any).tema?.convocatoria?.oposicion?.id ?? (apunte as any).oposicion?.id;
    if (acceso.motivo !== 'admin' && opo && !(await estaInscrito(this.repo.manager, usuarioId, opo))) {
      throw new ForbiddenException('Este apunte es de otra oposición');
    }
    if (acceso.completo) return;
    const numero = (apunte as any).tema?.numero;
    if (numero === TEMA_GRATIS) return;
    throw errorSuscripcion(numero ? 'tema_bloqueado' : 'requiere_suscripcion');
  }

  async findByOposicion(oposicionId: string, conContenido = false): Promise<ApunteOplora[]> {
  return this.repo.find({
    where: { oposicion: { id: oposicionId }, activo: true },
    relations: ['tema'], // para el candado de los que no son del Tema 1
    ...(conContenido ? {} : { select: { ...CAMPOS_LISTA, tema: { id: true, numero: true } } as any }),
    order: { orden: 'ASC' },
  });
}

async guardarProgreso(usuarioId: string, apunteId: string, porcentaje: number) {
  if (typeof porcentaje !== 'number' || Number.isNaN(porcentaje) || porcentaje < 0 || porcentaje > 100) {
    throw new BadRequestException('El porcentaje debe ser un número entre 0 y 100');
  }
  // ⭐ La columna es entera: con decimales (por ejemplo 33.5) daba error 500
  porcentaje = Math.round(porcentaje);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(apunteId))) {
    throw new BadRequestException('Apunte no válido');
  }

  const apunte = await this.repo.findOne({ where: { id: apunteId } });
  if (!apunte) throw new NotFoundException('Apunte no encontrado');

  // ⭐ De uno en uno por usuario y apunte: dos guardados a la vez creaban dos filas
  return this.progresoRepo.manager.transaction(async (m) => {
    await m.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`lectura:${usuarioId}:${apunteId}`]);
    const progreso = await m.findOne(ProgresoLectura, {
      where: { usuario: { id: usuarioId } as any, apunte: { id: apunteId } as any },
      order: { porcentaje: 'DESC' },
    });
    if (!progreso) {
      return m.save(ProgresoLectura, m.create(ProgresoLectura, {
        porcentaje,
        usuario: { id: usuarioId } as any,
        apunte: { id: apunteId } as any,
      }));
    }
    // Solo actualiza si el nuevo % es mayor (no retroceder progreso)
    if (porcentaje > progreso.porcentaje) {
      await m.update(ProgresoLectura, progreso.id, { porcentaje });
      progreso.porcentaje = porcentaje;
    }
    return progreso;
  });
}

async getProgreso(usuarioId: string, apunteId: string) {
  const progreso = await this.progresoRepo.findOne({
    where: { usuario: { id: usuarioId }, apunte: { id: apunteId } },
    order: { porcentaje: 'DESC' },
  });
  return { porcentaje: progreso?.porcentaje ?? 0 };
}

async getSubrayados(usuarioId: string, apunteId: string) {
  return this.subrayadoRepo.find({
    where: { usuario: { id: usuarioId }, apunte: { id: apunteId } },
    order: { inicio: 'ASC' },
  });
}

async crearSubrayado(
  usuarioId: string,
  apunteId: string,
  inicio: number,
  fin: number,
  textoSeleccionado: string,
  color: string = 'amarillo',
) {
  // ⭐ Misma comprobación que en los artículos (se guardaba cualquier cosa)
  const ini = Math.trunc(Number(inicio));
  const final = Math.trunc(Number(fin));
  if (!Number.isFinite(ini) || !Number.isFinite(final) || ini < 0 || final <= ini || final > 5_000_000) {
    throw new BadRequestException('Selección no válida');
  }
  return this.subrayadoRepo.save(this.subrayadoRepo.create({
    inicio: ini,
    fin: final,
    textoSeleccionado: String(textoSeleccionado ?? '').slice(0, 20000),
    color: typeof color === 'string' && /^[a-z]{1,20}$/i.test(color) ? color : 'amarillo',
    usuario: { id: usuarioId } as any,
    apunte: { id: apunteId } as any,
  }));
}

async borrarSubrayado(id: string, usuarioId: string) {
  await this.subrayadoRepo.delete({ id, usuario: { id: usuarioId } } as any);
}
 
}