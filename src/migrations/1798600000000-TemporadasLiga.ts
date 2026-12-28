import { MigrationInterface, QueryRunner } from 'typeorm';

// ⭐ Liga por temporadas (dic 2026): la liga pasa a ser de la oposición y cada fila es una temporada.
//  · se rellena la oposición a partir de la convocatoria y se numeran las temporadas;
//  · si una oposición tenía varias ligas, solo queda abierta la última;
//  · borrar una convocatoria ya no borra la liga.
export class TemporadasLiga1798600000000 implements MigrationInterface {
  name = 'TemporadasLiga1798600000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "ligas" ADD COLUMN IF NOT EXISTS "oposicionId" uuid`);
    await q.query(`ALTER TABLE "ligas" ADD COLUMN IF NOT EXISTS "temporada" integer NOT NULL DEFAULT 1`);
    await q.query(`ALTER TABLE "ligas" ADD COLUMN IF NOT EXISTS "iniciaEn" TIMESTAMP WITH TIME ZONE`);
    await q.query(`ALTER TABLE "ligas" ADD COLUMN IF NOT EXISTS "cerradaEn" TIMESTAMP WITH TIME ZONE`);

    await q.query(
      `UPDATE "ligas" l SET "oposicionId" = c."oposicionId" FROM "convocatorias" c WHERE c.id = l."convocatoriaId"`);
    await q.query(
      `UPDATE "ligas" l SET "temporada" = x.n
         FROM (SELECT l2.id, ROW_NUMBER() OVER (PARTITION BY l2."oposicionId" ORDER BY c.anyo, l2."creadoEn", l2.id) AS n
                 FROM "ligas" l2 JOIN "convocatorias" c ON c.id = l2."convocatoriaId") x
        WHERE x.id = l.id`);
    await q.query(
      `UPDATE "ligas" l SET "estado" = 'cerrada', "cerradaEn" = now()
        WHERE l."estado" <> 'cerrada'
          AND EXISTS (SELECT 1 FROM "ligas" m WHERE m."oposicionId" = l."oposicionId" AND m."temporada" > l."temporada")`);

    await q.query(`ALTER TABLE "ligas" DROP CONSTRAINT IF EXISTS "FK_648b8f3eb6454226d4f2da0ff06"`);
    await q.query(`ALTER TABLE "ligas" DROP CONSTRAINT IF EXISTS "UQ_648b8f3eb6454226d4f2da0ff06"`);
    await q.query(`ALTER TABLE "ligas" ALTER COLUMN "convocatoriaId" DROP NOT NULL`);
    await q.query(
      `ALTER TABLE "ligas" ADD CONSTRAINT "FK_648b8f3eb6454226d4f2da0ff06"
        FOREIGN KEY ("convocatoriaId") REFERENCES "convocatorias"("id") ON DELETE SET NULL ON UPDATE NO ACTION`);
    await q.query(
      `ALTER TABLE "ligas" ADD CONSTRAINT "FK_ffad3f5d016fe2da47e1a62d684"
        FOREIGN KEY ("oposicionId") REFERENCES "oposiciones"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
    await q.query(
      `ALTER TABLE "ligas" ADD CONSTRAINT "UQ_7951e052237cbc25be3f0d1b2a0" UNIQUE ("oposicionId", "temporada")`);
  }

  // Al volver atrás solo cabe una liga por convocatoria: si hay varias temporadas de la misma,
  // las antiguas se quedan sin convocatoria y hay que decidir qué hacer con ellas a mano.
  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "ligas" DROP CONSTRAINT IF EXISTS "UQ_7951e052237cbc25be3f0d1b2a0"`);
    await q.query(`ALTER TABLE "ligas" DROP CONSTRAINT IF EXISTS "FK_ffad3f5d016fe2da47e1a62d684"`);
    await q.query(`ALTER TABLE "ligas" DROP CONSTRAINT IF EXISTS "FK_648b8f3eb6454226d4f2da0ff06"`);
    await q.query(
      `ALTER TABLE "ligas" ADD CONSTRAINT "FK_648b8f3eb6454226d4f2da0ff06"
        FOREIGN KEY ("convocatoriaId") REFERENCES "convocatorias"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
    await q.query(
      `UPDATE "ligas" l SET "convocatoriaId" = NULL
        WHERE EXISTS (SELECT 1 FROM "ligas" m WHERE m."convocatoriaId" = l."convocatoriaId" AND m."temporada" > l."temporada")`);
    await q.query(`ALTER TABLE "ligas" ADD CONSTRAINT "UQ_648b8f3eb6454226d4f2da0ff06" UNIQUE ("convocatoriaId")`);
    await q.query(`ALTER TABLE "ligas" DROP COLUMN IF EXISTS "cerradaEn"`);
    await q.query(`ALTER TABLE "ligas" DROP COLUMN IF EXISTS "iniciaEn"`);
    await q.query(`ALTER TABLE "ligas" DROP COLUMN IF EXISTS "temporada"`);
    await q.query(`ALTER TABLE "ligas" DROP COLUMN IF EXISTS "oposicionId"`);
  }
}
