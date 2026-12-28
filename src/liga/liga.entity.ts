import { Entity, PrimaryGeneratedColumn, Column, ManyToOne, CreateDateColumn, Unique } from 'typeorm';
import { Convocatoria } from '../convocatoria/convocatoria.entity';
import { Oposicion } from '../oposicion/oposicion.entity';
import { EstadoLiga, LIGA_POR_DEFECTO } from './liga.constants';

/**
 * ⭐ Cada fila es UNA TEMPORADA de la Liga Oplora de una oposición (dic 2026).
 * La temporada termina con el examen y la siguiente empieza el día 1 que deje al menos
 * dos semanas de descanso. Las terminadas se conservan (clasificaciones, copas).
 */
@Entity('ligas')
@Unique(['oposicion', 'temporada'])
export class Liga {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @ManyToOne(() => Oposicion, { onDelete: 'CASCADE', nullable: true })
  oposicion: Oposicion;

  // 1, 2, 3… dentro de la oposición
  @Column({ type: 'int', default: 1 })
  temporada: number;

  // Convocatoria de la que salen el temario y la penalización; se revisa cada lunes.
  // Si se borra la convocatoria, la liga sigue.
  @ManyToOne(() => Convocatoria, { onDelete: 'SET NULL', nullable: true })
  convocatoria: Convocatoria | null;

  // Primer día de la temporada (00:00 en Madrid). Sin fecha: desde que se creó.
  @Column({ type: 'timestamptz', nullable: true })
  iniciaEn: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  cerradaEn: Date | null;

  @Column({ type: 'enum', enum: EstadoLiga, default: EstadoLiga.ACTIVA })
  estado: EstadoLiga;

  @Column({ type: 'int', default: LIGA_POR_DEFECTO.porcentajeAscenso })
  porcentajeAscenso: number;

  @Column({ type: 'int', default: LIGA_POR_DEFECTO.bonusParticipacion })
  bonusParticipacion: number;

  // Horas en hora de Madrid, formato 'HH:mm'
  @Column({ type: 'varchar', length: 5, default: LIGA_POR_DEFECTO.horaAviso })
  horaAviso: string; // lunes

  @Column({ type: 'varchar', length: 5, default: LIGA_POR_DEFECTO.horaApertura })
  horaApertura: string; // viernes

  @Column({ type: 'varchar', length: 5, default: LIGA_POR_DEFECTO.horaUltimaLlamada })
  horaUltimaLlamada: string; // domingo

  @Column({ type: 'varchar', length: 5, default: LIGA_POR_DEFECTO.horaCierre })
  horaCierre: string; // domingo

  // Último mes cerrado (clasificación mensual, ascensos y copas) — fase B
  @Column({ type: 'varchar', length: 7, nullable: true })
  ultimoMesCerrado: string | null;

  @CreateDateColumn()
  creadoEn: Date;
}
