import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AvisoError, ESTADOS_AVISO, EstadoAviso, MOTIVOS_AVISO, MotivoAviso } from './aviso-error.entity';
import { inicioDiaMadrid } from '../common/helpers/dia.helper';
import { citasDeArticulos } from '../common/helpers/cita.helper';

const ES_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_AVISOS_DIA = 40;
const MAX_ELEMENTOS = 200;

export type TipoAviso = 'pregunta' | 'flashcard';
const columnaDe = (tipo: TipoAviso) => (tipo === 'pregunta' ? '"preguntaId"' : '"flashcardId"');

@Injectable()
export class AvisoErrorService {
  constructor(@InjectRepository(AvisoError) private readonly repo: Repository<AvisoError>) {}

  private validarTipo(tipo: any): TipoAviso {
    if (tipo !== 'pregunta' && tipo !== 'flashcard') throw new BadRequestException('Tipo no válido');
    return tipo;
  }

  /** Un aviso por usuario y pregunta mientras esté pendiente: si vuelve a avisar, se actualiza. */
  async crear(usuarioId: string, body: any): Promise<{ ok: true }> {
    const tipo = this.validarTipo(body?.tipo);
    const id = String(body?.id ?? '');
    if (!ES_UUID.test(id)) throw new BadRequestException('Contenido no válido');
    const motivo = body?.motivo as MotivoAviso;
    if (!MOTIVOS_AVISO.includes(motivo)) throw new BadRequestException('Elige qué le pasa');
    const comentario = typeof body?.comentario === 'string' ? body.comentario.trim().slice(0, 1000) || null : null;
    if (motivo === 'otro' && !comentario) throw new BadRequestException('Cuéntanos qué le pasa');

    await this.repo.manager.transaction(async (m) => {
      await m.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`avisoerror:${usuarioId}`]);
      const tabla = tipo === 'pregunta' ? 'preguntas_test' : 'flashcards';
      if (!(await m.query(`SELECT 1 FROM ${tabla} WHERE id = $1`, [id])).length) {
        throw new NotFoundException('Ese contenido ya no existe');
      }
      const [previo] = await m.query(
        `SELECT id FROM avisos_error WHERE "usuarioId" = $1 AND ${columnaDe(tipo)} = $2 AND estado = 'pendiente' LIMIT 1`,
        [usuarioId, id],
      );
      if (previo) {
        await m.update(AvisoError, previo.id, { motivo, comentario });
        return;
      }
      const [{ n }] = await m.query(
        `SELECT COUNT(*)::int AS n FROM avisos_error WHERE "usuarioId" = $1 AND "creadoEn" >= $2`,
        [usuarioId, inicioDiaMadrid()],
      );
      if (n >= MAX_AVISOS_DIA) throw new BadRequestException('Has enviado muchos avisos hoy. Sigue mañana, por favor.');
      await m.save(AvisoError, m.create(AvisoError, {
        usuario: { id: usuarioId } as any,
        [tipo]: { id },
        motivo,
        comentario,
      } as any));
    });
    return { ok: true };
  }

  /** Cuántas preguntas y flashcards tienen avisos pendientes (número del menú del admin). */
  async contarPendientes(): Promise<{ total: number }> {
    const [{ n }] = await this.repo.query(
      `SELECT COUNT(DISTINCT COALESCE("preguntaId", "flashcardId"))::int AS n FROM avisos_error WHERE estado = 'pendiente'`,
    );
    return { total: n };
  }

  /** Avisos agrupados por pregunta o flashcard: primero lo que más usuarios han señalado. */
  async listar(estadoPedido?: string) {
    const estado: EstadoAviso = ESTADOS_AVISO.includes(estadoPedido as EstadoAviso) ? (estadoPedido as EstadoAviso) : 'pendiente';
    const grupos: any[] = await this.repo.query(
      `SELECT CASE WHEN a."preguntaId" IS NOT NULL THEN 'pregunta' ELSE 'flashcard' END AS tipo,
              COALESCE(a."preguntaId", a."flashcardId") AS id,
              COUNT(*)::int AS total,
              MAX(COALESCE(a."resueltoEn", a."creadoEn")) AS ultimo,
              json_agg(json_build_object('motivo', a.motivo, 'comentario', a.comentario, 'creadoEn', a."creadoEn",
                                         'quien', COALESCE(NULLIF(u.nick, ''), u.nombre)) ORDER BY a."creadoEn" DESC) AS avisos
         FROM avisos_error a JOIN usuarios u ON u.id = a."usuarioId"
        WHERE a.estado = $1
        GROUP BY 1, 2
        ORDER BY ${estado === 'pendiente' ? 'total DESC, ' : ''}ultimo DESC
        LIMIT ${MAX_ELEMENTOS}`,
      [estado],
    );
    const ids = (t: TipoAviso) => grupos.filter((g) => g.tipo === t).map((g) => g.id);
    const [preguntas, flashcards] = await Promise.all([
      this.repo.query(
        `SELECT p.id, p.enunciado, p.opciones, p.correcta, p.explicacion, p.activa, p.estado, p.origen,
                (SELECT pa."articuloId" FROM (${this.sqlArticulosDePregunta()}) pa WHERE pa."preguntaId" = p.id LIMIT 1) AS "articuloId"
           FROM preguntas_test p WHERE p.id = ANY($1)`,
        [ids('pregunta')],
      ),
      this.repo.query(
        `SELECT f.id, f.tipo AS "tipoFC", f.pregunta, f.respuesta, f.explicacion, f.activa, f.estado, f.referencia, f."articuloId"
           FROM flashcards f WHERE f.id = ANY($1)`,
        [ids('flashcard')],
      ),
    ]);
    const contenido = new Map<string, any>([...preguntas, ...flashcards].map((x: any) => [x.id, x]));
    const citas = await citasDeArticulos(this.repo.manager, [...contenido.values()].map((c) => c.articuloId));
    return grupos
      .filter((g) => contenido.has(g.id))
      .map((g) => {
        const c = contenido.get(g.id);
        return { ...g, contenido: { ...c, cita: c.referencia || citas.get(c.articuloId) || null } };
      });
  }

  private sqlArticulosDePregunta(): string {
    const rel = this.repo.manager.connection
      .getMetadata('PreguntaTest')
      .relations.find((r) => r.propertyName === 'articulos')!.junctionEntityMetadata!;
    const [propia, inversa] = [rel.ownerColumns[0].databaseName, rel.inverseColumns[0].databaseName];
    return `SELECT "${propia}" AS "preguntaId", "${inversa}" AS "articuloId" FROM "${rel.tableName}"`;
  }

  /** Cierra todos los avisos pendientes de una pregunta o flashcard. */
  async resolver(tipoPedido: any, id: string, estado: any): Promise<{ resueltos: number }> {
    const tipo = this.validarTipo(tipoPedido);
    if (!ES_UUID.test(String(id))) throw new BadRequestException('Contenido no válido');
    if (estado !== 'corregido' && estado !== 'descartado') throw new BadRequestException('Estado no válido');
    const r = await this.repo
      .createQueryBuilder()
      .update()
      .set({ estado, resueltoEn: new Date() })
      .where(`${columnaDe(tipo)} = :id AND estado = 'pendiente'`, { id })
      .execute();
    return { resueltos: r.affected ?? 0 };
  }
}
