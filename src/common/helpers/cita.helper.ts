import { EntityManager } from 'typeorm';

/**
 * ⭐ Cita completa de cada artículo: «Art. 66 CE» (siglas de la ley o, si no tiene, su nombre).
 * Antes los tests enseñaban solo «Art. 66», sin decir de qué ley.
 */
export async function citasDeArticulos(m: EntityManager, ids: (string | null | undefined)[]): Promise<Map<string, string>> {
  const unicos = [...new Set(ids.filter((x): x is string => !!x))];
  if (!unicos.length) return new Map();
  const filas: { id: string; numero: string; ley: string | null }[] = await m.query(
    `SELECT a.id, a.numero, COALESCE(NULLIF(trim(le.siglas), ''), le.nombre) AS ley
       FROM articulos a
       LEFT JOIN capitulos c ON c.id = a."capituloId"
       LEFT JOIN secciones s ON s.id = a."seccionId"
       LEFT JOIN capitulos cs ON cs.id = s."capituloId"
       LEFT JOIN titulos t ON t.id = COALESCE(a."tituloRefId", c."tituloRefId", cs."tituloRefId")
       LEFT JOIN libros lb ON lb.id = t."libroId"
       LEFT JOIN versiones_ley v ON v.id = COALESCE(t."versionLeyId", lb."versionLeyId")
       LEFT JOIN leyes le ON le.id = v."leyId"
      WHERE a.id = ANY($1)`,
    [unicos],
  );
  // Las disposiciones («DA 1.ª», «Disposición…») no llevan «Art.» delante
  return new Map(filas.map((f) => [f.id, `${/^\d/.test(f.numero) ? 'Art. ' : ''}${f.numero}${f.ley ? ` ${f.ley}` : ''}`]));
}
