// Pruebas del planificador de la migración, sin base de datos.
// Ejecutar: npx jest --rootDir . scripts/migrar-origen-preguntas.spec.ts
import { planificarApunte, sinCamposNuevos } from './migrar-origen-preguntas';

const caja = (id: number, enunciado: string, extra: Record<string, unknown> = {}) => ({
  id, tipo: 'destacado', titulo: 'PREGUNTA FRECUENTE',
  contenido: [{ id: id * 10, tipo: 'parrafo', texto: enunciado }, { id: id * 10 + 1, tipo: 'parrafo', texto: 'a) Uno.' }],
  ...extra,
});

const fila = (bloques: any[], temaNumero: number | null = 1, versionParser = 2) => ({
  id: '00000000-0000-0000-0000-000000000001', titulo: 'Tema 1', versionParser, temaNumero,
  convocatoriaAnyo: 2026, oposicionNombre: 'AGE C1',
  contenidoEstructurado: { titulo: 'Tema 1', indice: [], estadisticas: { numPalabras: 10 }, bloques },
});

const lista = [{ tema: 1, enunciado: '¿Pregunta propia sin prefijo?' }];

describe('planificarApunte', () => {
  it('añade solo los campos nuevos y no toca nada más', () => {
    const f = fila([
      { id: 1, tipo: 'titulo', nivel: 1, texto: '1. Título' },
      caja(2, '(Examen 2018) ¿Oficial?'),
      caja(3, '(Pregunta tipo test) ¿Propia?'),
      caja(4, '¿Pregunta propia sin prefijo?'),
      caja(5, '¿Otra sin prefijo?'),
      { id: 6, tipo: 'destacado', titulo: 'TRAMPA DE EXAMEN', contenido: [{ id: 60, tipo: 'parrafo', texto: '(Examen 2018) trampa' }] },
    ]);
    const copia = JSON.parse(JSON.stringify(f.contenidoEstructurado));
    const usos = new Map<number, string[]>();
    const { nuevo, cajas } = planificarApunte(f as any, lista, usos);

    expect(f.contenidoEstructurado).toEqual(copia); // no muta el original
    expect(sinCamposNuevos(nuevo)).toEqual(copia);  // solo cambian los campos autorizados
    expect(nuevo.bloques[1]).toMatchObject({ origenPregunta: 'oficial', aniosExamen: [2018] });
    expect(nuevo.bloques[2]).toMatchObject({ origenPregunta: 'oplora' });
    expect(nuevo.bloques[3]).toMatchObject({ origenPregunta: 'oplora' });
    expect(nuevo.bloques[4]).not.toHaveProperty('origenPregunta');
    expect(nuevo.bloques[5]).not.toHaveProperty('origenPregunta');
    expect(cajas.map((c) => [c.resultado, c.fuente])).toEqual([
      ['oficial', 'prefijo'], ['oplora', 'prefijo'], ['oplora', 'lista_auditada'], ['sin_origen', undefined],
    ]);
    expect(usos.get(0)).toHaveLength(1);
  });

  it('es idempotente: un apunte ya migrado no cambia', () => {
    const f = fila([caja(2, '(Examen 2018) ¿Oficial?'), caja(4, '¿Pregunta propia sin prefijo?')]);
    const primera = planificarApunte(f as any, lista, new Map());
    const segunda = planificarApunte({ ...f, contenidoEstructurado: primera.nuevo } as any, lista, new Map());
    expect(segunda.nuevo).toBeNull();
    expect(segunda.cajas.map((c) => c.resultado)).toEqual(['ya_correcto', 'ya_correcto']);
  });

  it('no sobrescribe un origen distinto ya guardado (conflicto)', () => {
    const f = fila([caja(2, '(Examen 2018) ¿Oficial?', { origenPregunta: 'oplora' })]);
    const r = planificarApunte(f as any, lista, new Map());
    expect(r.nuevo).toBeNull();
    expect(r.cajas[0].resultado).toBe('conflicto');
  });

  it('la lista auditada exige el mismo número de tema y el enunciado exacto', () => {
    expect(planificarApunte(fila([caja(4, '¿Pregunta propia sin prefijo?')], 2) as any, lista, new Map()).nuevo).toBeNull();
    expect(planificarApunte(fila([caja(4, '¿Pregunta propia sin prefijo? (otra)')], 1) as any, lista, new Map()).nuevo).toBeNull();
    expect(planificarApunte(fila([caja(4, '¿Pregunta propia sin prefijo?')], null) as any, lista, new Map()).nuevo).toBeNull();
  });

  it('informa los prefijos dudosos como ambiguos y no los toca', () => {
    const r = planificarApunte(fila([caja(2, '(Examen 2018, reserva) ¿?')]) as any, lista, new Map());
    expect(r.nuevo).toBeNull();
    expect(r.cajas[0].resultado).toBe('ambiguo');
  });

  it('omite los apuntes de formato antiguo', () => {
    const r = planificarApunte({ ...fila([], 1, 1), contenidoEstructurado: { secciones: [] } } as any, lista, new Map());
    expect(r.nuevo).toBeNull();
    expect(r.omitido).toBeTruthy();
  });
});
