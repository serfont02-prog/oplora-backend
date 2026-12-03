// pdf-extractor importa pdfjs (módulo ESM que Jest no carga); estas pruebas no leen PDF, solo
// usan el clasificador con líneas sintéticas, así que se sustituye por un módulo vacío.
jest.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({}), { virtual: true });

import { detectarOrigenPregunta, primerParrafoDeCaja } from './origen-pregunta';
import { clasificarDocumento, BloqueDestacado } from './pdf-classifier';
import { PaginaExtraida } from './pdf-extractor';

describe('detectarOrigenPregunta', () => {
  it.each([
    ['(Examen 2018) ¿Cuál…', [2018]],
    ['(Examen 2020 y 2022) ¿Por quién…', [2020, 2022]],
    ['(Exámenes 2020 y 2022) Según…', [2020, 2022]],
    ['(Exámenes 2019, 2021 y 2023) Según…', [2019, 2021, 2023]],
    ['(Exámenes 2020 y 2020) Repetido', [2020]],
    ['  (Examen   2018)   texto con espacios de más', [2018]],
    ['(Examen 2025)', [2025]],
  ])('oficial: %s', (texto, anios) => {
    expect(detectarOrigenPregunta(texto)).toEqual({ origenPregunta: 'oficial', aniosExamen: anios });
  });

  it.each(['(Pregunta tipo test) ¿Quién…', '(Pregunta tipo test)', ' (Pregunta  tipo test) ¿Quién…'])(
    'Oplora: %s',
    (texto) => {
      expect(detectarOrigenPregunta(texto)).toEqual({ origenPregunta: 'oplora' });
    },
  );

  it.each([
    '¿Cuál de los siguientes derechos…',                   // sin prefijo: origen desconocido, no Oplora
    'Según la Ley 39/2015 (Examen 2018) …',                // prefijo en mitad del texto
    '(Examen) ¿Cuál…',                                     // sin año
    'Examen 2018 ¿Cuál…',                                  // sin paréntesis
    '(examen 2018) ¿Cuál…',                                // minúscula: no es el formato del temario
    '(Examen 18) ¿Cuál…',                                  // año incompleto
    '(Examen 2018, reserva) ¿Cuál…',                       // variante no reconocida
    '(Examen 1850) ¿Cuál…',                                // año imposible
    '(Examen 2018)¿Cuál…',                                 // sin espacio tras el paréntesis
    '(Pregunta tipo test2) …',
    '(Pregunta) …',
    '',
  ])('sin origen: %s', (texto) => {
    expect(detectarOrigenPregunta(texto)).toBeNull();
  });

  it('valores que no son texto', () => {
    expect(detectarOrigenPregunta(undefined)).toBeNull();
    expect(detectarOrigenPregunta(null)).toBeNull();
    expect(detectarOrigenPregunta(2018)).toBeNull();
  });
});

describe('primerParrafoDeCaja', () => {
  it('solo mira el primer elemento', () => {
    expect(primerParrafoDeCaja([{ id: 1, tipo: 'parrafo', texto: 'A' }, { id: 2, tipo: 'parrafo', texto: '(Examen 2018) B' }])).toBe('A');
    expect(primerParrafoDeCaja([{ id: 1, tipo: 'lista', items: [] }])).toBeNull();
    expect(primerParrafoDeCaja([])).toBeNull();
    expect(primerParrafoDeCaja(undefined)).toBeNull();
  });
});

// ── Clasificador con líneas sintéticas (sin PDF) ──────────────────────────────────────────
function pagina(textos: string[]): PaginaExtraida[] {
  return [{
    pagina: 1, ancho: 595, alto: 842,
    lineas: textos.map((texto, i) => ({ texto, x: 72, y: 100 + i * 14, fontSize: 11, fontName: 'Arial', bold: false, pagina: 1 })),
  }];
}

function cajas(textos: string[]): BloqueDestacado[] {
  const doc = clasificarDocumento(pagina(textos), 'Prueba');
  return doc.bloques.filter((b): b is BloqueDestacado => b.tipo === 'destacado');
}

describe('clasificarDocumento · origen de las cajas [PR]', () => {
  const relleno = 'Texto normal del tema para que haya contenido antes de las cajas.';

  it('marca las oficiales con sus años y las Oplora; deja las demás sin origen', () => {
    const r = cajas([
      relleno,
      '[PR (Examen 2018) ¿Cuál es el plazo? a) Uno. b) Dos. c) Tres. d) Cuatro. Respuesta correcta (b): dos.]',
      '[PR (Exámenes 2020 y 2024) ¿Quién nombra? a) A. b) B. c) C. d) D. Respuesta correcta (a): A.]',
      '[PR (Pregunta tipo test) ¿Qué mayoría? a) A. b) B. c) C. d) D. Respuesta correcta (c): C.]',
      '[PR ¿Sin prefijo? a) A. b) B. c) C. d) D. Respuesta correcta (d): D.]',
      '[TR (Examen 2018) Una trampa que empieza igual pero no es una pregunta.]',
    ]);
    expect(r).toHaveLength(5);
    expect(r[0]).toMatchObject({ titulo: 'PREGUNTA FRECUENTE', origenPregunta: 'oficial', aniosExamen: [2018] });
    expect(r[1]).toMatchObject({ titulo: 'PREGUNTA FRECUENTE', origenPregunta: 'oficial', aniosExamen: [2020, 2024] });
    expect(r[2]).toMatchObject({ titulo: 'PREGUNTA FRECUENTE', origenPregunta: 'oplora' });
    expect(r[2]).not.toHaveProperty('aniosExamen');
    expect(r[3].titulo).toBe('PREGUNTA FRECUENTE');
    expect(r[3]).not.toHaveProperty('origenPregunta');
    expect(r[3]).not.toHaveProperty('aniosExamen');
    // otros tipos de caja: sin campos nuevos
    expect(r[4].titulo).toBe('TRAMPA DE EXAMEN');
    expect(r[4]).not.toHaveProperty('origenPregunta');
  });

  it('no altera el texto de la caja: el prefijo sigue en el enunciado', () => {
    const [c] = cajas([relleno, '[PR (Examen 2018) ¿Cuál es el plazo? a) Uno. b) Dos. c) Tres. d) Cuatro.]']);
    expect((c.contenido[0] as any).texto.startsWith('(Examen 2018) ¿Cuál es el plazo?')).toBe(true);
  });
});
