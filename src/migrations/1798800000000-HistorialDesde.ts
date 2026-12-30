import { MigrationInterface, QueryRunner } from 'typeorm';

// ⭐ 29 dic 2026: al reiniciar el progreso, el repaso inteligente seguía contando los duelos y las
// jornadas de la Liga de antes. Se guarda cuándo se reinició.
export class HistorialDesde1798800000000 implements MigrationInterface {
  name = 'HistorialDesde1798800000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "usuario_oposiciones" ADD "historialDesde" TIMESTAMP WITH TIME ZONE`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "usuario_oposiciones" DROP COLUMN "historialDesde"`);
  }
}
