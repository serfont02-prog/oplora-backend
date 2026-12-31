import { MigrationInterface, QueryRunner } from 'typeorm';

// ⭐ 31 dic 2026: siete niveles que premian la constancia (antes cinco, que se acababan en unos 36 tests).
// Cambia los niveles guardados en "configuracion" y vuelve a calcular el de cada usuario. Los puntos no cambian.
const NUEVOS = [
  { nivel: 1, nombre: 'Aspirante', puntosMin: 0, puntosMax: 199, badge: '🌱' },
  { nivel: 2, nombre: 'En marcha', puntosMin: 200, puntosMax: 799, badge: '🚀' },
  { nivel: 3, nombre: 'Con ritmo', puntosMin: 800, puntosMax: 2499, badge: '⚡' },
  { nivel: 4, nombre: 'Constante', puntosMin: 2500, puntosMax: 5999, badge: '🎯' },
  { nivel: 5, nombre: 'Imparable', puntosMin: 6000, puntosMax: 11999, badge: '🔥' },
  { nivel: 6, nombre: 'Élite', puntosMin: 12000, puntosMax: 24999, badge: '🏅' },
  { nivel: 7, nombre: 'Leyenda', puntosMin: 25000, puntosMax: null, badge: '🏆' },
];

const ANTERIORES = [
  { nivel: 1, nombre: 'Opositor', puntosMin: 0, puntosMax: 100, badge: '🌱' },
  { nivel: 2, nombre: 'Estudiante', puntosMin: 101, puntosMax: 300, badge: '📚' },
  { nivel: 3, nombre: 'Preparado', puntosMin: 301, puntosMax: 700, badge: '⚡' },
  { nivel: 4, nombre: 'Experto', puntosMin: 701, puntosMax: 1500, badge: '🎯' },
  { nivel: 5, nombre: 'Élite', puntosMin: 1501, puntosMax: null, badge: '🏆' },
];

async function aplicar(q: QueryRunner, niveles: typeof NUEVOS) {
  // Si la base de datos es nueva, la fila la crea el servidor al arrancar
  await q.query(`UPDATE "configuracion" SET "valor" = $1::jsonb WHERE "clave" = 'niveles_estudio'`, [JSON.stringify(niveles)]);
  await q.query(
    `UPDATE "usuario_oposiciones" uo SET "nivel" = (
       SELECT MAX((n->>'nivel')::int) FROM jsonb_array_elements($1::jsonb) n WHERE (n->>'puntosMin')::int <= GREATEST(uo."puntos", 0)
     )`,
    [JSON.stringify(niveles)],
  );
}

export class NivelesNuevos1798900000000 implements MigrationInterface {
  name = 'NivelesNuevos1798900000000';

  public async up(q: QueryRunner): Promise<void> {
    await aplicar(q, NUEVOS);
  }

  public async down(q: QueryRunner): Promise<void> {
    await aplicar(q, ANTERIORES as typeof NUEVOS);
  }
}
