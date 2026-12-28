import { diaMadrid, sumarDiasMadrid } from '../common/helpers/dia.helper';

// ⭐ Repaso inteligente (dic 2026): repaso espaciado de las preguntas falladas o en blanco.
//  · se falla (o se deja en blanco) → vuelve al día siguiente;
//  · se acierta cuando tocaba → a los 3 días, luego a los 7 y a los 21; tras acertar la última, sale;
//  · se vuelve a fallar → empieza otra vez.
// Todo se calcula con el historial de respuestas: no hay nada más que guardar.

export const DIAS_REPASO = [1, 3, 7, 21];

export interface RespuestaHistorial {
  preguntaId: string;
  fecha: Date;
  acertada: boolean;
  enBlanco: boolean;
}

export interface PreguntaEnRepaso {
  id: string;
  etapa: number; // posición en DIAS_REPASO
  toca: string; // 'AAAA-MM-DD' (día de España)
  fallos: number;
  blancos: number;
}

/** Estado del repaso a partir de las respuestas, de la más antigua a la más reciente. */
export function calcularRepaso(historial: RespuestaHistorial[]): PreguntaEnRepaso[] {
  const enRepaso = new Map<string, PreguntaEnRepaso>();
  for (const r of historial) {
    const dia = diaMadrid(r.fecha);
    const actual = enRepaso.get(r.preguntaId);
    if (!r.acertada) {
      const p = actual ?? { id: r.preguntaId, etapa: 0, toca: '', fallos: 0, blancos: 0 };
      if (r.enBlanco) p.blancos++;
      else p.fallos++;
      p.etapa = 0;
      p.toca = sumarDiasMadrid(dia, DIAS_REPASO[0]);
      enRepaso.set(r.preguntaId, p);
      continue;
    }
    // Acertarla antes de que toque no adelanta el repaso (p. ej. dos tests el mismo día)
    if (!actual || dia < actual.toca) continue;
    if (actual.etapa + 1 >= DIAS_REPASO.length) {
      enRepaso.delete(r.preguntaId); // aprendida
    } else {
      actual.etapa++;
      actual.toca = sumarDiasMadrid(dia, DIAS_REPASO[actual.etapa]);
    }
  }
  return [...enRepaso.values()];
}

/** Orden del día: las más falladas, después las más dejadas en blanco y después las que más esperan. */
export function ordenarRepaso(preguntas: PreguntaEnRepaso[]): PreguntaEnRepaso[] {
  return [...preguntas].sort((a, b) => b.fallos - a.fallos || b.blancos - a.blancos || a.toca.localeCompare(b.toca));
}

/**
 * En simulacros y en la Liga, los blancos del final (después de la última contestada) son preguntas a
 * las que no se llegó: no cuentan como «no me la sé».
 */
export function sinBlancosFinales<T extends { enBlanco: boolean }>(respuestas: T[]): T[] {
  let fin = respuestas.length;
  while (fin > 0 && respuestas[fin - 1].enBlanco) fin--;
  return respuestas.slice(0, fin);
}
