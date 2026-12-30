import { CacheMemoria } from '../common/helpers/cache-memoria';
import { Injectable, Logger, NotFoundException, BadRequestException, ForbiddenException } from '@nestjs/common';
import { borrarTemas } from '../common/helpers/borrado.helper';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In, Brackets } from 'typeorm';
import { Tema } from './tema.entity';
import { TemaNormativa } from './tema-normativa.entity';
import { Articulo } from '../normativa/articulo.entity';
import { ExamenAnterior } from './examen-anterior.entity';
import { PreguntaTest } from '../test/pregunta-test.entity';
import { NivelNormativa } from './tema-normativa.entity';
import { ApunteOploraService } from '../apunte-oplora/apunte-oplora.service';
import { FlashcardService } from '../flashcard/flashcard.service';
import { TestService, sqlArticulosDeTemas } from '../test/test.service';
import { ApunteOplora } from '../apunte-oplora/apunte-oplora.entity';
import { Flashcard } from '../flashcard/flashcard.entity'; 
import { RepasoFC } from '../flashcard/repaso-fc.entity';
import { ApunteUsuario } from '../apunte-usuario/apunte-usuario.entity'; // ajusta la ruta real
import { randomUUID } from 'crypto';
import { createClient } from '@supabase/supabase-js';
import { ResultadoTest } from '../test/resultado-test.entity';
import { UsuarioOposicion } from '../usuario/usuario-oposicion.entity';
import { Convocatoria } from '../convocatoria/convocatoria.entity';
import { forwardRef, Inject } from '@nestjs/common';
import { sanitizarNombreArchivo } from '../common/helpers/sanitizar-nombre-archivo.helper';
import { parseFraccion } from '../common/helpers/penalizacion.helper';
import { registrarDiaDeEstudio } from '../common/helpers/consumo.helper';




const ES_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Tiempo empleado en un simulacro (lo mide la app): nunca negativo ni más de un día
const segundosValidos = (s: unknown) => Math.min(86_400, Math.max(0, Math.trunc(Number(s)) || 0));

@Injectable()
export class TemaService {
  private readonly logger = new Logger('TemaService');
  private supabase = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_KEY!,
);
  constructor(
    @InjectRepository(Tema)
    private readonly temaRepo: Repository<Tema>,
    @InjectRepository(TemaNormativa)
    private readonly temaNormativaRepo: Repository<TemaNormativa>,
    @InjectRepository(Articulo)
    private readonly articuloRepo: Repository<Articulo>,
    @InjectRepository(ExamenAnterior)
    private readonly examenRepo: Repository<ExamenAnterior>,
    @InjectRepository(PreguntaTest)
    private readonly preguntaTestRepo: Repository<PreguntaTest>,
    private readonly apunteOploraService: ApunteOploraService,
    private readonly flashcardService: FlashcardService,
    @InjectRepository(ApunteOplora)
    private readonly apunteOploraRepo: Repository<ApunteOplora>,
    @InjectRepository(Flashcard)
    private readonly flashcardRepo: Repository<Flashcard>,
    @InjectRepository(RepasoFC)
    private readonly repasoFcRepo: Repository<RepasoFC>,
    @InjectRepository(ApunteUsuario)
    private readonly apunteUsuarioRepo: Repository<ApunteUsuario>,
    @InjectRepository(ResultadoTest)
    private readonly resultadoTestRepo: Repository<ResultadoTest>,
    @InjectRepository(UsuarioOposicion)
    private readonly usuarioOposicionRepo: Repository<UsuarioOposicion>,
    @InjectRepository(Convocatoria)
    private readonly convocatoriaRepo: Repository<Convocatoria>,
    @Inject(forwardRef(() => TestService))
    private readonly testService: TestService,
  ) {}

  
  // ⭐ conNormativa=false: solo los temas, sin los artículos vinculados (con todo su texto) ni sus
  // leyes. El temario, Flashcards y el modal de test solo necesitan número y título, y cargar la
  // normativa de 45 temas hacía muy lenta la lista.
  async findByConvocatoria(convocatoriaId: string, conNormativa = true): Promise<Tema[]> {
  if (!conNormativa) {
    return this.temaRepo.find({ where: { convocatoria: { id: convocatoriaId } }, order: { numero: 'ASC' } });
  }
  // ⭐ Solo las columnas que usa el admin de temas. Antes se cargaban enteros el artículo (con su
  // contenido) y la versión de la ley (con su textoCompleto) por cada vínculo: con cientos de
  // artículos vinculados la respuesta pasaba de cientos de MB y la página no cargaba.
  const columnasTema = Object.fromEntries(
    this.temaRepo.metadata.columns.filter((c) => !c.relationMetadata).map((c) => [c.propertyName, true]),
  );
  const ley = { id: true, version: true, ley: { id: true, nombre: true, siglas: true } };
  const tituloRef = { id: true, versionLey: ley };
  return this.temaRepo.find({
    where: { convocatoria: { id: convocatoriaId } },
    order: { numero: 'ASC' },
    select: {
      ...columnasTema,
      normativas: {
        id: true,
        nivel: true,
        articulo: {
          id: true,
          numero: true,
          titulo: true,
          capitulo: { id: true, tituloRef },
          tituloRef,
          seccion: { id: true, capitulo: { id: true, tituloRef } },
        },
      },
    } as any,
    relations: [
      'normativas',
      'normativas.articulo',
      'normativas.articulo.capitulo',
      'normativas.articulo.capitulo.tituloRef',
      'normativas.articulo.capitulo.tituloRef.versionLey',
      'normativas.articulo.capitulo.tituloRef.versionLey.ley',
      // ⭐ Artículos que cuelgan directamente de un Título (sin capítulo) o de
      // una Sección: sin estas rutas el admin no sabía de qué ley eran ("—").
      'normativas.articulo.tituloRef',
      'normativas.articulo.tituloRef.versionLey',
      'normativas.articulo.tituloRef.versionLey.ley',
      'normativas.articulo.seccion',
      'normativas.articulo.seccion.capitulo',
      'normativas.articulo.seccion.capitulo.tituloRef',
      'normativas.articulo.seccion.capitulo.tituloRef.versionLey',
      'normativas.articulo.seccion.capitulo.tituloRef.versionLey.ley',
    ],
  });
  }

  async findByOposicion(oposicionId: string): Promise<Tema[]> {
    return this.temaRepo
      .createQueryBuilder('tema')
      .leftJoin('tema.convocatoria', 'conv')
      .leftJoin('conv.oposicion', 'op')
      .where('op.id = :oposicionId', { oposicionId })
      .orderBy('tema.numero', 'ASC')
      .getMany();
  }

  async findOne(id: string): Promise<Tema> {
    const tema = await this.temaRepo.findOne({ where: { id } });
    if (!tema) throw new NotFoundException('Tema no encontrado');
    return tema;
  }

    async create(body: any): Promise<Tema> {
      const { convocatoriaId, ...resto } = body;

      const tema = this.temaRepo.create({
        ...resto,
        claveEstable: resto.claveEstable || randomUUID(),
        convocatoria: convocatoriaId ? { id: convocatoriaId } as any : undefined,
      } as Partial<Tema>); 

      return this.temaRepo.save(tema);
    }

  async update(id: string, body: any): Promise<Tema> {
    await this.temaRepo.update(id, body);
    const actualizado = await this.temaRepo.findOne({ where: { id } });
    if (!actualizado) throw new NotFoundException('Tema no encontrado');
    return actualizado;
  }

async remove(id: string) {
  // ⭐ apunteOploraService.eliminar() borra el archivo en Supabase Storage además de la fila
  // en BD. El borrado de storage es un efecto externo no transaccional: una transacción de BD
  // no puede revertirlo si falla a mitad. Por eso se hace aquí, fuera/antes de la transacción,
  // en "best effort" (igual que hacía el código original) — cada apunte se intenta borrar
  // (storage + fila) de forma independiente.
  const apuntes = await this.apunteOploraRepo.find({ where: { tema: { id } as any } });
  for (const apunte of apuntes) {
    try {
      await this.apunteOploraService.eliminar(apunte.id);
    } catch (e) {
      console.error(`Error eliminando apunte OPLORA ${apunte.id} del tema ${id}:`, e);
    }
  }

  // ⭐ Todo lo que sigue son escrituras puras de BD (sin efectos externos), así que se agrupan
  // en una única transacción: si cualquier paso falla, no se confirma ninguno y el tema queda
  // intacto para poder reintentar el borrado, en vez de quedar parcialmente borrado.
  // ⭐ Antes fallaba si el tema tenía resultados de test, duelos, notas, preguntas cortas…
  // Ahora el historial de los usuarios se conserva sin el tema y el contenido se borra.
  await this.temaRepo.manager.transaction((manager) => borrarTemas(manager, [id]));
  return { ok: true };
}

  async getNormativa(temaId: string): Promise<TemaNormativa[]> {
    return this.temaNormativaRepo.find({
      where: { tema: { id: temaId } },
      relations: [
        'articulo',
        'articulo.capitulo',
        'articulo.capitulo.tituloRef',
        'articulo.capitulo.tituloRef.versionLey',
        'articulo.capitulo.tituloRef.versionLey.ley',
        'articulo.tituloRef',
        'articulo.tituloRef.versionLey',
        'articulo.tituloRef.versionLey.ley',
        'articulo.seccion',
        'articulo.seccion.capitulo',
        'articulo.seccion.capitulo.tituloRef',
        'articulo.seccion.capitulo.tituloRef.versionLey',
        'articulo.seccion.capitulo.tituloRef.versionLey.ley',
      ],
    });
  }

  async vincularArticulo(temaId: string, articuloId: string) {
    const existing = await this.temaNormativaRepo.findOne({
      where: {
        tema: { id: temaId },
        articulo: { id: articuloId },
      },
    });
    if (existing) return existing;

    const vinculo = this.temaNormativaRepo.create({
      tema: { id: temaId } as any,
      articulo: { id: articuloId } as any,
    });
    return this.temaNormativaRepo.save(vinculo);
  }

  async desvincularArticulo(temaId: string, articuloId: string) {
    const vinculo = await this.temaNormativaRepo.findOne({
      where: {
        tema: { id: temaId },
        articulo: { id: articuloId },
      },
    });
    if (!vinculo) throw new NotFoundException('Vínculo no encontrado');
    return this.temaNormativaRepo.remove(vinculo);
  }

  
  async desvincularNormativa(temaNormativaId: string) {
    await this.temaNormativaRepo.delete(temaNormativaId);
  }

  async getExamenesByConvocatoria(convocatoriaId: string) {
  const examenes = await this.examenRepo.find({
    where: { convocatoria: { id: convocatoriaId } } as any,
    order: { anyo: 'DESC', creadoEn: 'DESC' },
  });

  if (examenes.length === 0) return [];

  const conteos = await this.preguntaTestRepo
    .createQueryBuilder('p')
    .select('p.examenAnteriorId', 'examenId')
    .addSelect('COUNT(*)', 'total')
    .where('p.examenAnteriorId IN (:...ids)', { ids: examenes.map((e) => e.id) })
    .groupBy('p.examenAnteriorId')
    .getRawMany();

  const mapaConteos: Record<string, number> = {};
  for (const c of conteos) mapaConteos[c.examenId] = parseInt(c.total);

  return examenes.map((e) => ({ ...e, totalPreguntas: mapaConteos[e.id] ?? 0 }));
}

// En TemaService
async getExamenesByOposicionUsuario(usuarioId: string, oposicionId: string) {
  const uo = await this.usuarioOposicionRepo.findOne({
    where: { usuario: { id: usuarioId } as any, oposicion: { id: oposicionId } as any },
    relations: ['convocatoriaActiva'],
  });
  const convocatoriaId = uo?.convocatoriaActiva?.id;
  if (!convocatoriaId) return { convocatoria: null, examenes: [] };

  const convocatoria = await this.convocatoriaRepo.findOne({ where: { id: convocatoriaId } });
  const examenes = await this.getExamenesByConvocatoria(convocatoriaId);

  return { convocatoria, examenes };
}

  async getExamenesByTema(temaId: string) {
    const tema = await this.temaRepo.findOne({
      where: { id: temaId },
      relations: ['convocatoria'],
    });
    if (!tema?.convocatoria) return [];
    return this.examenRepo.find({
      where: { convocatoria: { id: tema.convocatoria.id } } as any,
      order: { anyo: 'DESC' },
    });
  }

  // ⭐ Quitados programarRepasoArticulo y sugerirRepasoArticulo: no hacían nada y no se usaban
  // (la ruta usa los de flashcard.service).

    async vincularNormativa(temaId: string, datos: {
    nivel: string;
    articuloId?: string;
    capituloId?: string;
    tituloId?: string;
    versionLeyId?: string;
  }) {
    // Verificar si ya existe el mismo vínculo
    if (datos.articuloId) {
      const existing = await this.temaNormativaRepo.findOne({
        where: { tema: { id: temaId }, articulo: { id: datos.articuloId } },
      });
      if (existing) return existing;
    }

    const tn = this.temaNormativaRepo.create({
      tema: { id: temaId } as any,
      nivel: datos.nivel as any,
      articulo: datos.articuloId ? { id: datos.articuloId } as any : undefined,
      capitulo: datos.capituloId ? { id: datos.capituloId } as any : undefined,
      titulo: datos.tituloId ? { id: datos.tituloId } as any : undefined,
      versionLey: datos.versionLeyId ? { id: datos.versionLeyId } as any : undefined,
    });
    return this.temaNormativaRepo.save(tn);
  }

  async getProgresoCompleto(
    usuarioId: string,
    temaId: string,
    oposicionId: string,
    porcentajeLecturaPrecalculado?: number,
    resultadosPrecargados?: any[],
  ) {
  // 1. LECTURA (50%) — promedio del % leído de apuntes OPLORA del tema
  // Si ya viene precalculado (ver getProgresoOposicion / getProgresoCompletoConvocatoria,
  // que lo calculan en batch para todos los temas a la vez), lo reutilizamos en vez de
  // volver a hacer las queries por apunte de este tema.
  let porcentajeLectura: number;
  if (porcentajeLecturaPrecalculado !== undefined) {
    porcentajeLectura = porcentajeLecturaPrecalculado;
  } else {
    const apuntesOplora = await this.apunteOploraService.findByTema(temaId);

    porcentajeLectura = 0;
    if (apuntesOplora.length > 0) {
      const progresos = await Promise.all(
        apuntesOplora.map(async (ap) => {
          const prog = await this.apunteOploraService.getProgreso(usuarioId, ap.id);
          return prog?.porcentaje ?? 0;
        })
      );
      porcentajeLectura = Math.round(progresos.reduce((a, b) => a + b, 0) / progresos.length);
    }
  }
  const puntosLectura = Math.round((porcentajeLectura / 100) * 50);

  // 2. TEST (25%) — % preguntas hechas + % acierto
  const progresoTest = await this.testService.getProgresoTema(usuarioId, oposicionId, temaId, resultadosPrecargados);
  const totalPreguntasTema = await this.getTotalPreguntasDelTema(temaId);

  // ⭐ Tope 100 %: preguntas ya contestadas que luego se desactivan podían hacerlo pasar de 100
  const pctPreguntasHechas = totalPreguntasTema > 0
    ? Math.min(100, (progresoTest.total / totalPreguntasTema) * 100)
    : 0;
  const pctAcierto = progresoTest.porcentajeAcierto ?? 0;

  let puntosTest = 0;
  if (pctPreguntasHechas >= 75) {
    puntosTest = pctAcierto >= 80 ? 25 : pctAcierto >= 60 ? 18 : 10;
  } else if (pctPreguntasHechas >= 50) {
    puntosTest = pctAcierto >= 80 ? 20 : pctAcierto >= 60 ? 15 : 8;
  } else if (pctPreguntasHechas >= 25) {
    puntosTest = pctAcierto >= 80 ? 12 : pctAcierto >= 60 ? 8 : 4;
  }

  // 3. FLASHCARDS (25%) — % dominadas
  const statsFC = await this.flashcardService.getEstadisticasFCTema(usuarioId, oposicionId, temaId);
  const pctDominadas = statsFC.total > 0 ? (statsFC.dominadas / statsFC.total) * 100 : 0;

  let puntosFlashcards = 0;
  if (pctDominadas >= 80) puntosFlashcards = 25;
  else if (pctDominadas >= 70) puntosFlashcards = 20;
  else if (pctDominadas >= 60) puntosFlashcards = 15;
  else if (pctDominadas >= 40) puntosFlashcards = 8;

  const porcentajeTotal = puntosLectura + puntosTest + puntosFlashcards;

  return {
    porcentajeTotal,
    desglose: {
      lectura: { porcentaje: porcentajeLectura, puntos: puntosLectura },
      test: {
        pctPreguntasHechas: Math.round(pctPreguntasHechas),
        pctAcierto: Math.round(pctAcierto),
        puntos: puntosTest,
      },
      flashcards: {
        pctDominadas: Math.round(pctDominadas),
        puntos: puntosFlashcards,
      },
    },
  };
}

// ⭐ Preguntas del tema: las ligadas al propio tema y las de los artículos vinculados al tema a
// cualquier nivel (artículo, capítulo, título o ley entera). Antes solo contaban los artículos
// vinculados uno a uno, así que un capítulo vinculado entero no sumaba.
// ⭐ Es igual para todos los usuarios: se guarda 5 minutos (el progreso del temario lo pedía
// para cada tema en cada visita).
private static readonly cacheTotalPreguntas = new CacheMemoria<number>(5 * 60_000);

async getTotalPreguntasDelTema(temaId: string): Promise<number> {
  return TemaService.cacheTotalPreguntas.obtener(temaId, () => this.contarPreguntasDelTema(temaId));
}

private async contarPreguntasDelTema(temaId: string): Promise<number> {
  return this.preguntaTestRepo
    .createQueryBuilder('p')
    .leftJoin('p.articulos', 'art')
    .leftJoin('p.temas', 'tmp')
    .where(new Brackets((qb) => {
      qb.where(`art.id IN (${sqlArticulosDeTemas(':...temasTotal')})`, { temasTotal: [temaId] })
        .orWhere('tmp.id = :temaIdTotal', { temaIdTotal: temaId });
    }))
    .andWhere('p.activa = true')
    .andWhere("p.estado = 'vigente'")
    .getCount();
}


  async getTodosExamenesOposicion(oposicionId: string) {
    const convocatorias = await this.convocatoriaRepo.find({
      where: { oposicion: { id: oposicionId } } as any,
      order: { anyo: 'DESC' },
    });

    if (convocatorias.length === 0) return [];

    const examenes = await this.examenRepo.find({
      where: { convocatoria: { id: In(convocatorias.map((c) => c.id)) } } as any,
      relations: ['convocatoria'],
      order: { anyo: 'DESC', creadoEn: 'DESC' },
    });

    if (examenes.length === 0) return [];

    const conteos = await this.preguntaTestRepo
      .createQueryBuilder('p')
      .select('p.examenAnteriorId', 'examenId')
      .addSelect('COUNT(*)', 'total')
      .where('p.examenAnteriorId IN (:...ids)', { ids: examenes.map((e) => e.id) })
      .groupBy('p.examenAnteriorId')
      .getRawMany();

    const mapaConteos: Record<string, number> = {};
    for (const c of conteos) mapaConteos[c.examenId] = parseInt(c.total);

    return examenes.map((e) => ({ ...e, totalPreguntas: mapaConteos[e.id] ?? 0 }));
  }

  // ⭐ Calcula el % de lectura de una lista de temas en batch: una sola query para traer
  // todos los apuntes de esos temas y una sola query (IN) para traer todo el progreso de
  // lectura del usuario en esos apuntes, en vez de una query por apunte por tema (N+1).
  private async calcularProgresoLecturaBatch(
    usuarioId: string,
    temas: Tema[],
  ): Promise<Map<string, number>> {
    const temaIds = temas.map((t) => t.id);
    const apuntes = await this.apunteOploraService.findByTemas(temaIds);
    const apunteIds = apuntes.map((a) => a.id);
    const mapaProgresoPorApunte = await this.apunteOploraService.getProgresosBatch(usuarioId, apunteIds);

    const apunteIdsPorTema = new Map<string, string[]>();
    for (const apunte of apuntes) {
      const temaId = (apunte as any).tema?.id;
      if (!temaId) continue;
      if (!apunteIdsPorTema.has(temaId)) apunteIdsPorTema.set(temaId, []);
      apunteIdsPorTema.get(temaId)!.push(apunte.id);
    }

    const mapaPorcentajeLecturaPorTema = new Map<string, number>();
    for (const tema of temas) {
      const ids = apunteIdsPorTema.get(tema.id) ?? [];
      if (ids.length === 0) {
        mapaPorcentajeLecturaPorTema.set(tema.id, 0);
        continue;
      }
      const suma = ids.reduce((acc, id) => acc + (mapaProgresoPorApunte.get(id) ?? 0), 0);
      mapaPorcentajeLecturaPorTema.set(tema.id, Math.round(suma / ids.length));
    }
    return mapaPorcentajeLecturaPorTema;
  }

  async getProgresoOposicion(usuarioId: string, oposicionId: string, convocatoriaId: string) {
  const temas = await this.temaRepo.find({
    where: { convocatoria: { id: convocatoriaId } },
  });

  if (temas.length === 0) {
    return { porcentajeGlobal: 0, temasCompletados: 0, totalTemas: 0 };
  }

  const mapaProgresoLectura = await this.calcularProgresoLecturaBatch(usuarioId, temas);
  const resultados = await this.testService.resultadosParaProgreso(usuarioId, oposicionId);

  const progresos = await Promise.all(
    temas.map((t) => this.getProgresoCompleto(usuarioId, t.id, oposicionId, mapaProgresoLectura.get(t.id) ?? 0, resultados))
  );

  const porcentajeGlobal = Math.round(
    progresos.reduce((acc, p) => acc + p.porcentajeTotal, 0) / temas.length
  );

  const temasCompletados = progresos.filter((p) => p.porcentajeTotal >= 80).length;

  return {
    porcentajeGlobal,
    temasCompletados,
    totalTemas: temas.length,
  };
}

async getProgresoCompletoConvocatoria(usuarioId: string, convocatoriaId: string, oposicionId: string) {
  const temas = await this.temaRepo.find({
    where: { convocatoria: { id: convocatoriaId } },
    order: { numero: 'ASC' },
  });

  const mapaProgresoLectura = await this.calcularProgresoLecturaBatch(usuarioId, temas);
  const historial = await this.testService.resultadosParaProgreso(usuarioId, oposicionId);

  const resultados = await Promise.all(
    temas.map(async (t) => {
      const progreso = await this.getProgresoCompleto(usuarioId, t.id, oposicionId, mapaProgresoLectura.get(t.id) ?? 0, historial);
      return { temaId: t.id, numero: t.numero, titulo: t.titulo, ...progreso };
    })
  );

  return resultados;
}

async crearExamen(datos: {
  convocatoriaId: string;
  nombre: string;
  anyo: number;
  mes?: string;
  tipo: string;
  parte: number;
  archivo?: Express.Multer.File;
}): Promise<ExamenAnterior> {
  // ⭐ El PDF es opcional: sin archivo se crea el examen vacío y se le añaden preguntas.
  let urlArchivo: string | null = null;
  if (datos.archivo) {
  // Sube el PDF a Supabase Storage, en su propio bucket dedicado a exámenes
  // (antes reutilizaba el bucket 'apuntes-oplora' de los apuntes OPLORA).
  const nombreLimpio = sanitizarNombreArchivo(datos.archivo.originalname);
  const nombreArchivo = `examenes/${datos.convocatoriaId}/${Date.now()}-${nombreLimpio}`;
  const { error } = await this.supabase.storage
    .from('examenes')
    .upload(nombreArchivo, datos.archivo.buffer, { contentType: 'application/pdf' });

  if (error) throw new Error(`Error subiendo PDF: ${error.message}`);

  const { data: urlData } = this.supabase.storage.from('examenes').getPublicUrl(nombreArchivo);
  urlArchivo = urlData.publicUrl;
  }

  const examen = this.examenRepo.create({
    nombre: datos.nombre,
    anyo: datos.anyo,
    mes: datos.mes,
    tipo: datos.tipo,
    parte: datos.parte,
    urlArchivo,
    convocatoria: { id: datos.convocatoriaId } as any,
  });

  return this.examenRepo.save(examen);
}

async eliminarExamen(id: string): Promise<void> {
  // ⭐ Las preguntas que solo existían para este examen (sin tema ni artículo) se borran;
  // las clasificadas se conservan para los tests y solo se desvinculan del examen.
  await this.preguntaTestRepo.query(
    `DELETE FROM preguntas_test p
      WHERE p."examenAnteriorId" = $1
        AND NOT EXISTS (SELECT 1 FROM preguntas_test_temas_temas t WHERE t."preguntasTestId" = p.id)
        AND NOT EXISTS (SELECT 1 FROM preguntas_test_articulos_articulos a WHERE a."preguntasTestId" = p.id)`,
    [id],
  );
  await this.preguntaTestRepo.update(
    { examenAnterior: { id } as any },
    { examenAnterior: null as any, ordenExamen: null },
  );
  await this.examenRepo.delete(id);
}

async getExamenConPreguntas(id: string) {
  const examen = await this.examenRepo.findOne({ where: { id } });
  if (!examen) return null;

  const preguntas = await this.preguntaTestRepo.find({
    where: { examenAnterior: { id } as any },
  });

  return { ...examen, totalPreguntas: preguntas.length };
}

/** ⭐ Simulacros (oficial y generado) solo en los planes que los incluyen; admin siempre. */
private async exigirSimulacros(usuarioId: string, rol?: string) {
  if (rol === 'admin') return;
  const v = await this.testService.verificarLimiteTest(usuarioId, 1, 'simulacro');
  if (!v.permitido) {
    throw new ForbiddenException(JSON.stringify({ motivo: v.motivo ?? 'simulacro_bloqueado', limite: 0 }));
  }
}

async getPreguntasDeExamen(examenId: string, usuarioId?: string, rol?: string) {
  if (usuarioId) await this.exigirSimulacros(usuarioId, rol);
  const examen = await this.examenRepo.findOne({
    where: { id: examenId },
    relations: ['convocatoria'],
  });
  if (!examen) throw new NotFoundException('Examen no encontrado');

  // ⭐ Orden del examen real (ordenExamen); las antiguas sin orden, por fecha de importación.
  const preguntas = await this.preguntaTestRepo.find({
    where: { examenAnterior: { id: examenId } as any },
    order: { ordenExamen: 'ASC', creadoEn: 'ASC' } as any,
  });

  return {
    examen: { id: examen.id, nombre: examen.nombre, anyo: examen.anyo, parte: examen.parte },
    convocatoria: examen.convocatoria,
    preguntas: preguntas.map((p) => ({
      id: p.id,
      enunciado: p.enunciado,
      opciones: p.opciones,
      // ⭐ Solo se avisa de las anuladas (no puntúan). NO incluir "correcta" aquí.
      anulada: p.estado === 'anulada',
    })),
  };
}

async corregirSimulacroGenerado(
  usuarioId: string,
  oposicionId: string,
  preguntaIds: string[],
  respuestas: { preguntaId: string; opcionElegida: number | null }[],
  sesionId?: string,
  tiempoSegundos?: number,
) {
  if (!ES_UUID.test(String(oposicionId ?? ''))) throw new BadRequestException('Oposición no válida');
  // ⭐ Todo en una transacción: si falla algo al corregir, la sesión no se gasta y se puede reintentar
  return this.resultadoTestRepo.manager.transaction(async (manager) => {
  // ⭐ Se corrige contra la sesión registrada al generar el simulacro: solo cuentan
  // las preguntas servidas, y con el índice correcto en el orden de opciones que vio
  // el usuario. Antes se comparaba con el orden original de la pregunta, así que con
  // 3 opciones barajadas (Policía Nacional) los aciertos salían casi al azar.
  const sesion = await this.testService.consumirSesion(usuarioId, 'simulacro_generado', sesionId, preguntaIds, manager);
  const correctaPorId = new Map(sesion.preguntas.map((p) => [p.id, p.correcta]));
  const opcionesPorId = new Map(sesion.preguntas.map((p) => [p.id, p.opciones])); // para revisarlo más adelante
  const listaRespuestas = Array.isArray(respuestas) ? respuestas : [];

  const uo = await this.usuarioOposicionRepo.findOne({
    where: { usuario: { id: usuarioId } as any, oposicion: { id: oposicionId } as any },
    relations: ['convocatoriaActiva'],
  });
  const convocatoria = await this.convocatoriaRepo.findOne({ where: { id: uo?.convocatoriaActiva?.id } });

  const encontradas = await this.preguntaTestRepo.find({
    where: { id: In(sesion.preguntas.map((p) => p.id)) } as any,
  });
  // Mismo orden que se sirvió
  const preguntas = sesion.preguntas
    .map((sp) => encontradas.find((p) => p.id === sp.id))
    .filter((p): p is PreguntaTest => !!p);

  const fraccion = parseFraccion(convocatoria?.fraccionPenalizacion);
  const fraccionBlanco = convocatoria?.permiteBlancos === false
    ? parseFraccion(convocatoria?.fraccionPenalizacionBlanco)
    : 0;

  let correctas = 0, incorrectas = 0, blancos = 0;
  const detalle: any[] = [];

  for (const pregunta of preguntas) {
    const respuesta = listaRespuestas.find((r) => r?.preguntaId === pregunta.id);
    const indiceCorrecta = correctaPorId.get(pregunta.id);

    // ⭐ El detalle lleva también `correcta`/`enBlanco` (como los tests normales) para que
    // el repaso inteligente y el progreso del tema no lo cuenten todo como fallos.
    if (!respuesta || typeof respuesta.opcionElegida !== 'number') {
      blancos++;
      detalle.push({ preguntaId: pregunta.id, estado: 'blanco', enBlanco: true, correcta: false, indiceCorrecta, opciones: opcionesPorId.get(pregunta.id) });
      continue;
    }

    const esCorrecta = respuesta.opcionElegida === indiceCorrecta;
    if (esCorrecta) {
      correctas++;
    } else {
      incorrectas++;
    }
    detalle.push({
      preguntaId: pregunta.id,
      estado: esCorrecta ? 'correcta' : 'incorrecta',
      enBlanco: false,
      correcta: esCorrecta,
      indiceSeleccionada: respuesta.opcionElegida,
      indiceCorrecta,
      opciones: opcionesPorId.get(pregunta.id),
    });
  }

  const puntosBrutos = correctas - incorrectas * fraccion - blancos * fraccionBlanco;
  const notaSobreDiez = preguntas.length > 0 ? Math.max(0, (puntosBrutos / preguntas.length) * 10) : 0; // nunca por debajo de 0
  const notaMinima = convocatoria?.notaMinimaAprobado ?? 5;
  const aprobarias = notaSobreDiez >= notaMinima;

  // ⭐ Auditoría M4: un simulacro contestado cuenta para la racha (antes no contaba)
  if (correctas + incorrectas > 0) await registrarDiaDeEstudio(manager, usuarioId);
  await manager.save(ResultadoTest, manager.create(ResultadoTest, {
    usuario: { id: usuarioId } as any,
    oposicion: { id: oposicionId } as any,
    totalPreguntas: preguntas.length,
    correctas,
    porcentaje: preguntas.length > 0 ? Math.round((correctas / preguntas.length) * 100) : 0,
    tipoTest: 'simulacro_generado',
    tiempoSegundos: segundosValidos(tiempoSegundos),
    detallePreguntas: detalle,
  } as any));

  return {
    totalPreguntas: preguntas.length,
    correctas,
    incorrectas,
    blancos,
    nota: Math.round(notaSobreDiez * 100) / 100,
    notaMinima,
    aprobarias,
    // ⭐ Para revisar el examen al terminar (índices en el orden en que se sirvieron).
    revision: detalle.map((d) => ({ ...d, explicacion: preguntas.find((p) => p.id === d.preguntaId)?.explicacion ?? null })),
  };
  });
}

async generarSimulacroOplora(usuarioId: string, oposicionId: string, ejercicioNumero: number, rol?: string) {
  // ⭐ Antes el simulacro OPLORA no comprobaba el plan: se podía hacer desde el plan gratuito.
  await this.exigirSimulacros(usuarioId, rol);
  const uo = await this.usuarioOposicionRepo.findOne({
    where: { usuario: { id: usuarioId } as any, oposicion: { id: oposicionId } as any },
    relations: ['convocatoriaActiva'],
  });
  const convocatoriaId = uo?.convocatoriaActiva?.id;
  if (!convocatoriaId) throw new BadRequestException('No tienes convocatoria activa');

  const convocatoria = await this.convocatoriaRepo.findOne({ where: { id: convocatoriaId } });
  const ejercicio = convocatoria?.ejercicios?.find((e: any) => e.numero === ejercicioNumero);
  if (!ejercicio) throw new NotFoundException('Ejercicio no encontrado en esta convocatoria');

  const numPreguntas = ejercicio.numPreguntas ?? 50;

  // Reutiliza el mismo generador que ya usa el sistema normal de tests,
  // sin filtrar por tema/ley concretos → mezcla todo el temario + normativa vinculada
  const preguntas = await this.testService.generarTest(
    oposicionId,
    numPreguntas,
    undefined, // temaId
    undefined, // versionLeyId
    undefined, // capituloId
    undefined, // tituloId
    'simulacro', // modo
    undefined, // nivel
    undefined, // dificultad
    usuarioId,
  );

  // ⭐ Registrar la sesión (preguntas + índice correcto en el orden servido) para corregir.
  await this.testService.registrarSesion(usuarioId, oposicionId, 'simulacro_generado', preguntas);

  return {
    ejercicio,
    convocatoria: {
      fraccionPenalizacion: convocatoria?.fraccionPenalizacion,
      notaMinimaAprobado: convocatoria?.notaMinimaAprobado,
    },
    sesionId: (preguntas[0] as any)?.sesionId ?? null,
    preguntas: preguntas.map((p: any) => ({
      id: p.id,
      enunciado: p.enunciado,
      opciones: p.opciones,
      // ⭐ sin "correcta", igual que en el simulacro oficial
    })),
  };
}

async corregirSimulacro(usuarioId: string, examenId: string, respuestas: { preguntaId: string; opcionElegida: number | null }[], rol?: string, tiempoSegundos?: number) {
  // ⭐ Misma comprobación de plan que al pedir las preguntas.
  await this.exigirSimulacros(usuarioId, rol);
  // ⭐ Se carga también la oposición de la convocatoria: antes no venía y el resultado
  // se guardaba con oposición vacía, así que el simulacro no aparecía en el progreso.
  const examen = await this.examenRepo.findOne({
    where: { id: examenId },
    relations: ['convocatoria', 'convocatoria.oposicion'],
  });
  const listaRespuestas = Array.isArray(respuestas) ? respuestas : [];
  if (!examen) throw new NotFoundException('Examen no encontrado');

  const todas = await this.preguntaTestRepo.find({
    where: { examenAnterior: { id: examenId } as any },
    order: { ordenExamen: 'ASC', creadoEn: 'ASC' } as any,
  });
  // ⭐ Las anuladas por el tribunal no puntúan (ni cuentan en el total), como en el examen real.
  const preguntas = todas.filter((p) => p.estado !== 'anulada');
  const anuladas = todas.filter((p) => p.estado === 'anulada');

  const fraccion = parseFraccion(examen.convocatoria.fraccionPenalizacion);
  const fraccionBlanco = examen.convocatoria.permiteBlancos === false
    ? parseFraccion(examen.convocatoria.fraccionPenalizacionBlanco)
    : 0;

  let correctas = 0;
  let incorrectas = 0;
  let blancos = 0;
  const detalle: any[] = [];

  for (const pregunta of preguntas) {
    const respuesta = listaRespuestas.find((r) => r?.preguntaId === pregunta.id);

    // ⭐ Mismo formato de detalle que los tests normales (`correcta`/`enBlanco`): antes solo
    // llevaba `estado` y el repaso inteligente y el progreso lo contaban todo como fallos.
    if (!respuesta || typeof respuesta.opcionElegida !== 'number') {
      blancos++;
      detalle.push({ preguntaId: pregunta.id, estado: 'blanco', enBlanco: true, correcta: false, indiceCorrecta: pregunta.correcta, opciones: pregunta.opciones });
      continue;
    }

    const esCorrecta = respuesta.opcionElegida === pregunta.correcta;
    if (esCorrecta) {
      correctas++;
    } else {
      incorrectas++;
    }
    detalle.push({
      preguntaId: pregunta.id,
      estado: esCorrecta ? 'correcta' : 'incorrecta',
      enBlanco: false,
      correcta: esCorrecta,
      indiceSeleccionada: respuesta.opcionElegida,
      indiceCorrecta: pregunta.correcta,
      opciones: pregunta.opciones,
    });
  }

  const puntosBrutos = correctas - incorrectas * fraccion - blancos * fraccionBlanco;
  const notaSobreDiez = preguntas.length > 0 ? Math.max(0, (puntosBrutos / preguntas.length) * 10) : 0; // nunca por debajo de 0
  const notaMinima = examen.convocatoria.notaMinimaAprobado ?? 5;
  const aprobarias = notaSobreDiez >= notaMinima;

  // ⭐ Auditoría M4: un simulacro contestado cuenta para la racha (antes no contaba)
  if (correctas + incorrectas > 0) await registrarDiaDeEstudio(this.resultadoTestRepo.manager, usuarioId);
  // Guardar resultado histórico
  // ⭐ No tiene sesión: el mismo examen entregado otra vez en menos de un minuto es un doble toque o
  // un reintento (antes se guardaba repetido)
  const guardado = await this.resultadoTestRepo.manager.transaction(async (m) => {
  await m.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`oficial:${usuarioId}:${examenId}`]);
  const [repetido] = await m.query(
    `SELECT 1 FROM resultados_test WHERE "usuarioId" = $1 AND "tipoTest" = 'simulacro_oficial'
        AND "creadoEn" > now() - interval '60 seconds' AND "detallePreguntas"->0->>'preguntaId' = $2 LIMIT 1`,
    [usuarioId, detalle[0]?.preguntaId ?? null],
  );
  if (repetido) return false;
  await m.save(ResultadoTest, m.create(ResultadoTest, {
    usuario: { id: usuarioId } as any,
    oposicion: { id: (examen.convocatoria as any).oposicion?.id } as any,
    totalPreguntas: preguntas.length,
    correctas,
    porcentaje: preguntas.length > 0 ? Math.round((correctas / preguntas.length) * 100) : 0,
    tipoTest: 'simulacro_oficial',
    tiempoSegundos: segundosValidos(tiempoSegundos),
    detallePreguntas: detalle,
  } as any));
  return true;
  });
  if (!guardado) this.logger.log(`Examen oficial ${examenId} repetido en menos de un minuto: no se guarda otra vez`);

  return {
    totalPreguntas: preguntas.length,
    correctas,
    incorrectas,
    blancos,
    nota: Math.round(notaSobreDiez * 100) / 100,
    notaMinima,
    aprobarias,
    anuladas: anuladas.length,
    // ⭐ Revisión en el orden del examen, con las anuladas incluidas (sin puntuar) y los
    // avisos de las preguntas que ya no entran en el temario o cuya normativa ha cambiado.
    revision: todas.map((p) => {
      const d = detalle.find((x) => x.preguntaId === p.id) ?? {
        preguntaId: p.id,
        estado: 'anulada',
        enBlanco: false,
        correcta: false,
        indiceSeleccionada: listaRespuestas.find((r) => r?.preguntaId === p.id)?.opcionElegida ?? null,
        indiceCorrecta: p.correcta,
      };
      return {
        ...d,
        explicacion: p.explicacion ?? null,
        estadoPregunta: p.estado,
        notaActualizacion: p.estado === 'desactualizada' ? p.notaActualizacion ?? null : null,
      };
    }),
  };
}

}

