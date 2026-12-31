import type { CategoriaDisposicion } from '../normativa/disposicion.entity';

/**
 * Textos de la noticia que se crea sola cuando cambia una ley (en borrador, para que el admin la
 * revise y la publique). La lista de cambios va en `contenido`, una línea por cambio ("• Artículo 28"):
 * así, si la ley se vuelve a tocar antes de publicarla, se añaden líneas a la misma noticia sin
 * perder lo que el admin haya escrito.
 */
export interface CambiosLey {
  articulos: { id: string; numero: string; estado?: 'nuevo' | 'no vigente' }[];
  disposiciones: { categoria: CategoriaDisposicion | string; etiqueta?: string | null; estado?: 'nuevo' }[];
}

const VINETA = '• ';
const INTRO = 'Hemos actualizado en OPLORA el texto de esta ley. Esto es lo que cambia:';
const LINEA_TEMAS = 'Temas de tu temario relacionados: ';

/** Mismo texto salvo espacios, saltos de línea, tipo de comillas o de guion: eso no es un cambio de la ley. */
export function mismoTexto(a: string | null | undefined, b: string | null | undefined): boolean {
  const n = (t: string | null | undefined) =>
    (t ?? '')
      .normalize('NFC')
      .replace(/\u00ad/g, '')
      .replace(/[“”„«»]/g, '"')
      .replace(/[‘’´`]/g, "'")
      .replace(/[–—−]/g, '-')
      .replace(/\s+/g, '');
  return n(a) === n(b);
}

const sinPunto = (t: string) => t.trim().replace(/\.+$/, '');

function etiquetaDeArticulo(numero: string): string {
  const n = sinPunto(numero ?? '');
  // Mismo criterio que lib/articulos.ts en el frontend
  if (/^(anexo|itc|regla)\b/i.test(n)) return n;
  if (/^\d+\S*( \S+)? (a|y) \d+/.test(n)) return `Artículos ${n}`;
  return `Artículo ${n}`;
}

export function vinetasDe(c: CambiosLey): string[] {
  const out: string[] = [];
  for (const a of c.articulos) {
    out.push(etiquetaDeArticulo(a.numero) + (a.estado === 'nuevo' ? ' (nuevo)' : a.estado === 'no vigente' ? ' (deja de estar vigente)' : ''));
  }
  for (const d of c.disposiciones) {
    out.push(`Disposición ${d.categoria}${d.etiqueta ? ` ${sinPunto(d.etiqueta).toLowerCase()}` : ''}${d.estado === 'nuevo' ? ' (nueva)' : ''}`);
  }
  return [...new Set(out)];
}

/** "Artículo 28 (nuevo)" → "Artículo 28" */
const base = (v: string) => v.replace(/\s*\([^)]*\)$/, '').trim();

const enLista = (xs: string[]) => (xs.length < 2 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} y ${xs[xs.length - 1]}`);

/** "Cambian los artículos 28, 30 y 146, y 1 disposición." */
export function resumenDe(vinetas: string[]): string {
  const bases = vinetas.map(base);
  const arts = bases.filter((v) => /^Artículos? /.test(v)).map((v) => v.replace(/^Artículos? /, ''))
    .sort((a, b) => (parseInt(a, 10) || 0) - (parseInt(b, 10) || 0));
  const disp = bases.filter((v) => /^Disposición /.test(v)).length;
  const otros = bases.length - arts.length - disp;
  const partes: string[] = [];
  if (arts.length === 1) partes.push(/ (a|y) \d/.test(arts[0]) ? `los artículos ${arts[0]}` : `el artículo ${arts[0]}`);
  else if (arts.length > 6) partes.push(`${arts.length} artículos`);
  else if (arts.length) partes.push(`los artículos ${enLista(arts)}`);
  if (disp) partes.push(disp === 1 ? '1 disposición' : `${disp} disposiciones`);
  if (otros) partes.push(otros === 1 ? '1 apartado más' : `${otros} apartados más`);
  if (!partes.length) return '';
  const singular = partes.length === 1 && bases.length === 1 && !/^Artículos /.test(bases[0]);
  const texto = partes.length === 1 ? partes[0] : `${partes.slice(0, -1).join(', ')}, y ${partes[partes.length - 1]}`;
  return `${singular ? 'Cambia' : 'Cambian'} ${texto}.`;
}

const lineaTemas = (temas: number[]) => LINEA_TEMAS + enLista([...new Set(temas)].sort((a, b) => a - b).map(String)) + '.';

export function contenidoDe(vinetas: string[], temas: number[]): string {
  const bloques = [INTRO, vinetas.map((v) => VINETA + v).join('\n')];
  if (temas.length) bloques.push(lineaTemas(temas));
  return bloques.join('\n\n');
}

/** Añade a una noticia pendiente los cambios que aún no recoge, respetando lo que haya editado el admin. */
export function ampliar(
  actual: { contenido: string | null; resumen: string | null },
  vinetas: string[],
  temas: number[],
): { contenido: string; resumen: string | null } {
  if (!actual.contenido?.trim()) {
    return { contenido: contenidoDe(vinetas, temas), resumen: actual.resumen?.trim() ? actual.resumen : resumenDe(vinetas) };
  }
  const lineas = actual.contenido.replace(/\r\n?/g, '\n').split('\n');
  const previas = lineas.filter((l) => l.startsWith(VINETA)).map((l) => l.slice(VINETA.length).trim());
  const yaEstan = new Set(previas.map(base));
  const nuevas = vinetas.filter((v) => !yaEstan.has(base(v)));

  if (nuevas.length) {
    const ultima = lineas.reduce((pos, l, i) => (l.startsWith(VINETA) ? i : pos), -1);
    const filas = nuevas.map((v) => VINETA + v);
    if (ultima >= 0) lineas.splice(ultima + 1, 0, ...filas);
    else lineas.push('', ...filas);
  }
  const iTemas = lineas.findIndex((l) => l.startsWith(LINEA_TEMAS));
  if (iTemas >= 0) {
    const previos = (lineas[iTemas].slice(LINEA_TEMAS.length).match(/\d+/g) ?? []).map(Number);
    lineas[iTemas] = lineaTemas([...previos, ...temas]);
  } else if (temas.length) {
    lineas.push('', lineaTemas(temas));
  }
  // El resumen solo se rehace si sigue siendo el automático
  const automatico = !actual.resumen?.trim() || actual.resumen === resumenDe(previas);
  return { contenido: lineas.join('\n'), resumen: automatico ? resumenDe([...previas, ...nuevas]) : actual.resumen };
}
