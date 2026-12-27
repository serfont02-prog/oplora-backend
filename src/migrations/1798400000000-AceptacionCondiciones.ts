import { MigrationInterface, QueryRunner } from 'typeorm';

// ⭐ Aceptación de las condiciones y la privacidad al registrarse (dic 2026): cuándo y qué versión.
// Los usuarios que ya existían quedan con las columnas vacías.
export class AceptacionCondiciones1798400000000 implements MigrationInterface {
  name = 'AceptacionCondiciones1798400000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "usuarios" ADD COLUMN IF NOT EXISTS "condicionesAceptadasEn" TIMESTAMP WITH TIME ZONE`);
    await queryRunner.query(`ALTER TABLE "usuarios" ADD COLUMN IF NOT EXISTS "versionCondiciones" character varying(20)`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "usuarios" DROP COLUMN IF EXISTS "versionCondiciones"`);
    await queryRunner.query(`ALTER TABLE "usuarios" DROP COLUMN IF EXISTS "condicionesAceptadasEn"`);
  }
}
