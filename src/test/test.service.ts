import { CacheMemoria } from '../common/helpers/cache-memoria';
import { MAX_PREGUNTAS_POR_TEST } from '../config/plan-limits';
import { accesoDeUsuario, estadoAcceso, errorSuscripcion, estaInscrito, temaGratisDe } from '../common/helpers/acceso.helper';
import { InjectRepository } from '@nestjs/typeorm';
import { inicioDiaMadrid, inicioDiaMadridDesplazado, diaMadrid } from '../common/helpers/dia.helper';
import { Repository, In, Brackets } from 'typeorm';
import { Injectable, NotFoundException, ForbiddenException, BadRequestException, ConflictException } from '@nestjs/common';
import { SesionTest } from './sesion-test.entity';
import { ResultadoTest } from './resultado-test.entity';
import { Usuario } from '../usuario/usuario.entity';
import { PreguntaTest } from './pregunta-test.entity';
import { EstadoUsuario } from '../usuario/usuario.entity';
import { TemaNormativa, NivelNormativa } from '../tema/tema-normativa.entity';
import { Tema } from '../tema/tema.entity';
import { Articulo } from '../normativa/articulo.entity';
import { OposicionLey } from '../ley/oposicion-ley.entity';
import { resetearConsumosSiEsNuevoDia, registrarDiaDeEstudio } from '../common/helpers/consumo.helper';
import { ConfiguracionService } from '../config/configuracion.service';
import { UsuarioOposicion } from '../usuario/usuario-oposicion.entity';
import { sqlDeTema, sqlVisible } from '../flashcard/flashcard.service';
import { citasDeArticulos } from '../common/helpers/cita.helper';
import { preguntasEnJuego } from '../duelo/duelo.helper';
import { calcularRepaso, ordenarRepaso, sinBlancosFinales, PreguntaEnRepaso, RespuestaHistorial } from './repaso.helper';

// Tiempo que un test servido se puede terminar: se puede dejar a medias y seguir otro día
export const CADUCIDAD_SESION = 72 * 60 * 60 * 1000;

/**
 * Recorta el pool de opciones de una pregunta al número de opciones que use la
 * convocatoria activa del usuario (numOpcionesTest en Convocatoria).
 * No muta la fila guardada: opera sobre una copia y devuelve un nuevo índice
 * "correcta" recalculado.
 * Si numOpciones es null/undefined o >= opciones.length, devuelve tal cual.
 *
 * ⭐ Banco compartido de 4 opciones (nov 2026): si la pregunta marca cuál es su opción
 * «descartable» y hay que quitar exactamente una (4 → 3), se quita esa y se respeta el orden
 * de las demás. Así cada oposición de 3 opciones ve SIEMPRE la misma pregunta (estadísticas
 * e incidencias coherentes). Sin «descartable» (o si hay que quitar más de una) se mantiene el
 * recorte aleatorio de siempre.
 */
export function recortarOpcionesArticulo(
  opciones: string[],
  correcta: number,
  numOpciones?: number | null,
  descartable?: number | null,
): { opciones: string[]; correcta: number } {
  if (!numOpciones || numOpciones >= opciones.length || numOpciones < 2) {
    return { opciones, correcta };
  }

  if (
    typeof descartable === 'number' &&
    Number.isInteger(descartable) &&
    descartable >= 0 &&
    descartable < opciones.length &&
    descartable !== correcta &&
    opciones.length - 1 === numOpciones
  ) {
    const seleccion = opciones.filter((_, i) => i !== descartable);
    return { opciones: seleccion, correcta: correcta > descartable ? correcta - 1 : correcta };
  }

  const correctaTexto = opciones[correcta];
  const distractores = opciones.filter((_, i) => i !== correcta);

  // Barajar distractores y quedarnos con (numOpciones - 1)
  for (let i = distractores.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [distractores[i], distractores[j]] = [distractores[j], distractores[i]];
  }
  const seleccion = [correctaTexto, ...distractores.slice(0, numOpciones - 1)];

  // Barajar posición final para no dejar siempre la correcta en el índice 0
  for (let i = seleccion.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [seleccion[i], seleccion[j]] = [seleccion[j], seleccion[i]];
  }

  return { opciones: seleccion, correcta: seleccion.indexOf(correctaTexto) };
}

/**
 * ⭐ Opciones que ve el usuario de una pregunta del banco según su convocatoria.
 * Se recorta si la pregunta es de artículo (banco compartido) o si marca «descartable».
 * Las preguntas propias de un tema sin artículo ni «descartable» se muestran tal cual.
 */
export function opcionesParaConvocatoria(
  p: { opciones: string[]; correcta: number; descartable?: number | null; articulos?: any[] },
  numOpciones?: number | null,
): { opciones: string[]; correcta: number } {
  const recortable = !!p.articulos?.length || (p.descartable !== null && p.descartable !== undefined);
  return recortable
    ? recortarOpcionesArticulo(p.opciones, p.correcta, numOpciones, p.descartable)
    : { opciones: p.opciones, correcta: p.correcta };
}

/**
 * ⭐ Subconsulta con los artículos vinculados a unos temas (tabla temas_normativa), sea cual sea
 * el nivel del vínculo: artículo suelto, capítulo (también sus secciones), título o ley completa.
 * El artículo puede colgar de capítulo, de sección o directamente de título, y el título de una
 * versión de ley o de un libro.
 */
export function sqlArticulosDeTemas(parametroTemas: string): string {
  return `
    SELECT a_tn.id FROM articulos a_tn
    LEFT JOIN capitulos c_tn ON c_tn.id = a_tn."capituloId"
    LEFT JOIN secciones s_tn ON s_tn.id = a_tn."seccionId"
    LEFT JOIN capitulos cs_tn ON cs_tn.id = s_tn."capituloId"
    LEFT JOIN titulos t_tn ON t_tn.id = COALESCE(a_tn."tituloRefId", c_tn."tituloRefId", cs_tn."tituloRefId")
    LEFT JOIN libros l_tn ON l_tn.id = t_tn."libroId"
    INNER JOIN temas_normativa tn_tn ON tn_tn."temaId" IN (${parametroTemas}) AND (
      tn_tn."articuloId" = a_tn.id
      OR tn_tn."capituloId" = c_tn.id
      OR tn_tn."capituloId" = cs_tn.id
      OR tn_tn."tituloId" = t_tn.id
      OR (tn_tn."versionLeyId" IS NOT NULL AND (tn_tn."versionLeyId" = t_tn."versionLeyId" OR tn_tn."versionLeyId" = l_tn."versionLeyId"))
    )`;
}

/** Clave para detectar preguntas duplicadas: enunciado + opciones, sin mayúsculas ni espacios extra. */
function claveDuplicado(enunciado: string, opciones: any): string {
  const n = (v: any) => String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  return `${n(enunciado)}§${JSON.stringify((Array.isArray(opciones) ? opciones : []).map(n))}`;
}

/** 409 que la app reconoce: el test ya está guardado (p. ej. se perdió la respuesta al entregar). */
export const yaEntregado = () => new ConflictException({ statusCode: 409, motivo: 'ya_entregado', message: 'Este test ya está entregado' });

// ⭐ Topes de seguridad (ver generarTest y listarPreguntasBanco).
const MAX_PREGUNTAS_TEST = 100;
const PREGUNTAS_REPASO = 20; // por sesión de repaso; si tocan más, se hacen en otra
const MAX_POR_PAGINA_BANCO = 200;

/**
 * ⭐ Búsqueda por texto en el banco de preguntas del admin (dic 2026): busca el texto
 * en el enunciado, las opciones y la explicación, sin distinguir mayúsculas.
 * Con menos de 2 caracteres no filtra. Los comodines % y _ se buscan literalmente.
 */
function filtroTextoPregunta(q?: string): Brackets | null {
  const texto = (q ?? '').trim();
  if (texto.length < 2) return null;
  const patron = `%${texto.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
  return new Brackets((qb) => {
    qb.where('pregunta.enunciado ILIKE :patronTexto', { patronTexto: patron })
      .orWhere('pregunta.explicacion ILIKE :patronTexto', { patronTexto: patron })
      .orWhere('CAST(pregunta.opciones AS TEXT) ILIKE :patronTexto', { patronTexto: patron });
  });
}

export interface Pregunta {
  id?: string;
  sesionId?: string; // ⭐ sesión de test en la que se sirvió (ver SesionTest)

  enunciado: string;

  opciones: string[];

  correcta: number;

  explicacion?: string;

  articulo?: string;

  fuente?: string;
}

const ES_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class TestService {

  constructor(

    private readonly configuracionService: ConfiguracionService,

    @InjectRepository(ResultadoTest)
    private readonly resultadoRepo: Repository<ResultadoTest>,

    @InjectRepository(Usuario)
    private readonly usuarioRepo: Repository<Usuario>,

    @InjectRepository(PreguntaTest)
    private readonly preguntaRepo: Repository<PreguntaTest>,
    
    @InjectRepository(TemaNormativa)
    private readonly temaNormativaRepo: Repository<TemaNormativa>,

    @InjectRepository(Tema)
    private readonly temaRepo: Repository<Tema>,

    @InjectRepository(Articulo)
    private readonly articuloRepo: Repository<Articulo>,

  @InjectRepository(UsuarioOposicion)
  private readonly usuarioOposicionRepo: Repository<UsuarioOposicion>,

  @InjectRepository(SesionTest)
  private readonly sesionRepo: Repository<SesionTest>,

  ) {}

  /* =========================================================
     GENERAR TEST
  ========================================================= */

  /**
   * ⭐ Construye la query de preguntas con todos los filtros (tema, ley,
   * capítulo, título, oposición/convocatoria) SIN aplicar random/límite.
   * La usan tanto generarTest() (que además hace RANDOM()+limit+getMany)
   * como contarPreguntasDisponibles() (que solo hace getCount()), para que
   * ambos midan EXACTAMENTE lo mismo. Antes cada uno tenía su propia copia
   * de estos filtros y se desincronizaban con facilidad (fue la causa del
   * bug de "Test por Ley sin preguntas" del 25/09).
   */
  private async construirQueryPreguntas(
    oposicionId: string,
    temaId?: string,
    versionLeyId?: string,
    capituloId?: string,
    tituloId?: string,
    usuarioId?: string,
    temasIds?: string[],
  ) {
    let query = this.preguntaRepo
      .createQueryBuilder('pregunta')
      .leftJoinAndSelect(
        'pregunta.temas',
        'tema',
      )

      .leftJoinAndSelect(
        'pregunta.articulos',
        'articulo',
      );

    /* =========================================================
       FILTRO POR TEMA
    ========================================================= */

    // ⭐ Un tema incluye sus preguntas propias Y las de la normativa vinculada a ese tema
    // (artículos, capítulos, títulos o la ley entera en "Vincular normativa" del admin).
    // Antes, un tema sin preguntas propias pero con artículos vinculados decía "no hay preguntas".
    if (temaId) {
      query = query.andWhere(
        new Brackets((qb) => {
          qb.where('tema.id = :temaId', { temaId })
            .orWhere(`articulo.id IN (${sqlArticulosDeTemas(':...temasFiltroNorma')})`, { temasFiltroNorma: [temaId] });
        }),
      );
    }

    /* =========================================================
       FILTRO POR MULTIPLES TEMAS
    ========================================================= */

    if (temasIds && temasIds.length > 0) {
      query = query.andWhere(
        new Brackets((qb) => {
          qb.where('tema.id IN (:...temasIds)', { temasIds })
            .orWhere(`articulo.id IN (${sqlArticulosDeTemas(':...temasIdsNorma')})`, { temasIdsNorma: temasIds });
        }),
      );
    }

    /* =========================================================
       FILTRO POR CAPITULO
    ========================================================= */

    if (capituloId) {

      query = query
        .leftJoin(
          'articulo.capitulo',
          'capitulo',
        )
        .andWhere(
          'capitulo.id = :capituloId',
          { capituloId },
        );
    }

    /* =========================================================
       FILTRO POR TITULO
    ========================================================= */

    if (tituloId) {

      query = query
        .leftJoin(
          'articulo.capitulo',
          'capituloTitulo',
        )
        .leftJoin(
          'capituloTitulo.tituloRef',
          'titulo',
        )
        .andWhere(
          'titulo.id = :tituloId',
          { tituloId },
        );
    }

        // Resolver la convocatoria activa del usuario para esta oposición (si la tenemos)
    let convocatoriaActivaId: string | undefined;
    let numOpcionesTestActiva: number | null | undefined;
    if (usuarioId) {
      const uo = await this.usuarioOposicionRepo.findOne({
        where: { usuario: { id: usuarioId } as any, oposicion: { id: oposicionId } as any },
        relations: ['convocatoriaActiva'],
      });
      convocatoriaActivaId = uo?.convocatoriaActiva?.id;
      numOpcionesTestActiva = uo?.convocatoriaActiva?.numOpcionesTest;
    }

    /* =========================================================
       FILTRO POR VERSION LEY
    ========================================================= */

    if (versionLeyId) {
    query = query
      // ⭐ El artículo puede colgar de un Capítulo (capitulo → tituloRef → versionLey),
      // de una Sección dentro de un Capítulo (seccion → capitulo → tituloRef → versionLey),
      // o, si su Título no tiene capítulos (ej. Título Preliminar de la CE, arts. 1-9,
      // o el Título X, arts. 166-169), colgar directamente de un Título (tituloRef → versionLey).
      // Sin el camino de Sección, todos los artículos dentro de una sección (ej. CE
      // arts. 15-38, "De los derechos y libertades") quedaban invisibles para test,
      // consulta e importación por ley.
      .leftJoin('articulo.capitulo', 'capituloLey')
      .leftJoin('capituloLey.tituloRef', 'tituloViaCapituloLey')
      .leftJoin('articulo.seccion', 'seccionLey')
      .leftJoin('seccionLey.capitulo', 'capituloViaSeccionLey')
      .leftJoin('capituloViaSeccionLey.tituloRef', 'tituloViaSeccionLey')
      .leftJoin('articulo.tituloRef', 'tituloDirectoLey')
      .andWhere(
        new Brackets((qb) => {
          qb.where('tituloViaCapituloLey.versionLeyId = :versionLeyId', { versionLeyId })
            .orWhere('tituloViaSeccionLey.versionLeyId = :versionLeyId', { versionLeyId })
            .orWhere('tituloDirectoLey.versionLeyId = :versionLeyId', { versionLeyId });
        }),
      )
      // ⭐ Solo artículos vinculados al temario DE ESTA OPOSICIÓN (no de otra que use la misma
      // ley, p. ej. la Constitución), sea cual sea el nivel del vínculo en el tema: artículo
      // suelto, capítulo, título o ley entera. Antes solo contaban los artículos vinculados uno
      // a uno: si en un tema se vinculaba un capítulo o un título completo, sus artículos no
      // entraban en el "Test de esta ley".
      .andWhere(
        `articulo.id IN (${sqlArticulosDeTemas(
          `SELECT tm_ley.id FROM temas tm_ley
             LEFT JOIN convocatorias cv_ley ON cv_ley.id = tm_ley."convocatoriaId"
            WHERE cv_ley."oposicionId" = :oposicionIdLey${convocatoriaActivaId ? ' OR tm_ley."convocatoriaId" = :convocatoriaIdLey' : ''}`,
        )})`,
        { oposicionIdLey: oposicionId, ...(convocatoriaActivaId ? { convocatoriaIdLey: convocatoriaActivaId } : {}) },
      );
  }



  // ⭐ Un capítulo o un título suelto, también solo si está en el temario de esta oposición
  if (!versionLeyId && (capituloId || tituloId)) {
    query = query.andWhere(
      `articulo.id IN (${sqlArticulosDeTemas(
        `SELECT tm_ct.id FROM temas tm_ct JOIN convocatorias cv_ct ON cv_ct.id = tm_ct."convocatoriaId" WHERE cv_ct."oposicionId" = :oposicionIdCt`,
      )})`,
      { oposicionIdCt: oposicionId },
    );
  }

  /* =========================================================
       TEST GENERAL OPOSICION
    ========================================================= */

if (!temaId && (!temasIds || temasIds.length === 0) && !versionLeyId && !tituloId && !capituloId) {
  query = query
    .leftJoin('tema.convocatoria', 'convocatoria')
    .leftJoin('convocatoria.oposicion', 'oposicion')
    .leftJoin(
      TemaNormativa,
      'tn',
      'tn."articuloId" = articulo.id'
    )
    .leftJoin('tn.tema', 'temaNorm')
    .leftJoin('temaNorm.convocatoria', 'convocatoriaNorm')
    .leftJoin('convocatoriaNorm.oposicion', 'oposicionNorm')
    // ⭐ Igual que arriba: el artículo puede colgar de Capítulo, de una Sección
    // dentro de un Capítulo, o directamente de Título
    .leftJoin('articulo.capitulo', 'capituloArt')
    .leftJoin('capituloArt.tituloRef', 'tituloRefArt')
    .leftJoin('tituloRefArt.versionLey', 'versionLeyArt')
    .leftJoin('articulo.seccion', 'seccionArt')
    .leftJoin('seccionArt.capitulo', 'capituloViaSeccionArt')
    .leftJoin('capituloViaSeccionArt.tituloRef', 'tituloViaSeccionArt')
    .leftJoin('tituloViaSeccionArt.versionLey', 'versionLeyViaSeccionArt')
    .leftJoin('articulo.tituloRef', 'tituloDirectoArt')
    .leftJoin('tituloDirectoArt.versionLey', 'versionLeyDirectoArt')
    .leftJoin(
      OposicionLey,
      'ol',
      'ol."versionLeyId" = versionLeyArt.id OR ol."versionLeyId" = versionLeyViaSeccionArt.id OR ol."versionLeyId" = versionLeyDirectoArt.id'
    )
    .leftJoin('ol.oposicion', 'oposicionLey');

  if (convocatoriaActivaId) {
    // ⭐ si conocemos la convocatoria del usuario, filtramos por ella (más preciso)
    query = query.andWhere(
      '(convocatoria.id = :convocatoriaActivaId OR convocatoriaNorm.id = :convocatoriaActivaId OR oposicionLey.id = :oposicionId)',
      { convocatoriaActivaId, oposicionId },
    );
  } else {
    // Fallback: comportamiento anterior si no hay usuario/convocatoria resuelta
    query = query.andWhere(
      '(oposicion.id = :oposicionId OR oposicionNorm.id = :oposicionId OR oposicionLey.id = :oposicionId)',
      { oposicionId },
    );
  }
}



    /* =========================================================
       SOLO ACTIVAS
    ========================================================= */

    query = query.andWhere(
      'pregunta.activa = true',
    );

    // ⭐ Solo preguntas vigentes: las fuera de temario, desactualizadas o anuladas
    // de exámenes oficiales se quedan únicamente en el simulacro de su examen.
    query = query.andWhere("pregunta.estado = 'vigente'");

    // ⭐ Banco compartido (nov 2026): una convocatoria de N opciones solo recibe preguntas con
    // N opciones o más (las de más se recortan al servirlas). Antes, a una oposición de 4 le
    // llegaban tal cual las preguntas de 3 de otra oposición que compartía artículos.
    if (numOpcionesTestActiva && numOpcionesTestActiva >= 2) {
      query = query.andWhere('jsonb_array_length(pregunta.opciones) >= :numOpcionesMin', {
        numOpcionesMin: numOpcionesTestActiva,
      });
    }

    return { query, numOpcionesTestActiva };
  }

  /* =========================================================
     GENERAR TEST
  ========================================================= */

  /** ⭐ Solo se sirve contenido de la oposición que prepara (antes, con acceso completo, valía cualquiera). */
  private async exigirDeSuOposicion(usuarioId: string, oposicionId: string, temaIds: (string | undefined | null)[] = []) {
    const m = this.usuarioRepo.manager;
    if (!(await estaInscrito(m, usuarioId, oposicionId))) throw new ForbiddenException('No estás preparando esta oposición');
    const ids = [...new Set(temaIds.filter((t): t is string => !!t))];
    if (!ids.length) return;
    if (ids.length > 500 || ids.some((t) => !ES_UUID.test(t))) throw new BadRequestException('Tema no válido');
    const [f] = await m.query(
      `SELECT COUNT(*)::int AS n FROM temas t JOIN convocatorias c ON c.id = t."convocatoriaId" WHERE t.id = ANY($1::uuid[]) AND c."oposicionId" = $2`,
      [ids, oposicionId],
    );
    if (f.n !== ids.length) throw new ForbiddenException('Ese tema no es de tu oposición');
  }

  async generarTest(
    oposicionId: string,
    numPreguntas = 10,
    temaId?: string,
    versionLeyId?: string,
    capituloId?: string,
    tituloId?: string,
    modo?: string,
    nivel?: number,
    dificultad?: string,
    usuarioId?: string,
    temasIds?: string[],
    // ⭐ Retos: se usa la convocatoria del usuario (temas y nº de opciones) sin gastar su cupo de tests.
    sinLimite = false,
  ): Promise<Pregunta[]> {

    // ⭐ Normalizar numPreguntas ANTES de comprobar límites: con valores negativos
    // (p. ej. -1) se pasaban los límites del plan y luego slice(0, -1) devolvía
    // el banco entero menos una pregunta. Máximo 100 (simulacro oficial).
    numPreguntas = Math.min(Math.max(Math.trunc(Number(numPreguntas)) || 10, 1), MAX_PREGUNTAS_TEST);

    // ⭐ "primer_reto" (5 preguntas fáciles sin límite) solo vale para usuarios que
    // aún no lo han hecho; antes se podía repetir sin fin para saltarse el plan.
    if (modo === 'primer_reto' && usuarioId) {
      const u = await this.usuarioRepo.findOne({ where: { id: usuarioId }, select: { id: true, estado: true } });
      if (u?.estado === EstadoUsuario.ACTIVO) modo = undefined;
    }

    // Verificar límites si hay usuarioId
    if (usuarioId && modo !== 'primer_reto' && !sinLimite) {
      const tipoTest = temaId ? 'tema' : modo ?? 'rapido';
      const verificacion = await this.verificarLimiteTest(
        usuarioId,
        numPreguntas,
        tipoTest,
      );
      if (!verificacion.permitido) {
        throw new ForbiddenException(JSON.stringify({
          motivo: verificacion.motivo,
          limite: verificacion.limite,
        }));
      }
    }

    // ⭐ Sin acceso completo (acabada la prueba y sin pagar) solo se sirve el Tema 1 de la
    // oposición: un test general pasa a ser del Tema 1, y no hay simulacros ni tests por ley.
    // Se aplica también al crear duelos (sinLimite), que pasan por aquí con el retador.
    if (!ES_UUID.test(String(oposicionId ?? ''))) throw new BadRequestException('Oposición no válida');
    if (temasIds != null) temasIds = (Array.isArray(temasIds) ? temasIds : [temasIds]).map(String);
    if (usuarioId) {
      const acceso = await accesoDeUsuario(this.usuarioRepo.manager, usuarioId);
      if (acceso.motivo !== 'admin') await this.exigirDeSuOposicion(usuarioId, oposicionId, [temaId, ...(temasIds ?? [])]);
      if (!acceso.completo) {
        if (modo === 'simulacro' || versionLeyId || capituloId || tituloId) throw errorSuscripcion();
        const temaGratis = await temaGratisDe(this.usuarioRepo.manager, usuarioId, oposicionId);
        if (!temaGratis) throw errorSuscripcion('tema_bloqueado');
        if (temaId && temaId !== temaGratis) throw errorSuscripcion('tema_bloqueado');
        if (temasIds?.length) {
          if (!temasIds.includes(temaGratis)) throw errorSuscripcion('tema_bloqueado');
          temasIds = [temaGratis];
        }
        if (!temaId && !temasIds?.length) temaId = temaGratis;
      }
    }

    // =========================================================
    // PRIMER RETO (nivel 1, 5 preguntas, dificultad fácil)
    // =========================================================
    if (modo === 'primer_reto') {
      nivel = 1;
      numPreguntas = 5;
      dificultad = 'facil';
    }

    const { query, numOpcionesTestActiva } = await this.construirQueryPreguntas(
      oposicionId,
      temaId,
      versionLeyId,
      capituloId,
      tituloId,
      usuarioId,
      temasIds,
    );

    /* =========================================================
       RANDOM
       ⭐ Antes: `query.orderBy('RANDOM()').limit(numPreguntas * 3).getMany()`
       y luego deduplicar por p.id en JS. El problema es que `query` hace
       leftJoinAndSelect sobre relaciones many-to-many (temas, articulos):
       una pregunta vinculada a varios temas o artículos genera VARIAS filas
       SQL (una por combinación), así que el LIMIT corta a nivel de fila,
       no de pregunta única. Tras deduplicar, el número final de preguntas
       distintas variaba según qué filas duplicadas caían dentro del margen
       "x3" en cada tirada aleatoria — de ahí que a veces salieran 3 y otras
       4 preguntas en vez de siempre el número pedido.
       Ahora: primero se obtienen los IDs ÚNICOS que cumplen el filtro (sin
       fan-out, sin ORDER BY RANDOM() en SQL porque Postgres no permite
       combinarlo con DISTINCT), se baraja esa lista en JS y se recorta al
       número pedido, y solo entonces se cargan las preguntas completas por
       esos IDs — así el recuento final es siempre exacto.
    ========================================================= */
    const filasId = await query
      .clone()
      .select('pregunta.id', 'id')
      .distinct(true)
      .getRawMany();
    // ⭐ Sin las que está jugando en la Liga o en un duelo: aquí van con su solución
    const enJuego = usuarioId && !sinLimite ? await preguntasEnJuego(this.usuarioRepo.manager, usuarioId) : new Set<string>();
    const idsDisponibles = filasId.map((f: any) => f.id).filter((id: string) => !enJuego.has(id));

    // Fisher-Yates
    for (let i = idsDisponibles.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [idsDisponibles[i], idsDisponibles[j]] = [idsDisponibles[j], idsDisponibles[i]];
    }
    // ⭐ Primero las que no ha visto nunca y, cuando se acaban, las que hace más tiempo que no ve
    // (antes se repetían al azar aunque quedaran muchas sin ver). En los simulacros, los duelos y el
    // primer reto siguen siendo al azar.
    if (usuarioId && !sinLimite && modo !== 'simulacro' && modo !== 'primer_reto' && idsDisponibles.length > numPreguntas) {
      const vista = new Map<string, number>();
      for (const h of await this.historialDeRespuestas(usuarioId, oposicionId)) vista.set(h.preguntaId, h.fecha.getTime());
      idsDisponibles.sort((a: string, b: string) => (vista.get(a) ?? 0) - (vista.get(b) ?? 0));
    }
    const idsSeleccionados: string[] = idsDisponibles.slice(0, numPreguntas);
    // Se mezclan otra vez para que las nuevas no salgan siempre delante
    for (let i = idsSeleccionados.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [idsSeleccionados[i], idsSeleccionados[j]] = [idsSeleccionados[j], idsSeleccionados[i]];
    }

    const encontradas = idsSeleccionados.length
      ? await this.preguntaRepo.find({
          where: { id: In(idsSeleccionados) },
          relations: ['temas', 'articulos'],
        })
      : [];

    const porId = new Map(encontradas.map((p) => [p.id, p]));
    const preguntas = idsSeleccionados.map((id) => porId.get(id)).filter((p): p is PreguntaTest => !!p);
    const citas = await citasDeArticulos(this.preguntaRepo.manager, preguntas.map((p) => p.articulos?.[0]?.id));

    return preguntas.map((p) => {
      // El recorte de opciones (4→N) solo aplica a preguntas vinculadas a
      // artículo (banco compartido entre oposiciones/convocatorias). Las
      // preguntas por tema mantienen siempre sus opciones tal cual.
      const { opciones, correcta } = opcionesParaConvocatoria(p, numOpcionesTestActiva);

      return {
        id: p.id,
        enunciado: p.enunciado,
        opciones,
        correcta,
        explicacion: p.explicacion ?? '',
        articulo: citas.get(p.articulos?.[0]?.id as string),
        articuloId: p.articulos?.[0]?.id ?? null,
        temaId: p.temas?.[0]?.id ?? null,
        fuente: 'banco',
      };
    });
  }

  /**
   * ⭐ Cuenta cuántas preguntas hay disponibles para una combinación de
   * filtros (tema/varios temas/ley/capítulo/título), SIN generar el test.
   * Usa exactamente los mismos filtros que generarTest() (misma query
   * base vía construirQueryPreguntas), para que la pantalla de selección
   * de test pueda avisar ANTES de navegar a /app/test/:id si esa
   * combinación no tiene preguntas, en vez de dejar que el usuario
   * configure algo que luego no genera nada.
   */
  async contarPreguntasDisponibles(
    oposicionId: string,
    temaId?: string,
    versionLeyId?: string,
    capituloId?: string,
    tituloId?: string,
    usuarioId?: string,
    temasIds?: string[],
  ): Promise<{ total: number }> {
    // ⭐ Sin acceso completo el test sale solo del Tema 1: se cuenta lo mismo que se va a servir
    // (antes prometía las de todo el temario y luego salían menos)
    if (usuarioId && !temaId && !temasIds?.length && !(await accesoDeUsuario(this.usuarioRepo.manager, usuarioId)).completo) {
      temaId = (await temaGratisDe(this.usuarioRepo.manager, usuarioId, oposicionId)) ?? undefined;
      if (!temaId) return { total: 0 };
    }
    const { query } = await this.construirQueryPreguntas(
      oposicionId,
      temaId,
      versionLeyId,
      capituloId,
      tituloId,
      usuarioId,
      temasIds,
    );
    const total = await query.getCount();
    return { total };
  }

  /**
   * ⭐ Desglose por tema: cuántas preguntas hay disponibles PARA CADA tema
   * de la lista, además del total combinado. Permite que la pantalla de
   * selección de test (temas o bloque) avise de qué temas concretos no
   * tienen preguntas SIN bloquear el avance si al menos uno sí las tiene.
   */
  async contarPreguntasPorTemas(
    oposicionId: string,
    temasIds: string[],
    usuarioId?: string,
  ): Promise<{ porTema: Record<string, number>; total: number }> {
    const porTema: Record<string, number> = {};
    for (const temaId of temasIds) {
      const { query } = await this.construirQueryPreguntas(
        oposicionId,
        temaId,
        undefined,
        undefined,
        undefined,
        usuarioId,
        undefined,
      );
      porTema[temaId] = await query.getCount();
    }
    const { query: queryTotal } = await this.construirQueryPreguntas(
      oposicionId,
      undefined,
      undefined,
      undefined,
      undefined,
      usuarioId,
      temasIds,
    );
    const total = await queryTotal.getCount();
    return { porTema, total };
  }

  /* =========================================================
     ⭐ SESIÓN DE TEST
     Se registra al servir un test al usuario (generar / repaso). Cada
     pregunta servida lleva `sesionId`, que el frontend devuelve al guardar.
  ========================================================= */
  async registrarSesion(
    usuarioId: string,
    oposicionId: string | null,
    modo: string | null,
    preguntas: any[],
  ): Promise<any[]> {
    if (!preguntas?.length) return preguntas;
    const sesion = await this.sesionRepo.save(
      this.sesionRepo.create({
        usuario: { id: usuarioId } as any,
        oposicionId: oposicionId ?? null,
        modo: modo ?? null,
        preguntas: preguntas
          .filter((p) => p?.id)
          // Con las opciones tal como se sirvieron, para poder revisar el test más adelante
          .map((p) => ({ id: p.id, correcta: p.correcta, opciones: p.opciones })),
      }),
    );
    for (const p of preguntas) p.sesionId = sesion.id;
    return preguntas;
  }

  /* =========================================================
     ⭐ Consumir (marcar como usada) una sesión para corregirla.
     Si el cliente no envía sesionId (p. ej. el simulacro generado),
     se busca la última sesión sin usar de ese modo que contenga
     todas las preguntas enviadas.
  ========================================================= */
  async consumirSesion(
    usuarioId: string,
    modo: string,
    sesionId?: string | null,
    preguntaIds?: string[],
    // ⭐ Con la misma transacción que guarda el resultado: si algo falla, el simulacro no se pierde
    manager = this.sesionRepo.manager,
  ): Promise<SesionTest> {
    const sesiones = manager.getRepository(SesionTest);
    if (sesionId && !ES_UUID.test(String(sesionId))) throw new BadRequestException('Sesión no válida');
    let sesion: SesionTest | null = null;
    if (sesionId) {
      sesion = await sesiones.findOne({ where: { id: sesionId, usuario: { id: usuarioId } as any } });
    } else {
      const recientes = await sesiones.find({
        where: { usuario: { id: usuarioId } as any, modo, usada: false },
        order: { creadoEn: 'DESC' },
        take: 5,
      });
      const enviadas = new Set((preguntaIds ?? []).filter(Boolean));
      sesion =
        recientes.find((s) => enviadas.size > 0 && [...enviadas].every((id) => s.preguntas.some((p) => p.id === id))) ??
        null;
    }
    if (!sesion) throw new BadRequestException('No se encontró este test. Vuelve a generarlo.');
    if (sesion.usada) throw yaEntregado();
    if (Date.now() - new Date(sesion.creadoEn).getTime() > CADUCIDAD_SESION) {
      throw new BadRequestException('El test ha caducado. Genera uno nuevo.');
    }
    const marcado = await sesiones
      .createQueryBuilder()
      .update(SesionTest)
      .set({ usada: true })
      .where('id = :id AND usada = false', { id: sesion.id })
      .execute();
    if (!marcado.affected) throw yaEntregado();
    return sesion;
  }

  /* =========================================================
     GUARDAR RESULTADO
  ========================================================= */

 async guardarResultado(datos: {
  usuarioId: string;
  oposicionId: string;
  totalPreguntas: number;
  correctas: number;
  tipoTest: string;
  tiempoSegundos: number;
  temaId?: string;
  sesionId?: string;
  detallePreguntas: {
    preguntaId?: string;
    enunciado: string;
    correcta: boolean;
    enBlanco?: boolean;
    temaId?: string;
    articuloId?: string;
    indiceSeleccionada?: number | null;
    indiceCorrecta?: number;
  }[];
}): Promise<ResultadoTest> {

  /* =========================================================
     ⭐ SEGURIDAD: nunca confiar en la corrección/puntuación que
     manda el cliente (se puede falsificar desde el navegador).
     Se recalcula aquí contra la respuesta real guardada en BD,
     usando únicamente preguntaId + indiceSeleccionada del cliente.
  ========================================================= */
  /* ⭐ Solo cuentan las preguntas de la sesión servida a ESTE usuario, una vez
     cada una, comparando con el índice correcto en el orden que vio. Antes se
     aceptaba cualquier lista de preguntaId (repetidas, sin tope): una sola
     petición podía dar miles de puntos. */
  if (!datos.sesionId || !ES_UUID.test(String(datos.sesionId))) {
    throw new BadRequestException('Falta la sesión del test. Vuelve a empezar el test.');
  }
  const sesion = await this.sesionRepo.findOne({
    where: { id: datos.sesionId, usuario: { id: datos.usuarioId } as any },
  });
  if (!sesion) throw new BadRequestException('Sesión de test no válida');
  if (sesion.usada) throw yaEntregado();
  const CADUCIDAD_SESION_MS = CADUCIDAD_SESION;
  if (Date.now() - new Date(sesion.creadoEn).getTime() > CADUCIDAD_SESION_MS) {
    throw new BadRequestException('El test ha caducado. Empieza uno nuevo.');
  }
  // ⭐ Auditoría A1/M14: el tipo de test y la oposición son los de la sesión que sirvió el servidor,
  // no los que manda la app al terminar (antes se podía apuntar el resultado y los puntos a otra
  // oposición o cambiar el tipo, y un id mal formado daba un error 500).
  datos.tipoTest = sesion.modo ?? 'rapido';
  datos.oposicionId = sesion.oposicionId ?? datos.oposicionId;
  if (!ES_UUID.test(String(datos.oposicionId ?? ''))) throw new BadRequestException('Oposición no válida');
  datos.tiempoSegundos = Math.min(30 * 86_400, Math.max(0, Math.trunc(Number(datos.tiempoSegundos)) || 0));

  // Primera respuesta enviada para cada pregunta de la sesión (las demás se ignoran)
  const respuestaPorId = new Map<string, any>();
  for (const d of Array.isArray(datos.detallePreguntas) ? datos.detallePreguntas : []) {
    if (d?.preguntaId && !respuestaPorId.has(d.preguntaId)) respuestaPorId.set(d.preguntaId, d);
  }

  const preguntasReales = await this.preguntaRepo.find({
    where: { id: In(sesion.preguntas.map((p) => p.id)) },
    // ⭐ Temas y artículos de cada pregunta: se guardan con la respuesta para el progreso por tema
    relations: ['temas', 'articulos'],
  });
  const mapaPreguntas = new Map(preguntasReales.map((p) => [p.id, p]));

  // Una fila por pregunta servida, en el orden de la sesión; sin respuesta = en blanco.
  const detalleVerificado = sesion.preguntas.map((sp) => {
    const d: any = respuestaPorId.get(sp.id) ?? { preguntaId: sp.id, enBlanco: true, indiceSeleccionada: null };
    const real = mapaPreguntas.get(sp.id);
    const indice = typeof d.indiceSeleccionada === 'number' ? d.indiceSeleccionada : null;
    const enBlanco = !!d.enBlanco || indice === null;
    // ⭐ Solo los campos que hacen falta (antes se guardaba todo lo que mandara la app, sin tope)
    return {
      preguntaId: sp.id,
      enunciado: real?.enunciado ?? String(d.enunciado ?? '').slice(0, 3000),
      explicacion: real?.explicacion ?? (d.explicacion ? String(d.explicacion).slice(0, 5000) : undefined),
      indiceSeleccionada: enBlanco ? null : indice,
      indiceCorrecta: sp.correcta,
      opciones: sp.opciones ?? real?.opciones,
      enBlanco,
      correcta: !enBlanco && indice === sp.correcta, // aunque la pregunta se haya borrado mientras tanto
      // Todos los temas y artículos de la pregunta (antes solo el primero, y lo mandaba la app)
      temaIds: (real?.temas ?? []).map((t: any) => t.id),
      articuloIds: (real?.articulos ?? []).map((a: any) => a.id),
      temaId: real?.temas?.[0]?.id ?? null,
      articuloId: real?.articulos?.[0]?.id ?? null,
    };
  });

  // El tema del resultado solo vale si es uno de los temas de las preguntas servidas
  const temasDeLaSesion = new Set(detalleVerificado.flatMap((d) => d.temaIds as string[]));
  if (!datos.temaId || !temasDeLaSesion.has(datos.temaId)) datos.temaId = undefined;

  const totalPreguntasVerificado = detalleVerificado.length;
  const correctasVerificadas = detalleVerificado.filter(
    (d) => d.correcta && !d.enBlanco,
  ).length;
  const porcentaje = totalPreguntasVerificado > 0
    ? Math.round((correctasVerificadas / totalPreguntasVerificado) * 100)
    : 0;

  /* =========================================================
     ⭐ TRANSACCIÓN: todas las escrituras de este resultado (guardado
     del test, incrementos de usuario, incrementos por pregunta y
     actualización de puntos/nivel) se hacen atómicas, igual que en
     Flashcard/Psicotécnico, para evitar estado parcial si se interrumpe
     a mitad (p. ej. se guarda el resultado pero no se suman los puntos).
  ========================================================= */
  return this.resultadoRepo.manager.transaction(async (manager) => {
    // ⭐ Marca la sesión como usada de forma atómica: si llegan dos envíos a la vez,
    // solo uno guarda resultado y puntos.
    const marcado = await manager
      .createQueryBuilder()
      .update(SesionTest)
      .set({ usada: true })
      .where('id = :id AND usada = false', { id: sesion.id })
      .execute();
    if (!marcado.affected) throw yaEntregado();

    const resultado = manager.create(ResultadoTest, {
      totalPreguntas: totalPreguntasVerificado,
      correctas: correctasVerificadas,
      porcentaje,
      tipoTest: datos.tipoTest,
      tiempoSegundos: datos.tiempoSegundos,
      detallePreguntas: detalleVerificado as any,
      usuario: { id: datos.usuarioId } as any,
      oposicion: { id: datos.oposicionId } as any,
      tema: datos.temaId ? { id: datos.temaId } as any : undefined,
    });

    await manager.save(ResultadoTest, resultado);

    // Incrementar preguntasTestHoy / histórico de forma atómica (evita condiciones de carrera)
    await Promise.all([
      manager.increment(Usuario, { id: datos.usuarioId }, 'preguntasTestHoy', totalPreguntasVerificado),
      manager.increment(Usuario, { id: datos.usuarioId }, 'preguntasRespondidasTotales', totalPreguntasVerificado),
    ]);
    // ⭐ Cuenta para la racha (y última actividad) en hora de España
    await registrarDiaDeEstudio(manager, datos.usuarioId);

    /* =========================================================
       ⭐ PRIMER RETO → MARCAR USUARIO COMO ACTIVO
    ========================================================= */
    if (datos.tipoTest === 'primer_reto') {
      await manager.update(Usuario, datos.usuarioId, {
        estado: EstadoUsuario.ACTIVO,
        // ⭐ si quieres registrar que ya lo hizo:
        // primerRetoCompletado: true,
      });
    }

    /* =========================================================
       ACTUALIZAR ESTADISTICAS PREGUNTAS (incrementos atómicos, en
       paralelo en vez de secuenciales: hasta 50 preguntas en un
       simulacro largo suponían hasta 150 round-trips uno detrás de otro)
    ========================================================= */
    await Promise.all(
      detalleVerificado
        .filter((detalle) => detalle.preguntaId && mapaPreguntas.has(detalle.preguntaId))
        .flatMap((detalle) => [
          manager.increment(PreguntaTest, { id: detalle.preguntaId }, 'vecesUsada', 1),
          detalle.correcta
            ? manager.increment(PreguntaTest, { id: detalle.preguntaId }, 'aciertos', 1)
            : manager.increment(PreguntaTest, { id: detalle.preguntaId }, 'fallos', 1),
        ]),
    );

    /* =========================================================
       PUNTOS (si quieres excluir el primer reto, lo hacemos aquí)
       ⭐ Devolvemos el detalle de puntos/nivel ganados junto con el resultado
       para que el frontend pueda mostrar el feedback de gamificación
       (antes se calculaban y guardaban en BD pero no llegaban a la UI).
    ========================================================= */
    let gamificacion: {
      puntosGanados: number;
      puntosTotales: number;
      nivelAnterior: number;
      nivelNuevo: number;
      subioNivel: boolean;
      nombreNivel: string;
      badgeNivel: string;
    } | null = null;

    // ⭐ A menos de un segundo por pregunta no se ha leído nada: el test cuenta, pero no da puntos
    const contestadas = detalleVerificado.filter((d) => !d.enBlanco).length;
    const aToda = contestadas >= 5 && Date.now() - new Date(sesion.creadoEn).getTime() < contestadas * 1000;
    if (datos.tipoTest !== 'primer_reto' && !aToda) {
      gamificacion = await this.actualizarPuntos(
        datos.usuarioId,
        datos.oposicionId, // ⭐ nuevo
        totalPreguntasVerificado,
        correctasVerificadas,
        porcentaje,
        manager,
      );
    }

    // ⭐ Guardamos el snapshot en el propio resultado (no solo en la respuesta del POST)
    // porque la pantalla de resultado navega con router.replace y relee el último
    // resultado por GET, sin recibir nunca esta respuesta directamente.
    if (gamificacion) {
      resultado.gamificacion = gamificacion;
      await manager.update(ResultadoTest, resultado.id, { gamificacion });
    }

    return { ...resultado, gamificacion } as any;
  });
}


  /* =========================================================
     PUNTOS Y NIVELES
  ========================================================= */

 private async actualizarPuntos(
  usuarioId: string,
  oposicionId: string,
  numPreguntas: number,
  correctas: number,
  porcentaje: number,
  manager?: import('typeorm').EntityManager,
): Promise<{
  puntosGanados: number;
  puntosTotales: number;
  nivelAnterior: number;
  nivelNuevo: number;
  subioNivel: boolean;
  nombreNivel: string;
  badgeNivel: string;
} | null> {
  const usuarioOposicionRepo = manager ? manager.getRepository(UsuarioOposicion) : this.usuarioOposicionRepo;
  const puntosAcciones = await this.configuracionService.getPuntosAcciones();

  const usuarioOposicion = await usuarioOposicionRepo.findOne({
    where: { usuario: { id: usuarioId } as any, oposicion: { id: oposicionId } as any },
  });
  if (!usuarioOposicion) return null;

  // Puntos por preguntas correctas
  let puntosGanados = correctas * puntosAcciones.preguntaCorrecta;

  // Bonus por porcentaje
  if (porcentaje >= 80) {
    puntosGanados += puntosAcciones.testCompletadoMas80;
  } else if (porcentaje >= 60) {
    puntosGanados += puntosAcciones.testCompletadoMas60;
  }

  if (puntosGanados === 0) return null;

  const nivelAnterior = usuarioOposicion.nivel;
  // ⭐ Suma en la base de datos: leyendo y escribiendo el total, dos a la vez perdían puntos
  await usuarioOposicionRepo.increment({ id: usuarioOposicion.id }, 'puntos', puntosGanados);
  const nuevosPuntos = (await usuarioOposicionRepo.findOne({ where: { id: usuarioOposicion.id }, select: { id: true, puntos: true } }))!.puntos;
  const nuevoNivel = await this.configuracionService.calcularNivelPorPuntos(nuevosPuntos);
  await usuarioOposicionRepo.update(usuarioOposicion.id, { nivel: nuevoNivel });

  const nivelesEstudio = await this.configuracionService.getNivelesEstudio();
  const infoNivel = nivelesEstudio.find((n: any) => n.nivel === nuevoNivel);

  return {
    puntosGanados,
    puntosTotales: nuevosPuntos,
    nivelAnterior,
    nivelNuevo: nuevoNivel,
    subioNivel: nuevoNivel > nivelAnterior,
    nombreNivel: infoNivel?.nombre ?? '',
    badgeNivel: infoNivel?.badge ?? '',
  };
}

  /* =========================================================
     PROGRESO
  ========================================================= */

/* =========================================================
   ⭐ TESTS HECHOS: lista y revisión de cualquier test o simulacro (antes solo se podía
   revisar el último, y los simulacros solo al terminarlos).
========================================================= */
async getHistorial(usuarioId: string, oposicionId: string, pagina = 1) {
  if (!ES_UUID.test(String(oposicionId ?? ''))) throw new BadRequestException('Oposición no válida');
  const porPagina = 20;
  const p = Math.max(1, Math.trunc(Number(pagina)) || 1);
  const filas: any[] = await this.resultadoRepo.query(
    `SELECT r.id, r."tipoTest", r."totalPreguntas", r.correctas, r.porcentaje, r."tiempoSegundos", r."creadoEn",
            (SELECT COUNT(*) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r."detallePreguntas") = 'array' THEN r."detallePreguntas" ELSE '[]'::jsonb END) d
              WHERE (d->>'enBlanco')::boolean)::int AS blancos,
            (SELECT array_agg(DISTINCT t.numero ORDER BY t.numero) FROM temas t
              WHERE t.id::text IN (SELECT d->>'temaId' FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r."detallePreguntas") = 'array' THEN r."detallePreguntas" ELSE '[]'::jsonb END) d)) AS temas
       FROM resultados_test r
      WHERE r."usuarioId" = $1 AND r."oposicionId" = $2
      ORDER BY r."creadoEn" DESC, r.id
      LIMIT ${porPagina + 1} OFFSET ${(p - 1) * porPagina}`,
    [usuarioId, oposicionId],
  );
  return { tests: filas.slice(0, porPagina), hayMas: filas.length > porPagina };
}

async getHistorialDetalle(usuarioId: string, resultadoId: string) {
  if (!ES_UUID.test(String(resultadoId ?? ''))) throw new NotFoundException('Test no encontrado');
  const r = await this.resultadoRepo.findOne({ where: { id: resultadoId, usuario: { id: usuarioId } as any } });
  if (!r) throw new NotFoundException('Test no encontrado');
  const detalle: any[] = Array.isArray(r.detallePreguntas) ? r.detallePreguntas : [];
  const ids = [...new Set(detalle.map((d) => d?.preguntaId).filter((id) => ES_UUID.test(String(id ?? ''))))];
  const reales = ids.length ? await this.preguntaRepo.find({ where: { id: In(ids) }, relations: ['articulos'] }) : [];
  const porId = new Map(reales.map((q) => [q.id, q]));
  const citas = await citasDeArticulos(this.preguntaRepo.manager, reales.map((q) => q.articulos?.[0]?.id));
  const preguntas = detalle.map((d) => {
    const q = porId.get(d.preguntaId);
    // En los simulacros antiguos no se guardó el orden de las opciones: solo se enseña la correcta
    const opciones: string[] | null = Array.isArray(d.opciones) && d.opciones.length ? d.opciones : null;
    return {
      preguntaId: q?.id ?? null, // null si la pregunta ya no existe
      enunciado: q?.enunciado ?? d.enunciado ?? 'Esta pregunta ya no está en el banco',
      opciones,
      indiceCorrecta: opciones ? d.indiceCorrecta ?? null : null,
      indiceSeleccionada: opciones ? d.indiceSeleccionada ?? null : null,
      textoCorrecta: opciones?.[d.indiceCorrecta] ?? q?.opciones?.[q.correcta] ?? null,
      correcta: !!d.correcta && !d.enBlanco,
      enBlanco: !!d.enBlanco,
      anulada: d.estado === 'anulada',
      explicacion: q?.explicacion ?? d.explicacion ?? null,
      articulo: citas.get(q?.articulos?.[0]?.id as string) ?? null,
    };
  });
  return {
    id: r.id, tipoTest: r.tipoTest, totalPreguntas: r.totalPreguntas, correctas: r.correctas,
    porcentaje: r.porcentaje, tiempoSegundos: r.tiempoSegundos, creadoEn: r.creadoEn, preguntas,
  };
}

async getUltimoResultado(usuarioId: string) {
  // ⭐ Solo de la oposición activa (antes podía salir un test de otra oposición)
  const [activa] = await this.resultadoRepo.query(
    `SELECT oposicion_id AS id FROM usuario_oposiciones WHERE usuario_id = $1 AND activa = true LIMIT 1`,
    [usuarioId],
  );
  const resultado = await this.resultadoRepo.findOne({
    where: {
      usuario: { id: usuarioId },
      ...(activa?.id ? { oposicion: { id: activa.id } } : {}),
    },
    relations: ['oposicion'],
    order: { creadoEn: 'DESC' },
  });

  if (!resultado) return null;

  // Media histórica del usuario en esa oposición
  const resultados = await this.resultadoRepo.find({
    where: {
      usuario: { id: usuarioId },
      oposicion: { id: resultado.oposicion?.id },
    },
    order: { creadoEn: 'DESC' },
    take: 20,
  });

  const mediaAcierto = resultados.length > 0
    ? Math.round(resultados.reduce((acc, r) => acc + r.porcentaje, 0) / resultados.length)
    : 0;

  const mejorResultado = resultados.length > 0
    ? Math.max(...resultados.map(r => r.porcentaje))
    : 0;

   //const blancos = resultado.detallePreguntas?.filter((d: any) => d.enBlanco).length ?? 0; 
const detallePreguntas = resultado.detallePreguntas ?? [];
const blancos = detallePreguntas.filter((d: any) => d.enBlanco).length;
const correctas = detallePreguntas.filter((d: any) => d.correcta && !d.enBlanco).length;
const falladas = detallePreguntas.filter((d: any) => !d.correcta && !d.enBlanco).length;

return {
  id: resultado.id,
  oposicionId: resultado.oposicion?.id ?? null,
  porcentaje: resultado.porcentaje,
  correctas,
  falladas,
  blancos,
  totalPreguntas: resultado.totalPreguntas,
  tipoTest: resultado.tipoTest,
  tiempoSegundos: resultado.tiempoSegundos,
  detallePreguntas: resultado.detallePreguntas,
  creadoEn: resultado.creadoEn,
  mediaAcierto,
  mejorResultado,
  totalTestsRealizados: resultados.length,
  gamificacion: resultado.gamificacion ?? null,
};}

  /** Artículos vinculados a un tema, a cualquier nivel (artículo, capítulo, título o ley entera). */
  // ⭐ Los artículos de un tema son iguales para todos: se guardan 5 minutos
  private static readonly cacheArticulosTema = new CacheMemoria<Set<string>>(5 * 60_000);

  async articulosDelTema(temaId: string): Promise<Set<string>> {
    return TestService.cacheArticulosTema.obtener(temaId, () => this.cargarArticulosDelTema(temaId));
  }

  private async cargarArticulosDelTema(temaId: string): Promise<Set<string>> {
    const filas: { id: string }[] = await this.resultadoRepo.query(`SELECT DISTINCT x.id FROM (${sqlArticulosDeTemas('$1')}) x`, [temaId]);
    return new Set(filas.map((f) => f.id));
  }

  /**
   * ⭐ Progreso de test de un tema, con todos los test del usuario en la oposición (por tema,
   * por ley o generales). Una respuesta cuenta para el tema si su pregunta es del tema o de un
   * artículo vinculado al tema a cualquier nivel (si el artículo está en varios temas, cuenta
   * en todos). Cada pregunta cuenta una sola vez, con la última respuesta dada; las preguntas
   * en blanco no cuentan (como si no se hubieran hecho).
   */
  /** Resultados de test del usuario en una oposición, del más antiguo al más reciente. */
  async resultadosParaProgreso(usuarioId: string, oposicionId: string): Promise<ResultadoTest[]> {
    return this.resultadoRepo.find({
      where: { usuario: { id: usuarioId }, oposicion: { id: oposicionId } },
      select: { id: true, detallePreguntas: true, creadoEn: true },
      order: { creadoEn: 'ASC' },
    });
  }

  async getProgresoTema(
    usuarioId: string,
    oposicionId: string,
    temaId: string,
    resultadosPrecargados?: ResultadoTest[],
  ): Promise<any> {
    const articulosTema = await this.articulosDelTema(temaId);

    // ⭐ Al calcular todos los temas a la vez, el historial se lee una sola vez (antes una por tema)
    const resultados = resultadosPrecargados ?? (await this.resultadosParaProgreso(usuarioId, oposicionId));

    // preguntaId → acertada en su última respuesta (los resultados van del más antiguo al más reciente)
    const ultimaRespuesta = new Map<string, boolean>();
    for (const r of resultados) {
      for (const d of (r.detallePreguntas ?? []) as any[]) {
        if (!d?.preguntaId || d.enBlanco) continue;
        const temas: string[] = Array.isArray(d.temaIds) ? d.temaIds : d.temaId ? [d.temaId] : [];
        const articulos: string[] = Array.isArray(d.articuloIds) ? d.articuloIds : d.articuloId ? [d.articuloId] : [];
        const delTema = temas.includes(temaId) || articulos.some((a) => articulosTema.has(a));
        if (delTema) ultimaRespuesta.set(d.preguntaId, !!d.correcta);
      }
    }

    const total = ultimaRespuesta.size;
    const correctas = [...ultimaRespuesta.values()].filter(Boolean).length;
    const falladas = total - correctas;
    const porcentajeAcierto = total > 0 ? Math.round((correctas / total) * 100) : 0;

    return { total, correctas, falladas, porcentajeAcierto };
  }

  async getProgreso(
    usuarioId: string,
    oposicionId: string,
  ): Promise<any> {

    const resultados =
      await this.resultadoRepo.find({

        where: {
          usuario: {
            id: usuarioId,
          },

          oposicion: {
            id: oposicionId,
          },
        },

        order: {
          creadoEn: 'DESC',
        },

        take: 100,
      });

    if (resultados.length === 0) {

      return {

        totalTests: 0,

        promedioAcierto: 0,

        nivelEstimado: 0,

        tendencia: 'sin_datos',

        porDia: [],

        porTema: [],
      };
    }

    const totalTests =
      resultados.length;

    const promedioAcierto =
      Math.round(
        resultados.reduce(
          (acc, r) => acc + r.porcentaje,
          0,
        ) / totalTests,
      );

    return {

      totalTests,

      promedioAcierto,

      nivelEstimado: promedioAcierto,

      tendencia: 'estable',

      porDia: [],

      porTema: [],
    };
  }

  async getProgresoPorPeriodo(usuarioId: string, oposicionId: string) {
  const ahora = new Date();
  const inicioHoy = inicioDiaMadrid(ahora); // ⭐ medianoche de España (antes UTC)
  const inicioSemana = new Date(ahora); inicioSemana.setDate(ahora.getDate() - 7);
  const inicioMes = new Date(ahora); inicioMes.setDate(ahora.getDate() - 30);

  // ⭐ Solo las dos columnas que se suman (antes se leían todos los tests con sus respuestas)
  const resultados = await this.resultadoRepo.find({
    where: { usuario: { id: usuarioId }, oposicion: { id: oposicionId } },
    select: { id: true, totalPreguntas: true, correctas: true, creadoEn: true },
  });

  const calcular = (desde: Date | null) => {
    const filtrados = desde ? resultados.filter(r => r.creadoEn >= desde) : resultados;
    const totalPreguntas = filtrados.reduce((acc, r) => acc + r.totalPreguntas, 0);
    const totalCorrectas = filtrados.reduce((acc, r) => acc + r.correctas, 0);
    const precision = totalPreguntas > 0 ? Math.round((totalCorrectas / totalPreguntas) * 100) : 0;
    return { totalPreguntas, precision };
  };

  return {
    dia: calcular(inicioHoy),
    semana: calcular(inicioSemana),
    mes: calcular(inicioMes),
    total: calcular(null),
  };
}

/** Vincula una pregunta existente a un tema o artículo si aún no lo está. Devuelve si la ha vinculado. */
private async vincularSiFalta(preguntaId: string, relacion: 'temas' | 'articulos', destinoId: string): Promise<boolean> {
  const tabla = relacion === 'temas' ? 'preguntas_test_temas_temas' : 'preguntas_test_articulos_articulos';
  const col = relacion === 'temas' ? 'temasId' : 'articulosId';
  const [fila] = await this.preguntaRepo.query(
    `SELECT 1 FROM ${tabla} WHERE "preguntasTestId" = $1 AND "${col}" = $2 LIMIT 1`, [preguntaId, destinoId]);
  if (fila) return false;
  await this.preguntaRepo.createQueryBuilder().relation(PreguntaTest, relacion).of(preguntaId).add(destinoId);
  return true;
}

async importarPorConvocatoria(
  convocatoriaId: string,
  preguntas: {
    enunciado: string;
    opciones: string[];
    correcta: number;
    explicacion?: string;
    dificultad?: number;
    origen?: string;
    anyo?: number;
    temaNumero: number;
  }[],
  examenAnteriorId?: string, // ⭐ nuevo parámetro
): Promise<{ importadas: number; vinculadas: number; yaEstaban: number; errores: string[] }> {

  const temas = await this.temaRepo.find({
    where: { convocatoria: { id: convocatoriaId } },
  });

  let importadas = 0;
  let vinculadas = 0; // ya existían y se han vinculado ahora
  let yaEstaban = 0; // ya existían y ya estaban vinculadas
  const errores: string[] = [];
  const enunciadosDeEsteLote = new Set<string>();

  for (const [i, p] of preguntas.entries()) {
    const etiqueta = `Fila ${i + 1} (Tema ${p?.temaNumero ?? '?'})`;

    const errorValidacion = this.validarPreguntaImportada(p);
    if (errorValidacion) {
      errores.push(`${etiqueta}: ${errorValidacion}`);
      continue;
    }

    const tema = temas.find(t => t.numero === p.temaNumero);

    if (!tema) {
      errores.push(`${etiqueta}: tema no encontrado en esta convocatoria`);
      continue;
    }

    // ⭐ Evitar duplicados: dentro del mismo lote y contra preguntas ya existentes
    // ⭐ Duplicada = mismo enunciado Y mismas opciones (hay enunciados genéricos que se repiten
    // con opciones distintas, p. ej. "¿Cuál de las siguientes opciones es correcta?").
    const enunciadoNormalizado = p.enunciado.trim();
    const claveLote = claveDuplicado(enunciadoNormalizado, p.opciones);
    if (enunciadosDeEsteLote.has(claveLote)) {
      errores.push(`${etiqueta}: pregunta duplicada dentro del propio archivo — "${enunciadoNormalizado.slice(0, 60)}..."`);
      continue;
    }
    const mismoEnunciado = await this.preguntaRepo.find({ where: { enunciado: enunciadoNormalizado }, select: ['id', 'enunciado', 'opciones'] });
    const existente = mismoEnunciado.find((e) => claveDuplicado(e.enunciado, e.opciones) === claveLote);
    if (existente) {
      // ⭐ Antes se rechazaba como "ya existente" y al reimportar un banco en otra convocatoria las
      // preguntas no llegaban a sus temas. Ahora la pregunta que ya existe se vincula a este tema.
      enunciadosDeEsteLote.add(claveLote);
      if (await this.vincularSiFalta(existente.id, 'temas', tema.id)) vinculadas++;
      else yaEstaban++;
      continue;
    }
    enunciadosDeEsteLote.add(claveLote);

    const pregunta = this.preguntaRepo.create({
      enunciado: p.enunciado,
      opciones: p.opciones,
      correcta: p.correcta,
      explicacion: p.explicacion,
      dificultad: p.dificultad ?? 1,
      origen: p.origen ?? 'convocatoria',
      anyo: p.anyo,
      activa: true,
      examenAnterior: examenAnteriorId ? { id: examenAnteriorId } as any : undefined, // ⭐ nuevo
    });

    const saved = await this.preguntaRepo.save(pregunta);

    await this.preguntaRepo
      .createQueryBuilder()
      .relation(PreguntaTest, 'temas')
      .of(saved.id)
      .add(tema.id);

    importadas++;
  }

  return { importadas, vinculadas, yaEstaban, errores };
}


async importarPorVersionLey(
  versionLeyId: string,
  preguntas: {
    enunciado: string;
    opciones: string[];
    correcta: number;
    explicacion?: string;
    dificultad?: number;
    origen?: string;
    anyo?: number;
    articuloNumero: string;
  }[],
): Promise<{ importadas: number; vinculadas: number; yaEstaban: number; errores: string[] }> {

  // Obtener artículos de la versión de ley.
  // ⭐ Un artículo puede colgar de un Capítulo (capitulo → tituloRef → versionLey),
  // de una Sección dentro de un Capítulo (seccion → capitulo → tituloRef → versionLey),
  // O, si su Título no tiene capítulos (ej. Título Preliminar de la CE, arts. 1-9,
  // o el Título X, arts. 166-169), colgar directamente de un Título (tituloRef → versionLey).
  // Hay que buscar por los tres caminos o se pierden artículos (ej. los que están
  // dentro de una sección, como CE arts. 15-38 "De los derechos y libertades").
  const articulos = await this.articuloRepo
    .createQueryBuilder('articulo')
    .leftJoin('articulo.capitulo', 'capitulo')
    .leftJoin('capitulo.tituloRef', 'tituloViaCapitulo')
    .leftJoin('articulo.seccion', 'seccion')
    .leftJoin('seccion.capitulo', 'capituloViaSeccion')
    .leftJoin('capituloViaSeccion.tituloRef', 'tituloViaSeccion')
    .leftJoin('articulo.tituloRef', 'tituloDirecto')
    .where(
      new Brackets((qb) => {
        qb.where('tituloViaCapitulo.versionLeyId = :versionLeyId', { versionLeyId })
          .orWhere('tituloViaSeccion.versionLeyId = :versionLeyId', { versionLeyId })
          .orWhere('tituloDirecto.versionLeyId = :versionLeyId', { versionLeyId });
      }),
    )
    .getMany();

  let importadas = 0;
  let vinculadas = 0; // ya existían y se han vinculado ahora
  let yaEstaban = 0; // ya existían y ya estaban vinculadas
  const errores: string[] = [];
  const enunciadosDeEsteLote = new Set<string>();

  for (const [i, p] of preguntas.entries()) {
    const etiqueta = `Fila ${i + 1} (Art. ${p?.articuloNumero ?? '?'})`;

    const errorValidacion = this.validarPreguntaImportada(p);
    if (errorValidacion) {
      errores.push(`${etiqueta}: ${errorValidacion}`);
      continue;
    }

    // ⭐ El panel manda el número como número si son solo cifras ("1" → 1) y en la BD es texto:
    // se compara normalizado ("1", 1, "1 bis", "1 BIS") para no dar "artículo no encontrado".
    const normNum = (v: any) => String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
    const articulo = articulos.find(a => normNum(a.numero) === normNum(p.articuloNumero));

    if (!articulo) {
      errores.push(`${etiqueta}: artículo no encontrado en esta versión de ley`);
      continue;
    }

    // ⭐ Evitar duplicados: dentro del mismo lote y contra preguntas ya existentes
    // ⭐ Duplicada = mismo enunciado Y mismas opciones (hay enunciados genéricos que se repiten
    // con opciones distintas, p. ej. "¿Cuál de las siguientes opciones es correcta?").
    const enunciadoNormalizado = p.enunciado.trim();
    const claveLote = claveDuplicado(enunciadoNormalizado, p.opciones);
    if (enunciadosDeEsteLote.has(claveLote)) {
      errores.push(`${etiqueta}: pregunta duplicada dentro del propio archivo — "${enunciadoNormalizado.slice(0, 60)}..."`);
      continue;
    }
    const mismoEnunciado = await this.preguntaRepo.find({ where: { enunciado: enunciadoNormalizado }, select: ['id', 'enunciado', 'opciones'] });
    const existente = mismoEnunciado.find((e) => claveDuplicado(e.enunciado, e.opciones) === claveLote);
    if (existente) {
      // ⭐ La pregunta ya existe: se vincula a este artículo en vez de rechazarla
      enunciadosDeEsteLote.add(claveLote);
      if (await this.vincularSiFalta(existente.id, 'articulos', articulo.id)) vinculadas++;
      else yaEstaban++;
      continue;
    }
    enunciadosDeEsteLote.add(claveLote);

    const pregunta = this.preguntaRepo.create({
      enunciado: p.enunciado,
      opciones: p.opciones,
      correcta: p.correcta,
      explicacion: p.explicacion,
      dificultad: p.dificultad ?? 1,
      origen: p.origen ?? 'convocatoria',
      anyo: p.anyo,
      activa: true,
    });

    const saved = await this.preguntaRepo.save(pregunta);

    // Vincular al artículo
    await this.preguntaRepo
      .createQueryBuilder()
      .relation(PreguntaTest, 'articulos')
      .of(saved.id)
      .add(articulo.id);

    importadas++;
  }

  return { importadas, vinculadas, yaEstaban, errores };
}

/* =========================================================
   ⭐ REPASO INTELIGENTE (dic 2026): repaso espaciado de lo fallado.
   Las reglas están en repaso.helper.ts. Cuenta todo el historial de la
   oposición: tests, simulacros, jornadas de la Liga ya cerradas y duelos.
   Nunca se rellena con preguntas al azar.
========================================================= */
private async historialDeRespuestas(usuarioId: string, oposicionId: string): Promise<RespuestaHistorial[]> {
  const q = this.resultadoRepo;
  const lista = (col: string) => `CASE WHEN jsonb_typeof(${col}) = 'array' THEN ${col} ELSE '[]'::jsonb END`;
  const [tests, liga, duelos] = await Promise.all([
    // Los simulacros antiguos guardaban `estado` en vez de `correcta`/`enBlanco`
    q.query(
      `SELECT r.id AS grupo, r."creadoEn" AS fecha, r."tipoTest" AS tipo, d.v->>'preguntaId' AS "preguntaId",
              COALESCE((d.v->>'correcta')::boolean, d.v->>'estado' = 'correcta', false) AS correcta,
              COALESCE((d.v->>'enBlanco')::boolean, d.v->>'estado' = 'blanco', false) AS "enBlanco"
         FROM resultados_test r
         CROSS JOIN LATERAL jsonb_array_elements(${lista('r."detallePreguntas"')}) WITH ORDINALITY AS d(v, n)
        WHERE r."usuarioId" = $1 AND r."oposicionId" = $2
        ORDER BY r."creadoEn", r.id, d.n`,
      [usuarioId, oposicionId],
    ),
    // Con la jornada abierta no: el repaso desvelaría las soluciones
    q.query(
      `SELECT rj.id AS grupo, j."fechaCierre" AS fecha, d.v->>'id' AS "preguntaId",
              COALESCE(rj.respuestas->(d.n::int - 1) = d.v->'correcta', false) AS correcta,
              COALESCE(jsonb_typeof(rj.respuestas->(d.n::int - 1)), 'null') = 'null' AS "enBlanco"
         FROM resultados_jornada rj
         JOIN jornadas_liga j ON j.id = rj."jornadaId" AND j.estado = 'cerrada'
         JOIN ligas l ON l.id = j."ligaId" AND l."oposicionId" = $2
         CROSS JOIN LATERAL jsonb_array_elements(${lista('j.preguntas')}) WITH ORDINALITY AS d(v, n)
        WHERE rj."usuarioId" = $1 AND rj."enviadoEn" IS NOT NULL AND d.v->>'origen' = 'test'
        ORDER BY rj.id, d.n`,
      [usuarioId, oposicionId],
    ),
    q.query(
      `SELECT pr.id AS grupo, COALESCE(i."iniciadoEn", pr."creadoEn") AS fecha, d.v->>'id' AS "preguntaId",
              COALESCE((pr.respuestas->(d.n::int - 1)->>'correcta')::boolean, false) AS correcta,
              COALESCE((pr.respuestas->(d.n::int - 1)->>'enBlanco')::boolean,
                       pr.respuestas->(d.n::int - 1)->>'seleccionada' IS NULL) AS "enBlanco"
         FROM participaciones_reto pr
         JOIN retos t ON t.id = pr."retoId" AND t."oposicionId" = $2
         LEFT JOIN inicios_duelo i ON i.tipo = 'test' AND i."retoId" = t.id AND i."usuarioId" = pr."usuarioId"
         CROSS JOIN LATERAL jsonb_array_elements(${lista('t.preguntas')}) WITH ORDINALITY AS d(v, n)
        WHERE pr."usuarioId" = $1 AND pr.completado = true AND jsonb_typeof(pr.respuestas) = 'array'
        ORDER BY pr.id, d.n`,
      [usuarioId, oposicionId],
    ),
  ]);

  // ⭐ Tras reiniciar el progreso no cuentan los duelos ni las jornadas de antes (no se borran)
  const [uo] = await q.query(`SELECT "historialDesde" FROM usuario_oposiciones WHERE usuario_id = $1 AND oposicion_id = $2 LIMIT 1`, [usuarioId, oposicionId]);
  const desde = uo?.historialDesde ? new Date(uo.historialDesde) : null;
  const trasReinicio = (filas: any[]) => (desde ? filas.filter((f) => new Date(f.fecha) > desde) : filas);

  const historial: RespuestaHistorial[] = [];
  const anadir = (filas: any[], conTiempo: (f: any) => boolean) => {
    const grupos = new Map<string, any[]>();
    for (const f of filas) {
      if (!grupos.has(f.grupo)) grupos.set(f.grupo, []);
      grupos.get(f.grupo)!.push(f);
    }
    for (const grupo of grupos.values()) {
      for (const f of conTiempo(grupo[0]) ? sinBlancosFinales(grupo) : grupo) {
        if (!ES_UUID.test(String(f.preguntaId ?? ''))) continue;
        historial.push({
          preguntaId: f.preguntaId,
          fecha: new Date(f.fecha),
          acertada: f.correcta && !f.enBlanco,
          enBlanco: f.enBlanco,
        });
      }
    }
  };
  anadir(tests, (f) => String(f.tipo ?? '').startsWith('simulacro'));
  anadir(trasReinicio(liga), () => true);
  anadir(trasReinicio(duelos), () => false);
  return historial.sort((a, b) => a.fecha.getTime() - b.fecha.getTime());
}

/** De esas preguntas, las que se pueden servir hoy: activas, vigentes y del temario del usuario. */
private async preguntasServibles(usuarioId: string, oposicionId: string, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const uo = await this.usuarioOposicionRepo.findOne({
    where: { usuario: { id: usuarioId } as any, oposicion: { id: oposicionId } as any },
    relations: ['convocatoriaActiva'],
  });
  const temas = await this.temaRepo.find({
    where: uo?.convocatoriaActiva?.id
      ? { convocatoria: { id: uo.convocatoriaActiva.id }, activo: true }
      : { convocatoria: { oposicion: { id: oposicionId } }, activo: true },
    select: { id: true },
  });
  const validas = new Set<string>();
  const buscar = async (temasIds?: string[]) => {
    const faltan = ids.filter((id) => !validas.has(id));
    if (!faltan.length) return;
    const { query } = await this.construirQueryPreguntas(
      oposicionId, undefined, undefined, undefined, undefined, usuarioId, temasIds,
    );
    const filas = await query
      .andWhere('pregunta.id IN (:...idsRepaso)', { idsRepaso: faltan })
      .select('pregunta.id', 'id')
      .distinct(true)
      .getRawMany();
    for (const f of filas) validas.add(f.id);
  };
  // Las del temario (temas y su normativa) y, de las que falten, las que entran en un test general
  if (temas.length) await buscar(temas.map((t) => t.id));
  await buscar();
  return validas;
}

private async repasoDe(usuarioId: string, oposicionId: string): Promise<PreguntaEnRepaso[]> {
  if (!ES_UUID.test(String(oposicionId ?? ''))) throw new BadRequestException('Oposición no válida');
  const todas = calcularRepaso(await this.historialDeRespuestas(usuarioId, oposicionId));
  const validas = await this.preguntasServibles(usuarioId, oposicionId, todas.map((p) => p.id));
  return todas.filter((p) => validas.has(p.id));
}

private resumenRepaso(enRepaso: PreguntaEnRepaso[]) {
  const hoy = diaMadrid();
  const futuras = enRepaso.filter((p) => p.toca > hoy).map((p) => p.toca).sort();
  return {
    pendientesHoy: enRepaso.length - futuras.length,
    enRepaso: enRepaso.length,
    proxima: futuras[0] ?? null, // 'AAAA-MM-DD'
    preguntasProxima: futuras.filter((d) => d === futuras[0]).length,
  };
}

/** Contador para Practicar y el resultado del test. */
async getEstadoRepaso(usuarioId: string, oposicionId: string) {
  return this.resumenRepaso(await this.repasoDe(usuarioId, oposicionId));
}

async generarRepasoInteligente(usuarioId: string, oposicionId: string, numPreguntas = PREGUNTAS_REPASO) {
  numPreguntas = Math.min(Math.max(Math.trunc(Number(numPreguntas)) || PREGUNTAS_REPASO, 1), MAX_PREGUNTAS_TEST);

  // Incluido en OPLORA (acceso completo)
  const verificacion = await this.verificarLimiteTest(usuarioId, numPreguntas, 'repaso');
  if (!verificacion.permitido) {
    throw new ForbiddenException(JSON.stringify({ motivo: verificacion.motivo, limite: verificacion.limite }));
  }

  if ((await accesoDeUsuario(this.usuarioRepo.manager, usuarioId)).motivo !== 'admin') await this.exigirDeSuOposicion(usuarioId, oposicionId);

  const enRepaso = await this.repasoDe(usuarioId, oposicionId);
  const resumen = this.resumenRepaso(enRepaso);
  const hoy = diaMadrid();
  const enJuego = await preguntasEnJuego(this.usuarioRepo.manager, usuarioId); // no se sirven mientras las juega
  const ids = ordenarRepaso(enRepaso.filter((p) => p.toca <= hoy && !enJuego.has(p.id))).slice(0, numPreguntas).map((p) => p.id);
  if (!ids.length) return { preguntas: [] as Pregunta[], ...resumen };

  const [encontradas, uo] = await Promise.all([
    this.preguntaRepo.find({ where: { id: In(ids) }, relations: ['temas', 'articulos'] }),
    this.usuarioOposicionRepo.findOne({
      where: { usuario: { id: usuarioId } as any, oposicion: { id: oposicionId } as any },
      relations: ['convocatoriaActiva'],
    }),
  ]);
  const porId = new Map(encontradas.map((p) => [p.id, p]));
  const citas = await citasDeArticulos(this.preguntaRepo.manager, encontradas.map((p) => p.articulos?.[0]?.id));
  const preguntas = ids
    .map((id) => porId.get(id))
    .filter((p): p is PreguntaTest => !!p)
    .map((p): Pregunta => {
      const { opciones, correcta } = opcionesParaConvocatoria(p, uo?.convocatoriaActiva?.numOpcionesTest);
      return {
        id: p.id,
        enunciado: p.enunciado,
        opciones,
        correcta,
        explicacion: p.explicacion ?? '',
        articulo: citas.get(p.articulos?.[0]?.id as string),
        articuloId: p.articulos?.[0]?.id ?? null,
        temaId: p.temas?.[0]?.id ?? null,
        fuente: 'repaso_inteligente',
      } as any;
    });
  return { preguntas, ...resumen };
}

/* =========================================================
   ⭐ INICIO (dic 2026): un solo Inicio para todos. Los primeros pasos se
   calculan con lo que el usuario ha hecho; solo se guarda si los cierra.
========================================================= */
async getDatosInicio(usuarioId: string, oposicionId: string) {
  if (!ES_UUID.test(String(oposicionId ?? ''))) throw new BadRequestException('Oposición no válida');
  const m = this.usuarioRepo.manager;
  const [d] = await m.query(
    `SELECT u."creadoEn" AS alta, u."ultimaActividad" AS actividad,
            (SELECT MAX(s."ultimaVisita") FROM sesiones_tema s WHERE s."usuarioId" = u.id) AS "ultimoTema",
            EXISTS (SELECT 1 FROM resultados_test r WHERE r."usuarioId" = u.id) AS test,
            EXISTS (SELECT 1 FROM repasos_fc r WHERE r."usuarioId" = u.id AND r."ultimaVista" IS NOT NULL) AS flashcards,
            EXISTS (SELECT 1 FROM preferencias_widget p WHERE p."usuarioId" = u.id AND p.ubicacion = 'primeros_pasos') AS oculto
       FROM usuarios u WHERE u.id = $1`,
    [usuarioId],
  );
  if (!d) throw new NotFoundException('Usuario no encontrado');

  // Leer temas también es estudiar
  const fechas = [d.actividad, d.ultimoTema].filter(Boolean).map((f: any) => new Date(f).getTime());
  const dias = (a: string) => Math.round((Date.parse(diaMadrid()) - Date.parse(a)) / 86_400_000);
  const diasSinEstudiar = fechas.length ? Math.max(0, dias(diaMadrid(Math.max(...fechas)))) : null;

  return { primerosPasos: await this.primerosPasos(usuarioId, oposicionId, d, dias(diaMadrid(d.alta))), diasSinEstudiar };
}

private async primerosPasos(usuarioId: string, oposicionId: string, d: any, diasDesdeAlta: number) {
  const hechos = { tema: !!d.ultimoTema, test: !!d.test, flashcards: !!d.flashcards };
  const nada = !hechos.tema && !hechos.test && !hechos.flashcards;
  // A quien ya lleva tiempo usando la app no se le enseñan
  if (d.oculto || (hechos.tema && hechos.test && hechos.flashcards) || (!nada && diasDesdeAlta > 30)) return null;
  const temaId = await temaGratisDe(this.usuarioRepo.manager, usuarioId, oposicionId); // el Tema 1, gratis para todos
  if (!temaId) return null;
  const [tema, { total: preguntas }, [{ n: tarjetas }]] = await Promise.all([
    this.temaRepo.findOne({ where: { id: temaId } }),
    this.contarPreguntasDisponibles(oposicionId, temaId, undefined, undefined, undefined, usuarioId),
    this.usuarioRepo.manager.query(
      `SELECT COUNT(*)::int AS n FROM flashcards f
         JOIN temas t ON t.id = $1 JOIN convocatorias c ON c.id = t."convocatoriaId"
        WHERE ${sqlDeTema('f', '$1')} AND ${sqlVisible('f', 'c."oposicionId"', 'c.id')}`,
      [temaId],
    ),
  ]);
  // Solo los pasos que se pueden hacer: puede que el tema aún no tenga preguntas o tarjetas
  const pasos = [
    { clave: 'tema', hecho: hechos.tema },
    ...(preguntas > 0 || hechos.test ? [{ clave: 'test', hecho: hechos.test }] : []),
    ...(tarjetas > 0 || hechos.flashcards ? [{ clave: 'flashcards', hecho: hechos.flashcards }] : []),
  ];
  if (!tema || pasos.every((p) => p.hecho)) return null;
  return { temaId, temaNumero: tema.numero, pasos };
}

async ocultarPrimerosPasos(usuarioId: string) {
  await this.usuarioRepo.manager.query(
    `INSERT INTO preferencias_widget (ubicacion, variante, "usuarioId")
     SELECT 'primeros_pasos', 'oculto', $1
      WHERE NOT EXISTS (SELECT 1 FROM preferencias_widget WHERE "usuarioId" = $1 AND ubicacion = 'primeros_pasos')`,
    [usuarioId],
  );
  return { ok: true };
}

/* =========================================================
   ⭐ GESTIÓN DEL BANCO DE PREGUNTAS (listar / editar / eliminar)
   Permite mantener el banco entre convocatorias sin tener que
   borrarlo entero cuando cambia el contenido de un tema.
========================================================= */
async listarPreguntasBanco(
  convocatoriaId: string,
  temaId?: string,
  pagina = 1,
  porPagina = 30,
  examenAnteriorId?: string,
  q?: string,
): Promise<{ preguntas: any[]; total: number; pagina: number; totalPaginas: number }> {
  pagina = Math.max(Math.trunc(Number(pagina)) || 1, 1);
  porPagina = Math.min(Math.max(Math.trunc(Number(porPagina)) || 30, 1), MAX_POR_PAGINA_BANCO);

  let query = this.preguntaRepo
    .createQueryBuilder('pregunta')
    .leftJoinAndSelect('pregunta.temas', 'tema')
    .leftJoinAndSelect('pregunta.articulos', 'articulo')
    .leftJoinAndSelect('pregunta.examenAnterior', 'examenAnterior')
    .leftJoin('tema.convocatoria', 'convocatoria')
    .where('convocatoria.id = :convocatoriaId', { convocatoriaId })
    .orderBy('pregunta.creadoEn', 'DESC');

  if (temaId) {
    query = query.andWhere('tema.id = :temaId', { temaId });
  }

  // ⭐ Filtro por examen anterior concreto (para "Gestionar preguntas" → modo Examen)
  if (examenAnteriorId) {
    query = query.andWhere('examenAnterior.id = :examenAnteriorId', { examenAnteriorId });
  }

  const filtroTexto = filtroTextoPregunta(q);
  if (filtroTexto) query = query.andWhere(filtroTexto);

  const total = await query.getCount();
  const preguntas = await query
    .skip((pagina - 1) * porPagina)
    .take(porPagina)
    .getMany();

  return {
    preguntas,
    total,
    pagina,
    totalPaginas: Math.max(1, Math.ceil(total / porPagina)),
  };
}

/**
 * ⭐ Equivalente a listarPreguntasBanco pero para el banco de preguntas
 * vinculadas a artículos de una versión de ley (ej. Constitución Española),
 * que no cuelgan de ninguna convocatoria/tema. Usa el mismo doble camino
 * (capítulo o título directo) que el resto de queries por versión de ley,
 * para no perderse los artículos del Título Preliminar o el Título X.
 */
async listarPreguntasPorVersionLey(
  versionLeyId: string,
  articuloId?: string,
  pagina = 1,
  porPagina = 30,
  q?: string,
): Promise<{ preguntas: any[]; total: number; pagina: number; totalPaginas: number }> {
  pagina = Math.max(Math.trunc(Number(pagina)) || 1, 1);
  porPagina = Math.min(Math.max(Math.trunc(Number(porPagina)) || 30, 1), MAX_POR_PAGINA_BANCO);

  let query = this.preguntaRepo
    .createQueryBuilder('pregunta')
    .leftJoinAndSelect('pregunta.articulos', 'articulo')
    .leftJoinAndSelect('pregunta.temas', 'tema')
    .leftJoin('articulo.capitulo', 'capitulo')
    .leftJoin('capitulo.tituloRef', 'tituloViaCapitulo')
    .leftJoin('tituloViaCapitulo.versionLey', 'versionLeyViaCapitulo')
    // ⭐ Camino vía Sección (capitulo → seccion → articulo), sin el cual los
    // artículos dentro de una sección quedaban fuera del banco por ley.
    .leftJoin('articulo.seccion', 'seccion')
    .leftJoin('seccion.capitulo', 'capituloViaSeccion')
    .leftJoin('capituloViaSeccion.tituloRef', 'tituloViaSeccion')
    .leftJoin('tituloViaSeccion.versionLey', 'versionLeyViaSeccion')
    .leftJoin('articulo.tituloRef', 'tituloDirecto')
    .leftJoin('tituloDirecto.versionLey', 'versionLeyDirecto')
    .where(
      new Brackets((qb) => {
        qb.where('versionLeyViaCapitulo.id = :versionLeyId', { versionLeyId })
          .orWhere('versionLeyViaSeccion.id = :versionLeyId', { versionLeyId })
          .orWhere('versionLeyDirecto.id = :versionLeyId', { versionLeyId });
      }),
    )
    .orderBy('pregunta.creadoEn', 'DESC');

  if (articuloId) {
    query = query.andWhere('articulo.id = :articuloId', { articuloId });
  }

  const filtroTextoLey = filtroTextoPregunta(q);
  if (filtroTextoLey) query = query.andWhere(filtroTextoLey);

  const total = await query.getCount();
  const preguntas = await query
    .skip((pagina - 1) * porPagina)
    .take(porPagina)
    .getMany();

  return {
    preguntas,
    total,
    pagina,
    totalPaginas: Math.max(1, Math.ceil(total / porPagina)),
  };
}

async actualizarPreguntaBanco(preguntaId: string, cambios: {
  enunciado?: string;
  opciones?: string[];
  correcta?: number;
  explicacion?: string;
  dificultad?: number;
  activa?: boolean;
  descartable?: number | null;
}): Promise<PreguntaTest> {
  const pregunta = await this.preguntaRepo.findOne({ where: { id: preguntaId } });
  if (!pregunta) throw new NotFoundException('Pregunta no encontrada');

  // ⭐ «descartable» (banco compartido): tiene que ser una incorrecta de una pregunta de 4 opciones.
  // Si se cambian opciones o correcta sin indicarlo y deja de ser válido, se vacía.
  const opcionesFinales = cambios.opciones ?? pregunta.opciones;
  const correctaFinal = cambios.correcta ?? pregunta.correcta;
  let descartableFinal: number | null | undefined = cambios.descartable !== undefined ? cambios.descartable : pregunta.descartable;
  const descartableValido = (d: any) =>
    d === null || d === undefined ||
    (Number.isInteger(d) && d >= 0 && d < opcionesFinales.length && d !== correctaFinal && opcionesFinales.length === 4);
  if (!descartableValido(descartableFinal)) {
    if (cambios.descartable !== undefined) {
      throw new ForbiddenException('Cambios inválidos: «descartable» tiene que ser una opción incorrecta de una pregunta de 4 opciones');
    }
    descartableFinal = null;
  }

  // Si se tocan enunciado/opciones/correcta, validamos el resultado final igual que en la importación
  const propuesta = {
    enunciado: cambios.enunciado ?? pregunta.enunciado,
    opciones: cambios.opciones ?? pregunta.opciones,
    correcta: cambios.correcta ?? pregunta.correcta,
  };
  if (cambios.enunciado !== undefined || cambios.opciones !== undefined || cambios.correcta !== undefined) {
    const errorValidacion = this.validarPreguntaImportada(propuesta);
    if (errorValidacion) throw new ForbiddenException(`Cambios inválidos: ${errorValidacion}`);
  }

  await this.preguntaRepo.update(preguntaId, {
    ...(cambios.enunciado !== undefined && { enunciado: cambios.enunciado.trim() }),
    ...(cambios.opciones !== undefined && { opciones: cambios.opciones }),
    ...(cambios.correcta !== undefined && { correcta: cambios.correcta }),
    ...(cambios.explicacion !== undefined && { explicacion: cambios.explicacion }),
    ...(cambios.dificultad !== undefined && { dificultad: cambios.dificultad }),
    ...(cambios.activa !== undefined && { activa: cambios.activa }),
    ...(descartableFinal !== pregunta.descartable && { descartable: descartableFinal ?? null }),
  });

  return this.preguntaRepo.findOne({ where: { id: preguntaId }, relations: ['temas', 'articulos'] }) as Promise<PreguntaTest>;
}

async eliminarPreguntaBanco(preguntaId: string): Promise<{ eliminada: boolean }> {
  const pregunta = await this.preguntaRepo.findOne({ where: { id: preguntaId } });
  if (!pregunta) throw new NotFoundException('Pregunta no encontrada');

  // Limpiamos primero las relaciones M2M (temas/articulos) para evitar
  // violaciones de FK en las tablas intermedias antes de borrar la fila.
  await this.preguntaRepo.createQueryBuilder().relation(PreguntaTest, 'temas').of(preguntaId).remove(
    (await this.preguntaRepo.findOne({ where: { id: preguntaId }, relations: ['temas'] }))?.temas ?? [],
  );
  await this.preguntaRepo.createQueryBuilder().relation(PreguntaTest, 'articulos').of(preguntaId).remove(
    (await this.preguntaRepo.findOne({ where: { id: preguntaId }, relations: ['articulos'] }))?.articulos ?? [],
  );

  await this.preguntaRepo.delete(preguntaId);
  return { eliminada: true };
}

/* =========================================================
   ⭐ VALIDACIÓN DE PREGUNTAS IMPORTADAS
   Se aplica a cualquier vía de importación (por convocatoria o
   por versión de ley) para evitar que un JSON mal formado
   corrompa el banco de preguntas en producción.
========================================================= */
private validarPreguntaImportada(p: any): string | null {
  if (!p || typeof p !== 'object') return 'la pregunta no es un objeto válido';

  if (typeof p.enunciado !== 'string' || !p.enunciado.trim()) {
    return 'falta el enunciado o está vacío';
  }

  if (!Array.isArray(p.opciones) || (p.opciones.length !== 3 && p.opciones.length !== 4)) {
    return `el número de opciones debe ser 3 o 4 (recibido: ${Array.isArray(p.opciones) ? p.opciones.length : 'no es un array'})`;
  }

  if (p.opciones.some((o: any) => typeof o !== 'string' || !o.trim())) {
    return 'hay alguna opción vacía o que no es texto';
  }

  const opcionesNormalizadas = p.opciones.map((o: string) => o.trim().toLowerCase());
  if (new Set(opcionesNormalizadas).size !== opcionesNormalizadas.length) {
    return 'hay opciones repetidas';
  }

  if (
    typeof p.correcta !== 'number' ||
    !Number.isInteger(p.correcta) ||
    p.correcta < 0 ||
    p.correcta >= p.opciones.length
  ) {
    return `el índice "correcta" (${p.correcta}) está fuera de rango para ${p.opciones.length} opciones`;
  }

  return null;
}

async verificarLimiteTest(
  usuarioId: string,
  numPreguntas: number,
  tipoTest: string,
): Promise<{ permitido: boolean; motivo?: string; limite?: number }> {

  const usuario = await this.usuarioRepo.findOne({ where: { id: usuarioId } });
  if (!usuario) throw new NotFoundException('Usuario no encontrado');

  const fechaAntes = usuario.fechaResetConsumo;
  resetearConsumosSiEsNuevoDia(usuario);
  if (usuario.fechaResetConsumo !== fechaAntes) {
    await this.usuarioRepo.update(usuarioId, {
      preguntasTestHoy: usuario.preguntasTestHoy,
      flashcardsHoy: usuario.flashcardsHoy,
      temasRevisadosHoy: usuario.temasRevisadosHoy,
      fechaResetConsumo: usuario.fechaResetConsumo,
    });
  }

  // ⭐ Planes de nov 2026: ya no hay cupos diarios ni topes por plan. Simulacros y repaso
  // inteligente son de OPLORA (acceso completo); el resto, con el tamaño máximo común.
  // El Tema 1 gratis se aplica en generarTest.
  const acceso = estadoAcceso(usuario);
  if (tipoTest === 'simulacro' || tipoTest === 'repaso') {
    return acceso.completo ? { permitido: true } : { permitido: false, motivo: 'requiere_suscripcion', limite: 0 };
  }
  if (numPreguntas > MAX_PREGUNTAS_POR_TEST) {
    return { permitido: false, motivo: 'limite_por_test', limite: MAX_PREGUNTAS_POR_TEST };
  }
  return { permitido: true };
}
}
