import { MigrationInterface, QueryRunner } from 'typeorm';

// ⭐ Dic 2026:
//  1. Tabla de avisos de error (preguntas y flashcards).
//  2. Repasos de flashcards ya guardados, con las reglas nuevas (calendario-fc.helper.ts). No se quita
//     ninguna «dominada» ni se cambia ninguna fecha de repaso.
export class AvisosErrorYRepasosFC1798700000000 implements MigrationInterface {
  name = 'AvisosErrorYRepasosFC1798700000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE "avisos_error" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "motivo" character varying(20) NOT NULL,
      "comentario" text,
      "estado" character varying(12) NOT NULL DEFAULT 'pendiente',
      "creadoEn" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      "resueltoEn" TIMESTAMP WITH TIME ZONE,
      "usuarioId" uuid NOT NULL,
      "preguntaId" uuid,
      "flashcardId" uuid,
      CONSTRAINT "PK_avisos_error" PRIMARY KEY ("id"))`);
    await q.query(`CREATE INDEX "IDX_50141ada8a7b49c864ef381d57" ON "avisos_error" ("estado", "creadoEn")`);
    await q.query(`ALTER TABLE "avisos_error" ADD CONSTRAINT "FK_7084065461c3ceca41595f49cea" FOREIGN KEY ("usuarioId") REFERENCES "usuarios"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
    await q.query(`ALTER TABLE "avisos_error" ADD CONSTRAINT "FK_00d1afd4034d950737b3d0c3675" FOREIGN KEY ("preguntaId") REFERENCES "preguntas_test"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
    await q.query(`ALTER TABLE "avisos_error" ADD CONSTRAINT "FK_68976f8250e561c099765f8430a" FOREIGN KEY ("flashcardId") REFERENCES "flashcards"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);

    // Con aciertos seguidos: 3 o más, dominada; 1 o 2, dudosa (antes podían quedar «no dominadas»)
    await q.query(`UPDATE "repasos_fc" SET "estado" = 'dominada' WHERE "ultimaVista" IS NOT NULL AND "repeticiones" >= 3 AND "intervalo" >= 7`);
    await q.query(`UPDATE "repasos_fc" SET "estado" = 'dudosa' WHERE "ultimaVista" IS NOT NULL AND "repeticiones" >= 1 AND "estado" = 'no_dominada'`);
    // «Bien» y los fallos bajaban la facilidad para siempre
    await q.query(`UPDATE "repasos_fc" SET "factorFacilidad" = 2.2 WHERE "factorFacilidad" < 2.2`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE "avisos_error"`);
  }
}
