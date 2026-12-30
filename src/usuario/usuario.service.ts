import { NotaArticulo } from '../normativa/nota-articulo.entity';
import { sqlArticulosDeTemas } from '../test/test.service';
import { DIAS_PRUEBA, estadoAcceso } from '../common/helpers/acceso.helper';
import { estadoCambioOposicion, consumoCambioOposicion } from '../common/helpers/cambio-oposicion.helper';
import { invalidarCacheUsuario } from '../auth/jwt.strategy';
import { inicioDiaMadrid, inicioDiaMadridDesplazado, diaMadrid } from '../common/helpers/dia.helper';
import { Injectable, ConflictException, NotFoundException, BadRequestException } from '@nestjs/common';
import * as crypto from 'crypto';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, Not, IsNull, In } from 'typeorm';
import { Usuario } from './usuario.entity';
import { CATEGORIAS_AVISOS, normalizarAvisos } from '../notificacion/categorias-avisos';
import * as bcrypt from 'bcrypt';
import { UsuarioOposicion } from './usuario-oposicion.entity';
import { Oposicion } from '../oposicion/oposicion.entity';
import { EstadoUsuario, SuscripcionUsuario } from './usuario.entity';
import { rachaVigente } from '../common/helpers/consumo.helper';
import { createClient } from '@supabase/supabase-js';
import { TipoAvatar } from './usuario.entity';
import { Convocatoria } from 'src/convocatoria/convocatoria.entity';
import { UsuarioConvocatoriaHistorial } from './usuario-convocatoria-historial.entity';
import { RepasoFC } from '../flashcard/repaso-fc.entity';
import { Flashcard } from '../flashcard/flashcard.entity';
import { ApunteOplora } from '../apunte-oplora/apunte-oplora.entity';
import { ProgresoLectura } from '../apunte-oplora/progreso-lectura.entity'; // ajusta la ruta real
import { ApunteUsuario } from '../apunte-usuario/apunte-usuario.entity';
import { Tema } from '../tema/tema.entity';
import { ResultadoTest } from '../test/resultado-test.entity';

// Nombres para la exportación (antes salían las etiquetas internas)
const TIPOS_TEST: Record<string, string> = {
  rapido: 'Test general', tema: 'Test por temas', ley: 'Test por ley', bloque: 'Test por bloque', repaso: 'Repaso inteligente',
  primer_reto: 'Primer reto', simulacro_oficial: 'Simulacro oficial', simulacro_generado: 'Simulacro OPLORA', simulacro: 'Simulacro',
};
const ES_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ESTADOS_FC: Record<string, string> = { dominada: 'dominadas', dudosa: 'dudosas', no_dominada: 'falladas' };

// ⭐ Reconoce JPG, PNG y WEBP por sus primeros bytes (la "firma" del archivo).
function tipoImagenReal(b: Buffer): { mime: string; ext: string } | null {
  if (!b || b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return { mime: 'image/png', ext: 'png' };
  if (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  return null;
}





@Injectable()
export class UsuarioService {
  private supabase = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_KEY!,
);
  constructor(
    @InjectRepository(Usuario)
    private readonly repo: Repository<Usuario>,

    @InjectRepository(UsuarioOposicion)
    private readonly usuarioOposicionRepo: Repository<UsuarioOposicion>,

    @InjectRepository(Oposicion)
    private readonly oposicionRepo: Repository<Oposicion>,

    @InjectRepository(Convocatoria)
    private readonly convocatoriaRepo: Repository<Convocatoria>,

    @InjectRepository(UsuarioConvocatoriaHistorial)
    private readonly historialRepo: Repository<UsuarioConvocatoriaHistorial>,

    @InjectRepository(RepasoFC)
    private readonly repasoFcRepo: Repository<RepasoFC>,

    @InjectRepository(Flashcard)
    private readonly flashcardRepo: Repository<Flashcard>,

    @InjectRepository(ApunteOplora)
    private readonly apunteOploraRepo: Repository<ApunteOplora>,

    @InjectRepository(ProgresoLectura)
    private readonly progresoLecturaRepo: Repository<ProgresoLectura>,

    @InjectRepository(ApunteUsuario)
    private readonly apunteUsuarioRepo: Repository<ApunteUsuario>,

    @InjectRepository(Tema)
    private readonly temaRepo: Repository<Tema>,

    @InjectRepository(ResultadoTest)
    private readonly resultadoTestRepo: Repository<ResultadoTest>,

    @InjectRepository(Usuario)
    private readonly usuarioRepo: Repository<Usuario>,
  ) {}

  // ---------------------------------------------------------
  // OPOSICIONES DEL USUARIO
  // ---------------------------------------------------------

  async getMisOposiciones(usuarioId: string): Promise<any[]> {
    const relaciones = await this.usuarioOposicionRepo.find({
      where: { usuario: { id: usuarioId } },
      relations: ['oposicion'],
      order: { creadoEn: 'DESC' },
    });

    return relaciones.map(r => ({
      ...r.oposicion,
      activa: r.activa,
    }));
  }




 async activarOposicion(usuarioId: string, oposicionId: string) {
  // ⭐ Antes se podía activar cualquier id: una oposición inexistente daba un error 500 y una
  // oposición aún no publicada (activa = false, en preparación en el admin) se podía elegir.
  const oposicion = await this.oposicionRepo.findOne({ where: { id: oposicionId } });
  if (!oposicion) throw new NotFoundException('Oposición no encontrada');
  if (oposicion.activa === false) throw new BadRequestException('Esta oposición todavía no está disponible');

  // Buscar si ya existe la relación usuario-oposición
  let relacion = await this.usuarioOposicionRepo.findOne({
    where: {
      usuario: { id: usuarioId },
      oposicion: { id: oposicionId },
    },
    relations: ['usuario', 'oposicion', 'convocatoriaActiva'],
  });

  // ⭐ Ya es su oposición activa: no se toca nada. Antes se volvía a asignar la última
  // convocatoria (perdiendo la que hubiera elegido) y se añadía otra fila al historial.
  if (relacion?.activa) return relacion;

  // ⭐ Una sola oposición por usuario (dic 2026). Elegir la primera (registro) es libre; pasar de
  // una a otra sigue las reglas de cambio (5 días libres, un cambio gratis, luego cada 30 días).
  const anterior = await this.usuarioOposicionRepo.findOne({
    where: { usuario: { id: usuarioId } as any, activa: true },
    relations: ['oposicion', 'convocatoriaActiva'],
  });
  let consumo: Record<string, any> | null = null;
  if (anterior) {
    const usuario = await this.repo.findOne({ where: { id: usuarioId } });
    if (!usuario) throw new NotFoundException('Usuario no encontrado');
    const estado = estadoCambioOposicion(usuario);
    if (!estado.puede) {
      const cuando = estado.disponibleEl!.toLocaleDateString('es-ES', { timeZone: 'Europe/Madrid', day: 'numeric', month: 'long' });
      throw new BadRequestException(`Podrás volver a cambiar de oposición a partir del ${cuando}.`);
    }
    if (estado.motivo !== 'admin') consumo = consumoCambioOposicion(estado.motivo);
  }

  // 1. Desactivar todas las oposiciones anteriores del usuario
  await this.usuarioOposicionRepo.update(
    { usuario: { id: usuarioId } },
    { activa: false }
  );
  if (anterior) {
    if (consumo) await this.repo.update(usuarioId, consumo);
    await this.dormirOposicion(usuarioId, (anterior.oposicion as any).id);
  }

  // 3. Si no existe, crearla
  if (!relacion) {
    relacion = this.usuarioOposicionRepo.create({
      usuario: { id: usuarioId },
      oposicion: { id: oposicionId },
      activa: true,
    });
  } else {
    relacion.activa = true;
  }

  // 4. Guardar la relación
  await this.usuarioOposicionRepo.save(relacion);

  // 5. Asignar convocatoria, solo si no tenía ya una (al volver a una oposición anterior
  //    se conserva la convocatoria con la que estaba).
  if (relacion.convocatoriaActiva) return relacion;
    const convocatorias = await this.convocatoriaRepo.find({
      where: { oposicion: { id: oposicionId } },
      order: { anyo: 'DESC' },
    });
    const convocatoriaActiva = convocatorias.find((c) => c.estado === 'activa') ?? convocatorias.find((c) => c.estado !== 'borrador') ?? convocatorias[0];

    if (convocatoriaActiva) {
      await this.usuarioOposicionRepo.update(
        { usuario: { id: usuarioId }, oposicion: { id: oposicionId } } as any,
        { convocatoriaActiva: { id: convocatoriaActiva.id } as any },
      );

      await this.historialRepo.save(this.historialRepo.create({
        usuario: { id: usuarioId } as any,
        convocatoria: { id: convocatoriaActiva.id } as any,
      }));
    }

  return relacion;
}

/**
 * ⭐ Exportar mi progreso (Ajustes de la oposición): CSV con el resumen y todos los tests
 * hechos en esa oposición. Antes el botón llamaba a una ruta que no existía (404).
 */
async exportarProgreso(usuarioId: string, oposicionId: string): Promise<string> {
  const relacion = await this.usuarioOposicionRepo.findOne({
    where: { usuario: { id: usuarioId } as any, oposicion: { id: oposicionId } as any },
    relations: ['oposicion', 'convocatoriaActiva'],
  });
  if (!relacion) throw new NotFoundException('No estás inscrito en esta oposición');

  const resultados = await this.resultadoTestRepo.find({
    where: { usuario: { id: usuarioId } as any, oposicion: { id: oposicionId } as any },
    relations: ['tema'],
    order: { creadoEn: 'DESC' },
  });
  const repasos = await this.repasoFcRepo
    .createQueryBuilder('r')
    .select('r.estado', 'estado')
    .addSelect('COUNT(*)', 'total')
    .where('r."usuarioId" = :u AND r."ultimaVista" IS NOT NULL', { u: usuarioId })
    .groupBy('r.estado')
    .getRawMany()
    .catch(() => [] as any[]);

  // Un test por temas lleva los temas en sus preguntas (la columna salía vacía)
  const numeroTema = new Map(
    (await this.usuarioRepo.manager.query(
      `SELECT t.id, t.numero FROM temas t JOIN convocatorias c ON c.id = t."convocatoriaId" WHERE c."oposicionId" = $1`,
      [oposicionId],
    )).map((t: any) => [t.id, Number(t.numero)]),
  );
  const temasDe = (r: any): string => {
    if (r.tema) return `Tema ${r.tema.numero ?? ''} ${r.tema.titulo ?? ''}`.trim();
    const ns = [...new Set((Array.isArray(r.detallePreguntas) ? r.detallePreguntas : []).map((d: any) => numeroTema.get(d?.temaId)).filter(Boolean))] as number[];
    if (!ns.length) return '';
    return ns.length > 5 ? `${ns.length} temas` : `${ns.length === 1 ? 'Tema' : 'Temas'} ${ns.sort((a, b) => a - b).join(', ')}`;
  };

  const celda = (v: any) => {
    const t = v == null ? '' : String(v);
    return /[;"\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  const fila = (...v: any[]) => v.map(celda).join(';');
  const fecha = (d: Date) => new Date(d).toLocaleString('es-ES', { timeZone: 'Europe/Madrid' });

  const lineas: string[] = [];
  lineas.push(fila('OPLORA · Exportación de progreso', fecha(new Date())));
  lineas.push(fila('Oposición', (relacion.oposicion as any)?.nombre));
  lineas.push(fila('Convocatoria', (relacion as any).convocatoriaActiva?.anyo ?? ''));
  lineas.push(fila('Puntos', (relacion as any).puntos ?? 0));
  lineas.push(fila('Nivel', (relacion as any).nivel ?? 1));
  lineas.push(fila('Tests realizados', resultados.length));
  const totalPreg = resultados.reduce((a, r) => a + (r.totalPreguntas ?? 0), 0);
  const totalOk = resultados.reduce((a, r) => a + (r.correctas ?? 0), 0);
  lineas.push(fila('Preguntas respondidas', totalPreg));
  lineas.push(fila('Aciertos', totalOk));
  lineas.push(fila('% de acierto', totalPreg ? Math.round((totalOk / totalPreg) * 1000) / 10 : 0));
  for (const r of repasos) lineas.push(fila(`Flashcards ${ESTADOS_FC[r.estado] ?? r.estado}`, Number(r.total)));
  lineas.push('');
  lineas.push(fila('Fecha', 'Tipo', 'Tema', 'Preguntas', 'Aciertos', '% acierto', 'Tiempo (s)'));
  for (const r of resultados) {
    lineas.push(
      fila(
        fecha(r.creadoEn),
        TIPOS_TEST[r.tipoTest] ?? r.tipoTest ?? '',
        temasDe(r),
        r.totalPreguntas,
        r.correctas,
        Math.round((r.porcentaje ?? 0) * 10) / 10,
        r.tiempoSegundos ?? 0,
      ),
    );
  }
  return '\uFEFF' + lineas.join('\r\n');
}

/**
 * ⭐ La oposición que se deja queda «dormida»: se conserva todo el progreso (puntos, nivel,
 * repasos, tests) por si vuelve, pero no tiene vida: sus duelos pendientes o en curso caducan
 * y sale de la liga de esa oposición (si vuelve, entra de nuevo como cualquier usuario).
 * Avisos, rankings y duelos nuevos ya solo miran la oposición activa.
 */
private async dormirOposicion(usuarioId: string, oposicionId: string): Promise<void> {
  const m = this.repo.manager;
  await m.query(
    `UPDATE retos SET estado = 'expirado'
      WHERE "oposicionId" = $2 AND estado::text IN ('pendiente', 'activo')
        AND id IN (SELECT "retoId" FROM participaciones_reto WHERE "usuarioId" = $1)`,
    [usuarioId, oposicionId],
  );
  await m.query(
    `UPDATE retos_fc SET estado = 'expirado'
      WHERE "oposicionId" = $2 AND estado::text IN ('pendiente', 'activo') AND ("retadorId" = $1 OR "retadoId" = $1)`,
    [usuarioId, oposicionId],
  );
  await m.query(
    `UPDATE retos_psicotecnicos SET estado = 'expirado'
      WHERE "oposicionId" = $2 AND estado::text IN ('pendiente', 'activo') AND ("retadorId" = $1 OR "retadoId" = $1)`,
    [usuarioId, oposicionId],
  );
  // Solo de la temporada en juego (o la que está por empezar): las terminadas son historial
  await m.query(
    `DELETE FROM miembros_liga WHERE "usuarioId" = $1
        AND "ligaId" IN (SELECT id FROM ligas WHERE "oposicionId" = $2 AND estado <> 'cerrada')`,
    [usuarioId, oposicionId],
  );
}

/** ⭐ Estado del cambio de oposición del usuario (para la pantalla de cambiar). */
async getEstadoCambioOposicion(usuarioId: string) {
  const usuario = await this.repo.findOne({ where: { id: usuarioId } });
  if (!usuario) throw new NotFoundException('Usuario no encontrado');
  return estadoCambioOposicion(usuario);
}

/** ⭐ Admin: desbloquea un cambio de oposición (se gasta al usarlo). */
async desbloquearCambioOposicion(usuarioId: string) {
  const res = await this.repo.update(usuarioId, { cambioOposicionDesbloqueado: true });
  if (!res.affected) throw new NotFoundException('Usuario no encontrado');
  invalidarCacheUsuario(usuarioId);
  return this.getEstadoCambioOposicion(usuarioId);
}

async desactivarOposicion(_usuarioId: string, _oposicionId: string): Promise<never> {
  // ⭐ Una sola oposición por usuario (dic 2026): la activa no se puede quitar sin elegir otra
  // (si no, dejar la oposición y elegir otra saltaría las reglas de cambio).
  throw new BadRequestException('Tu oposición no se puede quitar. Si quieres preparar otra, cámbiala desde tu perfil.');
}

async marcarOnboardingGeneral(usuarioId: string) {
  // ⭐ Sin oposición activa el Inicio no tiene nada que mostrar: no se da por terminado el
  // onboarding hasta que el usuario haya elegido una.
  const activa = await this.usuarioOposicionRepo.findOne({
    where: { usuario: { id: usuarioId } as any, activa: true },
  });
  if (!activa) throw new BadRequestException('Elige primero tu oposición');

  await this.repo.update(usuarioId, {
    onboardingGeneralCompletado: true,
  });

  return { ok: true };
}

async marcarOnboardingEntrenamiento(usuarioId: string) {
  await this.repo.update(usuarioId, {
    estado: EstadoUsuario.ACTIVO,
  });

  return this.findMe(usuarioId);
}




  // ---------------------------------------------------------
  // MÉTODOS DE BÚSQUEDA (CORREGIDOS PARA LOGIN)
  // ---------------------------------------------------------

    async findByEmail(email: string): Promise<Usuario | null> {
      return this.repo.findOne({
        where: { email },
        select: [
          'id',
          'email',
          'nombre',
          'apellidos',
          'nick',
          'rol',
          'estado',
          'onboardingGeneralCompletado',
          'activo',
          'password',
        ],
      });
    }

    async findByNick(nick: string): Promise<Usuario | null> {
      return this.repo.findOne({
        where: { nick },
        select: [
          'id',
          'email',
          'nombre',
          'apellidos',
          'nick',
          'rol',
          'estado',
          'onboardingGeneralCompletado',
          'activo',
          'password',
        ],
      });
    }

  async findById(id: string): Promise<Usuario | null> {
    return this.repo.findOne({ where: { id } });
  }

  // ---------------------------------------------------------
  // CREAR USUARIO
  // ---------------------------------------------------------

  async crear(datos: {
    email: string;
    nombre: string;
    apellidos?: string;
    nick?: string;
    password: string;
    notificacionesListas?: boolean;
    condicionesAceptadasEn?: Date;
    versionCondiciones?: string;
  }): Promise<Usuario> {
    const emailNormalizado = datos.email?.toLowerCase().trim();
    const nickNormalizado = datos.nick ? datos.nick.toLowerCase().trim() : datos.nick;

    const existente = await this.findByEmail(emailNormalizado);
    if (existente) throw new ConflictException('Ya existe una cuenta con ese email');

    if (nickNormalizado) {
      const nickExistente = await this.findByNick(nickNormalizado);
      if (nickExistente) throw new ConflictException('Ese nick ya está en uso');
    }

    const hash = await bcrypt.hash(datos.password, 10);

    const usuario = this.repo.create({
      ...datos,
      email: emailNormalizado,
      nick: nickNormalizado,
      password: hash,
      // ⭐ Prueba gratuita de 5 días con acceso completo, sin tarjeta
      pruebaHasta: new Date(Date.now() + DIAS_PRUEBA * 24 * 60 * 60 * 1000),
    });

    return this.repo.save(usuario);
  }

  // ---------------------------------------------------------
  // ADMIN
  // ---------------------------------------------------------

  /**
   * ⭐ Listado del panel de admin. Antes devolvía el usuario a pelo: puntos y nivel viven en
   * la inscripción a la oposición (usuarios_oposiciones), así que salían vacíos, y no se
   * veía si la cuenta estaba activa ni la última actividad.
   */
  async listarParaAdmin(): Promise<any[]> {
    const usuarios = await this.repo.find({
      relations: ['usuarioOposiciones', 'usuarioOposiciones.oposicion', 'usuarioOposiciones.convocatoriaActiva'],
      order: { creadoEn: 'DESC' },
    });
    return usuarios.map((u) => {
      const activa = u.usuarioOposiciones?.find((o) => o.activa) ?? null;
      return {
        id: u.id,
        email: u.email,
        nombre: u.nombre,
        apellidos: u.apellidos,
        nick: u.nick,
        rol: u.rol,
        activo: u.activo !== false,
        estado: u.estado,
        suscripcion: u.suscripcion,
        // ⭐ Tipo de acceso real (admin, pago, regalo, prueba o gratis), con sus fechas
        acceso: estadoAcceso(u),
        cambioOposicion: estadoCambioOposicion(u),
        creadoEn: u.creadoEn,
        ultimaActividad: u.ultimaActividad,
        rachaActual: rachaVigente(u),
        preguntasRespondidasTotales: u.preguntasRespondidasTotales,
        preguntasCorrectasTotales: u.preguntasCorrectasTotales,
        oposicion: activa?.oposicion ? { id: activa.oposicion.id, nombre: activa.oposicion.nombre } : null,
        convocatoria: activa?.convocatoriaActiva ? { id: activa.convocatoriaActiva.id, anyo: (activa.convocatoriaActiva as any).anyo } : null,
        puntos: activa?.puntos ?? 0,
        nivel: activa?.nivel ?? 1,
        totalOposiciones: u.usuarioOposiciones?.length ?? 0,
      };
    });
  }

  async count(): Promise<number> {
    return this.repo.count();
  }

  async cambiarSuscripcion(id: string, suscripcion: string): Promise<void> {
    await this.repo.update(id, {
  suscripcion: suscripcion as SuscripcionUsuario,
  });};

  async desactivar(id: string): Promise<void> {
    const u = await this.repo.findOne({ where: { id }, select: { id: true, rol: true } });
    if (!u) throw new NotFoundException('Usuario no encontrado');
    if (u.rol === 'admin') throw new BadRequestException('No se puede desactivar una cuenta de administrador');
    await this.repo.update(id, { activo: false });
    invalidarCacheUsuario(id);
  }

  // ─── BORRAR MI CUENTA (RGPD) ─────────────────────────────
  /**
   * ⭐ Borra la cuenta a petición del usuario (derecho de supresión).
   * - Se borra lo que es solo suyo: notas, subrayados, apuntes, avisos, contactos, invitaciones
   *   enviadas, tickets de soporte, interés en el temario en papel, repasos, sesiones…
   * - Lo que comparte con otros (duelos, Liga, resultados) se queda, pero anónimo: deja de haber
   *   nombre, email, nick, DNI o foto, así que ya no es un dato personal y no se rompe el historial
   *   de sus rivales.
   * - El email y el nick quedan libres para registrarse de nuevo.
   */
  async eliminarCuenta(usuarioId: string, password: string): Promise<{ ok: true }> {
    const u = await this.repo.findOne({
      where: { id: usuarioId },
      select: { id: true, rol: true, password: true, activo: true, renovacionAutomatica: true, stripeSubscriptionId: true },
    });
    if (!u) throw new NotFoundException('Usuario no encontrado');
    if (u.rol === 'admin') throw new BadRequestException('Una cuenta de administrador no se puede borrar desde la app');
    const valida = typeof password === 'string' && password.length > 0 && (await bcrypt.compare(password, u.password));
    // 400 y no 401: un 401 hace que la app cierre la sesión.
    if (!valida) throw new BadRequestException('La contraseña no es correcta');
    // ⭐ Con la renovación automática activa, Stripe seguiría cobrando a una cuenta que ya no existe.
    // Primero hay que cancelarla (Suscripciones → Gestionar); después se puede borrar la cuenta.
    if (u.renovacionAutomatica && u.stripeSubscriptionId) {
      throw new BadRequestException('Tienes la renovación automática activa. Cancélala en Suscripciones antes de borrar la cuenta.');
    }

    const PERSONALES = new Set([
      'notas_articulo', 'subrayados_articulo', 'subrayados_apunte', 'apuntes_usuario', 'progreso_lectura',
      'notificaciones', 'contactos_recientes', 'preferencias_widget', 'invitaciones', 'tickets_soporte',
      'interes_temario_papel', 'sesiones_tema', 'sesiones_test', 'repasos_fc', 'usuario_convocatoria_historial', 'avisos_error',
    ]);

    await this.repo.manager.transaction(async (m) => {
      // Columnas que apuntan a usuarios (se leen de la BD para no depender de los nombres).
      const fks: { tabla: string; columna: string }[] = await m.query(`
        SELECT cl.relname AS tabla, att.attname AS columna
        FROM pg_constraint con
        JOIN pg_class cl ON cl.oid = con.conrelid
        JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY(con.conkey)
        WHERE con.contype = 'f' AND con.confrelid = 'usuarios'::regclass
      `);
      for (const { tabla, columna } of fks) {
        if (!PERSONALES.has(tabla)) continue;
        // ⭐ Los avisos de desistimiento se quedan: puede haber una devolución pendiente
        const salvo = tabla === 'tickets_soporte' ? ` AND asunto NOT LIKE 'Desistimiento:%'` : '';
        await m.query(`DELETE FROM "${tabla}" WHERE "${columna}" = $1${salvo}`, [usuarioId]);
      }

      // ⭐ Auditoría A9: la cuenta borrada seguía inscrita en sus oposiciones y en la Liga (aparecía
      // en las divisiones y se le seguían creando avisos). Sus resultados ya jugados se conservan,
      // anónimos, para no descuadrar las clasificaciones de los demás.
      await m.query(`UPDATE usuario_oposiciones SET activa = false WHERE usuario_id = $1`, [usuarioId]);
      await m.query(`DELETE FROM miembros_liga WHERE "usuarioId" = $1`, [usuarioId]);

      await m.update(Usuario, usuarioId, {
        email: `eliminado-${usuarioId}@oplora.invalid`,
        nombre: 'Usuario eliminado',
        apellidos: null as any,
        nick: null as any,
        verificacionEmailToken: null,
        avatarUrl: null as any,
        tipoAvatar: TipoAvatar.OPLO,
        password: await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10),
        passwordCambiadaEn: new Date(),
        resetPasswordToken: null,
        resetPasswordExpira: null,
        activo: false,
        estado: EstadoUsuario.INACTIVO,
        objetivo: null as any,
        preferenciasAvisos: null,
        recibirRetosAleatorios: false,
        notificacionesListas: false,
      });
    });
    invalidarCacheUsuario(usuarioId);

    // Archivos del usuario (fuera de la transacción: si Supabase falla, la cuenta ya está borrada).
    // ⭐ Auditoría A9: además de las fotos de perfil se borran los apuntes que subió (antes sus PDF
    // se quedaban en el almacenamiento para siempre).
    for (const bucket of ['avatares', 'apuntes-usuario']) {
      try {
        const carpeta = `usuarios/${usuarioId}`;
        for (let vuelta = 0; vuelta < 50; vuelta++) {
          const { data, error } = await this.supabase.storage.from(bucket).list(carpeta, { limit: 1000 });
          if (error) throw error;
          const rutas = (data ?? []).map((f) => `${carpeta}/${f.name}`);
          if (!rutas.length) break;
          const borrado = await this.supabase.storage.from(bucket).remove(rutas);
          if (borrado.error) throw borrado.error;
          if (rutas.length < 1000) break;
        }
      } catch (e: any) {
        console.error(`No se pudieron borrar los archivos (${bucket}) de la cuenta ${usuarioId}:`, e?.message ?? e);
      }
    }

    return { ok: true };
  }

  async reactivar(id: string): Promise<void> {
    await this.repo.update(id, { activo: true });
    invalidarCacheUsuario(id);
  }

  // ⭐ Solo los contadores del día: antes también reescribía racha y última actividad con lo leído
  // un momento antes, y podía pisar lo que otra petición acababa de guardar.
  async guardarConsumo(usuario: Usuario): Promise<void> {
  await this.repo.update(usuario.id, {
    preguntasTestHoy: usuario.preguntasTestHoy,
    flashcardsHoy: usuario.flashcardsHoy,
    temasRevisadosHoy: usuario.temasRevisadosHoy,
    fechaResetConsumo: usuario.fechaResetConsumo,
  });
}
  async actualizarObjetivo(
  id: string,
  objetivo: string,
) {
  if (typeof objetivo !== 'string' || !objetivo.trim() || objetivo.length > 200) throw new BadRequestException('Objetivo no válido');
  await this.repo.update(id, { objetivo });

  return this.findById(id);
}

  
  async actualizarCompromiso(id: string, compromiso: boolean) {
  if (typeof compromiso !== 'boolean') throw new BadRequestException('Valor no válido');
  await this.repo.update(id, { compromiso });
  return this.findById(id);
}

/** ⭐ Notificaciones y avisos: de momento, si acepta retos al azar. */
async actualizarPreferencias(usuarioId: string, datos: { recibirRetosAleatorios?: unknown; avisos?: unknown }) {
  const actual = await this.repo.findOne({ where: { id: usuarioId }, select: { id: true, recibirRetosAleatorios: true, preferenciasAvisos: true } });
  if (!actual) throw new NotFoundException('Usuario no encontrado');
  const cambios: Partial<Usuario> = {};
  if (datos.recibirRetosAleatorios !== undefined) {
    if (typeof datos.recibirRetosAleatorios !== 'boolean') throw new BadRequestException('Valor no válido');
    cambios.recibirRetosAleatorios = datos.recibirRetosAleatorios;
  }
  // ⭐ Avisos por categoría (retos, repasos, noticias, convocatoria, normativa): se mezclan con lo guardado.
  if (datos.avisos !== undefined) {
    if (!datos.avisos || typeof datos.avisos !== 'object' || Array.isArray(datos.avisos)) throw new BadRequestException('Valor no válido');
    const nuevas = { ...normalizarAvisos(actual.preferenciasAvisos) };
    for (const [clave, valor] of Object.entries(datos.avisos as Record<string, unknown>)) {
      if (!(CATEGORIAS_AVISOS as readonly string[]).includes(clave) || typeof valor !== 'boolean') {
        throw new BadRequestException('Valor no válido');
      }
      (nuevas as any)[clave] = valor;
    }
    cambios.preferenciasAvisos = nuevas;
  }
  if (Object.keys(cambios).length) await this.repo.update(usuarioId, cambios as any);
  const u = { ...actual, ...cambios };
  return { recibirRetosAleatorios: u.recibirRetosAleatorios, avisos: normalizarAvisos(u.preferenciasAvisos) };
}

async findMe(id: string) {
  const usuario = await this.repo.findOne({
    where: { id },
    relations: [
      'usuarioOposiciones',
      'usuarioOposiciones.oposicion',
      'usuarioOposiciones.convocatoriaActiva', 
    ],
  });

  if (!usuario) throw new NotFoundException('Usuario no encontrado');

  const activa = usuario.usuarioOposiciones?.find(o => o.activa) || null;
  const { password, usuarioOposiciones, ...usuarioSeguro } = usuario;

  return {
    ...usuarioSeguro,
    rachaActual: rachaVigente(usuario), // ⭐ 0 si ya no estudió ni hoy ni ayer
    acceso: estadoAcceso(usuario), // ⭐ prueba, pago o solo el Tema 1
    oposicionActiva: activa
      ? {
          ...activa.oposicion,
          puntos: activa.puntos,
          nivel: activa.nivel,
          nivelExperiencia: activa.nivelExperiencia,
          convocatoriaActiva: activa.convocatoriaActiva,
        }
      : null,
  };
}


// ⭐ Quitados verificarLimiteTest y verificarLimiteFlashcards: no se usaban (vale la de test.service).

  async getEstadisticas(): Promise<any> {
    const total = await this.repo.count();
    // ⭐ Todos tienen plan (por defecto "gratuito"): "con suscripción" = de pago. Antes contaba
    // a todos y la conversión salía siempre al 100 %.
    // ⭐ Planes de nov 2026: el tipo de acceso sale de estadoAcceso (pago, regalo, prueba, gratis
    // o admin). Ya no hay Esencial/Profesional: la columna suscripcion solo marca los regalos.
    const filasAcceso = await this.repo.find({
      select: ['id', 'rol', 'suscripcion', 'accesoHasta', 'pruebaHasta', 'renovacionAutomatica'] as any,
    });
    const porTipo: Record<string, number> = {};
    for (const u of filasAcceso) {
      const m = estadoAcceso(u as any).motivo;
      porTipo[m] = (porTipo[m] ?? 0) + 1;
    }
    const conSuscripcion = porTipo.pago ?? 0;
    const desactivados = await this.repo.count({ where: { activo: false } });

    const porSuscripcion = ['pago', 'regalo', 'prueba', 'gratis', 'admin']
      .filter((m) => porTipo[m])
      .map((m) => ({ suscripcion: m, total: String(porTipo[m]) }));

      const porNivel = await this.usuarioOposicionRepo
    .createQueryBuilder('uo')
    .select('uo.nivel', 'nivel')
    .addSelect('COUNT(*)', 'total')
    .groupBy('uo.nivel')
    .orderBy('uo.nivel', 'ASC')
    .getRawMany();

    const hoy = inicioDiaMadrid(); // ⭐ día de España

    const hace7dias = new Date(hoy);
    hace7dias.setDate(hace7dias.getDate() - 7);

    const hace30dias = new Date(hoy);
    hace30dias.setDate(hace30dias.getDate() - 30);

    const nuevosHoy = await this.repo
      .createQueryBuilder('u')
      .where('u.creadoEn >= :hoy', { hoy })
      .getCount();

    const nuevos7dias = await this.repo
      .createQueryBuilder('u')
      .where('u.creadoEn >= :fecha', { fecha: hace7dias })
      .getCount();

    const nuevos30dias = await this.repo
      .createQueryBuilder('u')
      .where('u.creadoEn >= :fecha', { fecha: hace30dias })
      .getCount();

      

    const activos7dias = await this.repo
      .createQueryBuilder('u')
      .where('u.ultimaActividad >= :fecha', { fecha: hace7dias })
      .getCount();
    const activos30dias = await this.repo
      .createQueryBuilder('u')
      .where('u.ultimaActividad >= :fecha', { fecha: hace30dias })
      .getCount();

    return {
      total,
      conSuscripcion,
      sinSuscripcion: total - conSuscripcion,
      desactivados,
      activos7dias,
      activos30dias,
      porSuscripcion,
      porNivel,
      nuevosHoy,
      nuevos7dias,
      nuevos30dias,
    };
  }

  async subirAvatar(usuarioId: string, buffer: Buffer, _mimeType: string): Promise<Usuario> {
  // ⭐ El tipo se saca de los primeros bytes del archivo, no de lo que declara el navegador.
  const tipo = tipoImagenReal(buffer);
  if (!tipo) throw new BadRequestException('La foto tiene que ser JPG, PNG o WEBP');
  if (buffer.length > 5 * 1024 * 1024) throw new BadRequestException('La foto no puede pasar de 5 MB');
  const path = `usuarios/${usuarioId}/${Date.now()}.${tipo.ext}`;

  const { error } = await this.supabase.storage
    .from('avatares')
    .upload(path, buffer, { contentType: tipo.mime, upsert: false });

  if (error) throw new Error(`Error subiendo avatar: ${error.message}`);

  const { data: urlData } = await this.supabase.storage
  .from('avatares')
  .createSignedUrl(path, 60 * 60 * 24 * 365);

  await this.repo.update(usuarioId, {
    tipoAvatar: TipoAvatar.FOTO,
    avatarUrl: urlData?.signedUrl,
  });

  return this.findById(usuarioId) as Promise<Usuario>;
}

async cambiarTipoAvatar(usuarioId: string, tipo: 'oplo' | 'foto'): Promise<Usuario> {
  // ⭐ 400 en vez de error 500 si llega otro valor
  if (tipo !== 'oplo' && tipo !== 'foto') throw new BadRequestException('Tipo de avatar no válido');
  await this.repo.update(usuarioId, { tipoAvatar: tipo as TipoAvatar });
  return this.findById(usuarioId) as Promise<Usuario>;
}

async getConvocatoriasDisponibles(usuarioId: string, oposicionId: string) {
  const uo = await this.usuarioOposicionRepo.findOne({
    where: { usuario: { id: usuarioId }, oposicion: { id: oposicionId } },
    relations: ['convocatoriaActiva'],
  });

  const historial = await this.historialRepo.find({
    where: { usuario: { id: usuarioId }, convocatoria: { oposicion: { id: oposicionId } } as any },
    relations: ['convocatoria'],
  });

  const anyosVisitados = historial.map((h) => h.convocatoria.anyo);
  const anyoMinimo = anyosVisitados.length > 0 ? Math.min(...anyosVisitados) : (uo?.convocatoriaActiva?.anyo ?? 0);

  const todasLasConvocatorias = await this.convocatoriaRepo.find({
    where: { oposicion: { id: oposicionId } },
    order: { anyo: 'DESC' },
  });

  return {
    actual: uo?.convocatoriaActiva ?? null,
    // ⭐ Sin los borradores (al copiar una convocatoria ya se podía elegir antes de tenerla lista)
    disponibles: todasLasConvocatorias.filter((c) => c.anyo >= anyoMinimo && (c.estado !== 'borrador' || c.id === uo?.convocatoriaActiva?.id)),
  };
}

  async cambiarConvocatoria(usuarioId: string, oposicionId: string, convocatoriaNuevaId: string): Promise<void> {
  if (!ES_UUID.test(String(oposicionId ?? '')) || !ES_UUID.test(String(convocatoriaNuevaId ?? ''))) {
    throw new BadRequestException('Convocatoria no válida');
  }
  const uo = await this.usuarioOposicionRepo.findOne({
    where: { usuario: { id: usuarioId }, oposicion: { id: oposicionId } },
    relations: ['convocatoriaActiva'],
  });
  if (!uo) throw new NotFoundException('No estás vinculado a esta oposición');

  // ⭐ De ESTA oposición: antes valía la de cualquier otra y se accedía a todo su contenido
  const nueva = await this.convocatoriaRepo.findOne({ where: { id: convocatoriaNuevaId, oposicion: { id: oposicionId } as any } });
  if (!nueva || nueva.estado === 'borrador') throw new NotFoundException('Convocatoria no encontrada');

  // Verificar límite: no puede ir a un año anterior al mínimo visitado
  const historial = await this.historialRepo.find({
    where: { usuario: { id: usuarioId }, convocatoria: { oposicion: { id: oposicionId } } as any },
    relations: ['convocatoria'],
  });
  const anyosVisitados = historial.map((h) => h.convocatoria.anyo);
  const anyoMinimo = anyosVisitados.length > 0 ? Math.min(...anyosVisitados) : (uo.convocatoriaActiva?.anyo ?? 0);

  if (uo.convocatoriaActiva?.id === nueva.id) return;

  if (nueva.anyo < anyoMinimo) {
    throw new BadRequestException('No puedes volver a una convocatoria anterior a la primera que visitaste');
  }

  

  const convocatoriaOrigenId = uo.convocatoriaActiva?.id;

  // Cambiar convocatoria activa
  await this.usuarioOposicionRepo.update(uo.id, {
    convocatoriaActiva: { id: convocatoriaNuevaId } as any,
  });

  // Registrar en historial (si no estaba ya)
  const yaVisitada = historial.some((h) => h.convocatoria.id === convocatoriaNuevaId);
  if (!yaVisitada) {
    await this.historialRepo.save(this.historialRepo.create({
      usuario: { id: usuarioId } as any,
      convocatoria: { id: convocatoriaNuevaId } as any,
    }));
  }

  // Copiar progreso (siempre, en cada cambio, con los datos más recientes)
  if (convocatoriaOrigenId) {
  await this.migrarProgreso(usuarioId, oposicionId, convocatoriaOrigenId, convocatoriaNuevaId);
  }
}

private async migrarProgreso(usuarioId: string, oposicionId: string, origenId: string, destinoId: string): Promise<void> {
  // ⭐ Todas las lecturas/escrituras se agrupan en una única transacción: si cualquier paso
  // falla, no se confirma ninguno y el usuario no queda con la migración a medias.
  return this.usuarioRepo.manager.transaction(async (manager) => {
    const temasOrigen = await manager.find(Tema, { where: { convocatoria: { id: origenId } as any } });
    const temasDestino = await manager.find(Tema, { where: { convocatoria: { id: destinoId } as any } });

    // Mapa origen -> destino por número de tema (se reutiliza también para ResultadoTest)
    const mapaTemaId: Record<string, string> = {};
    for (const temaOrigen of temasOrigen) {
      const temaDestino = temasDestino.find((t) => t.numero === temaOrigen.numero);
      if (temaDestino) mapaTemaId[temaOrigen.id] = temaDestino.id;
    }

    for (const temaOrigen of temasOrigen) {
      const temaDestino = temaOrigen.claveEstable
        ? temasDestino.find((t) => t.claveEstable === temaOrigen.claveEstable)
        : temasDestino.find((t) => t.numero === temaOrigen.numero);
      if (!temaDestino) continue; // el tema ya no existe en la nueva convocatoria

      // --- Flashcards: emparejar por texto de pregunta ---
      const fcOrigen = await manager.find(Flashcard, { where: { tema: { id: temaOrigen.id } as any } });
      const fcDestino = await manager.find(Flashcard, { where: { tema: { id: temaDestino.id } as any } });

      for (const fcO of fcOrigen) {
        const fcD = fcDestino.find((f) => f.pregunta === fcO.pregunta);
        if (!fcD) continue;

        const repasoOrigen = await manager.findOne(RepasoFC, {
          where: { usuario: { id: usuarioId } as any, flashcard: { id: fcO.id } as any },
        });
        if (!repasoOrigen) continue;

        const yaExisteRepaso = await manager.findOne(RepasoFC, {
          where: { usuario: { id: usuarioId } as any, flashcard: { id: fcD.id } as any },
        });
        if (yaExisteRepaso) continue;

        await manager.save(RepasoFC, manager.create(RepasoFC, {
          usuario: { id: usuarioId } as any,
          flashcard: { id: fcD.id } as any,
          estado: repasoOrigen.estado,
          aciertos: repasoOrigen.aciertos,
          fallos: repasoOrigen.fallos,
          proximoRepaso: repasoOrigen.proximoRepaso,
          factorFacilidad: repasoOrigen.factorFacilidad,
          intervalo: repasoOrigen.intervalo,
          repeticiones: repasoOrigen.repeticiones,
        } as any));
      }

      // --- Progreso de lectura de apuntes ---
      const apunteOrigen = await manager.findOne(ApunteOplora, { where: { tema: { id: temaOrigen.id } as any } });
      const apunteDestino = await manager.findOne(ApunteOplora, { where: { tema: { id: temaDestino.id } as any } });

      if (apunteOrigen && apunteDestino) {
        const progresoOrigen = await manager.findOne(ProgresoLectura, {
          where: { usuario: { id: usuarioId } as any, apunte: { id: apunteOrigen.id } as any },
        });
        if (progresoOrigen) {
          const yaExisteProgreso = await manager.findOne(ProgresoLectura, {
            where: { usuario: { id: usuarioId } as any, apunte: { id: apunteDestino.id } as any },
          });
          if (!yaExisteProgreso) {
            await manager.save(ProgresoLectura, manager.create(ProgresoLectura, {
              usuario: { id: usuarioId } as any,
              apunte: { id: apunteDestino.id } as any,
              porcentaje: progresoOrigen.porcentaje,
            } as any));
          }
        }
      }

      // --- Notas del tema y su repaso programado: pasan al tema nuevo. ⭐ Antes se copiaban las de
      // todos los usuarios al copiar la convocatoria: llegaban viejas y el repaso salía dos veces ---
      const notas = await manager.find(NotaArticulo, {
        where: { usuario: { id: usuarioId } as any, tema: { id: temaOrigen.id } as any },
        order: { actualizadoEn: 'DESC' },
      });
      if (notas.length) {
        const yaHay = await manager.findOne(NotaArticulo, {
          where: { usuario: { id: usuarioId } as any, tema: { id: temaDestino.id } as any },
          order: { actualizadoEn: 'DESC' },
        });
        if (!yaHay) {
          await manager.update(NotaArticulo, notas[0].id, { tema: { id: temaDestino.id } as any });
        } else if (new Date(notas[0].actualizadoEn) > new Date(yaHay.actualizadoEn)) {
          await manager.update(NotaArticulo, yaHay.id, { contenido: notas[0].contenido, fechaRepaso: notas[0].fechaRepaso });
        }
      }

      // --- Apuntes subidos por el usuario: se reapuntan directamente al nuevo tema ---
      await manager.update(
        ApunteUsuario,
        { usuario: { id: usuarioId } as any, tema: { id: temaOrigen.id } as any },
        { tema: { id: temaDestino.id } as any },
      );
    }

    // --- ResultadoTest ligados directamente a un tema: se reapuntan al tema equivalente ---
    for (const [origenTemaId, destinoTemaId] of Object.entries(mapaTemaId)) {
      await manager.update(
        ResultadoTest,
        { usuario: { id: usuarioId } as any, tema: { id: origenTemaId } as any },
        { tema: { id: destinoTemaId } as any },
      );
    }

    // --- ResultadoTest de tests generales (sin tema propio): re-apuntar temaId dentro de detallePreguntas ---
    const resultadosGenerales = await manager.find(ResultadoTest, {
      where: { usuario: { id: usuarioId } as any, oposicion: { id: oposicionId } as any, tema: null as any },
    });

    for (const resultado of resultadosGenerales) {
      if (!resultado.detallePreguntas?.length) continue;
      let cambiado = false;
      const nuevoDetalle = resultado.detallePreguntas.map((p) => {
        if (p.temaId && mapaTemaId[p.temaId]) {
          cambiado = true;
          return { ...p, temaId: mapaTemaId[p.temaId] };
        }
        return p;
      });
      if (cambiado) {
        await manager.update(ResultadoTest, resultado.id, { detallePreguntas: nuevoDetalle });
      }
    }
  });
}

  async actualizarTiempoDisponible(id: string, tiempoDisponible: string) {
    // ⭐ Solo los valores que ofrece el onboarding (antes se guardaba cualquier texto)
    if (!['menos_1h', '1_3h', 'mas_3h', 'variable'].includes(tiempoDisponible)) {
      throw new BadRequestException('Tiempo disponible no válido');
    }
    await this.repo.update(id, { tiempoDisponible });
    return this.findById(id);
  }

  async actualizarNivelExperiencia(usuarioId: string, oposicionId: string, nivelExperiencia: number) {
  const nivel = Number(nivelExperiencia);
  if (![1, 2, 3].includes(nivel)) throw new BadRequestException('Nivel de experiencia no válido');
  if (!oposicionId) throw new BadRequestException('Falta la oposición');
  const res = await this.usuarioOposicionRepo.update(
    { usuario: { id: usuarioId } as any, oposicion: { id: oposicionId } as any },
    { nivelExperiencia: nivel },
  );
  if (!res.affected) throw new NotFoundException('No estás apuntado a esta oposición');
  return this.findMe(usuarioId);
}

async resetearProgreso(
  usuarioId: string,
  oposicionId: string,
  conservar: {
    puntosYNivel?: boolean;
    racha?: boolean;
    flashcards?: boolean;
    lectura?: boolean;
    historialTests?: boolean;
    notas?: boolean;
    subrayados?: boolean;
    psicotecnicos?: boolean;
  },
): Promise<void> {
  if (!ES_UUID.test(String(oposicionId ?? ''))) throw new BadRequestException('Oposición no válida');
  conservar = conservar && typeof conservar === 'object' ? conservar : {};
  const uo = await this.usuarioOposicionRepo.findOne({
    where: { usuario: { id: usuarioId } as any, oposicion: { id: oposicionId } as any },
    relations: ['convocatoriaActiva'],
  });
  if (!uo) throw new NotFoundException('No estás vinculado a esta oposición');

  const convocatoriaId = uo.convocatoriaActiva?.id;
  if (!convocatoriaId) throw new BadRequestException('No tienes convocatoria activa');

  // ⭐ Todas las escrituras (puntos/nivel, racha, flashcards, lectura, tests, notas) se agrupan
  // en una única transacción: si cualquier paso falla, no se confirma ninguno y el usuario no
  // queda con el progreso parcialmente reseteado.
  await this.usuarioRepo.manager.transaction(async (manager) => {
    // --- Puntos y nivel (ahora correctamente acotados a esta oposición) ---
    if (!conservar.puntosYNivel) {
      await manager.update(UsuarioOposicion, uo.id, { puntos: 0, nivel: 1 });
    }

    // --- Racha (sigue siendo global de cuenta, se resetea igualmente si se pide) ---
    if (!conservar.racha) {
      // ⭐ También se borra el último día de racha: si no, al estudiar ese mismo día seguía en 0
      await manager.update(Usuario, usuarioId, { rachaActual: 0, ultimoDiaRacha: null as any });
      // rachaMaxima se mantiene como récord histórico, no se resetea nunca
    }

    // ⭐ Solo lo de ESTA oposición: lo de otra que tenga dormida se conserva. Una ley puede estar en
    // las dos; lo que cuelga de un artículo se queda si también entra en la otra.
    const temasDe = (cond: string) => `SELECT t.id FROM temas t JOIN convocatorias c ON c.id = t."convocatoriaId" WHERE c."oposicionId" ${cond}`;
    const OTRAS = `IN (SELECT oposicion_id FROM usuario_oposiciones WHERE usuario_id = $1 AND oposicion_id <> $2)`;
    const articulosDeOtras = sqlArticulosDeTemas(temasDe(OTRAS));
    if (conservar.subrayados === false) {
      await manager.query(`DELETE FROM subrayados_articulo WHERE "usuarioId" = $1 AND "articuloId" NOT IN (${articulosDeOtras})`, [usuarioId, oposicionId]);
      await manager.query(
        `DELETE FROM subrayados_apunte WHERE "usuarioId" = $1 AND "apunteId" IN (
           SELECT a.id FROM apuntes_oplora a WHERE a."oposicionId" = $2 OR a."temaId" IN (${temasDe('= $2')}))`,
        [usuarioId, oposicionId],
      );
    }
    if (!conservar.notas) {
      await manager.query(`DELETE FROM notas_articulo WHERE "usuarioId" = $1 AND "temaId" IN (${temasDe('= $2')})`, [usuarioId, oposicionId]);
      await manager.query(`DELETE FROM notas_articulo WHERE "usuarioId" = $1 AND "articuloId" IS NOT NULL AND "articuloId" NOT IN (${articulosDeOtras})`, [usuarioId, oposicionId]);
    }
    // Los duelos y las jornadas de la Liga no se borran, pero dejan de contar para el repaso inteligente
    if (!conservar.historialTests) await manager.update(UsuarioOposicion, uo.id, { historialDesde: new Date() });
    if (conservar.psicotecnicos === false) {
      await manager.query(
        `DELETE FROM resultados_psicotecnicos WHERE "usuarioId" = $1 AND ("oposicionId" = $2 OR "oposicionId" IS NULL)`,
        [usuarioId, oposicionId],
      );
    }

    const temas = await manager.find(Tema, { where: { convocatoria: { id: convocatoriaId } as any } });
    const temaIds = temas.map((t) => t.id);

    if (temaIds.length > 0) {
      // --- Flashcards (RepasoFC) ---
      if (!conservar.flashcards) {
        const flashcardsDeLosTemas = await manager.find(Flashcard, {
          where: { tema: { id: In(temaIds) } as any },
          select: ['id'],
        });
        const flashcardIds = flashcardsDeLosTemas.map((f) => f.id);
        if (flashcardIds.length > 0) {
          await manager.delete(RepasoFC, {
            usuario: { id: usuarioId } as any,
            flashcard: { id: In(flashcardIds) } as any,
          });
        }
      }

      // --- Progreso de lectura ---
      if (!conservar.lectura) {
        const apuntesDeLosTemas = await manager.find(ApunteOplora, {
          where: { tema: { id: In(temaIds) } as any },
          select: ['id'],
        });
        const apunteIds = apuntesDeLosTemas.map((a) => a.id);
        if (apunteIds.length > 0) {
          await manager.delete(ProgresoLectura, {
            usuario: { id: usuarioId } as any,
            apunte: { id: In(apunteIds) } as any,
          });
        }
      }

      // --- Historial de tests ---
      if (!conservar.historialTests) {
        await manager.delete(ResultadoTest, {
          usuario: { id: usuarioId } as any,
          oposicion: { id: oposicionId } as any,
        });
      }

      // --- Notas personales ---
      if (!conservar.notas) {
        await manager.delete(ApunteUsuario, {
          usuario: { id: usuarioId } as any,
          tema: { id: In(temaIds) } as any,
        });
      }
    }
  });
}

}
