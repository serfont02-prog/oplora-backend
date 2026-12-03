import { MigrationInterface, QueryRunner } from 'typeorm';

// ⭐ Cambio de oposición (dic 2026): columnas del usuario para las reglas de cambio
// (ver common/helpers/cambio-oposicion.helper.ts). IF NOT EXISTS por si synchronize ya las creó.
export class CambioOposicion1796300000000 implements MigrationInterface {
  name = 'CambioOposicion1796300000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "usuarios" ADD COLUMN IF NOT EXISTS "ultimoCambioOposicion" TIMESTAMP WITH TIME ZONE`);
    await queryRunner.query(`ALTER TABLE "usuarios" ADD COLUMN IF NOT EXISTS "cambioGratisUsado" boolean NOT NULL DEFAULT false`);
    await queryRunner.query(`ALTER TABLE "usuarios" ADD COLUMN IF NOT EXISTS "cambioOposicionDesbloqueado" boolean NOT NULL DEFAULT false`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "usuarios" DROP COLUMN IF EXISTS "cambioOposicionDesbloqueado"`);
    await queryRunner.query(`ALTER TABLE "usuarios" DROP COLUMN IF EXISTS "cambioGratisUsado"`);
    await queryRunner.query(`ALTER TABLE "usuarios" DROP COLUMN IF EXISTS "ultimoCambioOposicion"`);
  }
}
