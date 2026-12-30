import { BadRequestException } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import type { TipoDuelo } from './inicio-duelo.service';

// ⭐ Topes de duelos (dic 2026). Cuentan juntos los de test, flashcards y psicotécnicos.
export const MAX_DUELOS_MISMA_PERSONA = 5; // pendientes a la vez contra la misma persona
export const MAX_DUELOS_DIA = 20; // nuevos en 24 h

/** Lanza 400 si ya tiene demasiados duelos pendientes con esa persona o ha creado muchos hoy. */
export async function exigirCupoDuelos(m: EntityManager, retadorId: string, retadoId: string): Promise<void> {
  const [f] = await m.query(
    `WITH d AS (
       SELECT p."usuarioId" AS retado, r.estado::text AS estado, r."fechaFin" AS fin, r."creadoEn" AS creado
         FROM retos r JOIN participaciones_reto p ON p."retoId" = r.id AND p."usuarioId" <> $1
        WHERE r."creadorId" = $1 AND r.tipo::text = 'usuario'
       UNION ALL
       SELECT "retadoId", estado::text, "fechaFin", "creadoEn" FROM retos_fc WHERE "retadorId" = $1 AND tipo::text = 'duelo'
       UNION ALL
       SELECT "retadoId", estado::text, "fechaFin", "creadoEn" FROM retos_psicotecnicos WHERE "retadorId" = $1)
     SELECT COUNT(*) FILTER (WHERE retado = $2 AND estado IN ('activo', 'pendiente') AND (fin IS NULL OR fin > now()))::int AS persona,
            COUNT(*) FILTER (WHERE creado > now() - interval '24 hours')::int AS dia
       FROM d`,
    [retadorId, retadoId],
  );
  if (f.persona >= MAX_DUELOS_MISMA_PERSONA) {
    throw new BadRequestException(`Ya tienes ${MAX_DUELOS_MISMA_PERSONA} duelos pendientes con esta persona. Espera a que se jueguen.`);
  }
  if (f.dia >= MAX_DUELOS_DIA) {
    throw new BadRequestException(`Has lanzado ${MAX_DUELOS_DIA} duelos hoy. Mañana podrás lanzar más.`);
  }
}

/** Un duelo que alguien ya ha empezado no se cancela: quien iba perdiendo podía borrarlo. */
export async function exigirDueloSinEmpezar(m: EntityManager, tipo: TipoDuelo, retoId: string): Promise<void> {
  const [f] = await m.query(`SELECT 1 FROM inicios_duelo WHERE tipo = $1 AND "retoId" = $2 LIMIT 1`, [tipo, retoId]);
  if (f) throw new BadRequestException('Este duelo ya ha empezado y no se puede cancelar. Si no se juega, caduca solo.');
}

/** El aviso de un duelo cancelado deja de tener sentido si aún no se ha leído. */
export async function quitarAvisoDuelo(m: EntityManager, ruta: string): Promise<void> {
  await m.query(`DELETE FROM notificaciones WHERE "urlAccion" = $1 AND leida = false`, [ruta]);
}

/**
 * Preguntas de test que el usuario está jugando ahora mismo en la Liga o en un duelo. No se sirven en
 * Practicar mientras tanto, porque allí van con su solución.
 */
export async function preguntasEnJuego(m: EntityManager, usuarioId: string): Promise<Set<string>> {
  const filas: { id: string }[] = await m.query(
    `SELECT d.v->>'id' AS id FROM resultados_jornada rj
       JOIN jornadas_liga j ON j.id = rj."jornadaId" AND j.estado::text = 'abierta'
       CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(j.preguntas) = 'array' THEN j.preguntas ELSE '[]'::jsonb END) d(v)
      WHERE rj."usuarioId" = $1 AND rj."enviadoEn" IS NULL
     UNION
     SELECT d.v->>'id' FROM inicios_duelo i
       JOIN retos r ON r.id = i."retoId" AND r.estado::text = 'activo'
       JOIN participaciones_reto p ON p."retoId" = r.id AND p."usuarioId" = $1 AND p.completado = false
       CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.preguntas) = 'array' THEN r.preguntas ELSE '[]'::jsonb END) d(v)
      WHERE i.tipo = 'test' AND i."usuarioId" = $1 AND i."iniciadoEn" > now() - interval '3 hours'`,
    [usuarioId],
  );
  return new Set(filas.map((f) => f.id));
}
