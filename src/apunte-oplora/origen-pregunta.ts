/**
 * origen-pregunta.ts
 *
 * ⭐ Origen de las preguntas de las cajas [PR …] de los apuntes (oficial / Oplora).
 *
 * Solo se reconocen PATRONES EXPLÍCITOS al principio del primer párrafo de la caja:
 *   - Pregunta oficial:  "(Examen 2018)", "(Examen 2020 y 2022)", "(Exámenes 2020 y 2022)",
 *                        "(Exámenes 2019, 2021 y 2023)"
 *   - Pregunta Oplora:   "(Pregunta tipo test)"
 * En cualquier otro caso el origen es DESCONOCIDO (se devuelve null): nunca se deduce que una
 * pregunta es propia porque no lleve "(Examen AAAA)".
 *
 * Lo usan el clasificador de PDF (al subir un apunte) y el script de migración de los apuntes
 * ya guardados, para que ambos apliquen exactamente las mismas reglas.
 *
 * Campos que se añaden a la caja (BloqueDestacado) cuando el origen es inequívoco:
 *   origenPregunta: 'oficial' | 'oplora'
 *   aniosExamen:    number[]   (solo en las oficiales; años en el orden del prefijo, sin repetir)
 * Si no se identifica, la caja se guarda sin esos campos (igual que antes de este cambio).
 * No se toca el texto de la caja: el prefijo sigue formando parte del enunciado.
 */

export type OrigenPregunta = 'oficial' | 'oplora';

export interface DatosOrigenPregunta {
  origenPregunta: OrigenPregunta;
  aniosExamen?: number[];
}

/** Título interno de las cajas [PR]; no cambia (compatibilidad con los apuntes ya guardados). */
export const TITULO_CAJA_PREGUNTA = 'PREGUNTA FRECUENTE';

// "(Examen 2018)", "(Examen 2020 y 2022)", "(Exámenes 2020 y 2022)", "(Exámenes 2019, 2021 y 2023)"
const REGEX_PREFIJO_OFICIAL = /^\((?:Examen|Exámenes) (\d{4}(?:(?:, | y )\d{4})*)\)(?= |$)/;
// "(Pregunta tipo test)"
const REGEX_PREFIJO_OPLORA = /^\(Pregunta tipo test\)(?= |$)/;

const ANIO_MIN = 1980;
const ANIO_MAX = 2100;

/**
 * Devuelve el origen de una pregunta a partir del texto de su primer párrafo, o null si no
 * lleva ninguno de los prefijos reconocidos.
 */
export function detectarOrigenPregunta(primerParrafo: unknown): DatosOrigenPregunta | null {
  if (typeof primerParrafo !== 'string') return null;
  // mismos espacios que el clasificador (normalizarEspacios); no altera el texto guardado
  const texto = primerParrafo.replace(/\s+/g, ' ').trim();

  const oficial = REGEX_PREFIJO_OFICIAL.exec(texto);
  if (oficial) {
    const anios: number[] = [];
    for (const a of oficial[1].match(/\d{4}/g) ?? []) {
      const n = Number(a);
      if (n < ANIO_MIN || n > ANIO_MAX) return null; // año imposible: no se atribuye nada
      if (!anios.includes(n)) anios.push(n);
    }
    return anios.length > 0 ? { origenPregunta: 'oficial', aniosExamen: anios } : null;
  }

  if (REGEX_PREFIJO_OPLORA.test(texto)) return { origenPregunta: 'oplora' };

  return null;
}

/**
 * Texto del primer elemento de una caja (su enunciado) si es un párrafo, o null. Solo se mira el
 * primero: un "(Examen AAAA)" en mitad de la caja (por ejemplo, en una explicación) no cuenta.
 */
export function primerParrafoDeCaja(contenido: unknown): string | null {
  if (!Array.isArray(contenido) || contenido.length === 0) return null;
  const primero: any = contenido[0];
  return primero && primero.tipo === 'parrafo' && typeof primero.texto === 'string' ? primero.texto : null;
}
