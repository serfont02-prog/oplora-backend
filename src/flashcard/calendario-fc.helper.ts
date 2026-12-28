import { EstadoFC } from './repaso-fc.entity';

// ⭐ Calendario de las flashcards (dic 2026). Reglas:
//  · cada acierto en su día aleja la tarjeta: «Bien» 1 → 3 → 7 días, «Fácil» 3 → 7 → 14, y después
//    según lo fácil que resulte (hasta un año);
//  · «Nada», «Difícil» o fallar un verdadero/falso → vuelve mañana y se empieza de nuevo;
//  · DOMINADA: varios aciertos seguidos en días distintos, cuando el siguiente repaso ya está a una
//    semana o más. Un fallo la baja, pero se recupera igual que la primera vez.
// Antes «Bien» bajaba la facilidad cada vez y una tarjeta fallada una vez no volvía a ser dominada.

export const CALIFICACIONES = [0, 1, 2, 3, 4, 5] as const;
const PASOS_BIEN = [1, 3, 7];
const PASOS_FACIL = [3, 7, 14];
const DIAS_DOMINADA = 7;
const MAX_DIAS = 365;
const CAMBIO_FACILIDAD = [-0.2, -0.2, -0.15, 0, 0, 0.1];

export interface FichaFC {
  repeticiones: number;
  intervalo: number;
  factorFacilidad: number;
}

export function siguienteRepaso(calificacion: number, f: FichaFC): FichaFC & { estado: EstadoFC } {
  const cal = Math.max(0, Math.min(5, Math.round(calificacion)));
  const factorFacilidad = Math.round(Math.max(1.3, Math.min(3, (f.factorFacilidad || 2.5) + CAMBIO_FACILIDAD[cal])) * 100) / 100;

  if (cal < 3) {
    return { repeticiones: 0, intervalo: 1, factorFacilidad, estado: cal === 2 ? EstadoFC.DUDOSA : EstadoFC.NO_DOMINADA };
  }

  const facil = cal === 5;
  const n = f.repeticiones;
  let intervalo: number;
  if (n === 0) {
    intervalo = (facil ? PASOS_FACIL : PASOS_BIEN)[0];
  } else if (n < PASOS_BIEN.length) {
    intervalo = Math.max((facil ? PASOS_FACIL : PASOS_BIEN)[n], f.intervalo + 1);
  } else {
    const bien = Math.max(f.intervalo + 1, Math.round(f.intervalo * factorFacilidad));
    intervalo = facil ? Math.round(bien * 1.3) : bien;
  }
  intervalo = Math.min(intervalo, MAX_DIAS);
  const repeticiones = n + 1;
  return {
    repeticiones,
    intervalo,
    factorFacilidad,
    estado: repeticiones >= 2 && intervalo >= DIAS_DOMINADA ? EstadoFC.DOMINADA : EstadoFC.DUDOSA,
  };
}

/** Días hasta el próximo repaso con cada respuesta posible (lo que enseñan los botones). */
export type PlazosFC = Record<number, number>;

export function plazosDe(
  repaso: (FichaFC & { ultimaVista?: Date | null; proximoRepaso?: Date | null }) | null | undefined,
  ahora: Date,
  diasHasta: (d: Date) => number,
): PlazosFC {
  const ficha: FichaFC = repaso ?? { repeticiones: 0, intervalo: 0, factorFacilidad: 2.5 };
  // Si aún no tocaba, acertarla es practicar: se queda en el día que tenía
  const aunNoToca = !!repaso?.ultimaVista && !!repaso.proximoRepaso && new Date(repaso.proximoRepaso).getTime() > ahora.getTime();
  const plazos: PlazosFC = {};
  for (const c of CALIFICACIONES) {
    plazos[c] = aunNoToca && c >= 3 ? diasHasta(new Date(repaso!.proximoRepaso!)) : siguienteRepaso(c, ficha).intervalo;
  }
  return plazos;
}
