import { Injectable, Logger, BadRequestException, NotFoundException } from '@nestjs/common';
import { inicioDiaMadrid, inicioDiaMadridDesplazado, diaMadrid } from '../common/helpers/dia.helper';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Articulo } from './articulo.entity';
import { Capitulo } from './capitulo.entity';
import { Titulo } from './titulo.entity';
import { VersionLey } from '../ley/version-ley.entity';
import { PreguntaCorta } from './pregunta-corta.entity';
import { Flashcard } from '../flashcard/flashcard.entity';
import { PreguntaBanco } from '../tema/pregunta-banco.entity';
import { NotaArticulo } from './nota-articulo.entity';
import { SubrayadoArticulo } from './subrayado-articulo.entity';

import { NotificacionService } from '../notificacion/notificacion.service';
import { TipoNotificacion, PrioridadNotificacion } from '../notificacion/notificacion.entity';

const TZ_REPASOS = 'Europe/Madrid';

/** "2026-10-16" del día de hoy en Madrid */
function hoyMadrid(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ_REPASOS, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

/** Inicio (00:00 UTC) del día "YYYY-MM-DD" desplazado `dias` días */
function inicioDiaUTC(ymd: string, dias = 0): Date {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + dias));
}

/**
 * Normaliza la fecha de repaso a las 12:00 UTC del día elegido, para que el día no cambie por la
 * zona horaria (antes "2026-10-20" se guardaba a medianoche UTC y en algunos casos se leía como el
 * día anterior).
 */
function normalizarFechaRepaso(fecha: string | Date): Date {
  if (typeof fecha !== 'string' && !(fecha instanceof Date)) throw new BadRequestException('Fecha no válida');
  const s = typeof fecha === 'string' ? fecha : fecha.toISOString();
  const ymd = s.slice(0, 10);
  const [y, m, d] = ymd.split('-').map(Number);
  const dia = new Date(Date.UTC(y, m - 1, d, 12));
  // ⭐ «2026-02-31» se guardaba como 3 de marzo y «ayer» daba error 500
  if (Number.isNaN(dia.getTime()) || dia.toISOString().slice(0, 10) !== ymd) throw new BadRequestException('Fecha no válida');
  const dias = (dia.getTime() - Date.now()) / 86_400_000;
  if (dias < -2 || dias > 730) throw new BadRequestException('Elige una fecha de los próximos dos años');
  return dia;
}

const MAX_NOTA = 50_000;
const textoNota = (t: unknown) => {
  const s = typeof t === 'string' ? t : t == null ? '' : String(t);
  if (s.length > MAX_NOTA) throw new BadRequestException('La nota es demasiado larga');
  return s;
};

// El tema (alias c = su convocatoria) es de la convocatoria que tiene elegida el usuario, si tiene una
const SQL_CONVOCATORIA_DEL_USUARIO = `NOT EXISTS (SELECT 1 FROM usuario_oposiciones uoc
  WHERE uoc.usuario_id = u.id AND uoc.oposicion_id = c."oposicionId" AND uoc."convocatoriaActivaId" IS NOT NULL AND uoc."convocatoriaActivaId" <> c.id)`;

@Injectable()
export class NormativaService {
  private readonly logger = new Logger('NormativaService');
  constructor(
    @InjectRepository(Articulo)
    private readonly articuloRepo: Repository<Articulo>,
    @InjectRepository(Capitulo)
    private readonly capituloRepo: Repository<Capitulo>,
    @InjectRepository(Titulo)
    private readonly tituloRepo: Repository<Titulo>,
    @InjectRepository(VersionLey)
    private readonly versionLeyRepo: Repository<VersionLey>,
    @InjectRepository(PreguntaCorta)
    private readonly preguntaCortaRepo: Repository<PreguntaCorta>,
    @InjectRepository(Flashcard)
    private readonly flashcardRepo: Repository<Flashcard>,
    @InjectRepository(PreguntaBanco)
    private readonly preguntaBancoRepo: Repository<PreguntaBanco>,
    @InjectRepository(NotaArticulo)
    private readonly notaRepo: Repository<NotaArticulo>,
    @InjectRepository(SubrayadoArticulo)
    private readonly subrayadoRepo: Repository<SubrayadoArticulo>,
    private readonly notificacionService: NotificacionService,
  ) {}

  async importarEstructura(datos: {
    versionLeyId: string;
    titulos: {
      numero: string;
      nombre: string;
      orden: number;
      capitulos: {
        numero: string;
        nombre: string;
        orden: number;
        articulos: {
          numero: string;
          titulo?: string;
          contenido: string;
          orden: number;
        }[];
      }[];
    }[];
  }): Promise<{ titulos: number; capitulos: number; articulos: number }> {
    let totalTitulos = 0;
    let totalCapitulos = 0;
    let totalArticulos = 0;

    for (const tituloData of datos.titulos) {
      const titulo = await this.tituloRepo.save(
        this.tituloRepo.create({
          numero: tituloData.numero,
          nombre: tituloData.nombre,
          orden: tituloData.orden,
          versionLey: { id: datos.versionLeyId } as any,
        })
      );
      totalTitulos++;

      for (const capData of tituloData.capitulos) {
        const capitulo = await this.capituloRepo.save(
          this.capituloRepo.create({
            numero: capData.numero,
            nombre: capData.nombre,
            orden: capData.orden,
            tituloRef: { id: titulo.id } as any,
          })
        );
        totalCapitulos++;

        for (const artData of capData.articulos) {
          await this.articuloRepo.save(
            this.articuloRepo.create({
              numero: artData.numero,
              titulo: artData.titulo,
              contenido: artData.contenido,
              orden: artData.orden,
              vigente: true,
              capitulo: { id: capitulo.id } as any,
            })
          );
          totalArticulos++;
        }
      }
    }

    return { titulos: totalTitulos, capitulos: totalCapitulos, articulos: totalArticulos };
  }

  async importarArticulos(
    articulos: { numero: string; titulo?: string; contenido: string }[],
    capituloId: string,
  ): Promise<{ importados: number }> {
    for (let i = 0; i < articulos.length; i++) {
      const art = articulos[i];
      await this.articuloRepo.save(
        this.articuloRepo.create({
          numero: art.numero,
          titulo: art.titulo,
          contenido: art.contenido,
          orden: i + 1,
          vigente: true,
          capitulo: { id: capituloId } as any,
        })
      );
    }
    return { importados: articulos.length };
  }

 async importarContenidoIA(contenido: {
  numeroArticulo: string;
  versionLeyId: string;
  explicacion?: string;
  esquema?: string;
  ejemplo?: string;
  preguntas?: {
    enunciado: string;
    opciones: string[];
    correcta: number;
    explicacion?: string;
  }[];
  flashcards?: {
    tipo: string;
    nivel: string;
    pregunta: string;
    respuesta: string;
    explicacion?: string;
  }[];
  preguntasCortas?: {
    pregunta: string;
    respuesta: string;
  }[];
}[]): Promise<{ actualizados: number; preguntas: number; flashcards: number; flashcardsIgnoradas: number; preguntasCortas: number }> {
  let actualizados = 0;
  let totalPreguntas = 0;
  const totalFlashcards = 0;
  let flashcardsIgnoradas = 0;
  let totalPreguntasCortas = 0;

  for (const item of contenido) {
    // Buscar artículo
    const articulo = await this.articuloRepo
      .createQueryBuilder('a')
      .leftJoin('a.capitulo', 'c')
      .leftJoin('c.tituloRef', 't')
      .leftJoin('a.tituloRef', 'tr')
      .where('a.numero = :numero', { numero: item.numeroArticulo })
      .andWhere('(t.versionLey = :vId OR tr.versionLey = :vId)', { vId: item.versionLeyId })
      .getOne();

    if (!articulo) continue;

    // Actualizar campos del artículo
    await this.articuloRepo.update(articulo.id, {
      resumen: item.explicacion,
      esquema: item.esquema,
      ejemplo: item.ejemplo,
    });
    actualizados++;

    // Importar preguntas al banco
    if (item.preguntas?.length) {
      for (const p of item.preguntas) {
        await this.preguntaBancoRepo.save(
          this.preguntaBancoRepo.create({
            enunciado: p.enunciado,
            opciones: p.opciones,
            correcta: p.correcta,
            explicacion: p.explicacion,
            articulo: { id: articulo.id } as any,
          })
        );
        totalPreguntas++;
      }
    }

    // ⭐ Las flashcards ya no se importan por aquí: sin oposición ni tema no se mostrarían a nadie
    // (cada flashcard pertenece a una oposición). Se suben en Admin → Flashcards → Importar, con
    // "norma" y "articulo" para enlazarlas. Si vienen, se ignoran y se cuentan aparte.
    if (item.flashcards?.length) {
      flashcardsIgnoradas += item.flashcards.length;
    }

    // Importar preguntas cortas
    if (item.preguntasCortas?.length) {
      for (const pc of item.preguntasCortas) {
        await this.preguntaCortaRepo.save(
          this.preguntaCortaRepo.create({
            pregunta: pc.pregunta,
            respuesta: pc.respuesta,
            articulo: { id: articulo.id } as any,
          })
        );
        totalPreguntasCortas++;
      }
    }
  }

  return { actualizados, preguntas: totalPreguntas, flashcards: totalFlashcards, flashcardsIgnoradas, preguntasCortas: totalPreguntasCortas };
}

  async importarArticulosEnTitulo(
  articulos: { numero: string; titulo?: string; contenido: string }[],
  tituloId: string,
): Promise<{ importados: number }> {
  for (let i = 0; i < articulos.length; i++) {
    const art = articulos[i];
    await this.articuloRepo.save(
      this.articuloRepo.create({
        numero: art.numero,
        titulo: art.titulo,
        contenido: art.contenido,
        orden: i + 1,
        vigente: true,
        tituloRef: { id: tituloId } as any,
      })
    );
  }
  return { importados: articulos.length };
}

async getNota(usuarioId: string, articuloId: string): Promise<NotaArticulo | null> {
  return this.notaRepo.findOne({
    where: { usuario: { id: usuarioId }, articulo: { id: articuloId } },
  });
}

guardarNota(usuarioId: string, articuloId: string, contenido: string): Promise<NotaArticulo> {
  return this.guardarEnNota(usuarioId, { articulo: { id: articuloId } }, { contenido: textoNota(contenido) });
}

/** ⭐ Crea o actualiza una nota, de una en una por usuario y destino (a la vez se creaban repetidas). */
private guardarEnNota(usuarioId: string, destino: any, datos: { contenido?: string; fechaRepaso?: Date }): Promise<NotaArticulo> {
  return this.notaRepo.manager.transaction(async (m) => {
    await m.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`nota:${usuarioId}:${JSON.stringify(destino)}`]);
    const nota = await m.findOne(NotaArticulo, { where: { usuario: { id: usuarioId }, ...destino }, order: { actualizadoEn: 'DESC' } });
    if (!nota) {
      return m.save(NotaArticulo, m.create(NotaArticulo, { contenido: '', ...datos, ...destino, usuario: { id: usuarioId } as any }) as any) as any;
    }
    await m.update(NotaArticulo, nota.id, datos);
    return (await m.findOne(NotaArticulo, { where: { id: nota.id } }))!;
  });
}

async getSubrayados(usuarioId: string, articuloId: string): Promise<SubrayadoArticulo[]> {
  return this.subrayadoRepo.find({
    where: { usuario: { id: usuarioId }, articulo: { id: articuloId } },
    order: { inicio: 'ASC' },
  });
}

// ⭐ Auditoría A12: dos subrayados que se pisaban se guardaban tal cual y la pantalla pintaba el
// texto repetido. Ahora, al crear uno que toca a otros del mismo usuario en ese artículo, se unen
// en uno solo (en una transacción, para que dos toques seguidos no dejen subrayados solapados).
async crearSubrayado(
  usuarioId: string,
  articuloId: string,
  inicio: number,
  fin: number,
  textoSeleccionado: string,
  color: string = 'amarillo',
): Promise<SubrayadoArticulo> {
  let ini = Math.trunc(Number(inicio));
  let final = Math.trunc(Number(fin));
  if (!Number.isFinite(ini) || !Number.isFinite(final) || ini < 0 || final <= ini) {
    throw new BadRequestException('Selección no válida');
  }
  const colorLimpio = typeof color === 'string' && /^[a-z]{1,20}$/i.test(color) ? color : 'amarillo';

  return this.subrayadoRepo.manager.transaction(async (m) => {
    await m.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`subrayado:${usuarioId}:${articuloId}`]);
    const articulo = await m.findOne(Articulo, { where: { id: articuloId }, select: { id: true, contenido: true } });
    if (!articulo) throw new NotFoundException('Artículo no encontrado');
    const contenido = articulo.contenido ?? '';
    final = Math.min(final, contenido.length);
    if (final <= ini) throw new BadRequestException('Selección no válida');

    const existentes = await m.find(SubrayadoArticulo, {
      where: { usuario: { id: usuarioId } as any, articulo: { id: articuloId } as any },
    });
    const tocados = existentes.filter((s) => s.inicio <= final && s.fin >= ini);
    for (const s of tocados) {
      ini = Math.min(ini, s.inicio);
      final = Math.max(final, Math.min(s.fin, contenido.length));
    }
    if (tocados.length) await m.delete(SubrayadoArticulo, tocados.map((s) => s.id));

    return m.save(SubrayadoArticulo, m.create(SubrayadoArticulo, {
      inicio: ini,
      fin: final,
      textoSeleccionado: contenido.slice(ini, final) || String(textoSeleccionado ?? '').slice(0, 20000),
      color: colorLimpio,
      usuario: { id: usuarioId } as any,
      articulo: { id: articuloId } as any,
    }));
  });
}

async borrarSubrayado(id: string, usuarioId: string): Promise<void> {
  await this.subrayadoRepo.delete({ id, usuario: { id: usuarioId } });
}

async buscarArticulos(versionLeyId: string, q: string): Promise<Articulo[]> {
  if (!q || q.trim().length < 1) return [];

  // ⭐ Antes solo se unía a.capitulo→tituloRef y a.tituloRef directo. Un
  // artículo que cuelga de una Sección no tiene ninguno de los dos rellenos
  // (solo a.seccion), así que el filtro por versionLey nunca lo encontraba
  // y la búsqueda del modal de vincular (admin) no daba resultados para
  // esos artículos aunque existieran y se vieran en el visor de la ley.
  return this.articuloRepo
    .createQueryBuilder('a')
    .leftJoin('a.capitulo', 'c')
    .leftJoin('c.tituloRef', 't')
    .leftJoin('a.tituloRef', 'tr')
    .leftJoin('a.seccion', 's')
    .leftJoin('s.capitulo', 'sc')
    .leftJoin('sc.tituloRef', 'st')
    .where('(t.versionLey = :vId OR tr.versionLey = :vId OR st.versionLey = :vId)', { vId: versionLeyId })
    .andWhere('a.vigente = true')
    .andWhere(
      '(a.numero ILIKE :q OR a.contenido ILIKE :qWild OR a.titulo ILIKE :qWild)',
      { q: q.trim(), qWild: `%${q.trim()}%` }
    )
    .orderBy(
      `CASE WHEN a.numero = :qExact THEN 0 ELSE 1 END`,
      'ASC'
    )
    .addOrderBy('a.orden', 'ASC')
    .setParameter('qExact', q.trim())
    .limit(20)
    .getMany();
}

async getNotaTema(usuarioId: string, temaId: string): Promise<NotaArticulo | null> {
  return this.notaRepo.findOne({
    where: { usuario: { id: usuarioId }, tema: { id: temaId } } as any,
    order: { actualizadoEn: 'DESC' },
  });
}

guardarNotaTema(usuarioId: string, temaId: string, contenido: string): Promise<NotaArticulo> {
  return this.guardarEnNota(usuarioId, { tema: { id: temaId } }, { contenido: textoNota(contenido) });
}

async programarRepasoTema(usuarioId: string, temaId: string, fecha: string | null): Promise<{ fechaRepaso: Date | null }> {
  // ⭐ fecha = null → quitar el repaso (antes "Eliminar" solo lo borraba de la pantalla)
  if (!fecha) {
    await this.notaRepo.update({ usuario: { id: usuarioId }, tema: { id: temaId } } as any, { fechaRepaso: null as any });
    return { fechaRepaso: null };
  }

  const fechaRepaso = normalizarFechaRepaso(fecha);
  await this.guardarEnNota(usuarioId, { tema: { id: temaId } }, { fechaRepaso });
  // ⭐ Antes se creaba aquí mismo la notificación "Tienes programado repasar…", así que llegaba el
  // día en que se programaba y no el día del repaso. Ahora la envía avisarRepasosDelDia().
  return { fechaRepaso };
}

/**
 * Repasos de temas que tocan hoy (o que se quedaron sin hacer en los últimos 7 días) para el
 * widget de Inicio. Solo los temas de la oposición indicada.
 */
async getRepasosPendientes(usuarioId: string, oposicionId?: string): Promise<any[]> {
  const hoy = hoyMadrid();
  const desde = inicioDiaUTC(hoy, -7);
  const hasta = inicioDiaUTC(hoy, 1);
  const qb = this.notaRepo
    .createQueryBuilder('n')
    .innerJoinAndSelect('n.tema', 't')
    .leftJoinAndSelect('t.convocatoria', 'c')
    .leftJoinAndSelect('c.oposicion', 'o')
    .where('n.usuario = :usuarioId', { usuarioId })
    .andWhere('n.fechaRepaso >= :desde', { desde })
    .andWhere('n.fechaRepaso < :hasta', { hasta })
    .orderBy('n.fechaRepaso', 'ASC')
    .addOrderBy('t.numero', 'ASC');
  if (oposicionId) qb.andWhere('o.id = :oposicionId', { oposicionId });
  // ⭐ Solo los temas de la convocatoria con la que está (al cambiarse salían también los de la otra)
  qb.andWhere(SQL_CONVOCATORIA_DEL_USUARIO.replace('u.id', 'n."usuarioId"'));
  const notas = await qb.getMany();
  const inicioHoy = inicioDiaUTC(hoy).getTime();
  return notas.map((n: any) => ({
    temaId: n.tema.id,
    numero: n.tema.numero,
    titulo: n.tema.titulo,
    oposicionId: n.tema.convocatoria?.oposicion?.id ?? null,
    fechaRepaso: n.fechaRepaso,
    atrasado: new Date(n.fechaRepaso).getTime() < inicioHoy,
  }));
}

/**
 * ⭐ Cada día a las 8:00 (Madrid) avisa de los repasos de temas de ese día. Un solo aviso por
 * usuario aunque tenga varios repasos, para no llenarle de notificaciones.
 */
@Cron('0 8 * * *', { timeZone: TZ_REPASOS })
async avisarRepasosDelDia(): Promise<void> {
  try {
    const hoy = hoyMadrid();
    const notas: any[] = await this.notaRepo
      .createQueryBuilder('n')
      .innerJoinAndSelect('n.tema', 't')
      .leftJoinAndSelect('t.convocatoria', 'c')
      .leftJoinAndSelect('c.oposicion', 'o')
      .innerJoinAndSelect('n.usuario', 'u')
      .where('n.fechaRepaso >= :desde', { desde: inicioDiaUTC(hoy) })
      .andWhere('n.fechaRepaso < :hasta', { hasta: inicioDiaUTC(hoy, 1) })
      // ⭐ Solo repasos de la oposición que prepara ahora (las dormidas no avisan)
      .andWhere(`EXISTS (SELECT 1 FROM usuario_oposiciones uo WHERE uo.usuario_id = u.id AND uo.oposicion_id = o.id AND uo.activa = true)`)
      .andWhere(SQL_CONVOCATORIA_DEL_USUARIO)
      .getMany();

    const porUsuario = new Map<string, any[]>();
    for (const n of notas) {
      const lista = porUsuario.get(n.usuario.id) ?? [];
      lista.push(n);
      porUsuario.set(n.usuario.id, lista);
    }

    for (const [usuarioId, lista] of porUsuario) {
      const primero = lista[0];
      const opo = primero.tema?.convocatoria?.oposicion?.id;
      const uno = lista.length === 1;
      await this.notificacionService.crear({
        usuarioId,
        tipo: TipoNotificacion.RETO_DIARIO,
        titulo: uno ? 'Hoy toca repasar un tema' : `Hoy tienes ${lista.length} repasos programados`,
        mensaje: uno
          ? `Tema ${primero.tema.numero}: ${primero.tema.titulo}`
          : lista.slice(0, 3).map((n) => `Tema ${n.tema.numero}`).join(', ') + (lista.length > 3 ? ` y ${lista.length - 3} más` : ''),
        prioridad: PrioridadNotificacion.MEDIA,
        urlAccion: uno && opo ? `/app/tema/${opo}/${primero.tema.numero}` : '/app/dashboard',
      }).catch((e) => this.logger.warn(`Aviso de repaso a ${usuarioId}: ${e?.message}`));
    }
    if (porUsuario.size) this.logger.log(`Avisos de repaso enviados a ${porUsuario.size} usuarios`);
  } catch (e: any) {
    this.logger.error(`avisarRepasosDelDia: ${e?.message}`);
  }
}

async getRepasosProgramados(usuarioId: string): Promise<any[]> {
  const hoy = inicioDiaMadrid(); // ⭐ día de España
  const manana = inicioDiaMadridDesplazado(1);

  return this.notaRepo
    .createQueryBuilder('n')
    .leftJoinAndSelect('n.tema', 't')
    .where('n.usuario = :usuarioId', { usuarioId })
    .andWhere('n.fechaRepaso >= :hoy', { hoy })
    .andWhere('n.fechaRepaso < :manana', { manana })
    .getMany();
}

//Buscar numero articulo para los apuntes
async buscarArticuloPorNumero(versionLeyId: string, numero: string): Promise<Articulo | null> {
  const buscar = (num: string) =>
    this.articuloRepo
      .createQueryBuilder('a')
      .leftJoin('a.capitulo', 'c')
      .leftJoin('c.tituloRef', 't')
      .leftJoin('a.seccion', 's')
      .leftJoin('s.capitulo', 'sc')
      .leftJoin('sc.tituloRef', 'st')
      .leftJoin('a.tituloRef', 'tr')
      .where('a.numero = :num', { num })
      .andWhere('(t.versionLey = :vId OR st.versionLey = :vId OR tr.versionLey = :vId)', { vId: versionLeyId })
      .andWhere('a.vigente = true')
      .getOne();

  // Búsqueda exacta primero (p.ej. numero = "56").
  const exacto = await buscar(numero);
  if (exacto) return exacto;

  // ⭐ Las referencias tipo "[CE artículo 1.1]" apuntan a un APARTADO de un artículo
  // (art. 1, apartado 1), no a un artículo distinto con numero "1.1" — ese artículo
  // no existe como entidad separada, así que si la búsqueda exacta falla y el número
  // trae un punto, reintentamos solo con la parte entera del artículo ("1").
  if (numero.includes('.')) {
    const parteEntera = numero.split('.')[0];
    if (parteEntera && parteEntera !== numero) {
      return buscar(parteEntera);
    }
  }

  return null;
}
}