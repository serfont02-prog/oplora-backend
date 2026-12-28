import { Column, CreateDateColumn, Entity, Index, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import { Usuario } from '../usuario/usuario.entity';
import { PreguntaTest } from '../test/pregunta-test.entity';
import { Flashcard } from '../flashcard/flashcard.entity';

export const MOTIVOS_AVISO = ['respuesta', 'desactualizada', 'redaccion', 'fuera_temario', 'otro'] as const;
export type MotivoAviso = (typeof MOTIVOS_AVISO)[number];
export const ESTADOS_AVISO = ['pendiente', 'corregido', 'descartado'] as const;
export type EstadoAviso = (typeof ESTADOS_AVISO)[number];

// ⭐ Avisos de error de los usuarios en preguntas de test y flashcards (dic 2026).
// Cada fila apunta a una pregunta O a una flashcard; si se borra, sus avisos se van con ella.
@Index(['estado', 'creadoEn'])
@Entity('avisos_error')
export class AvisoError {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @ManyToOne(() => Usuario, { onDelete: 'CASCADE', nullable: false })
  usuario: Usuario;

  @ManyToOne(() => PreguntaTest, { onDelete: 'CASCADE', nullable: true })
  pregunta: PreguntaTest | null;

  @ManyToOne(() => Flashcard, { onDelete: 'CASCADE', nullable: true })
  flashcard: Flashcard | null;

  @Column({ type: 'varchar', length: 20 })
  motivo: MotivoAviso;

  @Column({ type: 'text', nullable: true })
  comentario: string | null;

  @Column({ type: 'varchar', length: 12, default: 'pendiente' })
  estado: EstadoAviso;

  @CreateDateColumn({ type: 'timestamptz' })
  creadoEn: Date;

  @Column({ type: 'timestamptz', nullable: true })
  resueltoEn: Date | null;
}
