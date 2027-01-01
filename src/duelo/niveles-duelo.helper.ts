import { EntityManager } from 'typeorm';

/**
 * ⭐ Pone a cada persona de un duelo de flashcards o psicotécnicos su nivel en esa oposición (el que
 * decide qué OPLO se ve). Antes solo lo llevaban los duelos de test y en los demás salía siempre el nivel 1.
 */
export async function ponerNiveles(m: EntityManager, retos: { oposicion?: any; retador?: any; retado?: any }[]): Promise<void> {
  const pares = retos.flatMap((r) => [r.retador?.id, r.retado?.id].filter(Boolean).map((u) => [u, r.oposicion?.id])).filter(([, o]) => o);
  if (!pares.length) return;
  const filas: { u: string; o: string; nivel: number }[] = await m.query(
    `SELECT usuario_id AS u, oposicion_id AS o, nivel FROM usuario_oposiciones
      WHERE (usuario_id, oposicion_id) IN (SELECT * FROM unnest($1::uuid[], $2::uuid[]))`,
    [pares.map((p) => p[0]), pares.map((p) => p[1])],
  );
  const niveles = new Map(filas.map((f) => [`${f.u}:${f.o}`, f.nivel]));
  for (const r of retos) {
    // Copia: la misma persona puede aparecer en duelos de oposiciones distintas
    for (const quien of ['retador', 'retado'] as const) {
      if (r[quien]?.id) r[quien] = { ...r[quien], nivel: niveles.get(`${r[quien].id}:${r.oposicion?.id}`) ?? 1 };
    }
  }
}
