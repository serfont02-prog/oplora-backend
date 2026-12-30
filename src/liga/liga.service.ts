import { exigirAccesoCompleto } from '../common/helpers/acceso.helper';
import { parseFraccion } from '../common/helpers/penalizacion.helper';
import { registrarDiaDeEstudio } from '../common/helpers/consumo.helper';
import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, EntityManager, In, Brackets, LessThanOrEqual, MoreThan, Not, IsNull } from 'typeorm';
import { Liga } from './liga.entity';
import { DivisionLiga } from './division-liga.entity';
import { MiembroLiga } from './miembro-liga.entity';
import { JornadaLiga, PreguntaJornada } from './jornada-liga.entity';
import { ResultadoJornada } from './resultado-jornada.entity';
import { CierreMesLiga } from './cierre-mes-liga.entity';
import { CopaLiga } from './copa-liga.entity';
import { Convocatoria, EstadoConvocatoria } from '../convocatoria/convocatoria.entity';
import { Tema } from '../tema/tema.entity';
import { PreguntaTest } from '../test/pregunta-test.entity';
import { PreguntaPsicotecnica } from '../psicotecnico/pregunta-psicotecnica.entity';
import { UsuarioOposicion } from '../usuario/usuario-oposicion.entity';
import { NotificacionService } from '../notificacion/notificacion.service';
import { TipoNotificacion, PrioridadNotificacion } from '../notificacion/notificacion.entity';
import { opcionesParaConvocatoria, sqlArticulosDeTemas } from '../test/test.service';
import {
  EstadoLiga,
  EstadoJornada,
  ModoDivision,
  TipoJornada,
  TipoCopa,
  NOMBRE_DIVISION,
  COEFICIENTE_DIVISION,
  COLOR_COPA,
  DIVISIONES_POR_DEFECTO,
  LIGA_POR_DEFECTO,
  MARGEN_ENVIO_MS,
} from './liga.constants';
import {
  partesMadrid,
  fechaMadrid,
  finDeSemanaDe,
  mesDe,
  parsearFecha,
  diaSemanaDe,
  sumarDias,
  textoFecha,
  cierreTrasExamen,
  inicioSiguienteTemporada,
  sinJornadaPorExamen,
} from './liga-fechas.util';

const URL_LIGA = '/app/liga';
const RELACIONES_LIGA = ['oposicion', 'convocatoria', 'convocatoria.oposicion'];
const MOTIVO_EXAMEN = 'Semana del examen: descanso';

const TEXTO_COPA: Record<number, string> = { 1: 'de oro', 2: 'de plata', 3: 'de bronce', 4: 'azul', 5: 'verde' };
const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
/** "2026-10" → "octubre" */
function nombreMesTexto(mes: string): string {
  const m = Number(mes?.split('-')[1]);
  return MESES[m - 1] ?? mes;
}
/** Fecha → "1 de abril" (hora de Madrid) */
function textoDia(fecha: Date): string {
  const p = partesMadrid(fecha);
  return `${p.d} de ${MESES[p.m - 1]}`;
}
const REGEX_HORA = /^([01]\d|2[0-3]):[0-5]\d$/;

interface Temario {
  temas: Tema[]; // activos, ordenados por número
  bloques: { nombre: string; temas: Tema[] }[];
}

interface PlanJornada {
  tipo: TipoJornada;
  temaIds: string[];
  bloque: string | null;
  descripcion: string;
}

function barajar<T>(lista: T[]): T[] {
  const copia = [...lista];
  for (let i = copia.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copia[i], copia[j]] = [copia[j], copia[i]];
  }
  return copia;
}

function redondear(valor: number, decimales: number): number {
  const f = 10 ** decimales;
  return Math.round(valor * f) / f;
}

function describirTemas(temas: Tema[]): string {
  const nums = temas.map((t) => t.numero).sort((a, b) => a - b);
  if (nums.length === 0) return 'Sin temas';
  if (nums.length === 1) return `Tema ${nums[0]}`;
  const consecutivos = nums.every((n, i) => i === 0 || n === nums[i - 1] + 1);
  if (consecutivos && nums.length > 2) return `Temas ${nums[0]} a ${nums[nums.length - 1]}`;
  return `Temas ${nums.slice(0, -1).join(', ')} y ${nums[nums.length - 1]}`;
}

export interface FilaMensual {
  usuarioId: string;
  puntos: number;
  jornadasJugadas: number;
  jornadasGanadas: number;
  mejorNota: number;
  posicion?: number;
}

/**
 * ⭐ Orden de la clasificación mensual: puntos; después más jornadas jugadas;
 * después más jornadas ganadas; después mejor nota. Empate total = misma posición.
 */
export function ordenarMensual(filas: FilaMensual[]): FilaMensual[] {
  const clave = (f: FilaMensual) => [f.puntos, f.jornadasJugadas, f.jornadasGanadas, f.mejorNota];
  const orden = [...filas].sort((a, b) => {
    const ka = clave(a);
    const kb = clave(b);
    for (let i = 0; i < ka.length; i++) if (kb[i] !== ka[i]) return kb[i] - ka[i];
    return 0;
  });
  orden.forEach((f, i) => {
    const ant = orden[i - 1];
    const empata = ant && clave(ant).every((v, k) => v === clave(f)[k]);
    f.posicion = empata ? ant.posicion : i + 1;
  });
  return orden;
}

/** Nº de plazas de ascenso: el % de los activos, redondeado hacia arriba (mínimo 1). */
export function cupoAscenso(activos: number, porcentaje: number): number {
  if (activos <= 0) return 0;
  return Math.max(1, Math.ceil((activos * porcentaje) / 100 - 1e-9));
}

const esCambios = (c: unknown): c is Record<string, number | null> => !!c && typeof c === 'object' && !Array.isArray(c);

@Injectable()
export class LigaService {
  private readonly logger = new Logger('LigaService');

  constructor(
    @InjectRepository(Liga) private readonly ligaRepo: Repository<Liga>,
    @InjectRepository(DivisionLiga) private readonly divisionRepo: Repository<DivisionLiga>,
    @InjectRepository(MiembroLiga) private readonly miembroRepo: Repository<MiembroLiga>,
    @InjectRepository(JornadaLiga) private readonly jornadaRepo: Repository<JornadaLiga>,
    @InjectRepository(ResultadoJornada) private readonly resultadoRepo: Repository<ResultadoJornada>,
    @InjectRepository(CierreMesLiga) private readonly cierreRepo: Repository<CierreMesLiga>,
    @InjectRepository(CopaLiga) private readonly copaRepo: Repository<CopaLiga>,
    @InjectRepository(Convocatoria) private readonly convocatoriaRepo: Repository<Convocatoria>,
    @InjectRepository(Tema) private readonly temaRepo: Repository<Tema>,
    @InjectRepository(PreguntaTest) private readonly preguntaRepo: Repository<PreguntaTest>,
    @InjectRepository(PreguntaPsicotecnica) private readonly psicoRepo: Repository<PreguntaPsicotecnica>,
    @InjectRepository(UsuarioOposicion) private readonly usuarioOposicionRepo: Repository<UsuarioOposicion>,
    private readonly notificacionService: NotificacionService,
  ) {}

  /* =========================================================
     TAREA PERIÓDICA (la lanza LigaCronService cada 5 minutos)
     Cada paso es idempotente: si se ejecuta dos veces no duplica nada.
  ========================================================= */

  async tick(ahora = new Date()): Promise<void> {
    const ligas = await this.ligaRepo.find({
      where: { estado: Not(EstadoLiga.CERRADA) },
      relations: RELACIONES_LIGA,
    });
    for (const liga of ligas) {
      try {
        await this.procesarLiga(liga, ahora);
      } catch (e: any) {
        this.logger.error(`Liga ${liga.id}: ${e?.message ?? e}`);
      }
    }
  }

  async procesarLiga(liga: Liga, ahora = new Date()): Promise<void> {
    // Si se borró su convocatoria, se busca otra antes de nada
    if (!liga.convocatoria) await this.actualizarConvocatoria(liga);
    const examen = await this.examenDeTemporada(liga);
    // Cerrar siempre lo que toque, aunque la liga esté pausada
    await this.cerrarJornadasVencidas(liga, ahora);
    await this.cancelarPerdidas(liga, ahora);
    await this.ajustarPorExamen(liga, examen, ahora);
    await this.cerrarMesesPendientes(liga, ahora);
    if (liga.estado !== EstadoLiga.ACTIVA) return;
    await this.sincronizarMiembros(liga);
    await this.publicarSemana(liga, ahora, examen);
    await this.abrirJornadas(liga, ahora);
    await this.enviarUltimaLlamada(liga, ahora);
  }

  /* ---------- Temporadas ---------- */

  /** Desde cuándo cuenta la temporada (las primeras no tienen fecha: desde que se crearon). */
  private inicioDe(liga: Liga): Date {
    return new Date(liga.iniciaEn ?? liga.creadoEn);
  }

  /**
   * ⭐ Examen con el que termina la temporada: el primero de la oposición (sin contar borradores)
   * que no sea anterior a su inicio. Un examen ya celebrado no cierra una temporada nueva.
   */
  async examenDeTemporada(
    liga: Liga,
  ): Promise<{ dia: { y: number; m: number; d: number }; convocatoriaId: string } | null> {
    if (!liga.oposicion) return null;
    const convs = await this.convocatoriaRepo.find({
      where: { oposicion: { id: liga.oposicion.id }, estado: Not(EstadoConvocatoria.BORRADOR), fechaExamen: Not(IsNull()) },
      select: { id: true, fechaExamen: true },
    });
    const inicio = textoFecha(partesMadrid(this.inicioDe(liga)));
    return (
      convs
        .map((c) => ({ dia: partesMadrid(new Date(c.fechaExamen)), convocatoriaId: c.id }))
        .filter((e) => textoFecha(e.dia) >= inicio)
        .sort((a, b) => textoFecha(a.dia).localeCompare(textoFecha(b.dia)))[0] ?? null
    );
  }

  /**
   * ⭐ Convocatoria de la que salen el temario y la penalización: la del próximo examen y, si aún
   * no hay fecha, la activa más reciente. Solo se cambia a una que ya tenga temas.
   */
  async actualizarConvocatoria(liga: Liga, examen?: { convocatoriaId: string } | null): Promise<void> {
    if (!liga.oposicion) return;
    const candidatas = await this.convocatoriaRepo.find({
      where: { oposicion: { id: liga.oposicion.id }, estado: Not(EstadoConvocatoria.BORRADOR) },
      relations: ['oposicion'],
      order: { anyo: 'DESC', creadoEn: 'DESC' },
    });
    const peso = (c: Convocatoria) =>
      c.id === examen?.convocatoriaId ? 0 : c.estado === EstadoConvocatoria.ACTIVA ? 1 : 2;
    candidatas.sort((a, b) => peso(a) - peso(b));
    for (const c of candidatas) {
      if (c.id === liga.convocatoria?.id) return;
      const temas = await this.temaRepo.count({ where: { convocatoria: { id: c.id }, activo: true } });
      if (!temas) continue;
      await this.ligaRepo.update(liga.id, { convocatoria: { id: c.id } as any });
      liga.convocatoria = c;
      return;
    }
  }

  /**
   * Semana del examen: las jornadas programadas se cancelan. Si el examen se aplaza a tiempo,
   * vuelven a programarse.
   */
  private async ajustarPorExamen(
    liga: Liga,
    examen: { dia: { y: number; m: number; d: number } } | null,
    ahora: Date,
  ): Promise<void> {
    const futuras = await this.jornadaRepo.find({
      where: [
        { liga: { id: liga.id }, estado: EstadoJornada.PROGRAMADA },
        { liga: { id: liga.id }, estado: EstadoJornada.CANCELADA, motivoCancelacion: MOTIVO_EXAMEN, fechaApertura: MoreThan(ahora) },
      ],
      select: { id: true, estado: true, fechaApertura: true },
    });
    for (const j of futuras) {
      const bloqueada = sinJornadaPorExamen(finDeSemanaDe(new Date(j.fechaApertura)).lunes, examen?.dia ?? null);
      if (bloqueada && j.estado === EstadoJornada.PROGRAMADA) {
        await this.jornadaRepo.update(
          { id: j.id, estado: EstadoJornada.PROGRAMADA },
          { estado: EstadoJornada.CANCELADA, motivoCancelacion: MOTIVO_EXAMEN },
        );
      } else if (!bloqueada && j.estado === EstadoJornada.CANCELADA) {
        await this.jornadaRepo.update(
          { id: j.id, estado: EstadoJornada.CANCELADA },
          { estado: EstadoJornada.PROGRAMADA, motivoCancelacion: null, avisoLunesEnviado: false },
        );
      }
    }
  }

  /** ¿Se ha anunciado ya alguna jornada de esta temporada? */
  private async haEmpezado(ligaId: string): Promise<boolean> {
    const n = await this.jornadaRepo.count({
      where: [
        { liga: { id: ligaId }, avisoLunesEnviado: true },
        { liga: { id: ligaId }, estado: In([EstadoJornada.ABIERTA, EstadoJornada.CERRADA]) },
      ],
    });
    return n > 0;
  }

  /** Alta automática: todo usuario con esta oposición activa entra en Quinta. */
  async sincronizarMiembros(liga: Liga): Promise<void> {
    await this.ligaRepo.query(
      `INSERT INTO miembros_liga ("ligaId", "usuarioId")
       SELECT $1, uo.usuario_id
       FROM usuario_oposiciones uo
       JOIN usuarios u ON u.id = uo.usuario_id AND u.activo = true
       WHERE uo.oposicion_id = $2 AND uo.activa = true
       ON CONFLICT ("ligaId", "usuarioId") DO NOTHING`,
      [liga.id, liga.oposicion?.id ?? null],
    );
  }

  private fechasSemana(liga: Liga, ahora: Date) {
    const finde = finDeSemanaDe(ahora);
    return {
      finde,
      mes: mesDe(finde.sabado),
      aviso: fechaMadrid(finde.lunes.y, finde.lunes.m, finde.lunes.d, liga.horaAviso),
      apertura: fechaMadrid(finde.viernes.y, finde.viernes.m, finde.viernes.d, liga.horaApertura),
      ultimaLlamada: fechaMadrid(finde.domingo.y, finde.domingo.m, finde.domingo.d, liga.horaUltimaLlamada),
      cierre: fechaMadrid(finde.domingo.y, finde.domingo.m, finde.domingo.d, liga.horaCierre),
    };
  }

  /** Lunes: crea la jornada del fin de semana de cada división y avisa. */
  async publicarSemana(
    liga: Liga,
    ahora: Date,
    examen: { dia: { y: number; m: number; d: number }; convocatoriaId: string } | null,
  ): Promise<void> {
    const s = this.fechasSemana(liga, ahora);
    if (ahora < s.aviso || ahora >= s.apertura) return;
    // Descanso: la primera jornada es la del primer fin de semana que abre con la temporada empezada
    if (liga.iniciaEn && s.apertura < new Date(liga.iniciaEn)) return;
    // Sin jornada la semana del examen, ni después
    if (sinJornadaPorExamen(s.finde.lunes, examen?.dia ?? null)) return;
    // El temario solo se revisa al crear la jornada, no a mitad de semana
    const yaPublicada = await this.jornadaRepo.count({ where: { liga: { id: liga.id }, fechaApertura: s.apertura } });
    if (!yaPublicada) await this.actualizarConvocatoria(liga, examen);
    if (!liga.convocatoria) return;
    const estrenaTemporada = !(await this.haEmpezado(liga.id));

    const divisiones = await this.divisionRepo.find({ where: { liga: { id: liga.id } }, order: { division: 'DESC' } });
    let temario: Temario | null = null;

    for (const div of divisiones) {
      let jornada = await this.jornadaRepo.findOne({
        where: { liga: { id: liga.id }, division: div.division, fechaApertura: s.apertura },
      });

      if (!jornada) {
        temario = temario ?? (await this.temarioDe(liga.convocatoria.id));
        const yaHayEnMes = await this.jornadaRepo.count({
          where: { liga: { id: liga.id }, division: div.division, mes: s.mes, estado: Not(EstadoJornada.CANCELADA) },
        });
        const plan = this.planSiguienteJornada(div, temario, yaHayEnMes > 0);
        if (!plan) {
          this.logger.warn(`Liga ${liga.id}: sin temas para la división ${div.division}`);
          continue;
        }
        try {
          jornada = await this.jornadaRepo.save(
            this.jornadaRepo.create({
              liga: { id: liga.id } as any,
              division: div.division,
              mes: s.mes,
              tipo: plan.tipo,
              temaIds: plan.temaIds,
              bloque: plan.bloque,
              descripcion: plan.descripcion,
              numPreguntas: div.numPreguntas,
              segundosPorPregunta: div.segundosPorPregunta,
              fechaApertura: s.apertura,
              fechaUltimaLlamada: s.ultimaLlamada,
              fechaCierre: s.cierre,
            }),
          );
          await this.divisionRepo.update(div.id, { cursorTema: div.cursorTema, cursorBloque: div.cursorBloque });
        } catch (e: any) {
          // Otra ejecución la creó a la vez (restricción única): seguimos con la existente
          jornada = await this.jornadaRepo.findOne({
            where: { liga: { id: liga.id }, division: div.division, fechaApertura: s.apertura },
          });
          if (!jornada) throw e;
        }
      }

      if (!jornada.avisoLunesEnviado && jornada.estado !== EstadoJornada.CANCELADA) {
        const marcado = await this.jornadaRepo.update(
          { id: jornada.id, avisoLunesEnviado: false },
          { avisoLunesEnviado: true },
        );
        if (marcado.affected) {
          await this.avisarDivision(liga, jornada.division, 'avisoLunes', {
            titulo:
              estrenaTemporada && liga.temporada > 1
                ? `Empieza la temporada ${liga.temporada} de la Liga: ${jornada.descripcion}`
                : `Próxima jornada de la Liga: ${jornada.descripcion}`,
            mensaje: `${NOMBRE_DIVISION[jornada.division]} división. Abre el viernes a las ${liga.horaApertura} y cierra el domingo a las ${liga.horaCierre}. ¡Prepárala esta semana!`,
          });
        }
      }
    }
  }

  /**
   * Siguiente paso del calendario de una división. Modifica los cursores de
   * `div` en memoria (quien llama los guarda si la jornada se crea).
   */
  planSiguienteJornada(div: DivisionLiga, temario: Temario, yaHayEnMes: boolean): PlanJornada | null {
    const temas = temario.temas;
    if (temas.length === 0) return null;

    const porBloque = (): PlanJornada | null => {
      if (temario.bloques.length === 0) return null;
      const b = temario.bloques[div.cursorBloque % temario.bloques.length];
      div.cursorBloque += 1;
      return { tipo: TipoJornada.BLOQUE, temaIds: b.temas.map((t) => t.id), bloque: b.nombre, descripcion: `Bloque ${b.nombre}` };
    };
    const todo = (): PlanJornada => ({
      tipo: TipoJornada.TEMARIO,
      temaIds: temas.map((t) => t.id),
      bloque: null,
      descripcion: 'Todo el temario',
    });

    if (div.modo === ModoDivision.TEMAS) {
      const n = Math.min(Math.max(div.temasPorJornada || 1, 1), temas.length);
      const inicio = div.cursorTema >= 0 && div.cursorTema < temas.length ? div.cursorTema : 0;
      // Al llegar al final, la última jornada lleva los temas que queden y la siguiente vuelve al tema 1
      const elegidos = temas.slice(inicio, inicio + n);
      div.cursorTema = inicio + n >= temas.length ? 0 : inicio + n;
      return { tipo: TipoJornada.TEMAS, temaIds: elegidos.map((t) => t.id), bloque: null, descripcion: describirTemas(elegidos) };
    }
    if (div.modo === ModoDivision.BLOQUE) {
      return porBloque() ?? todo();
    }
    // TEMARIO: la primera jornada del mes puede ser de un bloque
    if (div.bloqueMensual && !yaHayEnMes) {
      return porBloque() ?? todo();
    }
    return todo();
  }

  async temarioDe(convocatoriaId: string): Promise<Temario> {
    const [conv, temas] = await Promise.all([
      this.convocatoriaRepo.findOne({ where: { id: convocatoriaId } }),
      this.temaRepo.find({ where: { convocatoria: { id: convocatoriaId }, activo: true }, order: { numero: 'ASC' } }),
    ]);
    const nombres: string[] = [];
    for (const b of conv?.bloquesTemario ?? []) if (b?.nombre && !nombres.includes(b.nombre)) nombres.push(b.nombre);
    for (const t of temas) if (t.bloque && !nombres.includes(t.bloque)) nombres.push(t.bloque);
    const bloques = nombres
      .map((nombre) => ({ nombre, temas: temas.filter((t) => t.bloque === nombre) }))
      .filter((b) => b.temas.length > 0);
    return { temas, bloques };
  }

  /** Las que se quedaron sin abrir y ya pasaron, se cancelan (también con la liga en pausa). */
  private async cancelarPerdidas(liga: Liga, ahora: Date): Promise<void> {
    const perdidas = await this.jornadaRepo.find({
      where: { liga: { id: liga.id }, estado: EstadoJornada.PROGRAMADA, fechaCierre: LessThanOrEqual(ahora) },
    });
    for (const j of perdidas) {
      await this.jornadaRepo.update(
        { id: j.id, estado: EstadoJornada.PROGRAMADA },
        { estado: EstadoJornada.CANCELADA, motivoCancelacion: 'No se abrió a tiempo' },
      );
    }
  }

  /** Viernes: elige las preguntas de cada jornada (una sola vez) y la abre. */
  async abrirJornadas(liga: Liga, ahora: Date): Promise<void> {
    const pendientes = await this.jornadaRepo.find({
      where: {
        liga: { id: liga.id },
        estado: EstadoJornada.PROGRAMADA,
        fechaApertura: LessThanOrEqual(ahora),
        fechaCierre: MoreThan(ahora),
      },
    });
    for (const j of pendientes) await this.abrirJornada(liga, j);
  }

  private async abrirJornada(liga: Liga, jornada: JornadaLiga): Promise<void> {
    if (!liga.convocatoria) return; // en la próxima pasada ya tendrá otra
    const preguntas = await this.seleccionarPreguntas(jornada, liga.convocatoria);
    if (preguntas.length === 0) {
      await this.jornadaRepo.update(
        { id: jornada.id, estado: EstadoJornada.PROGRAMADA },
        { estado: EstadoJornada.CANCELADA, motivoCancelacion: 'No hay preguntas para estos temas' },
      );
      this.logger.warn(`Jornada ${jornada.id} cancelada: sin preguntas`);
      return;
    }
    const marcado = await this.jornadaRepo
      .createQueryBuilder()
      .update(JornadaLiga)
      .set({ preguntas: preguntas as any, numPreguntas: preguntas.length, estado: EstadoJornada.ABIERTA })
      .where('id = :id AND estado = :programada', { id: jornada.id, programada: EstadoJornada.PROGRAMADA })
      .execute();
    if (!marcado.affected) return;

    const avisado = await this.jornadaRepo.update(
      { id: jornada.id, avisoAperturaEnviado: false },
      { avisoAperturaEnviado: true },
    );
    if (avisado.affected) {
      await this.avisarDivision(liga, jornada.division, 'avisoViernes', {
        titulo: 'La jornada de la Liga ya está abierta',
        mensaje: `${jornada.descripcion} · ${preguntas.length} preguntas. Tienes hasta el domingo a las ${liga.horaCierre}.`,
      });
    }
  }

  /**
   * IDs de preguntas activas de un tema: vinculadas al tema o a sus artículos.
   * ⭐ Con numOpciones, solo las que tienen al menos ese número de opciones (banco compartido).
   */
  private async idsPreguntasDeTema(temaId: string, numOpciones?: number | null): Promise<string[]> {
    let q = this.preguntaRepo
      .createQueryBuilder('p')
      .leftJoin('p.temas', 't')
      .leftJoin('p.articulos', 'a')
      .where('p.activa = true')
      .andWhere("p.estado = 'vigente'");
    if (numOpciones && numOpciones >= 2) {
      q = q.andWhere('jsonb_array_length(p.opciones) >= :numOpcionesMin', { numOpcionesMin: numOpciones });
    }
    const filas = await q
      .andWhere(
        new Brackets((qb) => {
          // ⭐ Igual que los tests: cuenta la normativa vinculada al tema a cualquier nivel
          // (artículo, capítulo, título o ley entera), no solo los artículos sueltos.
          qb.where('t.id = :temaId', { temaId }).orWhere(
            `a.id IN (${sqlArticulosDeTemas(':...temasLigaNorma')})`,
            { temasLigaNorma: [temaId] },
          );
        }),
      )
      .select('p.id', 'id')
      .distinct(true)
      .getRawMany();
    return filas.map((f: any) => f.id);
  }

  async seleccionarPreguntas(jornada: JornadaLiga, convocatoria: Convocatoria): Promise<PreguntaJornada[]> {
    const n = Math.max(1, jornada.numPreguntas);

    if (jornada.tipo === TipoJornada.PSICOTECNICO) {
      const filas = await this.psicoRepo
        .createQueryBuilder('p')
        .leftJoin('p.oposicion', 'o')
        .leftJoin('p.convocatorias', 'c')
        .where('p.activa = true')
        .andWhere('(o.id IS NULL OR o.id = :opId)', { opId: (convocatoria as any).oposicion?.id ?? null })
        .andWhere('(c.id IS NULL OR c.id = :convId)', { convId: convocatoria.id })
        .select('p.id', 'id')
        .distinct(true)
        .getRawMany();
      const ids = barajar(filas.map((f: any) => f.id)).slice(0, n);
      const preguntas = ids.length ? await this.psicoRepo.find({ where: { id: In(ids) } }) : [];
      const porId = new Map(preguntas.map((p) => [p.id, p]));
      return ids
        .map((id) => porId.get(id))
        .filter((p): p is PreguntaPsicotecnica => !!p)
        .map((p) => ({
          id: p.id,
          origen: 'psicotecnico' as const,
          enunciado: p.enunciado,
          opciones: p.opciones,
          correcta: p.correcta,
          explicacion: p.explicacion ?? null,
          imagenUrl: p.imagenUrl ?? null,
          temaId: null,
        }));
    }

    // Temas / bloque / temario
    const temaIds = jornada.temaIds ?? [];
    const pools = new Map<string, string[]>();
    for (const temaId of temaIds) pools.set(temaId, barajar(await this.idsPreguntasDeTema(temaId, convocatoria.numOpcionesTest)));

    const elegidas: { id: string; temaId: string | null }[] = [];
    const usadas = new Set<string>();
    const tomar = (temaId: string | null, ids: string[], cuantas: number) => {
      for (const id of ids) {
        if (cuantas <= 0) break;
        if (usadas.has(id)) continue;
        usadas.add(id);
        elegidas.push({ id, temaId });
        cuantas--;
      }
    };

    if (temaIds.length > 0 && temaIds.length <= n) {
      // Reparto equilibrado: mismo número de preguntas por tema
      const base = Math.floor(n / temaIds.length);
      const resto = n % temaIds.length;
      temaIds.forEach((temaId, i) => tomar(temaId, pools.get(temaId) ?? [], base + (i < resto ? 1 : 0)));
    }
    // Completar (o, si hay más temas que preguntas, elegir) del conjunto de temas de la jornada
    if (elegidas.length < n) {
      const union = barajar(temaIds.flatMap((t) => (pools.get(t) ?? []).map((id) => ({ id, temaId: t }))));
      for (const item of union) {
        if (elegidas.length >= n) break;
        tomar(item.temaId, [item.id], 1);
      }
    }
    // Si aún faltan, completar con temas anteriores del temario (o cualquiera de la convocatoria)
    if (elegidas.length < n) {
      const temario = await this.temarioDe(convocatoria.id);
      const temasJornada = temario.temas.filter((t) => temaIds.includes(t.id));
      const primerNumero = temasJornada.length ? Math.min(...temasJornada.map((t) => t.numero)) : Infinity;
      const candidatos = [
        ...temario.temas.filter((t) => !temaIds.includes(t.id) && t.numero < primerNumero).reverse(),
        ...temario.temas.filter((t) => !temaIds.includes(t.id) && t.numero >= primerNumero),
      ];
      for (const t of candidatos) {
        if (elegidas.length >= n) break;
        tomar(t.id, barajar(await this.idsPreguntasDeTema(t.id, convocatoria.numOpcionesTest)), n - elegidas.length);
      }
    }

    if (elegidas.length === 0) return [];
    const orden = barajar(elegidas);
    const preguntas = await this.preguntaRepo.find({
      where: { id: In(orden.map((e) => e.id)) },
      relations: ['articulos'],
    });
    const porId = new Map(preguntas.map((p) => [p.id, p]));
    const numOpciones = convocatoria.numOpcionesTest;

    return orden
      .map((e): PreguntaJornada | null => {
        const p = porId.get(e.id);
        if (!p) return null;
        const { opciones, correcta } = opcionesParaConvocatoria(p, numOpciones);
        return {
          id: p.id,
          origen: 'test',
          enunciado: p.enunciado,
          opciones,
          correcta,
          explicacion: p.explicacion ?? null,
          imagenUrl: null,
          temaId: e.temaId,
        };
      })
      .filter((p): p is PreguntaJornada => !!p);
  }

  /** Domingo: última llamada a quien aún no ha jugado. */
  async enviarUltimaLlamada(liga: Liga, ahora: Date): Promise<void> {
    const jornadas = await this.jornadaRepo.find({
      where: {
        liga: { id: liga.id },
        estado: EstadoJornada.ABIERTA,
        avisoUltimaLlamadaEnviado: false,
        fechaUltimaLlamada: LessThanOrEqual(ahora),
        fechaCierre: MoreThan(ahora),
      },
    });
    for (const j of jornadas) {
      const marcado = await this.jornadaRepo.update(
        { id: j.id, avisoUltimaLlamadaEnviado: false },
        { avisoUltimaLlamadaEnviado: true },
      );
      if (!marcado.affected) continue;
      const restanteH = Math.max(1, Math.round((new Date(j.fechaCierre).getTime() - ahora.getTime()) / 3_600_000));
      await this.avisarDivision(
        liga,
        j.division,
        'avisoDomingo',
        {
          titulo: 'Última llamada: la jornada cierra pronto',
          mensaje: `Quedan unas ${restanteH} h para cerrar la jornada (${j.descripcion}). ¡No te quedes sin puntos!`,
        },
        j.id,
      );
    }
  }

  /** Domingo a la hora de cierre: posiciones y puntos definitivos. */
  async cerrarJornadasVencidas(liga: Liga, ahora: Date): Promise<void> {
    const jornadas = await this.jornadaRepo.find({
      where: { liga: { id: liga.id }, estado: EstadoJornada.ABIERTA, fechaCierre: LessThanOrEqual(ahora) },
    });
    for (const j of jornadas) await this.cerrarJornada(liga, j);
  }

  private async cerrarJornada(liga: Liga, jornada: JornadaLiga): Promise<void> {
    await this.jornadaRepo.manager.transaction(async (manager) => {
      const marcado = await manager
        .createQueryBuilder()
        .update(JornadaLiga)
        .set({ estado: EstadoJornada.CERRADA })
        .where('id = :id AND estado = :abierta', { id: jornada.id, abierta: EstadoJornada.ABIERTA })
        .execute();
      if (!marcado.affected) return;

      const resultados = await manager.find(ResultadoJornada, { where: { jornada: { id: jornada.id } } });
      const limiteMs = this.limiteMs(jornada);

      // Quien empezó y no envió: se corrige lo que guardó, con el tiempo máximo
      for (const r of resultados) {
        if (r.enviadoEn) continue;
        Object.assign(r, this.corregir(jornada, liga.convocatoria, r.respuestas));
        r.enviadoEn = new Date(jornada.fechaCierre);
        r.tiempoMs = limiteMs;
      }

      this.asignarPosicionesYPuntos(resultados, liga.bonusParticipacion);
      if (resultados.length) await manager.save(ResultadoJornada, resultados);
    });
  }

  /** Posición por nota (desc) y tiempo (asc); empate total comparte posición. */
  asignarPosicionesYPuntos(resultados: ResultadoJornada[], bonus: number): void {
    const orden = [...resultados].sort(
      (a, b) => Number(b.nota ?? 0) - Number(a.nota ?? 0) || (a.tiempoMs ?? 0) - (b.tiempoMs ?? 0),
    );
    const n = orden.length;
    orden.forEach((r, i) => {
      const anterior = orden[i - 1];
      const empata =
        anterior && Number(anterior.nota ?? 0) === Number(r.nota ?? 0) && (anterior.tiempoMs ?? 0) === (r.tiempoMs ?? 0);
      r.posicion = empata ? anterior.posicion : i + 1;
      const base = n <= 1 ? 100 : (100 * (n - (r.posicion as number))) / (n - 1);
      r.puntos = redondear(base + (bonus ?? 0), 1);
    });
  }

  private limiteMs(jornada: JornadaLiga): number {
    return jornada.numPreguntas * jornada.segundosPorPregunta * 1000;
  }

  /** Corrección en servidor con la penalización de la convocatoria. */
  corregir(
    jornada: JornadaLiga,
    convocatoria: Convocatoria | null,
    respuestas: (number | null)[] | undefined,
  ): Pick<ResultadoJornada, 'respuestas' | 'aciertos' | 'fallos' | 'blancos' | 'nota'> {
    const preguntas = jornada.preguntas ?? [];
    const limpias = this.limpiarRespuestas(jornada, respuestas);
    let aciertos = 0;
    let fallos = 0;
    let blancos = 0;
    preguntas.forEach((p, i) => {
      const r = limpias[i];
      if (r === null) blancos++;
      else if (r === p.correcta) aciertos++;
      else fallos++;
    });
    const frac = parseFraccion(convocatoria?.fraccionPenalizacion);
    const fracBlanco = convocatoria?.permiteBlancos === false ? parseFraccion(convocatoria.fraccionPenalizacionBlanco) : 0;
    const total = preguntas.length;
    // ⭐ Nunca por debajo de 0, como en los tests y los duelos
    const nota = total > 0 ? Math.max(0, redondear(((aciertos - fallos * frac - blancos * fracBlanco) / total) * 10, 3)) : 0;
    return { respuestas: limpias, aciertos, fallos, blancos, nota };
  }

  private limpiarRespuestas(jornada: JornadaLiga, respuestas: (number | null)[] | undefined): (number | null)[] {
    const preguntas = jornada.preguntas ?? [];
    const lista = Array.isArray(respuestas) ? respuestas : [];
    return preguntas.map((p, i) => {
      const r = lista[i];
      return typeof r === 'number' && Number.isInteger(r) && r >= 0 && r < p.opciones.length ? r : null;
    });
  }

  private async avisarDivision(
    liga: Liga,
    division: number,
    campo: 'avisoLunes' | 'avisoViernes' | 'avisoDomingo',
    texto: { titulo: string; mensaje: string },
    soloSinJugarJornadaId?: string,
  ): Promise<void> {
    const miembros = await this.miembroRepo
      .createQueryBuilder('m')
      .leftJoin('m.usuario', 'u')
      .select('u.id', 'usuarioId')
      .where('m."ligaId" = :ligaId', { ligaId: liga.id })
      .andWhere('m.division = :division', { division })
      .andWhere(`m."${campo}" = true`)
      // ⭐ Solo a cuentas activas que siguen en la oposición de esta liga.
      .andWhere('u.activo = true')
      .andWhere(
        `EXISTS (SELECT 1 FROM usuario_oposiciones uo
                  WHERE uo.usuario_id = u.id AND uo.activa = true
                    AND uo.oposicion_id = (SELECT l."oposicionId" FROM ligas l WHERE l.id = m."ligaId"))`,
      )
      .getRawMany();
    let ids: string[] = miembros.map((m: any) => m.usuarioId);
    if (soloSinJugarJornadaId && ids.length) {
      const jugados = await this.resultadoRepo
        .createQueryBuilder('r')
        .select('r."usuarioId"', 'usuarioId')
        .where('r."jornadaId" = :j', { j: soloSinJugarJornadaId })
        .andWhere('r."enviadoEn" IS NOT NULL')
        .getRawMany();
      const ya = new Set(jugados.map((x: any) => x.usuarioId));
      ids = ids.filter((id) => !ya.has(id));
    }
    await this.notificacionService.crearVarios(ids, {
      tipo: TipoNotificacion.LIGA,
      titulo: texto.titulo,
      mensaje: texto.mensaje,
      prioridad: PrioridadNotificacion.MEDIA,
      urlAccion: URL_LIGA,
    });
  }

  /* =========================================================
     USUARIO
  ========================================================= */

  /**
   * ⭐ La temporada en juego de la oposición del usuario (o la que está por empezar). Si está por
   * empezar, `anterior` es la que acaba de terminar: es la que se enseña durante el descanso.
   */
  private async ligaDelUsuario(usuarioId: string): Promise<{
    liga: Liga | null;
    miembro: MiembroLiga | null;
    descanso: boolean;
    anterior: Liga | null;
    motivo?: string;
  }> {
    const nada = { liga: null, miembro: null, descanso: false, anterior: null };
    const uo = await this.usuarioOposicionRepo.findOne({
      where: { usuario: { id: usuarioId } as any, activa: true },
      relations: ['oposicion'],
    });
    const oposicionId = uo?.oposicion?.id;
    if (!oposicionId) return { ...nada, motivo: 'sin_oposicion' };

    const [liga, previa] = await this.ligaRepo.find({
      where: { oposicion: { id: oposicionId } },
      relations: RELACIONES_LIGA,
      order: { temporada: 'DESC' },
      take: 2,
    });
    if (!liga) return { ...nada, motivo: 'sin_liga' };

    let miembro = await this.miembroRepo.findOne({ where: { liga: { id: liga.id }, usuario: { id: usuarioId } } });
    if (!miembro && liga.estado !== EstadoLiga.CERRADA) {
      try {
        miembro = await this.miembroRepo.save(
          this.miembroRepo.create({ liga: { id: liga.id } as any, usuario: { id: usuarioId } as any }),
        );
      } catch {
        miembro = await this.miembroRepo.findOne({ where: { liga: { id: liga.id }, usuario: { id: usuarioId } } });
      }
    }
    const descanso =
      liga.estado !== EstadoLiga.CERRADA &&
      !!liga.iniciaEn &&
      new Date(liga.iniciaEn) > new Date() &&
      !(await this.haEmpezado(liga.id));
    return { liga, miembro, descanso, anterior: descanso ? (previa ?? null) : null };
  }

  /** Durante el descanso: cómo le fue al usuario en la temporada terminada y quién la ganó. */
  private async resumenTemporada(liga: Liga, usuarioId: string) {
    const filas = await this.filasGeneral(liga.id);
    const yo = filas.find((f) => f.usuarioId === usuarioId) ?? null;
    const campeones = filas.filter((f) => f.posicion === 1).slice(0, 3);
    const usuarios = await this.usuariosPublicos(campeones.map((c) => c.usuarioId));
    const miembro = await this.miembroRepo.findOne({ where: { liga: { id: liga.id }, usuario: { id: usuarioId } } });
    const [mejor] = await this.ligaRepo.query(
      `SELECT MAX(r.nota) AS nota FROM resultados_jornada r JOIN jornadas_liga j ON j.id = r."jornadaId"
        WHERE j."ligaId" = $1 AND j.estado = 'cerrada' AND r."usuarioId" = $2 AND r."enviadoEn" IS NOT NULL`,
      [liga.id, usuarioId],
    );
    // La división en la que jugó el último mes (al cerrarlo pudo ascender): es donde está en las tablas
    const [ultimoCierre] = await this.ligaRepo.query(
      `SELECT division FROM cierres_mes_liga WHERE "ligaId" = $1 AND "usuarioId" = $2 ORDER BY mes DESC LIMIT 1`,
      [liga.id, usuarioId],
    );
    return {
      temporada: liga.temporada,
      ultimaDivisionJugada: ultimoCierre ? Number(ultimoCierre.division) : null,
      participantes: filas.length,
      division: miembro?.division ?? null,
      nombreDivision: miembro ? NOMBRE_DIVISION[miembro.division] : null,
      yo: yo
        ? {
            posicion: yo.posicion,
            puntos: yo.puntos,
            jornadas: yo.jornadasJugadas,
            mejorNota: mejor?.nota != null ? Number(mejor.nota) : null,
          }
        : null,
      campeones: campeones.map((c) => ({ usuario: usuarios.get(c.usuarioId) ?? { id: c.usuarioId }, puntos: c.puntos })),
    };
  }

  /** Semana del examen (sin jornada) o examen ya hecho, a la espera de cerrar la temporada. */
  private async faseExamen(liga: Liga, ahora: Date) {
    if (liga.estado === EstadoLiga.CERRADA) return null;
    const examen = await this.examenDeTemporada(liga);
    if (!examen || !sinJornadaPorExamen(finDeSemanaDe(ahora).lunes, examen.dia)) return null;
    const cierre = cierreTrasExamen(examen.dia);
    return {
      fecha: textoFecha(examen.dia),
      pasado: textoFecha(partesMadrid(ahora)) > textoFecha(examen.dia),
      cierraEn: cierre,
    };
  }

  private jornadaPublica(j: JornadaLiga) {
    return {
      id: j.id,
      division: j.division,
      nombreDivision: NOMBRE_DIVISION[j.division],
      mes: j.mes,
      tipo: j.tipo,
      descripcion: j.descripcion,
      numPreguntas: j.numPreguntas,
      tiempoLimiteSeg: j.numPreguntas * j.segundosPorPregunta,
      fechaApertura: j.fechaApertura,
      fechaUltimaLlamada: j.fechaUltimaLlamada,
      fechaCierre: j.fechaCierre,
      estado: j.estado,
      motivoCancelacion: j.motivoCancelacion,
    };
  }

  private resultadoPublico(r: ResultadoJornada | null) {
    if (!r) return null;
    return {
      iniciado: true,
      enviado: !!r.enviadoEn,
      nota: r.nota != null ? Number(r.nota) : null,
      aciertos: r.aciertos,
      fallos: r.fallos,
      blancos: r.blancos,
      tiempoMs: r.tiempoMs,
      posicion: r.posicion,
      puntos: r.puntos != null ? Number(r.puntos) : null,
    };
  }

  /** Resumen para la pantalla de la liga (alta automática si hace falta). */
  async miLiga(usuarioId: string) {
    const { liga, miembro, motivo, descanso, anterior } = await this.ligaDelUsuario(usuarioId);
    if (!liga || !miembro) return { liga: null, motivo: motivo ?? 'sin_liga' };

    const ahora = new Date();
    const recientes = await this.jornadaRepo.find({
      where: { liga: { id: liga.id }, division: miembro.division },
      order: { fechaApertura: 'DESC' },
      take: 3,
    });
    const actual =
      recientes.find((j) => j.estado === EstadoJornada.ABIERTA) ??
      recientes
        .filter((j) => j.estado === EstadoJornada.PROGRAMADA && new Date(j.fechaApertura) > ahora)
        .sort((a, b) => +new Date(a.fechaApertura) - +new Date(b.fechaApertura))[0] ??
      recientes[0] ??
      null;

    let miResultado: ResultadoJornada | null = null;
    let participantes = 0;
    if (actual) {
      miResultado = await this.resultadoRepo.findOne({ where: { jornada: { id: actual.id }, usuario: { id: usuarioId } } });
      participantes = await this.resultadoRepo.count({
        where: { jornada: { id: actual.id }, enviadoEn: Not(IsNull()) },
      });
    }

    return {
      liga: {
        id: liga.id,
        estado: liga.estado,
        horaApertura: liga.horaApertura,
        horaCierre: liga.horaCierre,
        porcentajeAscenso: liga.porcentajeAscenso,
      },
      convocatoria: { id: liga.convocatoria?.id ?? null, anyo: liga.convocatoria?.anyo ?? null },
      temporada: liga.temporada,
      // ⭐ Entre temporadas: cuándo empieza la siguiente y cómo terminó la anterior
      descanso: descanso ? { iniciaEn: liga.iniciaEn, anterior: anterior ? await this.resumenTemporada(anterior, usuarioId) : null } : null,
      examen: descanso ? null : await this.faseExamen(liga, ahora),
      division: miembro.division,
      nombreDivision: NOMBRE_DIVISION[miembro.division],
      avisos: { lunes: miembro.avisoLunes, viernes: miembro.avisoViernes, domingo: miembro.avisoDomingo },
      jornada: actual ? this.jornadaPublica(actual) : null,
      miResultado: this.resultadoPublico(miResultado),
      participantes,
      copas: (await this.palmares(usuarioId)).resumen,
    };
  }

  private async jornadaParaJugar(usuarioId: string, jornadaId: string) {
    const jornada = await this.jornadaRepo.findOne({
      where: { id: jornadaId },
      relations: ['liga', 'liga.convocatoria'],
    });
    if (!jornada) throw new NotFoundException('Jornada no encontrada');
    const miembro = await this.miembroRepo.findOne({
      where: { liga: { id: jornada.liga.id }, usuario: { id: usuarioId } },
    });
    if (!miembro) throw new ForbiddenException('No participas en esta liga');
    return { jornada, miembro };
  }

  /** Empieza (o retoma) la jornada: el reloj lo lleva el servidor. */
  async empezar(usuarioId: string, jornadaId: string) {
    // ⭐ La Liga es de OPLORA (acceso completo); sin suscripción se ve, pero no se juega
    await exigirAccesoCompleto(this.ligaRepo.manager, usuarioId);
    const { jornada, miembro } = await this.jornadaParaJugar(usuarioId, jornadaId);
    const ahora = new Date();
    if (jornada.estado !== EstadoJornada.ABIERTA || ahora >= new Date(jornada.fechaCierre)) {
      throw new BadRequestException('Esta jornada no está abierta');
    }
    if (miembro.division !== jornada.division) {
      throw new ForbiddenException('Esta jornada es de otra división');
    }

    let resultado = await this.resultadoRepo.findOne({ where: { jornada: { id: jornada.id }, usuario: { id: usuarioId } } });
    if (!resultado) {
      try {
        resultado = await this.resultadoRepo.save(
          this.resultadoRepo.create({
            jornada: { id: jornada.id } as any,
            usuario: { id: usuarioId } as any,
            division: jornada.division,
            respuestas: [],
            iniciadoEn: ahora,
          }),
        );
      } catch {
        resultado = await this.resultadoRepo.findOne({ where: { jornada: { id: jornada.id }, usuario: { id: usuarioId } } });
      }
    }
    if (!resultado) throw new BadRequestException('No se pudo empezar la jornada');
    if (resultado.enviadoEn) throw new BadRequestException('Ya has jugado esta jornada');

    const fin = this.finPartida(jornada, resultado);
    const restanteMs = fin - ahora.getTime();
    if (restanteMs <= 0) {
      // Se le acabó el tiempo fuera de la pantalla: se corrige lo guardado
      return { terminado: true, resultado: await this.finalizar(jornada, resultado, resultado.respuestas, true) };
    }

    return {
      terminado: false,
      jornada: this.jornadaPublica(jornada),
      preguntas: (jornada.preguntas ?? []).map((p) => ({
        id: p.id,
        enunciado: p.enunciado,
        opciones: p.opciones,
        imagenUrl: p.imagenUrl ?? null,
      })),
      respuestas: this.limpiarRespuestas(jornada, resultado.respuestas),
      iniciadoEn: resultado.iniciadoEn,
      segundosRestantes: Math.ceil(restanteMs / 1000),
    };
  }

  /** Instante (ms) en que se acaba la partida: tiempo límite o cierre de la jornada. */
  private finPartida(jornada: JornadaLiga, resultado: ResultadoJornada): number {
    return Math.min(
      new Date(resultado.iniciadoEn).getTime() + this.limiteMs(jornada),
      new Date(jornada.fechaCierre).getTime(),
    );
  }

  /**
   * ⭐ Solo lo que ha cambiado ({ nº de pregunta: opción o null }), sobre lo ya guardado: con dos
   * móviles abiertos, uno mandaba su lista antigua entera y borraba lo contestado en el otro.
   */
  private combinar(jornada: JornadaLiga, guardadas: (number | null)[] | undefined, cambios: Record<string, number | null>): (number | null)[] {
    const lista = this.limpiarRespuestas(jornada, guardadas);
    for (const [i, v] of Object.entries(cambios)) {
      const n = Number(i);
      if (Number.isInteger(n) && n >= 0 && n < lista.length) lista[n] = v as any;
    }
    return this.limpiarRespuestas(jornada, lista);
  }

  /** Guarda las respuestas sobre la marcha (para retomar si se cierra la app). */
  async guardarProgreso(usuarioId: string, jornadaId: string, respuestas: (number | null)[], cambios?: Record<string, number | null>) {
    const { jornada } = await this.jornadaParaJugar(usuarioId, jornadaId);
    const resultado = await this.resultadoRepo.findOne({ where: { jornada: { id: jornada.id }, usuario: { id: usuarioId } } });
    if (!resultado || resultado.enviadoEn) throw new BadRequestException('No hay partida en curso');
    if (Date.now() > this.finPartida(jornada, resultado) + MARGEN_ENVIO_MS) {
      throw new BadRequestException('Se ha agotado el tiempo');
    }
    if (esCambios(cambios)) {
      const guardadas = await this.resultadoRepo.manager.transaction(async (m) => {
        const r = await m.findOne(ResultadoJornada, { where: { id: resultado.id, enviadoEn: IsNull() }, lock: { mode: 'pessimistic_write' } });
        if (!r) throw new BadRequestException('No hay partida en curso');
        const lista = this.combinar(jornada, r.respuestas, cambios);
        await m.update(ResultadoJornada, r.id, { respuestas: lista as any });
        return lista;
      });
      return { ok: true, respuestas: guardadas };
    }
    await this.resultadoRepo.update(
      { id: resultado.id, enviadoEn: IsNull() },
      { respuestas: this.limpiarRespuestas(jornada, respuestas) as any },
    );
    return { ok: true };
  }

  async enviar(usuarioId: string, jornadaId: string, respuestas: (number | null)[], cambios?: Record<string, number | null>) {
    const { jornada } = await this.jornadaParaJugar(usuarioId, jornadaId);
    if (jornada.estado !== EstadoJornada.ABIERTA) throw new BadRequestException('La jornada ya ha cerrado');
    const resultado = await this.resultadoRepo.findOne({ where: { jornada: { id: jornada.id }, usuario: { id: usuarioId } } });
    if (!resultado) throw new BadRequestException('Primero tienes que empezar la jornada');
    if (resultado.enviadoEn) throw new BadRequestException('Ya has enviado esta jornada');

    // Fuera de plazo: cuenta lo que tuviera guardado, no lo que llegue ahora
    const tarde = Date.now() > this.finPartida(jornada, resultado) + MARGEN_ENVIO_MS;
    if (esCambios(cambios)) respuestas = this.combinar(jornada, resultado.respuestas, cambios);
    const final = await this.finalizar(jornada, resultado, tarde ? resultado.respuestas : respuestas, tarde);
    await registrarDiaDeEstudio(this.resultadoRepo.manager, usuarioId); // ⭐ cuenta para la racha
    return final;
  }

  private async finalizar(
    jornada: JornadaLiga,
    resultado: ResultadoJornada,
    respuestas: (number | null)[],
    tiempoAgotado: boolean,
  ) {
    const ahora = new Date();
    const correccion = this.corregir(jornada, jornada.liga.convocatoria, respuestas);
    const limite = this.limiteMs(jornada);
    const tiempoMs = tiempoAgotado
      ? limite
      : Math.min(Math.max(0, ahora.getTime() - new Date(resultado.iniciadoEn).getTime()), limite);

    const marcado = await this.resultadoRepo
      .createQueryBuilder()
      .update(ResultadoJornada)
      .set({ ...correccion, respuestas: correccion.respuestas as any, enviadoEn: ahora, tiempoMs })
      .where('id = :id AND "enviadoEn" IS NULL', { id: resultado.id })
      .execute();
    if (!marcado.affected) throw new BadRequestException('Ya has enviado esta jornada');

    const nota = Number(correccion.nota);
    const enviados = await this.resultadoRepo
      .createQueryBuilder('r')
      .where('r."jornadaId" = :j', { j: jornada.id })
      .andWhere('r."enviadoEn" IS NOT NULL')
      .select(['r.id', 'r.nota', 'r.tiempoMs'])
      .getMany();
    const delante = enviados.filter(
      (r) => Number(r.nota) > nota || (Number(r.nota) === nota && (r.tiempoMs ?? 0) < tiempoMs),
    ).length;

    return {
      nota,
      aciertos: correccion.aciertos,
      fallos: correccion.fallos,
      blancos: correccion.blancos,
      tiempoMs,
      tiempoAgotado,
      posicionProvisional: delante + 1,
      participantes: enviados.length,
    };
  }

  /** Clasificación de una jornada: provisional mientras está abierta. */
  async clasificacionJornada(usuarioId: string, jornadaId: string) {
    const { jornada } = await this.jornadaParaJugar(usuarioId, jornadaId);
    const resultados = await this.resultadoRepo
      .createQueryBuilder('r')
      .leftJoin('r.usuario', 'u')
      .addSelect(['u.id', 'u.nick', 'u.nombre', 'u.tipoAvatar', 'u.avatarUrl'])
      .where('r."jornadaId" = :j', { j: jornada.id })
      .andWhere('r."enviadoEn" IS NOT NULL')
      .getMany();

    const cerrada = jornada.estado === EstadoJornada.CERRADA;
    if (!cerrada) this.asignarPosicionesYPuntos(resultados, 0); // solo para ordenar; los puntos no se muestran
    resultados.sort((a, b) => (a.posicion ?? 0) - (b.posicion ?? 0));

    return {
      jornada: this.jornadaPublica(jornada),
      provisional: !cerrada,
      filas: resultados.map((r) => ({
        posicion: r.posicion,
        usuario: {
          id: (r.usuario as any)?.id,
          nick: (r.usuario as any)?.nick,
          nombre: (r.usuario as any)?.nombre,
          tipoAvatar: (r.usuario as any)?.tipoAvatar,
          avatarUrl: (r.usuario as any)?.avatarUrl,
        },
        nota: r.nota != null ? Number(r.nota) : null,
        aciertos: r.aciertos,
        fallos: r.fallos,
        blancos: r.blancos,
        tiempoMs: r.tiempoMs,
        puntos: cerrada && r.puntos != null ? Number(r.puntos) : null,
        esYo: (r.usuario as any)?.id === usuarioId,
      })),
    };
  }

  /** Revisión con soluciones: solo cuando la jornada ha cerrado. */
  async revision(usuarioId: string, jornadaId: string) {
    const { jornada } = await this.jornadaParaJugar(usuarioId, jornadaId);
    if (jornada.estado !== EstadoJornada.CERRADA) {
      throw new BadRequestException('Las soluciones se publican al cerrar la jornada');
    }
    const resultado = await this.resultadoRepo.findOne({ where: { jornada: { id: jornada.id }, usuario: { id: usuarioId } } });
    const respuestas = this.limpiarRespuestas(jornada, resultado?.respuestas);
    return {
      jornada: this.jornadaPublica(jornada),
      resultado: this.resultadoPublico(resultado),
      preguntas: (jornada.preguntas ?? []).map((p, i) => ({
        id: p.id,
        origen: p.origen, // los avisos de error solo valen para las de test
        enunciado: p.enunciado,
        opciones: p.opciones,
        imagenUrl: p.imagenUrl ?? null,
        correcta: p.correcta,
        explicacion: p.explicacion ?? null,
        tuRespuesta: respuestas[i],
      })),
    };
  }

  async actualizarAvisos(usuarioId: string, body: any) {
    const { miembro } = await this.ligaDelUsuario(usuarioId);
    if (!miembro) throw new NotFoundException('No participas en ninguna liga');
    const cambios: Partial<MiembroLiga> = {};
    if (typeof body?.lunes === 'boolean') cambios.avisoLunes = body.lunes;
    if (typeof body?.viernes === 'boolean') cambios.avisoViernes = body.viernes;
    if (typeof body?.domingo === 'boolean') cambios.avisoDomingo = body.domingo;
    if (Object.keys(cambios).length) await this.miembroRepo.update(miembro.id, cambios);
    return { ok: true };
  }

  /* =========================================================
     ADMIN (base; el módulo completo de admin es la fase C)
  ========================================================= */

  /** 'AAAA-MM-DD' → las 00:00 de ese día en Madrid. Vacío = sin fecha (empieza ya). */
  private leerInicio(valor: unknown): Date | null {
    if (valor == null || valor === '') return null;
    const f = parsearFecha(String(valor));
    if (!f || textoFecha(sumarDias(f.y, f.m, f.d, 0)) !== valor) throw new BadRequestException('Fecha de inicio no válida (AAAA-MM-DD)');
    return fechaMadrid(f.y, f.m, f.d, '00:00');
  }

  /** Primera temporada de una oposición; las siguientes se crean solas al terminar cada una. */
  async crearLiga(convocatoriaId: string, inicio?: string) {
    const convocatoria = await this.convocatoriaRepo.findOne({ where: { id: convocatoriaId }, relations: ['oposicion'] });
    if (!convocatoria) throw new NotFoundException('Convocatoria no encontrada');
    const oposicion = convocatoria.oposicion;
    if (!oposicion) throw new BadRequestException('Esa convocatoria no tiene oposición');
    const iniciaEn = this.leerInicio(inicio);
    const ultima = await this.ligaRepo.findOne({
      where: { oposicion: { id: oposicion.id } },
      relations: RELACIONES_LIGA,
      order: { temporada: 'DESC' },
    });
    if (ultima && ultima.estado !== EstadoLiga.CERRADA) return ultima;
    if (ultima) {
      ultima.convocatoria = convocatoria;
      return this.ligaRepo.manager.transaction((m) => this.crearTemporadaSiguiente(m, ultima, iniciaEn));
    }

    const liga = await this.ligaRepo.save(
      this.ligaRepo.create({ oposicion: { id: oposicion.id } as any, convocatoria: { id: convocatoriaId } as any, iniciaEn }),
    );
    await this.divisionRepo.save(
      DIVISIONES_POR_DEFECTO.map((d) =>
        this.divisionRepo.create({
          liga: { id: liga.id } as any,
          division: d.division,
          modo: d.modo,
          temasPorJornada: d.temasPorJornada,
          numPreguntas: d.numPreguntas,
          segundosPorPregunta: LIGA_POR_DEFECTO.segundosPorPregunta,
          bloqueMensual: d.bloqueMensual,
        }),
      ),
    );
    return liga;
  }

  async listarLigas() {
    const ligas = await this.ligaRepo.find({
      relations: ['oposicion', 'convocatoria'],
      order: { creadoEn: 'DESC', temporada: 'DESC' },
    });
    const temporadas = new Map<string, any>();
    for (const l of ligas) temporadas.set(l.id, await this.datosTemporada(l));
    const conteos = await this.miembroRepo
      .createQueryBuilder('m')
      .select('m."ligaId"', 'ligaId')
      .addSelect('m.division', 'division')
      .addSelect('COUNT(*)', 'total')
      .groupBy('m."ligaId"')
      .addGroupBy('m.division')
      .getRawMany();
    // Por oposición y, dentro, la temporada más reciente primero
    ligas.sort((a, b) => (a.oposicion?.nombre ?? '').localeCompare(b.oposicion?.nombre ?? '', 'es') || b.temporada - a.temporada);
    return ligas.map((l) => ({
      ...l,
      ...temporadas.get(l.id),
      oposicion: { id: l.oposicion?.id, nombre: l.oposicion?.nombre },
      convocatoria: {
        id: l.convocatoria?.id,
        anyo: l.convocatoria?.anyo,
        fechaExamen: l.convocatoria?.fechaExamen,
        oposicion: { id: l.oposicion?.id, nombre: l.oposicion?.nombre },
      },
      miembrosPorDivision: conteos
        .filter((c: any) => c.ligaId === l.id)
        .reduce((acc: Record<number, number>, c: any) => ({ ...acc, [c.division]: Number(c.total) }), {}),
    }));
  }

  /** Para el admin: con qué examen termina, cuándo se cerrará y si está en descanso. */
  private async datosTemporada(liga: Liga) {
    if (liga.estado === EstadoLiga.CERRADA) return { examen: null, cierraEn: null, haEmpezado: true };
    const examen = await this.examenDeTemporada(liga);
    return {
      examen: examen ? textoFecha(examen.dia) : null,
      cierraEn: examen ? cierreTrasExamen(examen.dia) : null,
      haEmpezado: await this.haEmpezado(liga.id),
    };
  }

  async detalleLiga(id: string) {
    const liga = await this.ligaRepo.findOne({ where: { id }, relations: RELACIONES_LIGA });
    if (!liga) throw new NotFoundException('Liga no encontrada');
    const divisiones = await this.divisionRepo.find({ where: { liga: { id } }, order: { division: 'ASC' } });
    return { liga, divisiones, temporada: await this.datosTemporada(liga) };
  }

  async actualizarLiga(id: string, body: any) {
    const liga = await this.ligaRepo.findOne({ where: { id } });
    if (!liga) throw new NotFoundException('Liga no encontrada');
    const cambios: Partial<Liga> = {};
    if (body?.estado !== undefined) {
      if (!Object.values(EstadoLiga).includes(body.estado)) throw new BadRequestException('Estado no válido');
      if (body.estado !== liga.estado) {
        // Reabrir repartiría dos veces la copa; cerrar a mano la dejaría sin repartir
        if (liga.estado === EstadoLiga.CERRADA) throw new BadRequestException('Una temporada terminada no se puede reabrir');
        if (body.estado === EstadoLiga.CERRADA) throw new BadRequestException('Usa «Terminar la temporada»');
        cambios.estado = body.estado;
      }
    }
    if (body?.iniciaEn !== undefined) {
      if (liga.estado === EstadoLiga.CERRADA || (await this.haEmpezado(id))) {
        throw new BadRequestException('La temporada ya ha empezado: no se puede cambiar su fecha de inicio');
      }
      cambios.iniciaEn = this.leerInicio(body.iniciaEn);
    }
    if (body?.porcentajeAscenso !== undefined) {
      const v = Math.trunc(Number(body.porcentajeAscenso));
      if (!(v >= 1 && v <= 100)) throw new BadRequestException('El % de ascenso debe estar entre 1 y 100');
      cambios.porcentajeAscenso = v;
    }
    if (body?.bonusParticipacion !== undefined) {
      const v = Math.trunc(Number(body.bonusParticipacion));
      if (!(v >= 0 && v <= 100)) throw new BadRequestException('El bonus debe estar entre 0 y 100');
      cambios.bonusParticipacion = v;
    }
    for (const campo of ['horaAviso', 'horaApertura', 'horaUltimaLlamada', 'horaCierre'] as const) {
      if (body?.[campo] !== undefined) {
        if (!REGEX_HORA.test(String(body[campo]))) throw new BadRequestException(`${campo} debe tener formato HH:mm`);
        cambios[campo] = String(body[campo]);
      }
    }
    if (Object.keys(cambios).length) await this.ligaRepo.update(id, cambios);
    return this.detalleLiga(id);
  }

  async actualizarDivision(ligaId: string, division: number, body: any) {
    const div = await this.divisionRepo.findOne({ where: { liga: { id: ligaId }, division } });
    if (!div) throw new NotFoundException('División no encontrada');
    const cambios: Partial<DivisionLiga> = {};
    if (body?.modo !== undefined) {
      if (!Object.values(ModoDivision).includes(body.modo)) throw new BadRequestException('Modo no válido');
      cambios.modo = body.modo;
    }
    const enteros: [keyof DivisionLiga, number, number][] = [
      ['temasPorJornada', 0, 60],
      ['numPreguntas', 5, 100],
      ['segundosPorPregunta', 10, 300],
      ['cursorTema', 0, 10000],
      ['cursorBloque', 0, 10000],
    ];
    for (const [campo, min, max] of enteros) {
      if (body?.[campo] !== undefined) {
        const v = Math.trunc(Number(body[campo]));
        if (!(v >= min && v <= max)) throw new BadRequestException(`${String(campo)} debe estar entre ${min} y ${max}`);
        (cambios as any)[campo] = v;
      }
    }
    if (typeof body?.bloqueMensual === 'boolean') cambios.bloqueMensual = body.bloqueMensual;
    if (Object.keys(cambios).length) await this.divisionRepo.update(div.id, cambios);
    return this.divisionRepo.findOne({ where: { id: div.id } });
  }

  async listarJornadas(ligaId: string) {
    const jornadas = await this.jornadaRepo.find({
      where: { liga: { id: ligaId } },
      order: { fechaApertura: 'DESC', division: 'ASC' },
      take: 100,
    });
    const conteos = jornadas.length
      ? await this.resultadoRepo
          .createQueryBuilder('r')
          .select('r."jornadaId"', 'jornadaId')
          .addSelect('COUNT(*)', 'total')
          .where('r."jornadaId" IN (:...ids)', { ids: jornadas.map((j) => j.id) })
          .andWhere('r."enviadoEn" IS NOT NULL')
          .groupBy('r."jornadaId"')
          .getRawMany()
      : [];
    const porJornada = new Map(conteos.map((c: any) => [c.jornadaId, Number(c.total)]));
    return jornadas.map((j) => ({ ...this.jornadaPublica(j), fijadaPorAdmin: j.fijadaPorAdmin, participantes: porJornada.get(j.id) ?? 0 }));
  }

  /**
   * Fija (o cambia) la jornada de un fin de semana para una división:
   * temas concretos, un bloque, todo el temario o psicotécnicos.
   * body: { division, viernes: 'AAAA-MM-DD', tipo, temaIds?, bloque?, numPreguntas?, segundosPorPregunta? }
   */
  async fijarJornada(ligaId: string, body: any) {
    const liga = await this.ligaRepo.findOne({ where: { id: ligaId }, relations: RELACIONES_LIGA });
    if (!liga) throw new NotFoundException('Liga no encontrada');
    if (liga.estado === EstadoLiga.CERRADA) throw new BadRequestException('Esta temporada ya ha terminado');
    if (!liga.convocatoria) throw new BadRequestException('La liga no tiene ninguna convocatoria con temario');
    const division = Math.trunc(Number(body?.division));
    const div = await this.divisionRepo.findOne({ where: { liga: { id: ligaId }, division } });
    if (!div) throw new BadRequestException('División no válida');
    const viernes = parsearFecha(body?.viernes);
    if (!viernes || diaSemanaDe(viernes) !== 5) throw new BadRequestException('"viernes" debe ser un viernes (AAAA-MM-DD)');
    if (!Object.values(TipoJornada).includes(body?.tipo)) throw new BadRequestException('Tipo de jornada no válido');

    const domingo = sumarDias(viernes.y, viernes.m, viernes.d, 2);
    const sabado = sumarDias(viernes.y, viernes.m, viernes.d, 1);
    const apertura = fechaMadrid(viernes.y, viernes.m, viernes.d, liga.horaApertura);
    if (apertura <= new Date()) throw new BadRequestException('Solo se pueden fijar jornadas que aún no han abierto');
    if (liga.iniciaEn && apertura < new Date(liga.iniciaEn)) {
      throw new BadRequestException(`La temporada empieza el ${textoDia(new Date(liga.iniciaEn))}`);
    }
    const examen = await this.examenDeTemporada(liga);
    if (sinJornadaPorExamen(finDeSemanaDe(apertura).lunes, examen?.dia ?? null)) {
      throw new BadRequestException('Ese fin de semana no hay jornada por el examen');
    }

    const temario = await this.temarioDe(liga.convocatoria.id);
    let temaIds: string[] = [];
    let bloque: string | null = null;
    let descripcion = '';
    switch (body.tipo as TipoJornada) {
      case TipoJornada.TEMAS: {
        const pedidos: string[] = Array.isArray(body.temaIds) ? body.temaIds : [];
        const temas = temario.temas.filter((t) => pedidos.includes(t.id));
        if (temas.length === 0) throw new BadRequestException('Elige al menos un tema de esta convocatoria');
        temaIds = temas.map((t) => t.id);
        descripcion = describirTemas(temas);
        break;
      }
      case TipoJornada.BLOQUE: {
        const b = temario.bloques.find((x) => x.nombre === body.bloque);
        if (!b) throw new BadRequestException('Bloque no encontrado en el temario');
        temaIds = b.temas.map((t) => t.id);
        bloque = b.nombre;
        descripcion = `Bloque ${b.nombre}`;
        break;
      }
      case TipoJornada.TEMARIO:
        temaIds = temario.temas.map((t) => t.id);
        descripcion = 'Todo el temario';
        break;
      case TipoJornada.PSICOTECNICO:
        descripcion = 'Psicotécnicos';
        break;
    }

    const numPreguntas = body.numPreguntas !== undefined ? Math.trunc(Number(body.numPreguntas)) : div.numPreguntas;
    const segundos = body.segundosPorPregunta !== undefined ? Math.trunc(Number(body.segundosPorPregunta)) : div.segundosPorPregunta;
    if (!(numPreguntas >= 5 && numPreguntas <= 100)) throw new BadRequestException('numPreguntas entre 5 y 100');
    if (!(segundos >= 10 && segundos <= 300)) throw new BadRequestException('segundosPorPregunta entre 10 y 300');

    const datos = {
      mes: mesDe(sabado),
      tipo: body.tipo as TipoJornada,
      temaIds,
      bloque,
      descripcion,
      numPreguntas,
      segundosPorPregunta: segundos,
      fechaApertura: apertura,
      fechaUltimaLlamada: fechaMadrid(domingo.y, domingo.m, domingo.d, liga.horaUltimaLlamada),
      fechaCierre: fechaMadrid(domingo.y, domingo.m, domingo.d, liga.horaCierre),
      fijadaPorAdmin: true,
    };

    const existente = await this.jornadaRepo.findOne({ where: { liga: { id: ligaId }, division, fechaApertura: apertura } });
    if (existente) {
      if (existente.estado !== EstadoJornada.PROGRAMADA && existente.estado !== EstadoJornada.CANCELADA) {
        throw new BadRequestException('Esa jornada ya está abierta o cerrada');
      }
      await this.jornadaRepo.update(existente.id, { ...datos, estado: EstadoJornada.PROGRAMADA, motivoCancelacion: null, preguntas: null } as any);
      return this.jornadaPublica((await this.jornadaRepo.findOne({ where: { id: existente.id } }))!);
    }
    const nueva = await this.jornadaRepo.save(this.jornadaRepo.create({ ...datos, liga: { id: ligaId } as any, division }));
    return this.jornadaPublica(nueva);
  }

  /** Para probar: abre ya una jornada programada. */
  async forzarApertura(jornadaId: string) {
    const jornada = await this.jornadaRepo.findOne({
      where: { id: jornadaId },
      relations: ['liga', 'liga.convocatoria', 'liga.convocatoria.oposicion'],
    });
    if (!jornada) throw new NotFoundException('Jornada no encontrada');
    if (jornada.estado !== EstadoJornada.PROGRAMADA) throw new BadRequestException('Solo se pueden abrir jornadas programadas');
    const ahora = new Date();
    if (new Date(jornada.fechaCierre) <= ahora) throw new BadRequestException('La fecha de cierre ya ha pasado');
    await this.jornadaRepo.update(jornada.id, { fechaApertura: ahora });
    jornada.fechaApertura = ahora;
    await this.abrirJornada(jornada.liga, jornada);
    return this.jornadaPublica((await this.jornadaRepo.findOne({ where: { id: jornada.id } }))!);
  }

  /** Para probar: cierra ya una jornada abierta (posiciones y puntos). */
  async forzarCierre(jornadaId: string) {
    const jornada = await this.jornadaRepo.findOne({
      where: { id: jornadaId },
      relations: ['liga', 'liga.convocatoria'],
    });
    if (!jornada) throw new NotFoundException('Jornada no encontrada');
    if (jornada.estado !== EstadoJornada.ABIERTA) throw new BadRequestException('Solo se pueden cerrar jornadas abiertas');
    const ahora = new Date();
    await this.jornadaRepo.update(jornada.id, { fechaCierre: ahora });
    jornada.fechaCierre = ahora;
    await this.cerrarJornada(jornada.liga, jornada);
    return this.jornadaPublica((await this.jornadaRepo.findOne({ where: { id: jornada.id } }))!);
  }

  /** Para probar: ejecuta ya la tarea periódica de una liga. */
  async ejecutarAhora(ligaId: string) {
    const liga = await this.ligaRepo.findOne({ where: { id: ligaId }, relations: RELACIONES_LIGA });
    if (!liga) throw new NotFoundException('Liga no encontrada');
    if (liga.estado === EstadoLiga.CERRADA) throw new BadRequestException('Esta temporada ya ha terminado');
    await this.procesarLiga(liga, new Date());
    return this.listarJornadas(ligaId);
  }

  /* =========================================================
     FASE B — CLASIFICACIONES, CIERRE DE MES, ASCENSOS Y COPAS
  ========================================================= */

  private mesActual(ahora = new Date()): string {
    return mesDe(partesMadrid(ahora));
  }

  /** Puntos de un mes en una división (solo jornadas cerradas). */
  private async filasMes(ligaId: string, mes: string, division: number, manager = this.ligaRepo.manager): Promise<FilaMensual[]> {
    const filas = await manager.query(
      `SELECT r."usuarioId" AS "usuarioId",
              COALESCE(SUM(r.puntos), 0) AS puntos,
              COUNT(*) AS jugadas,
              SUM(CASE WHEN r.posicion = 1 THEN 1 ELSE 0 END) AS ganadas,
              COALESCE(MAX(r.nota), 0) AS "mejorNota"
         FROM resultados_jornada r
         JOIN jornadas_liga j ON j.id = r."jornadaId"
        WHERE j."ligaId" = $1 AND j.mes = $2 AND j.division = $3
          AND j.estado = 'cerrada' AND r."enviadoEn" IS NOT NULL
        GROUP BY r."usuarioId"`,
      [ligaId, mes, division],
    );
    return filas.map((f: any) => ({
      usuarioId: f.usuarioId,
      puntos: redondear(Number(f.puntos), 1),
      jornadasJugadas: Number(f.jugadas),
      jornadasGanadas: Number(f.ganadas),
      mejorNota: redondear(Number(f.mejorNota), 3),
    }));
  }

  /** Puntos de toda la liga, cada jornada multiplicada por el peso de su división. */
  private async filasGeneral(ligaId: string, manager = this.ligaRepo.manager): Promise<{ usuarioId: string; puntos: number; jornadasJugadas: number; posicion?: number }[]> {
    const casos = Object.entries(COEFICIENTE_DIVISION)
      .map(([d, c]) => `WHEN ${Number(d)} THEN ${Number(c)}`)
      .join(' ');
    const filas = await manager.query(
      `SELECT r."usuarioId" AS "usuarioId",
              COALESCE(SUM(r.puntos * (CASE r.division ${casos} ELSE 1 END)), 0) AS puntos,
              COUNT(*) AS jugadas
         FROM resultados_jornada r
         JOIN jornadas_liga j ON j.id = r."jornadaId"
        WHERE j."ligaId" = $1 AND j.estado = 'cerrada' AND r."enviadoEn" IS NOT NULL
        GROUP BY r."usuarioId"`,
      [ligaId],
    );
    const orden = filas
      .map((f: any) => ({ usuarioId: f.usuarioId, puntos: redondear(Number(f.puntos), 1), jornadasJugadas: Number(f.jugadas) }))
      .sort((a: any, b: any) => b.puntos - a.puntos || b.jornadasJugadas - a.jornadasJugadas);
    orden.forEach((f: any, i: number) => {
      const ant = orden[i - 1];
      f.posicion = ant && ant.puntos === f.puntos && ant.jornadasJugadas === f.jornadasJugadas ? ant.posicion : i + 1;
    });
    return orden;
  }

  /** Datos públicos de usuarios (nunca email ni otros datos privados). */
  private async usuariosPublicos(ids: string[]): Promise<Map<string, any>> {
    if (!ids.length) return new Map();
    const filas = await this.ligaRepo.query(
      `SELECT id, nick, nombre, "tipoAvatar", "avatarUrl", "copaLiga" FROM usuarios WHERE id = ANY($1)`,
      [ids],
    );
    return new Map(filas.map((u: any) => [u.id, u]));
  }

  /**
   * Cierra los meses terminados (todas sus jornadas cerradas) y, 48 h después del examen, la temporada.
   * Con `terminarYa` (botón del admin) la cierra sin esperar.
   */
  async cerrarMesesPendientes(liga: Liga, ahora = new Date(), terminarYa = false): Promise<void> {
    if (liga.estado === EstadoLiga.CERRADA) return;
    const mesActual = this.mesActual(ahora);
    const examen = await this.examenDeTemporada(liga);
    const examenPasado = terminarYa || (!!examen && ahora >= cierreTrasExamen(examen.dia));

    const meses: { mes: string }[] = await this.ligaRepo.query(
      `SELECT DISTINCT mes FROM jornadas_liga
        WHERE "ligaId" = $1 AND ($2::varchar IS NULL OR mes > $2)
        ORDER BY mes ASC`,
      [liga.id, liga.ultimoMesCerrado ?? null],
    );
    for (const { mes } of meses) {
      if (mes >= mesActual && !examenPasado) break;
      const pendientes = await this.jornadaRepo.count({
        where: { liga: { id: liga.id }, mes, estado: In([EstadoJornada.PROGRAMADA, EstadoJornada.ABIERTA]) },
      });
      if (pendientes > 0) break;
      await this.cerrarMes(liga, mes, examenPasado);
    }

    if (examenPasado) {
      const pendientes = await this.jornadaRepo.count({
        where: { liga: { id: liga.id }, estado: In([EstadoJornada.PROGRAMADA, EstadoJornada.ABIERTA]) },
      });
      if (pendientes === 0) await this.cerrarTemporada(liga, ahora, examen?.dia ?? null);
    }
  }

  /** Cierre de un mes: tabla final por división, ascensos (sin descensos) y copas. */
  async cerrarMes(liga: Liga, mes: string, finDeTemporada = false): Promise<{ ascendidos: number; campeones: number } | null> {
    const avisos: { usuarioId: string; titulo: string; mensaje: string; esCampeon?: boolean }[] = [];
    let totalAscendidos = 0;
    let totalCampeones = 0;

    const hecho = await this.ligaRepo.manager.transaction(async (manager) => {
      // Guarda atómica: solo una ejecución cierra cada mes
      const marcado = await manager
        .createQueryBuilder()
        .update(Liga)
        .set({ ultimoMesCerrado: mes })
        .where('id = :id AND ("ultimoMesCerrado" IS NULL OR "ultimoMesCerrado" < :mes)', { id: liga.id, mes })
        .execute();
      if (!marcado.affected) return false;

      for (let division = 1; division <= 5; division++) {
        const orden = ordenarMensual(await this.filasMes(liga.id, mes, division, manager));
        if (!orden.length) continue;
        const cupo = division > 1 ? cupoAscenso(orden.length, liga.porcentajeAscenso) : 0;

        const cierres = orden.map((f) =>
          manager.create(CierreMesLiga, {
            liga: { id: liga.id } as any,
            mes,
            division,
            usuario: { id: f.usuarioId } as any,
            puntos: f.puntos,
            posicion: f.posicion!,
            jornadasJugadas: f.jornadasJugadas,
            jornadasGanadas: f.jornadasGanadas,
            ascendio: division > 1 && f.posicion! <= cupo,
            campeon: f.posicion === 1,
          }),
        );
        await manager.createQueryBuilder().insert().into(CierreMesLiga).values(cierres as any).orIgnore().execute();

        const ascendidos = cierres.filter((c) => c.ascendio).map((c) => (c.usuario as any).id as string);
        if (ascendidos.length) {
          await manager
            .createQueryBuilder()
            .update(MiembroLiga)
            .set({ division: division - 1 })
            .where('"ligaId" = :ligaId AND "usuarioId" IN (:...ids) AND division = :division', {
              ligaId: liga.id,
              ids: ascendidos,
              division,
            })
            .execute();
          totalAscendidos += ascendidos.length;
          for (const usuarioId of ascendidos) {
            avisos.push({
              usuarioId,
              titulo: `¡Has ascendido a ${NOMBRE_DIVISION[division - 1]}!`,
              mensaje: `Terminaste ${nombreMesTexto(mes)} entre el ${liga.porcentajeAscenso} % mejor de ${NOMBRE_DIVISION[division]}. ${
                finDeTemporada ? 'Un buen final de temporada.' : `Desde la próxima jornada juegas en ${NOMBRE_DIVISION[division - 1]}.`
              }`,
            });
          }
        }

        const campeones = cierres.filter((c) => c.campeon).map((c) => (c.usuario as any).id as string);
        if (campeones.length) {
          await manager
            .createQueryBuilder()
            .insert()
            .into(CopaLiga)
            .values(
              campeones.map((usuarioId) => ({
                usuario: { id: usuarioId } as any,
                liga: { id: liga.id } as any,
                mes,
                division,
                tipo: TipoCopa.MENSUAL,
              })) as any,
            )
            .execute();
          totalCampeones += campeones.length;
          for (const usuarioId of campeones) {
            avisos.push({
              usuarioId,
              titulo: `¡Campeón de ${NOMBRE_DIVISION[division]}! 🏆`,
              mensaje: `Has ganado ${NOMBRE_DIVISION[division]} en ${nombreMesTexto(mes)}. Tu copa ${TEXTO_COPA[division]} ya luce en tu avatar.`,
              esCampeon: true,
            });
          }
        }
      }
      return true;
    });

    if (!hecho) return null;
    await this.refrescarCopasUsuarios(avisos.filter((a) => a.esCampeon).map((a) => a.usuarioId));
    for (const a of avisos) {
      await this.notificacionService.crearVarios([a.usuarioId], {
        tipo: TipoNotificacion.LIGA,
        titulo: a.titulo,
        mensaje: a.mensaje,
        prioridad: PrioridadNotificacion.ALTA,
        urlAccion: URL_LIGA,
      });
    }
    this.logger.log(`Liga ${liga.id}: mes ${mes} cerrado (${totalAscendidos} ascensos, ${totalCampeones} campeones)`);
    return { ascendidos: totalAscendidos, campeones: totalCampeones };
  }

  /**
   * ⭐ Fin de temporada: copa al primero de la general, liga cerrada y temporada siguiente creada,
   * todo en la misma transacción. Después, a cada uno que jugó, su resultado y cuándo se vuelve.
   */
  async cerrarTemporada(
    liga: Liga,
    ahora = new Date(),
    examen: { y: number; m: number; d: number } | null = null,
  ): Promise<void> {
    const cierre = await this.ligaRepo.manager.transaction(async (manager) => {
      const marcado = await manager
        .createQueryBuilder()
        .update(Liga)
        .set({ estado: EstadoLiga.CERRADA, cerradaEn: ahora })
        .where('id = :id AND estado <> :cerrada', { id: liga.id, cerrada: EstadoLiga.CERRADA })
        .execute();
      if (!marcado.affected) return null;

      const general = await this.filasGeneral(liga.id, manager);
      const campeones = general.filter((f) => f.posicion === 1);
      if (campeones.length) {
        const miembros: { usuarioId: string; division: number }[] = await manager.query(
          `SELECT "usuarioId", division FROM miembros_liga WHERE "ligaId" = $1 AND "usuarioId" = ANY($2)`,
          [liga.id, campeones.map((c) => c.usuarioId)],
        );
        const divisionDe = new Map(miembros.map((m) => [m.usuarioId, Number(m.division)]));
        await manager
          .createQueryBuilder()
          .insert()
          .into(CopaLiga)
          .values(
            campeones.map((c) => ({
              usuario: { id: c.usuarioId } as any,
              liga: { id: liga.id } as any,
              mes: null,
              division: divisionDe.get(c.usuarioId) ?? 1,
              tipo: TipoCopa.TEMPORADA,
            })) as any,
          )
          .execute();
      }

      // Si el examen aún no ha llegado (cierre a mano), el descanso se cuenta desde hoy
      const hoy = partesMadrid(ahora);
      const desde = examen && textoFecha(examen) <= textoFecha(hoy) ? examen : hoy;
      const siguiente = liga.oposicion
        ? await this.crearTemporadaSiguiente(manager, liga, inicioSiguienteTemporada(desde, ahora))
        : null;
      const nuevas: { usuarioId: string; division: number }[] = siguiente
        ? await manager.query(`SELECT "usuarioId", division FROM miembros_liga WHERE "ligaId" = $1`, [siguiente.id])
        : [];
      return { general, siguiente, nuevas };
    });
    if (!cierre) return;
    const estabaPausada = liga.estado === EstadoLiga.PAUSADA;
    liga.estado = EstadoLiga.CERRADA;

    const { general, siguiente, nuevas } = cierre;
    this.logger.log(`Liga ${liga.id}: temporada ${liga.temporada} terminada (${general.length} jugadores)`);
    await this.refrescarCopasUsuarios(general.filter((f) => f.posicion === 1).map((f) => f.usuarioId));

    const divisionNueva = new Map(nuevas.map((m) => [m.usuarioId, Number(m.division)]));
    for (const f of general) {
      const campeon = f.posicion === 1;
      const division = divisionNueva.get(f.usuarioId);
      if (!campeon && !division) continue; // ya no prepara esta oposición
      const puntos = f.puntos.toLocaleString('es-ES', { maximumFractionDigits: 1 });
      const partes = [
        `Has terminado ${f.posicion}.º de ${general.length} en la general, con ${puntos} puntos en ${f.jornadasJugadas} ${f.jornadasJugadas === 1 ? 'jornada' : 'jornadas'}.`,
      ];
      if (siguiente?.iniciaEn && division && !estabaPausada) {
        partes.push(`La temporada ${siguiente.temporada} empieza el ${textoDia(new Date(siguiente.iniciaEn))} y saldrás en ${NOMBRE_DIVISION[division]}.`);
      }
      try {
        await this.notificacionService.crearVarios([f.usuarioId], {
          tipo: TipoNotificacion.LIGA,
          titulo: campeon ? '¡Campeón de la temporada! 🏆' : `Fin de la temporada ${liga.temporada} de la Liga`,
          mensaje: partes.join(' '),
          prioridad: PrioridadNotificacion.ALTA,
          urlAccion: URL_LIGA,
        });
      } catch (e: any) {
        this.logger.warn(`Aviso de fin de temporada a ${f.usuarioId}: ${e?.message ?? e}`);
      }
    }
  }

  /**
   * Crea la temporada siguiente con la misma configuración: el temario vuelve a empezar y cada
   * jugador que sigue en la oposición sale una división por debajo (como mínimo, en Quinta).
   */
  private async crearTemporadaSiguiente(manager: EntityManager, anterior: Liga, iniciaEn: Date | null): Promise<Liga> {
    const nueva = await manager.save(
      manager.create(Liga, {
        oposicion: { id: anterior.oposicion.id } as any,
        convocatoria: anterior.convocatoria ? ({ id: anterior.convocatoria.id } as any) : null,
        temporada: anterior.temporada + 1,
        iniciaEn,
        // En pausa sigue en pausa: la decide el admin
        estado: anterior.estado === EstadoLiga.PAUSADA ? EstadoLiga.PAUSADA : EstadoLiga.ACTIVA,
        porcentajeAscenso: anterior.porcentajeAscenso,
        bonusParticipacion: anterior.bonusParticipacion,
        horaAviso: anterior.horaAviso,
        horaApertura: anterior.horaApertura,
        horaUltimaLlamada: anterior.horaUltimaLlamada,
        horaCierre: anterior.horaCierre,
      }),
    );
    await manager.query(
      `INSERT INTO divisiones_liga ("ligaId", division, modo, "temasPorJornada", "numPreguntas", "segundosPorPregunta", "bloqueMensual")
       SELECT $1, division, modo, "temasPorJornada", "numPreguntas", "segundosPorPregunta", "bloqueMensual"
         FROM divisiones_liga WHERE "ligaId" = $2`,
      [nueva.id, anterior.id],
    );
    await manager.query(
      `INSERT INTO miembros_liga ("ligaId", "usuarioId", division, "avisoLunes", "avisoViernes", "avisoDomingo")
       SELECT $1, m."usuarioId", LEAST(5, m.division + 1), m."avisoLunes", m."avisoViernes", m."avisoDomingo"
         FROM miembros_liga m
         JOIN usuarios u ON u.id = m."usuarioId" AND u.activo = true
        WHERE m."ligaId" = $2
          AND EXISTS (SELECT 1 FROM usuario_oposiciones uo
                       WHERE uo.usuario_id = m."usuarioId" AND uo.activa = true AND uo.oposicion_id = $3)
       ON CONFLICT ("ligaId", "usuarioId") DO NOTHING`,
      [nueva.id, anterior.id, anterior.oposicion.id],
    );
    return nueva;
  }

  /** Admin: termina la temporada sin esperar al examen (copas, avisos y temporada siguiente). */
  async terminarTemporada(id: string) {
    const liga = await this.ligaRepo.findOne({ where: { id }, relations: RELACIONES_LIGA });
    if (!liga) throw new NotFoundException('Liga no encontrada');
    if (liga.estado === EstadoLiga.CERRADA) throw new BadRequestException('Esta temporada ya ha terminado');
    if (!(await this.haEmpezado(id))) throw new BadRequestException('Esta temporada aún no ha empezado');
    const ahora = new Date();
    await this.cerrarJornadasVencidas(liga, ahora);
    const abiertas = await this.jornadaRepo.count({ where: { liga: { id }, estado: EstadoJornada.ABIERTA } });
    if (abiertas) throw new BadRequestException('Hay una jornada abierta: espera a que cierre o ciérrala antes');
    await this.jornadaRepo.update(
      { liga: { id }, estado: EstadoJornada.PROGRAMADA },
      { estado: EstadoJornada.CANCELADA, motivoCancelacion: 'Fin de la temporada' },
    );
    await this.cerrarMesesPendientes(liga, ahora, true);
    return this.detalleLiga(id);
  }

  /** Durante el descanso, las clasificaciones son las de la temporada que acaba de terminar. */
  private async ligaDeClasificaciones(usuarioId: string): Promise<{ liga: Liga | null; miembro: { division: number } | null }> {
    const { liga, miembro, anterior } = await this.ligaDelUsuario(usuarioId);
    if (!anterior) return { liga, miembro };
    const enAnterior = await this.miembroRepo.findOne({ where: { liga: { id: anterior.id }, usuario: { id: usuarioId } } });
    return { liga: anterior, miembro: enAnterior ?? miembro };
  }

  /** Clasificación mensual de una división (por defecto, la tuya y el mes en curso). */
  async clasificacionMensual(usuarioId: string, mesPedido?: string, divisionPedida?: number) {
    const { liga, miembro } = await this.ligaDeClasificaciones(usuarioId);
    if (!liga || !miembro) throw new NotFoundException('No participas en ninguna liga');
    const terminada = liga.estado === EstadoLiga.CERRADA;
    const mes =
      mesPedido && /^\d{4}-\d{2}$/.test(mesPedido)
        ? mesPedido
        : ((terminada && liga.ultimoMesCerrado) || this.mesActual());
    const division =
      divisionPedida && divisionPedida >= 1 && divisionPedida <= 5 ? Math.trunc(divisionPedida) : miembro.division;

    const cerrado = !!liga.ultimoMesCerrado && liga.ultimoMesCerrado >= mes;
    let filas: (FilaMensual & { ascendio?: boolean; campeon?: boolean })[];
    if (cerrado) {
      const cierres = await this.cierreRepo.find({
        where: { liga: { id: liga.id }, mes, division },
        relations: ['usuario'],
        order: { posicion: 'ASC' },
      });
      filas = cierres.map((c) => ({
        usuarioId: (c.usuario as any).id,
        puntos: Number(c.puntos),
        jornadasJugadas: c.jornadasJugadas,
        jornadasGanadas: c.jornadasGanadas,
        mejorNota: 0,
        posicion: c.posicion,
        ascendio: c.ascendio,
        campeon: c.campeon,
      }));
    } else {
      filas = ordenarMensual(await this.filasMes(liga.id, mes, division));
    }
    const cupo = division > 1 ? cupoAscenso(filas.length, liga.porcentajeAscenso) : 0;
    const usuarios = await this.usuariosPublicos(filas.map((f) => f.usuarioId));

    return {
      mes,
      division,
      nombreDivision: NOMBRE_DIVISION[division],
      cerrado,
      porcentajeAscenso: liga.porcentajeAscenso,
      plazasAscenso: cupo,
      filas: filas.map((f) => ({
        posicion: f.posicion,
        usuario: usuarios.get(f.usuarioId) ?? { id: f.usuarioId },
        puntos: f.puntos,
        jornadasJugadas: f.jornadasJugadas,
        jornadasGanadas: f.jornadasGanadas,
        mejorNota: cerrado ? null : f.mejorNota,
        zonaAscenso: cerrado ? !!f.ascendio : division > 1 && (f.posicion ?? 0) <= cupo,
        campeon: cerrado ? !!f.campeon : false,
        esYo: f.usuarioId === usuarioId,
      })),
    };
  }

  /** Clasificación general de la liga (todas las divisiones, con su peso). */
  async clasificacionGeneral(usuarioId: string) {
    const { liga } = await this.ligaDeClasificaciones(usuarioId);
    if (!liga) throw new NotFoundException('No participas en ninguna liga');
    const filas = await this.filasGeneral(liga.id);
    const ids = filas.map((f) => f.usuarioId);
    const [usuarios, miembros] = await Promise.all([
      this.usuariosPublicos(ids),
      ids.length
        ? this.ligaRepo.query(`SELECT "usuarioId", division FROM miembros_liga WHERE "ligaId" = $1 AND "usuarioId" = ANY($2)`, [liga.id, ids])
        : Promise.resolve([]),
    ]);
    const divisionDe = new Map((miembros as any[]).map((m) => [m.usuarioId, Number(m.division)]));
    return {
      coeficientes: COEFICIENTE_DIVISION,
      cerrada: liga.estado === EstadoLiga.CERRADA,
      temporada: liga.temporada,
      filas: filas.map((f) => ({
        posicion: f.posicion,
        usuario: usuarios.get(f.usuarioId) ?? { id: f.usuarioId },
        division: divisionDe.get(f.usuarioId) ?? null,
        nombreDivision: NOMBRE_DIVISION[divisionDe.get(f.usuarioId) ?? 0] ?? null,
        puntos: f.puntos,
        jornadasJugadas: f.jornadasJugadas,
        esYo: f.usuarioId === usuarioId,
      })),
    };
  }

  /** Recalcula la copa que se muestra en el avatar (usuarios.copaLiga). */
  async refrescarCopasUsuarios(usuarioIds: string[]): Promise<void> {
    for (const id of [...new Set(usuarioIds)]) {
      try {
        const { resumen } = await this.palmares(id);
        const copa = resumen.total
          ? resumen.temporadas
            ? { color: 'temporada', veces: resumen.temporadas, total: resumen.total }
            : { color: resumen.color as string, veces: resumen.veces, total: resumen.total }
          : null;
        await this.ligaRepo.query(`UPDATE usuarios SET "copaLiga" = $1::jsonb WHERE id = $2`, [
          copa ? JSON.stringify(copa) : null,
          id,
        ]);
      } catch (e) {
        this.logger.warn(`No se pudo actualizar la copa del usuario ${id}: ${(e as Error).message}`);
      }
    }
  }

  /** Admin: recalcula la copa del avatar de todos los que tienen copas (por si se tocan a mano). */
  async refrescarTodasLasCopas(): Promise<{ usuarios: number }> {
    const filas: { usuarioId: string }[] = await this.ligaRepo.query(
      `SELECT DISTINCT "usuarioId" FROM copas_liga WHERE "usuarioId" IS NOT NULL
       UNION SELECT id AS "usuarioId" FROM usuarios WHERE "copaLiga" IS NOT NULL`,
    );
    await this.refrescarCopasUsuarios(filas.map((f) => f.usuarioId));
    return { usuarios: filas.length };
  }

  /** Palmarés público de un usuario: sus copas y la mejor para mostrar en el avatar. */
  async palmares(usuarioId: string) {
    const copas = await this.copaRepo.find({
      where: { usuario: { id: usuarioId } },
      relations: ['liga', 'liga.oposicion', 'liga.convocatoria'],
      order: { creadoEn: 'DESC' },
    });
    const mensuales = copas.filter((c) => c.tipo === TipoCopa.MENSUAL);
    const mejorDivision = mensuales.length ? Math.min(...mensuales.map((c) => c.division)) : null;
    return {
      resumen: {
        temporadas: copas.filter((c) => c.tipo === TipoCopa.TEMPORADA).length,
        mejorDivision,
        color: mejorDivision ? COLOR_COPA[mejorDivision] : null,
        veces: mejorDivision ? mensuales.filter((c) => c.division === mejorDivision).length : 0,
        total: copas.length,
      },
      copas: copas.map((c) => ({
        id: c.id,
        tipo: c.tipo,
        mes: c.mes,
        division: c.division,
        nombreDivision: NOMBRE_DIVISION[c.division],
        color: c.tipo === TipoCopa.TEMPORADA ? 'temporada' : COLOR_COPA[c.division],
        convocatoria: {
          anyo: (c.liga as any)?.convocatoria?.anyo ?? null,
          oposicion: c.liga?.oposicion?.nombre ?? null,
        },
        temporada: c.liga?.temporada ?? null,
        fecha: c.creadoEn,
      })),
    };
  }

  /** Admin, para probar: cierra ya un mes concreto (si todas sus jornadas están cerradas). */
  async forzarCierreMes(ligaId: string, mes: string) {
    if (!/^\d{4}-\d{2}$/.test(mes ?? '')) throw new BadRequestException('mes debe tener formato AAAA-MM');
    const liga = await this.ligaRepo.findOne({ where: { id: ligaId }, relations: ['convocatoria'] });
    if (!liga) throw new NotFoundException('Liga no encontrada');
    const pendientes = await this.jornadaRepo.count({
      where: { liga: { id: ligaId }, mes, estado: In([EstadoJornada.PROGRAMADA, EstadoJornada.ABIERTA]) },
    });
    if (pendientes > 0) throw new BadRequestException('Ese mes tiene jornadas sin cerrar');
    const r = await this.cerrarMes(liga, mes);
    if (!r) throw new BadRequestException('Ese mes ya estaba cerrado (o hay un mes posterior cerrado)');
    return r;
  }
}
