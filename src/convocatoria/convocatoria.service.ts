import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { borrarConvocatorias } from '../common/helpers/borrado.helper';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Convocatoria, EstadoConvocatoria } from './convocatoria.entity';
import { DocumentoConvocatoria } from './documento-convocatoria.entity';
import { CreateConvocatoriaDto, UpdateConvocatoriaDto } from './convocatoria.dto';
import { Oposicion } from '../oposicion/oposicion.entity';
import { Tema } from '../tema/tema.entity';
import { NotaArticulo } from '../normativa/nota-articulo.entity';
import { TemaNormativa } from '../tema/tema-normativa.entity';
import { UsuarioOposicion } from '../usuario/usuario-oposicion.entity';
import { NotificacionService } from '../notificacion/notificacion.service';
import { TemaService } from '../tema/tema.service';
import { Flashcard } from '../flashcard/flashcard.entity';
import { ApunteOplora } from '../apunte-oplora/apunte-oplora.entity';
import { PreguntaTest } from '../test/pregunta-test.entity';
import { Cron, CronExpression } from '@nestjs/schedule';
import { LessThanOrEqual } from 'typeorm';
import { PsicotecnicoConfigOposicion } from '../psicotecnico/psicotecnico-config-oposicion.entity';

// Plantillas de titular reutilizadas también por NoticiaService al generar noticias
// 'oficial' a partir de un DocumentoConvocatoria (evita duplicar los textos en dos sitios).
export const PLANTILLAS_NOTICIA_DOCUMENTO: Record<string, (doc: DocumentoConvocatoria, anyo: number) => string> = {
  resolucion_convocatoria: (_, anyo) => `Resolución de la convocatoria ${anyo}`,
  lista_admitidos_provisional: (_, anyo) => `Lista provisional de admitidos · convocatoria ${anyo}`,
  lista_admitidos_definitiva: (_, anyo) => `Lista definitiva de admitidos · convocatoria ${anyo}`,
  lista_excluidos_provisional: (_, anyo) => `Lista provisional de excluidos · convocatoria ${anyo}`,
  lista_excluidos_definitiva: (_, anyo) => `Lista definitiva de excluidos · convocatoria ${anyo}`,
  fecha_examen: (_, anyo) => `Fecha de examen · convocatoria ${anyo}`,
  resultado_ejercicio: (_, anyo) => `Resultados de un ejercicio · convocatoria ${anyo}`,
  cronograma: (_, anyo) => `Nuevo cronograma · convocatoria ${anyo}`,
  normas_especificas: (_, anyo) => `Normas específicas · convocatoria ${anyo}`,
  nota_informativa: (doc) => doc.titulo,
  guia_inscripcion: (_, anyo) => `Guía de inscripción · convocatoria ${anyo}`,
  otro: (doc) => doc.titulo,
};

@Injectable()
export class ConvocatoriaService {
  constructor(
    @InjectRepository(Convocatoria)
    private readonly convocatoriaRepo: Repository<Convocatoria>,
    @InjectRepository(DocumentoConvocatoria)
    private readonly documentoRepo: Repository<DocumentoConvocatoria>,
    @InjectRepository(Oposicion)
    private readonly oposicionRepo: Repository<Oposicion>,
    @InjectRepository(Tema)
    private readonly temaRepo: Repository<Tema>,
    @InjectRepository(NotaArticulo)
    private readonly notaRepo: Repository<NotaArticulo>,
    @InjectRepository(TemaNormativa)
    private readonly temaNormativaRepo: Repository<TemaNormativa>,
    @InjectRepository(UsuarioOposicion) // ⭐ nuevo
    private readonly usuarioOposicionRepo: Repository<UsuarioOposicion>,
    private readonly temaService: TemaService,
    private readonly notificacionService: NotificacionService, 
    @InjectRepository(Flashcard)
    private readonly flashcardRepo: Repository<Flashcard>,
    @InjectRepository(ApunteOplora)
    private readonly apunteOploraRepo: Repository<ApunteOplora>,
    @InjectRepository(PreguntaTest)
    private readonly preguntaTestRepo: Repository<PreguntaTest>,
    @InjectRepository(PsicotecnicoConfigOposicion)
    private readonly psicotecnicoConfigRepo: Repository<PsicotecnicoConfigOposicion>,
  ) {}

  findByOposicion(oposicionId: string): Promise<Convocatoria[]> {
    return this.convocatoriaRepo.find({
      where: { oposicion: { id: oposicionId } },
      relations: ['documentos'],
      order: { anyo: 'DESC' },
    });
  }

  @Cron(CronExpression.EVERY_10_MINUTES)
  async revisarNotificacionesConvocatoriaPendientes() {
  const ahora = new Date();

  const pendientes = await this.convocatoriaRepo.find({
    where: {
      notificacionCambioEnviada: false,
      notificarCambioEn: LessThanOrEqual(ahora),
    } as any,
    relations: ['oposicion'],
  });

  for (const conv of pendientes) {
    const origenId = (conv as any).convocatoriaOrigenId;
    if (!origenId) continue;

    // ⭐ Solo a quien prepara AHORA esa oposición (inscripción activa y cuenta activa). Antes
    // llegaba también a quien la tuvo inscrita pero estaba con otra (p. ej. Policía Nacional),
    // y como el aviso no decía de qué oposición era, parecía de la suya.
    const usuariosVinculados = await this.usuarioOposicionRepo.find({
      where: { convocatoriaActiva: { id: origenId }, activa: true, usuario: { activo: true } } as any,
      relations: ['usuario'],
    });
    const nombreOposicion = conv.oposicion?.nombre ?? 'tu oposición';

    for (const uo of usuariosVinculados) {
      await this.notificacionService.crear({
        usuarioId: (uo.usuario as any).id,
        tipo: 'nueva_convocatoria' as any,
        titulo: `Nueva convocatoria ${conv.anyo} de ${nombreOposicion}`,
        mensaje: `Ya está disponible la convocatoria ${conv.anyo} de ${nombreOposicion}. ¿Quieres cambiarte?`,
        prioridad: 'alta' as any,
        urlAccion: `/app/oposicion/${conv.oposicion.id}/cambiar-convocatoria`,
      });
    }

    await this.convocatoriaRepo.update(conv.id, { notificacionCambioEnviada: true } as any);
  }
}


  async findDocumentosByHash(hash: string, convocatoriaId: string) {
  return this.documentoRepo.find({
    where: { hashContenido: hash, convocatoria: { id: convocatoriaId } },
  });
}

  async actualizarPlazo(id: string, inicio: Date, fin: Date): Promise<void> {
  await this.convocatoriaRepo.update(id, {
    plazoInscripcionInicio: inicio,
    plazoInscripcionFin: fin,
  });
}

  async findOne(id: string): Promise<Convocatoria> {
    const c = await this.convocatoriaRepo.findOne({
      where: { id },
      relations: ['oposicion', 'documentos'],
    });
    if (!c) throw new NotFoundException(`Convocatoria ${id} no encontrada`);
    return c;
  }

  findActivas(): Promise<Convocatoria[]> {
  return this.convocatoriaRepo.find({
    where: { estado: 'activa' as any },
    relations: ['oposicion'],
  });
}

  findActivasConUrl(): Promise<Convocatoria[]> {
    return this.convocatoriaRepo
      .createQueryBuilder('c')
      .where('c.estado = :estado', { estado: 'activa' })
      .andWhere('c.urlOficial IS NOT NULL')
      .getMany();
  }

 async create(dto: CreateConvocatoriaDto): Promise<Convocatoria> {
  const convocatoria = this.convocatoriaRepo.create({
    anyo: dto.anyo,
    plazas: dto.plazas,
    estado: dto.estado,
    turno: dto.turno,
    fechaExamen: dto.fechaExamen,
    urlOficial: dto.urlOficial,
    urlOficialNoAplica: dto.urlOficialNoAplica ?? false,
    fechaConvocatoria: dto.fechaConvocatoria ? new Date(dto.fechaConvocatoria) : undefined,
    plazoInscripcionInicio: (dto as any).plazoInscripcionInicio ? new Date((dto as any).plazoInscripcionInicio) : undefined,
    plazoInscripcionFin: (dto as any).plazoInscripcionFin ? new Date((dto as any).plazoInscripcionFin) : undefined,
    numeroSolicitudes: dto.numeroSolicitudes,
    numeroPresentados: dto.numeroPresentados,
    ejercicios: dto.ejercicios as any,
    permiteBlancos: dto.permiteBlancos,
    fraccionPenalizacion: dto.fraccionPenalizacion,
    fraccionPenalizacionBlanco: (dto as any).fraccionPenalizacionBlanco,
    notaMinimaAprobado: dto.notaMinimaAprobado,
    diferenciasAnterior: dto.diferenciasAnterior,
    requisitos: dto.requisitos,
    formacionPosterior: dto.formacionPosterior,
    descripcionAdicional: dto.descripcionAdicional,
    generaBolsaEmpleo: dto.generaBolsaEmpleo,
    bolsaEmpleoDescripcion: dto.bolsaEmpleoDescripcion,
    plazasDesglose: dto.plazasDesglose as any,
    fasesAdicionales: dto.fasesAdicionales as any,
    puestos: dto.puestos as any,
    bloquesTemario: dto.bloquesTemario as any,
    numOpcionesTest: dto.numOpcionesTest ?? null,
    numOpcionesPsicotecnico: dto.numOpcionesPsicotecnico ?? null,
    tienePsicotecnicos: dto.tienePsicotecnicos ?? true,
    oposicion: { id: dto.oposicionId } as any,
  });

  const resultado = await this.convocatoriaRepo.save(convocatoria);

  // Actualizar estado de la oposición según si hay convocatoria activa
  await this.actualizarEstadoOposicion(dto.oposicionId);

  return resultado;
}

private async actualizarEstadoOposicion(oposicionId: string): Promise<void> {
  const convocatoriaActiva = await this.convocatoriaRepo.findOne({
    where: { oposicion: { id: oposicionId }, estado: EstadoConvocatoria.ACTIVA },
  });

  await this.oposicionRepo.update(oposicionId, {
    activa: !!convocatoriaActiva,
  });
}

  async update(id: string, dto: UpdateConvocatoriaDto): Promise<Convocatoria> {
  await this.findOne(id);

  const payload: any = { ...dto };

  // Convertir cadenas vacías en null para campos de fecha
  if (payload.fechaConvocatoria === '') payload.fechaConvocatoria = null;
  if (payload.fechaExamen === '') payload.fechaExamen = null;
  if (payload.plazoInscripcionInicio === '') payload.plazoInscripcionInicio = null;
  if (payload.plazoInscripcionFin === '') payload.plazoInscripcionFin = null;

  // Convertir cadenas vacías en null para campos numéricos
  if (payload.numeroSolicitudes === '' as any) payload.numeroSolicitudes = null;
  if (payload.numeroPresentados === '' as any) payload.numeroPresentados = null;
  if (payload.numOpcionesTest === '' as any) payload.numOpcionesTest = null;
  if (payload.numOpcionesPsicotecnico === '' as any) payload.numOpcionesPsicotecnico = null;

  await this.convocatoriaRepo.update(id, payload);
  const convocatoria = await this.findOne(id);
  await this.actualizarEstadoOposicion((convocatoria.oposicion as any).id);
  return convocatoria;
}

async remove(id: string): Promise<void> {
  const convocatoria = await this.convocatoriaRepo.findOne({ where: { id }, relations: ['oposicion'] });
  if (!convocatoria) throw new NotFoundException('Convocatoria no encontrada');

  const usuariosAfectados = await this.usuarioOposicionRepo
    .createQueryBuilder('uo')
    .where('uo."convocatoriaActivaId" = :id', { id })
    .getCount();
  

  if (usuariosAfectados > 0) {
    throw new BadRequestException(`No se puede borrar: ${usuariosAfectados} usuario(s) vinculados.`);
  }

  // Los apuntes de cada tema se borran primero con su archivo (fuera de la transacción)
  const temas = await this.temaRepo.find({ where: { convocatoria: { id } as any } });
  for (const tema of temas) {
    await this.temaService.remove(tema.id);
  }
  // ⭐ El resto (documentos, exámenes anteriores, liga…) sin chocar con las claves foráneas
  await this.convocatoriaRepo.manager.transaction((manager) => borrarConvocatorias(manager, [id]));
  const oposicionId = (convocatoria as any).oposicion?.id;
  if (oposicionId) await this.actualizarEstadoOposicion(oposicionId).catch(() => undefined);
}

  async saveDocumento(datos: Partial<DocumentoConvocatoria>): Promise<DocumentoConvocatoria> {

  try {
    const doc = this.documentoRepo.create(datos);
    const guardado = await this.documentoRepo.save(doc);

    return guardado;
  } catch (error: any) {

    throw error;
  }
}

  async findDocumentosByUrl(url: string, convocatoriaId: string) {
  const existentes = await this.documentoRepo.find({
    where: { urlPdf: url, convocatoria: { id: convocatoriaId } },
  });
  return existentes;
}

  findDocumentosByConvocatoria(convocatoriaId: string): Promise<DocumentoConvocatoria[]> {
  return this.documentoRepo.find({
    where: { convocatoria: { id: convocatoriaId } },
    order: { detectadoEn: 'DESC' },
  });
}

async copiarConvocatoria(id: string): Promise<Convocatoria> {
  // ⭐ Auditoría A6: toda la copia va en una transacción. Si algo falla, no queda una
  // convocatoria nueva a medio copiar.
  return this.convocatoriaRepo.manager.transaction(async (m) => {
    const convocatoriaRepo = m.getRepository(Convocatoria);
    const temaRepo = m.getRepository(Tema);
    const temaNormativaRepo = m.getRepository(TemaNormativa);
    const flashcardRepo = m.getRepository(Flashcard);
    const apunteOploraRepo = m.getRepository(ApunteOplora);
    const notaRepo = m.getRepository(NotaArticulo);
    const psicotecnicoConfigRepo = m.getRepository(PsicotecnicoConfigOposicion);

    const original = await convocatoriaRepo.findOne({
      where: { id },
      relations: ['oposicion', 'temas'],
    });
    if (!original) throw new NotFoundException('Convocatoria no encontrada');

    const nueva = await convocatoriaRepo.save(convocatoriaRepo.create({
      anyo: original.anyo + 1,
      plazas: original.plazas,
      estado: 'borrador' as any,
      urlOficial: original.urlOficial,
      turno: original.turno,
      ejercicios: original.ejercicios,
      fraccionPenalizacion: original.fraccionPenalizacion,
      permiteBlancos: original.permiteBlancos,
      fraccionPenalizacionBlanco: original.fraccionPenalizacionBlanco,
      notaMinimaAprobado: original.notaMinimaAprobado,
      requisitos: original.requisitos,
      formacionPosterior: original.formacionPosterior,
      descripcionAdicional: original.descripcionAdicional,
      generaBolsaEmpleo: original.generaBolsaEmpleo,
      bolsaEmpleoDescripcion: original.bolsaEmpleoDescripcion,
      plazasDesglose: original.plazasDesglose,
      fasesAdicionales: original.fasesAdicionales,
      puestos: original.puestos,
      bloquesTemario: original.bloquesTemario,
      fechaConvocatoria: undefined,
      numeroSolicitudes: undefined,
      numeroPresentados: undefined,
      oposicion: { id: original.oposicion.id } as any,
    }));

    // Copiar temas
    const temas = await temaRepo.find({
      where: { convocatoria: { id } },
      relations: ['normativas', 'normativas.articulo', 'normativas.capitulo', 'normativas.titulo', 'normativas.versionLey'],
      order: { numero: 'ASC' },
    });

    const mapaTemasViejoNuevo: Record<string, string> = {};

    for (const tema of temas) {
      const nuevoTema = await temaRepo.save(temaRepo.create({
        numero: tema.numero,
        titulo: tema.titulo,
        tipo: tema.tipo,
        contexto: tema.contexto,
        bloque: tema.bloque,
        convocatoria: { id: nueva.id } as any,
        claveEstable: tema.claveEstable,
      }));
      mapaTemasViejoNuevo[tema.id] = nuevoTema.id;

      // Copiar vinculación de artículos (TemaNormativa)
      if (tema.normativas?.length) {
        for (const tn of tema.normativas) {
          // ⭐ Se copian todos los niveles del vínculo (artículo, capítulo, título o ley entera).
          // Antes se daba por hecho que siempre había artículo y la copia se rompía a medias.
          await temaNormativaRepo.save(temaNormativaRepo.create({
            nivel: tn.nivel,
            tema: { id: nuevoTema.id } as any,
            articulo: tn.articulo ? ({ id: tn.articulo.id } as any) : undefined,
            capitulo: tn.capitulo ? ({ id: tn.capitulo.id } as any) : undefined,
            titulo: tn.titulo ? ({ id: tn.titulo.id } as any) : undefined,
            versionLey: tn.versionLey ? ({ id: tn.versionLey.id } as any) : undefined,
          }));
        }
      }

          // Vincular preguntas al tema nuevo (copiando las filas de la tabla intermedia directamente)
        const preguntasVinculadas = await temaRepo.query(
          `SELECT "preguntasTestId" FROM preguntas_test_temas_temas WHERE "temasId" = $1`,
          [tema.id],
        );

        for (const fila of preguntasVinculadas) {
          await temaRepo.query(
            `INSERT INTO preguntas_test_temas_temas ("temasId", "preguntasTestId") VALUES ($1, $2) ON CONFLICT DO NOTHING`,
            [nuevoTema.id, fila.preguntasTestId],
          );
        }

      // Copiar Flashcards del tema
      // ⭐ Se cargan artículo y oposición (antes no se cargaban y la copia perdía el enlace al
      // artículo) y se copian también los campos del estándar de nov 2026.
      const flashcardsOrigen = await flashcardRepo.find({
        where: { tema: { id: tema.id } as any },
        relations: ['articulo', 'oposicion', 'usuario'],
      });
      for (const fc of flashcardsOrigen) {
        if ((fc as any).usuario) continue; // las personales no se copian
        await flashcardRepo.save(flashcardRepo.create({
          tipo: fc.tipo,
          nivel: fc.nivel,
          pregunta: fc.pregunta,
          respuesta: fc.respuesta,
          explicacion: fc.explicacion,
          esParaDuelo: fc.esParaDuelo,
          activa: fc.activa,
          tema: { id: nuevoTema.id } as any,
          articulo: fc.articulo ? { id: (fc.articulo as any).id } as any : undefined,
          oposicion: fc.oposicion ? { id: (fc.oposicion as any).id } as any : undefined,
          estado: fc.estado,
          bloque: fc.bloque,
          referencia: fc.referencia,
          normaSiglas: fc.normaSiglas,
          articuloNumero: fc.articuloNumero,
          apartado: fc.apartado,
          fechaReferencia: fc.fechaReferencia,
          estructura: fc.estructura,
          fechaRevision: fc.fechaRevision,
          fuenteValidacion: fc.fuenteValidacion,
          motivoObsolescencia: fc.motivoObsolescencia,
        } as any));
      }

      // Copiar Apuntes OPLORA del tema
      const apuntesOrigen = await apunteOploraRepo.find({ where: { tema: { id: tema.id } as any } });
      for (const ap of apuntesOrigen) {
        await apunteOploraRepo.save(apunteOploraRepo.create({
          titulo: ap.titulo,
          descripcion: ap.descripcion,
          urlArchivo: ap.urlArchivo,
          tipo: ap.tipo,
          orden: ap.orden,
          contenidoEstructurado: ap.contenidoEstructurado,
          textoCompleto: ap.textoCompleto,
          activo: ap.activo,
          versionLeyId: ap.versionLeyId,
          paginas: ap.paginas,
          tamanoBytes: ap.tamanoBytes,
          versionParser: ap.versionParser,
          tema: { id: nuevoTema.id } as any,
        } as any));
      }
    }

    // Copiar datos de usuarios — notas de temas
    for (const [temaViejoId, temaNuevoId] of Object.entries(mapaTemasViejoNuevo)) {
      const notas = await notaRepo.find({
        where: { tema: { id: temaViejoId } } as any,
        relations: ['usuario'],
      });
      for (const nota of notas) {
        await notaRepo.save(notaRepo.create({
          contenido: nota.contenido,
          fechaRepaso: nota.fechaRepaso,
          usuario: { id: (nota.usuario as any).id } as any,
          tema: { id: temaNuevoId } as any,
        }));
      }
    }

    // Copiar overrides de psicotécnicos específicos de esta convocatoria (si los hay).
    // La config "por defecto" de la oposición (convocatoria = null) ya se aplica sola a
    // la nueva convocatoria sin copiar nada; esto solo traslada excepciones puntuales.
    const configsConvocatoria = await psicotecnicoConfigRepo.find({
      where: { convocatoria: { id: original.id } as any },
    });
    for (const cfg of configsConvocatoria) {
      await psicotecnicoConfigRepo.save(psicotecnicoConfigRepo.create({
        tipo: cfg.tipo,
        habilitado: cfg.habilitado,
        oficial: cfg.oficial,
        subtiposHabilitados: cfg.subtiposHabilitados,
        dificultadesDisponibles: cfg.dificultadesDisponibles,
        oposicion: { id: original.oposicion.id } as any,
        convocatoria: { id: nueva.id } as any,
      }));
    }

    // Copiar ENLACES pregunta psicotécnica ↔ convocatoria (igual que con el banco de
    // Test/Tema): se vincula la MISMA pregunta a la convocatoria nueva, no se duplica.
    // Si luego el admin la desvincula/edita solo para la convocatoria nueva, la vieja
    // no se entera. Las preguntas "globales" (sin convocatorias) no necesitan copia,
    // ya aplican solas a cualquier convocatoria de la oposición.
    const preguntasPsicoVinculadas = await temaRepo.query(
      `SELECT "preguntaId" FROM preguntas_psicotecnicas_convocatorias WHERE "convocatoriaId" = $1`,
      [original.id],
    );
    for (const fila of preguntasPsicoVinculadas) {
      await temaRepo.query(
        `INSERT INTO preguntas_psicotecnicas_convocatorias ("preguntaId", "convocatoriaId") VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [fila.preguntaId, nueva.id],
      );
    }

    // ⭐ Programar notificación diferida (1 hora), en vez de notificar inmediatamente
    await convocatoriaRepo.update(nueva.id, {
      notificarCambioEn: new Date(Date.now() + 60 * 60 * 1000),
      notificacionCambioEnviada: false,
      convocatoriaOrigenId: original.id,
    } as any);

    return nueva;
  });
}

private readonly plantillasNoticia = PLANTILLAS_NOTICIA_DOCUMENTO;

async reprocesarurlOficial(id: string, nuevaUrl: string): Promise<void> {
  // Borrar todos los documentos existentes de esta convocatoria
  await this.documentoRepo.delete({ convocatoria: { id } as any });

  // Actualizar la URL y resetear el plazo (por si cambia la convocatoria de origen)
  await this.convocatoriaRepo.update(id, {
    urlOficial: nuevaUrl,
    plazoInscripcionInicio: null as any,
    plazoInscripcionFin: null as any,
  });
}

async getNoticiasByOposicion(oposicionId: string, limite: number = 3) {
  const convocatorias = await this.convocatoriaRepo.find({
    where: { oposicion: { id: oposicionId } },
    order: { anyo: 'DESC' },
  });

  if (convocatorias.length === 0) return [];

  const convocatoriaRelevante = convocatorias.find((c) => c.estado === 'activa') ?? convocatorias[0];

  const documentos = await this.documentoRepo.find({
    where: { convocatoria: { id: convocatoriaRelevante.id } },
    relations: ['convocatoria'],
    order: { detectadoEn: 'DESC' }, // ⭐ orden por cuándo se detectó, no por fecha de publicación
    take: limite,
  });

  return documentos.map((doc) => {
    const plantilla = this.plantillasNoticia[doc.tipo] ?? this.plantillasNoticia.otro;
    return {
      id: doc.id,
      titular: plantilla(doc, doc.convocatoria?.anyo ?? 0),
      descripcion: doc.descripcion,
      tipo: doc.tipo,
      fecha: doc.fechaPublicacion ?? doc.detectadoEn, // ⭐ para mostrar, sí usa la real si existe
      urlPdf: doc.urlPdf,
    };
  });
}

async getDocumentosCompletos(oposicionId: string) {
  const convocatorias = await this.convocatoriaRepo.find({
    where: { oposicion: { id: oposicionId } },
    order: { anyo: 'DESC' },
  });
  if (convocatorias.length === 0) return [];

  const convocatoriaRelevante = convocatorias.find((c) => c.estado === 'activa') ?? convocatorias[0];

  const documentos = await this.documentoRepo.find({
    where: { convocatoria: { id: convocatoriaRelevante.id } },
    order: { detectadoEn: 'DESC' },
  });

  return documentos.map((doc) => {
    const plantilla = this.plantillasNoticia[doc.tipo] ?? this.plantillasNoticia.otro;
    return {
      id: doc.id,
      titular: plantilla(doc, convocatoriaRelevante.anyo),
      descripcion: doc.descripcion,
      tipo: doc.tipo,
      fecha: doc.fechaPublicacion ?? doc.detectadoEn,
      urlPdf: doc.urlPdf,
    };
  });
}
}