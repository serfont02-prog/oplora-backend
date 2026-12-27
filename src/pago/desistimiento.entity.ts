import { Column, CreateDateColumn, Entity, Index, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import { Usuario } from '../usuario/usuario.entity';

/**
 * ⭐ Desistimientos (dic 2026): el cliente deja sin efecto una compra en los 14 días siguientes.
 * Se guarda como justificante; la devolución la hace el admin desde Stripe.
 */
@Entity('desistimientos')
export class Desistimiento {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @ManyToOne(() => Usuario, { onDelete: 'SET NULL', nullable: true })
  usuario: Usuario | null;

  @Index({ unique: true })
  @Column({ type: 'varchar', length: 255 })
  stripeId: string;

  @Column({ type: 'varchar', length: 254 })
  email: string;

  @Column({ type: 'int' })
  importeCentimos: number;

  @Column({ type: 'int' })
  devolucionCentimos: number;

  @CreateDateColumn({ type: 'timestamptz' })
  creadoEn: Date;
}
