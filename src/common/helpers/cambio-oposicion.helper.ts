import { DIAS_PRUEBA } from './acceso.helper';

/**
 * ⭐ Cambio de oposición (dic 2026). Cada usuario prepara UNA oposición. Reglas para cambiarla:
 *  1. Los primeros 5 días desde el alta (la prueba): cambios ilimitados.
 *  2. Después de la prueba: un cambio gratis, se haya cambiado o no durante la prueba.
 *  3. Después: un cambio cada 30 días desde el último cambio.
 *  4. El admin puede desbloquear un cambio a mano (se gasta al usarlo).
 * Elegir la primera oposición (registro) no cuenta como cambio. Cambiar de convocatoria dentro
 * de la misma oposición tampoco: va por otro camino y no tiene límites.
 */
export const DIAS_ENTRE_CAMBIOS_OPOSICION = 30;
const DIA = 864e5;

export type MotivoCambioOposicion = 'admin' | 'prueba' | 'gratis' | 'plazo' | 'desbloqueado' | 'espera';

export interface DatosCambioOposicion {
  rol?: string | null;
  creadoEn?: Date | string | null;
  ultimoCambioOposicion?: Date | string | null;
  cambioGratisUsado?: boolean | null;
  cambioOposicionDesbloqueado?: boolean | null;
}

export interface EstadoCambioOposicion {
  puede: boolean;
  /** Qué regla permite el cambio ahora (o 'espera' si no se puede). */
  motivo: MotivoCambioOposicion;
  /** Fin de los 5 días de cambios libres. */
  cambiosLibresHasta: Date | null;
  /** Le queda el cambio gratis de después de la prueba. */
  cambioGratisDisponible: boolean;
  /** Cuándo podrá volver a cambiar (solo si motivo = 'espera'). */
  disponibleEl: Date | null;
  /** El admin le ha desbloqueado un cambio. */
  desbloqueado: boolean;
  ultimoCambio: Date | null;
}

const fecha = (v: Date | string | null | undefined): Date | null => (v ? new Date(v) : null);

export function estadoCambioOposicion(u: DatosCambioOposicion, ahora = new Date()): EstadoCambioOposicion {
  const alta = fecha(u.creadoEn);
  const cambiosLibresHasta = alta ? new Date(alta.getTime() + DIAS_PRUEBA * DIA) : null;
  const ultimoCambio = fecha(u.ultimoCambioOposicion);
  const proximoPorPlazo = ultimoCambio ? new Date(ultimoCambio.getTime() + DIAS_ENTRE_CAMBIOS_OPOSICION * DIA) : null;
  const base = {
    cambiosLibresHasta,
    cambioGratisDisponible: !u.cambioGratisUsado,
    desbloqueado: !!u.cambioOposicionDesbloqueado,
    ultimoCambio,
  };
  const si = (motivo: MotivoCambioOposicion) => ({ ...base, puede: true, motivo, disponibleEl: null });

  if (u.rol === 'admin') return si('admin');
  if (cambiosLibresHasta && ahora < cambiosLibresHasta) return si('prueba');
  if (!u.cambioGratisUsado) return si('gratis');
  if (!proximoPorPlazo || ahora >= proximoPorPlazo) return si('plazo');
  if (u.cambioOposicionDesbloqueado) return si('desbloqueado');
  return { ...base, puede: false, motivo: 'espera', disponibleEl: proximoPorPlazo };
}

/** Columnas del usuario que hay que guardar al hacer un cambio con ese motivo. */
export function consumoCambioOposicion(motivo: MotivoCambioOposicion, ahora = new Date()) {
  const cambios: Record<string, any> = { ultimoCambioOposicion: ahora };
  if (motivo === 'gratis') cambios.cambioGratisUsado = true;
  if (motivo === 'desbloqueado') cambios.cambioOposicionDesbloqueado = false;
  return cambios;
}
