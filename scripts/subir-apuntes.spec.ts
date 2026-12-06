// Pruebas del script de subida de apuntes. No se conectan a la app: la prueba completa levanta un
// servidor falso en local que imita la API (login, convocatorias, temas, apuntes).
//   npx jest --rootDir . scripts/subir-apuntes.spec.ts

import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import {
  elegirConvocatoria,
  leerArgumentos,
  listarPdfs,
  numeroTemaDeArchivo,
  planificar,
  resumir,
  tituloDeArchivo,
} from './subir-apuntes';

describe('nombres de archivo', () => {
  it('saca el número de tema y el título sin extensión', () => {
    expect(numeroTemaDeArchivo('Tema 1.pdf')).toBe(1);
    expect(numeroTemaDeArchivo('tema 012.PDF')).toBe(12);
    expect(numeroTemaDeArchivo('Tema 3 - Las Cortes.pdf')).toBe(3);
    expect(numeroTemaDeArchivo('Tema1.pdf')).toBe(1);
    expect(numeroTemaDeArchivo('Anexo.pdf')).toBeNull();
    expect(numeroTemaDeArchivo('Temario completo.pdf')).toBeNull();
    expect(tituloDeArchivo('Tema 1.pdf')).toBe('Tema 1');
    expect(tituloDeArchivo('Tema 3 - Las Cortes.pdf')).toBe('Tema 3 - Las Cortes');
  });

  it('lista solo los PDF, ordenados por tema', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'apuntes-'));
    for (const f of ['Tema 10.pdf', 'Tema 2.pdf', 'Tema 1.docx', '~$Tema 1.pdf', 'Tema 1.pdf', 'LEEME.txt']) fs.writeFileSync(path.join(d, f), 'x');
    fs.mkdirSync(path.join(d, 'Tema 5.pdf.d'));
    expect(listarPdfs(d)).toEqual(['Tema 1.pdf', 'Tema 2.pdf', 'Tema 10.pdf']);
  });
});

describe('argumentos y convocatoria', () => {
  it('lee las opciones', () => {
    const o = leerArgumentos(['--api=https://x.app/', '--carpeta=C:\\A B', '--oposicion=op', '--anyo=2026', '--temas=1, 3,5', '--aplicar']);
    expect(o).toMatchObject({ api: 'https://x.app', carpeta: 'C:\\A B', oposicion: 'op', anyo: 2026, temas: [1, 3, 5], aplicar: true, reemplazar: false, orden: 0 });
  });

  it('elige la convocatoria del año o la activa, y no adivina si hay dudas', () => {
    const cs = [{ id: 'a', anyo: 2025, estado: 'cerrada' }, { id: 'b', anyo: 2026, estado: 'activa' }];
    expect(elegirConvocatoria(cs, 2025).id).toBe('a');
    expect(elegirConvocatoria(cs).id).toBe('b');
    expect(() => elegirConvocatoria(cs, 2024)).toThrow(/ninguna/);
    expect(() => elegirConvocatoria([...cs, { id: 'c', anyo: 2026, estado: 'activa' }])).toThrow(/--convocatoria/);
  });
});

describe('planificar', () => {
  const temas = [{ id: 't1', numero: 1 }, { id: 't2', numero: 2 }, { id: 't3', numero: 3 }];
  const archivos = ['Tema 1.pdf', 'Tema 2.pdf', 'Tema 3.pdf', 'Tema 9.pdf', 'Anexo.pdf'];
  const existentes = new Map([['t2', [{ id: 'viejo', titulo: 'Tema 2' }]]]);

  it('sube los temas vacíos, salta los que ya tienen apunte y explica los errores', () => {
    const a = planificar(archivos, temas, existentes, {});
    expect(a.map((x) => [x.archivo, x.tipo, x.titulo])).toEqual([
      ['Tema 1.pdf', 'subir', 'Tema 1'],
      ['Tema 2.pdf', 'saltar', 'Tema 2'],
      ['Tema 3.pdf', 'subir', 'Tema 3'],
      ['Tema 9.pdf', 'error', 'Tema 9'],
      ['Anexo.pdf', 'error', 'Anexo'],
    ]);
    expect(a[1].motivo).toMatch(/--reemplazar/);
    expect(a[3].motivo).toMatch(/no tiene tema 9/);
    expect(resumir(a)).toEqual({ subir: 2, reemplazar: 0, saltar: 1, error: 2 });
  });

  it('con --reemplazar sustituye y con --temas filtra', () => {
    const a = planificar(archivos, temas, existentes, { reemplazar: true, temas: [2, 3] });
    expect(a.map((x) => [x.archivo, x.tipo])).toEqual([['Tema 2.pdf', 'reemplazar'], ['Tema 3.pdf', 'subir']]);
    expect(a[0].existentes).toEqual([{ id: 'viejo', titulo: 'Tema 2' }]);
  });

  it('no sube si hay dos PDF para el mismo tema o el tema está repetido', () => {
    const a = planificar(['Tema 1.pdf', 'Tema 1 - copia.pdf', 'Tema 2.pdf'], [...temas, { id: 't2b', numero: 2 }], new Map(), {});
    expect(a.map((x) => x.tipo)).toEqual(['error', 'error', 'error']);
  });
});

// ---------------------------------------------------------------------------------------------------
// Prueba completa contra un servidor falso
// ---------------------------------------------------------------------------------------------------

interface Estado { apuntes: { id: string; titulo: string; temaId: string; bytes: number; orden: string }[]; log: string[] }

function servidorFalso(estado: Estado): Promise<{ url: string; cerrar: () => void }> {
  let n = 0;
  const srv = http.createServer((req, res) => {
    const trozos: Buffer[] = [];
    req.on('data', (c) => trozos.push(c));
    req.on('end', () => {
      const cuerpo = Buffer.concat(trozos);
      const url = req.url ?? '';
      const json = (code: number, d: any) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(d)); };
      estado.log.push(`${req.method} ${url}`);
      if (req.method === 'POST' && url === '/auth/login') {
        const b = JSON.parse(cuerpo.toString());
        return b.email === 'admin' && b.password === 'clave' ? json(201, { token: 'TOKEN', usuario: { email: 'admin@x', rol: 'admin' } }) : json(401, { message: 'Email, nick o contraseña incorrectos' });
      }
      if (req.headers.authorization !== 'Bearer TOKEN') return json(401, { message: 'Unauthorized' });
      if (url === '/convocatorias/oposicion/OP') return json(200, [{ id: 'C25', anyo: 2025, estado: 'cerrada' }, { id: 'C26', anyo: 2026, estado: 'activa' }]);
      if (url === '/temas/convocatoria/C26') return json(200, [{ id: 'T1', numero: 1 }, { id: 'T2', numero: 2 }, { id: 'T3', numero: 3 }]);
      let m = /^\/apuntes-oplora\/tema\/(\w+)$/.exec(url);
      if (m && req.method === 'GET') return json(200, estado.apuntes.filter((a) => a.temaId === m![1]).map(({ id, titulo }) => ({ id, titulo })));
      if (m && req.method === 'POST') {
        const s = cuerpo.toString('latin1');
        const campo = (k: string) => new RegExp(`name="${k}"\\r\\n\\r\\n([^\\r]*)`).exec(s)?.[1];
        const fichero = /name="archivo"; filename="([^"]+)"\r\nContent-Type: ([^\r]+)/.exec(s);
        if (!fichero || fichero[2] !== 'application/pdf') return json(400, { message: 'sin archivo PDF' });
        if (s.includes('VACIO')) return json(400, { message: 'No se ha podido leer el texto de este PDF' });
        const ap = { id: `A${++n}`, titulo: campo('titulo') ?? '', temaId: m[1], bytes: cuerpo.length, orden: campo('orden') ?? '' };
        estado.apuntes.push(ap);
        return json(201, { ...ap, contenidoEstructurado: { bloques: [{ tipo: 'titulo' }, { tipo: 'destacado', origenPregunta: 'oficial' }] } });
      }
      m = /^\/apuntes-oplora\/(\w+)$/.exec(url);
      if (m && req.method === 'DELETE') { estado.apuntes = estado.apuntes.filter((a) => a.id !== m![1]); return json(200, {}); }
      json(404, { message: 'no existe' });
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ url: `http://127.0.0.1:${(srv.address() as any).port}`, cerrar: () => srv.close() })));
}

function ejecutar(args: string[], cwd: string): Promise<{ salida: string; codigo: number }> {
  return new Promise((r) => {
    execFile(process.execPath, [require.resolve('ts-node/dist/bin.js'), '--transpile-only', path.join(__dirname, 'subir-apuntes.ts'), ...args],
      { cwd, env: { ...process.env, OPLORA_EMAIL: 'admin', OPLORA_PASSWORD: 'clave' } },
      (err, stdout, stderr) => r({ salida: stdout + stderr, codigo: err ? (err as any).code ?? 1 : 0 }));
  });
}

describe('subida completa (servidor falso)', () => {
  jest.setTimeout(120000);
  const estado: Estado = { apuntes: [{ id: 'VIEJO', titulo: 'Tema 2 antiguo', temaId: 'T2', bytes: 0, orden: '0' }], log: [] };
  let srv: { url: string; cerrar: () => void };
  const carpeta = fs.mkdtempSync(path.join(os.tmpdir(), 'apuntes-app-'));
  for (const n of [1, 2, 3]) fs.writeFileSync(path.join(carpeta, `Tema ${n}.pdf`), `%PDF-1.4 contenido del tema ${n}`);
  fs.writeFileSync(path.join(carpeta, 'Tema 1.docx'), 'no');
  beforeAll(async () => { srv = await servidorFalso(estado); });
  afterAll(() => {
    srv.cerrar();
    for (const f of fs.readdirSync(path.join(__dirname, 'salidas')).filter((x) => x.startsWith('subida-apuntes-'))) {
      if (fs.readFileSync(path.join(__dirname, 'salidas', f), 'utf-8').includes(srv.url)) fs.unlinkSync(path.join(__dirname, 'salidas', f));
    }
  });
  const base = () => [`--api=${srv.url}`, `--carpeta=${carpeta}`, '--oposicion=OP', '--pausa=0'];

  it('simula sin subir nada', async () => {
    const r = await ejecutar(base(), carpeta);
    expect(r.salida).toMatch(/SUBIR\s+Tema 1\.pdf → tema 1, título «Tema 1»/);
    expect(r.salida).toMatch(/SALTAR\s+Tema 2\.pdf.*«Tema 2 antiguo»/);
    expect(r.salida).toMatch(/SIMULACIÓN/);
    expect(estado.apuntes).toHaveLength(1);
    expect(estado.log.some((l) => l.startsWith('POST /apuntes-oplora'))).toBe(false);
  });

  it('sube los temas libres con el nombre del archivo como título', async () => {
    const r = await ejecutar([...base(), '--aplicar'], carpeta);
    expect(r.salida).toMatch(/Subidos 2 de 2/);
    expect(estado.apuntes.map((a) => [a.temaId, a.titulo, a.orden])).toEqual([
      ['T2', 'Tema 2 antiguo', '0'], ['T1', 'Tema 1', '0'], ['T3', 'Tema 3', '0'],
    ]);
  });

  it('la segunda vez no duplica nada', async () => {
    const r = await ejecutar([...base(), '--aplicar'], carpeta);
    expect(r.salida).toMatch(/subir 0 · reemplazar 0 · saltar 3/);
    expect(estado.apuntes).toHaveLength(3);
  });

  it('con --reemplazar sube el nuevo antes de borrar el anterior, y se puede revertir', async () => {
    estado.log.length = 0;
    const r = await ejecutar([...base(), '--temas=2', '--reemplazar', '--aplicar'], carpeta);
    expect(r.salida).toMatch(/sustituido: «Tema 2 antiguo»/);
    const iSubida = estado.log.indexOf('POST /apuntes-oplora/tema/T2');
    const iBorrado = estado.log.indexOf('DELETE /apuntes-oplora/VIEJO');
    expect(iSubida).toBeGreaterThan(-1);
    expect(iBorrado).toBeGreaterThan(iSubida);
    expect(estado.apuntes.filter((a) => a.temaId === 'T2').map((a) => a.titulo)).toEqual(['Tema 2']);

    const registro = /Registro: (.+\.json)/.exec(r.salida)![1].trim();
    const rv = await ejecutar([`--revertir=${registro}`, `--api=${srv.url}`, '--pausa=0', '--aplicar'], carpeta);
    expect(rv.salida).toMatch(/Borrados 1 de 1/);
    expect(estado.apuntes.filter((a) => a.temaId === 'T2')).toHaveLength(0);
  });

  it('si la subida falla no borra el apunte anterior', async () => {
    estado.apuntes.push({ id: 'OTRO', titulo: 'Tema 3 bueno', temaId: 'T3', bytes: 0, orden: '0' });
    estado.apuntes = estado.apuntes.filter((a) => !(a.temaId === 'T3' && a.id !== 'OTRO'));
    fs.writeFileSync(path.join(carpeta, 'Tema 3.pdf'), '%PDF-1.4 VACIO');
    const r = await ejecutar([...base(), '--temas=3', '--reemplazar', '--aplicar'], carpeta);
    expect(r.salida).toMatch(/ERROR Tema 3: .*No se ha podido leer/);
    expect(estado.apuntes.find((a) => a.id === 'OTRO')).toBeTruthy();
  });

  it('rechaza una contraseña incorrecta sin subir nada', async () => {
    const r = await new Promise<{ salida: string }>((res) => execFile(process.execPath,
      [require.resolve('ts-node/dist/bin.js'), '--transpile-only', path.join(__dirname, 'subir-apuntes.ts'), ...base(), '--aplicar'],
      { env: { ...process.env, OPLORA_EMAIL: 'admin', OPLORA_PASSWORD: 'mal' } }, (_e, o, e) => res({ salida: o + e })));
    expect(r.salida).toMatch(/401: Email, nick o contraseña incorrectos/);
  });
});
