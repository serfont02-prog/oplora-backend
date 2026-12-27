import { MigrationInterface, QueryRunner } from 'typeorm';

// ⭐ Registro y desistimiento (dic 2026):
//  · verificación del email (token y caducidad); las cuentas que ya existían quedan verificadas;
//  · fuera el DNI: no se usaba y no hay que guardar datos que no hacen falta;
//  · pagos: desde cuándo cuenta cada uno y si se ha desistido; tabla de desistimientos.
export class RegistroYDesistimiento1798500000000 implements MigrationInterface {
  name = 'RegistroYDesistimiento1798500000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "usuarios" ADD COLUMN IF NOT EXISTS "verificacionEmailToken" character varying`);
    await q.query(`ALTER TABLE "usuarios" ADD COLUMN IF NOT EXISTS "verificacionEmailExpira" TIMESTAMP WITH TIME ZONE`);
    await q.query(`UPDATE "usuarios" SET "emailVerificado" = true`);
    await q.query(`ALTER TABLE "usuarios" DROP COLUMN IF EXISTS "dni"`);

    await q.query(`ALTER TABLE "pagos" ADD COLUMN IF NOT EXISTS "accesoDesde" TIMESTAMP WITH TIME ZONE`);
    await q.query(`ALTER TABLE "pagos" ADD COLUMN IF NOT EXISTS "desistidoEn" TIMESTAMP WITH TIME ZONE`);

    await q.query(`CREATE TABLE IF NOT EXISTS "desistimientos" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "stripeId" character varying(255) NOT NULL,
      "email" character varying(254) NOT NULL,
      "importeCentimos" integer NOT NULL,
      "devolucionCentimos" integer NOT NULL,
      "creadoEn" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      "usuarioId" uuid,
      CONSTRAINT "PK_desistimientos" PRIMARY KEY ("id"),
      CONSTRAINT "FK_05a2202dea5c4371df6c9232af5" FOREIGN KEY ("usuarioId") REFERENCES "usuarios"("id") ON DELETE SET NULL)`);
    await q.query(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_dbc5873709f53defcfcd743141" ON "desistimientos" ("stripeId")`);
    await q.query(`CREATE INDEX IF NOT EXISTS "IDX_05a2202dea5c4371df6c9232af" ON "desistimientos" ("usuarioId")`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "desistimientos"`);
    await q.query(`ALTER TABLE "pagos" DROP COLUMN IF EXISTS "desistidoEn"`);
    await q.query(`ALTER TABLE "pagos" DROP COLUMN IF EXISTS "accesoDesde"`);
    await q.query(`ALTER TABLE "usuarios" ADD COLUMN IF NOT EXISTS "dni" character varying`);
    await q.query(`ALTER TABLE "usuarios" DROP COLUMN IF EXISTS "verificacionEmailExpira"`);
    await q.query(`ALTER TABLE "usuarios" DROP COLUMN IF EXISTS "verificacionEmailToken"`);
  }
}
